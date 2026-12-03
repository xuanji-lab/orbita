/**
 * 主进程 → 界面的**结构化失败**。
 *
 * 原则（2026-12-02 验收定，写进第二条守卫的注释里）：
 * **主进程只回原因码 + 事实，不回句子；界面文案只由 renderer 按语言拼。**
 *
 * 为什么必须这样：Electron 的 `ipcRenderer.invoke` 只保留 Error 的 `message`（自定义
 * 字段在 IPC 上会被丢掉），所以主进程写的中文 throw 到 renderer 就成了 `cause.message`，
 * 被原样画在英文界面里。要跨进程传结构，两条路：
 * 1. 作为返回值传（`workspace/ipc.ts` 的 `{ ok:false, failure }`）——适合本来就有结果形状的通道；
 * 2. 作为 `message` 传（`UiFailureError` 把 `前缀 + JSON` 装进 message，renderer 用
 *    `uiFailureOf` 还原）——适合只靠 throw 报错的通道（doc / slides / terminal …），
 *    不必为了传一个码改整条 IPC 的返回形状。message 里没有任何界面句子，只有码与事实。
 */
export interface UiFailureParams {
  "attach-missing": { path: string };
  "attach-not-directory": { path: string };
  "workspace-missing": { workspaceId: string };
  "terminal-start-timeout": {};
  "terminal-runtime-timeout": {};
  "terminal-runtime-exited": {};
  "doc-unsupported": { path: string };
  "doc-outside": { path: string };
  "doc-not-file": { path: string };
  "doc-too-large": { bytes: number; path: string };
  "doc-write-too-large": {};
  "doc-no-workspace": {};
  "doc-name-exhausted": {};
  "doc-not-image": { path: string };
  "doc-image-too-large": {};
  "doc-image-no-dir": {};
  "doc-attachment-outside": {};
  "doc-image-name-conflict": {};
  "doc-export-no-print": {};
  "doc-export-pages-mismatch": { pdfPages: number; deckPages: number };
  "slides-bad-format": { format: string };
  "slides-bad-asset-path": { src: string };
  "slides-asset-missing": { src: string };
  "slides-asset-too-large": {};
  "slides-asset-too-large-mb": { megabytes: number };
  "slides-asset-unsupported": {};
  "slides-asset-unsupported-list": {};
  "slides-asset-empty": {};
  "slides-asset-name-conflict": {};
  "slides-convert-not-md": {};
  "slides-convert-name-exhausted": {};
  "slides-deck-too-large": { bytes: number };
  "slides-deck-empty": {};
  "slides-page-missing": { page: number; total: number };
  "provider-oauth-cancelled": {};
  "provider-oauth-timeout-callback": {};
  "provider-oauth-timeout-return": {};
  "provider-oauth-no-flow": { kind: string };
  "provider-oauth-pi-missing": { kind: string };
  "provider-oauth-no-method": {};
  "provider-oauth-needs-key": {};
  "provider-oauth-unexpected-callback": {};
  "provider-oauth-missing-fields": {};
  "provider-oauth-token-http": { status: number; detail: string };
  /**
   * 装配服务商凭据时 OAuth 续期失败（登录失效）：`agent/ipc` 的 `resolveProviderSecrets`
   * 是**唯一**把这件事翻成界面句子的地方，所以码也只从这里出。
   * `provider` 是目录里的服务商名（Claude / Kimi Code…），`detail` 是技术原话
   * （嵌套的结构化失败已翻成「码 + 参数」）。
   */
  "agent-login-expired": { provider: string; detail: string };
  "provider-oauth-token-network": { detail: string };
  "provider-oauth-token-json": { detail: string };
  /** 记忆库的写操作 / 模型下载（结果对象里的 `error: string` 载体） */
  /** 专注 / 工作台文件：git 之外的主进程事实 */
  "focus-workspace-missing": { workspaceId: string };
  /** 表格（xlsx）写回 */
  /** 工作区名 / skill 目录 */
  "workspace-name-invalid": { name: string; reason: string; char?: string };
  "skill-not-found": { slug: string };
  "xlsx-pack-failed": { detail: string };
  "xlsx-read-timeout": { seconds: number };
  "xlsx-write-timeout": { seconds: number };
  "xlsx-worker-mismatch": {};
  "memory-init-failed": { detail: string };
  "memory-not-running": {};
  "memory-mutate-timeout": {};
  "memory-stopped": {};
  "memory-download-interrupted": {};
  "memory-download-failed": {};
  "memory-download-not-started": {};
  "memory-history-service-stopped": {};
  "memory-history-chore-streak": {};
  "memory-history-flush-stopped": {};
  "memory-history-no-chore": {};
  "memory-history-service-start": {};
  /** 星系设计 / 生成形象（planet）：结果对象里的 `error: string` 装的是本表的原因码 */
  "avatar-not-ready": {};
  "planet-workspace-missing": {};
  "planet-plugin-missing": {};
  "avatar-body-missing": { bodyId: string };
  "avatar-busy-generating": {};
  "avatar-busy-selecting": {};
  "avatar-instruction-empty": {};
  "avatar-instruction-too-long": { max: number };
  "avatar-base-outside": {};
  "avatar-base-missing": { candidateId: string };
  "avatar-base-gone": { candidateId: string };
  "avatar-surface-outside": {};
  "avatar-history-write": { detail: string };
  "avatar-session-start": { detail: string };
  "avatar-policy-write": { detail: string };
  "avatar-policy-exit": { exitCode: number };
  "avatar-candidate-missing": { candidateId: string };
  "avatar-candidate-outside": {};
  "avatar-candidate-not-in-planet": {};
  "avatar-candidate-gone": { file: string };
  "avatar-design-write": { detail: string };
  "avatar-plugin-note": {};
  "avatar-no-plan": {};
  "avatar-slot-ended": { reason: string };
  "avatar-slot-exhausted": {};
  "avatar-script-failed": { detail: string };
  "avatar-script-garbage": { detail: string };
  "avatar-model-none": {};
  "avatar-model-provider-off": { modelId: string; providerName: string };
  "avatar-model-gone": { providerId: string; modelId: string };
  "avatar-model-provider-deleted": { providerId: string; modelId: string };
  /** 子智能体档案的校验（面板与 agent 工具同一条路） */
  "sub-agent-not-object": {};
  "sub-agent-name-empty": {};
  "sub-agent-name-too-long": { max: number; length: number };
  "sub-agent-name-is-star": { name: string };
  "sub-agent-name-taken": { name: string; id: string };
  "sub-agent-role-empty": {};
  "sub-agent-role-too-long": { max: number; length: number };
  "sub-agent-model-invalid": {};
  "sub-agent-surface-path-invalid": {};
  "sub-agent-surface-ext": {};
  "sub-agent-capacity": { solar: number; capacity: number; count: number };
  "sub-agent-limit": { count: number; max: number };
  "sub-agent-mass-positive": {};
  "sub-agent-mass-min": { min: number };
  "sub-agent-mass-cap": { value: number; cap: number; percent: number; star: number; max: number };
  "sub-agent-mass-cap-unknown": { value: number; cap: number; percent: number; floor: number; max: number };
  "sub-agent-composition-invalid": {};
  "sub-agent-id-not-listed": { id: string };
  "sub-agent-nothing-to-change": {};
  "sub-agent-not-found": { id: string };
  "sub-agent-surface-not-absolute": {};
  "sub-agent-surface-not-file": { path: string };
  "sub-agent-surface-unreadable": { path: string };
  "sub-agent-surface-too-large": { megabytes: number };
  "sub-agent-surface-outside": {};
  "sub-agent-no-orbit": {};
  "sub-agent-role-required": {};
  "sub-agent-name-required": {};
}

