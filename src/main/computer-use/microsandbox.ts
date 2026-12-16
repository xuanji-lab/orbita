/**
 * microsandbox（msb）后端：一台可创建/启动/停止/销毁的 Linux 桌面实例。
 *
 * 与 QEMU 后端的分工：这里不自己拼内核/镜像，模板是一份 msb snapshot（构建脚本
 * `scripts/microsandbox/build-template.mjs` 产出）；运行时只做 clone → 启动桌面栈 → 等 bridge。
 *
 * 能力声明与实现同源（provider.ts 的纪律）：
 *   gui / screenshot / realPointer  true   guest 里是 Xvfb + openbox + Chromium
 *   windows                        false  没有 PrintWindow 对等物；`/windows` 只用于列候选
 *   uia                            false  Linux 没有 Windows UIA
 *   cdp                            true   guest 内 Chromium 的 CDP，经 bridge `/cdp`
 *   sandboxFiles                   true   没有宿主映射目录，而是走 guest bridge 的 `/files/*`：
 *                                          宿主先把字节 PUT 进 guest 的会话根 `upload/`，再让
 *                                          guest 的 Chromium 读这个路径；下载反过来 GET 回宿主。
 *                                          两边都受会话根 realpath 前缀约束（逃逸 = 403）。
 *   evidence                       none   像素动作没有精确读回（回执一律 unverifiable）
 *   desktopScope                   per-session  每会话一台实例（PR3 工具按会话路由）：桌面、租约、
 *                                  像素焦点都跟着会话走
 *   snapshot                       none   模板快照不是「每实例快照」能力
 *
 * 红线：实例只按**自己记录的名字**停/删（`msb stop/remove <name>`），绝不按进程名杀，
 * 不碰用户桌面，不打印 secrets。
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve, win32 } from "node:path";
import {
  COMPUTER_USE_DESKTOP_KEY,
  computerUseGuestCommands,
  sessionDesktopKey,
  type ComputerUseBackend,
  type ComputerUseGuestCommand,
  type ComputerUseScreenshotResult,
  type ComputerUseStartResult,
  type ComputerUseStopResult,
  type ComputerUseUiaActResult,
  type ComputerUseUiaAction,
  type ComputerUseUiaListResult,
  type ComputerUseViewerResult,
  type ComputerUseWindowInfo,
  type ComputerUseWindowListResult,
  type ComputerUseWindowShotResult,
  type MicrosandboxProbe,
  type SandboxStatus,
} from "../../shared/computer-use.ts";
import { MicrosandboxBridgeClient } from "./microsandbox-bridge-client.ts";
import {
  createMsbRunner,
  microsandboxPaths,
  type MicrosandboxPaths,
  type MsbRunner,
} from "./microsandbox-msb.ts";
import { probeMicrosandbox } from "./microsandbox-probe.ts";
import { readTemplateManifest, type MicrosandboxTemplateManifest } from "./microsandbox-template.ts";
import { MicrosandboxViewerProxy } from "./microsandbox-viewer.ts";
import { cuTexts } from "./ui-language.ts";
import { sandboxNotRunningText, type SandboxCapabilities, type SandboxProvider } from "./provider.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";

/** guest 里 bridge 的固定端口（模板 start-desktop.sh 里监听这个） */
export const MICROSANDBOX_GUEST_BRIDGE_PORT = 15311;
/** guest 里 noVNC / websockify 的固定端口 */
export const MICROSANDBOX_GUEST_VIEWER_PORT = 6080;
/** guest 里的会话根（模板 setup 脚本建的；`/files/*` 与 upload/download 都落在这下面） */
export const MICROSANDBOX_GUEST_SESSION_ROOT = "/workspace/session";
/** guest 桥启动时把随机 token 写在这里；宿主用 `msb exec cat` 读它 */
export const MICROSANDBOX_BRIDGE_TOKEN_PATH = "/tmp/orbita-run/bridge.token";

export const MICROSANDBOX_CAPABILITIES: SandboxCapabilities = {
  gui: true,
  realPointer: true,
  screenshot: true,
  windows: false,
  uia: false,
  evidence: "none",
  cdp: true,
  sandboxFiles: true,
  desktopScope: "per-session",
  snapshot: "none",
};

/** provider 实际用到的 bridge 方法（单测注入假 client，不依赖 HTTP） */
export type MicrosandboxBridge = Pick<
  MicrosandboxBridgeClient,
  "health" | "screenshot" | "input" | "windows" | "cdp" | "filesGet" | "filesPut" | "exec"
>;

export interface MicrosandboxInstanceRef {
  name: string;
  bridgePort: number;
  viewerPort: number;
}

