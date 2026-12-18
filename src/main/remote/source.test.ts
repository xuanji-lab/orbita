import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { downgradeStaleWaiting, syncRemote, STALE_WAITING_MS } from "./source.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";

const NOW = 1_800_000_000_000;
/** 我在 gpubox 上的身份；labbox 上是另一个、互不相干的 id（身份按云电脑各算各的） */
const ME_AUTHOR = { id: "a".repeat(32), name: "Alex Lin" };
const ME_ON_LABBOX = { id: "c".repeat(32), name: "小林" };
const SAM = { id: "b".repeat(32), name: "Sam Lee" };

const GPUBOX: RemoteHostConfig = { id: "gpubox", name: "gpubox", ssh: "100.64.0.10", claudeConfigDir: null, claudePath: null, me: ME_AUTHOR };
const LABBOX: RemoteHostConfig = { id: "labbox", name: "labbox", ssh: "dev2@100.64.0.11", claudeConfigDir: null, claudePath: null, me: ME_ON_LABBOX };
const CONFIG: RemoteConfig = { hosts: [GPUBOX, LABBOX], links: [] };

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
  list?: (target: string, args: Record<string, unknown>) => SshExecResult;
}): { exec: (request: SshExecRequest) => Promise<SshExecResult>; calls: string[] } {
  const calls: string[] = [];
  const exec = (request: SshExecRequest): Promise<SshExecResult> => {
    calls.push(`${request.target} :: ${request.command.slice(0, 60)}`);
    if (request.command.startsWith("test -f")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("mkdir -p")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("python3 ")) {
      const encoded = /'([A-Za-z0-9_-]+={0,2})'/.exec(request.command)?.[1] ?? "";
      const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { cmd: string; args: Record<string, unknown> };
      if (payload.cmd === "list") {
        return Promise.resolve(handlers.list?.(request.target, payload.args) ?? okResult({ workspaces: [], me: null }));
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
  test("两台主机并行组装：名单来自服务器（名字两边一致），missing 透传；「我」按主机各算各的", async () => {
    const asked: Record<string, unknown>[] = [];
    const { exec } = fakeExecutor({
      list: (target, args) => {
        asked.push({ target, ...args });
        if (target === "100.64.0.10") {
          return okResult({
            me: ME_AUTHOR,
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
        return okResult({ me: ME_ON_LABBOX, workspaces: [workspace("/home/dev2/game", [session("44444444-4444-4444-8444-444444444444")])] });
      },
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, now: NOW, previous: null });
    // 每台只带本机记着的这台上的 id 去问（不带名字、主机名、设备名）
    assert.deepEqual(
      asked.sort((a, b) => String(a["target"]).localeCompare(String(b["target"]))),
      [
        { target: "100.64.0.10", identityId: ME_AUTHOR.id },
        { target: "dev2@100.64.0.11", identityId: ME_ON_LABBOX.id },
      ],
    );
    assert.deepEqual(
      snapshot.workspaces.map((w) => [w.host, w.me]),
      [
        ["gpubox", ME_AUTHOR.id],
        ["gpubox", ME_AUTHOR.id],
        ["labbox", ME_ON_LABBOX.id],
      ],
    );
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
      workspaces: [
        {
          id: "ws-000000000001",
          host: "gpubox",
          dir: "/home/dev/ddpm",
          name: "扩散模型泛化",
          me: ME_AUTHOR.id,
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
          : okResult({ workspaces: [], me: ME_ON_LABBOX }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, now: NOW, previous });
    const ddpm = snapshot.workspaces.find((w) => w.dir === "/home/dev/ddpm");
    assert.equal(ddpm?.connection.status, "offline");
    assert.deepEqual(ddpm?.connection.status === "offline" ? [ddpm.connection.reason, ddpm.connection.syncedAt] : null, [
      "refused",
      NOW - 60_000,
    ]);
    assert.equal(ddpm?.sessions.length, 1); // 上一次同步到的留下了
    assert.equal(ddpm?.name, "扩散模型泛化"); // 名字也留下
    assert.equal(ddpm?.me, ME_AUTHOR.id); // 连不上：「我」沿用上次同步到的，不丢、不变成没起名
    const labboxworkspaces = snapshot.workspaces.filter((w) => w.host === "labbox");
    assert.ok(labboxworkspaces.every((w) => w.connection.status === "online"));
  });

  test("全部连不上、从没连上过：没有工作区可留；本机配置里记着的身份原样不动", async () => {
    const { exec } = fakeExecutor({ list: () => sshFailure("ssh: connect to host x port 22: Connection refused") });
    const config: RemoteConfig = structuredClone(CONFIG);
    const snapshot = await syncRemote(exec, { config, now: NOW, previous: null });
    assert.equal(snapshot.workspaces.length, 0);
    assert.deepEqual(config, CONFIG);
  });

  test("没起名（本机没记 id）或名册里没有我的 id：工作区的 me 是 null；助手回了别人的 id 也不认", async () => {
    const config: RemoteConfig = { hosts: [{ ...GPUBOX, me: null }, LABBOX], links: [] };
    const asked: Record<string, unknown>[] = [];
    const { exec } = fakeExecutor({
      list: (target, args) => {
        asked.push(args);
        // gpubox：没带 id 来问，助手回 me: null；labbox：带了 id，但助手回的是另一个人（不该被当成我）
        return target === "100.64.0.10"
          ? okResult({ me: null, workspaces: [workspace("/home/dev/ddpm", [])] })
          : okResult({ me: SAM, workspaces: [workspace("/home/dev2/game", [])] });
      },
    });
    const snapshot = await syncRemote(exec, { config, now: NOW, previous: null });
    assert.ok(asked.some((args) => !("identityId" in args)));
    assert.deepEqual(
      snapshot.workspaces.map((w) => [w.host, w.me]),
      [
        ["gpubox", null],
        ["labbox", null],
      ],
    );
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
    const snapshot = await syncRemote(exec, { config: CONFIG, now: NOW, previous: null });
    assert.equal(snapshot.workspaces[0]?.sessions[0]?.state, "idle");
  });
});
