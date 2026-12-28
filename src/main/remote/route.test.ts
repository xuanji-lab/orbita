import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudHostFingerprints, CloudRelay, CloudRouteSetResult } from "../../shared/remote-setup.ts";
import type { RelayTunnelTarget } from "../../shared/remote-relay.ts";
import type { OfferedHostKey } from "./host-key.ts";
import type { LocalRunResult } from "./local-run.ts";
import { authMethodsArgs, parseAuthMethods, removeLineAndTunnel, RouteService, type RouteServiceDeps } from "./route.ts";
import { CloudSetupService } from "./setup-service.ts";
import { POSIX_ONLY, makeTestRig } from "./test-rig.ts";

const OWN: CloudHostFingerprints = [
  { type: "ssh-ed25519", fingerprint: `SHA256:${"A".repeat(43)}` },
  { type: "ssh-rsa", fingerprint: `SHA256:${"B".repeat(43)}` },
];
const RELAY: CloudRelay = { host: "relay.example.net", port: 2222, account: "tunnel" };

describe("密码登录关了没有：sshd 列的登录方式", () => {
  test("解析表：password / keyboard-interactive 在里面 = 还开着；只有别的 = 关了；没有那一句 = 问不出", () => {
    const table: [string, ReturnType<typeof parseAuthMethods>][] = [
      ["dev@10.0.0.5: Permission denied (publickey,password).", { state: "on", methods: ["publickey", "password"] }],
      ["dev@10.0.0.5: Permission denied (publickey,keyboard-interactive).", { state: "on", methods: ["publickey", "keyboard-interactive"] }],
      ["dev@10.0.0.5: Permission denied (publickey).", { state: "off", methods: ["publickey"] }],
      ["dev@10.0.0.5: Permission denied (publickey,gssapi-keyex,gssapi-with-mic).", { state: "off", methods: ["publickey", "gssapi-keyex", "gssapi-with-mic"] }],
      ["Warning: Permanently added\ndev@x: Permission denied (password).\n", { state: "on", methods: ["password"] }],
      // 取最后一处（前面一行可能是别的东西的回显）
      ["Permission denied (password)\nPermission denied (publickey).", { state: "off", methods: ["publickey"] }],
      ["ssh: connect to host 10.0.0.5 port 22: Connection refused", { state: "unknown", detail: "ssh: connect to host 10.0.0.5 port 22: Connection refused" }],
      ["Permission denied ().", { state: "unknown", detail: "Permission denied ()." }],
      ["", { state: "unknown", detail: "" }],
    ];
    for (const [stderr, expected] of table) assert.deepEqual(parseAuthMethods(stderr), expected, stderr);
  });

  test("那一次 ssh：只问不登录，不复用连接，带端口的拆成 -p，目标在 -- 后面", () => {
    const args = authMethodsArgs("dev@10.0.0.5:2201");
    assert.ok(args.includes("PreferredAuthentications=none"));
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("ControlPath=none"));
    assert.deepEqual(args.slice(-5), ["-p", "2201", "--", "dev@10.0.0.5", "true"]);
  });
});

interface Calls {
  offered: string[];
  saved: CloudRelay[];
  ran: string[][];
  loopback: [string, number][];
  installed: { id: string; target: RelayTunnelTarget }[];
}

