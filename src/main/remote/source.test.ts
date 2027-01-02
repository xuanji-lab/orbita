import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { downgradeStaleWaiting, syncRemote, STALE_WAITING_MS } from "./source.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { NO_NOTES } from "./notes.ts";
import { helperRequestOf } from "./test-rig.ts";

const NOW = 1_800_000_000_000;
/** 我在 gpubox 上的身份；labbox 上是另一个、互不相干的 id（身份按互联电脑各算各的） */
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
    ...overrides,
  };
}

function workspace(dir: string, sessions: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `ws-${dir.length}`, dir, name: dir.slice(dir.lastIndexOf("/") + 1), missing: false, sessions, ...overrides };
}

function fakeExecutor(handlers: {
  list?: (target: string, args: Record<string, unknown>) => SshExecResult;
}): { exec: (request: SshExecRequest) => Promise<SshExecResult>; calls: string[] } {
  const calls: string[] = [];
  const exec = (request: SshExecRequest): Promise<SshExecResult> => {
    calls.push(`${request.target} :: ${request.command.slice(0, 60)}`);
    if (request.command.startsWith("test -f")) return Promise.resolve(okResult(null));
    if (request.command.startsWith("mkdir -p")) return Promise.resolve(okResult(null));
    const payload = helperRequestOf(request);
    if (payload !== null) {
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
                // 老版本助手还会回 drivenBy / lastDrivenBy：照收，不带进摘要
                session("11111111-1111-4111-8111-111111111111", { author: ME_AUTHOR, drivenBy: SAM, lastDrivenBy: SAM }),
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
    assert.equal(Reflect.has(first ?? {}, "lastDrivenBy"), false);
    assert.equal(Reflect.has(first ?? {}, "drivenBy"), false);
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
            },
          ],
          notes: NO_NOTES,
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
    assert.equal(ddpm?.sessions.length, 1);
    assert.equal(ddpm?.name, "扩散模型泛化");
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

describe("syncRemote：镜像会话（别人本机会话的副本）", () => {
  const LINK = "lk-00000000000000a1";
  const OWN_LINK = "lk-00000000000000b2";
  function mirror(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id,
      linkId: LINK,
      ownerId: SAM.id,
      owner: SAM,
      title: "调参记录",
      format: { name: "orbita.session-jsonl", version: 1 },
      changedAt: CLOUD_NOW - 30_000,
      syncedAt: CLOUD_NOW - 20_000,
      aliveAt: CLOUD_NOW - 10_000,
      running: false,
      ...overrides,
    };
  }
  /** 互联电脑的钟比本机快 1 小时：时刻要换到本机钟 */
  const CLOUD_NOW = NOW + 3_600_000;
  const A = "aaaaaaaa-1111-4111-8111-111111111111";
  const B = "bbbbbbbb-2222-4222-8222-222222222222";
  const C = "cccccccc-3333-4333-8333-333333333333";
  const D = "dddddddd-4444-4444-8444-444444444444";
  const E = "eeeeeeee-5555-4555-8555-555555555555";

  test("翻成带来历的摘要：时刻换到本机钟；主人不在线不说在跑；名册对不上不署名；本机自己的关联不出现；格式不认识照列", async () => {
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10"
          ? okResult({
              me: ME_AUTHOR,
              now: CLOUD_NOW,
              workspaces: [
                workspace("/home/dev/ddpm", [session("11111111-1111-4111-8111-111111111111")], {
                  mirrors: [
                    mirror(A, { running: true }),
                    mirror(B, { running: true, aliveAt: CLOUD_NOW - 10 * 60_000 }),
                    mirror(C, { owner: { id: "f".repeat(32), name: "冒名" } }),
                    mirror(D, { linkId: OWN_LINK }),
                    mirror(E, { format: { name: "orbita.session-jsonl", version: 9 } }),
                    mirror("../../etc/passwd"),
                    mirror("ffffffff-6666-4666-8666-666666666666", { linkId: "../lk" }),
                  ],
                }),
              ],
            })
          : okResult({ workspaces: [], me: null }),
    });
    const config: RemoteConfig = {
      hosts: [GPUBOX, LABBOX],
      links: [
        { linkId: OWN_LINK, localWorkspaceId: "w", computerId: "gpubox", cloudWorkspaceId: "ws-x", cloudWorkspaceName: "x", ownerId: ME_AUTHOR.id, linkedAt: 1, pendingUnlink: false },
      ],
    };
    const snapshot = await syncRemote(exec, { config, now: NOW, previous: null });
    const rows = snapshot.workspaces[0]?.sessions ?? [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.deepEqual([...byId.keys()].sort(), ["11111111-1111-4111-8111-111111111111", A, B, C, E].sort());
    const a = byId.get(A);
    assert.deepEqual(a?.origin, { kind: "mirror", linkId: LINK, syncedAt: NOW - 20_000, ownerOnline: true, readable: true });
    assert.equal(a?.state, "running");
    assert.equal(a?.lastActiveAt, NOW - 30_000);
    assert.deepEqual(a?.author, SAM);
    assert.equal(byId.get(B)?.state, "idle", "主人不在线：link.json 写着在跑也不说在跑");
    assert.equal(byId.get(B)?.origin?.ownerOnline, false);
    assert.equal(byId.get(C)?.author, null, "owner 与 ownerId 对不上：不挂到别人名下");
    assert.equal(byId.get(E)?.origin?.readable, false);
    assert.equal(snapshot.workspaces[0]?.sessions[0]?.id, A, "与云端会话按最后活动混排");
  });

  test("归档标记：archived === true 才带 origin.archived；老助手不回这个键、或不是 true，都当没归档", async () => {
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10"
          ? okResult({
              me: ME_AUTHOR,
              now: CLOUD_NOW,
              workspaces: [workspace("/home/dev/ddpm", [], { mirrors: [mirror(A, { archived: true }), mirror(B), mirror(C, { archived: "true" })] })],
            })
          : okResult({ workspaces: [], me: null }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, now: NOW, previous: null });
    const byId = new Map((snapshot.workspaces[0]?.sessions ?? []).map((row) => [row.id, row]));
    assert.equal(byId.get(A)?.origin?.archived, true);
    assert.equal(byId.get(B)?.origin !== undefined && "archived" in byId.get(B)!.origin!, false);
    assert.equal(byId.get(C)?.origin?.archived, undefined);
  });

  test("聊天标记：chat === true 才带 origin.chat；老助手不回这个键、或不是 true，都当智能体会话照列", async () => {
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10"
          ? okResult({
              me: ME_AUTHOR,
              now: CLOUD_NOW,
              workspaces: [workspace("/home/dev/ddpm", [], { mirrors: [mirror(A, { chat: true }), mirror(B), mirror(C, { chat: "chat" })] })],
            })
          : okResult({ workspaces: [], me: null }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, now: NOW, previous: null });
    const byId = new Map((snapshot.workspaces[0]?.sessions ?? []).map((row) => [row.id, row]));
    assert.equal(byId.get(A)?.origin?.chat, true);
    assert.equal(byId.get(B)?.origin !== undefined && "chat" in byId.get(B)!.origin!, false);
    assert.equal(byId.get(C)?.origin?.chat, undefined);
    assert.equal(byId.size, 3);
  });

  test("经引用标记：referred === true 才带 origin.referred；老助手不回这个键照列", async () => {
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10"
          ? okResult({
              me: ME_AUTHOR,
              now: CLOUD_NOW,
              workspaces: [workspace("/home/dev/ddpm", [], { mirrors: [mirror(A, { referred: true }), mirror(B), mirror(C, { referred: "yes" })] })],
            })
          : okResult({ workspaces: [], me: null }),
    });
    const snapshot = await syncRemote(exec, { config: CONFIG, now: NOW, previous: null });
    const byId = new Map((snapshot.workspaces[0]?.sessions ?? []).map((row) => [row.id, row]));
    assert.equal(byId.get(A)?.origin?.referred, true);
    assert.equal(byId.get(B)?.origin !== undefined && "referred" in byId.get(B)!.origin!, false);
    assert.equal(byId.get(C)?.origin?.referred, undefined);
  });

  test("老助手没回 now：副本照列，一律按主人不在线；连不上时沿用的旧副本不说在跑、不说主人在线", async () => {
    const { exec } = fakeExecutor({
      list: (target) =>
        target === "100.64.0.10" ? okResult({ me: ME_AUTHOR, workspaces: [workspace("/home/dev/ddpm", [], { mirrors: [mirror(A, { running: true })] })] }) : okResult({ workspaces: [], me: null }),
    });
    const first = await syncRemote(exec, { config: CONFIG, now: NOW, previous: null });
    assert.equal(first.workspaces[0]?.sessions[0]?.state, "idle");
    assert.equal(first.workspaces[0]?.sessions[0]?.origin?.ownerOnline, false);
    const running: RemoteSnapshot = {
      workspaces: (first.workspaces ?? []).map((w) => ({
        ...w,
        sessions: w.sessions.map((s) => (s.origin === undefined ? s : { ...s, state: "running" as const, origin: { ...s.origin, ownerOnline: true } })),
      })),
    };
    const { exec: down } = fakeExecutor({ list: () => sshFailure("ssh: connect to host x port 22: Connection refused") });
    const offline = await syncRemote(down, { config: CONFIG, now: NOW + 5000, previous: running });
    const row = offline.workspaces[0]?.sessions[0];
    assert.equal(row?.state, "idle");
    assert.equal(row?.origin?.ownerOnline, false);
    assert.equal(row?.origin?.syncedAt, first.workspaces[0]?.sessions[0]?.origin?.syncedAt);
  });
});

