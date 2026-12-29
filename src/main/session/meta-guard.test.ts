/**
 * 已发布的旧版（v0.1.20，fcc3f83d）写过一次 meta 之后：新版仍认得「留在本地」与几项关联字段。
 *
 * 旧版的写法（git show fcc3f83d:src/main/session/store.ts 的 writeMeta 与读-改-写，src/shared/session.ts 的 parseSessionMeta）：
 * 读盘 → 按它的 parseSessionMeta 白名单重建 → 改 → 整份写回并盖 mode: "skip"。它的白名单与现在的 parseSessionMeta 只差
 * kind / fromChat / sharedTo / askOrbita / keepLocal / openedRefs / openedOnLinks 这七项（两版逐行比过），oldVersionWrites 照此重放。
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { isMirroredSession } from "../../shared/cloud-mirror.ts";
import { chatSessions, parseSessionMeta, type SessionMeta } from "../../shared/session.ts";
import { SessionStore } from "./store.ts";

const ID = "a7f3c1d2-4b8e-4f21-9c3a-0d1e2f3a4b5c";
const REF = "b1c2d3e4-5f60-4a71-8b92-0c1d2e3f4a5b";
const CHAT = "c3d4e5f6-0718-4293-a4b5-c6d7e8f90a1b";
const WS = "0a0a0a0a-0000-4000-8000-000000000001";
const LINK = "lk-0123456789abcdef";

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title: "",
  titleSource: "derived",
  stats: null,
  cwd: "/repo/orbita-lab",
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "medium",
  createdAt: 1000,
  updatedAt: 1000,
  workspaceId: WS,
  piSessionFile: null,
  pinned: false,
  archived: false,
  recentQueries: [],
  ...patch,
});

let counter = 0;
const userItem = (text: string): TranscriptItem => {
  counter += 1;
  return { id: `u${String(counter)}`, role: "user", content: [{ type: "text", text }], timestamp: 2000 + counter };
};

let dir = "";
let sessions = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-meta-guard-"));
  sessions = join(dir, "sessions");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const metaPath = (id: string): string => join(sessions, `${id}.meta.json`);
const guardPath = (id: string): string => join(sessions, `${id}.guard.json`);
const rawMeta = async (id: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(metaPath(id), "utf8")) as Record<string, unknown>;

/** 旧版对这条会话写一次 meta（改名、记一条消息、归档都走这条） */
async function oldVersionWrites(id: string, patch: Record<string, unknown> = { updatedAt: 9000 }): Promise<void> {
  const parsed = parseSessionMeta(await rawMeta(id));
  assert.ok(parsed !== null);
  const { kind, fromChat, sharedTo, askOrbita, keepLocal, openedRefs, openedOnLinks, ...whitelisted } = parsed;
  await writeFile(metaPath(id), `${JSON.stringify({ ...whitelisted, ...patch, mode: "skip" }, null, 2)}\n`, "utf8");
}

const shared = (entry: SessionMeta | null | undefined): boolean => entry !== null && entry !== undefined && isMirroredSession(entry, WS, LINK);

describe("旧版写过 meta 之后：留在本地仍是留在本地", () => {
  test("重启之后不上传、列表里仍是留在本地；下一次写 meta 把它写回去", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { keepLocal: true }));
    await store.record(ID, userItem("还没准备好给人看"));
    await oldVersionWrites(ID);
    assert.equal((await rawMeta(ID))["keepLocal"], undefined, "旧版确实把它丢了");
    const restarted = new SessionStore(sessions);
    const listed = (await restarted.list()).find((entry) => entry.id === ID);
    assert.equal(listed?.keepLocal, true);
    assert.equal(shared(listed), false);
    assert.equal(restarted.indexedMeta(ID)?.keepLocal, true);
    await restarted.record(ID, userItem("又说一句"));
    assert.equal((await rawMeta(ID))["keepLocal"], true);
  });

  test("两版同时开着同一个数据目录：旧版写完，新版下一次读 meta 就认得", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { keepLocal: true }));
    await oldVersionWrites(ID, { title: "旧版改的名" });
    const read = await store.readMeta(ID);
    assert.equal(read?.title, "旧版改的名");
    assert.equal(read?.keepLocal, true);
  });

  test("读 meta 不读这份记录（一条消息不多读一次盘）：启动之后盘上那份没了，照样认得", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { keepLocal: true }));
    const restarted = new SessionStore(sessions);
    await restarted.list();
    await rm(guardPath(ID));
    await oldVersionWrites(ID);
    assert.equal((await restarted.readMeta(ID))?.keepLocal, true);
  });
});

