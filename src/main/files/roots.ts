/**
 * 文件面板的根清单装配 —— `fs:roots` 的实做（契约在 `shared/files.ts`）。
 * **纯模块**（store 注入），可被 `node --test` 直接测——ipc.ts import electron，
 * 逻辑放那里就没法直接测（turn-directories.ts 的同款先例）。
 *
 * 顺序固定 session → workspace → attached（→ 不进树的 attachments、cited、subsession，见下）：session 是唯一随会话变的根（「这条任务
 * 的草稿在这」），排最前；workspace 是 agent 的常驻地盘；attached 是用户后挂的，
 * 按挂上的顺序。每次现算、不缓存——工作台首次写入、挂 / 摘目录，面板下一次展开即生效。
 */
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileRootLabel, type FileRoot, type FileRootsRequest } from "../../shared/files.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { isNotFound } from "../fs-errors.ts";
import { isInside } from "../path-boundary.ts";
import type { SessionStore } from "../session/store.ts";
import type { WorkspaceStore } from "../workspace/store.ts";
import { chatFoldersOf } from "../agent/chat-folders.ts";

export async function resolveFileRoots(
  workspaces: WorkspaceStore,
  sessions: SessionStore,
  req: FileRootsRequest,
): Promise<FileRoot[]> {
  // session 根：工作台路径由 id 派生，标题来自 meta。会话不存在（刚开还没落 meta）/
  // 标题还没生成 → fileRootLabel 退 "Untitled task"，不留空行。
  // sessionId null = 会话 id 还没铸（新任务没发首条消息）：没有工作台可列，不出 session 根
  const sessionRoot: FileRoot | null =
    req.sessionId === null ? null : await sessionFileRoot(sessions, req.sessionId);

  // 聊天只看得到自己的文件夹：没有 Home、没有 Home 挂的目录。附件副本与按原位置附上的文件只为白名单（预览点得开），不进树
  const chat = req.sessionId === null ? null : await chatFoldersOf(sessions, req.sessionId);
  if (req.sessionId !== null && chat !== null && sessionRoot !== null) {
    const whitelist: FileRoot[] = await Promise.all(
      chat.readable.map(async (path): Promise<FileRoot> => ({
        kind: "attachments",
        label: fileRootLabel("attachments", path, "", ""),
        path,
        exists: await pathExists(path),
      })),
    );
    const cited = await sessions.citedPdfPaths(req.sessionId);
    return [
      sessionRoot,
      ...whitelist,
      ...(await Promise.all(
        cited.map(async (path): Promise<FileRoot> => ({ kind: "cited", label: fileRootLabel("cited", path, "", ""), path, exists: await citedFileExists(path) })),
      )),
    ];
  }

  // workspace 根：workspaceId null = Home 会话；指到已删的工作区也退 Home——
  // 会话落到 TASKS 是既有语义（resolveTurnDirectories 同款处理），根清单不该
  // 因为一个悬空的 workspaceId 失败，面板要的是「agent 在哪」，Home 永远是真的。
  const homePath = workspaces.defaultPath();
  // attached 走 attachedDirsOf（与开轮同一入口）：null → Home 挂的也出现；悬空 id → 空，
  // 退 Home 的会话不带已经无处归属的附加根
  const attachedDirs = await workspaces.attachedDirsOf(req.workspaceId);
  // workspace 根的身份（名字 / 路径）还得查表；null 与悬空 id 都退 Home——Home 永远是真的
  const workspace = req.workspaceId === null
    ? undefined
    : (await workspaces.list()).find((w) => w.id === req.workspaceId);

  const roots: FileRoot[] = [
    ...(sessionRoot === null ? [] : [sessionRoot]),
    {
      kind: "workspace",
      label: workspace === undefined ? "Home" : fileRootLabel("workspace", workspace.path, workspace.name, "Home"),
      path: workspace === undefined ? homePath : workspace.path,
      exists: await pathExists(workspace === undefined ? homePath : workspace.path),
    },
  ];

  // 专注 / 浏览态的只读预览根（extraWorkspaceId）：左栏正在看的工作区。按 id 从
  // store 解路径（renderer 从不传路径）；与会话自己的工作区相同就不重复出根，
  // 指到不存在的 id（刚被移除）就安静地没有这根。身份是第二颗 workspace 根，
  // 文件面板的树多一组、白名单多一块——边界仍是「存储里真实存在的工作区目录」。
  if (
    req.extraWorkspaceId != null &&
    req.extraWorkspaceId !== req.workspaceId
  ) {
    const extra = (await workspaces.list()).find((w) => w.id === req.extraWorkspaceId);
    if (extra !== undefined) {
      roots.push({
        kind: "workspace",
        label: fileRootLabel("workspace", extra.path, extra.name, ""),
        path: extra.path,
        exists: await pathExists(extra.path),
      });
    }
  }

  for (const dir of attachedDirs) {
    roots.push({
      kind: "attached",
      // attached 的 label 就是路径末段（fileRootLabel 的 attached 分支，title 不参与）
      label: fileRootLabel("attached", dir, "", ""),
      path: dir,
      exists: await pathExists(dir),
    });
  }
  // attachments 根：拖入的外部文件发送时复制到 sessions/<id>.attachments/（store 的
  // saveExternalFiles），不在上面任何一根之内。只为白名单，renderer 不把它画进树——
  // 没有它，附件列表点不开副本，PDF 引用也跳不过去
  if (req.sessionId !== null) {
    const path = sessions.attachmentsPath(req.sessionId);
    roots.push({ kind: "attachments", label: fileRootLabel("attachments", path, "", ""), path, exists: await pathExists(path) });
  }
  // cited 根：本会话 cite_pdf 核验过的 PDF，一个文件一个根、根路径就是文件本身（isInside 对
  // 「文件 vs 文件」只在两者 realpath 后是同一个文件时成立，同目录的别的 PDF、指向别处的软链接都进不去）。
  // 同样不进树，只为白名单——PDF 在会话看得到的目录之外也能原地打开引用。
  // 来源是本会话自己的 JSONL（主进程现读，增量缓存），按 sessionId 现算，别的会话借不到
  if (req.sessionId !== null) {
    const cited = await sessions.citedPdfPaths(req.sessionId);
    roots.push(
      ...(await Promise.all(
        cited.map(
          async (path): Promise<FileRoot> => ({
            kind: "cited",
            label: fileRootLabel("cited", path, "", ""),
            path,
            exists: await citedFileExists(path),
          }),
        ),
      )),
    );
  }
  // subsession 根：本会话派出的子会话（含子会话再派的）各自的工作台。同样不进树，只为白名单——
  // 子会话交回的产物（报告、截图、文稿）在那里，结尾那摞的「预览」、回答里的图都要读得到。
  // 只认 parentId 链上的后代（store.descendants），别的会话的工作台借不到
  if (req.sessionId !== null) {
    for (const childId of await sessions.descendants(req.sessionId)) {
      const path = sessions.workbenchPath(childId);
      roots.push({ kind: "subsession", label: fileRootLabel("subsession", path, "", ""), path, exists: await pathExists(path) });
    }
  }
  return roots;
}

