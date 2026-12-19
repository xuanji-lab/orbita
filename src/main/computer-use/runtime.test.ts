/**
 * 运行时门面的单测 —— 只验「选谁」这件事，不碰任何真隔离。
 *
 * 三条要钉住的：
 *   1. 启动一个后端前先把另一个停掉（两个隔离同时活着 = 设置页说不清现在用的是哪个）；
 *   2. 租约键跟着后端变（L2 全局独占 / L2b 每会话），且没在跑时回落全局键；
 *   3. 一个后端都没跑时，车道方法回同一句能转告用户的话。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMPUTER_USE_DESKTOP_KEY,
  sessionDesktopKey,
  type ComputerUseProbeResult,
  type SandboxState,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import { createComputerUseRuntime, type BackendController } from "./runtime.ts";
import { applyComputerUseRequest } from "./agent-requests.ts";
import { toPublicStartResult, type ComputerUseStartOutcome, type ComputerUseStopOutcome } from "./provider.ts";
import { computerUseFailureText } from "../../shared/computer-use-failure-texts.ts";
import { computerUseUiTexts } from "../../shared/computer-use-texts.ts";
import { resetComputerUseUiLanguageForTests, setComputerUseUiLanguage } from "./ui-language.ts";
import { QemuSandboxProvider, QEMU_CAPABILITIES } from "./qemu.ts";
import { ISOLATION_SESSION_CAPABILITIES } from "./isolation-session.ts";
import { WSB_CAPABILITIES } from "./sandbox.ts";
import type { IsolationSessionController } from "./isolation-session.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";

/** 一个只有状态机的假控制器：状态直接给，行为只记调用 */
function fakeController(
  name: "wsb" | "iso" | "qemu",
  state: SandboxState = "off",
  config: { failStart?: boolean; optionalLanes?: boolean; clipboardAllowed?: boolean } = {},
) {
  const calls: string[] = [];
  /** 车道方法的入参（断言「参数原样交给当前后端」；calls 只记方法名） */
  const received: Array<{ method: string; options?: unknown }> = [];
  let current: SandboxState = state;
  const id: BackendController["id"] = name === "wsb" ? "wsb" : name === "iso" ? "isolation-session" : "qemu";
  /** 状态迁移的订阅者（门面接 deps.onStatus 用；真 provider 是同一张表，见 qemu.ts） */
  const listeners: Array<(status: SandboxStatus) => void> = [];
  const publish = (next: SandboxState): void => {
    current = next;
    for (const listener of listeners) listener(status());
  };
  const status = (): SandboxStatus =>
    current === "running"
      ? { state: "running", startedAt: 1, bridgeVersion: "0.14.0", backend: id }
      : current === "off"
        ? { state: "off" }
        : current === "error"
          ? { state: "error", error: { code: "unknown" as const }, backend: id }
          : current === "stopping"
            ? { state: "stopping" }
            : { state: "starting", startedAt: 1, backend: id };
  const controller: BackendController = {
    // provider 面：假控制器也如实声明自己是谁、能做什么、桌面怎么算（与真控制器同一个形状）
    id,
    capabilities: {
      gui: true,
      realPointer: name === "wsb",
      screenshot: true,
      windows: true,
      uia: true,
      // uia: true ⇒ evidence 必须是 "value"（provider.ts 的一致性规则，真值在三个后端里）
      evidence: "value",
      cdp: true,
      sandboxFiles: name === "wsb",
      desktopScope: name === "wsb" ? "shared" : "per-session",
      snapshot: "none",
    },
    desktopKey: (sessionId: string) =>
      name === "iso" ? sessionDesktopKey(sessionId) : COMPUTER_USE_DESKTOP_KEY,
    status,
    /** 真 provider 也提供它（门面给注入的 provider 接线用）；假件与真件同一个形状 */
    subscribeStatus: (listener: (status: SandboxStatus) => void) => {
      listeners.push(listener);
    },
    start: async () => {
      calls.push("start");
      // 与真 provider 一样**逐次迁移都发**：门面漏接 deps.onStatus 时，这两条会消失
      publish("starting");
      if (config.failStart === true) {
        publish("error");
        return { ok: false, code: "start-failed", detail: "假的启动失败" };
      }
      publish("running");
      return { ok: true };
    },
    stop: async () => {
      calls.push("stop");
      publish("stopping");
      publish("off");
      return { ok: true };
    },
    screenshot: async () => {
      calls.push("screenshot");
      return { ok: true, jpegBase64: "AA==", width: 1, height: 1, nativeWidth: 1, nativeHeight: 1, takenAt: 1 };
    },
    windowShot: async () => {
      calls.push("windowShot");
      return {
        ok: true,
        jpegBase64: "AA==",
        width: 1,
        height: 1,
        nativeWidth: 1,
        nativeHeight: 1,
        hwnd: 1,
        title: "",
        restoredFromMinimized: false,
        takenAt: 1,
      };
    },
    listWindows: async () => {
      calls.push("listWindows");
      return { ok: true, windows: [] };
    },
    uiaList: async () => {
      calls.push("uiaList");
      return {
        ok: true,
        hwnd: 1,
        window: { title: "", className: "" },
        generation: 1,
        mode: "full",
        items: [],
        removed: [],
        unchanged: 0,
        rectMoved: 0,
        passwordFields: 0,
        editFields: 0,
        truncated: false,
      };
    },
    uiaAct: async () => {
      calls.push("uiaAct");
      return { ok: true, hwnd: 1, action: "invoke", usedPattern: "invoke", name: "", controlType: "", autoSetFocus: true, elapsedMs: 1 };
    },
    guestCommand: async (command): Promise<GuestCommandReply> => {
      calls.push(`guest:${command}`);
      return { ok: true, resp: { ok: true } };
    },
    guestCommandReply: async (command): Promise<GuestCommandReply> => {
      calls.push(`reply:${command}`);
      return { ok: true, resp: { ok: true } };
    },
    guestShot: async (command): Promise<GuestShotReply> => {
      calls.push(`shot:${command}`);
      return { ok: true, jpeg: new Uint8Array([1]), resp: {} };
    },
    dispose: () => {
      calls.push("dispose");
    },
  };
  /**
   * 桥 0.18.0 的可选车道：WSB / L2b 的真实现都有；qemu 这一档没有（optionalLanes: false），
   * 门面对它必须回结构化拒绝而不是 TypeError。
   */
  if (config.optionalLanes !== false) {
    controller.uiaFind = async (laneOptions) => {
      calls.push("uiaFind");
      received.push({ method: "uiaFind", options: laneOptions });
      return {
        ok: true,
        hwnd: 1,
        found: true,
        property: laneOptions.property,
        value: laneOptions.value,
        name: "Save",
        controlType: "button",
        elapsedMs: 1,
      };
    };
    controller.uiaWait = async (laneOptions) => {
      calls.push("uiaWait");
      received.push({ method: "uiaWait", options: laneOptions });
      return {
        ok: true,
        hwnd: 1,
        condition: laneOptions.condition,
        matched: true,
        timedOut: false,
        polls: 1,
        elapsedMs: 1,
        state: { exists: true },
      };
    };
    controller.uiaWm = async (laneOptions) => {
      calls.push("uiaWm");
      received.push({ method: "uiaWm", options: laneOptions });
      return {
        ok: true,
        hwnd: 1,
        action: laneOptions.perform,
        targetHwnd: 1,
        name: "txtEdit",
        controlType: "edit",
        posted: 3,
        expected: 3,
        elapsedMs: 1,
      };
    };
    controller.winAct = async (laneOptions) => {
      calls.push("winAct");
      received.push({ method: "winAct", options: laneOptions });
      return {
        ok: true,
        action: laneOptions.perform,
        hwnd: 1,
        title: "记事本",
        activated: true,
        newWindows: [],
        newWindowCount: 0,
      };
    };
    controller.dialog = async (laneOptions) => {
      calls.push("dialog");
      received.push({ method: "dialog", options: laneOptions });
      return {
        ok: true,
        action: laneOptions.perform,
        dialogKind: "open",
        title: "打开",
        pathSet: laneOptions.path !== undefined,
      };
    };
    controller.clipboard = async (laneOptions) => {
      calls.push("clipboard");
      received.push({ method: "clipboard", options: laneOptions });
      // 与真 provider 同一条纪律：allow=false 时**不下发命令**，直接拒绝
      if (!laneOptions.allow) return { ok: false, reason: { code: "clipboard-disabled" } };
      return { ok: true, action: laneOptions.perform, hasText: laneOptions.perform === "read" };
    };
    controller.clipboardAllowed = async () => {
      calls.push("clipboardAllowed");
      received.push({ method: "clipboardAllowed" });
      return config.clipboardAllowed ?? false;
    };
  }
  return { controller, calls, received, status, setState: (next: SandboxState) => (current = next) };
}

