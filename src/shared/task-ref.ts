/**
 * 任务引用：用户把侧栏里的一条会话拖进输入框，在松手处插一颗胶囊；这条消息就带上「去读那条任务」的指针。
 *
 * 两种写法，一进一出（设计取舍见 2026-11-23 提交说明）：
 * - **输入框里是短 token `[任务 xxxxxxxx]`**（会话 id 去连字符后的前 12 位十六进制）。草稿、撤销、排队、撤回都只认
 *   这一段字符串，不另设状态表——与「图 N」小签的区别是它不依赖附件序号，自己就带着指向。
 *   textarea 里的 token 占多宽，胶囊就占多宽（镜像层逐字对齐），所以必须短；整条 uuid 加标题会把胶囊撑到一整行。
 *   名字不存在 token 里，由渲染侧按会话列表现查（标题改了胶囊跟着变；查不到的 token 只是普通文字，不画成胶囊）。
 * - **发送时就地展开成 `<referenced_task id="…" title="…" />`**（token 在句中的位置保留，「把 A 和 B 对比」
 *   读得通）。转录与 pi 本子存的就是展开后的整段话；气泡 / 撤回再把标签折回 token。
 *   **只给指针不给内容**：几十轮的转录直接内联会把每轮请求撑爆，模型按需用 read_task 读概览或指定轮次
 *   （读法写在 agent/task-tools.ts 的 promptGuidelines，那里只认这里的标签名）。
 *
 * 前缀 12 位十六进制在一个人的会话库里不会撞；万一撞了（多于一条会话以它开头）按「查不到」处理，
 * 不乱指——宁可不画胶囊，不指错会话。
 *
 * 互联电脑上的会话同一套做法，token 是 `[会话 xxxxxxxxxxxx]`：12 位是整串 ref（cloud:<互联电脑>/<工作区>/<会话>）的
 * 散列，不是会话 id——同一条会话 id 可以出现在两台互联电脑上。发送时按「是谁的」展开成两种标签：我的展开成
 * `<referenced_task id="cloud:…" />`（read_task 读），队友的展开成 `<referenced_session ref owner title />`（read_others 读）。
 */

import { insertInlineTokens } from "./prompt-image-refs.ts";

export interface TaskRef {
  id: string;
  title: string;
  /** 只有从已发出的标签里解析回来的才有：发送时这条引用对同伴开到哪一步（RefShare） */
  share?: RefShare;
}

/**
 * 发在共享着的会话里的引用，发送时说的是对读副本的同伴开到哪一步。只是给读者的信息（打不开时据此说为什么）；
 * 上传侧从不据它开任何会话，开哪些只认发送请求里的 openRefs（agent-ipc.ts），读者能不能点开只看副本在不在。
 * - open：发送时开给了同伴；
 * - name：只给名字 / 这一段，那条会话不开；
 * - elsewhere：那条会话在另一台互联电脑上，这条引用从不打开它。
 * 缺席 = 不是在共享着的会话里发的（或老版本发的）：同 name，什么都不开
 */
export type RefShare = "open" | "name" | "elsewhere";

const REF_SHARES: readonly RefShare[] = ["open", "name", "elsewhere"];

function parseShare(value: string | undefined): { share?: RefShare } {
  return value !== undefined && (REF_SHARES as readonly string[]).includes(value) ? { share: value as RefShare } : {};
}

/** 侧栏会话行 → 输入框的拖拽数据类型（payload 是 JSON 的 TaskRef） */
export const TASK_REF_MIME = "application/x-orbita-task";

export const TASK_REF_TAG = "referenced_task";

/** 互联电脑上的一条会话（输入框的会话胶囊）。owner = 队友的名字；我的、未署名的是 null */
export interface LinkedSessionRef {
  /** 整串 cloud: ref（shared/remote-sessions.ts 的 cloudRefOf） */
  ref: string;
  title: string;
  owner: string | null;
  mine: boolean;
  /** 同 TaskRef.share：只有从已发出的标签里解析回来的才有 */
  share?: RefShare;
}

/** 侧栏 / 同伴页的互联电脑会话行 → 输入框的拖拽数据类型（payload 是 JSON 的 LinkedSessionRef） */
export const LINKED_SESSION_MIME = "application/x-orbita-linked-session";

export const SESSION_REF_TAG = "referenced_session";

const CLOUD_REF_PREFIX = "cloud:";

/**
 * token 里写会话 id（去掉连字符）的前几位。12 位而不是 8 位：token 占多宽胶囊就占多宽，
 * 8 位时胶囊里只放得下标题的前四五个字（2026-11-23 实测），12 位能多放两三个字，
 * 前缀撞车的概率仍可忽略（48 bit）。
 */
