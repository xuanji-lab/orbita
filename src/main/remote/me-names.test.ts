import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeProfile } from "../../shared/me-profile.ts";
import type { CloudNameResult } from "../../shared/remote-setup.ts";
import { loadRemoteConfig, parseRemoteConfig, serializeRemoteConfig } from "./config.ts";
import {
  followsMyName,
  inheritedMyName,
  MeNames,
  meProfileOf,
  remoteConfigMeBackend,
  renameAfterAttempt,
  renameOnChange,
  type MeHost,
  type MeNamesBackend,
  type MeRename,
} from "./me-names.ts";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";

const ID = (seed: string): string => testPersonId(seed);

function host(id: string, name: string | null, rename: MeRename | null = null): MeHost {
  return { id, name: id, me: name === null ? null : { id: ID(id.slice(0, 1)), name }, rename };
}

describe("inheritedMyName：还没有「我」的名字时它从哪来", () => {
  test("已经有了就不动", () => {
    assert.equal(inheritedMyName("Alex", [host("a", "小林")]), "Alex");
  });

  test("一台都没起过名：还是没有", () => {
    assert.equal(inheritedMyName(null, []), null);
    assert.equal(inheritedMyName(null, [host("a", null), host("b", null)]), null);
  });

  test("各台都是同一个名字：就是它（大小写、空白不同也算同一个，取先出现的写法）", () => {
    assert.equal(inheritedMyName(null, [host("a", "Alex Lin"), host("b", "alex lin"), host("c", null)]), "Alex Lin");
  });

  test("名字不一样：取出现最多的；一样多时取排在前面（先加）的那台的", () => {
    assert.equal(inheritedMyName(null, [host("a", "小林"), host("b", "Alex"), host("c", "Alex")]), "Alex");
    assert.equal(inheritedMyName(null, [host("a", "小林"), host("b", "Alex"), host("c", "Alex"), host("d", "小林"), host("e", "小林")]), "小林");
    assert.equal(inheritedMyName(null, [host("a", "小林"), host("b", "Alex")]), "小林");
    assert.equal(inheritedMyName(null, [host("a", null), host("b", "Alex"), host("c", "小林")]), "Alex");
  });
});

describe("renameOnChange：改「我」的名字时哪几台跟着", () => {
  test("名字与旧的「我」相同（personNameKey 口径）的跟着：记成等着改成新名字", () => {
    assert.deepEqual(renameOnChange(host("a", "Alex"), "Alex", "小林"), { name: "小林", state: "waiting" });
    assert.deepEqual(renameOnChange(host("a", "alex"), "Alex", "小林"), { name: "小林", state: "waiting" });
  });

  test("自己起了别的名字的不动；没起过名的不动；还没有「我」的名字时谁都不跟", () => {
    assert.equal(renameOnChange(host("a", "Sam"), "Alex", "小林"), undefined);
    assert.equal(renameOnChange(host("a", null), "Alex", "小林"), undefined);
    assert.equal(renameOnChange(host("a", "Alex"), null, "小林"), undefined);
  });

  test("还在等着改的那台按它要改成的名字算：又改了一次就改成最新的；改回它眼下的名字就不用改了", () => {
    const waiting = host("a", "Alex", { name: "小林", state: "waiting" });
    assert.ok(followsMyName(waiting, "小林"));
    assert.ok(!followsMyName(waiting, "Alex"));
    assert.deepEqual(renameOnChange(waiting, "小林", "林"), { name: "林", state: "waiting" });
    assert.equal(renameOnChange(waiting, "小林", "Alex"), null);
  });

  test("名字被占、助手没存下的那台仍然跟着：下次改「我」的名字照样去试新名字", () => {
    const taken = host("a", "Alex", { name: "Kai", state: "taken" });
    const failed = host("b", "Alex", { name: "Kai", state: "failed" });
    assert.ok(followsMyName(taken, "Kai") && followsMyName(failed, "Kai"));
    assert.ok(!followsMyName(taken, "Alex"), "它眼下叫的名字是没改成留下的，不算它跟着的名字");
    assert.deepEqual(renameOnChange(taken, "Kai", "Robin"), { name: "Robin", state: "waiting" });
    assert.deepEqual(renameOnChange(failed, "Kai", "Robin"), { name: "Robin", state: "waiting" });
  });

  test("改回那台眼下就叫的名字：记录清掉，不用去改", () => {
    assert.equal(renameOnChange(host("a", "Alex", { name: "Kai", state: "taken" }), "Kai", "Alex"), null);
    assert.equal(renameOnChange(host("a", "Alex", { name: "Kai", state: "failed" }), "Kai", "Alex"), null);
  });

  test("没有记录、名字也不一样的（本人在成员页另起的）不跟", () => {
    assert.equal(renameOnChange(host("a", "Alex L"), "Kai", "Robin"), undefined);
    assert.equal(renameOnChange(host("a", "Alex L"), "Alex", "Robin"), undefined);
  });

  test("只改了大小写：照样改成新的写法；完全一样的不动", () => {
    assert.deepEqual(renameOnChange(host("a", "alex"), "alex", "Alex"), { name: "Alex", state: "waiting" });
    assert.equal(renameOnChange(host("a", "Alex"), "alex", "Alex"), undefined);
  });
});