function probeResult(): ComputerUseProbeResult {
  return {
    platformOk: true,
    edition: "pro",
    editionOk: true,
    featureState: "enabled",
    sandboxExeFound: true,
    hypervisorState: "present",
    isolationTier: "l2",
    isolationSession: { available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true },
    wsl2: "available",
    ready: true,
    guidance: null,
  };
}

describe("运行时门面", () => {
  it("按设置启动；两只都没跑时 status 是 off、租约键回落全局", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(runtime.status(), { state: "off" });
    assert.equal(runtime.runningBackend(), null);
    assert.equal(runtime.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
    assert.deepEqual(await runtime.start(), { ok: true });
    assert.deepEqual(wsb.calls, ["start"]);
    assert.deepEqual(iso.calls, []);
    assert.equal(runtime.runningBackend(), "wsb");
    await runtime.dispose();
  });

  it("换后端：先停掉正在跑的那只，再启动新的", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    assert.deepEqual(wsb.calls, ["stop"]);
    assert.deepEqual(iso.calls, ["start"]);
    assert.equal(runtime.runningBackend(), "isolation-session");
  });

  it("并发 start 只触发一次后端启动（single-flight），并发 ensureRunning 共用同一次", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    let releaseStart: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const originalStart = wsb.controller.start;
    let underlying = 0;
    wsb.controller.start = async () => {
      underlying += 1;
      await gate;
      return originalStart();
    };
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const a = runtime.start();
    const b = runtime.start();
    const c = runtime.ensureRunning();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(underlying, 1, "并发调用只许真正启动一次");
    releaseStart();
    assert.deepEqual(await Promise.all([a, b, c]), [{ ok: true }, { ok: true }, { ok: true }]);
    assert.deepEqual(wsb.calls.filter((call) => call === "start"), ["start"]);

    // single-flight 结束后直接 start 仍按原语义再次启动（切后端语义不变）
    await runtime.start();
    assert.equal(underlying, 2);
  });

  it("ensureRunning：off 时启动一次；running/starting/stopping/error 不重复启动", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.ensureRunning(), { ok: true });
    assert.deepEqual(wsb.calls, [], "running 不重复启动");

    for (const state of ["starting", "stopping", "error"] as const) {
      wsb.setState(state);
      assert.deepEqual(await runtime.ensureRunning(), { ok: true });
      assert.deepEqual(wsb.calls, [], `${state} 不擅自启动，沿用现有 readiness 错误`);
    }

    wsb.setState("off");
    assert.deepEqual(await runtime.ensureRunning(), { ok: true });
    assert.deepEqual(wsb.calls, ["start"], "只有 off 才自动启动");
  });

  it("停不掉旧后端就不启动新的（两个隔离同时活着比启动失败更难解释）", async () => {
    const wsb = fakeController("wsb", "running");
    wsb.controller.stop = async () => ({ ok: false, code: "start-failed", detail: "VM 还留着" });
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    assert.equal(started.ok === false ? started.code : "", "backend-switch-stop-failed");
    assert.equal(started.ok === false ? started.params?.backend : undefined, "wsb");
    assert.equal(started.ok === false ? started.params?.causeDetail : undefined, "VM 还留着");
    assert.deepEqual(iso.calls, []);
  });

  it("L2b 在跑时桌面键是每会话一个；L2 在跑时是全局独占", async () => {
    const wsb = fakeController("wsb", "off");
    const iso = fakeController("iso", "running");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.equal(runtime.desktopKey("A"), sessionDesktopKey("A"));
    assert.notEqual(runtime.desktopKey("A"), runtime.desktopKey("B"));
    iso.setState("off");
    wsb.setState("running");
    assert.equal(runtime.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
  });

  /**
   * runningFacts：出网那对值必须跟着**正在跑的那只**，而且要记启动时的那份开关。
   *
   * 这是「设置选 wsb、实际跑着 L2b」那条谎的另一半：模型那边拿设置算会把 wsb 的「能断网」
   * 扣到 L2b 头上。门面在 start 时把 { backend, allowNetwork } 记下来，没在跑就是 null。
   */
  it("runningFacts：记下启动时的后端与开关；停掉之后回 null", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    let allowNetwork = false;
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      allowNetwork: () => allowNetwork,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.equal(await runtime.runningFacts(), null, "没在跑时没有事实可说");
    assert.deepEqual(await runtime.start(), { ok: true });
    assert.deepEqual(await runtime.runningFacts(), {
      backend: "isolation-session",
      allowNetwork: false,
      allowClipboard: false,
      allowAudioInput: false,
    });
    // 状态里带上同一份启动值（P0-5：设置页用它区分「已保存」与「运行中生效」）
    assert.deepEqual(runtime.status(), {
      state: "running",
      startedAt: 1,
      bridgeVersion: "0.14.0",
      backend: "isolation-session",
      runningFacts: {
        backend: "isolation-session",
        allowNetwork: false,
        allowClipboard: false,
        allowAudioInput: false,
      },
    });
    // 运行中改开关不影响这一局：事实仍是启动时那份（设置页文案也说「下次启动生效」）
    allowNetwork = true;
    assert.deepEqual(await runtime.runningFacts(), {
      backend: "isolation-session",
      allowNetwork: false,
      allowClipboard: false,
      allowAudioInput: false,
    });
    await runtime.stop();
    assert.equal(await runtime.runningFacts(), null);
  });

  it("启动失败不留事实（否则下一轮会拿一个不存在的沙箱的出网情况说话）", async () => {
    const wsb = fakeController("wsb", "off");
    const iso = fakeController("iso");
    iso.controller.start = async () => {
      iso.setState("error");
      return { ok: false, code: "start-failed", detail: "假的启动失败" };
    };
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      allowNetwork: () => false,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.equal((await runtime.start()).ok, false);
    assert.equal(await runtime.runningFacts(), null);
  });

  /**
   * 真机 P0（2026-11-28）：QEMU 后端起起来了，设置页一直「未启动」、「关闭」灰着——
   * 主进程一条 computer-use:status 都没推，因为门面没把 qemu 的迁移接到 deps.onStatus。
   * 下面两条就是那条线：**把 runtime.ts 里那句 subscribeStatus 删掉，它们必红**。
   */
  it("注入的 qemu provider：启动的每次迁移都经门面广播（starting → running）", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const qemu = fakeController("qemu");
    const seen: string[] = [];
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "qemu",
      devBackends: () => true,
      qemu: qemu.controller,
      onStatus: (status) => seen.push(status.state),
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    assert.deepEqual(seen, ["starting", "running"], "起完必须已经推过两条：界面靠它把「关闭」点亮");
    await runtime.stop();
    assert.deepEqual(seen, ["starting", "running", "stopping", "off"]);
  });

  it("注入的 qemu provider：启动失败也推（starting → error），界面才不是停在启动中", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const qemu = fakeController("qemu", "off", { failStart: true });
    const seen: string[] = [];
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "qemu",
      devBackends: () => true,
      qemu: qemu.controller,
      onStatus: (status) => seen.push(status.state),
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    assert.deepEqual(seen, ["starting", "error"]);
  });

  it("一个后端都没跑时，车道方法回一句能转告用户的话（不抛、不挂）", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const shot = await runtime.screenshot();
    assert.equal(shot.ok, false);
    assert.deepEqual(shot, { ok: false, code: "sandbox-not-running" });
    const cmd = await runtime.guestCommand("ping", {});
    assert.equal(cmd.ok, false);
  });

  it("后端在 starting / stopping / error：先回「没就绪」的原因，不发命令、不提窗口名（P3-2）", async () => {
    for (const state of ["starting", "error"] as const) {
      const wsb = fakeController("wsb", state);
      const iso = fakeController("iso");
      const runtime = createComputerUseRuntime({
        wsb: { ...wsb.controller, probe: async () => probeResult() },
        isolation: iso.controller as unknown as IsolationSessionController,
        backend: () => "wsb",
        probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
      });
      const uia = await runtime.uiaList({ title: "记事本" });
      assert.equal(uia.ok, false, state);
      if (uia.ok) return;
      assert.deepEqual(uia.reason, {
        code: state === "starting" ? "sandbox-starting" : "sandbox-error-state",
      });
      const message = computerUseFailureText(uia.reason, computerUseUiTexts("zh"));
      // 第一句就是原因：没有在启动 / 出错，而不是「没找到标题包含…的窗口」
      assert.match(message, state === "starting" ? /还在启动/ : /错误状态/, state);
      assert.doesNotMatch(message, /没找到标题包含/, state);
      // 命令没有下发到那个后端
      assert.deepEqual(wsb.calls, [], state);
      // 截图同一个口径
      const shot = await runtime.screenshot();
      assert.equal(shot.ok, false, state);
      assert.equal(
        shot.ok === false ? shot.code : "",
        state === "starting" ? "sandbox-starting" : "sandbox-error-state",
        state,
      );
    }
  });

  it("车道方法委托给正在跑的那只（不多发一份）", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso", "running");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    await runtime.uiaList({ title: "x" });
    await runtime.guestShot("cdp-shot", {});
    assert.deepEqual(iso.calls, ["uiaList", "shot:cdp-shot"]);
    assert.deepEqual(wsb.calls, []);
  });

  it("探测把 L2b 的依赖检查一起带出来", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async (options) => ({
        ...probeResult(),
        isolationSession: (await options?.isolationProbe?.()) ?? probeResult().isolationSession,
      }) },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({
        available: false,
        reason: { code: "node-too-old", detail: "24.14.0" },
        nodeVersion: "24.14.0",
        nodeOk: false,
      }),
    });
    const result = await runtime.probe();
    assert.equal(result.isolationSession.available, false);
    assert.deepEqual(result.isolationSession.reason, { code: "node-too-old", detail: "24.14.0" });
  });
});

