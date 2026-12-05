/**
 * 远程会话的「看记录」：助手 transcript 命令的客户端 + jsonl → TranscriptItem 的转换 + 账本署名归因。
 *
 * 转换复用导入管线的同一条派生路径（claude-code.ts 清洗 → claude-legacy.ts 构造 Message →
 * importer.ts 的 entriesToRecords / withUserTexts），区别只在不落盘：pi entry 在内存里现包
 * （id 用序号、parentId 串直链），不碰本地会话库。
 *
 * 增量策略：**每次对「到目前为止的全部行」整份重转**，不做增量状态。理由：
 * - 正确性坑都在全局——用户回退重写会让已收的行作废（rewind）、排队消息要插到指定位置、
 *   工具调用与结果的配对可能跨两次增量；保留未决状态等于把 parseClaudeCodeSession 重写一遍；
 * - 成本可接受：只有来了新的完整行才重转（偏移没变 = 零工作），耗时见 remote-transcript 测试
 *   里的大会话实测（几千行 / 几 MB 级别，转换耗时可忽略，瓶颈在 ssh 往返）。
 */
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor } from "../../shared/remote-sessions.ts";
import { UNASSIGNED_PROVIDER_ID } from "../../shared/session.ts";
import { parseClaudeCodeSession } from "../session/claude-code.ts";
import { claudeRowsToMessages } from "../session/claude-legacy.ts";
import { branchEntries, entriesToRecords } from "../session/importer.ts";
import { withUserTexts } from "../session/proma-user-text.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { requireNonNegativeInt, requireUuid } from "./validate.ts";

// ---------------------------------------------------------------------------
// 助手 transcript 命令的客户端
// ---------------------------------------------------------------------------

/** 账本里的一个回合（kind=start 的记录）：署名归因的原料 */
export interface LedgerTurn {
  turnId: string;
  /** 回合开始的 epoch ms（包装进程记账的时刻，略早于用户行落盘） */
  t: number;
  by: RemoteAuthor;
  /** 提示词前 80 字 */
  title: string;
}

export interface LiveTurn {
  turnId: string;
  by: RemoteAuthor | null;
  /** 回合开始的 epoch ms（pid 文件里的 startedAt） */
  startedAt: number;
}

export interface HelperTranscript {
  /** 从请求偏移起的完整行（不含换行符；没读完时最后一行之后可能还有半行留在服务器） */
  lines: string[];
  /** 下次从这个字节偏移接着读 */
  offset: number;
  size: number;
  live: LiveTurn | null;
  turns: LedgerTurn[];
}

export function parseAuthor(raw: unknown): RemoteAuthor | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const name = Reflect.get(raw, "name");
  if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") return null;
  const device = Reflect.get(raw, "device");
  return { id, name, device: typeof device === "string" ? device : "", verified: Reflect.get(raw, "verified") === true };
}

export function parseLedgerTurn(raw: unknown): LedgerTurn | null {
  if (typeof raw !== "object" || raw === null) return null;
  const turnId = Reflect.get(raw, "turnId");
  const t = Reflect.get(raw, "t");
  const by = parseAuthor(Reflect.get(raw, "by"));
  const title = Reflect.get(raw, "title");
  if (typeof turnId !== "string" || typeof t !== "number" || by === null || typeof title !== "string") return null;
  return { turnId, t, by, title };
}

export async function fetchTranscript(
  exec: SshExecutor,
  target: string,
  args: { sessionId: string; offset: number },
): Promise<HelperTranscript> {
  const payload = {
    cmd: "transcript",
    args: { sessionId: requireUuid(args.sessionId, "sessionId"), offset: requireNonNegativeInt(args.offset, "offset") },
  };
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, payload, 60_000);
  if (typeof data !== "object" || data === null) throw new HelperCallError("bad-output", "transcript 回的不是对象");
  const rawLines = Reflect.get(data, "lines");
  const offset = Reflect.get(data, "offset");
  const size = Reflect.get(data, "size");
  if (!Array.isArray(rawLines) || typeof offset !== "number" || typeof size !== "number") {
    throw new HelperCallError("bad-output", "transcript 回的 lines / offset / size 形状不对");
  }
  const rawLive = Reflect.get(data, "live");
  const live: LiveTurn | null =
    typeof rawLive === "object" && rawLive !== null && typeof Reflect.get(rawLive, "turnId") === "string"
      ? {
          turnId: Reflect.get(rawLive, "turnId") as string,
          by: parseAuthor(Reflect.get(rawLive, "by")),
          startedAt: typeof Reflect.get(rawLive, "startedAt") === "number" ? (Reflect.get(rawLive, "startedAt") as number) : 0,
        }
      : null;
  const rawTurns = Reflect.get(data, "turns");
  const turns: LedgerTurn[] = [];
  for (const raw of Array.isArray(rawTurns) ? rawTurns : []) {
    const turn = parseLedgerTurn(raw);
    if (turn !== null) turns.push(turn);
  }
  return { lines: rawLines.filter((line): line is string => typeof line === "string"), offset, size, live, turns };
}

