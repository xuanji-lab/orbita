/**
 * `edit_docx` 的失败回执 → **界面句子**（按语言），以及工具卡 / 文档面板拿到的那份载荷。
 *
 * 原则（与 `fail-message.ts` 同一条，2026-12-02 验收定）：
 * **主进程与回执只给原因码 + 事实，界面文案只在这里按语言拼。**
 * 回执里的 `error` 是写给模型的英文技术句；用户看到的句子来自 `t.docx.agentEditFailed`。
 *
 * 载荷位置：`edit_docx` 的工具结果 `details.docxEditFailure = { reason, path, count, … }`
 * （成功时没有这一段）。逐字段校验，坏值判 null——同 readTaskCard 的纪律。
 *
 * 码认不出（跨版本 / 引擎原话带中文）→ 一句通用的话，原文只进 console。
 */
import {
  DOCX_EDIT_FAILURE_REASONS,
  type DocxEditFailureFacts,
  type DocxEditFailureReason,
  type DocxEditOutcome,
} from "../../../../shared/docx.ts";
import type { Messages } from "../../messages-en.ts";

export interface DocxEditFailureView {
  /** 认不出的码 = null（说通用句，原文进 console） */
  reason: DocxEditFailureReason | null;
  facts: DocxEditFailureFacts;
  /**
   * 载荷里原样的 `reason` 字符串（认得出时与 `reason` 相同）。兜底句要把**原文**打给
   * console：只记 `null` 等于什么也没记（2026-12-03 独立验收抓到）。
   */
  rawReason: string;
}

const REASON_SET: ReadonlySet<string> = new Set(DOCX_EDIT_FAILURE_REASONS);

function factsOf(value: Record<string, unknown>): DocxEditFailureFacts {
  const facts: DocxEditFailureFacts = {};
  const path = value["path"];
  if (typeof path === "string" && path !== "") facts.path = path;
  const count = value["count"];
  if (typeof count === "number" && Number.isFinite(count)) facts.count = count;
  const text = value["text"];
  if (typeof text === "string") facts.text = text;
  const seconds = value["seconds"];
  if (typeof seconds === "number" && Number.isFinite(seconds)) facts.seconds = seconds;
  const skip = value["skip"];
  if (typeof skip === "string" && skip !== "") facts.skip = skip;
  const detail = value["detail"];
  if (typeof detail === "string") facts.detail = detail;
  return facts;
}

/** 工具结果的 `details` → 失败视图；不是我们的载荷（成功的 edit_docx、别的工具）一律 null */
export function docxEditFailureOf(details: unknown): DocxEditFailureView | null {
  if (typeof details !== "object" || details === null) return null;
  const raw = (details as Record<string, unknown>)["docxEditFailure"];
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const reason = value["reason"];
  return {
    reason: typeof reason === "string" && REASON_SET.has(reason) ? (reason as DocxEditFailureReason) : null,
    facts: factsOf(value),
    // 非字符串（缺字段 / 数字 / 对象）也留个可读的原样，兜底日志才说得出收到了什么
    rawReason: typeof reason === "string" ? reason : JSON.stringify(reason ?? null),
  };
}

/** 回执本身（文档面板拿到的就是它，不经过工具结果）→ 失败视图 */
export function docxEditFailureViewOf(outcome: DocxEditOutcome): DocxEditFailureView | null {
  return outcome.ok ? null : { reason: outcome.reason, facts: outcome.facts, rawReason: outcome.reason };
}

/** 失败视图 → 一句界面话（语言由 `t` 决定）；认不出的码说通用句，细节只进 console */
export function docxEditFailureText(t: Messages, failure: DocxEditFailureView): string {
  const { reason, facts } = failure;
  switch (reason) {
    case "path-required":
    case "not-docx":
    case "file-missing":
    case "outside-workspace":
    case "not-open":
    case "editor-loading":
    case "editor-stuck":
      return t.docx.agentEditFailed[reason](facts.path ?? "");
    case "no-window":
    case "not-ready":
    case "no-view":
    case "missing-evidence":
    case "ambiguous-document":
    case "no-target":
    case "anchor-stale":
    case "range-split":
    case "not-dispatched":
      return t.docx.agentEditFailed[reason]();
    case "ambiguous-block":
      return t.docx.agentEditFailed["ambiguous-block"](facts.count ?? 0);
    case "target-not-found":
      return t.docx.agentEditFailed["target-not-found"](facts.text ?? "");
    case "busy":
      return t.docx.agentEditFailed.busy(facts.seconds ?? 0);
    case "engine-refused":
      // skip 是我们自己的枚举词，detail 是引擎的 skip message（英文；可能引用文档原文）
      return t.docx.agentEditFailed["engine-refused"](facts.skip ?? "", facts.detail ?? "");
    case "engine":
      // 其余异常只给模型看原文（error），界面上一句固定的话，原文进 console——
      // 第三方异常原话可能是中文，不能原样画到英文界面上（与 fail-message 同一条规则）
      if ((facts.detail ?? "") !== "") console.error(`[i18n] edit_docx engine failure detail (not shown in the UI): ${facts.detail ?? ""}`);
      return t.docx.agentEditFailed.engine();
    default:
      // 认不出：原文（码 + 事实）**原样**进 console，界面只说通用句
      console.error(
        `[i18n] edit_docx returned an unknown failure code (not shown in the UI): ${JSON.stringify({
          reason: failure.rawReason,
          ...facts,
        })}`,
      );
      return t.docx.agentEditFailedOther;
  }
}
