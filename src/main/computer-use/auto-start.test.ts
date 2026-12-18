/**
 * 自动启沙箱接线（index.ts 的 computerUseRequest：gate.ensure → ensureRunning → dispatch）。
 *
 * 钉住 G 段的核心：
 *   1. 授权先行：拒绝 / 取消时一次都不启动、不下发；
 *   2. 启动失败：不下发，回执返回启动失败原因；
 *   3. 启动期间被取消：启动可完成，但 dispatch 的取消位拦住动作（真实 dispatch 验）；
 *   4. 已取消（急停落下的取消位）时不再擅自启动，交给 dispatch 回取消并留审计。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ComputerUseToolOutcome, ComputerUseToolRequest } from "../../shared/computer-use.ts";
import type { ConsentVerdict } from "./consent.ts";
import { createComputerUseDispatcher } from "./dispatch.ts";
import type { ComputerUseLease } from "./lease.ts";
import { applyComputerUseRequestWithAutoStart } from "./auto-start.ts";
import { controllerFailure, type ComputerUseStartOutcome } from "./provider.ts";
import { resetComputerUseUiLanguageForTests, setComputerUseUiLanguage } from "./ui-language.ts";

const REQUEST: ComputerUseToolRequest = { action: "screenshot", maxWidth: 1280 };

function fakeLease(): ComputerUseLease {
  return {
    acquire: async () => ({ ok: true }),
    renew: () => undefined,
    release: () => undefined,
    releaseSession: () => undefined,
    revoke: () => undefined,
    owner: () => null,
    queueDepth: () => 0,
    stats: () => [],
    audit: () => [],
  };
}

function fakeDeps(options: {
  verdict: ConsentVerdict;
  ensureRunning?: () => Promise<ComputerUseStartOutcome>;
  cancelled?: boolean;
}) {
  const calls: string[] = [];
  const dispatcher = {
    requestEpoch: () => 0,
    isCancelled: () => options.cancelled === true,
    dispatch: async (_sessionId: string, _request: ComputerUseToolRequest): Promise<ComputerUseToolOutcome> => {
      calls.push("dispatch");
      return { ok: true, receipt: { code: "status" } };
    },
  };
  const deps = {
    consent: {
      ensure: async (_sessionId: string, _action: ComputerUseToolRequest["action"]) => {
        calls.push("consent");
        return options.verdict;
      },
    },
    runtime: {
      ensureRunning: async () => {
        calls.push("start");
        if (options.ensureRunning !== undefined) return options.ensureRunning();
        return { ok: true as const };
      },
    },
    dispatcher,
  };
  return { deps, calls };
}

describe("自动启沙箱接线", () => {
  it("授权拒绝：不启动、不下发，回执是拒绝文案", async () => {
    const { deps, calls } = fakeDeps({ verdict: { ok: false, reason: { code: "consent-denied" } } });
    const outcome = await applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
    assert.deepEqual(outcome, { ok: false, reason: { code: "consent-denied" } });
    assert.deepEqual(calls, ["consent"], "拒绝时启动与下发都不能发生");
  });

  it("授权通过：先 ensureRunning，成功后再 dispatch 原请求", async () => {
    const { deps, calls } = fakeDeps({ verdict: { ok: true } });
    const outcome = await applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["consent", "start", "dispatch"]);
  });

  it("启动失败：不下发动作，回执原样带启动失败原因", async () => {
    const { deps, calls } = fakeDeps({
      verdict: { ok: true },
      ensureRunning: async () => ({ ok: false, code: "start-failed", detail: "VM 起不来", error: "VM 起不来" }),
    });
    const outcome = await applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
    assert.deepEqual(outcome, { ok: false, reason: { code: "start-failed", detail: "VM 起不来" } });
    assert.deepEqual(calls, ["consent", "start"], "启动失败不能伪造成成功、也不能下发");
  });

  it("qemu 缺件结构化失败：G auto-start 仍拿到原人话错误（不是只回 code），且不下发", async () => {
    resetComputerUseUiLanguageForTests();
    setComputerUseUiLanguage("zh");
    try {
      const failure = controllerFailure({
        code: "qemu-vm-files-missing",
        params: { missing: ["C:\\p3\\desktop.qcow2", "C:\\p3\\vmlinuz-virt"] },
      });
      assert.match(failure.error, /L3 镜像或 QEMU 不全/);
      assert.ok(failure.error.includes("desktop.qcow2"));
      const { deps, calls } = fakeDeps({
        verdict: { ok: true },
        ensureRunning: async () => failure,
      });
      const outcome = await applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
      assert.deepEqual(outcome, {
        ok: false,
        reason: { code: failure.code, ...(failure.detail === undefined ? {} : { detail: failure.detail }), ...(failure.params === undefined ? {} : { params: failure.params }) },
      });
      assert.deepEqual(calls, ["consent", "start"], "启动失败不能下发动作");
    } finally {
      resetComputerUseUiLanguageForTests();
    }
  });

  it("已取消（急停落下的取消位）：授权通过也不启动，交给 dispatch 回取消并留审计", async () => {
    const { deps, calls } = fakeDeps({ verdict: { ok: true }, cancelled: true });
    const outcome = await applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
    assert.equal(outcome.ok, true, "假 dispatch 被调用了（真实 dispatch 在入口按取消位拦）");
    assert.deepEqual(calls, ["consent", "dispatch"], "已取消的请求不得触发启动");
  });

  it("启动期间被取消：启动完成后真实 dispatch 的取消位拦住动作、不下发", async () => {
    let releaseStart: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const ran: string[] = [];
    const dispatcher = createComputerUseDispatcher({
      lease: fakeLease(),
      titleOf: async () => "任务甲",
      runPixels: async (sessionId) => {
        ran.push(`pixels:${sessionId}`);
        return { ok: true, text: "拍完了" };
      },
      runBrowser: async (sessionId) => {
        ran.push(`browser:${sessionId}`);
        return { ok: true, text: "打开了" };
      },
      audit: { append: async () => undefined, archiveShot: async () => null, flush: async () => undefined },
    });
    const deps = {
      consent: { ensure: async () => ({ ok: true as const }) },
      runtime: {
        ensureRunning: async () => {
          await gate;
          return { ok: true as const };
        },
      },
      dispatcher,
    };
    const pending = applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
    await new Promise<void>((resolve) => setImmediate(resolve));
    dispatcher.cancel("s1");
    releaseStart();
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    if (outcome.ok === false) assert.equal(outcome.failureKind, "cancel");
    assert.deepEqual(ran, [], "启动期间被取消的动作一条也不能下发");
  });

  it("启动期间 cancel 后 resume，再 release start：旧请求仍按到达时 epoch 作废", async () => {
    let releaseStart: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const ran: string[] = [];
    const dispatcher = createComputerUseDispatcher({
      lease: fakeLease(),
      titleOf: async () => "任务甲",
      runPixels: async (sessionId) => {
        ran.push(`pixels:${sessionId}`);
        return { ok: true, text: "拍完了" };
      },
      runBrowser: async (sessionId) => {
        ran.push(`browser:${sessionId}`);
        return { ok: true, text: "打开了" };
      },
      audit: { append: async () => undefined, archiveShot: async () => null, flush: async () => undefined },
    });
    const deps = {
      consent: { ensure: async () => ({ ok: true as const }) },
      runtime: {
        ensureRunning: async () => {
          await gate;
          return { ok: true as const };
        },
      },
      dispatcher,
    };
    const pending = applyComputerUseRequestWithAutoStart(deps, "s1", REQUEST);
    await new Promise<void>((resolve) => setImmediate(resolve));
    dispatcher.cancel("s1");
    dispatcher.resume("s1");
    releaseStart();
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    if (outcome.ok === false) assert.equal(outcome.failureKind, "cancel");
    assert.deepEqual(ran, [], "cancel→resume 不能把启动前到达的旧请求重新放行");
  });
});
