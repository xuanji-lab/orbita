/**
 * 头像图的主进程一侧（pictures.ts）：跟着侧栏同步（syncRemote）把我的图对齐到互联电脑、按版本号取同事的图、存在本机。
 * 「互联电脑」是 test-rig：真 python3 跑 HELPER_SOURCE，HOME 是 TMPDIR 下的临时目录，不连任何 ssh。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonPictures } from "../../shared/remote-pictures.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { PersonPictureStore } from "./pictures.ts";
import { syncRemote } from "./source.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { helperRequestOf, makeTestRig, nameOnRig, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);

let rig: TestRig;
let dir = "";
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  rig = await makeTestRig();
  dir = await mkdtemp(join(tmpdir(), "orbita-pictures-"));
  const made = { rig, dir };
  cleanups.push(async () => {
    await made.rig.cleanup();
    await rm(made.dir, { recursive: true, force: true });
  });
});

after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

function png(seed: number, size = 80): Buffer {
  const bytes = Buffer.alloc(size, seed);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes;
}

function host(me: string | null, name = "gpubox"): RemoteHostConfig {
  return { id: "h1", name, ssh: "local", claudeConfigDir: null, claudePath: null, me: me === null ? null : { id: me, name: "Alex Lin" } };
}

/** 记下每次助手调用的命令名 */
function counting(exec: SshExecutor, log: string[]): SshExecutor {
  return async (request) => {
    const helper = helperRequestOf(request);
    if (helper !== null) log.push(helper.cmd);
    return exec(request);
  };
}

async function sync(store: PersonPictureStore, config: RemoteHostConfig, exec: SshExecutor = rig.exec): Promise<void> {
  const remote: RemoteConfig = { hosts: [config], links: [] };
  await syncRemote(exec, { config: remote, now: Date.now(), previous: null, pictures: store });
}

async function helper(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  return callHelper<unknown>(rig.exec, "local", await ensureHelper(rig.exec, "local"), { cmd, args });
}

async function theirs(id: string): Promise<string | null> {
  const got = (await helper("picture-get", { ids: [id] })) as { pictures: { data: string }[] };
  return got.pictures[0]?.data ?? null;
}

function bytesOf(pictures: PersonPictures, personId: string): Buffer | null {
  const found = pictures.people.find((p) => p.personId === personId);
  return found === undefined ? null : Buffer.from(found.bytes);
}

describe("我的图：跟着同步传到互联电脑", () => {
  test("换了图：本机存一份；同步时传上去；没变就不再传", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    const mine = png(1);
    const result = await store.setMine(mine);
    assert.equal(result.ok, true);
    assert.deepEqual(await readFile(join(dir, "remote-picture.bin")), mine);
    const log: string[] = [];
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.equal(await theirs(ALEX), mine.toString("base64"));
    assert.deepEqual(log, ["list", "picture-set"]);
    log.length = 0;
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list"]);
  });

  test("还没在这台上起名：不传；起名之后的第一次同步传上去", async () => {
    await nameOnRig(rig, SAM, "Sam Lee");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(2));
    const log: string[] = [];
    await sync(store, host(null), counting(rig.exec, log));
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list", "list"]);
    await nameOnRig(rig, ALEX, "Alex Lin");
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(2).toString("base64"));
  });

  test("连不上的那一次不传，连上之后的同步补上", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(3));
    const offline: SshExecutor = async () => ({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Operation timed out", timedOut: false, spawnError: null });
    await sync(store, host(ALEX), offline);
    assert.equal(await theirs(ALEX), null);
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(3).toString("base64"));
  });

  test("去掉图：同步时互联电脑上也去掉；重启后本机记着没有图", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(4));
    await sync(store, host(ALEX));
    const cleared = await store.clearMine();
    assert.ok(cleared.ok && cleared.pictures.mine === null);
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), null);
    assert.equal((await new PersonPictureStore({ dir }).view()).mine, null);
  });

  test("重启后读回本机那一份；不合格的字节不收", async () => {
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(5));
    assert.deepEqual(Buffer.from((await new PersonPictureStore({ dir }).view()).mine ?? []), png(5));
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    assert.equal((await store.setMine(svg)).ok, false);
    assert.equal((await store.setMine(png(6, 48 * 1024 + 1))).ok, false);
  });

  test("换图后立刻要一次同步、推给窗口", async () => {
    let synced = 0;
    const pushed: PersonPictures[] = [];
    const store = new PersonPictureStore({ dir, requestSync: () => (synced += 1), onChange: (p) => pushed.push(p) });
    await store.setMine(png(7));
    await store.clearMine();
    assert.equal(synced, 2);
    assert.deepEqual(pushed.map((p) => p.mine === null), [false, true]);
  });

  test("助手明确拒了（不是连不上）：同一张图不再每次都试", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(8));
    const log: string[] = [];
    const refusing: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call?.cmd === "picture-set") {
        log.push("picture-set");
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "invalid", message: "no" } }), stderr: "", timedOut: false, spawnError: null };
      }
      return rig.exec(request);
    };
    await sync(store, host(ALEX), refusing);
    await sync(store, host(ALEX), refusing);
    assert.deepEqual(log, ["picture-set"]);
    await store.setMine(png(9));
    await sync(store, host(ALEX), refusing);
    assert.deepEqual(log, ["picture-set", "picture-set"]);
  });

  test("被拒的图换走又换回来：再试一次", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(21));
    let refuse = true;
    const sometimes: SshExecutor = async (request) => {
      if (refuse && helperRequestOf(request)?.cmd === "picture-set") {
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "busy", message: "no" } }), stderr: "", timedOut: false, spawnError: null };
      }
      return rig.exec(request);
    };
    await sync(store, host(ALEX), sometimes);
    refuse = false;
    await store.setMine(png(22));
    await store.setMine(png(21));
    await sync(store, host(ALEX), sometimes);
    assert.equal(await theirs(ALEX), png(21).toString("base64"));
  });

  test("传图那一下断了线（不是助手拒）：下一次同步照样传同一张", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(18));
    const dropping: SshExecutor = async (request) => {
      if (helperRequestOf(request)?.cmd === "picture-set") return { code: 255, stdout: "", stderr: "Connection reset by peer", timedOut: false, spawnError: null };
      return rig.exec(request);
    };
    await sync(store, host(ALEX), dropping);
    assert.equal(await theirs(ALEX), null);
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(18).toString("base64"));
  });
});