export interface MicrosandboxProviderDeps {
  paths?: MicrosandboxPaths;
  runner?: MsbRunner;
  /** 启动前的复核（缺省走真探测；单测注入 ready / 不 ready 的回执） */
  probe?: () => Promise<MicrosandboxProbe>;
  /** 测试注入：按宿主端口 + guest 桥 token 造 bridge 客户端 */
  bridgeFor?: (port: number, token: string) => MicrosandboxBridge;
  viewerFor?: (guestPort: number) => MicrosandboxViewerProxy;
  readManifest?: (file: string) => ReturnType<typeof readTemplateManifest>;
  onStatus?: (status: SandboxStatus) => void;
  /** 实例名生成（缺省 `orbita-<12 hex>`）；测试固定名字 */
  instanceName?: () => string;
  /** 宿主空闲端口（缺省 listen 0） */
  pickPort?: () => Promise<number>;
  /** 启动等 bridge 的上限（缺省 90s；测试可缩短） */
  readyTimeoutMs?: number;
  /** 读 guest 桥 token 的上限（缺省 20s；测试可缩短） */
  bridgeTokenTimeoutMs?: number;
  /** 等第一张可用截图（含重试）的上限（缺省 45s；测试可缩短） */
  shotTimeoutMs?: number;
  /** 第一张截图失败/全黑时的重试间隔（缺省 500ms；测试可缩短） */
  shotRetryDelayMs?: number;
  /** 启动失败时是否删除实例（缺省 true；测试可关掉以检查清理调用） */
  removeOnStartFailure?: boolean;
  memMiB?: number;
  smp?: number;
  /**
   * 固定的实例身份（PR2 的 Farm 预先分配名字与宿主端口后传进来；不传就自己生成）。
   * 为什么要从外面给：名字与端口要先写进 Registry 再创建——崩在两者之间时，
   * 下一次启动才能按名字对账，而不是再建一台。
   */
  instance?: MicrosandboxInstanceRef;
}

interface RunningInstance {
  ref: MicrosandboxInstanceRef;
  /** 创建时用的模板；接管来的实例是 null（下次 start 会现读 manifest） */
  manifest: MicrosandboxTemplateManifest | null;
}

export class MicrosandboxSandboxProvider implements SandboxProvider {
  readonly id: ComputerUseBackend = "microsandbox";
  readonly capabilities: SandboxCapabilities = MICROSANDBOX_CAPABILITIES;

  readonly #paths: MicrosandboxPaths;
  readonly #runner: MsbRunner;
  readonly #deps: MicrosandboxProviderDeps;
  #state: SandboxStatus = { state: "off" };
  #instance: RunningInstance | null = null;
  #bridge: MicrosandboxBridge | null = null;
  #viewer: MicrosandboxViewerProxy | null = null;
  #screen: { width: number; height: number } | null = null;
  /** 接管的实例本来就在跑：下一次 start 不重跑 start-desktop（会起第二套 Xvfb），先重连 */
  #adoptedRunning = false;
  #version = "unknown";
  readonly #listeners: Array<(status: SandboxStatus) => void> = [];

  constructor(deps: MicrosandboxProviderDeps = {}) {
    this.#deps = deps;
    this.#paths = deps.paths ?? microsandboxPaths();
    this.#runner = deps.runner ?? createMsbRunner({ msbPath: this.#paths.msb, home: this.#paths.home });
    if (deps.onStatus !== undefined) this.#listeners.push(deps.onStatus);
  }

  status(): SandboxStatus {
    return this.#state;
  }

  subscribeStatus(listener: (status: SandboxStatus) => void): void {
    this.#listeners.push(listener);
  }

  #setState(next: SandboxStatus): void {
    this.#state = next;
    for (const listener of this.#listeners) listener(next);
  }