export const TASK_TOKEN_ID_LENGTH = 12;

/** 会话 id → token 里写的那一段（去连字符的前 TASK_TOKEN_ID_LENGTH 位）；气泡按它把标签对回 token */
export function taskIdKey(id: string): string {
  return id.replace(/-/g, "").slice(0, TASK_TOKEN_ID_LENGTH);
}

/** 会话 id → 输入框里的 token */
export function taskRefToken(id: string): string {
  return `[任务 ${taskIdKey(id)}]`;
}

const TOKEN_SOURCE = `\\[任务 ([0-9a-f]{${TASK_TOKEN_ID_LENGTH}})\\]`;

/** 够长、全是十六进制（去连字符后）——手写的残缺标签 / 乱 payload 不认 */
function isTaskId(id: string): boolean {
  return new RegExp(`^[0-9a-f]{${TASK_TOKEN_ID_LENGTH}}`).test(id.replace(/-/g, ""));
}

/** 正文里的一处任务 token：[start, end) 按 UTF-16 下标（与 textarea 的 selectionStart 同一套） */
export interface TaskTokenSpan {
  start: number;
  end: number;
  /** token 里的 id 前缀 */
  prefix: string;
}

/** 扫出正文里所有形状对的 token（不查会话是否存在） */
export function parseTaskTokens(text: string): TaskTokenSpan[] {
  const out: TaskTokenSpan[] = [];
  const pattern = new RegExp(TOKEN_SOURCE, "g");
  let hit: RegExpExecArray | null;
  while ((hit = pattern.exec(text)) !== null) {
    out.push({ start: hit.index, end: hit.index + hit[0].length, prefix: hit[1] ?? "" });
  }
  return out;
}

