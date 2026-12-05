import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import { downgradeStaleWaiting, syncRemote, STALE_WAITING_MS } from "./source.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";

const NOW = 1_800_000_000_000;
const ME_AUTHOR = { id: "me@example.com", name: "Alex Lin", device: "my-macbook", verified: true };
const SAM = { id: "partner@example.com", name: "Sam Lee", device: "sams-mac", verified: true };

const CONFIG: RemoteConfig = {
  hosts: [
    { id: "gpubox", name: "gpubox", ssh: "100.64.0.10", claudeConfigDir: null, claudePath: null },
    { id: "labbox", name: "labbox", ssh: "dev2@100.64.0.11", claudeConfigDir: null, claudePath: null },
  ],
  meName: "Alex",
};

function okResult(data: unknown): SshExecResult {
  return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
}

function session(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `会话 ${id.slice(0, 4)}`,
    state: "waiting",
    lastActiveAt: NOW - 60_000,
    author: null,
    drivenBy: null,
    lastDrivenBy: null,
    ...overrides,
  };
}

function workspace(dir: string, sessions: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `ws-${dir.length}`, dir, name: dir.slice(dir.lastIndexOf("/") + 1), missing: false, sessions, ...overrides };
}

/** 假执行器：认得 ensureHelper 的 test -f / 上传，与 python3 助手调用（解 base64url 分发） */
function fakeExecutor(handlers: {
  whoami?: (target: string) => SshExecResult;
  list?: (target: string) => SshExecResult;
}): { exec: (request: SshExecRequest) => Promise<SshExecResult>; calls: string[] } {
  const calls: string[] = [];
  const exec = (request: SshExecRequest): Promise<SshExecResult> => {
    calls.push(`${request.target} :: ${request.command.slice(0, 60)}`);
    if (request.command.startsWith("test -f")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("mkdir -p")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("python3 ")) {
      const encoded = /'([A-Za-z0-9_-]+={0,2})'/.exec(request.command)?.[1] ?? "";
      const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { cmd: string };
      if (payload.cmd === "whoami") {
        return Promise.resolve(handlers.whoami?.(request.target) ?? okResult(ME_AUTHOR));
      }
      if (payload.cmd === "list") {
        return Promise.resolve(handlers.list?.(request.target) ?? okResult({ workspaces: [] }));
      }
    }
    return Promise.resolve({ code: 2, stdout: "", stderr: `假执行器不认识：${request.command}`, timedOut: false, spawnError: null });
  };
  return { exec, calls };
}

function sshFailure(stderr: string): SshExecResult {
  return { code: 255, stdout: "", stderr, timedOut: false, spawnError: null };
}

describe("downgradeStaleWaiting", () => {
  test("waiting 超 24 小时降 idle；不到 24 小时、别的状态不动", () => {
    const base = { state: "waiting" as const, lastActiveAt: NOW - STALE_WAITING_MS - 1 };
    assert.equal(downgradeStaleWaiting(base, NOW).state, "idle");
    assert.equal(downgradeStaleWaiting({ ...base, lastActiveAt: NOW - 1000 }, NOW).state, "waiting");
    assert.equal(downgradeStaleWaiting({ ...base, state: "running" as const }, NOW).state, "running");
    assert.equal(downgradeStaleWaiting({ ...base, state: "failed" as const }, NOW).state, "failed");
  });
});