describe("renameAfterAttempt：去那台改名回来之后", () => {
  const waiting: MeRename = { name: "小林", state: "waiting" };
  const ok: CloudNameResult = { ok: true, settings: { computers: [] } };
  const fail = (failure: "taken" | "offline" | "invalid" | "not-found" | "config-damaged"): CloudNameResult => ({ ok: false, failure, detail: failure });

  test("改成了：记录清掉", () => {
    assert.equal(renameAfterAttempt(waiting, "小林", ok), null);
  });

  test("那边已经有人叫这个名字：那台留着原来的名字，记 taken", () => {
    assert.deepEqual(renameAfterAttempt(waiting, "小林", fail("taken")), { name: "小林", state: "taken" });
  });

  test("连不上：照旧等着，下次连上再改", () => {
    assert.equal(renameAfterAttempt(waiting, "小林", fail("offline")), undefined);
  });

  test("本机 remote.json 读不出来（什么都没发）：照旧等着，修好之后下次连上再改", () => {
    assert.equal(renameAfterAttempt(waiting, "小林", fail("config-damaged")), undefined);
  });

  test("别的失败：记 failed，不再每次连上都去试", () => {
    assert.deepEqual(renameAfterAttempt(waiting, "小林", fail("invalid")), { name: "小林", state: "failed" });
    assert.deepEqual(renameAfterAttempt(waiting, "小林", fail("not-found")), { name: "小林", state: "failed" });
  });

  test("期间又改过（记录不再是这一次的）：不动", () => {
    assert.equal(renameAfterAttempt({ name: "林", state: "waiting" }, "小林", fail("taken")), undefined);
    assert.equal(renameAfterAttempt(null, "小林", ok), undefined);
  });
});

describe("meProfileOf", () => {
  test("只列没跟上的，带那台眼下的名字；正在改的那台还没有结果，不算连不上", () => {
    const hosts = [
      host("a", "Alex", { name: "小林", state: "taken" }),
      host("b", "小林"),
      host("c", "Alex", { name: "小林", state: "waiting" }),
      host("d", "Alex", { name: "小林", state: "waiting" }),
    ];
    assert.deepEqual(meProfileOf("小林", hosts, new Set(["d"])), {
      name: "小林",
      renames: [
        { computerId: "a", computerName: "a", state: "taken", kept: "Alex" },
        { computerId: "c", computerName: "c", state: "waiting", kept: "Alex" },
      ],
    });
  });
});

