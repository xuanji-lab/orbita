/**
 * 卡住检测（P0-3）——纯状态机，没有 IO。
 *
 * 判据（与验收断言逐字对应）：
 *   · 只统计**写动作**（读动作永远不参与：看一眼现状不是「又失败了一次」）；
 *   · 按**同一目标签名**计数：坐标 / 选择器 / ref / name / key / url / 窗口 —— 不含
 *     正文（`text` / `value` 永不进签名，否则密码会落进内存账本与审计）；
 *   · 失败、`suspected_noop`、或核对 `expectMatched === false` 算一次无效；
 *   · **连续** 3 次同一个签名无效 → 触发；同一个签名成功一次就把计数清零。
 *
 * 为什么按签名而不是按会话总数：模型在一个表单里连点三下同一个按钮，是「卡住」；
 * 而它做了三步不同的动作、每步都失败，是「这条路整体不通」，两者的处置不同——前者
 * 要停下来看，后者可能只是第一个动作没生效，后面跟着错。第 3 次触发后由 dispatch
 * 只拦写动作、保留只读诊断（见 dispatch.ts）。
 */
import type { ComputerUseToolRequest } from "../../shared/computer-use.ts";

/** 触发线：连续 3 次无效写动作 */
export const COMPUTER_USE_STUCK_LIMIT = 3;

/** window 字段可能是数字或标题片段；统一成字符串，避免 `123` 与 `"123"` 被当成两个签名 */
function windowLabel(value: string | number | undefined): string {
  if (value === undefined) return "-";
  return String(value);
}

/**
 * 写动作的**目标签名**。只收稳定标识，绝不收正文：
 *   click → 坐标 + 按钮 + 是否双击；scroll → 落点 + deltaY；key → 键名；
 *   uia-* → 窗口 + ref 或 name + 动作；sandbox-* → 选择器 / URL / 标签页操作；
 *   type → 只有动作名（它落在当前焦点上，没有可指认的目标）。
 *
 * 读动作返回空串（调用方不会用它做统计）。
 */
export function writeActionSignature(request: ComputerUseToolRequest): string {
  switch (request.action) {
    case "click":
      return `click:${request.button ?? "left"}:${request.double === true ? "double" : "single"}:${request.x},${request.y}`;
    case "scroll":
      return `scroll:${request.x},${request.y}:${request.deltaY}`;
    case "type":
      return "type";
    case "key":
      return `key:${request.key}`;
    case "uia-act":
      return `uia-act:${windowLabel(request.window)}:${request.ref ?? request.name ?? "-"}:${request.perform}`;
    case "uia-wm":
      return `uia-wm:${windowLabel(request.window)}:${request.ref ?? request.name ?? "-"}:${request.perform}`;
    case "win-act":
      return `win-act:${windowLabel(request.window)}:${request.perform}`;
    case "dialog":
      return `dialog:${request.perform}${request.path === undefined ? "" : `:${request.path}`}`;
    case "clipboard":
      return `clipboard:${request.perform}`;
    case "sandbox-navigate":
      return `sandbox-navigate:${request.url}`;
    case "sandbox-click":
      return `sandbox-click:${request.selector}`;
    case "sandbox-type":
      return `sandbox-type:${request.selector}`;
    case "sandbox-upload":
      return `sandbox-upload:${request.selector}`;
    case "sandbox-download":
      return `sandbox-download:${request.selector}`;
    case "sandbox-key":
      return `sandbox-key:${request.key}`;
    case "sandbox-reload":
      return "sandbox-reload";
    case "sandbox-scroll":
      return `sandbox-scroll:${request.selector ?? "viewport"}:${request.deltaY}`;
    case "sandbox-select":
      return `sandbox-select:${request.selector}`;
    case "sandbox-dialog":
      return `sandbox-dialog:${request.perform}`;
    case "sandbox-pdf":
      return `sandbox-pdf:${request.fileName ?? "-"}`;
    case "sandbox-tabs":
      return `sandbox-tabs:${request.op ?? "list"}`;
    default:
      // 读动作（screenshot / uia-list / uia-find / uia-wait / sandbox-observe / … / verify）
      return "";
  }
}

export interface ComputerUseStuckDetector {
  /**
   * 记一次写动作的结果，回「这个签名当前连续无效了几次」。
   * invalid=false 会把该签名的计数清掉（连续的定义）。
   */
  record(sessionId: string, signature: string, invalid: boolean): number;
  countOf(sessionId: string, signature: string): number;
  /** resume / 会话删除：整个会话的账清零 */
  reset(sessionId: string): void;
}

const SEP = "\u0000";

export function createComputerUseStuckDetector(limit: number = COMPUTER_USE_STUCK_LIMIT): ComputerUseStuckDetector {
  const counts = new Map<string, number>();
  return {
    record(sessionId, signature, invalid) {
      if (signature === "") return 0;
      const key = `${sessionId}${SEP}${signature}`;
      if (!invalid) {
        counts.delete(key);
        return 0;
      }
      const next = (counts.get(key) ?? 0) + 1;
      // 计数封顶在触发线上：审计只关心「到没到线」，不需要无限增长
      counts.set(key, Math.min(next, limit));
      return Math.min(next, limit);
    },
    countOf(sessionId, signature) {
      return counts.get(`${sessionId}${SEP}${signature}`) ?? 0;
    },
    reset(sessionId) {
      const prefix = `${sessionId}${SEP}`;
      for (const key of [...counts.keys()]) {
        if (key.startsWith(prefix)) counts.delete(key);
      }
    },
  };
}
