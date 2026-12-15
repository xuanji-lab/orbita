/**
 * 结构化期望（P0-1 / P0-4）的**解析、脱敏与摘要**（主进程纯模块）。
 *
 * 三件事，每件都有一个「不做就会出事」的理由：
 *   1. `normalizeExpectation`：请求跨进程而来，形状不可信。把不认识的 kind / 缺字段的期望
 *      当成「没有期望」而不是抛错——一条坏期望不该让一次已经发生的动作变成工具错误；
 *   2. `expectationSummary`：**原文（equals / contains）只允许留在内存里比对**。审计一旦
 *      写了它，登录页上的密码就会永久落进工作台 JSONL。摘要只留长度与 SHA-256；
 *   3. `redactRequestForAudit`：同理，`text` / `value` 一律换成字符数与哈希；`intent` 是
 *      可读的动作描述，**保留原文但先做代码级秘密处理**（请求里的输入值 + 常见凭据形状），
 *      其余目标字段（坐标 / 选择器 / ref / name / key / url）保留——排障与回放需要它们。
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

/** 太短的值不参与原文替换：把「OK」「abc」这类词当秘密全局替换会把正常句子抹花 */
const MIN_SECRET_CHARS = 3;

/**
 * 秘密关键词后面常见的正常词：名词（「密码框」不是「密码的值」）与连接词
 * （「password into the field」「verification code and submit」里的 into / and）都不能一起收掉。
 */
const BENIGN_AFTER_SECRET = new Set([
  "into",
  "onto",
  "to",
  "and",
  "then",
  "for",
  "from",
  "with",
  "after",
  "before",
  "in",
  "on",
  "at",
  "by",
  "of",
  "the",
  "a",
  "an",
  "this",
  "that",
  "these",
  "those",
  "your",
  "their",
  "its",
  "my",
  "our",
  "here",
  "below",
  "above",
  "field",
  "fields",
  "input",
  "box",
  "textbox",
  "area",
  "manager",
  "prompt",
  "page",
  "form",
  "window",
  "entry",
  "reset",
  "hint",
  "strength",
  "policy",
  "rule",
  "rules",
  "requirement",
  "requirements",
  "框",
  "输入框",
  "栏",
  "字段",
  "区域",
  "页面",
  "表单",
  "管理器",
  "提示",
  "强度",
  "策略",
  "规则",
  "要求",
  "按钮",
  "控件",
]);

const CN_SECRET_KEYS =
  "密码|口令|令牌|密钥|验证码|校验码|动态码|一次性密码|短信验证码|输入值|输入内容|输入文本";
const CN_SECRET_CONNECTORS = "是|为|改成|改为|填成|填入|填写|设为|设置成|等于";

/** 请求里可能被模型顺手写进 intent 的秘密值：text / value / equals 与 expect 的两个比对值 */
function secretValuesOf(request: ComputerUseToolRequest): string[] {
  const values = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.length >= MIN_SECRET_CHARS) values.add(value);
  };
  const record = request as unknown as Record<string, unknown>;
  add(record["text"]);
  add(record["value"]);
  add(record["equals"]);
  const expect = request.expect;
  if (expect !== undefined) {
    add(expect.contains);
    add(expect.equals);
  }
  // 长的先换：短值可能是长值的子串，反过来的话会留下半截原文
  return [...values].sort((left, right) => right.length - left.length);
}