describe("syncRemote：整次 list 因一份记录读不出而失败", () => {
  for (const shown of ["~/.orbita-shared/workspaces.json", "~/.claude/projects/-home-dev-ddpm"]) {
    test(`${shown}：上一份快照里那台的工作区留着、带的正好是这一条路径，第一次、第二次同步都是`, async () => {
      let failing = false;
      const { exec } = fakeExecutor({
        list: () =>
          failing
            ? { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code: "unreadable-file", message: `${shown} exists but could not be read; it was left as it is` } })}\n`, stderr: "", timedOut: false, spawnError: null }
            : okResult({ me: ME_AUTHOR, workspaces: [workspace("/home/dev/ddpm", [session("11111111-1111-4111-8111-111111111111")])] }),
      });
      const config: RemoteConfig = { hosts: [GPUBOX], links: [] };
      let snapshot = await syncRemote(exec, { config, now: NOW, previous: null });
      assert.equal(snapshot.workspaces[0]?.recordsUnreadable, undefined);
      failing = true;
      for (const round of [1, 2]) {
        snapshot = await syncRemote(exec, { config, now: NOW + round, previous: snapshot });
        assert.deepEqual(snapshot.workspaces.map((w) => [w.dir, w.recordsUnreadable]), [["/home/dev/ddpm", [shown]]], `sync ${String(round)}`);
      }
    });
  }
});
