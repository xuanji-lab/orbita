/**
 * 车道面假件（单测专用）：一个结构上满足 `SandboxProvider` 的对象，只记录「谁收到了哪个
 * 动作」。PR3 要验的是**按会话路由到哪台实例**，不是像素真不真——所以它不做任何真实操作。
 *
 * 为什么单独一个文件而不是每个测试各写一份：farm / runtime 两处的断言要对得上同一套
 * 记录（`calls` 里写着动作名），各写一份迟早会有一份悄悄不同步。
 */
import type {
  ComputerUseGuestCommand,
  ComputerUseScreenshotResult,
  ComputerUseStartResult,
  ComputerUseStopResult,
  ComputerUseUiaActResult,
  ComputerUseUiaListResult,
  ComputerUseWindowListResult,
  ComputerUseWindowShotResult,
  SandboxStatus,
} from "../../shared/computer-use.ts";
import { sessionDesktopKey } from "../../shared/computer-use.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import type { SandboxCapabilities, SandboxProvider } from "./provider.ts";
import { MICROSANDBOX_CAPABILITIES } from "./microsandbox.ts";

export interface FakeLane extends SandboxProvider {
  /** 这台实例收到过的动作名（按发生顺序） */
  readonly calls: string[];
  /** 这个假件代表的会话名（断言「A 的动作只落在 A 那台」） */
  readonly name: string;
  state: SandboxStatus;
}

export function createFakeLane(
  name: string,
  options: { state?: SandboxStatus; capabilities?: SandboxCapabilities } = {},
): FakeLane {
  const calls: string[] = [];
  const lane: FakeLane = {
    id: "microsandbox",
    capabilities: options.capabilities ?? MICROSANDBOX_CAPABILITIES,
    name,
    calls,
    state: options.state ?? { state: "running", startedAt: 1, bridgeVersion: "fake", backend: "microsandbox" },
    status(): SandboxStatus {
      return lane.state;
    },
    async start(): Promise<ComputerUseStartResult> {
      calls.push("start");
      lane.state = { state: "running", startedAt: 1, bridgeVersion: "fake", backend: "microsandbox" };
      return { ok: true };
    },
    async stop(): Promise<ComputerUseStopResult> {
      calls.push("stop");
      lane.state = { state: "off" };
      return { ok: true };
    },
    desktopKey(sessionId: string): string {
      return sessionDesktopKey(sessionId);
    },
    async screenshot(maxWidth?: number): Promise<ComputerUseScreenshotResult> {
      calls.push(`screenshot:${maxWidth ?? ""}`);
      return { ok: true, jpegBase64: "AA==", width: 1, height: 1, nativeWidth: 1, nativeHeight: 1, takenAt: 1 };
    },
    async windowShot(): Promise<ComputerUseWindowShotResult> {
      calls.push("windowShot");
      return { ok: false, error: "fake" };
    },
    async listWindows(): Promise<ComputerUseWindowListResult> {
      calls.push("listWindows");
      return { ok: true, windows: [] };
    },
    async uiaList(): Promise<ComputerUseUiaListResult> {
      calls.push("uiaList");
      return { ok: false, error: "fake" };
    },
    async uiaAct(): Promise<ComputerUseUiaActResult> {
      calls.push("uiaAct");
      return { ok: false, error: "fake" };
    },
    async guestCommand(): Promise<GuestCommandReply> {
      calls.push("guestCommand");
      return { ok: true, resp: {} };
    },
    async guestCommandReply(command: ComputerUseGuestCommand): Promise<GuestCommandReply> {
      calls.push(`guestCommandReply:${command}`);
      return { ok: true, resp: { url: "", title: "", session: "fake" } };
    },
    async guestShot(): Promise<GuestShotReply> {
      calls.push("guestShot");
      return { ok: true, resp: {}, jpeg: new Uint8Array([1, 2, 3]) };
    },
    dispose(): void {
      calls.push("dispose");
    },
  };
  return lane;
}