describe("provider 面（P3 的空位与能力声明）", () => {
  it("capabilities() 跟着正在跑的后端走；一个都没跑 = null", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso", "running");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    // 没在跑的那只不算：L2b 只会话桌面、没有真实指针
    assert.equal(runtime.capabilities()?.realPointer, false);
    assert.equal(runtime.capabilities()?.desktopScope, "per-session");
    iso.setState("off");
    assert.equal(runtime.capabilities(), null);
    wsb.setState("running");
    assert.equal(runtime.capabilities()?.realPointer, true);
    assert.equal(runtime.capabilities()?.sandboxFiles, true);
  });

  it("QEMU：镜像不全时启动如实失败，只回 params.missing（不带本地化整句）；切语言仍按新语言渲染", async () => {
    resetComputerUseUiLanguageForTests();
    setComputerUseUiLanguage("zh");
    try {
      const paths = {
        imageDir: "/nonexistent-orbita-p3",
        qemuDir: "/nonexistent-orbita-p3/qemu",
        qemu: "/nonexistent-orbita-p3/qemu/root/mingw64/bin/qemu-system-x86_64.exe",
        disk: "/nonexistent-orbita-p3/desktop.qcow2",
        kernel: "/nonexistent-orbita-p3/vmlinuz-virt",
        initrd: "/nonexistent-orbita-p3/initramfs-orbita.cpio.gz",
      };
      const qemu = new QemuSandboxProvider({ paths });
      assert.deepEqual(qemu.status(), { state: "off" });
      const started = await qemu.start();
      assert.equal(started.ok, false);
      if (started.ok) return;
      // zh 下生成的事实：只有 code + params.missing，没有本地化整句 detail
      assert.equal(started.code, "qemu-vm-files-missing");
      assert.equal(started.detail, undefined, "detail 不能是 cuTexts 整句");
      assert.deepEqual(started.params?.missing, [paths.qemu, paths.disk, paths.kernel, paths.initrd]);
      // 只回结构化事实：不再带本地化整句 error 字段
      assert.equal("error" in started, false);
      const status = qemu.status();
      assert.equal(status.state, "error");
      if (status.state === "error") {
        assert.equal(status.error.code, "qemu-vm-files-missing");
        assert.equal(status.error.detail, undefined);
        assert.deepEqual(status.error.params?.missing, started.params?.missing);
      }
      // IPC 公共结果剥掉内部 error
      const publicResult = toPublicStartResult(started);
      assert.equal("error" in publicResult, false);
      assert.equal(publicResult.ok, false);
      if (publicResult.ok) return;
      // 先 zh 生成事实，再切 en：renderer 仍按 en 文案列出缺件
      setComputerUseUiLanguage("en");
      const enText = computerUseFailureText(publicResult, computerUseUiTexts("en"));
      assert.match(enText, /The L3 image or QEMU is incomplete/);
      for (const missing of [paths.qemu, paths.disk, paths.kernel, paths.initrd]) {
        assert.ok(enText.includes(missing), missing);
      }
      assert.doesNotMatch(enText, /[\u4e00-\u9fff]/, "en 不能残留中文（含中文标点）");
      assert.doesNotMatch(enText, /、/);
      const zhText = computerUseFailureText(publicResult, computerUseUiTexts("zh"));
      assert.match(zhText, /L3 镜像或 QEMU 不全/);
      assert.ok(zhText.includes("desktop.qcow2"));
      // 没起来过（或起失败了）→ stop 是幂等的成功（语义是「让它别在跑」）
      assert.deepEqual(await qemu.stop(), { ok: true });
      assert.deepEqual(qemu.status(), { state: "off" });
      // 能力按**实现**声明：Linux 侧没有 UIA / 没有按窗口截图 / 快照还没接
      assert.equal(qemu.capabilities.uia, false);
      assert.equal(qemu.capabilities.windows, false);
      assert.equal(qemu.capabilities.snapshot, "none");
      assert.equal(qemu.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
    } finally {
      resetComputerUseUiLanguageForTests();
    }
  });

  it("选到 L3（qemu）时：先停掉正在跑的 WSB，再起 QEMU，runningBackend 报 qemu", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const qemuCalls: string[] = [];
    const qemu = {
      ...fakeController("wsb").controller,
      id: "qemu" as const,
      capabilities: QEMU_CAPABILITIES,
      status: () => ({ state: "off" }) as SandboxStatus,
      start: async (): Promise<ComputerUseStartOutcome> => {
        qemuCalls.push("start");
        return { ok: true };
      },
      stop: async (): Promise<ComputerUseStopOutcome> => {
        qemuCalls.push("stop");
        return { ok: true };
      },
    };
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      qemu,
      backend: () => "qemu",
      // 开发者后端的门默认是关的；这条老用例测的是「选到 qemu 时怎么切换」，所以显式打开
      devBackends: () => true,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    // 两个隔离不能同时活着：WSB 先被停
    assert.deepEqual(wsb.calls, ["stop"]);
    assert.deepEqual(qemuCalls, ["start"]);
    assert.deepEqual(iso.calls, []);
    await runtime.dispose();
  });

  it("qemu + 开发者开关没开：start 在主进程被拒（人话点名开发者 / 自备镜像 / 环境变量），且不先拆掉正在跑的 WSB", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const qemuCalls: string[] = [];
    const qemu = {
      ...fakeController("wsb").controller,
      id: "qemu" as const,
      capabilities: QEMU_CAPABILITIES,
      status: () => ({ state: "off" }) as SandboxStatus,
      start: async (): Promise<ComputerUseStartOutcome> => {
        qemuCalls.push("start");
        return { ok: true };
      },
      stop: async (): Promise<ComputerUseStopOutcome> => {
        qemuCalls.push("stop");
        return { ok: true };
      },
    };
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      qemu,
      backend: () => "qemu",
      devBackends: () => false,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    assert.equal(started.ok === false ? started.code : "", "dev-backend-refusal");
    assert.equal(started.ok === false && "error" in started, false);
    // 拒绝要能照着做：说清这是开发者后端、镜像自备、以及怎么打开（zh/en 都从文案表渲染）
    const zh = computerUseFailureText(started.ok === false ? started : { code: "unknown" }, computerUseUiTexts("zh"));
    for (const needle of ["开发者后端", "自备", "镜像", "ORBITA_CU_DEV_BACKENDS"]) {
      assert.ok(zh.includes(needle), `拒绝文案缺「${needle}」：${zh}`);
    }
    const en = computerUseFailureText(started.ok === false ? started : { code: "unknown" }, computerUseUiTexts("en"));
    assert.match(en, /developer backend/i);
    assert.doesNotMatch(en, /[一-鿿]/);
    // 被拒的档位不该先把正在跑的后端拆掉，也不该真去起 qemu
    assert.deepEqual(wsb.calls, []);
    assert.deepEqual(qemuCalls, []);
    assert.equal(runtime.runningBackend(), "wsb");
    await runtime.dispose();
  });

  it("三个后端的租约粒度只在 provider 里定义一次（门面不再按 id 猜）", () => {
    assert.equal(WSB_CAPABILITIES.desktopScope, "shared");
    assert.equal(ISOLATION_SESSION_CAPABILITIES.desktopScope, "per-session");
    // QEMU 现在一台 VM 一块屏幕（VM 池还没做），所以它和 L2 一样是 shared
    assert.equal(QEMU_CAPABILITIES.desktopScope, "shared");
    // L2b 与 QEMU 都不能把宿主文件放进 guest 的映射目录；只有 L2 能
    assert.deepEqual(
      [WSB_CAPABILITIES, ISOLATION_SESSION_CAPABILITIES, QEMU_CAPABILITIES].map((c) => c.sandboxFiles),
      [true, false, false],
    );
  });
});

