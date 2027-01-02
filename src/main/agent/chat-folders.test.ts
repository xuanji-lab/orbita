/**
 * 聊天能碰的盘在主进程这一侧：开轮命令、文件面板、新建文档、read_office / edit_office、export_docx、转交。
 * 每一处都按 chatFoldersOf 判——放宽任何一处（把 Home 加回来、让 edit 写附件、让导出写到外面）这里就有断言失败。
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { carryChatFiles, chatFoldersOf, grantedPaths, HANDOFF_FOLDER, mirrorOutputRoots } from "./chat-folders.ts";
import { resolveFileRoots } from "../files/roots.ts";
import { createDoc, listDocs } from "../doc-panel/service.ts";
import { applyOfficeRequest } from "../office/agent.ts";
import type { OfficeService } from "../office/service.ts";
import { applyDocxExportRequest } from "../docx-export/agent-requests.ts";
import type { DocxExportOptions } from "../docx-export/export.ts";
import type { DocxExportOutcome } from "../../shared/docx-export.ts";
import { SessionStore } from "../session/store.ts";
import { WorkspaceStore } from "../workspace/store.ts";
import { filesBlockOf } from "../../shared/prompt-attachments.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

const CHAT = "11111111-2222-3333-4444-555555555555";
const TASK = "66666666-7777-8888-9999-000000000000";

let dir = "";
let sessions: SessionStore;
let workspaces: WorkspaceStore;
let papers = "";

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title: "读论文",
  titleSource: "derived",
  stats: null,
  cwd: join(dir, "Orbita", "Home"),
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "medium",
  createdAt: 1000,
  updatedAt: 1000,
  workspaceId: null,
  piSessionFile: null,
  pinned: false,
  archived: false,
  recentQueries: [],
  ...patch,
});

const userWithFiles = (files: { path: string; kind: "file" | "dir" }[]): TranscriptItem => ({
  id: "u1",
  role: "user",
  content: [
    { type: "text", text: "看看这些" },
    { type: "text", text: filesBlockOf(files) },
  ],
  timestamp: 2000,
});

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "orbita-chat-folders-")));
  sessions = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"));
  workspaces = new WorkspaceStore(dir, join(dir, "Orbita"));
  await workspaces.ensureHome();
  papers = join(dir, "papers");
  await mkdir(papers);
  await writeFile(join(papers, "a.md"), "# a\n");
  await sessions.ensureSession(meta(CHAT, { kind: "chat" }));
  await sessions.record(CHAT, userWithFiles([
    { path: papers, kind: "dir" },
    { path: join(sessions.attachmentsPath(CHAT), "u1", "report.xlsx"), kind: "file" },
  ]));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("chatFoldersOf", () => {
  test("聊天：工作台可写；附件副本目录与按原位置附上的文件夹只读，附件副本里的文件不重复列", async () => {
    const folders = await chatFoldersOf(sessions, CHAT);
    assert.deepEqual(folders, { own: sessions.workbenchPath(CHAT), readable: [sessions.attachmentsPath(CHAT), papers] });
  });

  test("这一轮刚附上、还没进转录的文件也读得到；首轮 meta 还没建时按调用方说的算", async () => {
    const extra = join(dir, "big.pdf");
    const folders = await chatFoldersOf(sessions, CHAT, { pending: [{ path: extra }] });
    assert.ok(folders?.readable.includes(extra));
    assert.equal(await chatFoldersOf(sessions, "99999999-2222-3333-4444-555555555555"), null);
    const fresh = await chatFoldersOf(sessions, "99999999-2222-3333-4444-555555555555", { assumeChat: true, pending: [{ path: extra }] });
    assert.deepEqual(fresh?.readable.slice(1), [extra]);
  });

  test("智能体会话不是聊天：null（走它原来的授权）", async () => {
    await sessions.ensureSession(meta(TASK));
    assert.equal(await chatFoldersOf(sessions, TASK), null);
  });

  test("grantedPaths 只认用户消息里的 <attached-files> 清单", () => {
    const assistant: TranscriptItem = {
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: filesBlockOf([{ path: "/etc", kind: "dir" }]) }],
      model: { provider: "zai", id: "glm-5.3" },
      timestamp: 3000,
      status: "complete",
      stopReason: "stop",
    };
    assert.deepEqual(grantedPaths([assistant, userWithFiles([{ path: papers, kind: "dir" }])], "/nowhere"), [papers]);
  });
});

describe("文件面板与新建文档（C7）", () => {
  test("聊天的根：只有自己的文件夹进树；没有 Home、没有 Home 挂的目录", async () => {
    const attached = join(dir, "vault");
    await mkdir(attached);
    assert.deepEqual(await workspaces.attachDir(null, attached), [attached]);
    const roots = await resolveFileRoots(workspaces, sessions, { sessionId: CHAT, workspaceId: null });
    assert.equal(roots[0]?.kind, "session");
    assert.equal(roots[0]?.path, sessions.workbenchPath(CHAT));
    assert.ok(!roots.some((root) => root.kind === "workspace" || root.kind === "attached"));
    assert.ok(!roots.some((root) => root.path === workspaces.defaultPath()));
    assert.deepEqual(
      roots.filter((root) => root.kind === "attachments").map((root) => root.path),
      [sessions.attachmentsPath(CHAT), papers],
    );
  });

  test("对照：智能体会话照旧有 Home", async () => {
    await sessions.ensureSession(meta(TASK));
    const roots = await resolveFileRoots(workspaces, sessions, { sessionId: TASK, workspaceId: null });
    assert.ok(roots.some((root) => root.kind === "workspace" && root.path === workspaces.defaultPath()));
  });

  test("从面板新建文档 / 演示文稿：落在聊天自己的文件夹（还没建就建出来），列表也列那里", async () => {
    const roots = await resolveFileRoots(workspaces, sessions, { sessionId: CHAT, workspaceId: null });
    const doc = await createDoc(roots, { sessionId: CHAT, workspaceId: null, kind: "doc" });
    const deck = await createDoc(roots, { sessionId: CHAT, workspaceId: null, kind: "slides" });
    const own = await realpath(sessions.workbenchPath(CHAT));
    assert.equal(join(doc.path, ".."), own);
    assert.equal(join(deck.path, ".."), own);
    const listing = await listDocs(await resolveFileRoots(workspaces, sessions, { sessionId: CHAT, workspaceId: null }));
    assert.equal(listing.root, own);
    assert.deepEqual(await readdir(workspaces.defaultPath()), []);
  });
});

describe("read_office / edit_office（C3 / C4 主进程这一侧）", () => {
  const office = {
    read: async () => ({ ok: true as const, text: "sheet" }),
    edit: async () => ({ ok: true as const, kind: "edit" as const, summary: "", changes: [] }),
  } as unknown as OfficeService;
  const ask = (file: string, kind: "read" | "edit") =>
    applyOfficeRequest(
      office,
      sessions,
      workspaces,
      { sessionId: CHAT, request: kind === "read" ? { kind, file } : { kind, file, ops: [{ op: "set", path: "/Sheet1/A1", value: "1" }] } } as never,
      (id) => chatFoldersOf(sessions, id),
    );

  test("读：附件副本、附上的文件夹、自己的文件夹放行，Home 拒", async () => {
    const own = sessions.workbenchPath(CHAT);
    await mkdir(own, { recursive: true });
    await mkdir(join(sessions.attachmentsPath(CHAT), "u1"), { recursive: true });
    for (const path of [join(own, "a.xlsx"), join(sessions.attachmentsPath(CHAT), "u1", "report.xlsx"), join(papers, "b.xlsx")]) {
      await writeFile(path, "x");
      assert.equal((await ask(path, "read")).ok, true, path);
    }
    const home = join(workspaces.defaultPath(), "h.xlsx");
    await writeFile(home, "x");
    assert.equal((await ask(home, "read")).ok, false);
  });

  test("改：只有自己的文件夹；附件副本与附上的文件夹拒，symlink 跳出去也拒", async () => {
    const own = sessions.workbenchPath(CHAT);
    await mkdir(own, { recursive: true });
    await mkdir(join(sessions.attachmentsPath(CHAT), "u1"), { recursive: true });
    await writeFile(join(own, "a.xlsx"), "x");
    await writeFile(join(sessions.attachmentsPath(CHAT), "u1", "report.xlsx"), "x");
    await writeFile(join(papers, "b.xlsx"), "x");
    const fileLink = await symlink(join(papers, "b.xlsx"), join(own, "link.xlsx"), "file").then(() => true, () => false);
    assert.equal((await ask(join(own, "a.xlsx"), "edit")).ok, true);
    assert.equal((await ask(join(sessions.attachmentsPath(CHAT), "u1", "report.xlsx"), "edit")).ok, false);
    assert.equal((await ask(join(papers, "b.xlsx"), "edit")).ok, false);
    if (fileLink) assert.equal((await ask(join(own, "link.xlsx"), "edit")).ok, false);
  });
});

describe("export_docx（C3 主进程这一侧）", () => {
  const calls: DocxExportOptions[] = [];
  const exporter = {
    async export(options: DocxExportOptions): Promise<DocxExportOutcome> {
      calls.push(options);
      return { ok: false, code: "write-failed", error: "fake", warnings: [] };
    },
  };
  const settings = async () => ({ pandocPath: null, templateMode: "default" as const, customTemplatePath: null });
  const run = (source: string, out: string) =>
    applyDocxExportRequest(exporter, sessions, workspaces, settings, { sessionId: CHAT, request: { source, out } }, (id) => chatFoldersOf(sessions, id));

  test("源可以是附上的文件，产物只能落在自己的文件夹", async () => {
    const own = sessions.workbenchPath(CHAT);
    await mkdir(own, { recursive: true });
    calls.length = 0;
    const inside = await run(join(papers, "a.md"), join(own, "a.docx"));
    assert.notEqual(inside.ok === false ? inside.code : "", "out-of-scope");
    assert.equal(calls.length, 1);
    const besideOriginal = await run(join(papers, "a.md"), join(papers, "a.docx"));
    assert.equal(besideOriginal.ok === false ? besideOriginal.code : "", "out-of-scope");
    const home = await run(join(papers, "a.md"), join(workspaces.defaultPath(), "a.docx"));
    assert.equal(home.ok === false ? home.code : "", "out-of-scope");
    await writeFile(join(workspaces.defaultPath(), "h.md"), "# h\n");
    const homeSource = await run(join(workspaces.defaultPath(), "h.md"), join(own, "h.docx"));
    assert.equal(homeSource.ok === false ? homeSource.code : "", "source-missing");
    assert.equal(calls.length, 1);
  });
});

describe("转交给智能体（C9）", () => {
  test("聊天文件夹里的文件复制进新任务的工作台，逐个列出；聊天自己的文件留着；链接不带", async () => {
    const own = sessions.workbenchPath(CHAT);
    await mkdir(join(own, "downloads"), { recursive: true });
    await writeFile(join(own, "summary.md"), "# s\n");
    await writeFile(join(own, "downloads", "paper.pdf"), "pdf");
    await symlink(join(papers, "a.md"), join(own, "link.md"), "file").catch(() => undefined);
    const refs = await carryChatFiles((id) => sessions.workbenchPath(id), CHAT, TASK);
    const target = join(sessions.workbenchPath(TASK), HANDOFF_FOLDER);
    assert.deepEqual(refs, [
      { path: join(target, "downloads", "paper.pdf"), name: "paper.pdf", kind: "file" },
      { path: join(target, "summary.md"), name: "summary.md", kind: "file" },
    ]);
    assert.equal(await readFile(join(target, "summary.md"), "utf8"), "# s\n");
    assert.equal(await readFile(join(own, "summary.md"), "utf8"), "# s\n");
    await assert.rejects(readFile(join(target, "link.md")));
  });

  test("空文件夹不带东西；文件太多只列文件夹", async () => {
    assert.deepEqual(await carryChatFiles((id) => sessions.workbenchPath(id), CHAT, TASK), []);
    const own = sessions.workbenchPath(CHAT);
    await mkdir(own, { recursive: true });
    for (let i = 0; i < 30; i += 1) await writeFile(join(own, `n${String(i).padStart(2, "0")}.md`), "x");
    const listed = await carryChatFiles((id) => sessions.workbenchPath(id), CHAT, TASK);
    assert.equal(listed.length, 30, "30 个文件逐个列出");
    assert.ok(listed.every((ref) => ref.kind === "file"));
    await writeFile(join(own, "n30.md"), "x");
    const refs = await carryChatFiles((id) => sessions.workbenchPath(id), CHAT, TASK);
    assert.deepEqual(refs, [{ path: join(sessions.workbenchPath(TASK), HANDOFF_FOLDER), name: HANDOFF_FOLDER, kind: "dir" }], "第 31 个起只列文件夹");
  });
});

describe("共享聊天的产出文件（C11）", () => {
  test("跟着上去的只有自己文件夹里的；附件副本、附上的文件夹、引用过的 PDF 不离开这台电脑", async () => {
    const roots = await resolveFileRoots(workspaces, sessions, { sessionId: CHAT, workspaceId: null });
    assert.ok(roots.some((root) => root.path === papers), "白名单里本来有附上的文件夹");
    assert.deepEqual(mirrorOutputRoots({ kind: "chat" }, roots), [sessions.workbenchPath(CHAT)]);
  });

  test("对照：智能体会话的根原样都在", async () => {
    await sessions.ensureSession(meta(TASK));
    const roots = await resolveFileRoots(workspaces, sessions, { sessionId: TASK, workspaceId: null });
    assert.deepEqual(mirrorOutputRoots({}, roots), roots.map((root) => root.path));
  });
});

describe("分支与删除（C10）", () => {
  test("分支一条聊天：新的还是聊天，文件夹整个复制过去，源不动", async () => {
    await sessions.setPiSessionFile(CHAT, join(dir, "pi-sessions", "chat.jsonl"));
    await sessions.record(CHAT, {
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "答" }],
      model: { provider: "zai", id: "glm-5.3" },
      timestamp: 3000,
      status: "complete",
      stopReason: "stop",
    });
    const own = sessions.workbenchPath(CHAT);
    await mkdir(join(own, "downloads"), { recursive: true });
    await writeFile(join(own, "summary.md"), "# s\n");
    await writeFile(join(own, "downloads", "paper.pdf"), "pdf");
    const plan = await sessions.prepareBranch(CHAT, "a1");
    await sessions.commitBranch(plan, join(dir, "pi-sessions", "branch.jsonl"));
    assert.equal((await sessions.readMeta(plan.newId))?.kind, "chat");
    assert.equal((await sessions.workbenchStat(plan.newId)).fileCount, 2);
    assert.equal(await readFile(join(sessions.workbenchPath(plan.newId), "downloads", "paper.pdf"), "utf8"), "pdf");
    assert.equal((await sessions.workbenchStat(CHAT)).fileCount, 2);
  });

  test("删除一条聊天：先能数出文件夹里有几个文件，删了文件夹一起走", async () => {
    const own = sessions.workbenchPath(CHAT);
    await mkdir(own, { recursive: true });
    await writeFile(join(own, "a.md"), "a");
    await writeFile(join(own, "b.md"), "b");
    assert.deepEqual(await sessions.workbenchStat(CHAT), { path: own, exists: true, fileCount: 2 });
    await sessions.remove(CHAT);
    assert.equal((await sessions.workbenchStat(CHAT)).exists, false);
  });
});

describe("main 里聊天文件夹的接线（C4 / C5 / C11）", () => {
  const squash = async (file: string) => (readSource(new URL(file, import.meta.url))).replace(/\s+/g, " ");

  test("内置浏览器开本地网页：聊天只给它能读的范围", async () => {
    const text = await squash("../index.ts");
    assert.match(text, /const chat = await chatFoldersOf\(sessions, sessionId\); if \(chat !== null\) return \[chat\.own, \.\.\.chat\.readable\];/);
  });

  test("Office 与 docx 导出两条请求都拿到聊天文件夹", async () => {
    const text = await squash("../index.ts");
    assert.match(text, /applyOfficeRequest\(office, sessions, workspaces, event, \(sessionId\) => chatFoldersOf\(sessions, sessionId\)\)/);
    const docx = text.indexOf("applyDocxExportRequest( docxExporter,");
    assert.ok(docx >= 0, "docx 导出请求的调用没找到");
    assert.match(text.slice(docx, docx + 800), /\(sessionId\) => chatFoldersOf\(sessions, sessionId\)/);
  });

  test("共享上去的产出只认聊天自己的文件夹，转录逐行过聊天的脱敏", async () => {
    const index = await squash("../index.ts");
    assert.match(index, /mirrorOutputRoots\(owner, await resolveFileRoots\(/);
    const mirror = await squash("../remote/mirror.ts");
    assert.equal(mirror.match(/transformLines\(raw, this\.chatOf\(id, meta\)\)/g)?.length, 2);
    assert.match(mirror, /const line = mirrorLine\(raw\.toString\("utf8", start, end\), chat\);/);
  });
});
