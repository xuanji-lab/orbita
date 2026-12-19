/**
 * `computer_status` 的事实组装（P0-2）。
 *
 * 只装事实：后端、状态、桥版本、能力、桌面租约、空闲计时、预检结论。**不写句子**——
 * 工具层按界面语言拼（shared/computer-use-texts.ts 的 rcptStatus）。
 *
 * 为什么单独一个纯函数：dispatch 之前就要回答它（不占桌面租约、不发 guest 命令），
 * 而 `SandboxStatus` / 能力声明 / 租约三份形状不同，散在 index.ts 里拼会变成一段没有
 * 单测的 inline 代码。
 */
import type {
  ComputerUseBackendFacts,
  ComputerUseStatusFacts,
} from "../../shared/computer-use-ops.ts";
import type { ComputerUseLeaseStatus, IsolationTier, SandboxStatus } from "../../shared/computer-use.ts";
import type { SandboxCapabilities } from "./provider.ts";

export interface StatusFactsInput {
  status: SandboxStatus;
  /** 现在实际在跑的后端 id；off 时是设置里选的那只 */
  backend: string;
  /** 当前实际在跑的后端；没有后端在跑 = null（不拿设置里的意图冒充当下档位） */
  runningBackend: string | null;
  capabilities: SandboxCapabilities | null;
  lease: ComputerUseLeaseStatus;
  idleStopAt: number | null;
  probeReady: boolean | null;
  now?: number;
}

export function buildStatusFacts(input: StatusFactsInput): ComputerUseStatusFacts {
  const now = input.now ?? Date.now();
  const status = input.status;
  return {
    backend: input.backend,
    state: status.state,
    running: status.state === "running",
    bridgeVersion: status.state === "running" ? status.bridgeVersion : null,
    capabilities: input.capabilities === null ? null : backendFacts(input.capabilities),
    isolationTier: isolationTierOfRunningBackend(input.runningBackend),
    idleStopInMs:
      input.idleStopAt === null || status.state !== "running"
        ? null
        : Math.max(0, input.idleStopAt - now),
    lease: input.lease === null ? null : { ...input.lease },
    probeReady: input.probeReady,
  };
}

/** 正在跑的后端 → 当前隔离档位；没有运行后端 / 认不出的 id 一律 null（不编造机器能力） */
function isolationTierOfRunningBackend(runningBackend: string | null): IsolationTier | null {
  if (runningBackend === "wsb") return "l2";
  if (runningBackend === "isolation-session") return "l2b";
  if (runningBackend === "qemu") return "l3";
  return null;
}

function backendFacts(capabilities: SandboxCapabilities): ComputerUseBackendFacts {
  return {
    gui: capabilities.gui,
    realPointer: capabilities.realPointer,
    screenshot: capabilities.screenshot,
    windows: capabilities.windows,
    uia: capabilities.uia,
    evidence: capabilities.evidence,
    cdp: capabilities.cdp,
    sandboxFiles: capabilities.sandboxFiles,
    desktopScope: capabilities.desktopScope,
    snapshot: capabilities.snapshot,
  };
}