describe("syncRemote", () => {
  test("两台主机并行组装：名单来自服务器（名字两边一致），missing 透传，me 用 whoami 的身份", async () => {
    const { exec } = fakeExecutor({
      list: (target) => {
        if (target === "100.64.0.10") {
          return okResult({
            workspaces: [
              workspace("/home/dev/ddpm", [
                session("11111111-1111-4111-8111-111111111111", { author: ME_AUTHOR, lastDrivenBy: SAM }),
                session("22222222-2222-4222-8222-222222222222"),
                { id: "not-a-uuid", title: "坏", state: "idle", lastActiveAt: NOW }, // 丢
              ], { name: "扩散模型泛化" }),
              workspace("/home/dev/已被删掉", [], { missing: true }),
            ],
          });
        }
        return okResult({ workspaces: [workspace("/home/dev2/game", [session("44444444-4444-4444-8444-444444444444")])] });
      },
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, hostname: "test-mac", now: NOW, previous: null, whoamiCache: new Map() });
    assert.equal(snapshot.me, ME_AUTHOR.id);
    assert.deepEqual(
      snapshot.workspaces.map((w) => [w.host, w.dir, w.name, w.connection.status, w.sessions.length, w.missing === true]),
      [
        ["gpubox", "/home/dev/ddpm", "扩散模型泛化", "online", 2, false],
        ["gpubox", "/home/dev/已被删掉", "已被删掉", "online", 0, true],
        ["labbox", "/home/dev2/game", "game", "online", 1, false],
      ],
    );
    const first = snapshot.workspaces[0]?.sessions[0];
    assert.equal(first?.author?.id, ME_AUTHOR.id);
    assert.equal(first?.lastDrivenBy?.id, SAM.id); // 最后一轮是 Sam 发的话
    assert.equal(first?.host, "gpubox");
    assert.equal(first?.dir, "/home/dev/ddpm");
  });

  test("一台主机连不上：它的工作区标 offline 留旧会话，别台照常 online", async () => {
    const previous: RemoteSnapshot = {
      me: ME_AUTHOR.id,
      workspaces: [
        {
          host: "gpubox",
          dir: "/home/dev/ddpm",
          name: "扩散模型泛化",
          connection: { status: "online", syncedAt: NOW - 60_000 },
          sessions: [
            {
              host: "gpubox",
              dir: "/home/dev/ddpm",
              id: "11111111-1111-4111-8111-111111111111",
              title: "旧会话",
              author: null,
              state: "waiting",
              lastActiveAt: NOW - 120_000,
              drivenBy: null,
              lastDrivenBy: null,
            },
          ],
        },
      ],
    };
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10"
          ? sshFailure("ssh: connect to host 100.64.0.10 port 22: Connection refused")
          : okResult({ workspaces: [] }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, hostname: "test-mac", now: NOW, previous, whoamiCache: new Map() });
    const ddpm = snapshot.workspaces.find((w) => w.dir === "/home/dev/ddpm");
    assert.equal(ddpm?.connection.status, "offline");
    assert.deepEqual(ddpm?.connection.status === "offline" ? [ddpm.connection.reason, ddpm.connection.syncedAt] : null, [
      "refused",
      NOW - 60_000,
    ]);
    assert.equal(ddpm?.sessions.length, 1); // 上一次同步到的留下了
    assert.equal(ddpm?.name, "扩散模型泛化"); // 名字也留下
    const labboxworkspaces = snapshot.workspaces.filter((w) => w.host === "labbox");
    assert.ok(labboxworkspaces.every((w) => w.connection.status === "online"));
    assert.equal(snapshot.me, ME_AUTHOR.id);
  });

  test("全部连不上：me 沿用上次的；上次也没有就按配置自报", async () => {
    const { exec } = fakeExecutor({
      whoami: () => sshFailure("ssh: connect to host x port 22: Connection refused"),
      list: () => sshFailure("ssh: connect to host x port 22: Connection refused"),
    });
    const withPrevious = await syncRemote(exec, {
      config: CONFIG,
      hostname: "test-mac",
      now: NOW,
      previous: { me: "partner@example.com", workspaces: [] },
      whoamiCache: new Map(),
    });
    assert.equal(withPrevious.me, "partner@example.com");
    const withoutPrevious = await syncRemote(exec, {
      config: CONFIG,
      hostname: "test-mac",
      now: NOW,
      previous: null,
      whoamiCache: new Map(),
    });
    assert.equal(withoutPrevious.me, "claimed:Alex");
    assert.equal(withoutPrevious.workspaces.length, 0); // 从没连上过：没有旧工作区可留
  });

  test("verified 身份跨同步缓存（每台主机查一次，之后不再查）", async () => {
    let whoamiCalls = 0;
    const { exec } = fakeExecutor({
      whoami: () => {
        whoamiCalls += 1;
        return okResult(ME_AUTHOR);
      },
    });
    const cache = new Map();
    const input = { config: CONFIG, hostname: "test-mac", now: NOW, previous: null, whoamiCache: cache };
    await syncRemote(exec, input);
    await syncRemote(exec, input);
    assert.equal(whoamiCalls, 2); // 两台主机各查一次；第二次同步全走缓存
    assert.equal(cache.get("gpubox")?.id, ME_AUTHOR.id);
    assert.equal(cache.get("labbox")?.id, ME_AUTHOR.id);
  });

  test("whoami 挂了 list 照样出：工作区 online，me 回退自报", async () => {
    const { exec } = fakeExecutor({
      whoami: () => ({
        code: 1,
        stdout: `${JSON.stringify({ ok: false, error: { code: "boom", message: "tailscale 疯了" } })}\n`,
        stderr: "",
        timedOut: false,
        spawnError: null,
      }),
      list: () => okResult({ workspaces: [workspace("/home/dev/ddpm", [])] }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, hostname: "test-mac", now: NOW, previous: null, whoamiCache: new Map() });
    assert.ok(snapshot.workspaces.every((w) => w.connection.status === "online"));
    assert.equal(snapshot.me, "claimed:Alex");
  });

  test("waiting 超 24 小时的会话在快照里已是 idle", async () => {
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10"
          ? okResult({
              workspaces: [
                workspace("/home/dev/ddpm", [
                  session("55555555-5555-4555-8555-555555555555", { lastActiveAt: NOW - STALE_WAITING_MS - 1000 }),
                ]),
              ],
            })
          : okResult({ workspaces: [] }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, hostname: "test-mac", now: NOW, previous: null, whoamiCache: new Map() });
    assert.equal(snapshot.workspaces[0]?.sessions[0]?.state, "idle");
  });
});
