/**
 * 失败分类与升级建议（P0-2）——**纯函数**，没有 IO、没有状态。
 *
 * 为什么必须有这一层：桥的失败只有一句人话（有时带 errorCode / delivery），模型读到
 * 「失败了」就会原样重试。回执要回答两个不同的问题：
 *   · `failureKind`：**这是哪一类失败**（参数错了？选择器失效？通道没通？被权限挡住？）；
 *   · `nextRung`：**下一步该试哪一档**（retry → observe → uia → pixel → browser → user → stop）。
 *
 * 分类顺序（结构化优先，文本只兜底）：
 *   1. `errorCode`（目前只有 password-field）；
 *   2. `delivery`（refused = 没发出去；suspected_noop = 发了但读回没变）；
 *   3. `expectMatched === false` / 核对未命中 → noop（动作生效与否是「没效果」，不是参数错）；
 *   4. 超时标记 / 明确的超时词；
 *   5. 其余关键词（通道 / 权限 / 选择器 / 参数），最后 unknown。
 *
 * **不用整句中文正则**：桥的中文随版本改；这里只认少量稳定的词根（中英各一份），
 * 判不出来就老实回 unknown + observe（看一眼再决定），绝不猜成「参数错」让模型改参数重试。
 */
import { computerUseReceiptTexts } from "../../shared/computer-use-receipt-texts.ts";
import type {
  ComputerUseDelivery,
  ComputerUseFailure,
  ComputerUseFailureKind,
  ComputerUseNextRung,
  ComputerUseToolRequest,
  ComputerUseVerification,
} from "../../shared/computer-use.ts";

export interface ComputerUseFailureInput {
  action: ComputerUseToolRequest["action"];
  error: string;
  /** 结构化原因码（H5 阶段 3）：先按它归类，文本只作细节 */
  code?: ComputerUseFailure["code"];
  /** 桥的机器可读错误码（目前只有 password-field） */
  errorCode?: string;
  delivery?: ComputerUseDelivery;
  /** 动作后的核对结果（有 expect 时才有） */
  expectMatched?: boolean;
  verification?: ComputerUseVerification;
  /** 调用方已经知道是超时（各控制器的 timeout 分支可显式传） */
  timedOut?: boolean;
}

export interface ComputerUseFailureVerdict {
  kind: ComputerUseFailureKind;
  nextRung: ComputerUseNextRung;
}

/**
 * 宿主在桥的错误后面追加的「退回像素工具」提示（中英两份）。
 *
 * 分类前必须剥掉：那段话里天然带 `CDP` / `computer_*` 这些词，留着会把一条**参数错**
 * 误判成「通道没通」（2026-12-13 验收回归：sandbox-select 缺 value/label/index 被归成 channel）。
 */
const CDP_FALLBACK_HINTS = [
  computerUseReceiptTexts("zh").cdpFallbackHint,
  computerUseReceiptTexts("en").cdpFallbackHint,
];

function stripFallbackHints(message: string): string {
  let cleaned = message;
  for (const hint of CDP_FALLBACK_HINTS) {
    if (hint !== "") cleaned = cleaned.split(hint).join("");
  }
  return cleaned;
}

/** 稳定的词根；顺序即优先级。**不含**整句，也不含会误伤正常文案的常见词 */
const TEXT_RULES: readonly { kind: ComputerUseFailureKind; pattern: RegExp }[] = [
  // 超时先判：很多通道错误在人话里也带「timeout」，但超时的处置是再看一眼而不是换通道
  { kind: "timeout", pattern: /timed?\s*out|timeout|超时/i },
  // 权限 / 安全拒绝（密码框、授权、剪贴板共享关闭）
  { kind: "permission", pattern: /password|denied|not allowed|permission|forbidden|拒绝|未授权|授权/i },
  // 参数 / 调用形状错：**词优先**。桥的「需要 value / label / index 之一」「需要 ref 或 name
  // 之一」都是模型能当场改的参数错，不能被后面的 selector / channel 词根抢走。
  {
    kind: "parameter",
    pattern: /invalid|missing|required|must be|needs |expected |unsupported action|参数|需要|必须|不支持/i,
  },
  // 选择器 / ref / 代次失效：DOM 与 UIA 都归这一类，下一档都是「重新 observe / list」。
  // `ref` 只在**失效上下文**里算（ref 已失效 / 旧代次 / stale ref）；裸 `ref` 会把
  // 「需要 ref 或 name 之一」误判成选择器错——那是参数错，模型该补参数而不是重新 list。
  {
    kind: "selector",
    pattern:
      /selector|no such element|not found|stale|过期|旧代次|代次[^。]{0,12}(旧|作废|失效)|ref[^。]{0,20}(失效|作废|过期|不存在|stale|expired|invalid|not found)|选择器|找不到|没有找到|已失效|作废/i,
  },
  // 通道没通：沙箱没在跑、桥没起来、CDP 没开、页面没打开。
  // **不写裸 `cdp`**：桥的参数错正文常以 `cdp-select` / `cdp-type` 开头，裸词根会全部误判。
  {
    kind: "channel",
    pattern:
      /not running|unavailable|bridge|cdp\s*(连接|失败|没有|未|起不来|not|error|failed)|connection|connect|econn|sandbox (is )?not|no page|没有在运行|没在运行|不可用|连接|沙箱没|尚未启动/i,
  },
];