  /** 只读探测：设置页与启动前都能问，不会创建目录 / 下载 / 起实例 */
  async probe(): Promise<MicrosandboxProbe> {
    return probeMicrosandbox({ paths: this.#paths, runner: this.#runner });
  }

  /**
   * 从模板创建一台**停止态**实例（不启动桌面栈）。start() 会先用它。
   * 失败时把可能半创建的实例 remove --force 掉——留下半台实例既占磁盘又让下一次启动撞名。
   */
  async createFromTemplate(): Promise<MicrosandboxInstanceRef> {
    const manifest = this.#manifest();
    const fixed = this.#deps.instance;
    const bridgePort = fixed?.bridgePort ?? (await this.#pickPort());
    let viewerPort = fixed?.viewerPort ?? (await this.#pickPort());
    // 两次 listen(0) 可能拿回同一个临时端口；两个 hostfwd 不能撞。
    while (viewerPort === bridgePort) viewerPort = await this.#pickPort();
    const name = fixed?.name ?? (this.#deps.instanceName ?? defaultInstanceName)();
    const created = await this.#runner.run(
      [
        "create",
        "-n",
        name,
        "--from-snapshot",
        manifest.snapshot,
        "-c",
        String(this.#deps.smp ?? 2),
        "-m",
        `${this.#deps.memMiB ?? 1536}M`,
        "--root-disk",
        "8G",
        "-p",
        `127.0.0.1:${bridgePort}:${MICROSANDBOX_GUEST_BRIDGE_PORT}`,
        "-p",
        `127.0.0.1:${viewerPort}:${MICROSANDBOX_GUEST_VIEWER_PORT}`,
      ],
      { timeoutMs: 120_000 },
    );
    if (!created.ok) {
      await this.#runner.run(["remove", "--force", name], { timeoutMs: 60_000 }).catch(() => undefined);
      throw new Error(microsandboxError("create", created.stderr || created.stdout));
    }
    return { name, bridgePort, viewerPort };
  }

  async start(): Promise<ComputerUseStartResult> {
    if (this.#state.state === "running") return { ok: true };
    if (this.#state.state === "starting") return { ok: false, error: cuTexts().msbStarting };
    /**
     * 启动前复核探测（WHP / msb 版本与哈希 / 模板 / 快照组）。设置页在探测没通过时已经把
     * 「启动」置灰，但环境可能在两次点击之间变了，而且 settings.json 可以被手写成这一档：
     * 真走到这里就回原因码，而不是把 msb 的一屏原文丢给用户。
     */
    const probe = await (this.#deps.probe ?? (() => this.probe()))();
    if (!probe.ready) {
      const codes = probe.blockers.map((blocker) => blocker.code).join(" / ");
      return { ok: false, error: cuTexts().msbNotReady(codes) };
    }
    const manifest = (() => {
      try {
        return this.#manifest();
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : String(cause);
        this.#setState({ state: "error", message, backend: "microsandbox" });
        return null;
      }
    })();
    if (manifest === null) {
      return {
        ok: false,
        error: this.#state.state === "error" ? this.#state.message : cuTexts().msbTemplateUnavailable,
      };
    }

    this.#setState({ state: "starting", startedAt: Date.now(), backend: "microsandbox" });
    let ref: MicrosandboxInstanceRef | null = this.#instance?.ref ?? null;
    /** 本轮 start 是否**刚克隆**了这台实例：只有它能自清理 remove，已存在的只停不删 */
    let createdThisAttempt = false;
    try {
      if (ref === null) {
        ref = await this.createFromTemplate();
        createdThisAttempt = true;
        this.#instance = { ref, manifest };
        const boot = await this.#runner.run(
          ["exec", ref.name, "--", "/bin/sh", "-c", "/opt/orbita/start-desktop.sh"],
          { timeoutMs: 120_000 },
        );
        if (!boot.ok) throw new Error(microsandboxError("start-desktop", boot.stderr || boot.stdout));
      } else if (this.#adoptedRunning) {
        /**
         * 接管一台**本来就在跑**的实例（应用崩溃 / 重启后的孤儿 adopt）：
         * 桌面栈与 guest 桥都已经在跑，再执行一次 start-desktop 会起第二套 Xvfb。
         * 先拿现成的 token 试一次 health；桥不通（比如上轮桌面栈自己挂了）才补启动脚本。
         */
        this.#adoptedRunning = false;
        const incumbent = await this.#existingBridge(ref);
        if (incumbent !== null) this.#bridge = incumbent;
        else await this.#bootDesktop(ref);
      } else {
        const started = await this.#runner.run(["start", ref.name], { timeoutMs: 120_000 });
        if (!started.ok) throw new Error(microsandboxError("start", started.stderr || started.stdout));
        await this.#bootDesktop(ref);
      }
      // 桥每次启动现生成 token；先读到它，health 才过得去（旧模板不写 token = 如实拒绝）。
      const token = await this.#readBridgeToken(ref.name);
      this.#bridge = (
        this.#deps.bridgeFor ??
        ((port: number, bridgeToken: string) => new MicrosandboxBridgeClient({ port, token: bridgeToken }))
      )(ref.bridgePort, token);
      await this.#waitForBridge();
      this.#screen = await this.#waitForFirstShot();
      this.#setState({
        state: "running",
        startedAt: Date.now(),
        bridgeVersion: this.#version,
        backend: "microsandbox",
      });
      return { ok: true };
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause);
      console.warn(`[computer-use] microsandbox 启动失败：${message}`);
      if (ref !== null) {
        /**
         * 自清理只针对**本轮 start 刚克隆的半成品**；已存在的实例（接管 / stop 后恢复）是
         * 用户的数据，失败时只停并保留磁盘，绝不 remove（真机曾把 stopped 实例连同磁盘删掉）。
         * 不是本轮创建的失败也保留 `#instance`：直接重试还复用这台，不会再克隆一台。
         */
        if (createdThisAttempt && this.#deps.removeOnStartFailure !== false) {
          await this.#destroyInstance(ref.name).catch(() => undefined);
          this.#instance = null;
        } else {
          await this.#stopInstance(ref).catch(() => undefined);
        }
      }
      this.#bridge = null;
      this.#screen = null;
      this.#setState({ state: "error", message, backend: "microsandbox" });
      return { ok: false, error: message };
    }
  }

  /**
   * 接管一台已经存在的实例（崩溃恢复 / 孤儿 adopt）。
   * `running` 表示调用方已经从 `msb list` 读到它正在跑：下一次 start() 不重新 clone，
   * 也不重跑 start-desktop（那会起第二套 Xvfb），只重连 guest 桥；桥不通时再补一次启动脚本。
   */
  adoptInstance(ref: MicrosandboxInstanceRef, options: { running: boolean } = { running: false }): void {
    this.#instance = { ref, manifest: null };
    this.#adoptedRunning = options.running;
  }

  async stop(): Promise<ComputerUseStopResult> {
    const instance = this.#instance;
    if (instance === null) {
      this.#setState({ state: "off" });
      return { ok: true };
    }
    this.#setState({ state: "stopping" });
    try {
      await this.#stopInstance(instance.ref);
      this.#closeViewer();
      this.#bridge = null;
      this.#screen = null;
      this.#setState({ state: "off" });
      return { ok: true };
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.#setState({ state: "error", message, backend: "microsandbox" });
      return { ok: false, error: message };
    }
  }

  /** 销毁：停 + remove。设置页的「销毁」与启动失败自清都走它。 */
  async destroy(): Promise<ComputerUseStopResult> {
    const instance = this.#instance;
    this.#instance = null;
    this.#bridge = null;
    this.#screen = null;
    this.#closeViewer();
    if (instance === null) {
      this.#setState({ state: "off" });
      return { ok: true };
    }
    this.#setState({ state: "stopping" });
    try {
      await this.#destroyInstance(instance.ref.name);
      this.#setState({ state: "off" });
      return { ok: true };
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.#setState({ state: "error", message, backend: "microsandbox" });
      return { ok: false, error: message };
    }
  }

  desktopKey(sessionId: string): string {
    return this.capabilities.desktopScope === "shared" ? COMPUTER_USE_DESKTOP_KEY : sessionDesktopKey(sessionId);
  }

  async screenshot(maxWidth?: number): Promise<ComputerUseScreenshotResult> {
    const bridge = this.#bridge;
    if (bridge === null || this.#state.state !== "running") return { ok: false, error: sandboxNotRunningText() };
    const reply = await bridge.screenshot(maxWidth);
    if (!reply.ok) return { ok: false, error: reply.error };
    const png = reply.body["png_b64"];
    const width = intField(reply.body["width"]);
    const height = intField(reply.body["height"]);
    /**
     * 运行期全黑也要明说（验收报告 LOW-3）：桌面上什么都没渲染时，图会静默进模型上下文，
     * 模型只会以为自己看不清。启动守卫已用同一个阈值，这里只是把同一判断带到每一次截图。
     */
    const mean = numberField(reply.body["mean_luma"]);
    const ratio = numberField(reply.body["nonblack_ratio"]);
    if (mean !== null && ratio !== null && (mean <= 8 || ratio <= 0.01)) {
      return { ok: false, error: cuTexts().msbShotBlack(String(mean), String(ratio)) };
    }
    if (typeof png !== "string" || png === "" || width === null || height === null) {
      return { ok: false, error: cuTexts().msbShotPngShape };
    }
    const native = this.#screen ?? { width, height };
    return {
      ok: true,
      jpegBase64: png,
      mime: "image/png",
      width,
      height,
      nativeWidth: intField(reply.body["nativeWidth"]) ?? native.width,
      nativeHeight: intField(reply.body["nativeHeight"]) ?? native.height,
      takenAt: Date.now(),
    };
  }

  async windowShot(): Promise<ComputerUseWindowShotResult> {
    return {
      ok: false,
      error: cuTexts().msbRefuseWindowShot,
    };
  }

  async listWindows(): Promise<ComputerUseWindowListResult> {
    const bridge = this.#bridge;
    if (bridge === null || this.#state.state !== "running") return { ok: false, error: sandboxNotRunningText() };
    const reply = await bridge.windows();
    if (!reply.ok) return { ok: false, error: reply.error };
    const raw = reply.body["windows"];
    const windows: ComputerUseWindowInfo[] = [];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item === null || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const id = intField(record["id"]);
        if (id === null) continue;
        windows.push({
          hwnd: id,
          title: typeof record["title"] === "string" ? record["title"] : "",
          process: typeof record["process"] === "string" ? record["process"] : "",
          className: typeof record["class"] === "string" ? record["class"] : "",
          x: intField(record["x"]) ?? 0,
          y: intField(record["y"]) ?? 0,
          w: intField(record["w"]) ?? 0,
          h: intField(record["h"]) ?? 0,
          minimized: record["minimized"] === true,
          visible: record["visible"] !== false,
        });
      }
    }
    return { ok: true, windows };
  }

  async uiaList(): Promise<ComputerUseUiaListResult> {
    return { ok: false, error: cuTexts().msbRefuseUia };
  }

  async uiaAct(_options: { perform: ComputerUseUiaAction }): Promise<ComputerUseUiaActResult> {
    return { ok: false, error: cuTexts().msbRefuseUia };
  }

  async guestCommand(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply> {
    return this.guestCommandReply(command, fields);
  }

  async guestCommandReply(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown>,
  ): Promise<GuestCommandReply> {
    const bridge = this.#bridge;
    if (bridge === null || this.#state.state !== "running") return { ok: false, error: sandboxNotRunningText() };

    switch (command) {
      // upload/download 不走 guest bridge 的 cdp-upload，而是先在宿主把字节搬进/搬出会话根：
      // 微 VM 里没有宿主映射目录，`/files/*` 是两边唯一共用的一块地方。
      case computerUseGuestCommands.cdpUpload:
        return this.#uploadFile(fields);
      case computerUseGuestCommands.cdpDownload:
        return this.#downloadFiles(fields);
      case computerUseGuestCommands.ping: {
        const reply = await bridge.health();
        return reply.ok ? { ok: true, resp: reply.body } : { ok: false, error: reply.error };
      }
      case computerUseGuestCommands.screenshot: {
        const reply = await bridge.screenshot();
        if (!reply.ok) return { ok: false, error: reply.error };
        return {
          ok: true,
          resp: {
            width: reply.body["width"],
            height: reply.body["height"],
            mean: reply.body["mean_luma"],
            blackRatio: 1 - (numberField(reply.body["nonblack_ratio"]) ?? 0),
          },
        };
      }
      case computerUseGuestCommands.winList: {
        const list = await this.listWindows();
        return list.ok ? { ok: true, resp: { windows: list.windows } } : { ok: false, error: list.error };
      }
      case computerUseGuestCommands.click: {
        const x = intField(fields["x"]);
        const y = intField(fields["y"]);
        if (x === null || y === null) return { ok: false, error: cuTexts().msbClickMissing };
        const reply = await bridge.input({
          action: fields["double"] === true ? "dblclick" : "click",
          x,
          y,
          button: fields["button"] === "right" ? 3 : fields["button"] === "middle" ? 2 : 1,
        });
        if (!reply.ok) return { ok: false, error: reply.error };
        // 桥回执里的 cursor 只是「命令后光标在哪」，不是「点击生效了」——按 unverifiable 报。
        return { ok: true, resp: { ...reply.body, delivery: "unverifiable" } };
      }
      case computerUseGuestCommands.type: {
        const text = typeof fields["text"] === "string" ? fields["text"] : "";
        if (text === "") return { ok: false, error: cuTexts().msbTypeEmpty };
        const reply = await bridge.input({ action: "type", text });
        if (!reply.ok) return { ok: false, error: reply.error };
        return { ok: true, resp: { ...reply.body, delivery: "unverifiable" } };
      }
      case computerUseGuestCommands.key: {
        const key = typeof fields["key"] === "string" ? fields["key"] : "";
        if (key === "") return { ok: false, error: cuTexts().msbKeyEmpty };
        const reply = await bridge.input({ action: "key", key });
        if (!reply.ok) return { ok: false, error: reply.error };
        return { ok: true, resp: { ...reply.body, delivery: "unverifiable" } };
      }
      case computerUseGuestCommands.scroll: {
        const x = intField(fields["x"]);
        const y = intField(fields["y"]);
        const deltaY = intField(fields["deltaY"]);
        if (x === null || y === null || deltaY === null) return { ok: false, error: cuTexts().msbScrollMissing };
        const reply = await bridge.input({ action: "scroll", x, y, deltaY, clicks: Math.abs(deltaY) });
        if (!reply.ok) return { ok: false, error: reply.error };
        return { ok: true, resp: { ...reply.body, delivery: "unverifiable" } };
      }
      case computerUseGuestCommands.winShot:
      case computerUseGuestCommands.uiaList:
      case computerUseGuestCommands.uiaAct: {
        return { ok: false, error: cuTexts().msbRefuseLane };
      }
      case computerUseGuestCommands.kill: {
        const pid = intField(fields["pid"]);
        if (pid === null || pid <= 0) return { ok: false, error: cuTexts().msbKillPid };
        const reply = await bridge.exec({ argv: ["/bin/sh", "-c", `kill -TERM ${pid}`], timeoutMs: 10_000 });
        return reply.ok ? { ok: true, resp: reply.body } : { ok: false, error: reply.error };
      }
      case computerUseGuestCommands.shutdown: {
        // 宿主的 stop 走 msb stop；这里不假装能优雅关机。
        return { ok: false, error: cuTexts().msbShutdownRefused };
      }
      default: {
        if (command.startsWith("cdp-")) {
          const reply = await bridge.cdp(command, fields);
          return reply.ok ? { ok: true, resp: reply.body } : { ok: false, error: reply.error };
        }
        return { ok: false, error: cuTexts().msbUnknownCommand(command) };
      }
    }
  }

  /**
   * `sandbox_upload`：宿主暂存的字节 → guest 会话根 `upload/<name>` → guest 的 Chromium 读它。
   * `hostPath` 由 cdp 层给出（它刚刚把模型的文件拷进暂存目录）；guest 路径里的文件名只取
   * 末段，带 `..` 的直接拒。
   */
  async #uploadFile(fields: Record<string, unknown>): Promise<GuestCommandReply> {
    const bridge = this.#bridge;
    if (bridge === null) return { ok: false, error: cuTexts().msbBridgeMissing };
    const hostPath = typeof fields["hostPath"] === "string" ? fields["hostPath"] : "";
    if (hostPath === "") return { ok: false, error: cuTexts().msbUploadHostPath };
    const name = win32.basename(hostPath.replaceAll("/", "\\"));
    if (name === "" || name === "." || name === ".." || name.includes("..")) {
      return { ok: false, error: cuTexts().msbUploadPathEscape(hostPath) };
    }
    let data: Buffer;
    try {
      data = await readFile(hostPath);
    } catch (cause: unknown) {
      return { ok: false, error: cuTexts().msbUploadReadFailed(hostPath, errorMessage(cause)) };
    }
    const relative = `upload/${name}`;
    const pushed = await bridge.filesPut(relative, data);
    if (!pushed.ok) return { ok: false, error: cuTexts().msbUploadPushFailed(pushed.error) };
    const reply = await bridge.cdp(
      computerUseGuestCommands.cdpUpload,
      {
        selector: fields["selector"],
        path: `${MICROSANDBOX_GUEST_SESSION_ROOT}/${relative}`,
        // **session 必须透传**：不漏的话桥回落到 `default`，打到模板自启的 9222 浏览器
        // （about:blank），页面里明明有 #file 也回 selector not found（验收报告 F1）。
        ...sessionField(fields),
      },
      30_000,
    );
    return reply.ok ? { ok: true, resp: reply.body } : { ok: false, error: reply.error };
  }

  /**
   * `sandbox_download`：guest 的 Chromium 把文件落到会话根 `downloads/<label>/`，guest 桥回
   * 文件名；宿主逐个 GET 回 `hostDir`（cdp 层已经把目录建好，回执里给模型看的就是它）。
   */
  async #downloadFiles(fields: Record<string, unknown>): Promise<GuestCommandReply> {
    const bridge = this.#bridge;
    if (bridge === null) return { ok: false, error: cuTexts().msbBridgeMissing };
    const hostDir = typeof fields["hostDir"] === "string" ? fields["hostDir"] : "";
    const guestDir = typeof fields["dir"] === "string" ? fields["dir"] : "";
    const label = win32.basename(guestDir.replaceAll("/", "\\"));
    if (
      hostDir === "" ||
      !/^[A-Za-z0-9._-]{1,40}$/.test(label) ||
      label === "." ||
      label === ".." ||
      label.includes("..")
    ) {
      return { ok: false, error: cuTexts().msbDownloadDirMissing };
    }
    const reply = await bridge.cdp(
      computerUseGuestCommands.cdpDownload,
      {
        selector: fields["selector"],
        dir: `${MICROSANDBOX_GUEST_SESSION_ROOT}/downloads/${label}`,
        // guest 的等待上限；宿主的 45 s 必须比它长，否则先超时、看不到「等到没等到」的回执
        timeoutMs: 30_000,
        ...sessionField(fields),
      },
      45_000,
    );
    if (!reply.ok) return { ok: false, error: reply.error };
    const raw = reply.body["files"];
    const names = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
    // files:[] 是「什么也没下到」的事实，不是成功；以前这里会回 ok:true + 空列表。
    if (names.length === 0) {
      const waited = typeof reply.body["waitedMs"] === "number" ? reply.body["waitedMs"] : 30_000;
      return { ok: false, error: cuTexts().msbDownloadNoFiles(guestDir, waited) };
    }
    const saved: string[] = [];
    let firstError: string | null = null;
    const destRoot = resolve(hostDir);
    for (const candidate of names) {
      const name = win32.basename(candidate.replaceAll("/", "\\"));
      if (name === "" || name === "." || name === ".." || name.includes("..")) continue;
      // 名字过滤之后还要验证**最终路径**：文件名里的分隔符/怪字符不能让落点跑出目标目录。
      const dest = resolve(destRoot, name);
      if (dirname(dest) !== destRoot) continue;
      const fetched = await bridge.filesGet(`downloads/${label}/${name}`);
      if (!fetched.ok) {
        firstError ??= cuTexts().msbDownloadFetchFailed(name, fetched.error);
        continue;
      }
      try {
        await mkdir(destRoot, { recursive: true });
        await writeFile(dest, fetched.body);
        saved.push(name);
      } catch (cause: unknown) {
        firstError ??= cuTexts().msbDownloadFetchFailed(name, errorMessage(cause));
      }
    }
    if (saved.length === 0) {
      return { ok: false, error: firstError ?? cuTexts().msbDownloadNoFiles(guestDir, 0) };
    }
    return { ok: true, resp: { ...reply.body, files: saved } };
  }

  /**
   * 页面截图（cdp-shot）。**fields 必须原样转给桥**（PR3 修）：cdp-shot 靠 `session` 决定
   * 拍哪个会话的标签页、`maxWidth` 决定缩放——以前这里只传 `{}`，于是漏掉 session、桥回落到
   * 默认页（about:blank），截图永远是一张空白页。segmentation：车道方法签名本来就有 fields。
   */
  async guestShot(
    command: ComputerUseGuestCommand,
    fields: Record<string, unknown> = {},
  ): Promise<GuestShotReply> {
    const bridge = this.#bridge;
    if (bridge === null || this.#state.state !== "running") return { ok: false, error: sandboxNotRunningText() };
    if (command !== computerUseGuestCommands.cdpShot) {
      return { ok: false, error: cuTexts().msbGuestShotCommand };
    }
    const reply = await bridge.cdp(command, fields);
    if (!reply.ok) return { ok: false, error: reply.error };
    const b64 = reply.body["jpeg_b64"] ?? reply.body["png_b64"];
    if (typeof b64 !== "string" || b64 === "") return { ok: false, error: cuTexts().msbGuestShotBytes };
    const { jpeg_b64: _jpeg, png_b64: _png, ...rest } = reply.body;
    void _jpeg;
    void _png;
    return { ok: true, jpeg: Buffer.from(b64, "base64"), resp: rest };
  }

  /**
   * Viewer：宿主侧一次性 ticket + 回环代理 → `msb -p` 转发 → guest 的 noVNC。
   * 没有在跑就明确拒绝；代理只在 running 且实例在时创建。
   */
  async openViewer(): Promise<ComputerUseViewerResult> {
    const instance = this.#instance;
    if (instance === null || this.#state.state !== "running") {
      return { ok: false, error: cuTexts().msbViewerNotRunning };
    }
    try {
      if (this.#viewer === null) {
        const viewer = (this.#deps.viewerFor ?? ((port: number) => new MicrosandboxViewerProxy({ guestPort: port })))(
          instance.ref.viewerPort,
        );
        this.#viewer = viewer;
      }
      const issued = await this.#viewer.issue();
      return { ok: true, url: issued.url, expiresAt: issued.expiresAt };
    } catch (cause: unknown) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async dispose(): Promise<void> {
    await this.stop().catch(() => undefined);
  }

  // ── internals ───────────────────────────────────────────────

  #manifest(): MicrosandboxTemplateManifest {
    const read = (this.#deps.readManifest ?? readTemplateManifest)(this.#paths.templateManifest);
    if (!read.ok) {
      const hint =
        read.error === "missing"
          ? cuTexts().msbTemplateMissing(read.detail)
          : cuTexts().msbTemplateCorrupt(read.detail);
      throw new Error(hint);
    }
    if (read.manifest.health.status !== "passed") {
      throw new Error(cuTexts().msbTemplateUnhealthy(read.manifest.health.status, read.manifest.health.detail ?? ""));
    }
    return read.manifest;
  }

  async #readBridgeToken(name: string): Promise<string> {
    const deadline = Date.now() + (this.#deps.bridgeTokenTimeoutMs ?? 20_000);
    let lastError = "";
    while (Date.now() < deadline) {
      const read = await this.#runner.run(
        ["exec", name, "--", "/bin/sh", "-c", `cat ${MICROSANDBOX_BRIDGE_TOKEN_PATH}`],
        { timeoutMs: 15_000 },
      );
      const token = read.stdout.trim();
      if (read.ok && /^[A-Za-z0-9_-]{16,128}$/.test(token)) return token;
      lastError = (read.stderr || read.stdout).trim().slice(-300);
      await sleep(300);
    }
    throw new Error(cuTexts().msbBridgeTokenMissing(lastError));
  }

  /** 单次尝试读 guest 桥 token（不做等待）。读不到 = null，不抛 */
  async #tryReadBridgeToken(name: string): Promise<string | null> {
    const read = await this.#runner
      .run(["exec", name, "--", "/bin/sh", "-c", `cat ${MICROSANDBOX_BRIDGE_TOKEN_PATH}`], { timeoutMs: 15_000 })
      .catch(() => null);
    if (read === null || !read.ok) return null;
    const token = read.stdout.trim();
    return /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null;
  }

  /**
   * 接管一台本来就在跑的实例：拿现成 token 试一次 health。
   * 成功返回可用的 bridge；失败（没 token / 桥不通）返回 null，由调用方补启动脚本。
   */
  async #existingBridge(ref: MicrosandboxInstanceRef): Promise<MicrosandboxBridge | null> {
    const token = await this.#tryReadBridgeToken(ref.name);
    if (token === null) return null;
    const bridge = (
      this.#deps.bridgeFor ??
      ((port: number, bridgeToken: string) => new MicrosandboxBridgeClient({ port, token: bridgeToken }))
    )(ref.bridgePort, token);
    const health = await bridge.health().catch(() => null);
    if (health === null || !health.ok || health.body["ok"] !== true) return null;
    return bridge;
  }

  /** 在 guest 里起桌面栈（Xvfb/openbox/Chromium/x11vnc/bridge） */
  async #bootDesktop(ref: MicrosandboxInstanceRef): Promise<void> {
    const boot = await this.#runner.run(
      ["exec", ref.name, "--", "/bin/sh", "-c", "/opt/orbita/start-desktop.sh"],
      { timeoutMs: 120_000 },
    );
    if (!boot.ok) throw new Error(microsandboxError("start-desktop", boot.stderr || boot.stdout));
  }