// ---------------------------------------------------------------------------
// jsonl 行 → TranscriptItem（全内存，不落盘）
// ---------------------------------------------------------------------------

/** Claude Code 在被打断的会话续跑时自己注入的一来一回（isMeta 提示 + 它的应答），对人没有信息量 */
const RESUME_PROMPT_TEXT = "Continue from where you left off.";
const RESUME_ANSWER_TEXT = "No response requested.";

/**
 * 把那对续跑问答从原始行里剔掉（在清洗之前）。规则收窄到不误伤：
 * - 提示行：isMeta 的用户行、文本恰好是那句续跑提示（isMeta = 不是人写的）；
 * - 应答行：assistant 文本行、parentUuid 指向那条提示行、内容恰好只有那句应答。
 * 只剔应答行就够了——提示行进清洗后是 isMeta（display null），本就不进 transcript；
 * 但应答行是正常 assistant 行，不剔会显示成一条没头没尾的「No response requested.」。
 */
export function dropResumeExchangeLines(lines: readonly string[]): string[] {
  const resumePromptUuids = new Set<string>();
  for (const line of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    if (Reflect.get(obj, "type") !== "user" || Reflect.get(obj, "isMeta") !== true) continue;
    const message = Reflect.get(obj, "message");
    const content = typeof message === "object" && message !== null ? Reflect.get(message, "content") : null;
    // content 有字符串与块数组两种形态（真会话里是后者）
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((block) => (typeof block === "object" && block !== null && Reflect.get(block, "type") === "text" ? String(Reflect.get(block, "text")) : ""))
              .join("\n")
          : null;
    const uuid = Reflect.get(obj, "uuid");
    if (text !== null && text.trim() === RESUME_PROMPT_TEXT && typeof uuid === "string") resumePromptUuids.add(uuid);
  }
  if (resumePromptUuids.size === 0) return [...lines];
  return lines.filter((line) => {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      return true;
    }
    if (typeof obj !== "object" || obj === null) return true;
    if (Reflect.get(obj, "type") !== "assistant") return true;
    if (!resumePromptUuids.has(Reflect.get(obj, "parentUuid") as string)) return true;
    const message = Reflect.get(obj, "message");
    const content = typeof message === "object" && message !== null ? Reflect.get(message, "content") : null;
    if (!Array.isArray(content) || content.length !== 1) return true;
    const block: unknown = content[0];
    const only =
      typeof block === "object" && block !== null && Reflect.get(block, "type") === "text" ? Reflect.get(block, "text") : null;
    return !(typeof only === "string" && only.trim() === RESUME_ANSWER_TEXT);
  });
}

export interface RemoteTranscriptData {
  /** 可渲染记录：与本地会话的 ChatSession.transcript 同一个形状（pi TranscriptItem）。
      远程没有压缩界碑 / 通道标记等 Orbita 自己的记录类型（那些只从 pi entry 来，这里不造） */
  records: TranscriptItem[];
  title: string | null;
  cwd: string | null;
  /** 清洗统计（坏行 / 回退 / 排队消息 / 合成错误），排查用 */
  stats: { badLines: number; rewinds: number; queued: number; apiErrors: number };
}

/** entriesToRecords 还会产 CompactedRecord 等（pi compaction entry 来的）；这里只造 message entry，
    产物恒为 user / assistant / tool——这个守卫把「恒为」钉在类型上，导入管线哪天多产了也不会漏出去 */
