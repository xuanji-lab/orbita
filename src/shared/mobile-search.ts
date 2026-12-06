/**
 * 手机全文搜索的**纯函数**（`sessions.search` 的匹配口径与片段）。
 *
 * 搜索看到的文字与手机尾部显示的是同一份：调用方先对已读记录 `foldRevertRecords` → `tailEntriesOf`，
 * 这里只补两刀尾部本身不剥的东西——回退记录已在折叠里去掉，剩下
 * **机器提问（收尾扫描）** 与 **首行是 `<channel …>` 的子会话投递信封** 不参与匹配。
 * 引用块 / 粘贴块 / 附件块 / `/skill:` 指令块在 `tailEntriesOf` 里已经剥掉，这里不重复处理；
 * 工具调用折成 `process`，没有正文，也不匹配。
 *
 * 匹配口径：trim + 连续空白压成单个空格，`toLowerCase()` 之后做 `includes`。不做分词、拼音、
 * 模糊匹配。片段按**码点**切，不切坏 emoji / 代理对。
 *
 * 纯模块：不 import electron / node，`node --test` 直接加载。
 */
import { isClosingScanText } from "./legacy-closing-scan.ts";
import { MOBILE_SEARCH, type TailEntry } from "./mobile.ts";

/** 片段里命中之前留几个码点 */
const SNIPPET_BEFORE = 32;
/** 片段里命中之后留几个码点 */
const SNIPPET_AFTER = 96;
/** 省略号（一个码点） */
const ELLIPSIS = "…";
/** 控制字符（含 C1 段）：压成空格，片段里不能带换行 / 制表 / NUL */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
/** 子会话投递信封的首行（与 `mobile-wire.ts` 拒 `reply` 的信封同一个认法） */
const CHANNEL_ENVELOPE_LINE = /^<channel\s/u;

/**
 * 归一化：控制字符换成空格，连续空白（含换行、全角空格）压成单个空格，再 trim。
 * 片段与匹配都用它，保证「在片段里找查询词」与 host 的命中口径一致。
 */
export function normalizeSearchText(raw: string): string {
  return raw.replace(CONTROL, " ").replace(/\s+/gu, " ").trim();
}

/** 查询词归一化：trim + 连续空白压单空格（大小写留给匹配那一步） */
export function normalizeSearchQuery(raw: string): string {
  return normalizeSearchText(raw);
}

/**
 * 这条尾部条目能不能被搜到：只有 user / assistant 的正文，且不是机器提问、不是子会话投递信封。
 * 返回可搜的原文；不能搜返回 null。
 */
export function searchableEntryText(entry: TailEntry): string | null {
  if (entry.kind !== "user" && entry.kind !== "assistant") return null;
  const text = entry.text;
  if (text === undefined || text.trim() === "") return null;
  const firstLine = text.split("\n")[0] ?? "";
  if (CHANNEL_ENVELOPE_LINE.test(firstLine)) return null;
  if (isClosingScanText(text)) return null;
  return text;
}

/**
 * 片段：在归一化后的正文里找第一个命中，取命中前 32 / 后 96 个码点，
 * 两端按需要补 `…`，总长不超过 `max`（默认 160）个码点。不命中返回 null。
 *
 * 命中本身永远完整保留（查询词 ≤ 64 码点，片段上限 160）：超长时只从尾巴裁。
 */
export function searchSnippet(text: string, query: string, max: number = MOBILE_SEARCH.snippetChars): string | null {
  const normalized = normalizeSearchText(text);
  const normalizedQuery = normalizeSearchQuery(query);
  if (normalizedQuery === "") return null;
  // 先按码元找位置（一次 toLowerCase + indexOf，长消息也便宜），再换算回码点下标
  const at = normalized.toLowerCase().indexOf(normalizedQuery.toLowerCase());
  if (at < 0) return null;
  const chars = [...normalized];
  let units = 0;
  let start = 0;
  while (start < chars.length && units < at) {
    units += (chars[start] ?? "").toLowerCase().length;
    start += 1;
  }
  const queryLength = [...normalizedQuery].length;
  let end = Math.min(chars.length, start + queryLength);
  const matchStart = start;
  const matchEnd = end;
  // 32 前 / 96 后各取一段，然后把总长压到 max（码点）；命中段不动
  let from = Math.max(0, matchStart - SNIPPET_BEFORE);
  let to = Math.min(chars.length, matchEnd + SNIPPET_AFTER);
  for (;;) {
    const head = from > 0 ? 1 : 0;
    const tail = to < chars.length ? 1 : 0;
    if (to - from + head + tail <= max) break;
    if (to > matchEnd) to -= 1;
    else if (from < matchStart) from += 1;
    else break;
  }
  const head = from > 0 ? ELLIPSIS : "";
  const tail = to < chars.length ? ELLIPSIS : "";
  return `${head}${chars.slice(from, to).join("")}${tail}`;
}

/**
 * `moreMatches`：已扫描范围里还有多少条**匹配记录**没列出来，按记录计数（同一条消息出现多次只算一条）。
 * 上限 `countMax - 1`（99），手机显示成 99+。
 */
export function moreMatchesOf(matched: number, shown: number, cap: number = MOBILE_SEARCH.countMax - 1): number {
  return Math.max(0, Math.min(cap, matched - shown));
}