  async #waitForBridge(): Promise<void> {
    const bridge = this.#bridge;
    if (bridge === null) throw new Error(cuTexts().msbBridgeMissing);
    const deadline = Date.now() + (this.#deps.readyTimeoutMs ?? 90_000);
    let lastError = cuTexts().msbBridgeNoReply;
    while (Date.now() < deadline) {
      const reply = await bridge.health();
      if (reply.ok && reply.body["ok"] === true) {
        const version = reply.body["bridge"];
        this.#version = typeof version === "string" ? version : "unknown";
        return;
      }
      lastError = reply.ok ? cuTexts().msbBridgeHealthNotOk : reply.error;
      await sleep(400);
    }
    throw new Error(cuTexts().msbBridgeNotReady(lastError));
  }

  /**
   * 等第一张可用截图（PR2 真机：stop→start 恢复时 Xvfb/maim 比 bridge health 慢半拍，
   * 偶发 `maim failed`）。截图失败 / 回执缺字段 / 全黑都做**有界重试**，
   * 超过 `shotTimeoutMs` 才判启动失败——不能第一次 maim 失败就把恢复判死。
   */
  async #waitForFirstShot(): Promise<{ width: number; height: number }> {
    const bridge = this.#bridge;
    if (bridge === null) throw new Error(cuTexts().msbBridgeMissing);
    const deadline = Date.now() + (this.#deps.shotTimeoutMs ?? 45_000);
    const retryDelayMs = Math.max(0, this.#deps.shotRetryDelayMs ?? 500);
    let lastError = cuTexts().msbShotFailed(cuTexts().msbBridgeNoReply);
    while (true) {
      const shot = await bridge.screenshot();
      if (shot.ok) {
        const width = intField(shot.body["width"]);
        const height = intField(shot.body["height"]);
        const ratio = numberField(shot.body["nonblack_ratio"]);
        const mean = numberField(shot.body["mean_luma"]);
        if (width === null || height === null || ratio === null || mean === null) {
          lastError = cuTexts().msbShotShape;
        } else if (mean <= 8 || ratio <= 0.01) {
          lastError = cuTexts().msbShotBlack(String(mean), String(ratio));
        } else {
          return { width, height };
        }
      } else {
        lastError = cuTexts().msbShotFailed(shot.error);
      }
      if (Date.now() >= deadline) throw new Error(lastError);
      await sleep(retryDelayMs);
    }
  }

  async #stopInstance(ref: MicrosandboxInstanceRef): Promise<void> {
    const stopped = await this.#runner.run(["stop", "--force", ref.name], { timeoutMs: 90_000 });
    if (!stopped.ok) throw new Error(microsandboxError("stop", stopped.stderr || stopped.stdout));
  }

