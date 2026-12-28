/** 「整个工作区」：根清单（边界）、新的在前、出处（确定 / 写入记录 / 空）、撤掉的不算、跳过表与三道上限。 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { OUTPUT_SCAN_SKIP_DIRS, WORKSPACE_FILES_PAGE, type WorkspaceFilesResponse } from "../../shared/files.ts";
import type { FileTurnRecord, RevertRecord, UndoRecord } from "../../shared/revert.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import { SessionStore } from "../session/store.ts";
import { WorkspaceStore } from "../workspace/store.ts";
import { whitelistedPath } from "./list.ts";
import { resolveFileRoots, resolvePanelRoots, workspaceScopeRoots, workspaceSessionIds } from "./roots.ts";
import { listWorkspaceFiles, WORKSPACE_FILES_LIMIT_MAX, workspaceFiles } from "./workspace-files.ts";
import { creditsOf, WriteRecordIndex } from "./write-records.ts";
import { readSource } from "../../shared/source-text.test-util.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

const A1 = "a1111111-2222-3333-4444-555555555555";
const A2 = "a2222222-2222-3333-4444-555555555555";
const A1_CHILD = "a3333333-2222-3333-4444-555555555555";
const A1_GRANDCHILD = "a4444444-2222-3333-4444-555555555555";
const B1 = "b1111111-2222-3333-4444-555555555555";
const HOME1 = "c1111111-2222-3333-4444-555555555555";

let dir = "";
let workspaces: WorkspaceStore;
let sessions: SessionStore;
let index: WriteRecordIndex;
let wsA = "";
let wsB = "";
let folderA = "";
let folderB = "";

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title: `title-${id.slice(0, 2)}`,
  titleSource: "user",
  stats: null,
  cwd: "/repo/x",
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "medium",
  createdAt: 1000,
  updatedAt: 1000,
  ...patch,
  workspaceId: patch.workspaceId ?? null,
  piSessionFile: null,
  pinned: false,
  archived: false,
  recentQueries: [],
});

const user = (id: string, timestamp: number): TranscriptItem => ({
  id,
  role: "user",
  content: [{ type: "text", text: "做点事" }],
  timestamp,
});

const turn = (id: string, timestamp: number, paths: readonly string[], after: "text" | "absent" = "text"): FileTurnRecord => ({
  role: "file-turn",
  id,
  timestamp,
  changes: paths.map((path) => ({
    path,
    before: { kind: "absent" },
    after: after === "text" ? { kind: "unrecoverable" } : { kind: "absent" },
    added: 1,
    removed: 0,
  })),
});

const revert = (targetMessageId: string, timestamp: number): RevertRecord => ({
  role: "revert",
  id: `r-${targetMessageId}`,
  targetMessageId,
  restored: [],
  timestamp,
});

const undo = (turnId: string, timestamp: number): UndoRecord => ({
  role: "undo",
  id: `u-${turnId}`,
  turnId,
  restored: [],
  timestamp,
});

async function put(path: string, mtimeSeconds: number, body = "x"): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body);
  await utimes(path, mtimeSeconds, mtimeSeconds);
}

async function record(id: string, ...items: SessionRecord[]): Promise<void> {
  for (const item of items) await sessions.record(id, item);
}

async function query(workspaceId: string, limit = 200): Promise<WorkspaceFilesResponse> {
  return workspaceFiles(workspaces, sessions, index, { workspaceId, limit });
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "orbita-ws-files-")));
  workspaces = new WorkspaceStore(dir, join(dir, "Orbita"));
  sessions = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"));
  index = new WriteRecordIndex((id) => sessions.recordPath(id));
  folderA = join(dir, "Orbita", "alpha");
  folderB = join(dir, "Orbita", "beta");
  await mkdir(folderA, { recursive: true });
  await mkdir(folderB, { recursive: true });
  wsA = (await workspaces.add(folderA)).id;
  wsB = (await workspaces.add(folderB)).id;
  await sessions.ensureSession(meta(A1, { workspaceId: wsA, updatedAt: 3000 }));
  await sessions.ensureSession(meta(A2, { workspaceId: wsA, updatedAt: 2000 }));
  // 子会话的 workspaceId 不写：只靠 parentId 链归到 A
  await sessions.ensureSession(meta(A1_CHILD, { parentId: A1 }));
  await sessions.ensureSession(meta(A1_GRANDCHILD, { parentId: A1_CHILD }));
  await sessions.ensureSession(meta(B1, { workspaceId: wsB }));
  await sessions.ensureSession(meta(HOME1));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("根清单：整个工作区 = 工作区文件夹 + 附加目录 + 每条会话（含子会话）的工作台", () => {
  test("成员与后代都在，别的工作区与 Home 的会话不在", async () => {
    const attached = join(dir, "refs");
    await mkdir(attached);
    await workspaces.attachDir(wsA, attached);
    const roots = await workspaceScopeRoots(workspaces, sessions, wsA);
    assert.ok(roots !== null);
    const workbenches = roots.flatMap((root) => (root.kind === "workbench" ? [root.sessionId] : []));
    assert.deepEqual(new Set(workbenches), new Set([A1, A2, A1_CHILD, A1_GRANDCHILD]));
    assert.deepEqual(
      roots.filter((root) => root.kind !== "workbench").map((root) => [root.kind, root.path]),
      [
        ["workspace", folderA],
        ["attached", attached],
      ],
    );
  });

  test("workspaceSessionIds：parentId 成环也不死循环，按 updatedAt 新的在前", () => {
    const metas = [
      meta(A1, { workspaceId: "w", updatedAt: 1 }),
      meta(A2, { workspaceId: "w", updatedAt: 5 }),
      meta(A1_CHILD, { parentId: A1, updatedAt: 3 }),
      meta(A1_GRANDCHILD, { parentId: A1_CHILD, updatedAt: 4 }),
      { ...meta(A1, { workspaceId: "w", updatedAt: 1 }), parentId: A1_GRANDCHILD },
      meta(B1, { workspaceId: "other", parentId: undefined }),
    ];
    assert.deepEqual(workspaceSessionIds(metas, "w"), [A2, A1_GRANDCHILD, A1_CHILD, A1]);
  });

  test("条数夹在 [1, 上限] 内：小于 1、超过上限、带小数、不是有限数都不照单全收", async () => {
    const count = WORKSPACE_FILES_LIMIT_MAX + 3;
    for (let start = 0; start < count; start += 500) {
      await Promise.all(
        Array.from({ length: Math.min(500, count - start) }, (_, offset) => writeFile(join(folderA, `f${start + offset}.txt`), "x")),
      );
    }
    const lengthFor = async (limit: number): Promise<number> => (await query(wsA, limit)).files.length;
    assert.equal(await lengthFor(0), 1);
    assert.equal(await lengthFor(-7), 1);
    assert.equal(await lengthFor(2.7), 2);
    assert.equal(await lengthFor(0.4), 1);
    assert.equal(await lengthFor(Number.NaN), WORKSPACE_FILES_PAGE);
    assert.equal(await lengthFor(Number.POSITIVE_INFINITY), WORKSPACE_FILES_PAGE);
    assert.equal(await lengthFor(1e9), WORKSPACE_FILES_LIMIT_MAX);
    assert.equal((await query(wsA, 1e9)).total, count);
  });

  test("悬空的工作区 id：查询报错，不退到别的工作区", async () => {
    await assert.rejects(() => query("00000000-0000-0000-0000-000000000000"));
  });
});

describe("列表：平铺、新的在前、每行的字段", () => {
  test("工作台、子会话工作台、工作区文件夹的文件按 mtime 倒序混排；子目录进 place.dir", async () => {
    await put(join(sessions.workbenchPath(A1), "plan.md"), 1_000);
    await put(join(sessions.workbenchPath(A1_GRANDCHILD), "figs", "chart.png"), 3_000);
    await put(join(folderA, "src", "lib", "main.ts"), 2_000, "hello");
    await put(join(sessions.workbenchPath(B1), "secret.md"), 9_000);
    const res = await query(wsA);
    assert.deepEqual(
      res.files.map((file) => file.name),
      ["chart.png", "main.ts", "plan.md"],
    );
    const main = res.files[1];
    assert.equal(main?.path, join(folderA, "src", "lib", "main.ts"));
    assert.equal(main?.root, folderA);
    assert.deepEqual(main?.place, { kind: "workspace", label: "alpha", dir: "src/lib" });
    assert.equal(main?.size, 5);
    assert.equal(main?.modifiedAt, 2_000_000);
    assert.deepEqual(res.files[0]?.place, { kind: "workbench", label: "", dir: "figs" });
    assert.equal(res.total, 3);
  });

  test("limit 只回最新的那几个，total 还是全部；再要多一些就多给", async () => {
    for (let n = 0; n < 5; n += 1) await put(join(folderA, `f${n}.txt`), 1_000 + n);
    const first = await query(wsA, 2);
    assert.deepEqual(first.files.map((file) => file.name), ["f4.txt", "f3.txt"]);
    assert.equal(first.total, 5);
    const more = await query(wsA, 4);
    assert.deepEqual(more.files.map((file) => file.name), ["f4.txt", "f3.txt", "f2.txt", "f1.txt"]);
  });

  test("跳过表与输出扫描是同一张：表里的每个目录都不进", async () => {
    for (const name of OUTPUT_SCAN_SKIP_DIRS) await put(join(folderA, name, "inside.js"), 5_000);
    await put(join(folderA, "keep", "inside.js"), 1_000);
    const res = await query(wsA);
    assert.deepEqual(res.files.map((file) => file.path), [join(folderA, "keep", "inside.js")]);
  });

  test("附加目录套在工作区文件夹里：同一个文件只列一次", async () => {
    const nested = join(folderA, "docs");
    await put(join(nested, "a.md"), 1_000);
    await workspaces.attachDir(wsA, nested);
    const res = await query(wsA);
    assert.equal(res.files.filter((file) => file.name === "a.md").length, 1);
  });
});

describe("边界：符号链接不跟，别的工作区一个文件都不进", () => {
  test("工作区文件夹里指向根外的文件链接与目录链接：都不列、不跟", async () => {
    const outside = join(dir, "outside");
    await put(join(outside, "leak.txt"), 9_000);
    await put(join(sessions.workbenchPath(B1), "other-ws.md"), 9_000);
    // 建不了文件链接的机器（Windows 没开开发者模式）少测这一条，目录链接用 junction 照样测
    if (NO_SYMLINKS === false) await symlink(join(outside, "leak.txt"), join(folderA, "leak-link.txt"));
    await symlink(outside, join(folderA, "outside-dir"), "junction");
    await symlink(sessions.workbenchPath(B1), join(folderA, "b-workbench"), "junction");
    await put(join(folderA, "own.txt"), 1_000);
    const res = await query(wsA);
    assert.deepEqual(res.files.map((file) => file.name), ["own.txt"]);
  });

  test("工作台里的链接同样不跟", async () => {
    const outside = join(dir, "outside");
    await put(join(outside, "leak.txt"), 9_000);
    await mkdir(sessions.workbenchPath(A2), { recursive: true });
    await symlink(outside, join(sessions.workbenchPath(A2), "escape"), "junction");
    const res = await query(wsA);
    assert.equal(res.files.length, 0);
  });

  test("指向根内另一个文件夹的链接也不跟：文件只按真身所在的位置列一次", async () => {
    await put(join(folderA, "deep", "real", "r.md"), 1_000);
    await symlink(join(folderA, "deep", "real"), join(folderA, "link"), "junction");
    const res = await query(wsA);
    assert.deepEqual(res.files.map((file) => [file.place.dir, file.name]), [["deep/real", "r.md"]]);
  });

  test("readdir 之后、下探之前文件夹被换成指向根外的链接：判出去，不列根外的文件", async () => {
    const outside = join(dir, "outside");
    await put(join(outside, "leak.txt"), 9_000);
    const swapped = join(folderA, "sub");
    await put(join(swapped, "inner.txt"), 1_000);
    await put(join(folderA, "top.txt"), 1_000);
    let calls = 0;
    const res = await listWorkspaceFiles([{ kind: "workspace", path: folderA, label: "alpha" }], new Map(), 10, {
      maxEntries: 1_000,
      maxDepth: 12,
      timeBudgetMs: 60_000,
      now: () => {
        calls += 1;
        if (calls === 3) {
          rmSync(swapped, { recursive: true });
          symlinkSync(outside, swapped, "junction");
        }
        return 0;
      },
    });
    assert.equal(calls >= 3, true, "走到 sub 之前没有再问一次时间：这条测试没测到换链接那一刻");
    assert.deepEqual(res.files.map((file) => file.name), ["top.txt"]);
  });

  test("根本身是指向别处的链接：按真身走，文件仍记在这颗根下", async () => {
    const real = join(dir, "real-attached");
    await put(join(real, "r.md"), 1_000);
    const link = join(dir, "attached-link");
    await symlink(real, link, "junction");
    const res = await listWorkspaceFiles([{ kind: "attached", path: link, label: "attached-link" }], new Map(), 10);
    assert.deepEqual(res.files.map((file) => [file.root, file.path]), [[link, join(link, "r.md")]]);
  });

  test("面板白名单：同工作区别的会话的工作台放行，别的工作区的工作台不放行", async () => {
    await put(join(sessions.workbenchPath(A2), "peer.md"), 1_000);
    await put(join(sessions.workbenchPath(B1), "other.md"), 1_000);
    const req = { sessionId: A1, workspaceId: wsA };
    const panel = await resolvePanelRoots(workspaces, sessions, req);
    const peers = panel.filter((root) => root.kind === "peer");
    // A1 的子孙已经是它自己的 subsession 根；peer 只多出 A2
    assert.deepEqual(peers.map((root) => root.path), [sessions.workbenchPath(A2)]);
    assert.equal(peers.find((root) => root.path === sessions.workbenchPath(A2))?.label, "title-a2");
    const peerFile = join(sessions.workbenchPath(A2), "peer.md");
    assert.equal(await whitelistedPath(panel, { ...req, root: sessions.workbenchPath(A2), dir: peerFile }), peerFile);
    await assert.rejects(() =>
      whitelistedPath(panel, { ...req, root: sessions.workbenchPath(B1), dir: join(sessions.workbenchPath(B1), "other.md") }),
    );
    // 已经在会话自己根里的（自己的工作台、子会话的工作台）不重复出 peer 根
    const own = await resolveFileRoots(workspaces, sessions, req);
    assert.equal(panel.length, own.length + 1);
  });

  test("成员会话只来自本机的 SessionStore：根清单的代码够不着互联电脑那边的会话", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const name of ["roots.ts", "workspace-files.ts", "write-records.ts"]) {
      const source = readSource(join(here, name));
      const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1] ?? "");
      assert.deepEqual(
        imports.filter((spec) => /\/(remote|handoff)\//.test(spec) || spec.includes("remote-sessions") || spec.includes("cloud-mirror")),
        [],
        `${name} 引了互联 / 交接的模块：队友的会话可能混进「整个工作区」的根清单`,
      );
    }
    const roots = readSource(join(here, "roots.ts"));
    const body = roots.slice(roots.indexOf("export async function workspaceScopeRoots"), roots.indexOf("export async function resolvePanelRoots"));
    assert.match(body, /const metas = await sessions\.list\(\);/);
    assert.equal((body.match(/workspaceSessionIds\(/g) ?? []).length, 1);
    assert.match(body, /workspaceSessionIds\(metas, workspaceId\)/);
  });

  test("本机只读的会话（导入的、续不了的、归档的）仍是自己的，照常算成员", async () => {
    const IMPORTED = "a5555555-2222-3333-4444-555555555555";
    await sessions.ensureSession({ ...meta(IMPORTED, { workspaceId: wsA }), importedFrom: "/elsewhere/x.jsonl", archived: true });
    const roots = await workspaceScopeRoots(workspaces, sessions, wsA);
    assert.ok(roots?.some((root) => root.kind === "workbench" && root.sessionId === IMPORTED));
  });

  test("面板白名单：Home 会话没有 peer 根，agent 侧的根清单也没有", async () => {
    const home = await resolvePanelRoots(workspaces, sessions, { sessionId: HOME1, workspaceId: null });
    assert.equal(home.some((root) => root.kind === "peer"), false);
    const agent = await resolveFileRoots(workspaces, sessions, { sessionId: A1, workspaceId: wsA });
    assert.equal(agent.some((root) => root.path === sessions.workbenchPath(A2)), false);
  });
});

describe("出处：工作台确定，工作区文件夹凭写入记录，没有记录就空着", () => {
  test("工作台里的文件记在那条会话名下（by workbench），子会话的记在子会话名下", async () => {
    await put(join(sessions.workbenchPath(A2), "a2.md"), 1_000);
    await put(join(sessions.workbenchPath(A1_CHILD), "child.md"), 2_000);
    const res = await query(wsA);
    assert.deepEqual(
      res.files.map((file) => [file.name, file.source]),
      [
        ["child.md", { sessionId: A1_CHILD, title: "title-a3", by: "workbench" }],
        ["a2.md", { sessionId: A2, title: "title-a2", by: "workbench" }],
      ],
    );
  });

  test("两条会话都写过：最近那次赢；没有记录的文件 source 为 null", async () => {
    const shared = join(folderA, "report.md");
    await put(shared, 5_000);
    await put(join(folderA, "by-script.csv"), 4_000);
    await record(A1, user("m1", 100), turn("t1", 1_000, [shared]));
    await record(A2, user("m2", 100), turn("t2", 2_000, [shared]));
    const res = await query(wsA);
    assert.deepEqual(res.files.find((file) => file.name === "report.md")?.source, { sessionId: A2, title: "title-a2", by: "record" });
    assert.equal(res.files.find((file) => file.name === "by-script.csv")?.source, null);
  });

  test("轮尾扫描收的网页 / 媒体产物不算写入记录", async () => {
    const page = join(folderA, "page.html");
    await put(page, 5_000);
    await record(A1, user("m1", 100), { ...turn("t1", 1_000, []), webArtifacts: [page], mediaArtifacts: [{ path: page }] });
    const res = await query(wsA);
    assert.equal(res.files[0]?.source, null);
  });

  test("别的工作区的会话写过这个路径：不记它", async () => {
    const shared = join(folderA, "x.md");
    await put(shared, 5_000);
    await record(B1, user("m1", 100), turn("t1", 1_000, [shared]));
    const res = await query(wsA);
    assert.equal(res.files[0]?.source, null);
  });

  test("回退折掉的轮不认领，退到更早写它的那条", async () => {
    const shared = join(folderA, "draft.md");
    await put(shared, 5_000);
    await record(A2, user("m0", 50), turn("t0", 500, [shared]));
    await record(A1, user("m1", 100), turn("t1", 1_000, [shared]), revert("m1", 1_100));
    const res = await query(wsA);
    assert.deepEqual(res.files[0]?.source, { sessionId: A2, title: "title-a2", by: "record" });
  });

  test("单轮撤销过的轮不认领；同一会话更早的那轮照算", async () => {
    const shared = join(folderA, "notes.md");
    await put(shared, 5_000);
    await record(A2, user("m0", 50), turn("t0", 500, [shared]));
    await record(A1, user("m1", 100), turn("t1", 1_000, [shared]), undo("t1", 1_100));
    let res = await query(wsA);
    assert.equal(res.files[0]?.source?.sessionId, A2);
    await record(A2, undo("t0", 1_200));
    res = await query(wsA);
    assert.equal(res.files[0]?.source, null);
  });

  test("改后快照是 absent（这一轮删了它）：不认领", () => {
    const credits = creditsOf([user("m1", 1), turn("t1", 10, ["/w/a"], "absent")]);
    assert.equal(credits.has("/w/a"), false);
  });

  test("记录里的路径写法是工作区的原路径（链接），列表走真身：两种拼法都认", async () => {
    const linkToA = join(dir, "alpha-link");
    await symlink(folderA, linkToA, "junction");
    const shared = join(folderA, "via-link.md");
    await put(shared, 5_000);
    const res = await listWorkspaceFiles(
      [{ kind: "workspace", path: linkToA, label: "alpha" }],
      new Map([[join(folderA, "via-link.md"), { sessionId: A1, at: 1 }]]),
      10,
    );
    assert.equal(res.files[0]?.source?.sessionId, A1);
  });
});

describe("写入记录索引：增量", () => {
  test("日志追加了新的一轮：下一次查询就看得到；整份重写（inode 变）从头读", async () => {
    const shared = join(folderA, "inc.md");
    await put(shared, 5_000);
    await record(A1, user("m1", 100));
    assert.equal((await query(wsA)).files[0]?.source, null);
    await record(A1, turn("t1", 1_000, [shared]));
    assert.equal((await query(wsA)).files[0]?.source?.sessionId, A1);
    const log = sessions.recordPath(A1);
    await rm(log);
    await writeFile(log, `${JSON.stringify(user("m1", 100))}\n`);
    assert.equal((await query(wsA)).files[0]?.source, null);
  });

  test("末尾的半截行留给下一次，不丢", async () => {
    const shared = join(folderA, "half.md");
    await put(shared, 5_000);
    await record(A1, user("m1", 100));
    const line = JSON.stringify(turn("t1", 1_000, [shared]));
    const log = sessions.recordPath(A1);
    await appendFile(log, line.slice(0, 20));
    assert.equal((await query(wsA)).files[0]?.source, null);
    await appendFile(log, `${line.slice(20)}\n`);
    assert.equal((await query(wsA)).files[0]?.source?.sessionId, A1);
  });
});

describe("上限：撞到就如实回报", () => {
  test("条目数到顶：limits.entries，结果偏少", async () => {
    for (let n = 0; n < 10; n += 1) await put(join(folderA, `f${n}.txt`), 1_000 + n);
    const res = await listWorkspaceFiles([{ kind: "workspace", path: folderA, label: "alpha" }], new Map(), 50, {
      maxEntries: 4,
      maxDepth: 12,
      timeBudgetMs: 60_000,
      now: () => 0,
    });
    assert.deepEqual(res.limits, { entries: true, depth: false, time: false });
    assert.equal(res.total, 4);
    assert.equal(res.maxEntries, 4);
  });

  test("比深度上限还深的文件夹不进：limits.depth", async () => {
    await put(join(folderA, "a", "b", "c", "deep.txt"), 1_000);
    await put(join(folderA, "a", "shallow.txt"), 1_000);
    const res = await listWorkspaceFiles([{ kind: "workspace", path: folderA, label: "alpha" }], new Map(), 50, {
      maxEntries: 1000,
      maxDepth: 2,
      timeBudgetMs: 60_000,
      now: () => 0,
    });
    assert.deepEqual(res.files.map((file) => file.name), ["shallow.txt"]);
    assert.deepEqual(res.limits, { entries: false, depth: true, time: false });
  });

  test("用时到顶：limits.time，停在那里", async () => {
    await put(join(folderA, "a", "x.txt"), 1_000);
    await put(join(folderA, "b", "y.txt"), 1_000);
    let clock = 0;
    const res = await listWorkspaceFiles([{ kind: "workspace", path: folderA, label: "alpha" }], new Map(), 50, {
      maxEntries: 1000,
      maxDepth: 12,
      timeBudgetMs: 10,
      now: () => {
        clock += 6;
        return clock;
      },
    });
    assert.equal(res.limits.time, true);
    assert.ok(res.total < 2);
  });

  test("没撞上限：三样都是 false", async () => {
    await put(join(folderA, "a.txt"), 1_000);
    assert.deepEqual((await query(wsA)).limits, { entries: false, depth: false, time: false });
  });
});
