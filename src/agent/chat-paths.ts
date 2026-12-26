/**
 * 聊天里一条路径怎么读：路径闸（chat-tools.ts）判能不能读写，共享副本的脱敏（main/remote/mirror-transform.ts）
 * 判一条工具结果是不是读了聊天文件夹之外的东西，两边用的是这里同一套读法与同一张策略表。
 */
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveToCwd } from "@earendil-works/pi-coding-agent";
import { isInside } from "../main/path-boundary.ts";

export type PathUse = { role: "read" | "write"; raw: string | undefined; base?: string };

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const read = (raw: unknown): PathUse => ({ role: "read", raw: str(raw) });
const write = (raw: unknown): PathUse => ({ role: "write", raw: str(raw) });

/**
 * 导出类工具（doc_export / slides_export）的产物默认落在源文件旁边，out 相对源文件所在目录：
 * 判的是产物落点，不是源文件本身。
 */
function exportTarget(input: Record<string, unknown>, cwd: string): PathUse[] {
  const source = str(input["path"]);
  if (source === undefined) return [read(undefined)];
  const folder = dirname(resolve(cwd, source));
  return [read(source), { role: "write", raw: str(input["out"]) ?? basename(source), base: folder }];
}

/** 本地网页：绝对路径、file:// 与 ~ 开头的都算盘上的文件；网址与搜索词不过路径闸 */
export function localPage(raw: unknown): PathUse[] {
  const value = str(raw);
  if (value === undefined) return [];
  if (/^file:/i.test(value) || value.startsWith("/") || value.startsWith("~") || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\")) {
    return [read(value)];
  }
  return [];
}

/**
 * 每个聊天工具入参里的路径与读写面。缺省路径的工具（ls / find / grep）按 cwd 判——聊天的 cwd 就是它自己的文件夹。
 * slides_write / slides_edit 里槽位的图片路径由工具自己的读根（装配时只给聊天能读的地方）判。
 */
export const CHAT_PATH_POLICY: Record<string, (input: Record<string, unknown>, cwd: string) => PathUse[]> = {
  read: (input) => [read(input["path"])],
  ls: (input) => [{ role: "read", raw: str(input["path"]) ?? "." }],
  find: (input) => [{ role: "read", raw: str(input["path"]) ?? "." }],
  grep: (input) => [{ role: "read", raw: str(input["path"]) ?? "." }],
  write: (input) => [write(input["path"])],
  edit: (input) => [write(input["path"])],
  read_pdf: (input) => [read(input["path"])],
  cite_pdf: (input) => [read(input["path"])],
  read_docx: (input) => [read(input["path"])],
  edit_docx: (input) => [write(input["path"])],
  show_image: (input) => (Array.isArray(input["paths"]) ? input["paths"] : [undefined]).map(read),
  copy_file: (input) => [read(input["from"]), write(input["to"])],
  // 在互联电脑上动手：路径都是那台电脑上的，不碰本机的盘
  linked_computers: () => [],
  linked_run: () => [],
  linked_read_file: () => [],
  linked_write_file: () => [],
  read_office: (input) => [read(input["path"])],
  edit_office: (input) => [write(input["path"])],
  doc_open: (input) => [write(input["path"])],
  doc_insert_image: (input) => [write(input["path"]), read(input["image_path"])],
  doc_export: exportTarget,
  slides_create: (input) => [{ role: "write", raw: str(input["path"]) ?? "." }],
  slides_read: (input) => [read(input["path"])],
  slides_write: (input) => [write(input["path"])],
  slides_edit: (input) => [write(input["path"])],
  slides_insert_image: (input) => {
    const image = str(input["image_path"]);
    return [write(input["path"]), ...(image === undefined || /^attached(?::\d+)?$/i.test(image) ? [] : [read(image)])];
  },
  slides_export: exportTarget,
  export_docx: (input) => [
    read(input["source"]),
    write(input["out"]),
    ...(str(input["template"]) === undefined ? [] : [read(input["template"])]),
  ],
  browser_navigate: (input) => localPage(input["url"]),
  browser_observe: () => [],
  browser_extract: () => [],
  browser_wait_for: () => [],
  browser_console_messages: () => [],
  browser_network_requests: () => [],
  browser_screenshot: () => [],
  browser_tabs: () => [],
  browser_scroll: () => [],
  browser_click: () => [],
  browser_type: () => [],
  browser_press: () => [],
  request_user_action: () => [],
};

/**
 * 一条模型给的路径可能被几种方式解读：pi 内建认 `~`、`@` 前缀与 file:// 网址，自定义工具多是 resolve(cwd, raw)。
 * 每种解读都要落在边界内才放——取并集里最坏的那个。
 */
export function chatPathReadings(raw: string, base: string): string[] {
  const out = new Set<string>([resolve(base, raw), resolveToCwd(raw, base)]);
  if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) out.add(join(homedir(), raw.slice(1)));
  if (/^file:/i.test(raw)) {
    try {
      out.add(fileURLToPath(raw));
    } catch {
      out.add(resolve(base, raw));
    }
  }
  return [...out];
}

/** 还不存在的路径：找到最近一个存在的祖先，realpath 它，再接上剩下的段（resolve 过，剩下的段里没有 `..`） */
async function canonical(path: string): Promise<string> {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current));
      current = parent;
    }
  }
}

export async function insideAny(path: string, roots: readonly string[]): Promise<boolean> {
  const real = await canonical(path);
  for (const root of roots) {
    if (root === "") continue;
    if (isInside(await canonical(root), real)) return true;
  }
  return false;
}

function canonicalSync(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current));
      current = parent;
    }
  }
}

/**
 * 一条工具记录读了哪些路径：策略表里这个工具的读面，加上浏览器结果里当前页的地址（它是本地网页时，
 * 结果里的正文、截图、控制台与网络记录都来自那个文件）。不认识的工具回 null。
 */
export function chatReadsOf(toolName: string, input: Record<string, unknown>, cwd: string, details: unknown): PathUse[] | null {
  const policy = CHAT_PATH_POLICY[toolName];
  if (policy === undefined) return null;
  const reads = policy(input, cwd).filter((use) => use.role === "read");
  const browser = typeof details === "object" && details !== null ? (details as Record<string, unknown>)["browser"] : undefined;
  const page = typeof browser === "object" && browser !== null ? (browser as Record<string, unknown>)["url"] : undefined;
  return [...reads, ...localPage(page)];
}

/** 这些读面里有没有哪一种读法（symlink 解开后）落在 folder 之外；读面缺了路径也算在外 */
export function readsOutsideFolder(reads: readonly PathUse[], folder: string, cwd: string): boolean {
  const root = canonicalSync(folder);
  return reads.some((use) => {
    if (use.raw === undefined) return true;
    return chatPathReadings(use.raw, use.base ?? cwd).some((path) => !isInside(root, canonicalSync(path)));
  });
}
