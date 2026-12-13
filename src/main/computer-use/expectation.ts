/**
 * 结构化期望（P0-1 / P0-4）的**解析、脱敏与摘要**（主进程纯模块）。
 *
 * 三件事，每件都有一个「不做就会出事」的理由：
 *   1. `normalizeExpectation`：请求跨进程而来，形状不可信。把不认识的 kind / 缺字段的期望
 *      当成「没有期望」而不是抛错——一条坏期望不该让一次已经发生的动作变成工具错误；
 *   2. `expectationSummary`：**原文（equals / contains）只允许留在内存里比对**。审计一旦
 *      写了它，登录页上的密码就会永久落进工作台 JSONL。摘要只留长度与 SHA-256；
 *   3. `redactRequestForAudit`：同理，`text` / `value` 一律换成字符数与哈希，其余目标字段
 *      （坐标 / 选择器 / ref / name / key / url）保留——排障与回放需要它们。
 *
 * 不 import electron、不碰 IO；只有 node:crypto 的哈希。
 */
import { createHash } from "node:crypto";
import {
  parseComputerUseExpectation,
  type ComputerUseExpectation,
  type ComputerUseToolRequest,
} from "../../shared/computer-use.ts";

/** 审计里最多保留的意图长度（模型写成长句时不该把一条审计撑成一篇） */
const INTENT_MAX_CHARS = 300;

/**
 * 请求里的 expect → 契约值。**形状校验在 shared**（工具层提前拦一次），这里只做转接；
 * 不认识 / 缺关键字段一律 null（= 没有期望）。抛错会把一次已经发生的动作变成失败，
 * 而坏期望保护不了任何东西。
 */
export function normalizeExpectation(raw: unknown): ComputerUseExpectation | null {
  return parseComputerUseExpectation(raw);
}

/** 请求对象上的 expect（已经过 normalize；缺省 null） */
export function expectationOf(request: ComputerUseToolRequest): ComputerUseExpectation | null {
  return normalizeExpectation(request.expect);
}

/** SHA-256（hex）。唯一用途：审计留指纹、正文不留原文 */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 期望的**安全摘要**（进审计；绝不进回执正文）。
 *
 * `contains` / `equals` 只留字符数与哈希：知道「它想找一个 6 字的值」足够回放，
 * 知道那 6 个字是什么则在登录页上等于泄露密码。
 */
export function expectationSummary(expect: ComputerUseExpectation): Record<string, unknown> {
  const summary: Record<string, unknown> = { kind: expect.kind };
  if (expect.selector !== undefined) summary["selector"] = expect.selector;
  if (expect.window !== undefined) summary["window"] = expect.window;
  if (expect.name !== undefined) summary["name"] = expect.name;
  if (expect.ref !== undefined) summary["ref"] = expect.ref;
  if (expect.exists !== undefined) summary["exists"] = expect.exists;
  if (expect.contains !== undefined) {
    summary["containsChars"] = expect.contains.length;
    summary["containsSha256"] = sha256Hex(expect.contains);
  }
  if (expect.equals !== undefined) {
    summary["equalsChars"] = expect.equals.length;
    summary["equalsSha256"] = sha256Hex(expect.equals);
  }
  return summary;
}

/** 意图的安全摘要：去掉首尾空白、截到 300 字（审计要能读，不能无限长） */
export function intentSummary(intent: string | undefined): string | undefined {
  if (intent === undefined) return undefined;
  const trimmed = intent.trim();
  if (trimmed === "") return undefined;
  return trimmed.length > INTENT_MAX_CHARS ? `${trimmed.slice(0, INTENT_MAX_CHARS)}…` : trimmed;
}

/**
 * 请求 → 审计入参。**正文脱敏的唯一入口**（审计与回执共用同一套字段名）。
 *
 * 规则：
 *   · `text`（type / sandbox-type / clipboard-write / dialog 的 path 之外）→ `textChars`；
 *   · `value` / `equals` → `<字段>Chars` + `<字段>Sha256`；
 *   · 其余字段原样（坐标、选择器、ref / name、key、url、hwnd、按钮、delta…）。
 * `expect` 由 `expectationSummary` 单独处理，这里把它整条拿掉。
 */
export function redactRequestForAudit(request: ComputerUseToolRequest): Record<string, unknown> {
  const record = request as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "expect") continue;
    if (key === "text") {
      out["textChars"] = typeof value === "string" ? value.length : 0;
      continue;
    }
    if (key === "value" || key === "equals") {
      if (typeof value === "string") {
        out[`${key}Chars`] = value.length;
        out[`${key}Sha256`] = sha256Hex(value);
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}