/** 前缀 → 唯一对得上的会话；没有或不止一条返回 null */
export function resolveTaskPrefix(prefix: string, tasks: readonly TaskRef[]): TaskRef | null {
  const matches = tasks.filter((task) => taskIdKey(task.id) === prefix);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export interface ResolvedTaskToken extends TaskTokenSpan {
  task: TaskRef;
}

/** 只留查得到会话的 token（输入框画胶囊、发送展开都以它为准） */
export function resolveTaskTokens(text: string, tasks: readonly TaskRef[]): ResolvedTaskToken[] {
  const out: ResolvedTaskToken[] = [];
  for (const span of parseTaskTokens(text)) {
    const task = resolveTaskPrefix(span.prefix, tasks);
    if (task !== null) out.push({ ...span, task });
  }
  return out;
}

/** 在指定位置插一颗任务 token（与前后文字补空格的规矩同图小签）；返回新正文、插入后的光标与插入的那段字 */
export function insertTaskToken(
  text: string,
  at: number,
  task: TaskRef,
): { text: string; caret: number; inserted: string; from: number } {
  const next = insertInlineTokens(text, at, [taskRefToken(task.id)]);
  const from = Math.max(0, Math.min(at, text.length));
  return { ...next, from, inserted: next.text.slice(from, next.caret) };
}

/** FNV-1a 64 位：同步、两端（renderer / node）同一个结果；token 只要短且稳定，不要防伪 */
function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/** cloud: ref → token 里写的那一段（整串 ref 散列的前 TASK_TOKEN_ID_LENGTH 位） */
export function linkedKey(ref: string): string {
  return fnv1a64(ref).slice(0, TASK_TOKEN_ID_LENGTH);
}

export function linkedRefToken(ref: string): string {
  return `[会话 ${linkedKey(ref)}]`;
}

const LINKED_TOKEN_SOURCE = `\\[会话 ([0-9a-f]{${TASK_TOKEN_ID_LENGTH}})\\]`;

/** 扫出正文里所有形状对的会话 token（不查会话是否还在） */
export function parseLinkedTokens(text: string): TaskTokenSpan[] {
  const out: TaskTokenSpan[] = [];
  const pattern = new RegExp(LINKED_TOKEN_SOURCE, "g");
  let hit: RegExpExecArray | null;
  while ((hit = pattern.exec(text)) !== null) {
    out.push({ start: hit.index, end: hit.index + hit[0].length, prefix: hit[1] ?? "" });
  }
  return out;
}

export interface ResolvedLinkedToken extends TaskTokenSpan {
  linked: LinkedSessionRef;
}

/** 只留查得到会话的 token；同一段散列对上不止一条（撞了）按查不到 */
export function resolveLinkedTokens(text: string, linked: readonly LinkedSessionRef[]): ResolvedLinkedToken[] {
  const out: ResolvedLinkedToken[] = [];
  for (const span of parseLinkedTokens(text)) {
    const matches = linked.filter((entry) => linkedKey(entry.ref) === span.prefix);
    const only = matches.length === 1 ? matches[0] : undefined;
    if (only !== undefined) out.push({ ...span, linked: only });
  }
  return out;
}

export function insertLinkedToken(
  text: string,
  at: number,
  linked: LinkedSessionRef,
): { text: string; caret: number; inserted: string; from: number } {
  const next = insertInlineTokens(text, at, [linkedRefToken(linked.ref)]);
  const from = Math.max(0, Math.min(at, text.length));
  return { ...next, from, inserted: next.text.slice(from, next.caret) };
}

function encodeAttribute(value: string): string {
  // 换行压成空格：标签必须在一行里
  return value
    .replace(/\r?\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function decodeAttribute(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
}

function shareAttribute(share: RefShare | undefined): string {
  return share === undefined ? "" : ` share="${share}"`;
}

function taskRefTag(task: TaskRef, share: RefShare | undefined): string {
  return `<${TASK_REF_TAG} id="${encodeAttribute(task.id)}" title="${encodeAttribute(task.title)}"${shareAttribute(share)} />`;
}

function linkedTag(linked: LinkedSessionRef, share: RefShare | undefined): string {
  if (linked.mine) return `<${TASK_REF_TAG} id="${encodeAttribute(linked.ref)}" title="${encodeAttribute(linked.title)}"${shareAttribute(share)} />`;
  return `<${SESSION_REF_TAG} ref="${encodeAttribute(linked.ref)}" owner="${encodeAttribute(linked.owner ?? "")}" title="${encodeAttribute(linked.title)}"${shareAttribute(share)} />`;
}

/** 发送时每条引用开到哪一步；回 undefined = 不写 share（不在共享着的会话里） */
export type RefShareOf = (target: { kind: "task"; id: string } | { kind: "linked"; ref: string }) => RefShare | undefined;

/**
 * 发送时：把正文里查得到会话的 token 就地换成标签；其余原样。
 * 本机任务 → `<referenced_task id title />`；互联电脑上我的 → `<referenced_task id="cloud:…" title />`；
 * 队友的 → `<referenced_session ref owner title />`（owner 空 = 未署名）
 */
export function expandTaskTokens(
  text: string,
  tasks: readonly TaskRef[],
  linked: readonly LinkedSessionRef[] = [],
  shareOf: RefShareOf = () => undefined,
): string {
  const hits = [
    ...resolveTaskTokens(text, tasks).map((hit) => ({ start: hit.start, end: hit.end, tag: taskRefTag(hit.task, shareOf({ kind: "task", id: hit.task.id })) })),
    ...resolveLinkedTokens(text, linked).map((hit) => ({ start: hit.start, end: hit.end, tag: linkedTag(hit.linked, shareOf({ kind: "linked", ref: hit.linked.ref })) })),
  ].sort((a, b) => a.start - b.start);
  if (hits.length === 0) return text;
  let out = "";
  let last = 0;
  for (const hit of hits) {
    out += text.slice(last, hit.start) + hit.tag;
    last = hit.end;
  }
  return out + text.slice(last);
}

const TAG = new RegExp(`<${TASK_REF_TAG}\\b([^>]*?)/>`, "g");

function attribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return match?.[1] === undefined ? undefined : decodeAttribute(match[1]);
}

const SESSION_TAG = new RegExp(`<${SESSION_REF_TAG}\\b([^>]*?)/>`, "g");

/**
 * 已发出的正文 → 折回 token，并交出每个标签里的事实（气泡画胶囊要标题——会话可能已被删，
 * 所以标题取自标签而不是会话列表）。没有 id 的标签原样留着（宁可显示标签也不吞内容）。
 * id 短于前缀长度（手写的标签）也原样留着。`cloud:` 的 id 与 `<referenced_session>` 折成会话 token，进 linked。
 */
export function collapseTaskTags(message: string): { text: string; tasks: TaskRef[]; linked: LinkedSessionRef[] } {
  if (!message.includes(`<${TASK_REF_TAG}`) && !message.includes(`<${SESSION_REF_TAG}`)) return { text: message, tasks: [], linked: [] };
  const tasks: TaskRef[] = [];
  const linked: LinkedSessionRef[] = [];
  const text = message
    .replace(TAG, (whole, attrs: string) => {
      const id = attribute(attrs, "id");
      const share = parseShare(attribute(attrs, "share"));
      if (id !== undefined && id.startsWith(CLOUD_REF_PREFIX) && id.length > CLOUD_REF_PREFIX.length) {
        linked.push({ ref: id, title: attribute(attrs, "title") ?? "", owner: null, mine: true, ...share });
        return linkedRefToken(id);
      }
      if (id === undefined || !isTaskId(id)) return whole;
      tasks.push({ id, title: attribute(attrs, "title") ?? "", ...share });
      return taskRefToken(id);
    })
    .replace(SESSION_TAG, (whole, attrs: string) => {
      const ref = attribute(attrs, "ref");
      if (ref === undefined || !ref.startsWith(CLOUD_REF_PREFIX) || ref.length === CLOUD_REF_PREFIX.length) return whole;
      const owner = attribute(attrs, "owner") ?? "";
      linked.push({ ref, title: attribute(attrs, "title") ?? "", owner: owner === "" ? null : owner, mine: false, ...parseShare(attribute(attrs, "share")) });
      return linkedRefToken(ref);
    });
  return { text, tasks, linked };
}

/** 一条引用的键：本机会话 `task:<id>`，互联电脑上的 `linked:<cloud: 引用>`（与输入框上方那几行同一套） */
export function refKeyOf(target: { kind: "task"; id: string } | { kind: "linked"; ref: string }): string {
  return target.kind === "task" ? `task:${target.id}` : `linked:${target.ref}`;
}

const FILE_ATTRIBUTE = /\s+file="[^"]*"/g;

function withFile(tag: string, path: string | undefined): string {
  const bare = tag.replace(FILE_ATTRIBUTE, "");
  return path === undefined ? bare : bare.replace(/\s*\/>$/, ` file="${encodeAttribute(path)}" />`);
}

/**
 * 发往互联电脑之前（主进程）：每个引用标签带上那边的智能体读它的地方（file 属性，那台电脑上的绝对路径）。
 * files 的键同 refKeyOf；没有的那颗不带 file（只给了名字）。正文里原有的 file 属性一律去掉，只认这里写的。
 * 气泡折回 token 时不看 file，老客户端也不认它
 */
export function withRefFiles(message: string, files: ReadonlyMap<string, string>): string {
  if (!message.includes(`<${TASK_REF_TAG}`) && !message.includes(`<${SESSION_REF_TAG}`)) return message;
  return message
    .replace(TAG, (whole, attrs: string) => {
      const id = attribute(attrs, "id");
      if (id === undefined) return whole;
      const key = id.startsWith(CLOUD_REF_PREFIX) ? refKeyOf({ kind: "linked", ref: id }) : refKeyOf({ kind: "task", id });
      return withFile(whole, files.get(key));
    })
    .replace(SESSION_TAG, (whole, attrs: string) => {
      const ref = attribute(attrs, "ref");
      return ref === undefined ? whole : withFile(whole, files.get(refKeyOf({ kind: "linked", ref })));
    });
}

/** 拖拽 payload（JSON） */
export function taskRefPayload(task: TaskRef): string {
  return JSON.stringify({ id: task.id, title: task.title });
}

/** 拖拽 payload → TaskRef；不是我们写的形状返回 null */
export function parseTaskRefPayload(raw: string): TaskRef | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const id = (value as Record<string, unknown>)["id"];
    const title = (value as Record<string, unknown>)["title"];
    if (typeof id !== "string" || !isTaskId(id)) return null;
    return { id, title: typeof title === "string" ? title : "" };
  } catch {
    return null;
  }
}

export function linkedRefPayload(linked: LinkedSessionRef): string {
  return JSON.stringify({ ref: linked.ref, title: linked.title, owner: linked.owner, mine: linked.mine });
}

/** 拖拽 payload → LinkedSessionRef；不是我们写的形状返回 null */
export function parseLinkedRefPayload(raw: string): LinkedSessionRef | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const ref: unknown = Reflect.get(value, "ref");
    const title: unknown = Reflect.get(value, "title");
    const owner: unknown = Reflect.get(value, "owner");
    const mine: unknown = Reflect.get(value, "mine");
    if (typeof ref !== "string" || !ref.startsWith(CLOUD_REF_PREFIX) || ref.length === CLOUD_REF_PREFIX.length) return null;
    if (typeof mine !== "boolean") return null;
    return { ref, title: typeof title === "string" ? title : "", owner: typeof owner === "string" && owner !== "" && !mine ? owner : null, mine };
  } catch {
    return null;
  }
}