/** 常见凭据形状的逐行脱敏（与诊断包 `sanitizeLine` 同一口径，另加中文关键词） */
function scrubSecretShapes(text: string): string {
  let out = text;
  // Cookie / Authorization / Bearer：形状没有固定 key 名，整段收掉
  out = out.replace(/\bCookie\s*:\s*[^\r\n]+/gi, "Cookie: [redacted]");
  out = out.replace(/Authorization\s*:\s*Bearer\s+\S+/gi, "Authorization: Bearer [redacted]");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  // JSON / 引号里的 key:value
  out = out.replace(
    /(["'])(token|password|passwd|pwd|secret|authorization|api[-_]?key)\1\s*:\s*"([^"]*)"/gi,
    '"$2":"[redacted]"',
  );
  out = out.replace(
    /(["'])(token|password|passwd|pwd|secret|authorization|api[-_]?key)\1\s*:\s*'([^']*)'/gi,
    '"$2":"[redacted]"',
  );
  // key=value / key: value（值吃到空白或标点）
  out = out.replace(
    /(token|password|passwd|pwd|secret|authorization|api[-_]?key)\s*([:=：])\s*(?!\[redacted\]|Bearer\b)[^\s,;，。；]+/gi,
    "$1$2[redacted]",
  );
  // password "值" / password '值'
  out = out.replace(
    /(token|password|passwd|pwd|secret|api[-_]?key)\s+(["'])([^"']*)\2/gi,
    "$1 [redacted]",
  );
  // 常见 key 形态：没有 key 名可依，只能按值收
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
  out = out.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g,
    "[redacted]",
  );
  out = out.replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted-hex]");

  const valueShape = `(?!\\[redacted\\])(?:["'][^"']*["']|[^\\s，。；,;、"'\x60]+)`;
  const benign = (value: string): boolean =>
    BENIGN_AFTER_SECRET.has(value.replace(/^["']|["']$/g, "").toLowerCase());

  // 中文：密码填成 X / 密码是 X / 密码：X
  const cnConnector = `(\\s*(?:(?:${CN_SECRET_CONNECTORS})\\s*[:：=]?|[:：=])\\s*)`;
  out = out.replace(
    new RegExp(`(${CN_SECRET_KEYS})${cnConnector}(${valueShape})`, "g"),
    (match, key: string, separator: string, value: string) =>
      benign(value) ? match : `${key}${separator}[redacted]`,
  );
  // 中文：密码 X（空白分隔）
  out = out.replace(
    new RegExp(`(${CN_SECRET_KEYS})(\\s+)(${valueShape})`, "g"),
    (match, key: string, separator: string, value: string) =>
      benign(value) ? match : `${key}${separator}[redacted]`,
  );
  // 中文：在密码框输入 X（关键词与动词之间隔着「框 / 栏」等一个字）
  const cnVerb = `([^\\s，。；,;、"'\x60]{0,6}(?:输入|填入|填写|键入|填成|改成|设为)\\s*)`;
  out = out.replace(
    new RegExp(`(${CN_SECRET_KEYS})${cnVerb}(${valueShape})`, "g"),
    (match, key: string, middle: string, value: string) =>
      benign(value) ? match : `${key}${middle}[redacted]`,
  );

  // 英文：password is X / password: X / password X / token "X"。值里不收汉字：
  // 「输入 token 到输入框」是正常动作描述，不该因为一个英文关键词就抹掉后半句。
  out = out.replace(
    /\b(password|passwd|pwd|token|secret|api[-_]?key|verification code|one[- ]time code|otp|cvv|pin|typed value|input value)\b(\s*(?:(?:is|to|as|equals?)\s+|[:=：]\s*|\s+))(["']?)(?!\[redacted\])([^\s,;，。；\u4e00-\u9fff]+)/gi,
    (match, key: string, separator: string, _quote: string, value: string) =>
      benign(value) ? match : `${key}${separator}[redacted]`,
  );

  // 最后一道：没有关键词的长随机串（大小写 + 数字混合，>=20 字符），多半是密码 / 令牌
  out = out.replace(
    /\b(?=[A-Za-z0-9_-]{20,}\b)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]+\b/g,
    "[redacted]",
  );
  return out;
}

/**
 * intent 的**代码级脱敏**：保留可读动作描述，只把秘密片段换成 `[redacted]`。
 *
 * 两类来源都收：
 *   · 请求里已有的秘密值（text / value / equals / expect 比对值）在 intent 里原样出现；
 *   · 模型直接把密码 / 令牌 / 验证码按常见凭据形状写进 intent。
 */
export function redactIntentForAudit(intent: string, request?: ComputerUseToolRequest): string {
  let out = intent;
  if (request !== undefined) {
    for (const secret of secretValuesOf(request)) out = out.split(secret).join("[redacted]");
  }
  return scrubSecretShapes(out);
}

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

/** 意图的安全摘要：先脱敏，再去掉首尾空白、截到 300 字（审计要能读，不能无限长） */
export function intentSummary(
  intent: string | undefined,
  request?: ComputerUseToolRequest,
): string | undefined {
  if (intent === undefined) return undefined;
  const trimmed = redactIntentForAudit(intent, request).trim();
  if (trimmed === "") return undefined;
  return trimmed.length > INTENT_MAX_CHARS ? `${trimmed.slice(0, INTENT_MAX_CHARS)}…` : trimmed;
}

/**
 * 请求 → 审计入参。**正文脱敏的唯一入口**（审计与回执共用同一套字段名）。
 *
 * 规则：
 *   · `text`（type / sandbox-type / clipboard-write / dialog 的 path 之外）→ `textChars`；
 *   · `value` / `equals` → `<字段>Chars` + `<字段>Sha256`；
 *   · `intent` → 代码级脱敏后的可读动作描述（正常句子原样保留，秘密片段换成 `[redacted]`）；
 *   · 其余字段原样（坐标、选择器、ref / name、key、url、hwnd、按钮、delta…）。
 * `expect` 由 `expectationSummary` 单独处理，这里把它整条拿掉。
 */
export function redactRequestForAudit(request: ComputerUseToolRequest): Record<string, unknown> {
  const record = request as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "expect") continue;
    if (key === "intent") {
      if (typeof value === "string") {
        const sanitized = intentSummary(value, request);
        if (sanitized !== undefined) out["intent"] = sanitized;
      }
      continue;
    }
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
