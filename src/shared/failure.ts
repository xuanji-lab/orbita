/**
 * 主进程 → 界面的**结构化失败**。
 *
 * 原则（2026-12-02 验收定，写进第二条守卫的注释里）：
 * **主进程只回原因码 + 事实，不回句子；界面文案只由 renderer 按语言拼。**
 *
 * 为什么必须这样：Electron 的 `ipcRenderer.invoke` 只保留 Error 的 `message`（自定义
 * 字段在 IPC 上会被丢掉），所以主进程写的中文 throw 到 renderer 就成了 `cause.message`，
 * 被原样画在英文界面里。要跨进程传结构，只能**作为返回值**传——`UiFailure` 就是那个
 * 形状；主进程内部则用 `UiFailureError` 抛，IPC handler 认出它、转成返回值。
 */
export type UiFailure =
  | { code: "attach-missing"; path: string }
  | { code: "attach-not-directory"; path: string }
  | { code: "workspace-missing"; workspaceId: string };

/** 主进程内部的结构化失败：只有 IPC handler 该认它（renderer 看到的是它的 failure 字段） */
export class UiFailureError extends Error {
  readonly failure: UiFailure;

  constructor(failure: UiFailure) {
    // message 只给日志看，不是界面文案（所以不翻译、也不带参数）
    super(failure.code);
    this.name = "UiFailureError";
    this.failure = failure;
  }
}

/** 在 main 里抛一个结构化失败（IPC 层会把它转成 `{ ok:false, failure }` 返回） */
export function uiFailure(failure: UiFailure): UiFailureError {
  return new UiFailureError(failure);
}

/**
 * 认出一个结构化失败：既认 main 抛的 `UiFailureError`，也认 IPC 传过来的普通对象
 * （`{ code, path }` / `{ code, workspaceId }`）。
 *
 * **不按 `code` 字符串泛认**：Node 的 fs 错误也带 `code`（ENOENT / EPERM），
 * 认错了会把系统错误当成我们的原因码。只认这里列出的三个码，且参数类型要对。
 */
export function uiFailureOf(value: unknown): UiFailure | null {
  if (value instanceof UiFailureError) return value.failure;
  if (typeof value !== "object" || value === null) return null;
  const record = value as { code?: unknown; path?: unknown; workspaceId?: unknown };
  if (record.code === "attach-missing" || record.code === "attach-not-directory") {
    return typeof record.path === "string" ? { code: record.code, path: record.path } : null;
  }
  if (record.code === "workspace-missing") {
    return typeof record.workspaceId === "string"
      ? { code: "workspace-missing", workspaceId: record.workspaceId }
      : null;
  }
  return null;
}