export type UiFailureCode = keyof UiFailureParams;

/** 原因码 + 事实（参数都是原始值，见 `isUiFailure`） */
export type UiFailure = {
  [K in UiFailureCode]: { code: K } & UiFailureParams[K];
}[UiFailureCode];

/**
 * 全部原因码的运行时清单。`satisfies` 保证写的都在 `UiFailureParams` 里，
 * 下面的 `_AllCodesListed` 保证没有漏写——漏了的话那条失败在 IPC 上还原不出来。
 */
const UI_FAILURE_CODES = [
  "attach-missing",
  "attach-not-directory",
  "workspace-missing",
  "terminal-start-timeout",
  "terminal-runtime-timeout",
  "terminal-runtime-exited",
  "doc-unsupported",
  "doc-outside",
  "doc-not-file",
  "doc-too-large",
  "doc-write-too-large",
  "doc-no-workspace",
  "doc-name-exhausted",
  "doc-not-image",
  "doc-image-too-large",
  "doc-image-no-dir",
  "doc-attachment-outside",
  "doc-image-name-conflict",
  "doc-export-no-print",
  "doc-export-pages-mismatch",
  "slides-bad-format",
  "slides-bad-asset-path",
  "slides-asset-missing",
  "slides-asset-too-large",
  "slides-asset-too-large-mb",
  "slides-asset-unsupported",
  "slides-asset-unsupported-list",
  "slides-asset-empty",
  "slides-asset-name-conflict",
  "slides-convert-not-md",
  "slides-convert-name-exhausted",
  "slides-deck-too-large",
  "slides-deck-empty",
  "slides-page-missing",
  "provider-oauth-cancelled",
  "provider-oauth-timeout-callback",
  "provider-oauth-timeout-return",
  "provider-oauth-no-flow",
  "provider-oauth-pi-missing",
  "provider-oauth-no-method",
  "provider-oauth-needs-key",
  "provider-oauth-unexpected-callback",
  "provider-oauth-missing-fields",
  "provider-oauth-token-http",
  "provider-oauth-token-network",
  "provider-oauth-token-json",
  "agent-login-expired",
  "memory-init-failed",
  "memory-not-running",
  "memory-mutate-timeout",
  "memory-stopped",
  "memory-download-interrupted",
  "memory-download-failed",
  "memory-download-not-started",
  "focus-workspace-missing",
  "workspace-name-invalid",
  "skill-not-found",
  "xlsx-pack-failed",
  "xlsx-read-timeout",
  "xlsx-write-timeout",
  "xlsx-worker-mismatch",
  "memory-history-service-stopped",
  "memory-history-chore-streak",
  "memory-history-flush-stopped",
  "memory-history-no-chore",
  "memory-history-service-start",
  "avatar-not-ready",
  "planet-workspace-missing",
  "planet-plugin-missing",
  "avatar-body-missing",
  "avatar-busy-generating",
  "avatar-busy-selecting",
  "avatar-instruction-empty",
  "avatar-instruction-too-long",
  "avatar-base-outside",
  "avatar-base-missing",
  "avatar-base-gone",
  "avatar-surface-outside",
  "avatar-history-write",
  "avatar-session-start",
  "avatar-policy-write",
  "avatar-policy-exit",
  "avatar-candidate-missing",
  "avatar-candidate-outside",
  "avatar-candidate-not-in-planet",
  "avatar-candidate-gone",
  "avatar-design-write",
  "avatar-plugin-note",
  "avatar-no-plan",
  "avatar-slot-ended",
  "avatar-slot-exhausted",
  "avatar-script-failed",
  "avatar-script-garbage",
  "avatar-model-none",
  "avatar-model-provider-off",
  "avatar-model-gone",
  "avatar-model-provider-deleted",
  "sub-agent-not-object",
  "sub-agent-name-empty",
  "sub-agent-name-too-long",
  "sub-agent-name-is-star",
  "sub-agent-name-taken",
  "sub-agent-role-empty",
  "sub-agent-role-too-long",
  "sub-agent-model-invalid",
  "sub-agent-surface-path-invalid",
  "sub-agent-surface-ext",
  "sub-agent-capacity",
  "sub-agent-limit",
  "sub-agent-mass-positive",
  "sub-agent-mass-min",
  "sub-agent-mass-cap",
  "sub-agent-mass-cap-unknown",
  "sub-agent-composition-invalid",
  "sub-agent-id-not-listed",
  "sub-agent-nothing-to-change",
  "sub-agent-not-found",
  "sub-agent-surface-not-absolute",
  "sub-agent-surface-not-file",
  "sub-agent-surface-unreadable",
  "sub-agent-surface-too-large",
  "sub-agent-surface-outside",
  "sub-agent-no-orbit",
  "sub-agent-role-required",
  "sub-agent-name-required",
] as const satisfies readonly UiFailureCode[];

