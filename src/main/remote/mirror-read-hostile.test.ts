/**
 * 镜像副本当不可信数据读：mirrors/ 是能登录这台互联电脑的人谁都能写的目录，里面可能是任何东西。
 * 真助手（test-rig 的临时 HOME）+ 手摆的坏副本：坏的 link.json / meta / 日志行、荒唐的大小、路径样的 id、
 * 软链 / FIFO、不认识的格式——不许让助手或应用崩、不许读出 mirrors/ 之外的东西、不许当可信数据解析，
 * 好的那些照常读。读者从不写这棵树（前后整棵树逐字节相同）。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteChatService } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { effectiveMirrorRecords, recordFromMirrorLine } from "./mirror-read.ts";
import { syncRemote } from "./source.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

const OWNER = "bb".repeat(16);
const READER = "cc".repeat(16);
const WS = "ws-0123456789ab";
const OTHER_WS = "ws-ba9876543210";
const GOOD = "lk-00000000000000a1";
const SID = "11111111-1111-4111-8111-111111111111";
const FORMAT = { name: "orbita.session-jsonl", version: 1 };
const BOX = "Lab box";

let rig: TestRig;
let cloudDir: string;

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

function user(id: string, text: string): Record<string, unknown> {
  return { id, role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function mirrorsDir(): string {
  return join(rig.home, ".orbita-shared", "mirrors");
}

/** 摆一条关联（link.json 可整个替换成任意内容） */
async function putLink(linkId: string, link: unknown = undefined, ws = WS): Promise<string> {
  const dir = join(mirrorsDir(), linkId);
  await mkdir(join(dir, "sessions"), { recursive: true });
  const body =
    link === undefined
      ? JSON.stringify({ linkId, cloudWorkspaceId: ws, ownerId: OWNER, client: "test", createdAt: 1, aliveAt: Date.now(), running: [] })
      : typeof link === "string"
        ? link
        : JSON.stringify(link);
  await writeFile(join(dir, "link.json"), body);
  return join(dir, "sessions");
}

/** 摆一条副本：meta（可覆盖字段）+ 那一代的日志 */
async function putCopy(sessions: string, sid: string, log: string, patch: Record<string, unknown> = {}): Promise<void> {
  const meta = { sessionId: sid, format: FORMAT, title: "好的一条", createdAt: 1, generation: 1, bytes: Buffer.byteLength(log), source: {}, changedAt: 5, syncedAt: 5, ...patch };
  await writeFile(join(sessions, `${sid}.g1.jsonl`), log);
  await writeFile(join(sessions, `${sid}.meta.json`), JSON.stringify(meta));
}

async function list(): Promise<{ workspaces: { id: string; mirrors: { id: string; linkId: string; title: string; format: unknown }[] }[] }> {
  const path = await ensureHelper(rig.exec, "local");
  return callHelper(rig.exec, "local", path, { cmd: "list", args: { identityId: READER } });
}

async function transcript(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const path = await ensureHelper(rig.exec, "local");
  return callHelper(rig.exec, "local", path, { cmd: "transcript", args: { offset: 0, generation: null, accept: FORMAT, ...args } });
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HelperCallError) return error.code;
    throw error;
  }
  return "no-error";
}

/** 整棵 mirrors/ 的指纹（读者从不写它） */
async function treeOf(dir: string): Promise<string> {
  const out: string[] = [];
  const walk = async (path: string): Promise<void> => {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        out.push(`d ${full}`);
        await walk(full);
      } else if (entry.isFile()) out.push(`f ${full} ${(await readFile(full)).toString("base64")}`);
      else out.push(`o ${full}`);
    }
  };
  await walk(dir);
  return out.join("\n");
}

beforeEach(async () => {
  rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  cloudDir = join(rig.root, "srv-game");
  await mkdir(cloudDir, { recursive: true });
  await writeFile(
    join(shared, "people.json"),
    JSON.stringify({ people: [{ id: OWNER, name: "Sam Lee", createdAt: 1, updatedAt: 1 }, { id: READER, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }),
  );
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: WS, dir: cloudDir, name: "game", createdBy: { id: OWNER }, createdAt: 1 }] }));
  const sessions = await putLink(GOOD);
  await putCopy(sessions, SID, line(user("u1", "一")) + line(user("u2", "二")));
});

afterEach(async () => {
  await rig.cleanup();
});