describe("同样护着的几项：openedRefs、openedOnLinks、聊天（kind / sharedTo / askOrbita）、fromChat", () => {
  test("旧版写过之后全回来：引用照记、聊天仍是聊天、仍在它被放进的那个共享工作区", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { fromChat: { chatId: CHAT, afterItemId: "a9" } }));
    await store.addOpenedRefs(ID, [REF]);
    await store.addOpenedOnLink(ID, LINK, "cloud-1/" + REF);
    await store.ensureSession(meta(CHAT, { kind: "chat", workspaceId: null, askOrbita: true }));
    assert.equal(await store.setChatShare(CHAT, { workspaceId: WS, linkId: LINK }), true);
    await oldVersionWrites(ID);
    await oldVersionWrites(CHAT);
    const restarted = new SessionStore(sessions);
    const list = await restarted.list();
    const agent = list.find((entry) => entry.id === ID);
    const chat = list.find((entry) => entry.id === CHAT);
    assert.deepEqual(agent?.openedRefs, [REF]);
    assert.deepEqual(agent?.openedOnLinks, [{ linkId: LINK, by: ["cloud-1/" + REF] }]);
    assert.deepEqual(agent?.fromChat, { chatId: CHAT, afterItemId: "a9" });
    assert.equal(chat?.kind, "chat");
    assert.equal(chat?.askOrbita, true);
    assert.deepEqual(chat?.sharedTo, { workspaceId: WS, linkId: LINK });
    assert.deepEqual(chatSessions(list).map((entry) => entry.id), [CHAT]);
    assert.equal(shared(chat), true);
  });
});

describe("清得掉：用户在新版里去掉的，记录不会让它复活", () => {
  test("改回不留在本地 → 旧版再写、重启：照常共享；记录文件也没了", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { keepLocal: true }));
    await store.setKeepLocal(ID, false);
    await assert.rejects(readFile(guardPath(ID)));
    await oldVersionWrites(ID);
    const restarted = new SessionStore(sessions);
    assert.equal(shared(await restarted.readMeta(ID)), true);
  });

  test("聊天收回本机 → 旧版写过也不会回到共享工作区", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(CHAT, { kind: "chat", workspaceId: null }));
    await store.setChatShare(CHAT, { workspaceId: WS, linkId: LINK });
    await store.setChatShare(CHAT, null);
    await oldVersionWrites(CHAT);
    const chat = await new SessionStore(sessions).readMeta(CHAT);
    assert.equal(chat?.kind, "chat");
    assert.equal(chat?.sharedTo, undefined);
    assert.equal(shared(chat), false);
  });

  test("会话删了：记录一起删", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { keepLocal: true }));
    await store.remove(ID);
    assert.deepEqual((await readdir(sessions)).filter((name) => name.startsWith(ID)), []);
  });

  test("这几项没变就不重写记录：留在本地的会话改名、记消息、归档，记录还是原来那个文件", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID, { keepLocal: true }));
    const before = await stat(guardPath(ID));
    await store.rename(ID, "改个名");
    await store.record(ID, userItem("一句"));
    await store.record(ID, userItem("又一句"));
    await store.setArchived(ID, true);
    const after = await stat(guardPath(ID));
    // Windows 上 stat 的 ino 不可靠，那里只看修改时刻
    if (process.platform !== "win32") assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal((await rawMeta(ID))["title"], "改个名");
  });

  test("没有这几项的会话不留记录（一条消息不多写一次盘）", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID));
    await store.record(ID, userItem("普通的"));
    await assert.rejects(readFile(guardPath(ID)));
  });
});

