/**
 * 助手脚本里的线路（route-set、probe 带回的 route）：真 python3 跑 HELPER_SOURCE，走 test-rig 的执行器。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

beforeEach(async () => {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
  helperPath = await ensureHelper(rig.exec, "local");
});

after(async () => {
  for (const each of rigs) await each.cleanup();
});

async function run(cmd: string, args: Record<string, unknown>): Promise<Reply> {
  assert.ok(rig !== null);
  const result = await rig.exec({ target: "local", command: helperCommand(helperPath), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
  const line = result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  return JSON.parse(line) as Reply;
}

function data(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

async function probeRoute(): Promise<unknown> {
  return data(await run("probe", { identityId: ALEX }))["route"];
}

/** Alex 是管理员（第一个起名），Sam 是成员 */
async function team(): Promise<void> {
  data(await run("name-set", { identityId: ALEX, name: "Alex Lin" }));
  data(await run("name-set", { identityId: SAM, name: "Sam Lee" }));
}

const RELAY = { host: "relay.example.net", port: 2222, account: "tunnel" };

describe("助手：线路", () => {
  test("还没定：probe 带回 route: null", async () => {
    await team();
    assert.equal(await probeRoute(), null);
  });

  test("管理员定 Tailscale：存下、probe 读回来；文件 0600、没有残留的临时文件", async () => {
    await team();
    const set = data(await run("route-set", { identityId: ALEX, route: { kind: "tailscale", address: "dev@gpubox.example.ts.net" } }));
    assert.deepEqual(set["route"], { kind: "tailscale", address: "dev@gpubox.example.ts.net" });
    assert.deepEqual(await probeRoute(), { kind: "tailscale", address: "dev@gpubox.example.ts.net" });
    const dir = join(home, ".orbita-shared");
    const stored = JSON.parse(await readFile(join(dir, "route.json"), "utf8")) as { route: Record<string, unknown> };
    assert.equal(stored.route["setBy"], ALEX);
    assert.equal(typeof stored.route["updatedAt"], "number");
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes(".tmp")), []);
  });

  test("中转站：地址由助手拼成 <登录名>@<中转站>:<端口>", async () => {
    await team();
    const set = data(await run("route-set", { identityId: ALEX, route: { kind: "relay", relay: RELAY, address: "evil@x" } }));
    const user = userInfo().username;
    assert.deepEqual(set["route"], { kind: "relay", address: `${user}@relay.example.net:2222`, relay: RELAY });
    assert.deepEqual(await probeRoute(), set["route"]);
  });

  test("成员定不了（not-manager）、没起名的定不了（no-identity），线路不动", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: { kind: "direct", address: "dev@10.0.0.5" } }));
    const member = await run("route-set", { identityId: SAM, route: { kind: "tailscale", address: "dev@x" } });
    assert.equal(member.error?.code, "not-manager");
    const stranger = await run("route-set", { identityId: "c".repeat(32), route: { kind: "tailscale", address: "dev@x" } });
    assert.equal(stranger.error?.code, "no-identity");
    assert.deepEqual(await probeRoute(), { kind: "direct", address: "dev@10.0.0.5" });
  });

  test("校验：不合格的种类、地址、中转站三样一律 invalid，什么都不写", async () => {
    await team();
    const bad: unknown[] = [
      { kind: "vpn", address: "dev@x" },
      { kind: "direct", address: "dev@x; rm -rf ~" },
      { kind: "direct", address: "-oProxyCommand=sh" },
      { kind: "direct", address: "dev@x:0" },
      { kind: "direct", address: "dev@x:70000" },
      { kind: "direct", address: "a@b@c" },
      { kind: "tailscale", address: "dev@$(id)" },
      { kind: "relay", relay: { ...RELAY, host: "-oProxyCommand=sh" } },
      { kind: "relay", relay: { ...RELAY, host: "-relay.example.net" } },
      { kind: "relay", relay: { ...RELAY, host: "-p2222" } },
      { kind: "relay", relay: { ...RELAY, host: "relay example" } },
      { kind: "relay", relay: { ...RELAY, host: "x".repeat(254) } },
      { kind: "relay", relay: { ...RELAY, port: 0 } },
      { kind: "relay", relay: { ...RELAY, port: 65536 } },
      { kind: "relay", relay: { ...RELAY, port: true } },
      { kind: "relay", relay: { ...RELAY, port: "2222" } },
      { kind: "relay", relay: { ...RELAY, account: "Root" } },
      { kind: "relay", relay: { ...RELAY, account: "t;id" } },
      { kind: "relay" },
    ];
    for (const route of bad) {
      const reply = await run("route-set", { identityId: ALEX, route });
      assert.equal(reply.error?.code, "invalid", JSON.stringify(route));
    }
    assert.equal(await probeRoute(), null);
  });

  test("改名册（改名、设标记、起新名字）不碰线路", async () => {
    await team();
    data(await run("route-set", { identityId: ALEX, route: { kind: "tailscale", address: "dev@100.64.0.10" } }));
    data(await run("name-set", { identityId: ALEX, name: "Alexander" }));
    data(await run("mark-set", { identityId: ALEX, personId: SAM, mark: "manager", value: true }));
    data(await run("name-set", { identityId: "d".repeat(32), name: "jordan" }));
    assert.deepEqual(await probeRoute(), { kind: "tailscale", address: "dev@100.64.0.10" });
    // 新设的管理员 Sam 也能改
    data(await run("route-set", { identityId: SAM, route: { kind: "direct", address: "dev@10.0.0.5" } }));
    assert.deepEqual(await probeRoute(), { kind: "direct", address: "dev@10.0.0.5" });
  });

  test("磁盘上的线路被改坏了：读成没定", async () => {
    await team();
    const dir = join(home, ".orbita-shared");
    await mkdir(dir, { recursive: true });
    for (const content of [
      "{",
      JSON.stringify({ route: { kind: "direct", address: "dev@x y" } }),
      JSON.stringify({ route: { kind: "relay", address: "dev@r:1", relay: { host: "r", port: 1 } } }),
      JSON.stringify({ route: { kind: "relay", address: "dev@relay.example.net:2222", relay: { host: "-relay.example.net", port: 2222, account: "tunnel" } } }),
    ]) {
      await writeFile(join(dir, "route.json"), content);
      assert.equal(await probeRoute(), null, content);
    }
  });
});