describe("同事的图：版本号变了才取，存在本机", () => {
  test("取到同事的图；没变不再取；换了再取；去掉了就不画", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await nameOnRig(rig, JORDAN, "jordan");
    await helper("picture-set", { identityId: SAM, data: png(10).toString("base64") });
    const store = new PersonPictureStore({ dir });
    const log: string[] = [];
    await sync(store, host(ALEX), counting(rig.exec, log));
    let view = await store.view();
    assert.deepEqual(bytesOf(view, SAM), png(10));
    assert.equal(view.people.find((p) => p.personId === JORDAN), undefined);
    assert.equal(view.people[0]?.host, "gpubox");
    assert.deepEqual(log, ["list", "picture-get"]);
    log.length = 0;
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list"]);
    await helper("picture-set", { identityId: SAM, data: png(11).toString("base64") });
    await sync(store, host(ALEX));
    assert.deepEqual(bytesOf(await store.view(), SAM), png(11));
    await helper("picture-remove", { identityId: SAM });
    await sync(store, host(ALEX));
    view = await store.view();
    assert.equal(bytesOf(view, SAM), null);
  });

  test("我自己在这台上的图不进同事那一份（画本机的 mine）", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(12).toString("base64") });
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX));
    assert.deepEqual((await store.view()).people, []);
  });

  test("连不上时照样画上次取到的；重启后从本机读回；移除的人不再画", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await helper("picture-set", { identityId: SAM, data: png(13).toString("base64") });
    await sync(new PersonPictureStore({ dir }), host(ALEX));
    const restarted = new PersonPictureStore({ dir });
    const offline: SshExecutor = async () => ({ code: 255, stdout: "", stderr: "timed out", timedOut: true, spawnError: null });
    await sync(restarted, host(ALEX), offline);
    assert.deepEqual(bytesOf(await restarted.view(), SAM), png(13));
    await helper("person-remove", { identityId: ALEX, personId: SAM });
    await sync(restarted, host(ALEX));
    assert.equal(bytesOf(await restarted.view(), SAM), null);
  });

  test("本机缓存文件里的字节不过检查（不是图、超上限）：读回时不画", async () => {
    const entry = (data: Buffer) => ({ mark: "0".repeat(16), data: data.toString("base64") });
    const cache = {
      version: 1,
      hosts: {
        h1: {
          name: "gpubox",
          people: {
            [SAM]: entry(Buffer.from("<svg onload='x'/>")),
            [JORDAN]: entry(png(19, 48 * 1024 + 1)),
            [ALEX]: entry(png(20)),
          },
        },
      },
    };
    await writeFile(join(dir, "remote-pictures.json"), JSON.stringify(cache));
    const view = await new PersonPictureStore({ dir }).view();
    assert.deepEqual(view.people.map((p) => p.personId), [ALEX]);
  });

  test("互联电脑改了显示名：图跟着新名字；移除这台互联电脑：它的图都不画", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await helper("picture-set", { identityId: SAM, data: png(14).toString("base64") });
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX));
    await sync(store, host(ALEX, "lab-gpu"));
    assert.deepEqual((await store.view()).people.map((p) => p.host), ["lab-gpu"]);
    await store.dropHost("h1");
    assert.deepEqual((await store.view()).people, []);
  });

  test("助手回来的字节不过检查（SVG、超上限、不是要的人）：不存", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await nameOnRig(rig, JORDAN, "jordan");
    await helper("picture-set", { identityId: SAM, data: png(15).toString("base64") });
    const hostile: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call?.cmd !== "picture-get") return rig.exec(request);
      const pictures = [
        { id: SAM, picture: "0".repeat(16), data: Buffer.from("<svg onload='x'/>").toString("base64") },
        { id: JORDAN, picture: "1".repeat(16), data: png(16).toString("base64") },
      ];
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { pictures } }), stderr: "", timedOut: false, spawnError: null };
    };
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX), hostile);
    assert.deepEqual((await store.view()).people, []);
    const big: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call?.cmd !== "picture-get") return rig.exec(request);
      const pictures = [{ id: SAM, picture: "0".repeat(16), data: png(17, 48 * 1024 + 1).toString("base64") }];
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { pictures } }), stderr: "", timedOut: false, spawnError: null };
    };
    await sync(new PersonPictureStore({ dir: join(dir, "b") }), host(ALEX), big);
    assert.deepEqual((await new PersonPictureStore({ dir: join(dir, "b") }).view()).people, []);
  });
});
