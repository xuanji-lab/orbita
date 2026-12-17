/**
 * PR1-3 / PR1-6：microsandbox provider 的生命周期、路由与失败自清理。
 * 不 spawn 真 msb、不起 VM：runner 与 bridge 都是假的；断言的是「命令怎么落」与「回执怎么报」。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computerUseGuestCommands,
  type MicrosandboxProbe,
  type SandboxState,
} from "../../shared/computer-use.ts";
import { MICROSANDBOX_BRIDGE_TOKEN_PATH, MicrosandboxSandboxProvider } from "./microsandbox.ts";
import type { MicrosandboxBridge } from "./microsandbox.ts";
import type { MicrosandboxPaths, MsbResult, MsbRunner } from "./microsandbox-msb.ts";
import type { TemplateReadResult } from "./microsandbox-template.ts";

interface Harness {
  provider: MicrosandboxSandboxProvider;
  calls: string[][];
  inputs: Record<string, unknown>[];
  cdpCalls: Array<{ command: string; fields: Record<string, unknown>; timeoutMs?: number }>;
  states: SandboxState[];
  /** 每次 bridge.screenshot 实际走到的模式（按序），用来断言重试次数 */
  shots: Array<"ok" | "fail" | "black">;
  /** 每次 bridge.screenshot 收到的 maxWidth（按序） */
  shotWidths: Array<number | undefined>;
}

const manifest: TemplateReadResult = {
  ok: true,
  raw: "{}",
  manifest: {
    schema: 1,
    template: "orbita-linux-desktop",
    snapshot: "orbita-linux-desktop",
    baseImage: "debian:bookworm-slim",
    baseDigest: "sha256:abc",
    packages: ["chromium=1"],
    bridgeVersion: "0.2.0-p1",
    msbVersion: "0.8.5",
    msbSha256: "x",
    libkrunfwSha256: "y",
    createdAt: "2026-12-12T00:00:00.000Z",
    health: { status: "passed", checkedAt: "2026-12-12T00:00:00.000Z" },
  },
};

const paths: MicrosandboxPaths = {
  root: "C:\\temp\\msb",
  home: "C:\\temp\\msb\\home",
  binDir: "C:\\temp\\msb\\bin",
  msb: "C:\\temp\\msb\\bin\\msb.exe",
  libkrunfw: "C:\\temp\\msb\\bin\\libkrunfw.dll",
  templatesDir: "C:\\temp\\msb\\home\\templates",
  templateManifest: "C:\\temp\\msb\\home\\templates\\orbita-linux-desktop\\manifest.json",
};

function ok(overrides: Partial<MsbResult> = {}): MsbResult {
  return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, ms: 1, ...overrides };
}

const readyProbe: MicrosandboxProbe = {
  ready: true,
  platform: "win32",
  whp: "enabled",
  msb: { present: true, path: paths.msb, version: "0.8.5", sha256: "x", expectedVersion: "0.8.5", expectedSha256: "x" },
  template: {
    present: true,
    healthy: true,
    manifestPath: paths.templateManifest,
    snapshot: "orbita-linux-desktop",
    bridgeVersion: "0.3.0-p1",
    error: null,
  },
  blockers: [],
};

const notReadyProbe: MicrosandboxProbe = {
  ...readyProbe,
  ready: false,
  template: { ...readyProbe.template, present: false, healthy: false, snapshot: null, bridgeVersion: null },
  blockers: [{ code: "template-missing", facts: { manifestPath: paths.templateManifest } }],
};

const TEST_TOKEN = "token-0123456789abcdef";

interface HarnessOptions {
  screenshotOk?: boolean;
  healthOk?: boolean;
  probe?: MicrosandboxProbe;
  /** 桥不在 guest 写 token（旧模板）：host 读 token 一直失败 */
  tokenMissing?: boolean;
  /**
   * 每次 bridge.screenshot 的行为（按序消费；用完后沿用最后一项，缺省按 screenshotOk）。
   * `fail` = guest 回 maim 失败；`black` = 全黑；`ok` = 可用桌面。
   */
  shotPlan?: Array<"ok" | "fail" | "black">;
  filesGet?: (relativePath: string) => { ok: true; status: number; body: Buffer } | { ok: false; status: number; error: string };
  cdpReply?: (command: string) => { ok: true; status: number; body: Record<string, unknown> } | { ok: false; status: number; error: string };
  /** 截图回执的几何（缺省 width/height 与 native 相同）；用于验「回图 / 物理屏两套尺寸」 */
  screenshotSize?: { width: number; height: number; nativeWidth?: number; nativeHeight?: number };
}

