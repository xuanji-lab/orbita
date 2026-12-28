/**
 * 互联电脑文件的预览缓存是只读的根：面板的写通道（fs:write、fs:write-xlsx、docx:save、office:revert、cite:save、LaTeX 编译 / 清理 / 批注 / 备份 / 项目设置）
 * 落在它里面一律拒，错误是只读那一种（EACCES）；读与预览照旧。缓存目录在这里是普通可写目录：只读由写通道判，
 * 不靠文件权限（Windows 上目录只读位挡不住新建与 rename），所以这些测试在哪个平台上都一样。
 *
 * 几个 ipc.ts 静态引 electron，换成只记 handler 的替身（ipc-open-refs.test.ts 同款做法）。
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import { contentHash, type FileListRequest, type FilePreview, type FileWriteResult } from "../../shared/files.ts";
import { latexChannels } from "../../shared/latex.ts";
import { citeChannels } from "../../shared/cite.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    shell: {},
    app: { isPackaged: false, getAppPath: () => "", getPath: () => "" },
    BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
    dialog: {},
    clipboard: {},
    session: {},
    protocol: {},
  },
});

const { refuseReadOnlyWrite, setRemotePreviewRoot } = await import("./roots.ts");
const { registerFilesIpc } = await import("./ipc.ts");
const { registerDocxIpc } = await import("../docx/ipc.ts");
const { registerLatexIpc } = await import("../latex/ipc.ts");
const { registerOfficeIpc } = await import("../office/ipc.ts");
const { registerCiteIpc } = await import("../cite/ipc.ts");
const { MediaTokens } = await import("./media-stream.ts");
const { SessionStore } = await import("../session/store.ts");
const { WorkspaceStore } = await import("../workspace/store.ts");

let dir = "";
let cache = "";
let workspace = "";
const ran: string[] = [];

const call = <T>(channel: string, req: unknown): Promise<T> => {
  const handler = handlers.get(channel);
  assert.ok(handler !== undefined, channel);
  return Promise.resolve(handler({ sender: { id: 1 } }, req)) as Promise<T>;
};

const at = (root: string, path: string): FileListRequest => ({ sessionId: null, workspaceId: null, root, dir: path });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-read-only-root-"));
  cache = join(dir, "remote-preview", "view");
  workspace = join(dir, "Orbita", "Home");
  await mkdir(join(cache, "paper"), { recursive: true });
  await mkdir(join(workspace, "paper"), { recursive: true });
  for (const root of [cache, workspace]) {
    await writeFile(join(root, "notes.txt"), "原文\n");
    await writeFile(join(root, "sheet.xlsx"), "不是真的表格");
    await writeFile(join(root, "draft.docx"), "不是真的 Word");
    await writeFile(join(root, "paper", "main.tex"), "\\documentclass{article}\\begin{document}x\\end{document}\n");
    await writeFile(join(root, "paper", "main.pdf"), "%PDF-1.4\n");
    await writeFile(join(root, "paper", "refs.bib"), "% 原来的文献库\n");
  }
  const workspaces = new WorkspaceStore(dir, join(dir, "Orbita"));
  const sessions = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"));
  registerFilesIpc(workspaces, sessions, async () => undefined, new MediaTokens());
  registerDocxIpc(workspaces, sessions, join(dir, "docx-backups"));
  const runner = {
    compile: async () => {
      ran.push("compile");
      return { ok: false, error: "fake" };
    },
    clean: async () => {
      ran.push("clean");
      return { ok: true };
    },
    probeEnvironment: async () => ({ latexmk: null }),
  };
  registerLatexIpc(runner as never, workspaces, sessions, { read: async () => ({}) } as never);
  registerOfficeIpc({ settings: { read: async () => ({}) } as never, sessions, workspaces, backupRoot: join(dir, "office-backups") });
  registerCiteIpc(workspaces, sessions);
  setRemotePreviewRoot(cache);
});

after(async () => {
  setRemotePreviewRoot(null);
  await rm(dir, { recursive: true, force: true });
});

describe("预览缓存是只读的根：写通道拒，读照旧", () => {
  test("fs:write：拒（EACCES），文件不动；同样的写在工作区里照常写", async () => {
    const target = join(cache, "notes.txt");
    await assert.rejects(call(ipcChannels.fsWrite, { ...at(cache, target), text: "改了", expectedHash: contentHash("原文\n") }), (error: Error) => {
      assert.equal((error as Error & { code?: string }).code, "EACCES");
      assert.match(error.message, /EACCES/);
      return true;
    });
    assert.equal(await readFile(target, "utf8"), "原文\n");
    const own = join(workspace, "notes.txt");
    const written = await call<FileWriteResult>(ipcChannels.fsWrite, { ...at(workspace, own), text: "改了", expectedHash: contentHash("原文\n") });
    assert.equal(written.kind, "written");
    assert.equal(await readFile(own, "utf8"), "改了");
  });

  test("fs:write：「保留我的」那种强制写（expectedHash null）也拒", async () => {
    const target = join(cache, "notes.txt");
    await assert.rejects(call(ipcChannels.fsWrite, { ...at(cache, target), text: "强制", expectedHash: null }), /EACCES/);
    assert.equal(await readFile(target, "utf8"), "原文\n");
  });

  test("fs:write-xlsx、docx:save：拒，文件不动，缓存里没多出临时文件", async () => {
    const before = await readdir(cache);
    await assert.rejects(call(ipcChannels.fsWriteXlsx, { ...at(cache, join(cache, "sheet.xlsx")), edits: [{ sheet: 0, cell: "A1", value: "1" }] }), /EACCES/);
    await assert.rejects(
      call(ipcChannels.docxSave, { target: at(cache, join(cache, "draft.docx")), expectedHash: contentHash("不是真的 Word"), data: new Uint8Array([1, 2, 3]) }),
      /EACCES/,
    );
    assert.equal(await readFile(join(cache, "sheet.xlsx"), "utf8"), "不是真的表格");
    assert.equal(await readFile(join(cache, "draft.docx"), "utf8"), "不是真的 Word");
    assert.deepEqual((await readdir(cache)).sort(), before.sort());
  });

  test("docx:save：文件在缓存里被删掉了（缺失那一支）也拒，不在缓存里重建", async () => {
    await assert.rejects(call(ipcChannels.docxSave, { target: at(cache, join(cache, "gone.docx")), expectedHash: "x", data: new Uint8Array([1]) }), /EACCES/);
  });

  test("LaTeX：编译、清理、存批注、备份 PDF 都拒，不起编译、不建 .orbita；工作区里的编译照常交给编译器", async () => {
    const context = { sessionId: null, workspaceId: null, root: cache, path: join(cache, "paper", "main.tex") };
    for (const [channel, req] of [
      [latexChannels.compile, context],
      [latexChannels.clean, context],
      [latexChannels.annotationsPut, { ...context, store: { version: 1, annotations: [] } }],
      [latexChannels.pdfBackup, context],
    ] as const) {
      await assert.rejects(call(channel, req), /EACCES/, channel);
    }
    assert.deepEqual(ran, []);
    assert.deepEqual((await readdir(join(cache, "paper"))).sort(), ["main.pdf", "main.tex", "refs.bib"]);
    await call(latexChannels.compile, { ...context, root: workspace, path: join(workspace, "paper", "main.tex") });
    assert.deepEqual(ran, ["compile"]);
  });

  test("LaTeX 改项目设置（latex:configure）：拒，不写项目配置；工作区里照常写", async () => {
    const context = { sessionId: null, workspaceId: null, root: cache, path: join(cache, "paper", "main.tex") };
    await assert.rejects(call(latexChannels.configure, { ...context, main: "main.tex", compileOnSave: true }), /EACCES/);
    assert.deepEqual((await readdir(join(cache, "paper"))).sort(), ["main.pdf", "main.tex", "refs.bib"]);
    const own = await call<{ ok: boolean }>(latexChannels.configure, { ...context, root: workspace, path: join(workspace, "paper", "main.tex"), main: "main.tex", compileOnSave: true });
    assert.equal(own.ok, true);
    assert.notDeepEqual((await readdir(join(workspace, "paper"))).sort(), ["main.pdf", "main.tex", "refs.bib"]);
  });

  test("插入引文（cite:save）：拒，.bib 不动、不多出文件", async () => {
    const context = { sessionId: null, workspaceId: null, root: cache, path: join(cache, "paper", "main.tex") };
    const candidate = { source: "crossref", title: "A Paper", authors: [], year: "2024", venue: null, doi: "10.1000/xyz", arxivId: null, type: "article", volume: null, pages: null, primaryClass: null };
    await assert.rejects(call(citeChannels.save, { context, candidate }), /EACCES/);
    assert.equal(await readFile(join(cache, "paper", "refs.bib"), "utf8"), "% 原来的文献库\n");
    assert.deepEqual((await readdir(join(cache, "paper"))).sort(), ["main.pdf", "main.tex", "refs.bib"]);
  });

  test("Office 回退（office:revert）：拒（EACCES），不当成「没有会话」那种普通失败，文件不动", async () => {
    const target = join(cache, "draft.docx");
    await assert.rejects(call(ipcChannels.officeRevert, at(cache, target)), (error: Error) => {
      assert.equal((error as Error & { code?: string }).code, "EACCES");
      return true;
    });
    assert.equal(await readFile(target, "utf8"), "不是真的 Word");
    const own = await call<{ ok: boolean; failure?: { code: string } }>(ipcChannels.officeRevert, at(workspace, join(workspace, "draft.docx")));
    assert.equal(own.failure?.code, "no-session");
  });

  test("读与预览照旧：fs:read 读得到缓存里的文件", async () => {
    const preview = await call<FilePreview>(ipcChannels.fsRead, at(cache, join(cache, "notes.txt")));
    assert.equal(preview.kind, "text");
    if (preview.kind === "text") assert.equal(preview.text, "原文\n");
  });
});

describe("refuseReadOnlyWrite：按真实路径判", () => {
  test("缓存里还不存在的深层路径也拒（按最近一个存在的上级判）；缓存外、缓存旁边同名前缀的目录放行", async () => {
    await assert.rejects(refuseReadOnlyWrite(join(cache, "new", "deeper", "file.txt")), /EACCES/);
    await assert.rejects(refuseReadOnlyWrite(cache), /EACCES/);
    await refuseReadOnlyWrite(join(workspace, "notes.txt"));
    await refuseReadOnlyWrite(`${cache}-sibling/file.txt`);
  });

  test("经链接进到缓存里、目标还不存在（新建文件）：按上级的真实路径判，也拒", async () => {
    const alias = join(dir, "alias-to-cache");
    await symlink(cache, alias, "junction");
    await assert.rejects(refuseReadOnlyWrite(join(alias, "new-file.txt")), /EACCES/);
    await assert.rejects(refuseReadOnlyWrite(join(alias, "new", "deeper.txt")), /EACCES/);
    await assert.rejects(refuseReadOnlyWrite(join(alias, "notes.txt")), /EACCES/);
  });

  test("经 .. 绕回缓存里的写法也拒", async () => {
    await assert.rejects(refuseReadOnlyWrite(join(workspace, "..", "..", "remote-preview", "view", "notes.txt")), /EACCES/);
  });

  test("没开预览缓存：什么都不拦", async () => {
    setRemotePreviewRoot(null);
    try {
      await refuseReadOnlyWrite(join(cache, "notes.txt"));
    } finally {
      setRemotePreviewRoot(cache);
    }
  });
});