/** 在内存里演几台：down 里的连不上，taken 里的那边已经有人叫这几个名字 */
function memoryBackend(initial: MeHost[], opts: { name?: string | null; down?: Set<string>; taken?: Map<string, string[]> } = {}) {
  let name = opts.name ?? null;
  let hosts = initial.map((each) => ({ ...each }));
  const calls: string[] = [];
  const backend: MeNamesBackend = {
    readName: () => Promise.resolve(name),
    writeName: (next) => {
      name = next;
      return Promise.resolve();
    },
    hosts: () => Promise.resolve(hosts.map((each) => ({ ...each }))),
    updateRenames: (change) => {
      hosts = hosts.map((each) => {
        const next = change(each);
        return next === undefined ? each : { ...each, rename: next };
      });
      return Promise.resolve();
    },
    rename: (computerId, target) => {
      calls.push(`${computerId}=${target}`);
      if (opts.down?.has(computerId) === true) return Promise.resolve({ ok: false, failure: "offline", detail: "timeout" });
      if (opts.taken?.get(computerId)?.includes(target) === true) return Promise.resolve({ ok: false, failure: "taken", detail: "taken" });
      hosts = hosts.map((each) => (each.id === computerId && each.me !== null ? { ...each, me: { ...each.me, name: target }, rename: null } : each));
      return Promise.resolve({ ok: true, settings: { computers: [] } });
    },
  };
  return { backend, calls, hosts: () => hosts, name: () => name };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("MeNames：改「我」的名字", () => {
  test("跟着的几台改名，自己起了别名的不动；连不上的等着，连上（reached）再改；那边已有人叫这个名字的留着旧名字", async () => {
    const down = new Set(["c"]);
    const memory = memoryBackend([host("a", "Alex"), host("b", "Bo"), host("c", "Alex"), host("d", "Alex")], {
      name: "Alex",
      down,
      taken: new Map([["d", ["小林"]]]),
    });
    const pushed: MeProfile[] = [];
    const me = new MeNames(memory.backend, (profile) => pushed.push(profile));
    const result = await me.setName("  小林 ");
    assert.ok(result.ok);
    assert.equal(memory.name(), "小林");
    assert.deepEqual(result.profile.renames, [], "刚开始改：还没有结果的不说连不上");
    await settle();
    assert.deepEqual(memory.hosts().map((each) => each.me?.name), ["小林", "Bo", "Alex", "Alex"]);
    assert.deepEqual(memory.calls.sort(), ["a=小林", "c=小林", "d=小林"]);
    const last = pushed[pushed.length - 1];
    assert.deepEqual(
      last?.renames.map((each) => `${each.computerId}:${each.state}:${each.kept}`).sort(),
      ["c:waiting:Alex", "d:taken:Alex"],
    );
    down.delete("c");
    await me.reached("c");
    assert.deepEqual(memory.hosts().map((each) => each.me?.name), ["小林", "Bo", "小林", "Alex"]);
    assert.deepEqual((await me.view()).renames.map((each) => each.computerId), ["d"]);
    await me.reached("d");
    assert.equal(memory.calls.filter((call) => call.startsWith("d=")).length, 1, "taken 的不再去试");
  });

  test("Alex → Kai（两台被占）→ Robin：被占的两台再试 Robin；Robin 在其中一台也被占时，那句话点出那台", async () => {
    const taken = new Map([
      ["b", ["Kai"]],
      ["c", ["Kai", "Robin"]],
    ]);
    const memory = memoryBackend([host("a", "Alex"), host("b", "Alex"), host("c", "Alex")], { name: "Alex", taken });
    const me = new MeNames(memory.backend, () => undefined);
    await me.setName("Kai");
    await settle();
    assert.deepEqual((await me.view()).renames.map((each) => `${each.computerId}:${each.state}:${each.kept}`), ["b:taken:Alex", "c:taken:Alex"]);
    await me.setName("Robin");
    await settle();
    assert.deepEqual(memory.hosts().map((each) => each.me?.name), ["Robin", "Robin", "Alex"]);
    assert.deepEqual((await me.view()).renames.map((each) => `${each.computerId}:${each.state}:${each.kept}`), ["c:taken:Alex"]);
    taken.delete("c");
    await me.setName("Lin");
    await settle();
    assert.deepEqual(memory.hosts().map((each) => each.me?.name), ["Lin", "Lin", "Lin"]);
    assert.deepEqual((await me.view()).renames, [], "都一样了，什么都不说");
  });

  test("没改成的那台：改回它眼下的名字时不去调助手，记录清掉", async () => {
    const memory = memoryBackend([host("a", "Alex"), host("b", "Alex")], { name: "Alex", taken: new Map([["b", ["Kai"]]]) });
    const me = new MeNames(memory.backend, () => undefined);
    await me.setName("Kai");
    await settle();
    const before = memory.calls.length;
    await me.setName("Alex");
    await settle();
    assert.deepEqual(memory.calls.slice(before), ["a=Alex"]);
    assert.deepEqual((await me.view()).renames, []);
  });

  test("助手没存下的那台：连上时不再试，下次改「我」的名字时再试", async () => {
    let refuse = true;
    const memory = memoryBackend([host("a", "Alex")], { name: "Alex" });
    const rename = memory.backend.rename;
    memory.backend.rename = (id, target) => (refuse ? Promise.resolve({ ok: false, failure: "invalid", detail: "no python3" }) : rename(id, target));
    const me = new MeNames(memory.backend, () => undefined);
    await me.setName("Kai");
    await settle();
    assert.deepEqual((await me.view()).renames.map((each) => each.state), ["failed"]);
    refuse = false;
    await me.reached("a");
    assert.equal(memory.hosts()[0]?.me?.name, "Alex");
    await me.setName("Robin");
    await settle();
    assert.equal(memory.hosts()[0]?.me?.name, "Robin");
  });

  test("不合法的名字不存；与现在的一样什么都不做", async () => {
    const memory = memoryBackend([host("a", "Alex")], { name: "Alex" });
    const me = new MeNames(memory.backend, () => undefined);
    const bad = await me.setName("   ");
    assert.ok(!bad.ok && bad.failure === "invalid");
    const same = await me.setName("Alex");
    assert.ok(same.ok);
    await settle();
    assert.deepEqual(memory.calls, []);
    assert.equal(memory.name(), "Alex");
  });

  test("没加入任何互联电脑也能起名", async () => {
    const memory = memoryBackend([]);
    const me = new MeNames(memory.backend, () => undefined);
    const result = await me.setName("小林");
    assert.ok(result.ok);
    assert.equal(result.profile.name, "小林");
  });

  test("refresh：还没有名字时按各台上的定一个，有了不动", async () => {
    const memory = memoryBackend([host("a", "小林"), host("b", "Alex"), host("c", "Alex")]);
    const me = new MeNames(memory.backend, () => undefined);
    assert.equal((await me.refresh()).name, "Alex");
    await me.setName("Bo");
    await settle();
    assert.equal((await me.refresh()).name, "Bo");
  });
});

describe("remote.json 里的 meRename", () => {
  const raw = {
    hosts: [
      { id: "a", name: "A", ssh: "box-a", me: { id: ID("1"), name: "Alex" }, meRename: { name: "小林", state: "waiting" } },
      { id: "b", name: "B", ssh: "box-b", me: { id: ID("2"), name: "Alex" }, meRename: { name: "小林", state: "bogus" } },
      { id: "c", name: "C", ssh: "box-c", meRename: { name: "小林", state: "waiting" } },
    ],
  };

  test("写进去读回来一样；坏的、没起过名的那台上的丢掉，主机照用", () => {
    const config = parseRemoteConfig(raw, () => undefined);
    assert.deepEqual(config.hosts.map((each) => each.meRename ?? null), [{ name: "小林", state: "waiting" }, null, null]);
    assert.deepEqual(parseRemoteConfig(JSON.parse(serializeRemoteConfig(config)), () => undefined), config);
  });
});

/** 两台互联电脑各有各的名册，第三台连不上：跑的是真的助手，只用它早就有的 name-set */
function routeExec(routes: Record<string, TestRig>, down: Set<string>): (request: SshExecRequest) => Promise<SshExecResult> {
  return (request) => {
    const rig = routes[request.target];
    if (rig === undefined || down.has(request.target)) {
      return Promise.resolve({ code: 255, stdout: "", stderr: `ssh: connect to host ${request.target} port 22: Operation timed out`, timedOut: false, spawnError: null });
    }
    return rig.exec(request);
  };
}

describe("跟着「我」的名字改各台（真的助手）", { skip: POSIX_ONLY }, () => {
  test("跟着的改、别名的不动、名字被占的留旧名字；连不上的连上再改；在成员页改了的那台从此不跟", async () => {
    const boxA = await makeTestRig();
    const boxB = await makeTestRig();
    const boxC = await makeTestRig();
    const boxD = await makeTestRig();
    const root = await makeTestRig();
    try {
      const configPath = join(root.root, "remote.json");
      const down = new Set<string>();
      const setup = new CloudSetupService({
        configPath,
        exec: routeExec({ "box-a": boxA, "box-b": boxB, "box-c": boxC, "box-d": boxD }, down),
        requestSidebarSync: () => undefined,
      });
      const ids: string[] = [];
      for (const [name, ssh, mine] of [
        ["A", "box-a", "Alex"],
        ["B", "box-b", "Bo"],
        ["C", "box-c", "Alex"],
        ["D", "box-d", "Alex"],
      ] as const) {
        const added = await setup.add({ name, ssh, claudeConfigDir: null });
        const id = added.computers.find((each) => each.name === name)?.id ?? "";
        ids.push(id);
        assert.ok((await setup.setName({ computerId: id, name: mine })).ok);
      }
      await nameOnRig(boxD, testPersonId("b"), "小林");
      let stored: string | null = null;
      const me = new MeNames(
        remoteConfigMeBackend({
          configPath,
          readName: () => Promise.resolve(stored),
          writeName: (name) => {
            stored = name;
            return Promise.resolve();
          },
          rename: (computerId, name) => setup.setName({ computerId, name }),
        }),
        () => undefined,
      );
      assert.equal((await me.refresh()).name, "Alex", "升级后第一次：三台叫 Alex、一台叫 Bo");
      down.add("box-c");
      assert.ok((await me.setName("小林")).ok);
      const names = async (): Promise<(string | undefined)[]> => (await setup.get()).computers.map((each) => each.me?.name);
      for (let i = 0; i < 400 && ((await me.view()).renames.length < 2 || (await names())[0] !== "小林"); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(await names(), ["小林", "Bo", "Alex", "Alex"]);
      assert.deepEqual(
        (await me.view()).renames.map((each) => `${each.computerName}:${each.state}`),
        ["C:waiting", "D:taken"],
      );
      down.delete("box-c");
      await me.reached(ids[2] ?? "");
      assert.deepEqual(await names(), ["小林", "Bo", "小林", "Alex"]);
      assert.equal((await loadRemoteConfig(configPath))?.hosts[2]?.meRename, undefined);

      assert.ok((await setup.setName({ computerId: ids[3] ?? "", name: "Dee" })).ok, "在 D 的成员页另起一个名字");
      await me.refresh();
      assert.deepEqual((await me.view()).renames, [], "D 自己定了名字：「被占了」那句不再说");

      assert.ok((await setup.setName({ computerId: ids[0] ?? "", name: "林" })).ok, "在 A 的成员页改名");
      assert.ok((await me.setName("Lin")).ok);
      for (let i = 0; i < 200 && (await names())[2] !== "Lin"; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(await names(), ["林", "Bo", "Lin", "Dee"], "A、D 在成员页改过名，不再跟");
      assert.deepEqual((await me.view()).renames, []);
    } finally {
      for (const rig of [boxA, boxB, boxC, boxD, root]) await rig.cleanup();
    }
  });
});

describe("remote.json 读不出来时改「我」的名字：都不改", () => {
  test("记录那边在却读不出来：回 config-damaged，名字不存、记录不写、哪台都不去改", async () => {
    let name: string | null = "Alex";
    const calls: string[] = [];
    const backend: MeNamesBackend = {
      readName: () => Promise.resolve(name),
      writeName: (next) => {
        calls.push(`writeName ${next}`);
        name = next;
        return Promise.resolve();
      },
      hosts: () => Promise.resolve([host("c1", "Alex")]),
      updateRenames: () => {
        calls.push("updateRenames");
        return Promise.resolve();
      },
      rename: (computerId) => {
        calls.push(`rename ${computerId}`);
        return Promise.resolve({ ok: false, failure: "offline", detail: "down" });
      },
      refused: () => Promise.resolve("remote.json is there but can't be opened"),
    };
    const result = await new MeNames(backend, () => undefined).setName("Alexander");
    assert.deepEqual(result, { ok: false, failure: "config-damaged", detail: "remote.json is there but can't be opened" });
    assert.equal(name, "Alex");
    assert.deepEqual(calls, []);
  });

  test("真的 remote.json 是个目录：remoteConfigMeBackend 也是都不改；读得出来了再改就照常", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-me-names-"));
    try {
      const configPath = join(dir, "remote.json");
      await mkdir(configPath);
      let stored: string | null = "Alex";
      const me = new MeNames(
        remoteConfigMeBackend({
          configPath,
          readName: () => Promise.resolve(stored),
          writeName: (next) => {
            stored = next;
            return Promise.resolve();
          },
          rename: () => Promise.resolve({ ok: false, failure: "offline", detail: "down" }),
        }),
        () => undefined,
      );
      const refused = await me.setName("Alexander");
      assert.equal(refused.ok ? null : refused.failure, "config-damaged");
      assert.equal(stored, "Alex");
      await rm(configPath, { recursive: true });
      await writeFile(configPath, serializeRemoteConfig({ hosts: [], links: [] }));
      assert.ok((await me.setName("Alexander")).ok);
      assert.equal(stored, "Alexander");
      assert.equal(await readFile(configPath, "utf8"), serializeRemoteConfig({ hosts: [], links: [] }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