// ── 空闲自动停止（PR3 可靠性）──────────────────────────────────────────
//
// 假时钟：不真等 30 分钟。验四条边界——30 分钟到点停一次、0 = 关闭、在飞命令 / 持有租约
// 不触发（重新计时）、stop 之后计时器清掉。

function fakeIdleClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  const timers = {
    now: () => now,
    setTimeout: (callback: () => void, ms: number): unknown => {
      const id = nextId++;
      pending.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle: unknown): void => {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    pending: () => pending.size,
    advance(ms: number): void {
      now += ms;
      // 回调里可能再排新定时器（例如「租约还持有 → 重新计时」）
      for (;;) {
        const due = [...pending.entries()].filter(([, entry]) => entry.at <= now);
        if (due.length === 0) return;
        for (const [id, entry] of due) {
          pending.delete(id);
          entry.callback();
        }
      }
    },
  };
}

/** 让已排队的 Promise 回调跑完（armIdle 读设置是异步的） */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function makeIdleRuntime(options: {
  minutes?: number | (() => number);
  leaseHeld?: () => boolean;
  clock: ReturnType<typeof fakeIdleClock>;
  /** 让 guestCommand 挂在一条可控的 Promise 上（验「在飞不自动停」） */
  gate?: { release: () => void };
}) {
  const wsb = fakeController("wsb");
  if (options.gate !== undefined) {
    const gate = options.gate;
    wsb.controller.guestCommand = async () => {
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return { ok: true, resp: { ok: true } };
    };
  }
  const iso = fakeController("iso");
  const runtime = createComputerUseRuntime({
    wsb: { ...wsb.controller, probe: async () => probeResult() },
    isolation: iso.controller as unknown as IsolationSessionController,
    backend: () => "wsb",
    probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    idleTimeoutMinutes:
      typeof options.minutes === "function"
        ? (options.minutes as () => number)
        : () => (options.minutes as number | undefined) ?? 30,
    ...(options.leaseHeld === undefined ? {} : { leaseHeld: options.leaseHeld }),
    timers: options.clock.timers,
    log: () => undefined,
  });
  return { runtime, wsb, iso };
}

