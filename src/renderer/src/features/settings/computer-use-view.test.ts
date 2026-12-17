import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ComputerUseProbeResult, ComputerUseScreenshotResult, SandboxState } from "../../../../shared/computer-use.ts";
import {
  COMPUTER_USE_BROWSER_CHOICES,
  COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT,
  COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD,
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DEFAULT_BROWSER,
  COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES,
  computerUseBackendChoices,
} from "../../../../shared/computer-use.ts";
import type { AppSettings } from "../../../../shared/settings.ts";
import { computerUseUiTexts } from "../../../../shared/computer-use-texts.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  allowAudioInputEnabled,
  allowAudioInputPatch,
  allowClipboardEnabled,
  allowClipboardPatch,
  allowNetworkEnabled,
  allowNetworkPatch,
  backendChoice,
  backendChoicesView,
  backendPatch,
  allowNetworkRow,
  privacyToggleRuntime,
  wsbOnlyRow,
  browserChoice,
  browserLabel,
  browserPatch,
  IDLE_TIMEOUT_CHOICES,
  idleTimeoutChoice,
  idleTimeoutLabel,
  idleTimeoutOptions,
  idleTimeoutPatch,
  computerUsePage,
  emergencyErrorMessage,
  failureMessage,
  isolationReasonMessage,
  probeBlocksStart,
  probeVisual,
  sandboxControl,
  sandboxStatusPollMs,
  sameSandboxStatus,
  SANDBOX_STATUS_POLL_BUSY_MS,
  SANDBOX_STATUS_POLL_IDLE_MS,
  shotFromResult,
  shotMeta,
  statusVisual,
} from "./computer-use-view.ts";

/** probe 结果的默认就绪形态；单测按需推翻个别字段 */
function probeResult(overrides: Partial<ComputerUseProbeResult> = {}): ComputerUseProbeResult {
  return {
    platformOk: true,
    edition: "pro",
    editionOk: true,
    featureState: "enabled",
    sandboxExeFound: true,
    hypervisorState: "present",
    isolationTier: "l2",
    isolationSession: { available: false, reason: null, nodeVersion: "24.21.0", nodeOk: true },
    wsl2: "available",
    ready: true,
    guidance: null,
    ...overrides,
  };
}

function screenshotResult(overrides: Partial<Extract<ComputerUseScreenshotResult, { ok: true }>> = {}): ComputerUseScreenshotResult {
  return {
    ok: true,
    jpegBase64: "amVwZw==",
    width: 1120,
    height: 700,
    nativeWidth: 2240,
    nativeHeight: 1400,
    takenAt: 1_760_000_000_000,
    ...overrides,
  };
}

describe("电脑使用 · 五态 → 按钮启停", () => {
  // 期望值就是主进程 SandboxController 的真实语义（src/main/computer-use/sandbox.ts）：
  // start 只在 off / error 有意义；stop 幂等，starting / running / error 都可点
  const CASES: readonly [SandboxState, { start: boolean; stop: boolean; shot: boolean }][] = [
    ["off", { start: true, stop: false, shot: false }],
    ["starting", { start: false, stop: true, shot: false }],
    ["running", { start: false, stop: true, shot: true }],
    ["stopping", { start: false, stop: false, shot: false }],
    ["error", { start: true, stop: true, shot: false }],
  ];

  for (const [state, want] of CASES) {
    test(`${state}：start=${want.start} stop=${want.stop} 截图=${want.shot}`, () => {
      const control = sandboxControl(state, null);
      assert.equal(control.canStart, want.start);
      assert.equal(control.canStop, want.stop);
      assert.equal(control.canScreenshot, want.shot);
    });
  }

  test("在途动作只压自己那颗按钮：starting 的 60 秒窗口里 stop 必须保持可点（取消启动）", () => {
    assert.equal(sandboxControl("starting", "start").canStop, true);
    assert.equal(sandboxControl("starting", "start").canStart, false);
    assert.equal(sandboxControl("running", "stop").canStop, false);
    // 截图不参与启停的在途压制：running 时始终可点
    assert.equal(sandboxControl("running", "stop").canScreenshot, true);
  });

  test("error 是可恢复态：start（重试）与 stop（复位）同时可用", () => {
    const control = sandboxControl("error", null);
    assert.equal(control.canStart, true);
    assert.equal(control.canStop, true);
  });
});