type AllCodesListed = Exclude<UiFailureCode, (typeof UI_FAILURE_CODES)[number]>;
const _ALL_CODES_LISTED: AllCodesListed extends never ? true : never = true;
void _ALL_CODES_LISTED;

const FAILURE_CODE_SET: ReadonlySet<string> = new Set(UI_FAILURE_CODES);

/**
 * `UiFailureError.message` 的前缀。message 是 IPC 上唯一能活下来的字段，
 * 所以结构化失败就装在这一行里（前缀 + JSON）。日志里也还认得出是哪种失败。
 */
export const UI_FAILURE_PREFIX = "ui-failure:";

/**
 * 主进程内部的结构化失败。IPC handler 可以直接认 `failure` 字段转成返回值，
 * 也可以让它在 IPC 上以 `message` 的形式过去——两种情况 `uiFailureOf` 都认。
 */
export class UiFailureError extends Error {
  readonly failure: UiFailure;

  constructor(failure: UiFailure) {
    super(uiFailurePayload(failure));
    this.name = "UiFailureError";
    this.failure = failure;
  }
}

/**
 * 结构化失败的**字符串载体**：只靠 `error: string` 报错的通道（结果对象里的
 * `{ ok:false, error }`、`AvatarJob.error`、候选位的 `reason`）把这一段放进字符串字段，
 * renderer 的 `failMessage` 认前缀还原。字段类型不动，结果形状不动。
 */