describe("空闲自动停止", () => {
  it("running 且空闲 30 分钟 → 自动 stop 一次；29:59 时不触发", async () => {
    const clock = fakeIdleClock();
    const { runtime, wsb } = makeIdleRuntime({ minutes: 30, clock });
    assert.deepEqual(await runtime.start(), { ok: true });
    await flush();
    assert.equal(clock.pending(), 1, "启动成功后应排一个空闲定时器");

    clock.advance(30 * 60_000 - 1);
    await flush();
    assert.deepEqual(wsb.calls, ["start"], "还差 1ms 不该停");

    clock.advance(1);
    await flush();
    assert.deepEqual(wsb.calls, ["start", "stop"], "到点应自动停一次");
    assert.equal(runtime.status().state, "off");
    assert.equal(clock.pending(), 0, "停完不该再留定时器");
  });

  it("idleTimeoutMinutes = 0 → 关闭：不排定时器，推进一天也不停", async () => {
    const clock = fakeIdleClock();
    const { runtime, wsb } = makeIdleRuntime({ minutes: 0, clock });
    await runtime.start();
    await flush();
    assert.equal(clock.pending(), 0);

    clock.advance(24 * 60 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls, ["start"]);
  });

  it("缺省（不注入设置）按 30 分钟", async () => {
    const clock = fakeIdleClock();
    const wsb = fakeController("wsb");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: fakeController("iso").controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
      timers: clock.timers,
      log: () => undefined,
    });
    await runtime.start();
    await flush();
    clock.advance(29 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls, ["start"]);
    clock.advance(60_000);
    await flush();
    assert.deepEqual(wsb.calls, ["start", "stop"]);
  });

  it("有命令在飞 → 到点不停，重新计时（命令结束后再从整段开始）", async () => {
    const clock = fakeIdleClock();
    const gate: { release: () => void } = { release: () => undefined };
    const { runtime, wsb } = makeIdleRuntime({ minutes: 30, clock, gate });
    await runtime.start();
    await flush();

    const inFlight = runtime.guestCommand("type", { text: "x" });
    await flush();
    clock.advance(30 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls.filter((call) => call === "stop"), [], "命令在飞时不该停");

    gate.release();
    await inFlight;
    await flush();
    assert.deepEqual(wsb.calls.filter((call) => call === "stop"), [], "命令刚结束也不该立刻停");
    clock.advance(30 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls.filter((call) => call === "stop"), ["stop"], "从命令结束重新计时满 30 分钟才停");
  });

  it("持有桌面租约 → 到点不停；租约放开后重新计时才停", async () => {
    const clock = fakeIdleClock();
    let held = true;
    const { runtime, wsb } = makeIdleRuntime({ minutes: 30, clock, leaseHeld: () => held });
    await runtime.start();
    await flush();

    clock.advance(30 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls, ["start"], "租约被持有不该停");
    assert.equal(clock.pending(), 1, "不停止时应重新排一个定时器");

    held = false;
    clock.advance(30 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls, ["start", "stop"]);
  });

  it("手动 stop 之后清掉定时器：不再有第二次 stop", async () => {
    const clock = fakeIdleClock();
    const { runtime, wsb } = makeIdleRuntime({ minutes: 30, clock });
    await runtime.start();
    await flush();
    assert.equal(clock.pending(), 1);

    await runtime.stop();
    await flush();
    assert.deepEqual(wsb.calls, ["start", "stop"]);
    assert.equal(clock.pending(), 0, "stop 必须清掉空闲定时器");

    clock.advance(24 * 60 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls, ["start", "stop"], "停完之后不该再自动停一次");
  });

  it("命令活动重置计时：第 20 分钟发一条命令，下一次到点从命令结束算", async () => {
    const clock = fakeIdleClock();
    const { runtime, wsb } = makeIdleRuntime({ minutes: 30, clock });
    await runtime.start();
    await flush();

    clock.advance(20 * 60_000);
    await runtime.guestCommand("type", { text: "x" });
    await flush();
    clock.advance(20 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls.filter((call) => call === "stop"), [], "命令后只过了 20 分钟，不该停");
    clock.advance(10 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls.filter((call) => call === "stop"), ["stop"]);
  });
});

