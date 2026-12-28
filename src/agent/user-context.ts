/**
 * 用户情境（user context）—— 发往模型的每条用户消息前面**临时**附上的一段元信息，
 * 目前只有一项：这条消息是什么时间、什么时区发出的。
 *
 * 为什么做：pi 的系统提示词里没有日期时间，模型感知不到「现在几点」，而时间
 * 恰恰是理解用户消息的常见语境（深夜的「先这样吧」、周五下午的「下周再弄」）。
 * 这是「让模型感知更多用户情境」的第一个落点：之后要引入的健康数据、位置 /
 * 使用环境（手机端户外使用等）都往 `UserContext` 这个结构里加字段——加字段是
 * 加法，现在不做注册表 / 插件机制 / 空字段占位（AGENTS.md「避免过度抽象」：
 * 没有第二个消费者就不建抽象层）。
 *
 * 注入位置选 **wire 层**（pi 扩展的 `context` 事件，即 transformContext），
 * 不拼进 `session.prompt` 的正文：
 * - 界面转录与 pi 本子都不落这段——`context` 事件拿到的是 structuredClone 出来的
 *   副本，替换的只是发往 provider 的那份（image-byte-budget 的 wire-only 同款）；
 * - **前缀缓存逐字节稳定**（prompt cache 按请求前缀命中）：情境文本由消息自带的
 *   `timestamp`（发送时刻定格，不随轮次重算）+ 本轮开机时解析的 IANA 时区经纯函数
 *   生成，同一份历史每轮重放结果完全相同；
 * - 不碰回声对账（runtime 的 `echoed` 按用户正文全等）、不碰撤回 / 引用 / 粘贴块
 *   的文本解析——那些都吃转录原文，原文里没有这段。
 *
 * 被否决的方案：拼进 prompt 正文（随 pi 本子永久落盘）。那样 pi 的 JSONL 里每条
 * 用户消息都带着这段机器话，read_task 的会话索引、回退预览、后续任何吃 pi 本子
 * 文本的地方都得绕开它；而且将来格式升级时，历史消息冻着旧格式、新消息带新格式，
 * 混排不一致。wire 层每轮重算则永远只有一种格式。
 *
 * 纯模块：不 import electron、不 import 进程相关的东西，可被 `node --test` 直接加载。
 */
import { hideInviteCodes, invitationsIn } from "../shared/invite-in-text.ts";
import { replyLanguageNote } from "../shared/reply-language.ts";
import type { AnswerPreferences } from "../shared/settings.ts";
import type { ContextMessage } from "./image-byte-budget.ts";
import { replyLangsOf } from "./reply-language.ts";

/** 一条用户消息发出时的情境。字段是加法：健康数据、位置等将来在这里加。 */
export interface UserContext {
  /** 消息发出时刻（epoch 毫秒）——取消息自带的 timestamp，保证重放一致 */
  sentAt: number;
  /** IANA 时区名（如 `Asia/Shanghai`），由运行环境解析 */
  timeZone: string;
  preferences?: AnswerPreferences;
  invitation?: boolean;
}

export const INVITATION_NOTE =
  "invitation: this message contains an Orbita Interconnect invitation. Tell the user to paste the whole invitation under " +
  "Settings › Interconnect › Paste invite code (设置 › 互联 › 粘贴邀请码) and do not describe any other way to join. " +
  "Its invite code is replaced by a placeholder in these conversation turns; do not ask for it.";

/**
 * 情境文本的样子（英文键名 + 本地化时间，中英文模型都读得懂）：
 *
 * ```
 * <user_context>
 * sent_at: 2026-10-12 02:31 Sun (Asia/Shanghai)
 * </user_context>
 * ```
 *
 * 标签名与键名固定为英文小写；日期数字用 `en-US` 的 2-digit 部件手工拼装，
 * 与运行环境 locale 无关——同一份输入在任何机器上字节相同（前缀缓存的硬要求）。
 */
export function formatUserContext(ctx: UserContext): string {
  const lines = [
    `sent_at: ${formatSentAt(ctx.sentAt, ctx.timeZone)} (${ctx.timeZone})`,
    ...preferenceLines(ctx.preferences),
    ...(ctx.invitation === true ? [INVITATION_NOTE] : []),
  ];
  return `<user_context>\n${lines.join("\n")}\n</user_context>`;
}

function preferenceLines(preferences: AnswerPreferences | undefined): string[] {
  const global = preferenceText(preferences?.global);
  const workspace = preferenceText(preferences?.workspace);
  const lines: string[] = [];
  if (global !== null) lines.push("answer_preferences (global):", global);
  if (workspace !== null) {
    lines.push(
      global === null
        ? "answer_preferences (workspace):"
        : "answer_preferences (workspace; wins where it conflicts with the global text):",
      workspace,
    );
  }
  return lines;
}

/**
 * 这一轮挂进 <user_context> 的偏好。子会话向父会话汇报、不直接对用户作答；聊天轮要不要带是另一件事，
 * 还没定，所以先不带。返回副本：update_preferences 写成功后就地改它，本轮下一次请求即带新文本。
 */
export function turnAnswerPreferences(turn: {
  role: "root" | "child";
  chat: boolean;
  preferences: AnswerPreferences | undefined;
}): AnswerPreferences {
  if (turn.role !== "root" || turn.chat || turn.preferences === undefined) return {};
  return { ...turn.preferences };
}

/** 用户写的字进的是我们的标签里面：去掉能提前合上 / 另开这个块的标签 */
function preferenceText(text: string | undefined): string | null {
  if (text === undefined) return null;
  const cleaned = text.replace(/<\s*\/?\s*user_context\s*>/gi, "").trim();
  return cleaned === "" ? null : cleaned;
}

