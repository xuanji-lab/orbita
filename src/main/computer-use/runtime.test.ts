/**
 * 运行时门面的单测 —— 只验「选谁」这件事，不碰任何真隔离。
 *
 * 三条要钉住的：
 *   1. 启动一个后端前先把另一个停掉（两个隔离同时活着 = 设置页说不清现在用的是哪个）；
 *   2. 租约键跟着后端变（L2 全局独占 / L2b 每会话），且没在跑时回落全局键；
 *   3. 一个后端都没跑时，车道方法回同一句能转告用户的话。
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  COMPUTER_USE_DESKTOP_KEY,
  SANDBOX_MAX_INSTANCES_DEFAULT,
  sessionDesktopKey,
  windowsVmProbeSkeleton,
  type ComputerUseProbeResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type SandboxState,
  type SandboxStatus,
  type WindowsVmOpResult,
  type WindowsVmProbe,
} from "../../shared/computer-use.ts";
import { createComputerUseRuntime, type BackendController } from "./runtime.ts";
import { MicrosandboxFarm, MICROSANDBOX_DEFAULT_SESSION_KEY, type FarmProvider } from "./microsandbox-farm.ts";
import type { MicrosandboxInstanceRef } from "./microsandbox.ts";
import type { MsbResult, MsbRunner } from "./microsandbox-msb.ts";
import { createMicrosandboxDiagnostics } from "./microsandbox-diagnostics.ts";
import { createFakeLane, type FakeLane } from "./fake-lane.test-util.ts";
import { QemuSandboxProvider, QEMU_CAPABILITIES } from "./qemu.ts";
import { ISOLATION_SESSION_CAPABILITIES } from "./isolation-session.ts";
import { WSB_CAPABILITIES } from "./sandbox.ts";
import type { IsolationSessionController } from "./isolation-session.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import type { SandboxProvider } from "./provider.ts";
import { WINDOWS_VM_CAPABILITIES } from "./windows-vm.ts";

/** 一个只有状态机的假控制器：状态直接给，行为只记调用 */
function fakeController(
  name: "wsb" | "iso" | "qemu",
  state: SandboxState = "off",
  options: { failStart?: boolean } = {},
) {
  const calls: string[] = [];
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
          ? { state: "error", message: "假的", backend: id }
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
      if (options.failStart === true) {
        publish("error");
        return { ok: false, error: "假的启动失败" };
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
  return { controller, calls, status, setState: (next: SandboxState) => (current = next) };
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
    assert.equal(await runtime.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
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

  it("microsandbox 探测没通过：在停别的后端之前就拒（不拆正在跑的 WSB）", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const msb = fakeController("qemu");
    const microsandbox = {
      ...msb.controller,
      id: "microsandbox" as const,
      probe: async () => ({
        ready: false,
        platform: "win32",
        whp: "enabled" as const,
        msb: { present: true, path: "msb.exe", version: "0.8.5", sha256: "x", expectedVersion: "0.8.5", expectedSha256: "x" },
        template: { present: false, healthy: false, manifestPath: "manifest.json", snapshot: null, bridgeVersion: null, error: null },
        blockers: [{ code: "template-missing" as const, facts: {} }],
      }),
    };
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    assert.match(started.ok === false ? started.error : "", /template-missing/);
    assert.deepEqual(wsb.calls, []);
  });

  it("停不掉旧后端就不启动新的（两个隔离同时活着比启动失败更难解释）", async () => {
    const wsb = fakeController("wsb", "running");
    wsb.controller.stop = async () => ({ ok: false, error: "VM 还留着" });
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "isolation-session",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    assert.match(started.ok === false ? started.error : "", /VM 还留着/);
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
    assert.equal(await runtime.desktopKey("A"), sessionDesktopKey("A"));
    assert.notEqual(await runtime.desktopKey("A"), await runtime.desktopKey("B"));
    iso.setState("off");
    wsb.setState("running");
    assert.equal(await runtime.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
  });

  /**
   * PR4-2：microsandbox 每会话一台微 VM，桌面键跟着会话走——**即使 default 那台没跑**。
   * 以前没在跑就回落全局独占键，于是两个各用自己微 VM 的会话在一把锁上互相排队。
   */
  it("microsandbox：default 没跑、设置选的它时，桌面键仍按会话切", async () => {
    const wsb = fakeController("wsb", "off");
    const iso = fakeController("iso", "off");
    const micro = {
      ...iso.controller,
      id: "microsandbox" as const,
      capabilities: { ...iso.controller.capabilities, desktopScope: "per-session" as const },
      desktopKey: (sessionId: string) => sessionDesktopKey(sessionId),
    };
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: micro,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.equal(runtime.status().state, "off");
    assert.equal(await runtime.desktopKey("A"), sessionDesktopKey("A"));
    assert.notEqual(await runtime.desktopKey("A"), await runtime.desktopKey("B"));
    // 换成别的后端时回到旧语义（仍是全局独占）
    const other = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: micro,
      microsandboxEnabled: () => true,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.equal(await other.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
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
    assert.deepEqual(await runtime.runningFacts(), { backend: "isolation-session", allowNetwork: false });
    // 运行中改开关不影响这一局：事实仍是启动时那份（设置页文案也说「下次启动生效」）
    allowNetwork = true;
    assert.deepEqual(await runtime.runningFacts(), { backend: "isolation-session", allowNetwork: false });
    await runtime.stop();
    assert.equal(await runtime.runningFacts(), null);
  });

  it("启动失败不留事实（否则下一轮会拿一个不存在的沙箱的出网情况说话）", async () => {
    const wsb = fakeController("wsb", "off");
    const iso = fakeController("iso");
    iso.controller.start = async () => {
      iso.setState("error");
      return { ok: false, error: "假的启动失败" };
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
    assert.match(shot.ok === false ? shot.error : "", /没有在运行/);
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
      const message = uia.ok === false ? uia.error : "";
      // 第一句就是原因：没有在启动 / 出错，而不是「没找到标题包含…的窗口」
      assert.match(message, state === "starting" ? /还在启动/ : /错误状态/, state);
      assert.doesNotMatch(message, /没找到标题包含/, state);
      // 命令没有下发到那个后端
      assert.deepEqual(wsb.calls, [], state);
      // 截图同一个口径
      const shot = await runtime.screenshot();
      assert.equal(shot.ok, false, state);
      assert.match(shot.ok === false ? shot.error : "", state === "starting" ? /还在启动/ : /错误状态/, state);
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
      probeIsolation: async () => ({ available: false, reason: "缺 Node 24.21", nodeVersion: "24.14.0", nodeOk: false }),
    });
    const result = await runtime.probe();
    assert.equal(result.isolationSession.available, false);
    assert.match(result.isolationSession.reason ?? "", /24\.21/);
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

  it("QEMU：镜像不全时启动如实失败（带上缺哪个文件），不抛异常也不假装成功", async () => {
    // 指到一个不存在的镜像目录：真的去 spawn 之前就该被 missingQemuVmFiles 拦住
    const qemu = new QemuSandboxProvider({
      paths: {
        imageDir: "/nonexistent-orbita-p3",
        qemuDir: "/nonexistent-orbita-p3/qemu",
        qemu: "/nonexistent-orbita-p3/qemu/root/mingw64/bin/qemu-system-x86_64.exe",
        disk: "/nonexistent-orbita-p3/desktop.qcow2",
        kernel: "/nonexistent-orbita-p3/vmlinuz-virt",
        initrd: "/nonexistent-orbita-p3/initramfs-orbita.cpio.gz",
      },
    });
    assert.deepEqual(qemu.status(), { state: "off" });
    const started = await qemu.start();
    assert.equal(started.ok, false);
    // 错误要能照着做：点名缺的那个文件
    assert.match(started.ok === false ? started.error : "", /desktop\.qcow2/);
    assert.equal(qemu.status().state, "error");
    // 没起来过（或起失败了）→ stop 是幂等的成功（语义是「让它别在跑」）
    assert.deepEqual(await qemu.stop(), { ok: true });
    assert.deepEqual(qemu.status(), { state: "off" });
    // 能力按**实现**声明：Linux 侧没有 UIA / 没有按窗口截图 / 快照还没接
    assert.equal(qemu.capabilities.uia, false);
    assert.equal(qemu.capabilities.windows, false);
    assert.equal(qemu.capabilities.snapshot, "none");
    // 一台 VM 一块屏幕：租约是全局独占键（per-session 要等 VM 池）
    assert.equal(qemu.desktopKey("A"), COMPUTER_USE_DESKTOP_KEY);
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
      start: async (): Promise<ComputerUseStartResult> => {
        qemuCalls.push("start");
        return { ok: true };
      },
      stop: async (): Promise<ComputerUseStopResult> => {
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
      start: async (): Promise<ComputerUseStartResult> => {
        qemuCalls.push("start");
        return { ok: true };
      },
      stop: async (): Promise<ComputerUseStopResult> => {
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
    const error = started.ok === false ? started.error : "";
    // 拒绝要能照着做：说清这是开发者后端、镜像自备、以及怎么打开
    for (const needle of ["开发者后端", "自备", "镜像", "ORBITA_CU_DEV_BACKENDS"]) {
      assert.ok(error.includes(needle), `拒绝文案缺「${needle}」：${error}`);
    }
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

/**
 * PR3 的工具路由：microsandbox 每会话一台微 VM，`forSession(sessionId)` 必须落到
 * **这个会话自己那台**，不是默认键那一台。farm 用假 runner + 假 provider：不起 VM。
 */
function fakeFarm(options: { maxInstances?: number } = {}): {
  farm: MicrosandboxFarm;
  lanes: Map<string, FakeLane>;
  starts: Map<string, number>;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-runtime-farm-"));
  const lanes = new Map<string, FakeLane>();
  const starts = new Map<string, number>();
  const runner: MsbRunner = {
    async run(args: readonly string[]): Promise<MsbResult> {
      return { ok: true, code: 0, stdout: args[0] === "list" ? "[]" : "", stderr: "", timedOut: false, ms: 1 };
    },
  };
  let port = 52_000;
  const farm = new MicrosandboxFarm({
    registryFile: path.join(dir, "instances.json"),
    runner,
    // 诊断日志写到临时目录：单测不能往用户的 %APPDATA% 里写
    diagnostics: createMicrosandboxDiagnostics({ file: path.join(dir, "diagnostics.jsonl"), log: () => undefined }),
    // start 前的探测复核：单测不让它因为「本机没装 msb」被拦下
    probe: async () => ({
      ready: true,
      platform: "win32",
      whp: "enabled",
      msb: { present: true, path: "msb.exe", version: "0.8.5", sha256: "x", expectedVersion: "0.8.5", expectedSha256: "x" },
      template: { present: true, healthy: true, manifestPath: "manifest.json", snapshot: "s", bridgeVersion: "1", error: null },
      blockers: [],
    }),
    memory: () => ({ totalBytes: 64 * 1024 ** 3, availableBytes: 32 * 1024 ** 3 }),
    maxInstances: () => options.maxInstances ?? 4,
    pickPort: async () => (port += 1),
    instanceName: () => `orbita-rt-${port}`,
    log: () => undefined,
    providerFor: ({ instanceId, ref }: { instanceId: string; ref: MicrosandboxInstanceRef }) => {
      // 新实例从 off 开始（与真 provider 一致）：这样 `#startEntry` 会真的调一次 start，
      // 「同会话只启动一次」才有可断言的东西。lanes.calls 只记车道动作，不含 start。
      const lane = createFakeLane(instanceId, { state: { state: "off" } });
      lanes.set(instanceId, lane);
      starts.set(instanceId, 0);
      const provider: FarmProvider = {
        sandbox: lane,
        start: async (): Promise<ComputerUseStartResult> => {
          starts.set(instanceId, (starts.get(instanceId) ?? 0) + 1);
          lane.state = { state: "running", startedAt: 1, bridgeVersion: "fake", backend: "microsandbox" };
          return { ok: true };
        },
        stop: async (): Promise<ComputerUseStopResult> => {
          lane.state = { state: "off" };
          return { ok: true };
        },
        destroy: async (): Promise<ComputerUseStopResult> => {
          lane.state = { state: "off" };
          return { ok: true };
        },
        status: () => lane.status(),
        openViewer: async () => ({ ok: true, url: "http://127.0.0.1:1/vnc.html", expiresAt: Date.now() + 30_000 }),
        dispose: () => undefined,
        // ref 只用于 adoptInstance（这里用不到），显式 void 掉避免被当成未用参数
        adoptInstance: (instanceRef: MicrosandboxInstanceRef) => void instanceRef,
      };
      void ref;
      return provider;
    },
  });
  return { farm, lanes, starts };
}

describe("运行时门面 · 按会话路由（PR3-1）", () => {
  it("microsandbox：A 的动作只落到 A 那台实例，B 只落到 B 那台；默认键那台不参与", async () => {
    const { farm, lanes } = fakeFarm();
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: farm,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    const defaultId = farm.registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY)?.instanceId ?? "";

    const a = runtime.forSession("session-a");
    const b = runtime.forSession("session-b");
    const shotA = await a.screenshot(800);
    const shotB = await b.screenshot(800);
    assert.equal(shotA.ok, true);
    assert.equal(shotB.ok, true);
    await a.guestCommandReply("cdp-status" as never, {});
    await b.guestShot("cdp-shot" as never, {});

    const aId = farm.registry.findBySession("session-a")?.instanceId ?? "";
    const bId = farm.registry.findBySession("session-b")?.instanceId ?? "";
    assert.notEqual(aId, bId, "两个会话各一台实例");
    assert.notEqual(aId, defaultId);
    assert.notEqual(bId, defaultId);
    assert.deepEqual(lanes.get(aId)?.calls, ["screenshot:800", "guestCommandReply:cdp-status"]);
    assert.deepEqual(lanes.get(bId)?.calls, ["screenshot:800", "guestShot"]);
    assert.deepEqual(lanes.get(defaultId)?.calls, [], "默认键那台没有收到任何会话的动作");
    await runtime.dispose();
  });

  it("其它后端（WSB）：forSession 还是同一只控制器，会话 id 只进日志", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    await runtime.forSession("session-a").screenshot(640);
    await runtime.forSession("session-b").screenshot(640);
    assert.deepEqual(wsb.calls, ["screenshot", "screenshot"]);
    assert.deepEqual(iso.calls, []);
  });

  it("一个后端都没跑：forSession 的车道方法回同一句能转告用户的话（不抛）", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "wsb",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const shot = await runtime.forSession("session-a").screenshot(640);
    assert.equal(shot.ok, false);
    if (!shot.ok) assert.match(shot.error, /隔离桌面没有在运行/);
    assert.deepEqual(wsb.calls, []);
  });

  /** 会话在 Registry 里的实例 id（断言「动作落在哪一台」） */
  const instanceOf = (farm: MicrosandboxFarm, sessionId: string): string =>
    farm.registry.findBySession(sessionId)?.instanceId ?? "";

  it("没有 default 实例：forSession(A) 第一次调用就按需建出 A 那台并工作（不必先点启动）", async () => {
    const { farm, lanes } = fakeFarm();
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: farm,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const shot = await runtime.forSession("session-a").screenshot(640);
    assert.equal(shot.ok, true, shot.ok ? "" : shot.error);
    assert.equal(farm.registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY), null, "没有 default 不该妨碍会话自己的实例");
    assert.equal(farm.registry.findBySession("session-a")?.state, "running");
    // PR4-1：主徽标跟着任意一台在跑的实例走，default 缺席也一样
    assert.equal(runtime.status().state, "running");
    assert.equal(runtime.runningBackend(), "microsandbox");
    assert.deepEqual(lanes.get(instanceOf(farm, "session-a"))?.calls, ["screenshot:640"]);
    assert.deepEqual(wsb.calls, []);
    await runtime.dispose();
  });

  it("主关闭停全部实例（PR4-1）；A 下一次动作重新拉起自己那台，不回 default", async () => {
    const { farm, lanes } = fakeFarm();
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: farm,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    const a = runtime.forSession("session-a");
    assert.equal((await a.screenshot(800)).ok, true);
    const defaultId = instanceOf(farm, MICROSANDBOX_DEFAULT_SESSION_KEY);
    const aId = instanceOf(farm, "session-a");

    assert.deepEqual(await runtime.stop(), { ok: true });
    assert.equal(farm.registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY)?.state, "stopped");
    assert.equal(farm.registry.findBySession("session-a")?.state, "stopped", "PR4-1：主关闭停全部实例");

    // A 再来一条动作：ensure 把自己那台重新拉起来（同一个 instanceId），不拿 default 的
    const shot = await a.screenshot(640);
    assert.equal(shot.ok, true, shot.ok ? "" : shot.error);
    const reply = await a.guestCommandReply("cdp-status" as never, {});
    assert.equal(reply.ok, true);
    assert.equal(farm.registry.findBySession("session-a")?.state, "running");
    assert.deepEqual(lanes.get(aId)?.calls, ["screenshot:800", "screenshot:640", "guestCommandReply:cdp-status"]);
    assert.deepEqual(lanes.get(defaultId)?.calls, [], "default 那台没收到 A 的动作");
    assert.equal(
      farm.registry.findBySession(MICROSANDBOX_DEFAULT_SESSION_KEY)?.state,
      "stopped",
      "A 的动作不该把 default 也拉起来",
    );
    await runtime.dispose();
  });

  it("默认额度 = default + 两个会话：三台各归其位，第二个会话不再被 instance-limit 拒", async () => {
    const { farm, lanes } = fakeFarm({ maxInstances: SANDBOX_MAX_INSTANCES_DEFAULT });
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: farm,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    const shotA = await runtime.forSession("session-a").screenshot(640);
    const shotB = await runtime.forSession("session-b").screenshot(641);
    assert.equal(shotA.ok, true, shotA.ok ? "" : shotA.error);
    assert.equal(shotB.ok, true, shotB.ok ? "" : shotB.error);

    const ids = [
      instanceOf(farm, MICROSANDBOX_DEFAULT_SESSION_KEY),
      instanceOf(farm, "session-a"),
      instanceOf(farm, "session-b"),
    ];
    const [defaultId, aId, bId] = ids;
    assert.equal(ids.every((id) => id !== ""), true, "三台都要真建出来");
    assert.equal(new Set(ids).size, 3, "default / A / B 各一台，不共用");
    assert.deepEqual(lanes.get(aId ?? "")?.calls, ["screenshot:640"]);
    assert.deepEqual(lanes.get(bId ?? "")?.calls, ["screenshot:641"]);
    assert.notEqual(defaultId, aId);
    await runtime.dispose();
  });

  it("同一会话连续两次取车道：同一个实例、只启动一次（不多克隆）", async () => {
    const { farm, lanes, starts } = fakeFarm();
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: farm,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    await runtime.forSession("session-a").screenshot(640);
    await runtime.forSession("session-a").screenshot(641);
    assert.equal(lanes.size, 1, "只有一台实例");
    const aId = instanceOf(farm, "session-a");
    assert.equal(starts.get(aId), 1, "在跑就复用，不重复启动");
    assert.deepEqual(lanes.get(aId)?.calls, ["screenshot:640", "screenshot:641"]);
    await runtime.dispose();
  });

  it("崩溃重启（受管实例在 msb 里仍 Running）：runtime.status / runningBackend / stop / openViewer 都跟着它", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-runtime-restart-"));
    const registryFile = path.join(dir, "instances.json");
    const record = {
      instanceId: "msb-crash",
      sessionId: "session-a",
      msbName: "orbita-crash",
      hostPort: 52_901,
      viewerPort: 52_902,
      state: "running",
      createdAt: "2026-12-13T00:00:00.000Z",
      lastActive: "2026-12-13T00:00:00.000Z",
      templateId: "unknown",
    };
    writeFileSync(registryFile, JSON.stringify({ schema: 1, instances: [record] }), "utf8");
    const stops: number[] = [];
    const runner: MsbRunner = {
      async run(args: readonly string[]): Promise<MsbResult> {
        // msb 里这台仍然 Running（强杀不会让它退出）
        const stdout = args[0] === "list" ? JSON.stringify([{ name: record.msbName, status: "Running" }]) : "";
        return { ok: true, code: 0, stdout, stderr: "", timedOut: false, ms: 1 };
      },
    };
    const farm = new MicrosandboxFarm({
      registryFile,
      runner,
      diagnostics: createMicrosandboxDiagnostics({ file: path.join(dir, "diagnostics.jsonl"), log: () => undefined }),
      memory: () => ({ totalBytes: 64 * 1024 ** 3, availableBytes: 32 * 1024 ** 3 }),
      maxInstances: () => 4,
      log: () => undefined,
      probe: async () => ({
        ready: true,
        platform: "win32",
        whp: "enabled",
        msb: { present: true, path: "msb.exe", version: "0.8.5", sha256: "x", expectedVersion: "0.8.5", expectedSha256: "x" },
        template: { present: true, healthy: true, manifestPath: "manifest.json", snapshot: "s", bridgeVersion: "1", error: null },
        blockers: [],
      }),
      providerFor: ({ instanceId, ref }): FarmProvider => {
        const lane = createFakeLane(instanceId, { state: { state: "off" } });
        return {
          sandbox: lane,
          start: async (): Promise<ComputerUseStartResult> => {
            lane.state = { state: "running", startedAt: 1, bridgeVersion: "fake", backend: "microsandbox" };
            return { ok: true };
          },
          stop: async (): Promise<ComputerUseStopResult> => {
            stops.push(1);
            lane.state = { state: "off" };
            return { ok: true };
          },
          destroy: async (): Promise<ComputerUseStopResult> => ({ ok: true }),
          status: () => lane.status(),
          openViewer: async () => ({ ok: true, url: "http://127.0.0.1:1/vnc.html", expiresAt: Date.now() + 30_000 }),
          dispose: () => undefined,
          adoptInstance: (instanceRef: MicrosandboxInstanceRef) => void instanceRef,
        };
      },
    });
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      microsandbox: farm,
      microsandboxEnabled: () => true,
      backend: () => "microsandbox",
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });

    // 重启事实：Registry 有一条受管记录，msb 里仍在跑
    assert.deepEqual(await runtime.instances().then((list) => list.instances.map((row) => row.state)), ["orphan"]);
    assert.equal(runtime.status().state, "running", "设置页主徽标不能报「未启动」");
    assert.equal(runtime.runningBackend(), "microsandbox");

    const viewer = await runtime.openViewer();
    assert.equal(viewer.ok, true, viewer.ok ? "" : viewer.error);

    assert.deepEqual(await runtime.stop(), { ok: true });
    assert.deepEqual(stops, [1], "主关闭要停掉那台受管实例");
    assert.equal(runtime.status().state, "off");
    assert.equal(runtime.runningBackend(), null);
    assert.equal((await farm.registry.list()).length, 1, "记录与磁盘保留");
    await runtime.dispose();
  });
});


/** 假 Windows 软件机 provider：只记动作，不碰真 client/tunnel */
function fakeWindowsProvider(options: { probe?: () => Promise<WindowsVmProbe> } = {}) {
  const calls: string[] = [];
  let state: SandboxState = "off";
  const listeners: Array<(status: SandboxStatus) => void> = [];
  const emit = (): void => {
    const current = provider.status();
    for (const listener of listeners) listener(current);
  };
  const provider: SandboxProvider & {
    probe(): Promise<WindowsVmProbe>;
    destroy(): Promise<WindowsVmOpResult>;
  } = {
    id: "windows-vm",
    capabilities: WINDOWS_VM_CAPABILITIES,
    status: (): SandboxStatus =>
      state === "running"
        ? { state: "running", startedAt: 1, bridgeVersion: "0.16.0", backend: "windows-vm" }
        : state === "error"
          ? { state: "error", message: "假错误", backend: "windows-vm" }
          : state === "off"
            ? { state: "off" }
            : state === "stopping"
              ? { state: "stopping" }
              : { state: "starting", startedAt: 1, backend: "windows-vm" },
    subscribeStatus(listener: (status: SandboxStatus) => void) {
      listeners.push(listener);
    },
    async start() {
      calls.push("start");
      state = "starting";
      emit();
      state = "running";
      emit();
      return { ok: true };
    },
    async stop() {
      calls.push("stop");
      state = "stopping";
      emit();
      state = "off";
      emit();
      return { ok: true };
    },
    desktopKey: () => COMPUTER_USE_DESKTOP_KEY,
    async screenshot() {
      return { ok: false, error: "fake" };
    },
    async windowShot() {
      return { ok: false, error: "fake" };
    },
    async listWindows() {
      return { ok: true, windows: [] };
    },
    async uiaList() {
      return { ok: false, error: "fake" };
    },
    async uiaAct() {
      return { ok: false, error: "fake" };
    },
    async guestCommand(): Promise<GuestCommandReply> {
      return { ok: true, resp: {} };
    },
    async guestCommandReply(): Promise<GuestCommandReply> {
      return { ok: true, resp: {} };
    },
    async guestShot(): Promise<GuestShotReply> {
      return { ok: true, resp: {}, jpeg: new Uint8Array([1]) };
    },
    dispose() {
      calls.push("dispose");
    },
    async probe() {
      return await (options.probe?.() ?? Promise.resolve(readyWindowsProbe()));
    },
    async destroy(): Promise<WindowsVmOpResult> {
      calls.push("destroy");
      state = "off";
      return { ok: true };
    },
  };
  return { provider, calls };
}

function readyWindowsProbe(): WindowsVmProbe {
  const probe = windowsVmProbeSkeleton("win32");
  probe.ready = true;
  return probe;
}

describe("运行时门面 · Windows 软件机（PR5）", () => {
  it("flag 关：不注册 provider，probe 回 feature-disabled，start 在停别的后端前拒绝", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const win = fakeWindowsProvider();
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "windows-vm",
      windowsVmEnabled: () => false,
      windowsVm: win.provider,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const probe = await runtime.windowsVmProbe();
    assert.equal(probe.ready, false);
    assert.ok(probe.blockers.some((blocker) => blocker.code === "feature-disabled"));
    assert.deepEqual(await runtime.windowsVmDestroy("orbita-windows"), {
      ok: false,
      code: "feature-disabled",
      facts: { env: "ORBITA_CU_WINDOWS_VM" },
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /ORBITA_CU_WINDOWS_VM/);
    assert.deepEqual(wsb.calls, [], "flag 关时不能先把正在跑的 wsb 停掉");
    assert.deepEqual(win.calls, [], "flag 关时不启动 windows-vm provider");
    assert.equal(runtime.runningBackend(), "wsb");
    await runtime.dispose();
  });

  it("flag 开但 probe 未过：start 在停别的后端前拒绝并回阻塞原因码", async () => {
    const wsb = fakeController("wsb", "running");
    const iso = fakeController("iso");
    const win = fakeWindowsProvider({
      probe: async () => {
        const probe = windowsVmProbeSkeleton("win32");
        probe.blockers.push({ code: "appsandbox-missing", facts: {} });
        return probe;
      },
    });
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "windows-vm",
      windowsVmEnabled: () => true,
      windowsVm: win.provider,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const started = await runtime.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /appsandbox-missing/);
    assert.deepEqual(wsb.calls, [], "探测未过不能先停正在跑的沙箱");
    assert.deepEqual(win.calls, []);
    assert.equal(runtime.runningBackend(), "wsb");
    await runtime.dispose();
  });

  it("flag 开 + probe 通过：注册并启动 windows-vm，状态/能力/租约/destroy 走门面", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const win = fakeWindowsProvider();
    const events: SandboxStatus[] = [];
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "windows-vm",
      windowsVmEnabled: () => true,
      windowsVm: win.provider,
      onStatus: (status) => events.push(status),
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    assert.deepEqual(await runtime.start(), { ok: true });
    assert.deepEqual(win.calls, ["start"]);
    assert.equal(runtime.runningBackend(), "windows-vm");
    assert.equal(runtime.status().state, "running");
    assert.equal(runtime.capabilities()?.desktopScope, "shared");
    assert.equal(await runtime.desktopKey("s1"), COMPUTER_USE_DESKTOP_KEY);
    assert.equal((await runtime.windowsVmProbe()).ready, true);
    assert.equal((await runtime.forSession("s1").screenshot()).ok, false, "按会话路由到 windows-vm provider");
    assert.deepEqual(await runtime.windowsVmDestroy("orbita-windows"), { ok: true });
    assert.ok(win.calls.includes("destroy"));
    assert.deepEqual(await runtime.stop(), { ok: true });
    assert.equal(runtime.runningBackend(), null);
    assert.ok(events.some((event) => event.state === "running" && event.backend === "windows-vm"));
    await runtime.dispose();
  });

  it("flag 开但没注入 windowsVm：probe 回 feature-disabled 且不构造真实 provider", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "windows-vm",
      windowsVmEnabled: () => true,
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const probe = await runtime.windowsVmProbe();
    assert.ok(probe.blockers.some((blocker) => blocker.code === "feature-disabled"));
    const started = await runtime.start();
    assert.equal(started.ok, false);
    await runtime.dispose();
  });
});