describe("坏的关联与 meta：列表跳过它们，好的照常列", () => {
  test("坏 JSON / 数组 / linkId 对不上 / 超大 / 缺字段 / 软链目录 / 软链与 FIFO 的 link.json 都不出现", async () => {
    await putLink("lk-00000000000000b1", "{not json");
    await putLink("lk-00000000000000b2", [1, 2, 3]);
    await putLink("lk-00000000000000b3", { linkId: "lk-00000000000000ff", cloudWorkspaceId: WS, ownerId: OWNER, aliveAt: 1 });
    await putLink("lk-00000000000000b4", JSON.stringify({ linkId: "lk-00000000000000b4", cloudWorkspaceId: WS, ownerId: OWNER, aliveAt: 1, pad: "x".repeat(70_000) }));
    await putLink("lk-00000000000000b5", { linkId: "lk-00000000000000b5", cloudWorkspaceId: WS, ownerId: "../../etc", aliveAt: 1 });
    await putLink("lk-00000000000000b6", { linkId: "lk-00000000000000b6", cloudWorkspaceId: "../../..", ownerId: OWNER, aliveAt: 1 });
    // 软链出去的关联目录：指向 mirrors/ 之外一个摆得像样的目录
    const outside = join(rig.root, "outside", "lk-00000000000000b7");
    await mkdir(join(outside, "sessions"), { recursive: true });
    await writeFile(join(outside, "link.json"), JSON.stringify({ linkId: "lk-00000000000000b7", cloudWorkspaceId: WS, ownerId: OWNER, aliveAt: 1, running: [] }));
    await putCopy(join(outside, "sessions"), "22222222-2222-4222-8222-222222222222", line(user("x", "外面的")));
    await symlink(outside, join(mirrorsDir(), "lk-00000000000000b7"));
    // link.json 是软链 / FIFO
    const b8 = join(mirrorsDir(), "lk-00000000000000b8");
    await mkdir(join(b8, "sessions"), { recursive: true });
    await symlink(join(outside, "link.json"), join(b8, "link.json"));
    const b9 = join(mirrorsDir(), "lk-00000000000000b9");
    await mkdir(join(b9, "sessions"), { recursive: true });
    execFileSync("mkfifo", [join(b9, "link.json")]);
    // 不像 linkId 的目录名、.trash、普通文件
    await mkdir(join(mirrorsDir(), "..evil"), { recursive: true });
    await mkdir(join(mirrorsDir(), ".trash", "lk-00000000000000c1"), { recursive: true });
    await writeFile(join(mirrorsDir(), "lk-00000000000000c2"), "a file, not a dir");

    const before = await treeOf(mirrorsDir());
    const data = await list();
    const mirrors = data.workspaces.find((workspace) => workspace.id === WS)?.mirrors ?? [];
    assert.deepEqual(
      mirrors.map((mirror) => mirror.linkId),
      [GOOD],
    );
    assert.equal(await treeOf(mirrorsDir()), before, "读者从不写这棵树");
  });

  test("坏 meta：缺字段、类型不对、sessionId 对不上、代号 0 / 字符串、软链、文件名不是小写 UUID——都不出现；标题收拢截短", async () => {
    const sessions = join(mirrorsDir(), GOOD, "sessions");
    const ids = ["31111111-1111-4111-8111-111111111111", "32222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333", "34444444-4444-4444-8444-444444444444", "35555555-5555-4555-8555-555555555555"];
    await putCopy(sessions, ids[0] ?? "", "", { generation: 0 });
    await putCopy(sessions, ids[1] ?? "", "", { generation: "../../etc/passwd" });
    await putCopy(sessions, ids[2] ?? "", "", { sessionId: SID });
    await putCopy(sessions, ids[3] ?? "", "", { bytes: -1 });
    await writeFile(join(sessions, `${ids[4] ?? ""}.meta.json`), "{half");
    await writeFile(join(sessions, "ABCDEF00-1111-4111-8111-111111111111.meta.json"), JSON.stringify({ sessionId: "ABCDEF00-1111-4111-8111-111111111111" }));
    await writeFile(join(sessions, "not-a-uuid.meta.json"), "{}");
    await symlink(join(sessions, `${SID}.meta.json`), join(sessions, "36666666-6666-4666-8666-666666666666.meta.json"));
    const weird = "37777777-7777-4777-8777-777777777777";
    await putCopy(sessions, weird, "", { title: `  多行\n\t标题\u0000${"长".repeat(1000)}` });
    const mirrors = (await list()).workspaces.find((workspace) => workspace.id === WS)?.mirrors ?? [];
    assert.deepEqual(mirrors.map((mirror) => mirror.id).sort(), [SID, weird].sort());
    const title = mirrors.find((mirror) => mirror.id === weird)?.title ?? "";
    assert.ok(!title.includes("\n") && !title.includes("\t") && title.length <= 300, JSON.stringify(title.slice(0, 40)));
  });

  test("关联指向别的（未登记的）共享工作区：不出现；直接按它打开回 not-found", async () => {
    const sessions = await putLink("lk-00000000000000d1", undefined, OTHER_WS);
    await putCopy(sessions, SID, line(user("u1", "别处的")));
    const data = await list();
    assert.deepEqual(data.workspaces.flatMap((workspace) => workspace.mirrors.map((mirror) => mirror.linkId)), [GOOD]);
    assert.equal(await failure(transcript({ sessionId: SID, mirror: { linkId: "lk-00000000000000d1", cloudWorkspaceId: OTHER_WS } })), "not-found");
    assert.equal(await failure(transcript({ sessionId: SID, mirror: { linkId: "lk-00000000000000d1", cloudWorkspaceId: WS } })), "not-found");
  });
});

