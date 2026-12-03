/**
 * 文档面板的主进程服务 —— `doc:*` 的实做（契约在 `shared/doc.ts`）。
 * **纯模块**（roots 由调用方现算后传进来），不 import electron，可被 `node --test` 直接测。
 *
 * 一份文档就是白名单根里的一个 `.md`。四件事：
 * - 读 / 写：写是比较后交换（`expectedHash`）+ 原子写（临时文件 + rename）。换行统一成 `\n`
 *   再算摘要：CRLF 文件读出来是 LF、写回也是 LF（编辑器里本来就只有 `\n`），
 *   摘要两边口径一致，不会因为换行符天天报「盘上被改过」；
 * - 新建：工作区根下 `未命名文档.md`，重名加序号（`wx` 独占创建，并发新建不会互相覆盖）；
 * - 列表：工作区根下几层以内的 `.md`，最近改的在前；
 * - 监听：监听**所在目录**而不是文件本身——原子写是 rename 换 inode，直接监听文件的
 *   watcher 在第一次写之后就聋了。fs.watch 之外再留一条 2 秒一次的 stat 兜底（网络盘 /
 *   个别平台 fs.watch 丢事件），两边撞上的重复事件由 renderer 按摘要去重。
 */
import { createHash } from "node:crypto";
import { uiFailure } from "../../shared/failure.ts";
import { watch, type FSWatcher } from "node:fs";
import { access, constants, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import {
  DOC_LIST_DEPTH,
  DOC_LIST_LIMIT,
  DOC_MAX_BYTES,
  DOC_GONE,
  NEW_DECK_NAME,
  NEW_DOC_NAME,
  stripDocExtension,
  type DocCreated,
  type DocCreateRequest,
  type DocFile,
  type DocKind,
  type DocListEntry,
  type DocListing,
  type DocWriteRequest,
  type DocWriteResult,
} from "../../shared/doc.ts";
import { isDeckText } from "../../shared/doc-slides.ts";
import { createDeck } from "../../shared/slides-ops.ts";
import { isDeckPath, serializeDeck } from "../../shared/slides.ts";
import type { FileRoot } from "../../shared/files.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { errorCode, isNotFound } from "../fs-errors.ts";
import { isInside, realpathInside } from "../path-boundary.ts";

/**
 * 能放文档的根：附件副本根只读，不放。子会话的工作台（subsession）算：子会话交回的 .md / .txt
 * 在文档面板里打开、改（2026-11-23 用户：子会话交回的文件要能预览）
 */
const WRITABLE_KINDS: ReadonlySet<FileRoot["kind"]> = new Set(["session", "workspace", "attached", "subsession"]);

export function normalizeNewlines(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** 另存为默认文件名的长度上限（按码点）：够长，又不至于顶到系统路径上限 */
export const SAVE_AS_NAME_MAX = 120;

/** 文件名里不能出现的字符：路径分隔符、Windows 保留字符、控制字符 */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** 把文件名里不能出现的字符清掉（另存为与导出默认名共用这一条，不另写第二份清洗） */
function stripIllegalNameChars(name: string): string {
  return name.replace(ILLEGAL_NAME_CHARS, "");
}

/**
 * 另存为对话框的默认文件名。句子由 renderer 按界面语言拼（`xxx 副本.md` / `xxx copy.md`），
 * 主进程不拼中文，只做清洗：去掉路径分隔符与非法字符、收掉首尾空白、封顶长度，扩展名恒为 `.md`。
 * 建议名缺席或清洗后为空 → 退回 `<原名>.md`（原名取自 path，绝不覆盖原文）。
 * 剥后缀与 `docTitle()` 共用 `stripDocExtension`：`.md` / `.markdown` / `.txt` 都去，不分大小写。
 */
export function saveAsFileName(base: string, suggested?: string): string {
  const stemOf = (name: string): string => stripDocExtension(name.trim()).trim();
  const cleaned = stemOf(stripIllegalNameChars(suggested ?? ""));
  if (cleaned === "") return `${stemOf(base)}.md`;
  return `${Array.from(cleaned).slice(0, SAVE_AS_NAME_MAX).join("")}.md`;
}

/**
 * 导出保存对话框默认文件名里标题之后的后缀。句子由 renderer 按界面语言给
 * （zh ` (通用)` / en ` (plain)`），主进程只清洗：去非法字符、收掉尾部的点与空格，
 * **首部空格保留**（` (通用)` 与标题之间那个空格不能丢）。缺席 / 清洗后只有空白 = 不加后缀。
 */
export function exportNameSuffix(suggested?: string): string {
  const cleaned = stripIllegalNameChars(suggested ?? "").replace(/[. ]+$/u, "");
  return cleaned.trim() === "" ? "" : cleaned;
}

/** 导出保存对话框的默认文件名：标题 + 清洗后的后缀 + 扩展名（后缀空时与今天一样只有标题） */
export function exportFileName(title: string, suggestedSuffix: string | undefined, ext: string): string {
  return `${stripDocExtension(title.trim()).trim()}${exportNameSuffix(suggestedSuffix)}.${ext}`;
}

/** 文档：md / markdown / txt（文件面板用文档编辑器接管的类型） */
const isMarkdownPath = (path: string): boolean => /\.(?:md|markdown|txt)$/i.test(path);
/** 能当「文档」打开的文件：Markdown / 纯文本文档（含旧版 .md 演示文稿），和 v2 的 .slides.json 演示文稿 */
const isDocFilePath = (path: string): boolean => isMarkdownPath(path) || isDeckPath(path);

/**
 * 白名单：path realpath 之后落在可写根之内、是 `.md`、是个文件。返回真实路径。
 * 越界 / 不存在 / 不是 .md 一律抛——这条通道不能变成读写任意文件的后门。
 */
export async function resolveDocPath(roots: readonly FileRoot[], path: string): Promise<string> {
  if (!isDocFilePath(path)) throw uiFailure({ code: "doc-unsupported", path });
  const allowed = roots.filter((root) => root.exists && WRITABLE_KINDS.has(root.kind)).map((root) => root.path);
  const real = await realpathInside(path, allowed);
  if (real === null) {
    // 区分「文件没了」与「不在允许的目录里」：前者是用户在 Finder 里改名 / 删除了，要说人话并给出路
    let gone = false;
    try {
      await realpath(path);
    } catch (cause) {
      gone = isNotFound(cause) && allowed.some((root) => isInside(root, path));
    }
    if (gone) throw new Error(`${DOC_GONE}: 文件被移走或删除了`);
    throw uiFailure({ code: "doc-outside", path });
  }
  if (!isDocFilePath(real)) throw uiFailure({ code: "doc-unsupported", path: real });
  const stats = await stat(real);
  if (!stats.isFile()) throw uiFailure({ code: "doc-not-file", path: real });
  return real;
}

/** 原文件的换行风格：含 CRLF 就是 CRLF（写回时还原，Windows 文件改一个字不该变成整份 diff） */
export function detectEol(raw: string): "lf" | "crlf" {
  return raw.includes("\r\n") ? "crlf" : "lf";
}

async function readRawAt(real: string): Promise<{ file: DocFile; eol: "lf" | "crlf"; mode: number }> {
  const stats = await stat(real);
  if (stats.size > DOC_MAX_BYTES) throw uiFailure({ code: "doc-too-large", bytes: stats.size, path: real });
  const raw = await readFile(real, "utf8");
  const text = normalizeNewlines(raw);
  return {
    file: { text, hash: hashText(text), modifiedAt: stats.mtimeMs },
    eol: detectEol(raw),
    mode: stats.mode & 0o7777,
  };
}

async function readDocAt(real: string): Promise<DocFile> {
  return (await readRawAt(real)).file;
}

export async function readDoc(roots: readonly FileRoot[], path: string): Promise<DocFile> {
  return readDocAt(await resolveDocPath(roots, path));
}

/** 同一份文件的写入排队：两次写不交错（比较与 rename 之间不被另一次写插进来） */
const writeQueues = new Map<string, Promise<unknown>>();

export async function writeDoc(roots: readonly FileRoot[], req: DocWriteRequest): Promise<DocWriteResult> {
  const real = await resolveDocPath(roots, req.path);
  const previous = writeQueues.get(real) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => writeDocAt(real, req));
  writeQueues.set(real, run);
  try {
    return await run;
  } finally {
    if (writeQueues.get(real) === run) writeQueues.delete(real);
  }
}

async function writeDocAt(real: string, req: DocWriteRequest): Promise<DocWriteResult> {
  const text = normalizeNewlines(req.text);
  if (Buffer.byteLength(text) > DOC_MAX_BYTES) throw uiFailure({ code: "doc-write-too-large" });
  const { file: current, eol, mode } = await readRawAt(real);
  if (current.hash !== req.expectedHash) return { ok: false, reason: "conflict", file: current };
  // 内容没变就不写：不白动 mtime，也不制造一次自己的回声
  if (current.text === text) return { ok: true, hash: current.hash, modifiedAt: current.modifiedAt };
  // 只读文件不写穿：rename 换 inode 不看原文件的权限位，目录可写时 444 的文件也会被「静默覆盖」
  try {
    await access(real, constants.W_OK);
  } catch {
    return { ok: false, reason: "readonly" };
  }
  await writeTextAtomic(real, eol === "crlf" ? text.replace(/\n/g, "\r\n") : text, { mode });
  const stats = await stat(real);
  return { ok: true, hash: hashText(text), modifiedAt: stats.mtimeMs };
}

/** 新建：工作区根下，重名加序号（`未命名文档 2.md`）。根不存在不建，报出来 */
export async function createDoc(roots: readonly FileRoot[], req: DocCreateRequest): Promise<DocCreated> {
  const root = roots.find((candidate) => candidate.kind === "workspace" && candidate.exists);
  if (root === undefined) throw uiFailure({ code: "doc-no-workspace" });
  const base = req.kind === "slides" ? NEW_DECK_NAME : NEW_DOC_NAME;
  const ext = req.kind === "slides" ? ".slides.json" : ".md";
  for (let n = 1; n < 1000; n += 1) {
    const name = n === 1 ? base : `${base} ${n}`;
    const path = join(root.path, `${name}${ext}`);
    // 演示文稿：标题取文件名，带一页空白——打开就能动手
    const initial = req.kind === "slides" ? serializeDeck(createDeck({ title: name })) : "";
    try {
      // wx：已存在就 EEXIST，不覆盖；并发新建各拿各的序号
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(initial, "utf8");
      } finally {
        await handle.close();
      }
    } catch (cause) {
      if (errorCode(cause) === "EEXIST") continue;
      throw cause;
    }
    const real = await realpath(path);
    return { path: real, text: initial, hash: hashText(initial), modifiedAt: (await stat(real)).mtimeMs };
  }
  throw uiFailure({ code: "doc-name-exhausted" });
}

