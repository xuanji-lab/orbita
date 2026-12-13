/**
 * PR2-4：资源准入的公式与两条独立上限。纯函数，注入固定内存数字（不读真机）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SANDBOX_HOST_RESERVE_MIN_BYTES,
  SANDBOX_INSTANCE_BYTES,
  SANDBOX_INSTANCE_RAM_MB,
  SANDBOX_INSTANCE_OVERHEAD_MB,
  SANDBOX_MAX_INSTANCES_DEFAULT,
} from "../../shared/computer-use.ts";
import { hostReserveBytes, sandboxAdmission } from "./sandbox-admission.ts";

const GB = 1024 ** 3;

describe("sandboxAdmission", () => {
  it("预留 = max(6 GB, 25% 总内存)", () => {
    assert.equal(hostReserveBytes(16 * GB), SANDBOX_HOST_RESERVE_MIN_BYTES);
    assert.equal(hostReserveBytes(64 * GB), 16 * GB);
    // 0 / NaN 不炸：按 6 GB 下限
    assert.equal(hostReserveBytes(0), SANDBOX_HOST_RESERVE_MIN_BYTES);
    assert.equal(hostReserveBytes(Number.NaN), SANDBOX_HOST_RESERVE_MIN_BYTES);
  });

  it("单实例要的是 RAM + 运行时开销", () => {
    assert.equal(SANDBOX_INSTANCE_BYTES, (SANDBOX_INSTANCE_RAM_MB + SANDBOX_INSTANCE_OVERHEAD_MB) * 1024 ** 2);
  });

  it("默认额度 = 设置页那台 + 两个会话：已有 2 台时第 3 台放行，已有 3 台时第 4 台拒", () => {
    const memory = { totalBytes: 64 * GB, availableBytes: 60 * GB };
    const third = sandboxAdmission({ instances: 2, memory });
    assert.equal(third.ok, true, "default + A + B 三台里第三台必须能建（PR3 验收的场景）");
    if (third.ok) assert.equal(third.facts.maxInstances, SANDBOX_MAX_INSTANCES_DEFAULT);
    const fourth = sandboxAdmission({ instances: SANDBOX_MAX_INSTANCES_DEFAULT, memory });
    assert.equal(fourth.ok, false);
    if (!fourth.ok) assert.equal(fourth.code, "instance-limit");
  });

  it("台数到顶：instance-limit（内存再宽裕也拒）", () => {
    const admission = sandboxAdmission({
      instances: SANDBOX_MAX_INSTANCES_DEFAULT,
      maxInstances: SANDBOX_MAX_INSTANCES_DEFAULT,
      memory: { totalBytes: 64 * GB, availableBytes: 60 * GB },
    });
    assert.equal(admission.ok, false);
    if (admission.ok === false) {
      assert.equal(admission.code, "instance-limit");
      assert.equal(admission.facts.instances, SANDBOX_MAX_INSTANCES_DEFAULT);
      assert.equal(admission.facts.maxInstances, SANDBOX_MAX_INSTANCES_DEFAULT);
    }
  });

  it("可用内存减去预留后不够一台：insufficient-memory", () => {
    const totalBytes = 64 * GB;
    const reserve = 16 * GB;
    const admission = sandboxAdmission({
      instances: 0,
      maxInstances: 2,
      memory: { totalBytes, availableBytes: reserve + SANDBOX_INSTANCE_BYTES - 1 },
    });
    assert.equal(admission.ok, false);
    if (admission.ok === false) {
      assert.equal(admission.code, "insufficient-memory");
      assert.equal(admission.facts.reserveBytes, reserve);
      assert.equal(admission.facts.instanceBytes, SANDBOX_INSTANCE_BYTES);
      assert.equal(admission.facts.availableBytes, reserve + SANDBOX_INSTANCE_BYTES - 1);
    }
  });

  it("刚好够一台（边界含等号）就放行，并回完整事实", () => {
    const totalBytes = 64 * GB;
    const reserve = 16 * GB;
    const admission = sandboxAdmission({
      instances: 1,
      maxInstances: 2,
      memory: { totalBytes, availableBytes: reserve + SANDBOX_INSTANCE_BYTES },
    });
    assert.equal(admission.ok, true);
    if (admission.ok) {
      assert.deepEqual(admission.facts, {
        instances: 1,
        maxInstances: 2,
        totalBytes,
        availableBytes: reserve + SANDBOX_INSTANCE_BYTES,
        reserveBytes: reserve,
        instanceBytes: SANDBOX_INSTANCE_BYTES,
      });
    }
  });
});