describe("电脑使用 · 五态 → 图标与文字", () => {
  test("label 两张文案表都取（en 与 zh 对齐）", () => {
    assert.deepEqual(
      (["off", "starting", "running", "stopping", "error"] as const).map((state) => statusVisual(state, en).label),
      ["Off", "Starting…", "Running", "Stopping…", "Error"],
    );
    assert.deepEqual(
      (["off", "starting", "running", "stopping", "error"] as const).map((state) => statusVisual(state, zh).label),
      ["未启动", "启动中…", "运行中", "关闭中…", "出错"],
    );
  });

  test("转场态转圈，静态态不转；running 是 success 绿，error 是 danger 红，颜色一律走 CSS 变量", () => {
    assert.equal(statusVisual("starting", en).spin, true);
    assert.equal(statusVisual("stopping", en).spin, true);
    assert.equal(statusVisual("off", en).spin, false);
    assert.equal(statusVisual("running", en).spin, false);
    assert.equal(statusVisual("error", en).spin, false);

    assert.equal(statusVisual("running", en).icon, "circle-check");
    assert.match(statusVisual("running", en).tone, /^var\(--color-success\)$/);
    assert.equal(statusVisual("error", en).icon, "triangle-alert");
    assert.match(statusVisual("error", en).tone, /^var\(--color-danger\)$/);
    for (const state of ["off", "starting", "running", "stopping", "error"] as const) {
      assert.match(statusVisual(state, zh).tone, /^var\(/, `${state} 的 tone 必须是 CSS 变量（不写裸色）`);
    }
  });
});

describe("电脑使用 · 探测结果", () => {
  test("平台不对 → 拦住「启动」（主进程 start() 同样会拒）；没探测过 / 平台对 → 不拦", () => {
    assert.equal(probeBlocksStart(null), false, "没探测过不拦，别把首屏就置灰当默认");
    assert.equal(probeBlocksStart(probeResult()), false);
    assert.equal(
      probeBlocksStart(probeResult({ platformOk: false, ready: false, guidance: [{ code: "platform-darwin" }] })),
      true,
    );
  });
  test("就绪：ready，无指引", () => {
    assert.deepEqual(probeVisual(probeResult(), "zh"), { kind: "ready" });
  });

  test("未就绪：guidance 原因码按当前语言映射成文案", () => {
    const visual = probeVisual(
      probeResult({
        ready: false,
        featureState: "disabled",
        guidance: [{ code: "home-edition" }, { code: "virtualization-off" }],
      }),
      "zh",
    );
    assert.deepEqual(visual, {
      kind: "not-ready",
      guidance: [computerUseUiTexts("zh").guidanceHomeEdition, computerUseUiTexts("zh").guidanceVirtualizationOff],
    });
  });

  test("未就绪而没有 guidance（理论外）：不给出空指引", () => {
    const visual = probeVisual(probeResult({ ready: false, guidance: null }), "zh");
    assert.deepEqual(visual, { kind: "not-ready", guidance: [] });
  });
});

describe("电脑使用 · 截图回执两分支", () => {
  test("成功：带 data URL 与元信息（原始桌面尺寸、拍摄时刻）", () => {
    const shot = shotFromResult(screenshotResult());
    assert.equal(shot.kind, "ok");
    assert.ok(shot.kind === "ok");
    assert.equal(shot.src, "data:image/jpeg;base64,amVwZw==");
    assert.equal(shot.width, 2240);
    assert.equal(shot.height, 1400);
    assert.equal(shot.takenAt, 1_760_000_000_000);
  });

  test("失败：留结构化原因（不产图），文案按当前语言现算", () => {
    const shot = shotFromResult({ ok: false, code: "sandbox-not-running" });
    assert.deepEqual(shot, { kind: "failed", failure: { code: "sandbox-not-running" } });
    assert.equal(failureMessage({ code: "sandbox-not-running" }, "zh"), computerUseUiTexts("zh").sandboxNotRunningHint);
    assert.doesNotMatch(failureMessage({ code: "sandbox-not-running" }, "en"), /[\u4e00-\u9fff]/);
  });

  test("元信息一行：原始尺寸 + 拍摄时间，两张文案表同一格式（mono 由组件样式管）", () => {
    for (const table of [en, zh] as const) {
      const meta = shotMeta(2240, 1400, 1_760_000_000_000, table);
      assert.match(meta, /^2240 × 1400 · /);
    }
  });
});

describe("电脑使用 · 出网开关", () => {
  /** AppSettings 的最小形状：parseSettings 的产物里 theme 与 drawer 恒在 */
  const settings = (allowNetwork?: boolean): AppSettings =>
    allowNetwork === undefined ? { theme: "system", drawer: { width: 320, docked: [] } } : {
      theme: "system",
      drawer: { width: 320, docked: [] },
      computerUse: { allowNetwork },
    };

  test("缺席 = 允许（与主进程 effectiveAllowNetwork 同方向，新用户不会看到 Off 而沙箱在联网）", () => {
    assert.equal(allowNetworkEnabled(settings()), true);
    assert.equal(allowNetworkEnabled(settings()), COMPUTER_USE_DEFAULT_ALLOW_NETWORK);
  });

  test("显式两个值都按盘上的来", () => {
    assert.equal(allowNetworkEnabled(settings(true)), true);
    assert.equal(allowNetworkEnabled(settings(false)), false);
  });

  test("点开关发的补丁是整块 computerUse（settings.set 走的就是这个形状）", () => {
    assert.deepEqual(allowNetworkPatch(false), { computerUse: { allowNetwork: false } });
    assert.deepEqual(allowNetworkPatch(true), { computerUse: { allowNetwork: true } });
  });

  test("剪贴板 / 麦克风：旧设置文件没有这两个键 → 界面显示关（与 .wsb 的安全缺省一致）", () => {
    const base: AppSettings = { theme: "system", drawer: { width: 320, docked: [] } };
    assert.equal(allowClipboardEnabled(base), false);
    assert.equal(allowAudioInputEnabled(base), false);
    assert.equal(COMPUTER_USE_DEFAULT_ALLOW_CLIPBOARD, false);
    assert.equal(COMPUTER_USE_DEFAULT_ALLOW_AUDIO_INPUT, false);
  });

  test("剪贴板 / 麦克风：显式开 / 关都按盘上的来，补丁只改自己那个键", () => {
    const on: AppSettings = {
      theme: "system",
      drawer: { width: 320, docked: [] },
      computerUse: { allowClipboard: true, allowAudioInput: true },
    };
    assert.equal(allowClipboardEnabled(on), true);
    assert.equal(allowAudioInputEnabled(on), true);
    assert.equal(allowClipboardEnabled({ ...on, computerUse: { allowClipboard: false } }), false);
    assert.deepEqual(allowClipboardPatch(true), { computerUse: { allowClipboard: true } });
    assert.deepEqual(allowAudioInputPatch(false), { computerUse: { allowAudioInput: false } });
  });

  test("两个新开关的文案写清缺省与生效时机", () => {
    for (const table of [en, zh] as const) {
      assert.ok(table.computerUse.allowClipboard.length > 0);
      assert.ok(table.computerUse.allowAudioInput.length > 0);
      assert.ok(table.computerUse.allowClipboardBelow.length > 0);
      assert.ok(table.computerUse.allowAudioInputBelow.length > 0);
    }
    assert.match(zh.computerUse.allowClipboardBelow, /默认关闭/);
    assert.match(zh.computerUse.allowClipboardBelow, /下次启动/);
    assert.match(zh.computerUse.allowAudioInputBelow, /默认关闭/);
    assert.match(en.computerUse.allowClipboardBelow, /Off by default/i);
    assert.match(en.computerUse.allowAudioInputBelow, /Off by default/i);
  });

  test("运行中生效值与已保存值的三种关系（P0-5）", () => {
    assert.equal(privacyToggleRuntime(true, undefined), "unknown");
    assert.equal(privacyToggleRuntime(false, undefined), "unknown");
    assert.equal(privacyToggleRuntime(true, true), "applied");
    assert.equal(privacyToggleRuntime(false, false), "applied");
    assert.equal(privacyToggleRuntime(true, false), "pending-restart");
    assert.equal(privacyToggleRuntime(false, true), "pending-restart");
  });

  test("运行中文案区分「已保存」与「运行中生效」，且两边都提重启", () => {
    assert.match(zh.computerUse.privacyRunning("开"), /运行中生效/);
    assert.match(en.computerUse.privacyRunning("On"), /running sandbox/i);
    assert.match(zh.computerUse.privacyPendingRestart("开", "关"), /已保存/);
    assert.match(zh.computerUse.privacyPendingRestart("开", "关"), /重启沙箱后生效/);
    assert.match(en.computerUse.privacyPendingRestart("On", "Off"), /Restart the sandbox/i);
  });

  test("info 写清「不能上网」（hover 里的完整解释）", () => {
    assert.match(zh.computerUse.allowNetworkInfo, /不能上网/);
    assert.match(zh.computerUse.allowNetworkInfo, /网页自动化需要开着/);
    assert.match(en.computerUse.allowNetworkInfo, /off the network/i);
    assert.match(en.computerUse.allowNetworkInfo, /web automation needs it on/i);
    assert.ok(en.computerUse.allowNetwork.length > 0 && zh.computerUse.allowNetwork.length > 0);
  });

  test("生效时机常驻在 below 里，且点明运行中的沙箱不改（不只在 hover）", () => {
    // 运行中点了「关」而沙箱还在联网是这一行最大的误读风险：那句必须看得见
    for (const table of [en, zh] as const) {
      assert.ok(table.computerUse.allowNetworkBelow.length > 0, "below 不能是空句");
    }
    assert.match(zh.computerUse.allowNetworkBelow, /下次启动/);
    assert.match(zh.computerUse.allowNetworkBelow, /仍按启动时/);
    assert.match(en.computerUse.allowNetworkBelow, /next time the sandbox starts/i);
    assert.match(en.computerUse.allowNetworkBelow, /running sandbox/i);
  });
});

/**
 * 出网那一行在三个后端上的可操作性（allowNetworkRow）。
 *
 * 这条是「设置骗人」的界面侧：L2b 断不了网，所以那一行不可操作 + 行底给原因；
 * wsb / qemu 照常。判定与提示词读同一个谓词（shared 的 backendNetworkControl），
 * 这里再钉一遍是因为「组件自己写 if」很容易在下一刀里分叉。
 */
describe("电脑使用 · 出网开关在三个后端上能不能动", () => {
  test("wsb / qemu：可操作（它们真能把出网关掉）", () => {
    assert.deepEqual(allowNetworkRow("wsb", zh), { editable: true });
    assert.deepEqual(allowNetworkRow("qemu", zh), { editable: true });
  });

  test("isolation-session：不可操作，且给出一行原因（不是静默置灰）", () => {
    const row = allowNetworkRow("isolation-session", zh);
    assert.equal(row.editable, false);
    if (row.editable) assert.fail("L2b 上这一行必须是不可操作的");
    assert.ok(row.reason.length > 0, "置灰必须说清为什么");
    assert.match(row.reason, /断不了网/);
    assert.equal(row.reason, zh.computerUse.allowNetworkLocked);
  });

  test("置灰时悬停 info 也换掉：L2b 上不能再承诺「关掉就不上网」", () => {
    for (const table of [zh, en] as const) {
      assert.ok(table.computerUse.allowNetworkInfoLocked.length > 0, "必须有一句替代文案");
    }
    // 原句在那一档是做不到的承诺：L2b 关掉开关照样联网
    assert.match(zh.computerUse.allowNetworkInfo, /关掉后沙箱里的进程不能上网/);
    assert.doesNotMatch(zh.computerUse.allowNetworkInfoLocked, /关掉后.*不能上网/);
    assert.match(zh.computerUse.allowNetworkInfoLocked, /断不了/);
    assert.match(en.computerUse.allowNetworkInfoLocked, /cannot block its network/);
    assert.doesNotMatch(en.computerUse.allowNetworkInfoLocked, /Off keeps everything in the sandbox off the network/);
  });

  test("英文口径同义（同一句原因，不各写一套）", () => {
    const row = allowNetworkRow("isolation-session", en);
    if (row.editable) assert.fail("L2b 上这一行必须是不可操作的");
    assert.equal(row.reason, en.computerUse.allowNetworkLocked);
    assert.match(row.reason, /cannot block the network/);
    assert.doesNotMatch(row.reason, /no outbound network/i);
  });
});

describe("电脑使用 · 剪贴板 / 麦克风只在 Windows 沙箱后端可操作", () => {
  test("wsb：两行可操作", () => {
    assert.deepEqual(wsbOnlyRow("wsb", zh), { editable: true });
    assert.deepEqual(wsbOnlyRow("wsb", en), { editable: true });
  });

  test("L2b（isolation-session）：不可操作，并说明只有 Windows 沙箱档生效", () => {
    const row = wsbOnlyRow("isolation-session", zh);
    assert.equal(row.editable, false);
    if (row.editable) assert.fail("L2b 上这两行必须是不可操作的");
    assert.ok(row.reason.length > 0, "置灰必顶说清为什么");
    assert.match(row.reason, /仅 Windows 沙箱档生效/);
    assert.equal(row.reason, zh.computerUse.allowWsbOnlyLocked);
  });

  test("qemu 也不读 .wsb：同样不可操作（同一句原因，不各写一套）", () => {
    const row = wsbOnlyRow("qemu", zh);
    assert.equal(row.editable, false);
    if (row.editable) assert.fail("qemu 上这两行也必须是不可操作的");
    assert.equal(row.reason, zh.computerUse.allowWsbOnlyLocked);
  });

  test("英文口径同义", () => {
    const row = wsbOnlyRow("isolation-session", en);
    if (row.editable) assert.fail("L2b 上这两行必须是不可操作的");
    assert.equal(row.reason, en.computerUse.allowWsbOnlyLocked);
    assert.match(row.reason, /Windows Sandbox/);
    assert.doesNotMatch(row.reason, /only records what you want/);
  });
});

/**
 * 状态兜底轮询（2026-11-28 真机 P0）。
 *
 * 事件不是唯一真相：QEMU 那条事件没接上，VM 起来了界面还停在「未启动」，「关闭」灰着，
 * 用户停不掉机器。派生层这里钉两件事——非稳态要快（1–2 s），稳态也不能不轮询
 * （漏事件的现场正是「界面说 off、实际在跑」）；以及「状态没变就不 setState」。
 */
describe("电脑使用 · 状态兜底轮询", () => {
  test("非稳态（启动中 / 运行中 / 关闭中）与刚点完动作：1–2 秒一次", () => {
    for (const state of ["starting", "running", "stopping"] as const) {
      const ms = sandboxStatusPollMs(state, false);
      assert.ok(ms <= 2_000 && ms >= 1_000, `${state}: ${String(ms)}`);
    }
    // 刚点完动作：即使当前还是 off，也要按快档问（事件可能还没到）
    assert.ok(sandboxStatusPollMs("off", true) <= 2_000);
    assert.equal(sandboxStatusPollMs("off", true), SANDBOX_STATUS_POLL_BUSY_MS);
  });

  test("稳态也轮询，周期有限且不长——漏一条事件时用户最多等这么久就能点「关闭」", () => {
    for (const state of ["off", "error"] as const) {
      const ms = sandboxStatusPollMs(state, false);
      assert.equal(ms, SANDBOX_STATUS_POLL_IDLE_MS);
      assert.ok(ms > 0 && ms <= 10_000, `${state}: ${String(ms)}`);
    }
    // 两项常量本身也要有约束（0 / 负值会让 setInterval 疯狂打 IPC）
    assert.ok(SANDBOX_STATUS_POLL_BUSY_MS > 0 && SANDBOX_STATUS_POLL_IDLE_MS > 0);
    assert.ok(SANDBOX_STATUS_POLL_BUSY_MS < SANDBOX_STATUS_POLL_IDLE_MS, "快档必须比慢档快");
  });

  test("sameSandboxStatus：真变了就不等，没变就不 setState（轮询不能每 1.5 秒白重渲染）", () => {
    assert.equal(sameSandboxStatus({ state: "off" }, { state: "off" }), true);
    assert.equal(sameSandboxStatus({ state: "off" }, { state: "running", startedAt: 1, bridgeVersion: "x" }), false);
    assert.equal(
      sameSandboxStatus(
        { state: "running", startedAt: 1, bridgeVersion: "x", backend: "qemu" },
        { state: "running", startedAt: 1, bridgeVersion: "x", backend: "qemu" },
      ),
      true,
      "同一份真值的两次拉取不该触发重渲染",
    );
    assert.equal(
      sameSandboxStatus(
        { state: "running", startedAt: 1, bridgeVersion: "x", backend: "wsb" },
        { state: "running", startedAt: 1, bridgeVersion: "x", backend: "qemu" },
      ),
      false,
    );
    assert.equal(
      sameSandboxStatus(
        { state: "error", error: { code: "start-failed", detail: "a" } },
        { state: "error", error: { code: "start-failed", detail: "b" } },
      ),
      false,
      "错误事实换了（重试失败的原因不同）也要刷",
    );
    // 事件先到（没有 runningFacts），轮询后到（带了启动值）：必须刷，否则界面永远停在「已保存」
    const withFacts = {
      state: "running" as const,
      startedAt: 1,
      bridgeVersion: "x",
      backend: "wsb" as const,
      runningFacts: { backend: "wsb" as const, allowNetwork: true, allowClipboard: false, allowAudioInput: false },
    };
    assert.equal(sameSandboxStatus({ state: "running", startedAt: 1, bridgeVersion: "x", backend: "wsb" }, withFacts), false);
    assert.equal(sameSandboxStatus(withFacts, { ...withFacts }), true);
    assert.equal(
      sameSandboxStatus(withFacts, { ...withFacts, runningFacts: { ...withFacts.runningFacts, allowClipboard: true } }),
      false,
      "运行中生效值变了也要刷",
    );
  });
});

describe("电脑使用 · 沙箱浏览器", () => {
  const settings = (browser?: "edge" | "chrome" | "brave" | "chromium" | "auto"): AppSettings =>
    browser === undefined
      ? { theme: "system", drawer: { width: 320, docked: [] } }
      : { theme: "system", drawer: { width: 320, docked: [] }, computerUse: { browser } };

  test("缺席 = edge（UI 自己兜缺省，与 effectiveGuestBrowser 同源）", () => {
    assert.equal(browserChoice(settings()), "edge");
    assert.equal(browserChoice(settings()), COMPUTER_USE_DEFAULT_BROWSER);
    assert.equal(browserChoice(settings("edge")), "edge");
  });

  test("盘上写过的值原样显示（五个选项一个不漏）", () => {
    for (const choice of COMPUTER_USE_BROWSER_CHOICES) {
      assert.equal(browserChoice(settings(choice)), choice);
    }
  });

  test("点选项发的补丁只带 browser（不冲掉 allowNetwork / allowedApps）", () => {
    assert.deepEqual(browserPatch("chrome"), { computerUse: { browser: "chrome" } });
    assert.deepEqual(browserPatch("edge"), { computerUse: { browser: "edge" } });
  });

  test("芯片文字：专有名词不翻译，只有 auto 走 i18n", () => {
    assert.equal(browserLabel("edge", zh.computerUse.browserAuto), "Edge");
    assert.equal(browserLabel("chrome", zh.computerUse.browserAuto), "Chrome");
    assert.equal(browserLabel("brave", zh.computerUse.browserAuto), "Brave");
    assert.equal(browserLabel("chromium", zh.computerUse.browserAuto), "Chromium");
    assert.equal(browserLabel("auto", zh.computerUse.browserAuto), zh.computerUse.browserAuto);
    assert.equal(browserLabel("auto", en.computerUse.browserAuto), en.computerUse.browserAuto);
    assert.equal(zh.computerUse.browserAuto, "自动");
    assert.equal(en.computerUse.browserAuto, "Auto");
  });

  test("chips 顺序 = COMPUTER_USE_BROWSER_CHOICES（Edge 在最左 = 默认）", () => {
    assert.deepEqual([...COMPUTER_USE_BROWSER_CHOICES], ["edge", "chrome", "brave", "chromium", "auto"]);
  });

  test("hint 说实话：Chrome / Brave 要先放进沙箱，否则回退 Edge", () => {
    for (const table of [en, zh] as const) {
      assert.ok(table.computerUse.browser.length > 0);
      assert.ok(table.computerUse.browserInfo.length > 0);
      assert.ok(table.computerUse.browserBelow.length > 0, "below 不能是空句");
    }
    assert.match(zh.computerUse.browserBelow, /映射或拷贝/);
    assert.match(zh.computerUse.browserBelow, /回退 Edge/);
    assert.match(zh.computerUse.browserInfo, /默认 Edge/);
    assert.match(en.computerUse.browserBelow, /map or copy/i);
    assert.match(en.computerUse.browserBelow, /falls back to Edge/i);
    assert.match(en.computerUse.browserInfo, /Edge is the default/i);
  });
});

describe("电脑使用 · 平台闸门（这一页画控件还是警示卡）", () => {
  test("Windows：照旧画整套控件", () => {
    assert.deepEqual(computerUsePage("win32"), { kind: "controls" });
  });

  test("平台值不明（preload 桥没就绪：空串 / 缺字段）：既不给控件也不给卡——此刻 IPC 全挂，报「平台不支持」是错误归因", () => {
    for (const platform of ["", "   ", null, undefined]) {
      const page = computerUsePage(platform);
      assert.equal(page.kind, "unknown", String(platform));
      assert.notEqual(page.kind, "unsupported");
      assert.notEqual(page.kind, "controls");
    }
  });

  test("非 Windows：整页换成警示卡，reasonKey 指向对应那一句（macOS / Linux / 其它）", () => {
    const mac = computerUsePage("darwin");
    assert.equal(mac.kind, "unsupported");
    assert.deepEqual(mac.kind === "unsupported" ? mac.support : null, {
      supported: false,
      kind: "macos",
      reasonKey: "macos",
    });
    assert.equal(computerUsePage("linux").kind === "unsupported", true);
    assert.equal(computerUsePage("freebsd").kind, "unsupported");
  });

  test("警示卡每一条 reasonKey 在中英两张表里都有正文（平台枚举与文案不会各长各的）", () => {
    for (const platform of ["darwin", "linux", "freebsd"]) {
      const page = computerUsePage(platform);
      assert.equal(page.kind, "unsupported");
      if (page.kind !== "unsupported" || page.support.reasonKey === null) continue;
      const key = page.support.reasonKey;
      for (const table of [zh, en]) {
        assert.ok(table.computerUse.platformUnsupported.body[key].length > 0, `${platform} → ${key}`);
      }
    }
    // 标题与「要什么环境」两行两张表都有
    for (const table of [zh, en]) {
      assert.ok(table.computerUse.platformUnsupported.title.length > 0);
      assert.ok(table.computerUse.platformUnsupported.requirement.length > 0);
    }
  });
});

/**
 * 开发者后端的门在设置页这一侧的表现：列表来自主进程（`api.computerUse.backends()`），
 * 这里只验纯派生层——三档 / 两档、以及「已存 qemu 但开关关」时的保留选中 + 警示。
 */
describe("设置页 · 隔离后端（开发者门）", () => {
  test("开关开：三档都列出，只有 qemu 带实验标记（文字标记，不靠颜色）", () => {
    const view = backendChoicesView("wsb", computerUseBackendChoices(true));
    assert.deepEqual(
      view.options.map((option) => option.id),
      ["wsb", "isolation-session", "qemu"],
    );
    assert.deepEqual(
      view.options.map((option) => option.experimental),
      [false, false, true],
    );
    assert.deepEqual(
      view.options.map((option) => option.locked),
      [false, false, false],
    );
    assert.equal(view.devBlocked, false);
  });

  test("开关关：只有两档，qemu 连出现都不出现", () => {
    const view = backendChoicesView("wsb", computerUseBackendChoices(false));
    assert.deepEqual(
      view.options.map((option) => option.id),
      ["wsb", "isolation-session"],
    );
    assert.equal(view.devBlocked, false);
  });

  test("已存 qemu + 开关关：**保留选中**（画成锁住的一档）+ devBlocked（行下警示与启动置灰的依据）", () => {
    const view = backendChoicesView("qemu", computerUseBackendChoices(false));
    assert.deepEqual(
      view.options.map((option) => `${option.id}:${option.locked}:${option.experimental}`),
      ["wsb:false:false", "isolation-session:false:false", "qemu:true:true"],
    );
    assert.equal(view.devBlocked, true);
    // 设置的读取本身不被改写——主进程序列化时存进去的还是 qemu（backendChoice 只读不归一）
    assert.equal(backendChoice({ computerUse: { backend: "qemu" } } as AppSettings), "qemu");
  });

  test("已存两档时开关关也照常可选（不把普通后端误锁）", () => {
    for (const saved of ["wsb", "isolation-session"] as const) {
      const view = backendChoicesView(saved, computerUseBackendChoices(false));
      assert.equal(view.devBlocked, false);
      assert.equal(view.options.some((option) => option.locked), false);
      // 换后端的补丁只发 backend 一个键，不碰 allowNetwork / browser
      assert.deepEqual(backendPatch(saved), { computerUse: { backend: saved } });
    }
  });
});

/**
 * 设置页派生层「按语言取到对应的那几句」（H5 阶段 1）。
 *
 * 主进程只给原因码 / 事实；同一个 fixture 换语言参数，派生出来的文案必须逐条来自对应语言的文案表。
 */
describe("设置页派生层：原因码按界面语言本地化", () => {
  const probeWithCodes = probeResult({
    ready: false,
    featureState: "disabled",
    guidance: [{ code: "home-edition" }, { code: "virtualization-off" }],
  });

  test("英文：guidance 每一条都是英文且无 CJK", () => {
    const texts = computerUseUiTexts("en");
    const visual = probeVisual(probeWithCodes, "en");
    assert.equal(visual.kind, "not-ready");
    const lines = visual.kind === "not-ready" ? visual.guidance : [];
    assert.deepEqual(lines, [texts.guidanceHomeEdition, texts.guidanceVirtualizationOff]);
    for (const line of lines) assert.doesNotMatch(line, /[\u4e00-\u9fff]/);
  });

  test("中文：同一种 structure 下逐条是中文原文，切回中文也立刻生效", () => {
    const texts = computerUseUiTexts("zh");
    const visual = probeVisual(probeWithCodes, "zh");
    const lines = visual.kind === "not-ready" ? visual.guidance : [];
    assert.deepEqual(lines, [texts.guidanceHomeEdition, texts.guidanceVirtualizationOff]);
  });

  test("L2b 依赖原因：同一 code 中英文各自取表，en 不夹 CJK", () => {
    const reason = { code: "node-too-old" as const, detail: "24.14.0" };
    assert.equal(isolationReasonMessage(reason, "zh"), computerUseUiTexts("zh").nodeTooOld("24.14.0"));
    const en = isolationReasonMessage(reason, "en");
    assert.equal(en, computerUseUiTexts("en").nodeTooOld("24.14.0"));
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/);
  });

  test("急停错误：按 code 组句，hotkey-taken 列出尝试组合，en 不夹 CJK", () => {
    const error = { code: "hotkey-taken" as const, attempts: ["Control+Alt+Shift+Escape", "Control+Shift+F12"] };
    const zhText = emergencyErrorMessage(error, "zh");
    assert.ok(zhText.includes("Control+Alt+Shift+Escape"));
    assert.match(zhText, /急停快捷键/);
    const enText = emergencyErrorMessage(error, "en");
    assert.match(enText, /emergency-stop hotkey/i);
    assert.doesNotMatch(enText, /[\u4e00-\u9fff]/);
    assert.equal(
      emergencyErrorMessage({ code: "not-wired" }, "en"),
      computerUseUiTexts("en").emergencyNotWired,
    );
    assert.equal(
      emergencyErrorMessage({ code: "register-threw", detail: "Invalid accelerator" }, "en"),
      `${computerUseUiTexts("en").emergencyRegisterFailed}: Invalid accelerator`,
    );
  });

  test("通用失败码把 detail 作为次要信息追加（zh：/en :），en 无 CJK", () => {
    for (const code of ["start-failed", "qemu-start-failed", "screenshot-failed", "unknown"] as const) {
      const zhText = failureMessage({ code, detail: "boom-42" }, "zh");
      const enText = failureMessage({ code, detail: "boom-42" }, "en");
      assert.ok(zhText.includes("boom-42"), code);
      assert.ok(enText.includes("boom-42"), code);
      assert.match(zhText, /：boom-42$/, code);
      assert.match(enText, /: boom-42$/, code);
      assert.doesNotMatch(enText, /[\u4e00-\u9fff]/, code);
    }
  });

  test("qemu-vm 结构化失败：zh/en 都列出缺件；zh 生成事实后切 en 仍输出英文且无 CJK", () => {
    const textsZh = computerUseUiTexts("zh");
    const textsEn = computerUseUiTexts("en");
    const failure = {
      code: "qemu-vm-files-missing" as const,
      params: { missing: ["C:\\p3\\qemu-system-x86_64.exe", "C:\\p3\\desktop.qcow2", "C:\\p3\\vmlinuz-virt"] },
    };
    const zh = failureMessage(failure, "zh");
    assert.equal(zh, textsZh.qemuVmFilesMissing([...failure.params.missing].join("、")));
    for (const missing of failure.params.missing) assert.ok(zh.includes(missing), missing);
    const en = failureMessage(failure, "en");
    assert.equal(en, textsEn.qemuVmFilesMissing([...failure.params.missing].join(", ")));
    for (const missing of failure.params.missing) assert.ok(en.includes(missing), missing);
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(en, /、/, "en 列表不能用中文顿号");
    // 同一份事实对象先按 zh 渲染再按 en 渲染：切换语言只重算，事实里没有旧语言句子
    assert.match(en, /The L3 image or QEMU is incomplete/);
    assert.equal(failureMessage({ code: "qemu-no-free-ports", params: { range: "6200..6400" } }, "zh"), textsZh.qemuNoFreePorts("6200..6400"));
    assert.equal(failureMessage({ code: "qemu-no-free-ports", params: { range: "6200..6400" } }, "en"), textsEn.qemuNoFreePorts("6200..6400"));
    assert.equal(failureMessage({ code: "qemu-spawn-no-pid" }, "en"), textsEn.qemuSpawnNoPid);
    assert.equal(failureMessage({ code: "qemu-monitor-timeout" }, "en"), textsEn.qemuMonitorTimeout);
  });

  test("开始/停止失败码：同 code 中英文都不为空且 en 无 CJK", () => {
    const samples = [
      { code: "dev-backend-refusal" as const },
      { code: "sandbox-already-running" as const },
      { code: "bridge-exe-missing" as const, detail: "C:\\bridge.exe" },
      { code: "bridge-ready-timeout" as const, params: { seconds: 180 } },
      { code: "isolation-starting-or-stopping" as const },
      { code: "screenshot-failed" as const, detail: "boom" },
    ];
    for (const failure of samples) {
      const zhText = failureMessage(failure, "zh");
      const enText = failureMessage(failure, "en");
      assert.ok(zhText.length > 0, failure.code);
      assert.ok(enText.length > 0, failure.code);
      assert.doesNotMatch(enText, /[\u4e00-\u9fff]/, failure.code);
    }
  });
});