/** 列表扫描时不进的目录：依赖与构建产物里的 .md 不是用户的文档 */
const SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "out",
  "build",
  "target",
  "vendor",
  "__pycache__",
]);
/** 扫描的目录数闸：Home 指到一个巨大的目录树也不会扫到天荒地老 */
const LIST_DIR_BUDGET = 1500;
/** 判类型只看文件开头这么多字节（front matter 在最前面） */
const HEAD_BYTES = 1024;

async function kindOfFile(path: string): Promise<DocKind> {
  if (isDeckPath(path)) return "slides";
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return isDeckText(normalizeNewlines(buffer.toString("utf8", 0, bytesRead))) ? "slides" : "doc";
  } catch {
    return "doc";
  } finally {
    await handle?.close();
  }
}

/** 判类型一批读几份文件头：并发读，凑够 limit 份就停，不为列表读遍整个工作区 */
const KIND_BATCH = 32;

/**
 * 工作区根下的文档 / 演示文稿，最近改的在前。**先按类筛、再取前 limit 份**：
 * 以前是「混着取前 200 份、再在界面上按类过滤」，工作区里 .md 一多，演示文稿全被挤出名额（600 份 md + 30 份演示文稿时
 * 列表里一份演示文稿都没有）。判类型要读 .md 的文件头，所以按批读、读到 limit+1 份同类就停（多出的那一份只用来回答 `more`）。
 */
