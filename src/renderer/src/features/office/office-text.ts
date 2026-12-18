/**
 * Office 面板里由主进程事实拼出来的句子。
 *
 * 为什么在 renderer：主进程不知道用户选的是哪种语言。旧版把整句中文写在
 * `main/office/cli.ts`，英文界面底部提示条就露出「未找到可用的 OfficeCLI。试过：…」
 * （2026-11-30 验收 D3）。现在主进程只回原因码与事实（见 shared/office.ts 的
 * `OfficeUnavailableReason` / `OfficeRenderFailure`），句子在这里按语言拼——
 * 与 `latex-settings-rows.ts` 同一条路子。
 *
 * 纯函数、不读 React：`node --test` 直接验 zh 输出逐字不变、en 输出没有汉字。
 */
import type {
  OfficeBatchState,
  OfficeDiscardFailure,
  OfficeRenderFailure,
  OfficeRevertFailure,
  OfficeUnavailableReason,
} from "../../../../shared/office.ts";

/** 这几句话用到的文案（结构类型：不把整个 Messages 拖进纯模块） */
export interface OfficeTexts {
  probeNoCandidates: string;
  probeMissing: (path: string) => string;
  probeTimeout: (path: string) => string;
  probeExit: (path: string, exit: string) => string;
  /** 多个候选之间的分隔（中文分号 / 英文分号加空格） */
  probeJoin: string;
  noCli: (tried: string) => string;
  renderUnsupportedFormat: string;
  htmlTooLarge: (megabytes: number, limitMegabytes: number) => string;
  renderTimeout: (seconds: number) => string;
  renderFailed: (exit: string, output: string) => string;
  renderNoHtml: (preview: string) => string;
  revertNoSession: string;
  revertNoEdits: string;
  revertNoBackup: string;
  revertFileLocked: string;
  revertBackupDamaged: string;
  discardNoEdits: string;
  discardNotAllowed: string;
  discardFailed: (detail: string) => string;
  statePreparing: string;
  statePrepared: string;
  stateUncertain: string;
}

/** 「未找到可用的 OfficeCLI。试过：…」——探测失败的唯一出口（提示条、工具提示、渲染降级共用） */
export function officeProbeText(failure: OfficeUnavailableReason, texts: OfficeTexts): string {
  if (failure.code === "no-candidates") return texts.noCli(texts.probeNoCandidates);
  const tried = failure.attempts.map((attempt) => {
    if (attempt.why === "missing") return texts.probeMissing(attempt.path);
    if (attempt.why === "timeout") return texts.probeTimeout(attempt.path);
    return texts.probeExit(attempt.path, String(attempt.exit));
  });
  return texts.noCli(tried.join(texts.probeJoin));
}

/** 渲染降级那一行（预览区里「Office 渲染不可用」下面的说明） */
export function officeRenderFailureText(failure: OfficeRenderFailure, texts: OfficeTexts): string {
  switch (failure.code) {
    case "unsupported-format":
      return texts.renderUnsupportedFormat;
    case "html-too-large":
      return texts.htmlTooLarge(failure.megabytes, failure.limitMegabytes);
    case "render-timeout":
      return texts.renderTimeout(failure.seconds);
    case "render-failed":
      return texts.renderFailed(String(failure.exit), failure.output);
    case "render-no-html":
      return texts.renderNoHtml(failure.preview);
    case "not-installed":
      return officeProbeText(failure.reason, texts);
  }
}

/** 改动面板的回退失败（`io` 是系统原话，照原样给） */
export function officeRevertFailureText(failure: OfficeRevertFailure, texts: OfficeTexts): string {
  switch (failure.code) {
    case "no-session":
      return texts.revertNoSession;
    case "no-edits":
      return texts.revertNoEdits;
    case "no-backup":
      return texts.revertNoBackup;
    case "file-locked":
      return texts.revertFileLocked;
    case "backup-damaged":
      return texts.revertBackupDamaged;
    case "io":
      return failure.detail;
  }
}

/** 放弃备份失败（`io` 时把系统原话接在句子里） */
export function officeDiscardFailureText(failure: OfficeDiscardFailure, texts: OfficeTexts): string {
  switch (failure.code) {
    case "no-session":
      return texts.revertNoSession;
    case "no-edits":
      return texts.discardNoEdits;
    case "not-discardable":
      return texts.discardNotAllowed;
    case "io":
      return texts.discardFailed(failure.detail);
  }
}

/** 中断批次的状态说明（committed 是正常态，不单独说一句） */
export function officeBatchStateText(state: Exclude<OfficeBatchState, "committed">, texts: OfficeTexts): string {
  switch (state) {
    case "preparing":
      return texts.statePreparing;
    case "prepared":
      return texts.statePrepared;
    case "uncertain":
      return texts.stateUncertain;
  }
}