// ── 空闲自动停止（设置页）────────────────────────────────────────────────
//
// 语义由主进程负责（runtime 的假时钟测试）；这里只钉 UI 侧：缺省 30、0 = 关、
// 已存自定义值不丢且仍可选、补丁只写自己那个键。

function idleSettings(minutes?: number): AppSettings {
  return minutes === undefined
    ? { theme: "system", drawer: { width: 320, docked: [] } }
    : { theme: "system", drawer: { width: 320, docked: [] }, computerUse: { idleTimeoutMinutes: minutes } };
}

describe("设置页派生层：空闲自动停止", () => {
  test("缺席 = 30（与主进程 effective 同源）；0 = 关闭原样保留", () => {
    assert.equal(COMPUTER_USE_DEFAULT_IDLE_TIMEOUT_MINUTES, 30);
    assert.equal(idleTimeoutChoice(idleSettings()), 30);
    assert.equal(idleTimeoutChoice(idleSettings(0)), 0);
    assert.equal(idleTimeoutChoice(idleSettings(45)), 45);
  });

  test("预设四档：关 / 15 / 30 / 60；自定义值插进列表并保持选中", () => {
    assert.deepEqual([...IDLE_TIMEOUT_CHOICES], [0, 15, 30, 60]);
    assert.deepEqual(idleTimeoutOptions(idleSettings()), [0, 15, 30, 60]);
    assert.deepEqual(idleTimeoutOptions(idleSettings(45)), [0, 15, 30, 45, 60]);
    assert.deepEqual(idleTimeoutOptions(idleSettings(120)), [0, 15, 30, 60, 120]);
    // 0 是预设本身，不再重复一枚
    assert.deepEqual(idleTimeoutOptions(idleSettings(0)), [0, 15, 30, 60]);
  });

  test("补丁只写 idleTimeoutMinutes 一个键（按键合并，不冲掉其它设置）", () => {
    assert.deepEqual(idleTimeoutPatch(0), { computerUse: { idleTimeoutMinutes: 0 } });
    assert.deepEqual(idleTimeoutPatch(15), { computerUse: { idleTimeoutMinutes: 15 } });
  });

  test("文案：0 用通用的「关」，其余中英文都带分钟", () => {
    assert.equal(idleTimeoutLabel(0, en), en.common.off);
    assert.equal(idleTimeoutLabel(0, zh), zh.common.off);
    assert.equal(idleTimeoutLabel(30, en), en.computerUse.idleTimeoutMinutes(30));
    assert.equal(idleTimeoutLabel(30, zh), zh.computerUse.idleTimeoutMinutes(30));
    for (const table of [en, zh] as const) {
      assert.ok(table.computerUse.idleTimeout.length > 0);
      assert.ok(table.computerUse.idleTimeoutInfo.length > 0);
      assert.ok(table.computerUse.idleTimeoutBelow.length > 0);
      assert.ok(table.computerUse.idleTimeoutAria.length > 0);
      assert.ok(table.computerUse.idleTimeoutMinutes(15).includes("15"));
    }
    assert.match(zh.computerUse.idleTimeoutBelow, /重新计时/);
  });
});