export async function listDocs(roots: readonly FileRoot[], options: ListDocsOptions = {}): Promise<DocListing> {
  const root = roots.find((candidate) => candidate.kind === "workspace" && candidate.exists);
  if (root === undefined) return { root: null, entries: [], more: false, rememberedExists: false };
  const limit = Math.max(0, options.limit ?? DOC_LIST_LIMIT);
  const found: { path: string; modifiedAt: number }[] = [];
  let budget = LIST_DIR_BUDGET;
  const queue: { dir: string; depth: number }[] = [{ dir: root.path, depth: 0 }];
  while (queue.length > 0 && budget > 0) {
    const { dir, depth } = queue.shift() as { dir: string; depth: number };
    budget -= 1;
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // 读不了的子目录（被删 / 权限）跳过：列表是找文档的便利，不为一个目录废掉整份
    }
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        if (depth < DOC_LIST_DEPTH && !SKIP_DIRS.has(dirent.name)) queue.push({ dir: full, depth: depth + 1 });
      } else if (dirent.isFile() && (/\.(?:md|markdown)$/i.test(dirent.name) || isDeckPath(dirent.name))) {
        try {
          found.push({ path: full, modifiedAt: (await stat(full)).mtimeMs });
        } catch {
          // 列表与 stat 之间被删：跳过
        }
      }
    }
  }
  found.sort((a, b) => b.modifiedAt - a.modifiedAt);
  const entries: DocListEntry[] = [];
  let more = false;
  for (let start = 0; start < found.length && !more; start += KIND_BATCH) {
    const batch = found.slice(start, start + KIND_BATCH);
    const kinds = await Promise.all(batch.map((file) => kindOfFile(file.path)));
    for (const [index, file] of batch.entries()) {
      const kind = kinds[index] as DocKind;
      if (options.kind !== undefined && kind !== options.kind) continue;
      if (entries.length >= limit) {
        more = true;
        break;
      }
      entries.push({
        path: file.path,
        name: basename(file.path),
        relative: relative(root.path, file.path),
        kind,
        modifiedAt: file.modifiedAt,
      });
    }
  }
  return { root: await realRoot(root.path), entries, more, rememberedExists: await stillThere(roots, options) };
}