function isTranscriptItem(record: { role: string }): record is TranscriptItem {
  return record.role === "user" || record.role === "assistant" || record.role === "tool";
}

/**
 * 到目前为止的全部完整行 → 可渲染记录。与导入管线同一套清洗与派生（见文件头）；
 * 用户行里「不显示」的（isMeta 注入、通知等，displays 为 null）按导入同款规则滤掉，
 * 显示的换成用户原文。
 */
export function recordsFromClaudeCodeLines(rawLines: readonly string[]): RemoteTranscriptData {
  const lines = dropResumeExchangeLines(rawLines);
  const session = parseClaudeCodeSession(lines.join("\n"));
  const { messages, userRowIndexes } = claudeRowsToMessages(session.rows, UNASSIGNED_PROVIDER_ID);
  const entries: SessionMessageEntry[] = messages.map((message, index) => ({
    type: "message",
    id: `m${index}`,
    parentId: index === 0 ? null : `m${index - 1}`,
    timestamp: new Date(typeof message.timestamp === "number" ? message.timestamp : 0).toISOString(),
    message,
  }));
  // userRowIndexes 的第 i 项是「第 i 条 user 消息来自 rows 里哪一行」——i 是 user 消息的序号，
  // 不是 messages 里的下标（assistant / toolResult 也占下标）。entry id 必须按 user 消息的
  // 实际下标取，拿序号当 id 会把原文与隐藏标记贴到别的消息上（2026-12-05 联调实抓：
  // isMeta 续跑行的序号贴到了前一条用户消息上，那句用户原文被隐藏、续跑提示自己反而显示出来）
  const userEntryIds = messages.flatMap((message, index) => (message.role === "user" ? [`m${index}`] : []));
  const hidden = new Set<string>();
  const texts = new Map<string, string>();
  userRowIndexes.forEach((row, ordinal) => {
    const entryId = userEntryIds[ordinal];
    if (entryId === undefined) return;
    const display = session.displays[row] ?? null;
    if (display === null) hidden.add(entryId);
    else texts.set(entryId, display);
  });
  const records = entriesToRecords(branchEntries(entries)).filter(
    (record) => record.role !== "user" || !hidden.has(record.id),
  );
  return {
    records: withUserTexts(records, texts).filter(isTranscriptItem),
    title: session.title,
    cwd: session.cwd,
    stats: session.stats,
  };
}

// ---------------------------------------------------------------------------
// 账本回合 → 用户消息的署名
// ---------------------------------------------------------------------------

function userTextOf(record: TranscriptItem): string {
  if (record.role !== "user") return "";
  return record.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join(" ");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 把账本回合对到记录里的用户消息上：提示词前缀（账本 title 是提示词前 80 字）+ 时间邻近
 * （账本 start 略早于用户行落盘，给 -2s ~ +15s 的窗）。一条消息只归一个回合（先到先得、
 * 时间最近的优先），对不上的留 null——宁缺毋错：经 Orca / 命令行发的消息没有账本记录，
 * 不该被错认成别人发的。
 *
 * 回 recordId → 署名。调用方按 record.id 往渲染记录上盖。
 */
export function attributeTurns(
  records: readonly TranscriptItem[],
  turns: readonly LedgerTurn[],
): Map<string, RemoteAuthor> {
  const result = new Map<string, RemoteAuthor>();
  const users = records.filter((record) => record.role === "user");
  const claimed = new Set<string>();
  for (const turn of turns) {
    const title = normalize(turn.title);
    if (title === "") continue;
    let best: { id: string; dt: number } | null = null;
    for (const record of users) {
      if (claimed.has(record.id)) continue;
      const text = normalize(userTextOf(record));
      if (text === "") continue;
      // title 是提示词的前 80 字：两边规范化后互为前缀即算对上（80 字切口可能落在空白 run 中间）
      if (!text.startsWith(title) && !title.startsWith(text)) continue;
      const dt = record.timestamp - turn.t;
      if (dt < -2000 || dt > 15_000) continue;
      if (best === null || dt < best.dt) best = { id: record.id, dt };
    }
    if (best !== null) {
      claimed.add(best.id);
      result.set(best.id, turn.by);
    }
  }
  return result;
}
