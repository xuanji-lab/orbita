/**
 * 一条聊天（meta.kind = "chat"）能碰的盘，主进程这一侧的唯一真源：
 * - own：这条聊天的工作台，可读可写（聊天自己的文件夹，分支时复制、删除时一起删）；
 * - readable：附件副本目录 + 用户在这条聊天里按原位置附上的文件与文件夹（没复制进附件目录的那些）。
 *
 * 开轮命令（agent 进程的路径闸）、read_office / export_docx、内置浏览器的本地网页、文件面板与镜像都按这一份判，
 * 不各算各的。按原位置附上的东西从转录里各条用户消息的 <attached-files> 清单现读——分支带过来的附件也在里面。
 */
import { constants } from "node:fs";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { FileRoot } from "../../shared/files.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import { splitUserTextBlocks, type SentFileRef } from "../../shared/prompt-attachments.ts";
import { isInside } from "../path-boundary.ts";

export interface ChatFolders {
  own: string;
  readable: string[];
}

export interface ChatFolderSource {
  readMeta(id: string): Promise<Pick<SessionMeta, "kind"> | null>;
  load(id: string): Promise<{ transcript: SessionRecord[] } | null>;
  workbenchPath(id: string): string;
  attachmentsPath(id: string): string;
}

/** 转录里用户附上、又不在附件副本目录里的路径（去重，按出现顺序） */
export function grantedPaths(transcript: readonly SessionRecord[], attachmentsDir: string): string[] {
  const out = new Set<string>();
  for (const record of transcript) {
    if (record.role !== "user") continue;
    const blocks = record.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
    for (const ref of splitUserTextBlocks(blocks).files) {
      if (!isInside(attachmentsDir, ref.path)) out.add(ref.path);
    }
  }
  return [...out];
}

/**
 * 不是聊天（或会话不存在）返回 null。pending：这一轮刚附上、还没进转录的文件（首轮 meta 还没建时，
 * 调用方已知是聊天，传 assumeChat）。
 */
export async function chatFoldersOf(
  source: ChatFolderSource,
  sessionId: string,
  options: { pending?: readonly { path: string }[]; assumeChat?: boolean } = {},
): Promise<ChatFolders | null> {
  const meta = await source.readMeta(sessionId).catch(() => null);
  const chat = meta === null ? options.assumeChat === true : meta.kind === "chat";
  if (!chat) return null;
  const attachmentsDir = source.attachmentsPath(sessionId);
  const transcript = meta === null ? [] : ((await source.load(sessionId).catch(() => null))?.transcript ?? []);
  const granted = new Set(grantedPaths(transcript, attachmentsDir));
  for (const ref of options.pending ?? []) {
    if (!isInside(attachmentsDir, ref.path)) granted.add(ref.path);
  }
  return { own: source.workbenchPath(sessionId), readable: [attachmentsDir, ...granted] };
}

/** 转交给智能体时，聊天文件夹里的文件复制到新任务工作台的这个子目录 */
export const HANDOFF_FOLDER = "from-chat";
/** 第一条消息里逐个列出的文件数上限；再多只列文件夹 */
export const HANDOFF_LIST_MAX = 30;

async function filesUnder(dir: string, prefix = ""): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix === "" ? entry.name : join(prefix, entry.name);
    // 链接不跟也不带：聊天文件夹里指到外面的链接不该借转交把外面的东西带进新任务
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...(await filesUnder(dir, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/**
 * 转交：聊天文件夹里的文件复制进新任务的工作台（`from-chat/`），返回给第一条消息的文件清单。
 * 复制而不是原地读：新任务的每个工具都认自己的工作台，聊天之后被删、被改也不影响任务；聊天自己的文件夹原样留着。
 * 已在的同名文件不覆盖（同一次转交重试时不重复写）。
 */
export async function carryChatFiles(
  workbenchPath: (id: string) => string,
  chatId: string,
  taskId: string,
): Promise<SentFileRef[]> {
  const from = workbenchPath(chatId);
  const to = join(workbenchPath(taskId), HANDOFF_FOLDER);
  const files = await filesUnder(from);
  for (const rel of files) {
    const target = join(to, rel);
    await mkdir(dirname(target), { recursive: true });
    try {
      await copyFile(join(from, rel), target, constants.COPYFILE_EXCL);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    }
  }
  if (files.length === 0) return [];
  if (files.length > HANDOFF_LIST_MAX) return [{ path: to, name: HANDOFF_FOLDER, kind: "dir" }];
  return files.map((rel) => ({ path: join(to, rel), name: basename(rel), kind: "file" }));
}

/** 共享会话跟着上去的产出文件只认这些根：聊天只有自己的文件夹（附件副本与附上的文件只为本机预览，不离开这台电脑） */
export function mirrorOutputRoots(owner: Pick<SessionMeta, "kind">, roots: readonly FileRoot[]): string[] {
  return roots.filter((root) => owner.kind !== "chat" || root.kind === "session").map((root) => root.path);
}