async function service(options: {
  offered?: OfferedHostKey;
  own?: CloudHostFingerprints;
  save?: CloudRouteSetResult;
  run?: LocalRunResult;
  ssh?: string;
}): Promise<{ route: RouteService; calls: Calls; dir: string; deps: RouteServiceDeps }> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-route-"));
  const calls: Calls = { offered: [], saved: [], ran: [], loopback: [], installed: [] };
  const deps: RouteServiceDeps = {
    computer: (id) => Promise.resolve(id === "gpubox" ? { ssh: options.ssh ?? "dev@100.64.0.10" } : null),
    fingerprints: () => Promise.resolve(options.own ?? OWN),
    saveRelay: (_id, relay) => {
      calls.saved.push(relay);
      return Promise.resolve(
        options.save ?? { ok: true, settings: { computers: [] }, route: { kind: "relay", address: `dev@${relay.host}:${String(relay.port)}`, relay } },
      );
    },
    offered: (target) => {
      calls.offered.push(target);
      return Promise.resolve(options.offered ?? { ok: true, type: "ssh-ed25519", fingerprint: OWN[0]?.fingerprint ?? "", key: "" });
    },
    run: (file, args) => {
      calls.ran.push([file, ...args]);
      return Promise.resolve(options.run ?? { code: 255, stdout: "", stderr: "dev@100.64.0.10: Permission denied (publickey).", timedOut: false, spawnError: null });
    },
    draftsPath: join(dir, "config", "remote-relay-drafts.json"),
    installTunnel: (id, target) => {
      calls.installed.push({ id, target });
      return Promise.resolve({ ok: true, changed: true, tunnel: { state: "running", target, atBoot: true } });
    },
    loopbackAuth: (id, sshdPort) => {
      calls.loopback.push([id, sshdPort]);
      const run = options.run ?? { code: 255, stdout: "", stderr: "dev@localhost: Permission denied (publickey).", timedOut: false, spawnError: null };
      return Promise.resolve(run.spawnError !== null ? { ok: false, detail: run.spawnError } : { ok: true, exit: run.code ?? 255, stderr: run.stderr });
    },
  };
  return { route: new RouteService(deps), calls, dir, deps };
}

