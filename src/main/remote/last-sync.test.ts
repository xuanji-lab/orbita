import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LinkedSubInfo } from "../../shared/linked-sub.ts";
import type { RemoteAgentInfo } from "../../shared/remote-agent.ts";
import type { NoteAnchor, RemoteNote, RemoteWorkspaceNotes } from "../../shared/remote-notes.ts";
import type { RemoteAttachedDir, RemoteMirrorOrigin, RemoteSessionSummary, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import { LastSyncStore } from "./last-sync.ts";

const T = 1_800_000_000_000;
const ME = "a".repeat(32);
const SAM = { id: "b".repeat(32), name: "Sam Lee" };

function ws(dir: string, extra: Partial<RemoteWorkspace> = {}): RemoteWorkspace {
  return {
    id: `ws-${dir.length.toString(16).padStart(12, "0")}`,
    host: "gpubox",
    dir,
    name: dir.slice(dir.lastIndexOf("/") + 1),
    me: ME,
    connection: { status: "online", syncedAt: T },
    sessions: [
      { host: "gpubox", dir, id: "11111111-1111-4111-8111-111111111111", title: "推第 3 节", author: { id: ME, name: "Alex Lin" }, state: "waiting", lastActiveAt: T - 1000 },
      { host: "gpubox", dir, id: "22222222-2222-4222-8222-222222222222", title: "调参", author: null, state: "failed", lastActiveAt: T - 2000 },
      {
        host: "gpubox",
        dir,
        id: "33333333-3333-4333-8333-333333333333",
        title: "副本",
        author: SAM,
        state: "idle",
        lastActiveAt: T - 3000,
        origin: { kind: "mirror", linkId: "lk-00000000000000a1", syncedAt: T - 500, ownerOnline: true, readable: true, archived: true, chat: true },
      },
    ],
    notes: {
      items: [
        {
          id: "0123456789abcdef",
          from: { id: SAM.id, name: "Sam Lee" },
          to: "everyone",
          text: "周六重启",
          at: T - 9000,
          about: null,
          state: "done",
          doneBy: { id: ME, name: null },
          doneAt: T - 100,
          seen: false,
        },
      ],
      truncated: true,
      people: [SAM],
    },
    ...extra,
  };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-last-sync-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function files(): Promise<string[]> {
  return (await readdir(dir)).sort();
}

describe("存与取", () => {
  test("原样读回（会话、副本来历、留言）；连接是那次同步的 online + 同步时刻；重启（新实例）照样读得到", async () => {
    const store = new LastSyncStore({ dir });
    await store.save("cloud-1", T, [ws("/home/dev/ddpm"), ws("/home/dev/game", { missing: true })]);
    const loaded = await new LastSyncStore({ dir }).load("cloud-1", "gpubox");
    assert.ok(loaded !== null);
    assert.equal(loaded.syncedAt, T);
    assert.deepEqual(loaded.workspaces, [ws("/home/dev/ddpm"), ws("/home/dev/game", { missing: true })]);
    assert.equal(await new LastSyncStore({ dir }).load("cloud-2", "labbox"), null, "别的互联电脑没存");
  });

  test("互联电脑改了名：读回来的主机名是现在的（键是 id）", async () => {
    await new LastSyncStore({ dir }).save("cloud-1", T, [ws("/home/dev/ddpm")]);
    const loaded = await new LastSyncStore({ dir }).load("cloud-1", "gpubox-2");
    assert.deepEqual(loaded?.workspaces.map((w) => [w.host, ...w.sessions.map((s) => s.host)]), [["gpubox-2", "gpubox-2", "gpubox-2", "gpubox-2"]]);
  });

  test("内容没变：一分钟内不重写；过了一分钟重写一次（刷新同步时刻）；内容变了立刻写", async () => {
    const store = new LastSyncStore({ dir });
    await store.save("cloud-1", T, [ws("/home/dev/ddpm")]);
    const path = join(dir, (await files())[0] ?? "");
    const first = (await stat(path)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.save("cloud-1", T + 30_000, [{ ...ws("/home/dev/ddpm"), connection: { status: "online", syncedAt: T + 30_000 } }]);
    assert.equal((await stat(path)).mtimeMs, first);
    assert.equal((await store.load("cloud-1", "gpubox"))?.syncedAt, T);
    await store.save("cloud-1", T + 61_000, [ws("/home/dev/ddpm")]);
    assert.equal((await store.load("cloud-1", "gpubox"))?.syncedAt, T + 61_000);
    await store.save("cloud-1", T + 62_000, [ws("/home/dev/ddpm", { name: "改名了" })]);
    assert.equal((await store.load("cloud-1", "gpubox"))?.workspaces[0]?.name, "改名了");
    assert.deepEqual((await files()).filter((n) => n.endsWith(".tmp")), [], "原子写不留临时文件");
  });
});

/**
 * 每一层都是 Required<>：快照类型里加了一个可有可无的字段，这里先过不了类型检查；补进来之后，没给它写解析就过不了下面的往返
 */
function everyField(): RemoteWorkspace {
  const anchor: Required<NoteAnchor> = { turn: 3, role: "assistant", text: "FID 涨了 0.4", before: "第三组", after: "所以" };
  const note: Required<RemoteNote> = {
    id: "0123456789abcdef",
    from: { id: SAM.id, name: "Sam Lee" },
    to: { id: ME, name: "Alex Lin" },
    text: "这里再跑一组",
    at: T - 9000,
    about: "33333333-3333-4333-8333-333333333333",
    state: "done",
    doneBy: { id: ME, name: null },
    doneAt: T - 100,
    seen: true,
    anchor,
    thread: "fedcba9876543210",
    re: "00112233445566aa",
    link: "lk-00000000000000a1",
  };
  const notes: Required<RemoteWorkspaceNotes> = { items: [note], truncated: true, people: [SAM] };
  const origin: Required<RemoteMirrorOrigin> = {
    kind: "mirror",
    linkId: "lk-00000000000000a1",
    syncedAt: T - 500,
    ownerOnline: false,
    readable: true,
    archived: true,
    chat: true,
    referred: true,
  };
  const provider: Required<RemoteAgentInfo["provider"]> = { id: "deepseek", name: "我的服务", kind: "openai" };
  const agent: Required<RemoteAgentInfo> = { provider, modelId: "deepseek-chat", thinkingLevel: "high" };
  const sub: Required<LinkedSubInfo> = { parent: "44444444-4444-4444-8444-444444444444", agent: "claude-code", model: "opus", effort: "high", state: "done", lastLine: "三组都跑完了" };
  const session: Required<RemoteSessionSummary> = {
    host: "gpubox",
    dir: "/home/dev/ddpm",
    id: "33333333-3333-4333-8333-333333333333",
    title: "副本",
    author: SAM,
    state: "idle",
    lastActiveAt: T - 3000,
    origin,
    byAgent: true,
    agent,
    sub,
  };
  const attached: Required<RemoteAttachedDir> = { dir: "/data/shared", addedBy: SAM, addedAt: T - 50_000, problem: "unreadable" };
  const workspace: Required<RemoteWorkspace> = {
    id: "ws-00000000000e",
    host: "gpubox",
    dir: "/home/dev/ddpm",
    name: "ddpm",
    missing: true,
    me: ME,
    connection: { status: "online", syncedAt: T },
    sessions: [session],
    notes,
    attached: [attached],
    sessionEdits: true,
    sessionRefs: true,
    recordsUnreadable: ["~/.orbita-shared/agent/"],
  };
  return workspace;
}

describe("存下来的每个字段读回来都在", () => {
  test("save → load 往返：快照类型里的每个字段（含可有可无的）原样回来", async () => {
    await new LastSyncStore({ dir }).save("cloud-1", T, [everyField()]);
    const loaded = await new LastSyncStore({ dir }).load("cloud-1", "gpubox");
    assert.deepEqual(loaded?.workspaces, [everyField()]);
  });

  test("老文件没有这些字段照样读；形状不对的可选字段只丢它自己", async () => {
    await new LastSyncStore({ dir }).save("cloud-1", T, [ws("/home/dev/ddpm")]);
    assert.deepEqual((await new LastSyncStore({ dir }).load("cloud-1", "gpubox"))?.workspaces, [ws("/home/dev/ddpm")]);
    const file = (await files())[0] ?? "";
    const stored = JSON.parse(await readFile(join(dir, file), "utf8")) as { workspaces: Record<string, unknown>[] };
    const odd = { ...everyField(), attached: "nope", sessions: [{ ...everyField().sessions[0], agent: { provider: 1 }, sub: { parent: "x" } }] };
    await writeFile(join(dir, file), JSON.stringify({ ...stored, workspaces: [odd] }), "utf8");
    const loaded = await new LastSyncStore({ dir }).load("cloud-1", "gpubox");
    assert.equal(loaded?.workspaces[0]?.attached, undefined);
    assert.equal(loaded?.workspaces[0]?.sessions[0]?.agent, undefined);
    assert.equal(loaded?.workspaces[0]?.sessions[0]?.sub, undefined);
    assert.equal(loaded?.workspaces[0]?.sessions[0]?.byAgent, true);
  });
});

describe("坏的一律当没有、删掉", () => {
  const cases: [string, (good: Record<string, unknown>) => unknown][] = [
    ["JSON 坏了", () => "{not json"],
    ["版本不认识", (good) => ({ ...good, v: 2 })],
    ["不是这台互联电脑的", (good) => ({ ...good, hostId: "cloud-9" })],
    ["同步时刻不对", (good) => ({ ...good, syncedAt: "昨天" })],
    ["会话状态不认识", (good) => ({ ...good, workspaces: [{ ...ws("/home/dev/ddpm"), sessions: [{ ...ws("/home/dev/ddpm").sessions[0], state: "sleeping" }] }] })],
    ["会话不在这个工作区", (good) => ({ ...good, workspaces: [{ ...ws("/home/dev/ddpm"), sessions: [{ ...ws("/home/dev/ddpm").sessions[0], dir: "/elsewhere" }] }] })],
    ["留言形状不对", (good) => ({ ...good, workspaces: [{ ...ws("/home/dev/ddpm"), notes: { items: [{ id: 1 }], people: [] } }] })],
    ["不是对象", () => [1, 2, 3]],
  ];
  for (const [name, mutate] of cases) {
    test(name, async () => {
      await new LastSyncStore({ dir }).save("cloud-1", T, [ws("/home/dev/ddpm")]);
      const file = (await files())[0] ?? "";
      const good = JSON.parse(await readFile(join(dir, file), "utf8")) as Record<string, unknown>;
      const bad = mutate(good);
      await writeFile(join(dir, file), typeof bad === "string" ? bad : JSON.stringify(bad));
      assert.equal(await new LastSyncStore({ dir }).load("cloud-1", "gpubox"), null);
      assert.deepEqual(await files(), [], "坏的删掉");
    });
  }

  test("目录不在：读回 null、retain 不报错", async () => {
    const missing = new LastSyncStore({ dir: join(dir, "nope") });
    assert.equal(await missing.load("cloud-1", "gpubox"), null);
    await missing.retain(["cloud-1"]);
  });
});

describe("删", () => {
  test("移除互联电脑：删它那一份，别的不动", async () => {
    const store = new LastSyncStore({ dir });
    await store.save("cloud-1", T, [ws("/home/dev/ddpm")]);
    await store.save("cloud-2", T, [ws("/home/dev/ddpm")]);
    await store.removeHost("cloud-1");
    assert.equal(await store.load("cloud-1", "gpubox"), null);
    assert.notEqual(await store.load("cloud-2", "labbox"), null);
    assert.equal((await files()).length, 1);
  });

  test("移除共享工作区：那一份里去掉它（同步时刻不变）；最后一个也移除了整份删掉", async () => {
    const store = new LastSyncStore({ dir });
    await store.save("cloud-1", T, [ws("/home/dev/ddpm"), ws("/home/dev/game")]);
    await store.removeWorkspace("cloud-1", "/home/dev/ddpm");
    const left = await store.load("cloud-1", "gpubox");
    assert.deepEqual(left?.workspaces.map((w) => w.dir), ["/home/dev/game"]);
    assert.equal(left?.syncedAt, T);
    await store.removeWorkspace("cloud-1", "/home/dev/nothing");
    await store.removeWorkspace("cloud-1", "/home/dev/game");
    assert.deepEqual(await files(), []);
  });

  test("retain：remote.json 里没有了的互联电脑的那一份删掉（连同写到一半的临时文件），别的文件不碰", async () => {
    const store = new LastSyncStore({ dir });
    await store.save("cloud-1", T, [ws("/home/dev/ddpm")]);
    await store.save("cloud-2", T, [ws("/home/dev/ddpm")]);
    await writeFile(join(dir, "deadbeef.json.123.tmp"), "half");
    await mkdir(join(dir, "sub"));
    await store.retain(["cloud-2"]);
    assert.equal(await store.load("cloud-1", "gpubox"), null);
    assert.notEqual(await store.load("cloud-2", "labbox"), null);
    assert.equal((await files()).length, 2, "留下 cloud-2 的那份与子目录");
  });
});