// ── runtime → applyComputerUseRequest 的接线（桥 0.18.0 的可选车道 P0）──────
//
// 曾经整条缺失：门面只转发 windowShot / listWindows / uiaList / uiaAct / guestCommand*，
// applyComputerUseRequest 在门面上看到 uiaFind === undefined，把真机请求判成 wrong-lane
// （WSB 真机上 clipboard-read / clipboard-write / activate 与 computer_uia wait 全部失败）。
// 下面钉住三件事：六条命令只落到「正在跑的那只」且参数原样、clipboard 的 allow 来自
// runtime 的开关、没就绪 / 没实现时回结构化拒绝而不是 TypeError 或伪成功。

describe("runtime → applyComputerUseRequest 接线（可选车道）", () => {
  /** 正在跑的 wsb 假后端；iso 与 qemu 都 off，所以「当前后端」只可能是 wsb */
  function wiring(config: { clipboardAllowed?: boolean } = {}) {
    const wsb = fakeController("wsb", "running", config);
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    return { runtime, wsb, iso };
  }

  async function wire(
    runtime: ReturnType<typeof wiring>["runtime"],
    request: Parameters<typeof applyComputerUseRequest>[2],
  ) {
    // 与 index.ts 同一条调用：能力取门面回答的「现在在跑谁」
    return applyComputerUseRequest(runtime, "session-A", request, runtime.capabilities());
  }

  it("uia-find / uia-wait / uia-wm / win-act / dialog：不再 wrong-lane，参数原样交给当前后端，只调一次", async () => {
    {
      const { runtime, wsb, iso } = wiring();
      const outcome = await wire(runtime, {
        action: "uia-find",
        window: "记事本",
        ref: "g2:r1",
        name: "Save",
        property: "name",
        value: "保存",
        timeoutMs: 3000,
      });
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.equal(outcome.receipt?.code, "uia-find-found");
      assert.deepEqual(wsb.received, [
        {
          method: "uiaFind",
          options: { title: "记事本", ref: "g2:r1", name: "Save", property: "name", value: "保存", timeoutMs: 3000 },
        },
      ]);
      assert.deepEqual(iso.calls, []);
    }
    {
      const { runtime, wsb } = wiring();
      const outcome = await wire(runtime, { action: "uia-wait", window: 4321, condition: "exists", timeoutMs: 5000 });
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.equal(outcome.receipt?.code, "uia-wait");
      assert.deepEqual(wsb.received, [
        { method: "uiaWait", options: { hwnd: 4321, condition: "exists", timeoutMs: 5000 } },
      ]);
    }
    {
      const { runtime, wsb } = wiring();
      const outcome = await wire(runtime, {
        action: "uia-wm",
        window: "记事本",
        ref: "g3:r2",
        perform: "type",
        text: "abc",
      });
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.equal(outcome.receipt?.code, "uia-wm");
      assert.deepEqual(wsb.received, [
        { method: "uiaWm", options: { title: "记事本", ref: "g3:r2", perform: "type", text: "abc" } },
      ]);
    }
    {
      const { runtime, wsb } = wiring();
      const outcome = await wire(runtime, { action: "win-act", window: "记事本", perform: "activate" });
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.equal(outcome.receipt?.code, "win-act");
      assert.deepEqual(wsb.received, [{ method: "winAct", options: { title: "记事本", perform: "activate" } }]);
    }
    {
      const { runtime, wsb } = wiring();
      const outcome = await wire(runtime, { action: "dialog", perform: "fill", path: "C:\\out\\a.txt" });
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.equal(outcome.receipt?.code, "dialog");
      assert.deepEqual(wsb.received, [
        { method: "dialog", options: { perform: "fill", path: "C:\\out\\a.txt" } },
      ]);
    }
  });

  it("clipboard：allow 来自 runtime 当前后端的开关（true 才下发、false 由 provider 明确拒）", async () => {
    {
      const { runtime, wsb } = wiring({ clipboardAllowed: true });
      const outcome = await wire(runtime, { action: "clipboard", perform: "read" });
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.equal(outcome.receipt?.code, "clipboard");
      assert.deepEqual(wsb.received, [
        { method: "clipboardAllowed" },
        { method: "clipboard", options: { perform: "read", allow: true } },
      ]);
    }
    {
      const { runtime, wsb } = wiring({ clipboardAllowed: false });
      const outcome = await wire(runtime, { action: "clipboard", perform: "write", text: "hi" });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.deepEqual(outcome.reason, { code: "clipboard-disabled" });
      // allow=false 时 provider 在发桥命令之前就拒（与真 provider 同一条纪律）
      assert.deepEqual(wsb.received, [
        { method: "clipboardAllowed" },
        { method: "clipboard", options: { perform: "write", text: "hi", allow: false } },
      ]);
    }
  });

  it("没就绪（starting）：六条都回既有 readiness 码、一条命令也不发；clipboardAllowed 按关闭且不问后端", async () => {
    const wsb = fakeController("wsb", "starting", { clipboardAllowed: true });
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const requests: Array<Parameters<typeof applyComputerUseRequest>[2]> = [
      { action: "uia-find", window: 1, property: "name", value: "x" },
      { action: "uia-wait", window: 1, condition: "exists" },
      { action: "uia-wm", window: 1, perform: "click" },
      { action: "win-act", window: 1, perform: "activate" },
      { action: "dialog", perform: "cancel" },
      { action: "clipboard", perform: "read" },
    ];
    for (const request of requests) {
      const outcome = await wire(runtime, request);
      assert.equal(outcome.ok, false, request.action);
      if (!outcome.ok) assert.deepEqual(outcome.reason, { code: "sandbox-starting" }, request.action);
    }
    assert.deepEqual(wsb.received, [], "未就绪时一条都不许下发");
    assert.equal(await runtime.clipboardAllowed(), false, "没在跑时开关按关闭，也不去问后端");
    assert.deepEqual(wsb.received, []);
  });

  it("后端没实现某条可选车道（qemu）：回 sandbox-not-implemented（不是 TypeError、不是 wrong-lane）；qemu-unsupported 原样保留", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const qemu = fakeController("qemu", "running", { optionalLanes: false });
    // QEMU 真实现的 uia 车道：明拒是它自己的事，门面只原样转出
    qemu.controller.uiaList = async () => ({
      ok: false,
      reason: { code: "qemu-unsupported", params: { capability: "uia" } },
    });
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      qemu: qemu.controller,
      backend: () => "qemu",
      devBackends: () => true,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });

    const missing = await wire(runtime, { action: "uia-wait", window: 1, condition: "exists" });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.deepEqual(missing.reason, { code: "unknown", detail: "sandbox-not-implemented" });
      assert.notEqual(missing.reason.code, "wrong-lane");
    }

    // 老车道不动：QEMU 的 qemu-unsupported 照旧原样透出
    const listed = await wire(runtime, { action: "uia-list", window: 1 });
    assert.equal(listed.ok, false);
    if (!listed.ok) assert.deepEqual(listed.reason, { code: "qemu-unsupported", params: { capability: "uia" } });

    // 连 clipboardAllowed 都没实现：按关闭，不炸
    assert.equal(await runtime.clipboardAllowed(), false);
  });

  it("clipboardAllowed 不触发活动计时：问一次开关不会把空闲自动停止往后推", async () => {
    const clock = fakeIdleClock();
    const { runtime, wsb } = makeIdleRuntime({ minutes: 30, clock });
    await runtime.start();
    await flush();
    assert.equal(clock.pending(), 1);

    clock.advance(20 * 60_000);
    await flush();
    assert.equal(await runtime.clipboardAllowed(), false);
    await flush();

    clock.advance(10 * 60_000);
    await flush();
    assert.deepEqual(wsb.calls.filter((call) => call === "stop"), ["stop"], "30 分钟到点照停");
  });
});