describe("打开：路径样的入参、软链、FIFO、荒唐的大小、不认识的格式", () => {
  test("路径样的 sessionId / linkId / 工作区 id 一律 invalid，不碰盘", async () => {
    const mirror = { linkId: GOOD, cloudWorkspaceId: WS };
    assert.equal(await failure(transcript({ sessionId: "../../../etc/passwd", mirror })), "invalid");
    assert.equal(await failure(transcript({ sessionId: "ABCDEF00-1111-4111-8111-111111111111", mirror })), "invalid");
    assert.equal(await failure(transcript({ sessionId: SID, mirror: { linkId: "../lk-00000000000000a1", cloudWorkspaceId: WS } })), "invalid");
    assert.equal(await failure(transcript({ sessionId: SID, mirror: { linkId: GOOD, cloudWorkspaceId: "/etc" } })), "invalid");
    assert.equal(await failure(transcript({ sessionId: SID, mirror: "lk-00000000000000a1" })), "invalid");
    assert.equal(await failure(transcript({ sessionId: SID, mirror, offset: -5 })), "invalid");
  });

  test("日志是指向外面的软链 / FIFO：unreadable，不读出外面的内容、不卡住", async () => {
    const sessions = join(mirrorsDir(), GOOD, "sessions");
    const secret = join(rig.root, "secret.txt");
    await writeFile(secret, '{"id":"s","role":"user","content":[{"type":"text","text":"外面的秘密"}],"timestamp":1}\n');
    const linked = "41111111-1111-4111-8111-111111111111";
    await writeFile(join(sessions, `${linked}.meta.json`), JSON.stringify({ sessionId: linked, format: FORMAT, title: "t", createdAt: 1, generation: 1, bytes: 10, source: {}, changedAt: 1, syncedAt: 1 }));
    await symlink(secret, join(sessions, `${linked}.g1.jsonl`));
    assert.equal(await failure(transcript({ sessionId: linked, mirror: { linkId: GOOD, cloudWorkspaceId: WS } })), "unreadable");
    const fifo = "42222222-2222-4222-8222-222222222222";
    await writeFile(join(sessions, `${fifo}.meta.json`), JSON.stringify({ sessionId: fifo, format: FORMAT, title: "t", createdAt: 1, generation: 1, bytes: 10, source: {}, changedAt: 1, syncedAt: 1 }));
    execFileSync("mkfifo", [join(sessions, `${fifo}.g1.jsonl`)]);
    const started = Date.now();
    assert.equal(await failure(transcript({ sessionId: fifo, mirror: { linkId: GOOD, cloudWorkspaceId: WS } })), "unreadable");
    assert.ok(Date.now() - started < 5000);
  });

  test("bytes 荒唐地大：列表照常（不打开日志），打开回 too-large；bytes 比文件长：暂时读不到，不崩", async () => {
    const sessions = join(mirrorsDir(), GOOD, "sessions");
    const huge = "51111111-1111-4111-8111-111111111111";
    await putCopy(sessions, huge, line(user("u1", "一")), { bytes: 10 ** 13 });
    const short = "52222222-2222-4222-8222-222222222222";
    await putCopy(sessions, short, line(user("u1", "一")), { bytes: 4096 });
    const ids = ((await list()).workspaces[0]?.mirrors ?? []).map((mirror) => mirror.id);
    assert.ok(ids.includes(huge) && ids.includes(short));
    assert.equal(await failure(transcript({ sessionId: huge, mirror: { linkId: GOOD, cloudWorkspaceId: WS } })), "too-large");
    const out = await transcript({ sessionId: short, mirror: { linkId: GOOD, cloudWorkspaceId: WS } });
    assert.equal(out["pending"], true);
    assert.deepEqual(out["lines"], []);
  });

  test("不认识的格式：照常列出（标 readable: false），打开不传内容；主进程回 unsupported-format", async () => {
    const sessions = join(mirrorsDir(), GOOD, "sessions");
    const future = "61111111-1111-4111-8111-111111111111";
    await putCopy(sessions, future, line(user("u1", "未来的格式")), { format: { name: "orbita.session-jsonl", version: 99 } });
    const alien = "62222222-2222-4222-8222-222222222222";
    await putCopy(sessions, alien, line(user("u1", "别家的格式")), { format: { name: "something-else", version: 1 } });
    const out = await transcript({ sessionId: future, mirror: { linkId: GOOD, cloudWorkspaceId: WS } });
    assert.equal(out["unsupported"], true);
    assert.deepEqual(out["lines"], []);

    const config: RemoteConfig = { hosts: [{ id: "cloud-t", name: BOX, ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: READER, name: "Alex Lin" } }], links: [] };
    const snapshot: RemoteSnapshot = await syncRemote(rig.exec, { config, now: Date.now(), previous: null });
    const rows = snapshot.workspaces[0]?.sessions ?? [];
    assert.equal(rows.find((row) => row.id === future)?.origin?.readable, false);
    assert.equal(rows.find((row) => row.id === alien)?.origin?.readable, false);
    assert.equal(rows.find((row) => row.id === SID)?.origin?.readable, true);
    const chat = new RemoteChatService({ exec: rig.exec, streamer: null, loadConfig: async () => config, getSnapshot: () => snapshot, requestSidebarSync: () => undefined });
    const read = await chat.read({ host: BOX, dir: cloudDir, sessionId: alien, mirror: { linkId: GOOD } });
    assert.ok(!read.ok && read.failure === "unsupported-format");
    chat.stopAll();
  });
});