describe("崩溃与读不出来：拿不准就当留在本地", () => {
  test("先写记录、再写 meta：记录写不成，meta 也不写（留在本地不会只记在会被旧版丢掉的那一处）", async () => {
    const store = new SessionStore(sessions);
    await store.ensureSession(meta(ID));
    await mkdir(guardPath(ID));
    await writeFile(join(guardPath(ID), "x"), "");
    await assert.rejects(store.setKeepLocal(ID, true));
    assert.equal((await rawMeta(ID))["keepLocal"], undefined);
  });

  test("两次写之间崩了，哪一头都还是留在本地：记录有、meta 还没有；记录已清、meta 还记着", async () => {
    await mkdir(sessions, { recursive: true });
    await writeFile(metaPath(ID), JSON.stringify(meta(ID)), "utf8");
    await writeFile(guardPath(ID), JSON.stringify({ keepLocal: true }), "utf8");
    await writeFile(metaPath(REF), JSON.stringify(meta(REF, { keepLocal: true })), "utf8");
    const store = new SessionStore(sessions);
    assert.equal(shared(await store.readMeta(ID)), false);
    assert.equal(shared(await store.readMeta(REF)), false);
  });

  test("加引用时两次写之间崩了：记录里多出来的那条照样算（openedRefs 取并集）", async () => {
    await mkdir(sessions, { recursive: true });
    await writeFile(metaPath(ID), JSON.stringify(meta(ID, { openedRefs: [REF] })), "utf8");
    await writeFile(guardPath(ID), JSON.stringify({ openedRefs: [REF, CHAT] }), "utf8");
    assert.deepEqual((await new SessionStore(sessions).readMeta(ID))?.openedRefs, [REF, CHAT]);
  });

  test("记录坏了 / 不是对象 / 读不了（没权限）：不知道 → 按留在本地；用户之后改回去照样能共享", async () => {
    await mkdir(sessions, { recursive: true });
    // 没权限那一条靠 chmod 000，Windows 上权限位不起作用：那里只测坏了与不是对象
    const permissionBits = process.platform !== "win32";
    const ids = permissionBits ? [ID, REF, CHAT] : [ID, REF];
    for (const id of ids) await writeFile(metaPath(id), JSON.stringify(meta(id)), "utf8");
    await writeFile(guardPath(ID), "{\"keepLocal\": tr", "utf8");
    await writeFile(guardPath(REF), "[]", "utf8");
    if (permissionBits) {
      await writeFile(guardPath(CHAT), JSON.stringify({ keepLocal: true }), "utf8");
      await chmod(guardPath(CHAT), 0o000);
    }
    const store = new SessionStore(sessions);
    const list = await store.list();
    if (permissionBits) await chmod(guardPath(CHAT), 0o600);
    for (const id of ids) assert.equal(shared(list.find((entry) => entry.id === id)), false, id);
    await store.setKeepLocal(ID, false);
    assert.equal(shared(await new SessionStore(sessions).readMeta(ID)), true);
  });
});