export type WorkspaceScopeRoot =
  | { kind: "workspace" | "attached"; path: string; label: string }
  | { kind: "workbench"; path: string; label: string; sessionId: string; title: string };

/**
 * 后代按 parentId 链收：子会话的 workspaceId 不一定跟着母会话写。
 * metas 只来自本机的 SessionStore；队友的会话在互联电脑上，经助手只读地看，不在这里面。
 */
export function workspaceSessionIds(metas: readonly SessionMeta[], workspaceId: string): string[] {
  const childrenOf = new Map<string, SessionMeta[]>();
  for (const meta of metas) {
    if (meta.parentId === undefined) continue;
    const list = childrenOf.get(meta.parentId);
    if (list === undefined) childrenOf.set(meta.parentId, [meta]);
    else list.push(meta);
  }
  const picked = new Map<string, SessionMeta>();
  const stack = metas.filter((meta) => meta.workspaceId === workspaceId);
  while (stack.length > 0) {
    const meta = stack.pop();
    if (meta === undefined || picked.has(meta.id)) continue;
    picked.set(meta.id, meta);
    stack.push(...(childrenOf.get(meta.id) ?? []));
  }
  return [...picked.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((meta) => meta.id);
}

/**
 * 工作台排在工作区文件夹之前：同一个真实目录被两颗根盖住时先走到的那颗认领文件，
 * 工作台里的文件就确定地记在那条会话名下。
 */
export async function workspaceScopeRoots(
  workspaces: WorkspaceStore,
  sessions: SessionStore,
  workspaceId: string,
): Promise<WorkspaceScopeRoot[] | null> {
  const workspace = (await workspaces.list()).find((w) => w.id === workspaceId);
  if (workspace === undefined) return null;
  const metas = await sessions.list();
  const titles = new Map(metas.map((meta) => [meta.id, meta.title]));
  const roots: WorkspaceScopeRoot[] = workspaceSessionIds(metas, workspaceId).map((id) => ({
    kind: "workbench",
    path: sessions.workbenchPath(id),
    label: "",
    sessionId: id,
    title: titles.get(id) ?? "",
  }));
  roots.push({ kind: "workspace", path: workspace.path, label: fileRootLabel("workspace", workspace.path, workspace.name, "") });
  for (const dir of await workspaces.attachedDirsOf(workspaceId)) {
    roots.push({ kind: "attached", path: dir, label: fileRootLabel("attached", dir, "", "") });
  }
  return roots;
}

/** 互联电脑文件的预览缓存目录（main/remote/tree-files.ts）：启动时定下；没定 = 不开 */
let remotePreviewDir: string | null = null;

export function setRemotePreviewRoot(dir: string | null): void {
  remotePreviewDir = dir;
}

/**
 * 面板写通道（写回、表格写回、Word 保存、回退、LaTeX 编译 / 清理 / 写配置）落盘前过这一道：目标在互联电脑文件的预览缓存里就拒，
 * 错误与只读目录在 macOS / Linux 上给的同一种（EACCES，界面按它说「这个文件只读」）。缓存目录的 0o555 在 Windows 上
 * 挡不住新建与 rename，只读不能只靠它。目标还不存在时按最近一个存在的上级判。
 */
export async function refuseReadOnlyWrite(path: string): Promise<void> {
  const cache = remotePreviewDir;
  if (cache === null) return;
  const [cacheReal, targetReal] = await Promise.all([realpath(cache).catch(() => resolve(cache)), nearestRealpath(path)]);
  if (isInside(cacheReal, targetReal)) {
    throw Object.assign(new Error(`EACCES: permission denied, this is a read-only copy of a file on a linked computer: '${path}'`), { code: "EACCES", path });
  }
}

async function nearestRealpath(path: string): Promise<string> {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(current), ...rest);
    } catch (cause) {
      const parent = dirname(current);
      if (!isNotFound(cause) || parent === current) return join(current, ...rest);
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * 只给 renderer 的 IPC 用：「整个工作区」列表里别的会话工作台里的文件要预览得了；
 * 互联电脑文件的预览缓存（只读）也在这里，面板的本地预览读得到它。
 * agent 侧仍走 resolveFileRoots，借不到别的会话的工作台，也碰不到预览缓存。
 */
export async function resolvePanelRoots(
  workspaces: WorkspaceStore,
  sessions: SessionStore,
  req: FileRootsRequest,
): Promise<FileRoot[]> {
  const local = await resolveFileRoots(workspaces, sessions, req);
  const roots = remotePreviewDir === null ? local : [...local, { kind: "remote" as const, label: "", path: remotePreviewDir, exists: true }];
  const scope = req.workspaceId === null ? null : await workspaceScopeRoots(workspaces, sessions, req.workspaceId);
  if (scope === null) return roots;
  const known = new Set(roots.map((root) => root.path));
  const peers = await Promise.all(
    scope
      .filter((root): root is Extract<WorkspaceScopeRoot, { kind: "workbench" }> => root.kind === "workbench" && !known.has(root.path))
      .map(
        async (root): Promise<FileRoot> => ({
          kind: "peer",
          label: fileRootLabel("peer", root.path, root.title, "Untitled task"),
          path: root.path,
          exists: await pathExists(root.path).catch(() => false),
        }),
      ),
  );
  return [...roots, ...peers];
}

/**
 * cited 根的存在性：ENOENT = 已被删 / 挪走（面板据此给「原文件找不到了」而不是「看不到」）。
 * 其它错误（权限、坏链接环）不抛——一份读不了的 PDF 不该拖垮整张根清单，当它存在、
 * 真去读时再报真实的错
 */
async function citedFileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (cause) {
    return !isNotFound(cause);
  }
}

/** 存不存在用 stat 现查。ENOENT = false；权限等其它错误照抛——读不了 ≠ 没有（workbenchStat 同一条规矩） */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (cause) {
    if (isNotFound(cause)) return false;
    throw cause;
  }
}

/** session 根：工作台路径由 id 派生，标题来自 meta；会话不存在 / 标题未生成 → "Untitled task" */
async function sessionFileRoot(sessions: SessionStore, sessionId: string): Promise<FileRoot> {
  const path = sessions.workbenchPath(sessionId);
  const meta = await sessions.readMeta(sessionId);
  return {
    kind: "session",
    label: fileRootLabel("session", path, meta?.title ?? "", "Untitled task"),
    path,
    exists: await pathExists(path),
  };
}