function harness(options: HarnessOptions = {}): Harness & { puts: Array<{ path: string; bytes: Buffer }> } {
  const calls: string[][] = [];
  const inputs: Record<string, unknown>[] = [];
  const cdpCalls: Array<{ command: string; fields: Record<string, unknown>; timeoutMs?: number }> = [];
  const puts: Array<{ path: string; bytes: Buffer }> = [];
  const states: SandboxState[] = [];
  const shots: Array<"ok" | "fail" | "black"> = [];
  const shotWidths: Array<number | undefined> = [];
  const nextShot = (): "ok" | "fail" | "black" => {
    const plan = options.shotPlan;
    if (plan === undefined || plan.length === 0) return options.screenshotOk === false ? "black" : "ok";
    const mode = plan[Math.min(shots.length, plan.length - 1)] ?? "ok";
    shots.push(mode);
    return mode;
  };
  const runner: MsbRunner = {
    async run(args) {
      calls.push([...args]);
      if (args[0] === "exec" && args.some((arg) => arg.includes(MICROSANDBOX_BRIDGE_TOKEN_PATH))) {
        return options.tokenMissing === true ? ok({ stdout: "", stderr: "missing" }) : ok({ stdout: `${TEST_TOKEN}\n` });
      }
      return ok();
    },
  };
  const bridge: MicrosandboxBridge = {
    async health() {
      return options.healthOk === false
        ? { ok: true, status: 200, body: { ok: false } }
        : { ok: true, status: 200, body: { ok: true, bridge: "0.2.0-p1" } };
    },
    async screenshot(maxWidth?: number) {
      shotWidths.push(maxWidth);
      const mode = nextShot();
      if (mode === "fail") return { ok: false, status: 503, error: "maim failed" };
      if (mode === "black") {
        return { ok: true, status: 200, body: { ok: true, width: 1280, height: 800, mean_luma: 1, nonblack_ratio: 0.001 } };
      }
      const size = options.screenshotSize ?? { width: 1280, height: 800 };
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          width: size.width,
          height: size.height,
          nativeWidth: size.nativeWidth ?? size.width,
          nativeHeight: size.nativeHeight ?? size.height,
          mean_luma: 216,
          nonblack_ratio: 0.88,
          png_b64: "iVBORw0KGgo=",
        },
      };
    },
    async input(body) {
      inputs.push(body);
      return { ok: true, status: 200, body: { ok: true, cursor: "1,2" } };
    },
    async windows() {
      return { ok: true, status: 200, body: { ok: true, windows: [{ id: 7, title: "probe", x: 0, y: 0, w: 100, h: 100 }] } };
    },
    async cdp(command, fields, timeoutMs) {
      cdpCalls.push({ command, fields, timeoutMs });
      if (options.cdpReply !== undefined) return options.cdpReply(command);
      if (command === "cdp-nav") return { ok: true, status: 200, body: { ok: true, url: "https://example.com", title: "Example" } };
      if (command === "cdp-shot") {
        return { ok: true, status: 200, body: { ok: true, jpeg_b64: "aGVsbG8=", width: 800, height: 600, nativeWidth: 800, nativeHeight: 600 } };
      }
      return { ok: true, status: 200, body: { ok: true, running: true } };
    },
    async filesGet(relativePath) {
      if (options.filesGet !== undefined) return options.filesGet(relativePath);
      return { ok: true, status: 200, body: Buffer.from("x") };
    },
    async filesPut(relativePath, data) {
      puts.push({ path: relativePath, bytes: Buffer.from(data) });
      return { ok: true, status: 200, body: { ok: true } };
    },
    async exec() {
      return { ok: true, status: 200, body: { ok: true } };
    },
  };
  const provider = new MicrosandboxSandboxProvider({
    paths,
    runner,
    probe: async () => options.probe ?? readyProbe,
    readManifest: () => manifest,
    bridgeFor: (_port, token) => {
      assert.equal(token, TEST_TOKEN);
      return bridge;
    },
    pickPort: (() => {
      let port = 50_001;
      return async () => port++;
    })(),
    instanceName: () => "orbita-test",
    readyTimeoutMs: 400,
    bridgeTokenTimeoutMs: 60,
    shotTimeoutMs: 400,
    shotRetryDelayMs: 5,
    onStatus: (status) => states.push(status.state),
  });
  return { provider, calls, inputs, cdpCalls, puts, states, shots, shotWidths };
}