export function uiFailurePayload(failure: UiFailure): string {
  return `${UI_FAILURE_PREFIX}${JSON.stringify(failure)}`;
}

/** 在 main 里抛一个结构化失败 */
export function uiFailure(failure: UiFailure): UiFailureError {
  return new UiFailureError(failure);
}

/**
 * 从一段文本里还原结构化失败（Electron 会给 message 套
 * `Error invoking remote method 'x': Error: `，所以用 lastIndexOf 找前缀）。
 * 认不出就回 null——调用方当作普通失败处理。
 */
export function uiFailureFromText(text: string): UiFailure | null {
  const start = text.lastIndexOf(UI_FAILURE_PREFIX);
  if (start === -1) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start + UI_FAILURE_PREFIX.length));
    return isUiFailure(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 认出一个结构化失败：`UiFailureError`、IPC 传过来的普通对象，或 message 里带着
 * 前缀 + JSON 的 Error。
 *
 * **不按 `code` 字符串泛认**：Node 的 fs 错误也带 `code`（ENOENT / EPERM），
 * 认错了会把系统错误当成我们的原因码。只认 `UiFailureParams` 里列出的码。
 */
export function uiFailureOf(value: unknown): UiFailure | null {
  if (value instanceof UiFailureError) return value.failure;
  if (value instanceof Error) return uiFailureFromText(value.message);
  // 字符串载体（结果对象里的 `error: string`）：与 Error 的 message 同一个前缀
  if (typeof value === "string") return uiFailureFromText(value);
  if (typeof value !== "object" || value === null) return null;
  return isUiFailure(value) ? value : null;
}

/**
 * 给**模型 / 日志**看的技术描述：码 + 参数，英文、不是界面句子。
 * agent 的工具回执把 `uiFailure` 抛上来的东西翻成这个，模型才看得懂发生了什么
 * （界面文案仍然只由 renderer 拼）。
 */
export function uiFailureText(failure: UiFailure): string {
  const params = Object.entries(failure)
    .filter(([key]) => key !== "code")
    .map(([key, value]) => `${key}=${String(value)}`);
  return params.length === 0 ? failure.code : `${failure.code} (${params.join(", ")})`;
}

/** 形状校验：码在清单里，参数只有原始值（拒绝把任意载荷当成失败对象） */
function isUiFailure(value: unknown): value is UiFailure {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const code = record["code"];
  if (typeof code !== "string" || !FAILURE_CODE_SET.has(code)) return false;
  return Object.entries(record).every(
    ([key, field]) =>
      key === "code" ||
      typeof field === "string" ||
      typeof field === "number" ||
      typeof field === "boolean",
  );
}