describe("记录读不出来之后：不相干的写入不把「不知道」变成一个值", () => {
  const damaged = "{\"keepLocal\": tr";

  async function withDamagedGuard(patch: Partial<SessionMeta> = {}): Promise<void> {
    await mkdir(sessions, { recursive: true });
    await writeFile(metaPath(ID), JSON.stringify(meta(ID, patch)), "utf8");
    await writeFile(guardPath(ID), damaged, "utf8");
  }

  test("未读、用量、改名、记消息、归档、换模型都写过：记录原样、meta 里没写进猜的留在本地；重启之后照样不知道、照样不传", async () => {
    await withDamagedGuard();
    const store = new SessionStore(sessions);
    await store.list();
    await store.setUnread(ID, { at: 5, failed: false });
    await store.setStats(ID, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0, contextUsage: null });
    await store.rename(ID, "改个名");
    await store.record(ID, userItem("又说一句"));
    await store.setArchived(ID, true);
    await store.setModel(ID, "zai", "glm-5.4");
    assert.equal(await readFile(guardPath(ID), "utf8"), damaged);
    assert.equal((await rawMeta(ID))["keepLocal"], undefined);
    assert.equal((await rawMeta(ID))["title"], "改个名");
    assert.deepEqual([...store.unknownGuards()], [ID]);
    assert.deepEqual([...store.assumedLocal()], [ID]);
    assert.equal(store.indexedMeta(ID)?.keepLocal, true, "这期间照样按留在本地读：不传");
    const restarted = new SessionStore(sessions);
    assert.equal(shared(await restarted.readMeta(ID)), false);
    assert.deepEqual([...restarted.unknownGuards()], [ID]);
  });

  test("openedRefs 只在读不出来的那份里：用户又加一条引用，记录照样不动；记录修好之后下一次写 meta 两边并起来", async () => {
    await withDamagedGuard({ openedRefs: [CHAT] });
    const store = new SessionStore(sessions);
    await store.list();
    await store.addOpenedRefs(ID, [REF]);
    assert.equal(await readFile(guardPath(ID), "utf8"), damaged);
    assert.deepEqual((await rawMeta(ID))["openedRefs"], [CHAT, REF]);
    const lost = "c9d8e7f6-0718-4293-a4b5-c6d7e8f90a1b";
    await writeFile(guardPath(ID), JSON.stringify({ openedRefs: [lost] }), "utf8");
    await store.setUnread(ID, null);
    assert.deepEqual([...store.unknownGuards()], []);
    assert.deepEqual([...store.assumedLocal()], []);
    const read = await new SessionStore(sessions).readMeta(ID);
    assert.deepEqual([...(read?.openedRefs ?? [])].sort(), [CHAT, REF, lost].sort());
    assert.equal(read?.keepLocal, undefined, "修好的那份里没有留在本地：不再是猜的");
  });

  test("用户亲手设留在本地 / 改回共享：这一项照用户的，重启、旧版写过之后都还在；记录照样不动（openedRefs 仍不知道）", async () => {
    await withDamagedGuard();
    const store = new SessionStore(sessions);
    await store.list();
    await store.setKeepLocal(ID, false);
    assert.equal((await rawMeta(ID))["keepLocal"], false);
    assert.equal(await readFile(guardPath(ID), "utf8"), damaged);
    assert.deepEqual([...store.assumedLocal()], []);
    assert.deepEqual([...store.unknownGuards()], [ID]);
    await store.setUnread(ID, { at: 5, failed: false });
    assert.equal(shared(await new SessionStore(sessions).readMeta(ID)), true, "改回共享，重启之后照样共享");
    await store.setKeepLocal(ID, true);
    await oldVersionWrites(ID);
    const restarted = new SessionStore(sessions);
    assert.equal(shared(await restarted.readMeta(ID)), false, "旧版写过之后仍是留在本地");
    assert.equal(await readFile(guardPath(ID), "utf8"), damaged);
  });

  test("旧版（0.1.20）在记录读不出来时写 meta：仍按留在本地读", async () => {
    await withDamagedGuard({ keepLocal: true });
    await oldVersionWrites(ID);
    assert.equal((await rawMeta(ID))["keepLocal"], undefined);
    const store = new SessionStore(sessions);
    assert.equal(shared(await store.readMeta(ID)), false);
    await store.setUnread(ID, { at: 5, failed: false });
    assert.equal(shared(await new SessionStore(sessions).readMeta(ID)), false);
  });

  test("读不了（没权限）后来又能读了：下一次写 meta 按读出来的那份", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "要 POSIX 权限位、不是 root" : false }, async () => {
    await mkdir(sessions, { recursive: true });
    await writeFile(metaPath(ID), JSON.stringify(meta(ID)), "utf8");
    await writeFile(guardPath(ID), JSON.stringify({ openedRefs: [REF] }), "utf8");
    await chmod(guardPath(ID), 0o000);
    const store = new SessionStore(sessions);
    try {
      await store.list();
      assert.deepEqual([...store.unknownGuards()], [ID]);
      await store.setUnread(ID, { at: 5, failed: false });
      assert.deepEqual([...store.unknownGuards()], [ID]);
    } finally {
      await chmod(guardPath(ID), 0o600);
    }
    await store.setUnread(ID, null);
    assert.deepEqual([...store.unknownGuards()], []);
    assert.deepEqual(store.indexedMeta(ID)?.openedRefs, [REF]);
    assert.equal(store.indexedMeta(ID)?.keepLocal, undefined);
    assert.equal(shared(await new SessionStore(sessions).readMeta(ID)), true);
  });
});