describe("MicrosandboxSandboxProvider", () => {
  it("创建 → 启动 → 截图 → 停 → 再启动 → 销毁：只按实例名操作", async () => {
    const h = harness();
    const started = await h.provider.start();
    assert.equal(started.ok, true, started.ok ? "" : started.error);
    assert.equal(h.provider.status().state, "running");
    const create = h.calls.find((args) => args[0] === "create");
    assert.ok(create);
    assert.ok(create.includes("--from-snapshot"));
    assert.ok(create.includes("orbita-linux-desktop"));
    assert.ok(h.calls.some((args) => args[0] === "exec" && args.includes("/opt/orbita/start-desktop.sh")));
    assert.deepEqual(h.states, ["starting", "running"]);

    const shot = await h.provider.screenshot();
    assert.equal(shot.ok, true);
    if (shot.ok) {
      assert.equal(shot.mime, "image/png");
      assert.equal(shot.nativeWidth, 1280);
      assert.equal(shot.jpegBase64, "iVBORw0KGgo=");
    }

    const stop = await h.provider.stop();
    assert.equal(stop.ok, true);
    assert.equal(h.provider.status().state, "off");
    assert.ok(h.calls.some((args) => args[0] === "stop" && args.includes("--force") && args.includes("orbita-test")));

    const again = await h.provider.start();
    assert.equal(again.ok, true);
    assert.equal(h.calls.filter((args) => args[0] === "create").length, 1);
    assert.ok(h.calls.some((args) => args[0] === "start" && args.includes("orbita-test")));

    const destroyed = await h.provider.destroy();
    assert.equal(destroyed.ok, true);
    assert.ok(h.calls.some((args) => args[0] === "remove" && args.includes("--force") && args.includes("orbita-test")));
    assert.equal(h.provider.status().state, "off");
  });

  it("截图全黑 → 启动失败，并按实例名 remove --force 自清理", async () => {
    const h = harness({ screenshotOk: false });
    const started = await h.provider.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /全黑/);
    assert.equal(h.provider.status().state, "error");
    assert.ok(h.calls.some((args) => args[0] === "remove" && args.includes("--force") && args.includes("orbita-test")));
  });

  it("bridge 一直没就绪 → 超时失败并自清理", async () => {
    const h = harness({ healthOk: false });
    const started = await h.provider.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /guest 桥|bridge/);
    assert.ok(h.calls.some((args) => args[0] === "remove" && args.includes("--force")));
  });

  it("像素与 CDP 命令路由到 bridge：回执不把 rc=0 说成 confirmed", async () => {
    const h = harness();
    await h.provider.start();
    const click = await h.provider.guestCommand(computerUseGuestCommands.click, { x: 10, y: 20, button: "left" });
    assert.equal(click.ok, true);
    if (click.ok) assert.equal(click.resp["delivery"], "unverifiable");
    assert.deepEqual(h.inputs[0], { action: "click", x: 10, y: 20, button: 1 });

    const nav = await h.provider.guestCommandReply(computerUseGuestCommands.cdpNav, { url: "https://example.com" });
    assert.equal(nav.ok, true);
    assert.equal(h.cdpCalls[0]?.command, "cdp-nav");
    assert.equal(h.cdpCalls[0]?.fields["url"], "https://example.com");

    // PR3：页面截图的 session / maxWidth 必须原样到桥（漏 session 就拍成默认页 about:blank）
    const shot = await h.provider.guestShot(computerUseGuestCommands.cdpShot, { session: "s-1", maxWidth: 900 });
    assert.equal(shot.ok, true);
    if (shot.ok) assert.equal(shot.jpeg.toString(), "hello");
    assert.deepEqual(h.cdpCalls.at(-1), { command: "cdp-shot", fields: { session: "s-1", maxWidth: 900 }, timeoutMs: undefined });
  });

  it("整桌面截图：maxWidth 原样给 guest；回图尺寸与物理屏尺寸分开报；运行期全黑如实失败", async () => {
    const h = harness({
      screenshotSize: { width: 640, height: 400, nativeWidth: 1280, nativeHeight: 800 },
    });
    await h.provider.start();
    const shot = await h.provider.screenshot(640);
    assert.equal(h.shotWidths.at(-1), 640);
    assert.equal(shot.ok, true, shot.ok ? "" : shot.error);
    if (shot.ok) {
      // width/height 是模型看到的那张图；native 是沙箱物理屏（坐标换算靠它）
      assert.equal(shot.width, 640);
      assert.equal(shot.height, 400);
      assert.equal(shot.nativeWidth, 1280);
      assert.equal(shot.nativeHeight, 800);
    }

    const black = harness({ shotPlan: ["ok", "black"] });
    await black.provider.start();
    const dark = await black.provider.screenshot();
    assert.equal(dark.ok, false, "运行期全黑不能静默当普通图交给模型");
    if (!dark.ok) assert.match(dark.error, /全黑/);
  });

  it("没在跑时车道方法与 Viewer 都明确拒绝", async () => {
    const h = harness();
    const shot = await h.provider.screenshot();
    assert.equal(shot.ok, false);
    if (!shot.ok) assert.match(shot.error, /启动/);
    const viewer = await h.provider.openViewer();
    assert.equal(viewer.ok, false);
  });

  it("运行中打开 Viewer 得到一次性 URL；停止后代理关闭", async () => {
    const h = harness();
    await h.provider.start();
    const viewer = await h.provider.openViewer();
    assert.equal(viewer.ok, true);
    if (viewer.ok && "url" in viewer) assert.match(viewer.url, /^http:\/\/127\.0\.0\.1:\d+\/vnc\.html\?.*ticket=/);
    await h.provider.stop();
  });

  it("接管一台在跑的实例：不 create、不重跑 start-desktop，直接重连桥", async () => {
    const h = harness();
    h.provider.adoptInstance({ name: "orbita-adopted", bridgePort: 50_011, viewerPort: 50_012 }, { running: true });
    const started = await h.provider.start();
    assert.equal(started.ok, true, started.ok ? "" : started.error);
    assert.equal(h.calls.some((args) => args[0] === "create"), false);
    assert.equal(h.calls.some((args) => args[0] === "start"), false);
    assert.equal(
      h.calls.some((args) => args[0] === "exec" && args.some((arg) => arg.includes("start-desktop.sh"))),
      false,
      "桌面栈已经在跑，不能再起第二套",
    );
    assert.equal(h.provider.status().state, "running");
  });

  it("接管来的实例启动失败：只停，不自清理 remove（那是用户的数据）", async () => {
    const h = harness({ screenshotOk: false });
    h.provider.adoptInstance({ name: "orbita-adopted", bridgePort: 50_013, viewerPort: 50_014 }, { running: false });
    const started = await h.provider.start();
    assert.equal(started.ok, false);
    assert.equal(h.calls.some((args) => args[0] === "remove"), false);
    assert.ok(h.calls.some((args) => args[0] === "stop" && args.includes("orbita-adopted")));
  });

  it("首张截图 maim 失败 → 有界重试后成功，不判启动失败", async () => {
    const h = harness({ shotPlan: ["fail", "ok"] });
    const started = await h.provider.start();
    assert.equal(started.ok, true, started.ok ? "" : started.error);
    assert.deepEqual(h.shots, ["fail", "ok"], "第一次失败应当重试到第二次成功");
    assert.equal(h.calls.some((args) => args[0] === "remove"), false);
    assert.equal(h.provider.status().state, "running");
  });

  it("stop→start 恢复：首张截图一直失败 → 只 stop（保留磁盘），不 remove，也不重新克隆", async () => {
    const h = harness({ shotPlan: ["ok", "fail"] });
    const first = await h.provider.start();
    assert.equal(first.ok, true, first.ok ? "" : first.error);
    const stopped = await h.provider.stop();
    assert.equal(stopped.ok, true);
    const removesBefore = h.calls.filter((args) => args[0] === "remove").length;
    const again = await h.provider.start();
    assert.equal(again.ok, false);
    if (!again.ok) assert.match(again.error, /maim failed/);
    assert.equal(
      h.calls.filter((args) => args[0] === "remove").length,
      removesBefore,
      "已存在实例恢复失败只能 stop，绝不能 remove 掉保留磁盘的实例",
    );
    assert.equal(h.calls.filter((args) => args[0] === "create").length, 1, "恢复不该再克隆一台");
    assert.ok(h.calls.some((args) => args[0] === "stop" && args.includes("orbita-test")));
    assert.equal(h.provider.status().state, "error");
  });

  it("探测没通过 → 启动前就拒（回原因码，不叫 msb）", async () => {
    const h = harness({ probe: notReadyProbe });
    const started = await h.provider.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /template-missing/);
    assert.equal(h.calls.some((args) => args[0] === "create"), false);
    assert.equal(h.provider.status().state, "off");
  });

  it("guest 桥没写出 token（旧模板）→ 启动失败，不把无鉴权的桥当就绪", async () => {
    const h = harness({ tokenMissing: true });
    const started = await h.provider.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /token/);
    assert.ok(h.calls.some((args) => args[0] === "remove" && args.includes("--force")));
    assert.equal(h.provider.status().state, "error");
  });

  it("sandbox_upload：宿主暂存文件经 /files 送进会话根，再让 guest 浏览器读 guest 路径", async () => {
    const h = harness();
    await h.provider.start();
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-upload-"));
    const source = path.join(dir, "1720000000000-report.pdf");
    writeFileSync(source, "PDF bytes");
    try {
      const outcome = await h.provider.guestCommandReply(computerUseGuestCommands.cdpUpload, {
        selector: "#file",
        path: "C:\\orbita-out\\upload\\1720000000000-report.pdf",
        hostPath: source,
        session: "session-abc",
      });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      assert.equal(h.puts.length, 1);
      assert.equal(h.puts[0]?.path, "upload/1720000000000-report.pdf");
      assert.equal(h.puts[0]?.bytes.toString("utf8"), "PDF bytes");
      const call = h.cdpCalls.find((item) => item.command === "cdp-upload");
      assert.equal(call?.fields["path"], "/workspace/session/upload/1720000000000-report.pdf");
      // 漏 session 就打到 default（模板自启的 9222 浏览器），页面里明明有 #file 也报 selector not found
      assert.equal(call?.fields["session"], "session-abc");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sandbox_upload：文件名带 .. / 宿主路径缺失都当场拒，不碰 /files", async () => {
    const h = harness();
    await h.provider.start();
    for (const hostPath of ["", "C:\\tmp\\a..b.pdf"]) {
      const outcome = await h.provider.guestCommandReply(computerUseGuestCommands.cdpUpload, {
        selector: "#file",
        hostPath,
      });
      assert.equal(outcome.ok, false, hostPath);
    }
    assert.equal(h.puts.length, 0);
    assert.equal(h.cdpCalls.some((item) => item.command === "cdp-upload"), false);
  });

  it("sandbox_download：guest 只回文件名，宿主逐个 GET 回文件；带 .. 的名字跳过", async () => {
    const fetched: string[] = [];
    const h = harness({
      cdpReply: (command) =>
        command === "cdp-download"
          ? { ok: true, status: 200, body: { ok: true, files: ["notes.txt", "bad..name.txt", "..\\secret.txt"] } }
          : { ok: true, status: 200, body: { ok: true } },
      filesGet: (relativePath) => {
        fetched.push(relativePath);
        return relativePath === "downloads/run1/notes.txt"
          ? { ok: true, status: 200, body: Buffer.from("downloaded") }
          : { ok: false, status: 404, error: "not found" };
      },
    });
    await h.provider.start();
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-download-"));
    try {
      const outcome = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
        selector: "#export",
        dir: "C:\\orbita-out\\downloads\\run1",
        hostDir: dir,
        session: "session-abc",
      });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      if (outcome.ok) {
        const files = outcome.resp["files"];
        assert.deepEqual(files, ["notes.txt"]);
      }
      assert.equal(readFileSync(path.join(dir, "notes.txt"), "utf8"), "downloaded");
      assert.equal(fetched.includes("downloads/run1/bad..name.txt"), false);
      // 带目录的名字只取末段：`..\secret.txt` 落在 downloads/run1/ 里，不会逃到宿主别处
      assert.equal(fetched.includes("downloads/run1/secret.txt"), true);
      const call = h.cdpCalls.find((item) => item.command === "cdp-download");
      assert.equal(call?.fields["dir"], "/workspace/session/downloads/run1");
      assert.equal(call?.fields["session"], "session-abc");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sandbox_download：一个文件都取不回来时如实失败（不假装成功）", async () => {
    const h = harness({
      cdpReply: () => ({ ok: true, status: 200, body: { ok: true, files: ["notes.txt"] } }),
      filesGet: () => ({ ok: false, status: 500, error: "boom" }),
    });
    await h.provider.start();
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-download-fail-"));
    try {
      const outcome = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
        selector: "#export",
        dir: "C:\\orbita-out\\downloads\\run1",
        hostDir: dir,
      });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.match(outcome.error, /notes.txt/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sandbox_download：guest 回 files:[] 就是失败，不允许 ok:true + 空列表", async () => {
    const h = harness({
      cdpReply: (command) =>
        command === "cdp-download"
          ? { ok: true, status: 200, body: { ok: true, files: [], dir: "/workspace/session/downloads/run1", waitedMs: 30_000, timedOut: true } }
          : { ok: true, status: 200, body: { ok: true } },
    });
    await h.provider.start();
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-download-empty-"));
    try {
      const outcome = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
        selector: "#export",
        dir: "C:\\orbita-out\\downloads\\run1",
        hostDir: dir,
      });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.match(outcome.error, /没有落到文件/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sandbox_download：宿主的 45 s 必须长于 guest 的 30 s，否则先超时看不到回执", async () => {
    const h = harness({
      cdpReply: (command) =>
        command === "cdp-download"
          ? { ok: true, status: 200, body: { ok: true, files: [], waitedMs: 30_000 } }
          : { ok: true, status: 200, body: { ok: true } },
    });
    await h.provider.start();
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-download-timeout-"));
    try {
      await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
        selector: "#export",
        dir: "C:\\orbita-out\\downloads\\run1",
        hostDir: dir,
      });
      const call = h.cdpCalls.find((item) => item.command === "cdp-download");
      const hostTimeout = call?.timeoutMs ?? 0;
      const guestTimeout = typeof call?.fields["timeoutMs"] === "number" ? call.fields["timeoutMs"] : 0;
      assert.equal(guestTimeout, 30_000);
      assert.ok(hostTimeout > guestTimeout, `宿主超时 ${hostTimeout} 必须大于 guest ${guestTimeout}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sandbox_download：带 `..` 的名字不会带出目录，最终落点仍钉在 hostDir 里", async () => {
    const fetched: string[] = [];
    const h = harness({
      cdpReply: (command) =>
        command === "cdp-download"
          ? {
              ok: true,
              status: 200,
              body: { ok: true, files: ["..\\escape.txt", "..\\..\\evil.txt", "ok.txt"] },
            }
          : { ok: true, status: 200, body: { ok: true } },
      filesGet: (relativePath) => {
        fetched.push(relativePath);
        return { ok: true, status: 200, body: Buffer.from("bytes") };
      },
    });
    await h.provider.start();
    const dir = mkdtempSync(path.join(os.tmpdir(), "orbita-msb-download-escape-"));
    try {
      const outcome = await h.provider.guestCommandReply(computerUseGuestCommands.cdpDownload, {
        selector: "#export",
        dir: "C:\\orbita-out\\downloads\\run1",
        hostDir: dir,
      });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      // 名字里的目录部分被剥掉，`..` 不可能留在取文件的相对路径里
      for (const relativePath of fetched) {
        assert.match(relativePath, /^downloads\/run1\//);
        assert.equal(relativePath.split("/").includes(".."), false, relativePath);
      }
      // 落盘只在 hostDir 内部，父目录不会多出文件
      assert.deepEqual(readdirSync(dir).sort(), ["escape.txt", "evil.txt", "ok.txt"]);
      const parentListing = readdirSync(path.dirname(dir));
      assert.equal(parentListing.includes("escape.txt"), false);
      assert.equal(parentListing.includes("evil.txt"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有模板时启动失败，不会 spawn create", async () => {
    const h = harness();
    const provider = new MicrosandboxSandboxProvider({
      paths,
      runner: { async run(args) { h.calls.push([...args]); return ok(); } },
      probe: async () => readyProbe,
      readManifest: () => ({ ok: false, error: "missing", detail: "no manifest" }),
      bridgeTokenTimeoutMs: 60,
    });
    const started = await provider.start();
    assert.equal(started.ok, false);
    if (!started.ok) assert.match(started.error, /模板/);
    assert.equal(h.calls.length, 0);
  });
});