export interface ListDocsOptions {
  kind?: DocKind | undefined;
  limit?: number | undefined;
  remembered?: string | undefined;
}

async function realRoot(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** 面板记着的那份还在不在：过白名单、是文件、类型对得上 */
async function stillThere(roots: readonly FileRoot[], options: ListDocsOptions): Promise<boolean> {
  if (options.remembered === undefined) return false;
  try {
    const real = await resolveDocPath(roots, options.remembered);
    return options.kind === undefined || (await kindOfFile(real)) === options.kind;
  } catch {
    return false;
  }
}

/**
 * 文档监听。key 由调用方定（窗口 id + 路径）；同一个 key 重复 watch 是换新的、不叠加。
 * 事件合并：60ms 内同一份文件的多次触发只报一次（一次保存常带 2–3 个 fs 事件）。
 */
export class DocWatchers {
  private readonly entries = new Map<string, { close: () => void }>();

  /** @param onChange 被监听的文件在盘上变了（可能是自己刚写的，renderer 去回声） */
  async watch(key: string, real: string, onChange: () => void): Promise<void> {
    this.unwatch(key);
    const dir = dirname(real);
    const name = basename(real);
    let timer: NodeJS.Timeout | null = null;
    const fire = (): void => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        onChange();
      }, 60);
    };
    let watcher: FSWatcher | null = null;
    try {
      watcher = watch(dir, { persistent: false }, (_event, filename) => {
        // filename 缺失（个别平台）当作「可能是它」
        if (filename === null || filename === undefined || filename.toString() === name) fire();
      });
      watcher.on("error", () => undefined);
    } catch {
      // 目录监听建不起来：只靠下面的兜底轮询
    }
    let last = await statSignature(real);
    const poll = setInterval(() => {
      void statSignature(real).then((signature) => {
        if (signature !== last) {
          last = signature;
          fire();
        }
      });
    }, 2000);
    poll.unref();
    this.entries.set(key, {
      close: () => {
        if (timer !== null) clearTimeout(timer);
        clearInterval(poll);
        watcher?.close();
      },
    });
  }

  unwatch(key: string): void {
    this.entries.get(key)?.close();
    this.entries.delete(key);
  }

  /** 关掉某个前缀下的全部（窗口关了：`<窗口 id>:`） */
  unwatchPrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.unwatch(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

async function statSignature(path: string): Promise<string> {
  try {
    const stats = await stat(path);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "gone";
  }
}