  async #destroyInstance(name: string): Promise<void> {
    this.#closeViewer();
    const removed = await this.#runner.run(["remove", "--force", name], { timeoutMs: 90_000 });
    if (!removed.ok) throw new Error(microsandboxError("remove", removed.stderr || removed.stdout));
  }

  #closeViewer(): void {
    this.#viewer?.close();
    this.#viewer = null;
  }

  async #pickPort(): Promise<number> {
    if (this.#deps.pickPort !== undefined) return this.#deps.pickPort();
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        server.close(() => (port > 0 ? resolve(port) : reject(new Error(cuTexts().msbNoFreePort))));
      });
    });
  }
}

function defaultInstanceName(): string {
  return `orbita-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function intField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * 把上层带来的 `session` 原样透给桥（upload / download 不走 cdp.ts 的 `send()`，得自己带）。
 * 桥按它选会话的浏览器实例；缺省 = `default`（模板自启的那台），在 microsandbox 里永远不是本会话那台。
 */
function sessionField(fields: Record<string, unknown>): Record<string, unknown> {
  const session = fields["session"];
  return typeof session === "string" && session !== "" ? { session } : {};
}

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** msb 的错误原话可能很长；保留尾部（真正的失败原因通常在最后） */
function microsandboxError(step: string, detail: string): string {
  return cuTexts().msbStepFailed(step, detail.trim().slice(-1200));
}