describe("中转站「试一次」：每一种结果；只有对上了才存线路", () => {
  test("对上了：读的是 中转站:端口，线路存成中转站，草稿删掉", async () => {
    const { route, calls, dir } = await service({});
    try {
      await route.saveDraft("gpubox", { host: "relay.example.net", port: "2222", account: "tunnel" });
      const result = await route.relayTest("gpubox", RELAY);
      assert.equal(result.outcome, "match");
      assert.deepEqual(calls.offered, ["relay.example.net:2222"]);
      assert.deepEqual(calls.saved, [RELAY]);
      assert.deepEqual(await route.drafts(), {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("任何一把对上都算（ssh 先拿到哪种类型都行）", async () => {
    const { route, calls, dir } = await service({ offered: { ok: true, type: "ssh-rsa", fingerprint: OWN[1]?.fingerprint ?? "", key: "" } });
    try {
      assert.equal((await route.relayTest("gpubox", RELAY)).outcome, "match");
      assert.equal(calls.saved.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const failures: [string, Partial<Parameters<typeof service>[0]>, string][] = [
    ["对面不是这台", { offered: { ok: true, type: "ssh-ed25519", fingerprint: `SHA256:${"C".repeat(43)}`, key: "" } }, "mismatch"],
    ["连接被拒", { offered: { ok: false, reason: "refused", detail: "Connection refused" } }, "refused"],
    ["没有回应", { offered: { ok: false, reason: "timeout", detail: "Operation timed out" } }, "timeout"],
    ["名字解析不了", { offered: { ok: false, reason: "not-found", detail: "Could not resolve hostname" } }, "not-found"],
    ["别的", { offered: { ok: false, reason: "unknown", detail: "kex_exchange_identification: Connection closed" } }, "failed"],
    ["读不到这台自己的指纹", { own: [] }, "no-fingerprints"],
  ];
  for (const [label, options, outcome] of failures) {
    test(`${label} → ${outcome}，线路不存、草稿留着`, async () => {
      const { route, calls, dir } = await service(options);
      try {
        await route.saveDraft("gpubox", { host: "relay.example.net", port: "2222", account: "tunnel" });
        const result = await route.relayTest("gpubox", RELAY);
        assert.equal(result.outcome, outcome);
        assert.deepEqual(calls.saved, []);
        assert.deepEqual(Object.keys(await route.drafts()), ["gpubox"]);
        if (outcome === "no-fingerprints") assert.deepEqual(calls.offered, [], "没法比就不去连");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  test("对上了、存的时候失败（不是管理员了）→ save-failed，草稿留着", async () => {
    const { route, dir } = await service({ save: { ok: false, failure: "not-manager", detail: "no longer a manager" } });
    try {
      await route.saveDraft("gpubox", { host: "relay.example.net", port: "2222", account: "tunnel" });
      const result = await route.relayTest("gpubox", RELAY);
      assert.equal(result.outcome, "save-failed");
      assert.deepEqual(Object.keys(await route.drafts()), ["gpubox"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("还收密码登录：password-on，不读主机密钥、不存；问的是互联电脑上的本机 sshd", async () => {
    const { route, calls, dir } = await service({ run: { code: 255, stdout: "", stderr: "dev@100.64.0.10: Permission denied (publickey,password).", timedOut: false, spawnError: null } });
    try {
      await route.saveDraft("gpubox", { host: "relay.example.net", port: "2222", account: "tunnel" });
      const result = await route.relayTest("gpubox", RELAY);
      assert.equal(result.outcome, "password-on");
      assert.deepEqual(calls.offered, []);
      assert.deepEqual(calls.saved, []);
      assert.deepEqual(calls.loopback, [["gpubox", 22]]);
      assert.deepEqual(calls.ran, []);
      assert.deepEqual(Object.keys(await route.drafts()), ["gpubox"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("问不出收不收密码（连不上这台、ssh 跑不起来）：照样去试", async () => {
    for (const run of [
      { code: 255, stdout: "", stderr: "ssh: connect to host 100.64.0.10 port 22: Connection timed out", timedOut: false, spawnError: null },
      { code: null, stdout: "", stderr: "", timedOut: false, spawnError: "spawn ssh ENOENT" },
    ]) {
      const { route, calls, dir } = await service({ run });
      try {
        assert.equal((await route.relayTest("gpubox", RELAY)).outcome, "match");
        assert.deepEqual(calls.offered, ["relay.example.net:2222"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("没有这台：failed，什么都不连", async () => {
    const { route, calls, dir } = await service({});
    try {
      assert.equal((await route.relayTest("nope", RELAY)).outcome, "failed");
      assert.deepEqual(calls.offered, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("登录方式：经注入的执行器", () => {
  test("经中转站进来的收不收密码：在互联电脑上问本机的 sshd（端口取这台地址里的），不从人这台问；Permission denied 里的方式读出来", async () => {
    const { route, calls, dir } = await service({ ssh: "dev@100.64.0.10:2201", run: { code: 255, stdout: "", stderr: "dev@localhost: Permission denied (publickey,password).", timedOut: false, spawnError: null } });
    try {
      assert.deepEqual(await route.authMethods("gpubox"), { state: "on", methods: ["publickey", "password"] });
      assert.deepEqual(calls.loopback, [["gpubox", 2201]]);
      assert.deepEqual(calls.ran, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("还没存下的地址：问的就是那个地址，端口拆成 -p", async () => {
    const { route, calls, dir } = await service({ run: { code: 255, stdout: "", stderr: "dev@10.0.0.5: Permission denied (publickey).", timedOut: false, spawnError: null } });
    try {
      assert.deepEqual(await route.authMethodsAt("dev@10.0.0.5:2201"), { state: "off", methods: ["publickey"] });
      const args = calls.ran[0] ?? [];
      assert.equal(calls.ran[0]?.[0], "ssh");
      assert.deepEqual(args.slice(-5), ["-p", "2201", "--", "dev@10.0.0.5", "true"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("竟然不认证就进去了 / ssh 跑不起来：问不出", async () => {
    for (const run of [
      { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null },
      // 让进去了，哪怕原话里碰巧有一句像拒绝的（横幅、别的回显）：也不能当成「关了」
      { code: 0, stdout: "", stderr: "banner: Permission denied (publickey).", timedOut: false, spawnError: null },
      { code: null, stdout: "", stderr: "", timedOut: false, spawnError: "spawn ssh ENOENT" },
    ]) {
      const { route, dir } = await service({ run });
      try {
        assert.equal((await route.authMethods("gpubox")).state, "unknown");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
});

describe("中转站草稿：本机原子写，离开页面再回来还在", () => {
  test("存、读、另一个实例读到同一份；坏文件当空；没有残留的临时文件", async () => {
    const { route, dir, deps } = await service({});
    try {
      assert.deepEqual(await route.drafts(), {});
      await route.saveDraft("gpubox", { host: "relay.example.net", port: "22a", account: "", sshPort: "2200" });
      await route.saveDraft("lab-pc", { host: "", port: "2222", account: "tunnel" });
      const path = deps.draftsPath;
      const reread = new RouteService(deps);
      assert.deepEqual(await reread.drafts(), {
        gpubox: { host: "relay.example.net", port: "22a", account: "", sshPort: "2200" },
        "lab-pc": { host: "", port: "2222", account: "tunnel", sshPort: "" },
      });
      assert.deepEqual((await readdir(join(dir, "config"))).filter((name) => name !== "remote-relay-drafts.json"), []);
      const stored = JSON.parse(await readFile(path, "utf8")) as { drafts: Record<string, unknown> };
      assert.equal(Object.keys(stored.drafts).length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("人做过的几步与贴回来的公钥一起存下；没做的不写进文件；别的字段不落盘", async () => {
    const { route, dir, deps } = await service({});
    try {
      const pastedKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
      const draft = { host: "relay.example.net", port: "2222", account: "orbita", sshPort: "", marks: { sent: true, replied: false }, pastedKey };
      await route.saveDraft("edge-box", { ...draft, extra: "x" } as typeof draft);
      assert.deepEqual(await new RouteService(deps).drafts(), {
        "edge-box": { host: "relay.example.net", port: "2222", account: "orbita", sshPort: "", marks: { sent: true }, pastedKey },
      });
      const stored = await readFile(deps.draftsPath, "utf8");
      assert.ok(!stored.includes("extra") && !stored.includes("replied"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("设置服务：定线路走真的助手（test-rig），本机记着的跟上，连不上时照样有", { skip: POSIX_ONLY }, () => {
  test("管理员定 Tailscale → 探测读回来 → 连不上时设置里还是它", async () => {
    const rig = await makeTestRig();
    try {
      const configPath = join(rig.root, "config", "remote.json");
      const rosterPath = join(rig.root, "config", "remote-roster.json");
      const setup = new CloudSetupService({ configPath, rosterPath, exec: rig.exec, requestSidebarSync: () => undefined });
      const added = await setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null });
      const id = added.computers[0]?.id ?? "";
      assert.ok((await setup.setName({ computerId: id, name: "Alex" })).ok);
      const before = await setup.probe({ id });
      assert.ok(before.reachable);
      assert.equal(before.route, null);
      const set = await setup.setRoute(id, { kind: "tailscale", address: "dev@gpubox.example.ts.net" });
      assert.ok(set.ok, JSON.stringify(set));
      assert.deepEqual(set.route, { kind: "tailscale", address: "dev@gpubox.example.ts.net" });
      assert.deepEqual(set.settings.computers[0]?.roster?.route, set.route);
      const after = await setup.probe({ id });
      assert.ok(after.reachable);
      assert.deepEqual(after.route, set.route);
      const offline = new CloudSetupService({
        configPath,
        rosterPath,
        exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host x port 22: Operation timed out", timedOut: false, spawnError: null }),
        requestSidebarSync: () => undefined,
      });
      assert.equal((await offline.probe({ id })).reachable, false);
      assert.deepEqual((await offline.get()).computers[0]?.roster?.route, set.route);
      const failed = await offline.setRoute(id, { kind: "direct", address: "dev@10.0.0.5" });
      assert.ok(!failed.ok && failed.failure === "offline");
    } finally {
      await rig.cleanup();
    }
  });
});

describe("Orbita 自己装常驻转发：密码登录是闸", () => {
  const denied = (stderr: string): LocalRunResult => ({ code: 255, stdout: "", stderr, timedOut: false, spawnError: null });

  test("只收钥匙：交给助手装，sshd 端口取这台地址里的", async () => {
    const { route, calls, dir } = await service({ ssh: "dev@100.64.0.10:2201" });
    try {
      const result = await route.tunnelInstall("gpubox", RELAY, 2200);
      assert.equal(result.ok, true);
      assert.deepEqual(calls.installed, [{ id: "gpubox", target: { relay: RELAY, relaySshPort: 2200, sshdPort: 2201 } }]);
      assert.deepEqual(calls.loopback, [["gpubox", 2201]], "先在那台上问了一次本机的登录方式");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("还收密码登录：password-on，不装；说出它还收哪几种", async () => {
    const { route, calls, dir } = await service({ run: denied("dev@100.64.0.10: Permission denied (publickey,password).") });
    try {
      const result = await route.tunnelInstall("gpubox", RELAY, 22);
      assert.deepEqual(result, { ok: false, failure: "password-on", detail: "this linked computer still accepts: publickey, password" });
      assert.deepEqual(calls.installed, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("问不出来（本机 sshd 不应、那边的助手问不了）：password-unknown，也不装", async () => {
    for (const run of [denied("ssh: connect to host localhost port 22: Connection refused"), { code: null, stdout: "", stderr: "", timedOut: false, spawnError: "unavailable: unknown command relay-auth" }]) {
      const { route, calls, dir } = await service({ run });
      try {
        const result = await route.tunnelInstall("gpubox", RELAY, 22);
        assert.equal(result.ok ? "ok" : result.failure, "password-unknown");
        assert.deepEqual(calls.installed, []);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("没有这台：not-found，不问也不装", async () => {
    const { route, calls, dir } = await service({});
    try {
      const result = await route.tunnelInstall("nope", RELAY, 22);
      assert.equal(result.ok ? "ok" : result.failure, "not-found");
      assert.deepEqual(calls.ran, []);
      assert.deepEqual(calls.loopback, []);
      assert.deepEqual(calls.installed, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("删中转站那条线路：连带删指向它的常驻转发", () => {
  const relayLine = { kind: "relay" as const, address: "dev@relay.example.net:2222", relay: RELAY };
  const direct = { kind: "direct" as const, address: "dev@10.0.0.5" };

  function deps(options: { removed?: boolean; tunnelFails?: boolean } = {}) {
    const removedTunnels: { id: string; relay: { host: string; port: number } }[] = [];
    const removedLines: string[] = [];
    return {
      removedTunnels,
      removedLines,
      deps: {
        lines: async () => [direct, relayLine],
        remove: async (_id: string, address: string) => {
          removedLines.push(address);
          return options.removed === false ? { ok: false as const, failure: "not-manager" } : { ok: true as const };
        },
        removeTunnel: async (id: string, relay: { host: string; port: number }) => {
          removedTunnels.push({ id, relay });
          if (options.tunnelFails === true) throw new Error("ssh broke");
          return { ok: true as const, removed: true, tunnel: { state: "absent" as const } };
        },
      },
    };
  }

  test("删的是中转站那条：删转发，只带中转站与端口（钥匙由助手留着）", async () => {
    const { deps: d, removedTunnels } = deps();
    assert.deepEqual(await removeLineAndTunnel(d, "gpubox", "dev@RELAY.example.net:2222"), { ok: true });
    assert.deepEqual(removedTunnels, [{ id: "gpubox", relay: { host: "relay.example.net", port: 2222 } }]);
  });

  test("删的是别的线路、或者删线路没成：不碰转发", async () => {
    const other = deps();
    await removeLineAndTunnel(other.deps, "gpubox", "dev@10.0.0.5");
    assert.deepEqual(other.removedTunnels, []);
    const refused = deps({ removed: false });
    assert.deepEqual(await removeLineAndTunnel(refused.deps, "gpubox", "dev@relay.example.net:2222"), { ok: false, failure: "not-manager" });
    assert.deepEqual(refused.removedTunnels, []);
  });

  test("删转发失败不影响删线路的结果", async () => {
    const broken = deps({ tunnelFails: true });
    assert.deepEqual(await removeLineAndTunnel(broken.deps, "gpubox", "dev@relay.example.net:2222"), { ok: true });
    assert.equal(broken.removedTunnels.length, 1);
  });
});
