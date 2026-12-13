/**
 * 资源准入（PR2-4）：硬上限 + 宿主预留，**不足就明确拒绝，不静默争抢**。
 *
 * 公式只保留计划 §9 这一条（不做 30 秒监控、不做自动扩缩容）：
 *
 *   reserve   = max(6 GB, 25% totalRAM)
 *   available = 可用物理内存 - reserve
 *   canCreate = available >= 单实例 (1536 MB RAM + 512 MB 开销)
 *
 * 两个独立的上限：
 *   1. **台数**（默认 3 = 设置页那台 + 两个会话各一台）：Registry 里占着的台数（不含 missing）到顶就拒；
 *   2. **内存**：可用内存不够再开一台就拒。两者任一不满足都拒，各给各的原因码——
 *      「已经到上限」和「内存不够」对用户是两件事，修法不同。
 *
 * 为什么用 `os.freemem()` 而不是 `ullAvailPhys`：Node 不暴露后者；`freemem()` 在 Windows
 * 上取的就是当前空闲物理内存（不含文件缓存口径的「可用」），比可用内存更保守——
 * 宁可在边界上多拒一台，也不要开起来把宿主拖进交换。真实数字由调用方注入，
 * 这个文件本身不读系统（单测直接给数字）。
 */
import os from "node:os";
import {
  SANDBOX_HOST_RESERVE_MIN_BYTES,
  SANDBOX_HOST_RESERVE_RATIO,
  SANDBOX_INSTANCE_BYTES,
  SANDBOX_MAX_INSTANCES_DEFAULT,
  type SandboxAdmission,
  type SandboxAdmissionFacts,
} from "../../shared/computer-use.ts";

export interface HostMemory {
  totalBytes: number;
  availableBytes: number;
}

/** 读宿主内存（只读、瞬时）。单测替换成固定数字。 */
export function readHostMemory(): HostMemory {
  return { totalBytes: os.totalmem(), availableBytes: os.freemem() };
}

/** 宿主预留：max(6 GB, 25% 总内存) */
export function hostReserveBytes(totalBytes: number): number {
  const safeTotal = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
  return Math.max(SANDBOX_HOST_RESERVE_MIN_BYTES, Math.ceil(safeTotal * SANDBOX_HOST_RESERVE_RATIO));
}

export interface AdmissionInput {
  /** Registry 里占着的台数（不含 missing） */
  instances: number;
  maxInstances?: number;
  memory?: HostMemory;
  /** 单实例要的字节数（缺省 = 1536 MB + 512 MB 开销） */
  instanceBytes?: number;
}

/**
 * 准入判定（纯函数）。先判台数再判内存：台数到顶是「你配置的上限」，
 * 内存不够是「这台机器现在装不下」——前者用户改设置就能解决，后者不能。
 */
export function sandboxAdmission(input: AdmissionInput): SandboxAdmission {
  const maxInstances = input.maxInstances ?? SANDBOX_MAX_INSTANCES_DEFAULT;
  const memory = input.memory ?? readHostMemory();
  const instanceBytes = input.instanceBytes ?? SANDBOX_INSTANCE_BYTES;
  const reserveBytes = hostReserveBytes(memory.totalBytes);
  const available = memory.availableBytes - reserveBytes;
  const facts: SandboxAdmissionFacts = {
    instances: Math.max(0, Math.trunc(input.instances)),
    maxInstances: Math.max(0, Math.trunc(maxInstances)),
    totalBytes: Math.max(0, Math.trunc(memory.totalBytes)),
    availableBytes: Math.max(0, Math.trunc(memory.availableBytes)),
    reserveBytes,
    instanceBytes,
  };
  if (facts.instances >= facts.maxInstances) {
    return { ok: false, code: "instance-limit", facts };
  }
  if (available < instanceBytes) {
    return { ok: false, code: "insufficient-memory", facts };
  }
  return { ok: true, facts };
}