describe("日志行当不可信数据：坏的、不像样的、长着别的脸的都跳过，好的照常", () => {
  test("经真助手读一份掺了坏行的副本：只留像样的，渲染不会拿到缺字段的记录", async () => {
    const sessions = join(mirrorsDir(), GOOD, "sessions");
    const sid = "71111111-1111-4111-8111-111111111111";
    const bad = [
      "not json at all",
      "[1,2,3]",
      '{"id":"x1","role":"user","timestamp":1}', // 缺 content
      '{"id":"x2","role":"user","content":"字符串","timestamp":1}',
      '{"id":"x3","role":"assistant","content":[],"timestamp":1,"status":"complete"}', // 缺 model
      '{"id":"x4","role":"tool","content":[],"timestamp":1}', // 缺 toolCallId 等
      '{"id":"x5","role":"system","content":[],"timestamp":1}',
      '{"id":"x6","role":"compacted","summary":7,"timestamp":1}', // 长着界碑的脸但字段不齐
      '{"id":"x7","role":"intent-recall","timestamp":1,"hits":[]}',
      `{"id":"${"i".repeat(2000)}","role":"user","content":[],"timestamp":1}`,
      '{"id":"x8","role":"user","omitted":"too-large","timestamp":1}', // 占位行缺 omittedBytes
    ];
    const good = [
      line({ id: "g1", role: "user", content: [{ type: "text", text: "好的" }, { type: "evil", src: "file:///etc/passwd" }, { type: "image", data: 5 }], timestamp: 2 }),
      line({ id: "g2", role: "assistant", content: [{ type: "text", text: "答" }], model: { provider: "p", id: "m" }, status: "complete", timestamp: 3, usage: { input: "lots" } }),
      line({ id: "g3", role: "user", omitted: "too-large", omittedBytes: 9_000_000, timestamp: 4 }),
    ];
    const log = bad.map((entry) => `${entry}\n`).join("") + good.join("");
    await putCopy(sessions, sid, log);
    const config: RemoteConfig = { hosts: [{ id: "cloud-t", name: BOX, ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: READER, name: "Alex Lin" } }], links: [] };
    const snapshot = await syncRemote(rig.exec, { config, now: Date.now(), previous: null });
    const chat = new RemoteChatService({ exec: rig.exec, streamer: null, loadConfig: async () => config, getSnapshot: () => snapshot, requestSidebarSync: () => undefined });
    const read = await chat.read({ host: BOX, dir: cloudDir, sessionId: sid, mirror: { linkId: GOOD } });
    chat.stopAll();
    assert.ok(read.ok);
    assert.deepEqual(
      read.records.map((record) => record.id),
      ["g1", "g2", "g3"],
    );
    assert.deepEqual(read.records[0], { id: "g1", role: "user", content: [{ type: "text", text: "好的" }], timestamp: 2 });
    assert.equal("usage" in (read.records[1] ?? {}), false, "坏的 usage 去掉");
    assert.deepEqual(read.records[2], { id: "g3", role: "user", content: [], timestamp: 4, omitted: "too-large", omittedBytes: 9_000_000 });
  });

  test("超过上限的单行（无换行的 10 MiB）：助手跳过它，后面的行照常", async () => {
    const sessions = join(mirrorsDir(), GOOD, "sessions");
    const sid = "72222222-2222-4222-8222-222222222222";
    const log = line(user("before", "前")) + `${"y".repeat(10 * 1024 * 1024)}\n` + line(user("after", "后"));
    await putCopy(sessions, sid, log);
    const lines: string[] = [];
    let offset = 0;
    for (let page = 0; page < 20 && offset < Buffer.byteLength(log); page += 1) {
      const out = await transcript({ sessionId: sid, mirror: { linkId: GOOD, cloudWorkspaceId: WS }, offset, generation: 1 });
      lines.push(...(out["lines"] as string[]));
      offset = out["offset"] as number;
    }
    assert.deepEqual(
      lines.map((entry) => (JSON.parse(entry) as { id: string }).id),
      ["before", "after"],
    );
  });

  test("记录层：同 id 的后一条原地顶替；回退指向不存在的 id 不动别的", () => {
    const parsed = [
      recordFromMirrorLine(JSON.stringify(user("a", "一"))),
      recordFromMirrorLine(JSON.stringify(user("b", "二"))),
      recordFromMirrorLine(JSON.stringify(user("a", "一改"))),
      recordFromMirrorLine(JSON.stringify({ role: "revert", id: "rv", targetMessageId: "nope", restored: [], timestamp: 9 })),
    ].filter((record) => record !== null);
    const view = effectiveMirrorRecords(parsed);
    assert.deepEqual(
      view.map((record) => record.id),
      ["a", "b", "rv"],
    );
    assert.equal(JSON.stringify(view[0]).includes("一改"), true);
  });
});

