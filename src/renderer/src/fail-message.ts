/**
 * 主进程失败 → 界面文案的**唯一出口**（2026-12-02 验收：同一段 `cause.message`
 * 在 renderer 里复制了 6 份，主进程写的中文句子就这样原样上了英文界面）。
 *
 * 原则：**主进程只回原因码 + 事实，不回句子；界面文案只由 renderer 按语言拼。**
 * 三条规则，优先级从高到低：
 * 1. 结构化失败（`{ code, path | workspaceId }`）→ 按 code 查 `t.failures` 拼句；
 * 2. `Error` 且 message **不含 CJK / 全角标点**（技术英文，如 `HTTP 404`）→ 原样显示；
 * 3. 含 CJK、或形状认不出 → 一句通用的本地化文案；**原文只进 console**（运行时网：
 *    英文界面出现中文原文时打 `[i18n]` 日志，开发期当场能看见是哪条主进程文案没有收口）。
 *
 * 纯函数、不读 React：`node --test` 直接验三种分支与 zh 输出逐字不变。
 */
import type { Language } from "../../shared/settings.ts";
import { uiFailureOf, type UiFailure } from "../../shared/failure.ts";
import type { Messages } from "./messages-en.ts";
import { ipcErrorText } from "./utils/ipc-error.ts";

/** 汉字（含扩展 A）与全角标点 / 全角 ASCII：与静态守卫同一个字符集 */
export const CJK_OR_FULLWIDTH = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff5e]/;

function failureText(failure: UiFailure, t: Messages): string {
  switch (failure.code) {
    case "attach-missing":
      return t.failures.attachMissing(failure.path);
    case "attach-not-directory":
      return t.failures.attachNotDirectory(failure.path);
    case "workspace-missing":
      return t.failures.workspaceMissing(failure.workspaceId);
    case "terminal-start-timeout":
      return t.failures.terminalStartTimeout;
    case "terminal-runtime-timeout":
      return t.failures.terminalRuntimeTimeout;
    case "terminal-runtime-exited":
      return t.failures.terminalRuntimeExited;
    case "doc-unsupported":
      return t.failures.docUnsupported(failure.path);
    case "doc-outside":
      return t.failures.docOutside(failure.path);
    case "doc-not-file":
      return t.failures.docNotFile(failure.path);
    case "doc-too-large":
      return t.failures.docTooLarge(failure.bytes, failure.path);
    case "doc-write-too-large":
      return t.failures.docWriteTooLarge;
    case "doc-no-workspace":
      return t.failures.docNoWorkspace;
    case "doc-name-exhausted":
      return t.failures.docNameExhausted;
    case "doc-not-image":
      return t.failures.docNotImage(failure.path);
    case "doc-image-too-large":
      return t.failures.docImageTooLarge;
    case "doc-image-no-dir":
      return t.failures.docImageNoDir;
    case "doc-attachment-outside":
      return t.failures.docAttachmentOutside;
    case "doc-image-name-conflict":
      return t.failures.docImageNameConflict;
    case "doc-export-no-print":
      return t.failures.docExportNoPrint;
    case "doc-export-pages-mismatch":
      return t.failures.docExportPagesMismatch(failure.pdfPages, failure.deckPages);
    case "slides-bad-format":
      return t.failures.slidesBadFormat(failure.format);
    case "slides-bad-asset-path":
      return t.failures.slidesBadAssetPath(failure.src);
    case "slides-asset-missing":
      return t.failures.slidesAssetMissing(failure.src);
    case "slides-asset-too-large":
      return t.failures.slidesAssetTooLarge;
    case "slides-asset-too-large-mb":
      return t.failures.slidesAssetTooLargeMb(failure.megabytes);
    case "slides-asset-unsupported":
      return t.failures.slidesAssetUnsupported;
    case "slides-asset-unsupported-list":
      return t.failures.slidesAssetUnsupportedList;
    case "slides-asset-empty":
      return t.failures.slidesAssetEmpty;
    case "slides-asset-name-conflict":
      return t.failures.slidesAssetNameConflict;
    case "slides-convert-not-md":
      return t.failures.slidesConvertNotMd;
    case "slides-convert-name-exhausted":
      return t.failures.slidesConvertNameExhausted;
    case "slides-deck-too-large":
      return t.failures.slidesDeckTooLarge(failure.bytes);
    case "slides-deck-empty":
      return t.failures.slidesDeckEmpty;
    case "slides-page-missing":
      return t.failures.slidesPageMissing(failure.page, failure.total);
    case "provider-oauth-cancelled":
      return t.failures.providerOauthCancelled;
    case "provider-oauth-timeout-callback":
      return t.failures.providerOauthTimeoutCallback;
    case "provider-oauth-timeout-return":
      return t.failures.providerOauthTimeoutReturn;
    case "provider-oauth-no-flow":
      return t.failures.providerOauthNoFlow(failure.kind);
    case "provider-oauth-pi-missing":
      return t.failures.providerOauthPiMissing(failure.kind);
    case "provider-oauth-no-method":
      return t.failures.providerOauthNoMethod;
    case "provider-oauth-needs-key":
      return t.failures.providerOauthNeedsKey;
    case "provider-oauth-unexpected-callback":
      return t.failures.providerOauthUnexpectedCallback;
    case "provider-oauth-missing-fields":
      return t.failures.providerOauthMissingFields;
    case "provider-oauth-token-http":
      return t.failures.providerOauthTokenHttp(failure.status, failure.detail);
    case "provider-oauth-token-network":
      return t.failures.providerOauthTokenNetwork(failure.detail);
    case "provider-oauth-token-json":
      return t.failures.providerOauthTokenJson(failure.detail);
  }
}

/**
 * 技术原文（tooltip / 日志用）：没有 CJK 才回；含 CJK 时**丢弃并只进 console**。
 * `source` 只用来让日志说得清是哪一处（例如 "update"）。
 */
export function technicalDetail(message: string, language: Language, source = "main"): string | null {
  const text = message.trim();
  if (text === "") return null;
  if (CJK_OR_FULLWIDTH.test(text)) {
    console.error(
      `[i18n] ${source} returned unlocalized text (dropped from the ${language} UI): ${text}`,
    );
    return null;
  }
  return text;
}

/**
 * 把一个 catch 到的失败变成一句界面文案。所有主进程调用的 catch 都走这里，
 * 不要各自写 `cause instanceof Error ? cause.message : String(cause)`。
 */
export function failMessage(cause: unknown, t: Messages, language: Language): string {
  const failure = uiFailureOf(cause);
  if (failure !== null) return failureText(failure, t);

  // 剥掉 Electron 的 "Error invoking remote method 'x': Error:" 包装（对用户是纯噪音）。
  // 不是 Error / 字符串的抛出物（undefined、普通对象）没有可读内容——直接走兜底。
  const message = (cause instanceof Error ? ipcErrorText(cause) : typeof cause === "string" ? cause : "").trim();
  if (message === "") return t.failures.generic;
  if (CJK_OR_FULLWIDTH.test(message)) {
    console.error(`[i18n] main returned unlocalized text (dropped from the ${language} UI): ${message}`);
    return t.failures.generic;
  }
  return message;
}