describe("运行时门面 · Windows 软件机自造 provider 不重复订阅状态", () => {
  it("构造时传 onStatus 后不再 subscribeStatus 一次：每次迁移只广播一遍", async () => {
    const wsb = fakeController("wsb");
    const iso = fakeController("iso");
    const events: SandboxStatus[] = [];
    const runtime = createComputerUseRuntime({
      wsb: { ...wsb.controller, probe: async () => probeResult() },
      isolation: iso.controller as unknown as IsolationSessionController,
      backend: () => "windows-vm",
      windowsVmEnabled: () => true,
      windowsVmDeps: {
        paths: {
          home: "C:\nonexistent\home",
          manifest: "C:\nonexistent\home\manifest.json",
          hostJson: "C:\nonexistent\host.json",
          sshExe: "C:\nonexistent\ssh.exe",
          sshKey: "C:\nonexistent\id",
          sshKnownHosts: "C:\nonexistent\known_hosts",
          bridgeExe: "C:\nonexistent\bridge.exe",
          bridgeVersionFile: "C:\nonexistent\bridge.version",
          appsandboxExe: "C:\nonexistent\AppSandbox.exe",
        },
        probe: async () => readyWindowsProbe(),
        log: () => undefined,
        sleep: async () => undefined,
      },
      onStatus: (status) => events.push(status),
      probeIsolation: async () => ({ available: true, reason: null, nodeVersion: "24.21.0", nodeOk: true }),
    });
    const result = await runtime.start();
    assert.equal(result.ok, false);
    assert.deepEqual(
      events.map((event) => event.state),
      ["starting", "error"],
      "每次迁移只能广播一遍（不能重复订阅 onStatus）",
    );
    await runtime.dispose();
  });
});