/** `YYYY-MM-DD HH:mm 周几缩写`，按 ctx.timeZone 呈现（不带秒——分钟粒度够模型用了） */
function formatSentAt(sentAt: number, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    // 显式 h23：hour12:false 在部分 ICU 上会产出 "24:xx"（hourCycle h24）
    hourCycle: "h23",
    weekday: "short",
  });
  const parts = new Map<string, string>(
    fmt.formatToParts(new Date(sentAt)).map((part) => [part.type as string, part.value]),
  );
  const pad = (type: string, width = 2): string => (parts.get(type) ?? "").padStart(width, "0");
  return `${pad("year", 4)}-${pad("month")}-${pad("day")} ${pad("hour")}:${pad("minute")} ${parts.get("weekday") ?? ""}`.trimEnd();
}

/**
 * wire 层注入：给 `messages` 里每条真实用户消息（`role === "user"`）的正文前面
 * 追加一段情境文本，**末尾**再追加一行回复语言标记（`<reply_language>`，见下）。工具结果（`role === "toolResult"`）、assistant、custom 等角色
 * 原样放行——它们不是「用户发的话」。
 *
 * 回复语言标记放在末尾、与情境同属 wire 层：回复语言规则只在系统提示词里写了一次，长会话里
 * 紧挨回复的是大量英文（子会话汇报、工具输出），离得近的压过离得远的；每条消息自带一行
 * 「这条消息发出时用户的语言」就在模型眼皮底下。语言由代码按「用户亲手打的字」算
 * （agent/reply-language.ts 的 replyLangsOf，因果、逐条，重放逐字节相同）；
 * 子会话没有用户亲手打的字，用父会话写进信封的 `lang`。算不出（null）就不附。
 * 被否决的方案：只在系统提示词里把规则再强调一遍——它离回复最远，已证明不够。
 *
 * 回答偏好只挂在第一条用户消息的情境里，整份请求只出现一次：每条都挂，40 条历史就是 40 份同样的字。
 * 放第一条而不是最新一条：最新一条到下一次请求就成了历史，从它身上摘掉会改动已发过的字节，前缀缓存从那里断开；
 * 第一条在偏好不变时每次请求逐字节相同。用户改了偏好，第一条跟着变，缓存从第一条用户消息起失效一次
 * （系统提示词与工具清单那一段不受影响），之后又稳定。
 *
 * 返回 `{ messages }` 让 pi 替换发往 provider 的那份；没有任何用户消息时返回
 * `undefined`（不替换，省一次数组拷贝）。**不改动入参**（pi 传进来的虽是克隆，
 * 这里也按不可变对待，纯函数可测）。
 */
export function injectUserContext(
  messages: readonly ContextMessage[],
  timeZone: string,
  preferences?: AnswerPreferences,
): { messages: ContextMessage[] } | undefined {
  let touched = false;
  let first = true;
  const next: ContextMessage[] = [];
  const langs = replyLangsOf(messages);
  for (const [index, message] of messages.entries()) {
    const record = message as { role?: unknown; content?: unknown; timestamp?: unknown };
    if (
      record.role !== "user" ||
      typeof record.timestamp !== "number" ||
      !Number.isFinite(record.timestamp)
    ) {
      next.push(message);
      continue;
    }
    const hidden = withInviteCodesHidden(message);
    const prefix = formatUserContext({
      sentAt: record.timestamp,
      timeZone,
      ...(first && preferences !== undefined ? { preferences } : {}),
      ...(hidden === null ? {} : { invitation: true }),
    });
    first = false;
    const lang = langs[index] ?? null;
    next.push(withNotes(hidden ?? message, prefix, lang === null ? null : replyLanguageNote(lang)));
    touched = true;
  }
  return touched ? { messages: next } : undefined;
}

/**
 * 邀请码是一次性的钥匙，不进发给模型的对话：每轮重放时都在这一层换掉，转录与 pi 本子里的原文不动，
 * 界面上的消息照旧带着整份邀请。没有邀请回 null。
 */
function withInviteCodesHidden(message: ContextMessage): ContextMessage | null {
  const record = message as { content?: unknown };
  if (typeof record.content === "string") {
    return invitationsIn(record.content).length === 0 ? null : ({ ...message, content: hideInviteCodes(record.content) } as ContextMessage);
  }
  if (!Array.isArray(record.content)) return null;
  let found = false;
  const content = record.content.map((block: unknown) => {
    const text = (block as { type?: unknown; text?: unknown }).type === "text" ? (block as { text?: unknown }).text : undefined;
    if (typeof text !== "string" || invitationsIn(text).length === 0) return block;
    found = true;
    return { ...(block as object), text: hideInviteCodes(text) };
  });
  return found ? ({ ...message, content } as ContextMessage) : null;
}

/** 单条消息前面垫情境、末尾缀标记：块数组前插 / 后追一个 text 块；字符串正文直接拼接。 */
function withNotes(message: ContextMessage, prefix: string, suffix: string | null): ContextMessage {
  const record = message as { content?: unknown };
  if (typeof record.content === "string") {
    return { ...message, content: `${prefix}\n${record.content}${suffix === null ? "" : `\n${suffix}`}` } as ContextMessage;
  }
  if (Array.isArray(record.content)) {
    return {
      ...message,
      content: [
        { type: "text", text: prefix },
        ...record.content,
        ...(suffix === null ? [] : [{ type: "text", text: suffix }]),
      ],
    } as ContextMessage;
  }
  // 形状不认识（上游契约变了）：原样放行，宁可少一段情境也不毁一条消息
  return message;
}