describe("读别的会话的工具结果（2026-12-19）", () => {
  const SECRET = "别的会话的原话-91af";
  const result = (patch: Record<string, unknown>): Record<string, unknown> => ({
    id: "t1",
    role: "tool",
    toolCallId: "c1",
    toolName: "read_task",
    input: {},
    content: [],
    timestamp: 5,
    status: "complete",
    isError: false,
    omitted: "other-session",
    ...patch,
  });

  test("上传侧改写出来的那一行：照常读成一条 tool 记录（不是占位行、不是读不了），带 other-session 标记", () => {
    // 改写出来的行同时就是「老读者」看到的样子：它是合法的普通记录，老读者走同一条 sanitizeItem，得到一条空结果
    const record = recordFromMirrorLine(JSON.stringify(result({}))) as unknown as Record<string, unknown> | null;
    assert.ok(record !== null);
    assert.equal(record["role"], "tool");
    assert.equal(record["omitted"], "other-session");
    assert.deepEqual(record["content"], []);
  });

  test("手写进来的带着内容、任务卡、入参：一律清空，只认标记", () => {
    const line = JSON.stringify(
      result({ input: { task: SECRET }, content: [{ type: "text", text: SECRET }], details: { readTask: { id: "x", title: SECRET } } }),
    );
    const record = recordFromMirrorLine(line);
    assert.ok(record !== null);
    assert.ok(!JSON.stringify(record).includes(SECRET));
    assert.equal("details" in record, false);
  });

  test("调用块入参是 {}（带标记）：助手记录照常读，不丢块", () => {
    const record = recordFromMirrorLine(
      JSON.stringify({
        id: "a1",
        role: "assistant",
        content: [{ type: "toolCall", toolCallId: "c1", toolName: "read_task", input: {}, omitted: "other-session" }],
        model: { provider: "p", id: "m" },
        timestamp: 4,
        status: "complete",
      }),
    ) as unknown as { content: unknown[] } | null;
    assert.equal(record?.content.length, 1);
  });

  test("别的 omitted 值不认（不是这两种标记的 tool 记录照普通结果读，标记去掉）", () => {
    const record = recordFromMirrorLine(
      JSON.stringify(result({ omitted: "whatever", content: [{ type: "text", text: "普通结果" }] })),
    ) as unknown as Record<string, unknown> | null;
    assert.equal(record?.["omitted"], undefined);
    assert.deepEqual(record?.["content"], [{ type: "text", text: "普通结果" }]);
  });
});