/** sandbox_* 的通道失败下一档是 browser（重新导航 / 看状态），像素车道才是 user */
function rungFor(action: ComputerUseToolRequest["action"], kind: ComputerUseFailureKind): ComputerUseNextRung {
  const browserLane = action.startsWith("sandbox-");
  switch (kind) {
    case "parameter":
      return "retry";
    case "selector":
      return browserLane ? "observe" : "uia";
    case "timeout":
      return "observe";
    case "channel":
      return browserLane ? "browser" : "user";
    case "permission":
      return "user";
    case "noop":
      return action.startsWith("sandbox-") ? "observe" : "observe";
    case "cancel":
      return "stop";
    case "unknown":
      return "observe";
  }
}

/**
 * 一次失败 → 分类 + 下一档。调用方只在**失败**或**核对未命中**时调用；成功动作不经过这里。
 */
export function classifyComputerUseFailure(input: ComputerUseFailureInput): ComputerUseFailureVerdict {
  // 1. 机器码优先
  if (input.errorCode === "password-field") return { kind: "permission", nextRung: "user" };
  if (input.code !== undefined) {
    switch (input.code) {
      case "sandbox-not-running":
      case "sandbox-starting":
      case "sandbox-stopping":
      case "sandbox-error-state":
      case "browser-no-page":
        return { kind: "channel", nextRung: rungFor(input.action, "channel") };
      case "guest-timeout":
      case "qemu-guest-timeout":
      case "qemu-wait-timeout":
        return { kind: "timeout", nextRung: rungFor(input.action, "timeout") };
      case "qemu-bad-arguments":
      case "qemu-unknown-command":
        return { kind: "parameter", nextRung: "retry" };
      default:
        break;
    }
  }
  // 2. 交付档位
  if (input.delivery === "refused") {
    // 「没发出去」通常是参数错，但权限拒绝也走这一档（剪贴板共享关着、授权被撤）。
    // 这一支只看权限词根，不让其余文本把 refused 从 parameter 改走——参数错要能直接改参数重试。
    if (/password|denied|not allowed|permission|forbidden|拒绝|未授权|授权/i.test(input.error)) {
      return { kind: "permission", nextRung: "user" };
    }
    return { kind: "parameter", nextRung: "retry" };
  }
  if (input.delivery === "suspected_noop") {
    return { kind: "noop", nextRung: rungFor(input.action, "noop") };
  }
  // 3. 核对结果：没对上是「动作没产生期望的效果」，不是参数错
  if (input.expectMatched === false || input.verification?.matched === false) {
    const suggested = input.verification?.nextRung;
    return {
      kind: "noop",
      nextRung: suggested ?? rungFor(input.action, "noop"),
    };
  }
  // 4. 显式超时
  if (input.timedOut === true) return { kind: "timeout", nextRung: rungFor(input.action, "timeout") };
  // 5. 文本兜底（词根，不是整句）；先剥掉宿主自己追加的降级提示
  const message = stripFallbackHints(input.error);
  for (const rule of TEXT_RULES) {
    if (rule.pattern.test(message)) return { kind: rule.kind, nextRung: rungFor(input.action, rule.kind) };
  }
  return { kind: "unknown", nextRung: "observe" };
}
