import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ComputerUseProbeResult,
  ComputerUseScreenshotResult,
  MicrosandboxProbe,
  SandboxAdmission,
  SandboxInstanceRow,
  SandboxInstanceState,
  SandboxState,
} from "../../../../shared/computer-use.ts";
import {
  COMPUTER_USE_BROWSER_CHOICES,
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DEFAULT_BROWSER,
  computerUseBackendChoices,
} from "../../../../shared/computer-use.ts";
import type { AppSettings } from "../../../../shared/settings.ts";
import { computerUseUiTexts } from "../../../../shared/computer-use-texts.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  allowNetworkEnabled,
  allowNetworkPatch,
  backendChoice,
  backendChoicesView,
  backendPatch,
  allowNetworkRow,
  browserChoice,
  browserLabel,
  browserPatch,
  computerUsePage,
  backendBlockedStartText,
  backendBlockedText,
  fallbackBackendChoices,
  microsandboxBlocksStart,
  microsandboxProbeLines,
  sandboxFeatureInfoFor,
  sandboxFeatureLabelFor,
  sandboxStateInfoFor,
  stopConfirmFor,
  stoppingNoteFor,
  instanceActions,
  instanceAdmissionLine,
  instanceErrorAfter,
  instanceFailureText,
  instanceRowInfo,
  instanceRowTitle,
  instanceStateVisual,
  probeBlocksStart,
  probeVisual,
  sandboxControl,
  sandboxStatusPollMs,
  sameSandboxStatus,
  SANDBOX_STATUS_POLL_BUSY_MS,
  SANDBOX_STATUS_POLL_IDLE_MS,
  shotFromResult,
  shotMeta,
  showsBrowserChoice,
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
      probeBlocksStart(probeResult({ platformOk: false, ready: false, guidance: "电脑使用沙箱目前只在 Windows 上可用。" })),
      true,
    );
  });
  test("就绪：ready，无指引", () => {
    assert.deepEqual(probeVisual(probeResult()), { kind: "ready" });
  });

  test("未就绪：guidance 按行拆开，空行丢弃", () => {
    const visual = probeVisual(
      probeResult({ ready: false, featureState: "disabled", guidance: "第一行\n\n  第二行  \n第三行" }),
    );
    assert.deepEqual(visual, { kind: "not-ready", guidance: ["第一行", "第二行", "第三行"] });
  });

  test("未就绪而没有 guidance（理论外）：不给出空指引", () => {
    const visual = probeVisual(probeResult({ ready: false, guidance: null }));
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

  test("失败：只留主进程给的原因原话，不产图", () => {
    const shot = shotFromResult({ ok: false, error: "沙箱没有在运行，先启动沙箱再截图" });
    assert.deepEqual(shot, { kind: "failed", message: "沙箱没有在运行，先启动沙箱再截图" });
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

  test("microsandbox：归因是独立 VM，不套 L2b 的「独立登录会话」那句话", () => {
    for (const texts of [zh, en]) {
      const row = allowNetworkRow("microsandbox", texts);
      if (row.editable) assert.fail("microsandbox 这一轮断不了网，这一行必须是不可操作的");
      assert.equal(row.reason, texts.computerUse.allowNetworkLockedMicrosandbox);
      assert.equal(row.info, texts.computerUse.allowNetworkInfoLockedMicrosandbox);
    }
    const zhRow = allowNetworkRow("microsandbox", zh);
    if (!zhRow.editable) {
      assert.doesNotMatch(zhRow.reason, /登录会话/);
      assert.doesNotMatch(zhRow.info, /登录会话/);
      assert.match(zhRow.reason, /microVM/);
    }
    const enRow = allowNetworkRow("microsandbox", en);
    if (!enRow.editable) {
      assert.doesNotMatch(enRow.reason, /logon session/i);
      assert.doesNotMatch(enRow.info, /logon session/i);
      assert.match(enRow.reason, /Linux VM/);
    }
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
      sameSandboxStatus({ state: "error", message: "a" }, { state: "error", message: "b" }),
      false,
      "错误原话换了（重试失败的原因不同）也要刷",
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
 * 设置页派生层「按语言取到对应的那几句」（2026-11-28 双语）。
 *
 * 主进程把 `guidance` 交给人话、这里把它拆成行——中间不许再拼字，也不许换语言。
 * 所以给定 en / zh 两份主进程文案，派生出来的行必须逐条来自对应的那一份。
 */
describe("设置页派生层：guidance 跟界面语言走", () => {
  test("英文：拆出来的每一行都是英文，且无 CJK", () => {
    const texts = computerUseUiTexts("en");
    const visual = probeVisual(
      probeResult({
        ready: false,
        featureState: "disabled",
        guidance: [texts.guidanceHomeEdition, texts.guidanceVirtualizationOff].join(String.fromCharCode(10)),
      }),
    );
    assert.equal(visual.kind, "not-ready");
    const lines = visual.kind === "not-ready" ? visual.guidance : [];
    assert.equal(lines.length, 2);
    for (const line of lines) assert.doesNotMatch(line, /[一-鿿]/);
  });

  test("中文：同一份结构下逐条是中文原文", () => {
    const texts = computerUseUiTexts("zh");
    const visual = probeVisual(
      probeResult({
        ready: false,
        featureState: "disabled",
        guidance: [texts.guidanceHomeEdition, texts.guidanceVirtualizationOff].join(String.fromCharCode(10)),
      }),
    );
    const lines = visual.kind === "not-ready" ? visual.guidance : [];
    assert.deepEqual(lines, [texts.guidanceHomeEdition, texts.guidanceVirtualizationOff]);
  });
});


/**
 * microsandbox 的探测行：原因码由 messages 翻成界面语言，facts 只拼机器事实。
 * 同时钉住「flag 关 + 存的是 microsandbox」时它画成选中且锁住（与 qemu 同一形态）。
 */
describe("设置页派生层：microsandbox 探测与后端锁", () => {
  const probe = (overrides: Partial<MicrosandboxProbe> = {}): MicrosandboxProbe => ({
    ready: false,
    platform: "win32",
    whp: "enabled",
    msb: {
      present: false,
      path: "C:\Users\me\AppData\Roaming\orbita\microsandbox\bin\msb.exe",
      version: null,
      sha256: null,
      expectedVersion: null,
      expectedSha256: null,
    },
    template: { present: false, healthy: false, manifestPath: "", snapshot: null, bridgeVersion: null, error: null },
    blockers: [{ code: "msb-missing", facts: { expectedPath: "C:\msb.exe" } }],
    ...overrides,
  });

  test("ready 时只说一句已通过", () => {
    assert.deepEqual(microsandboxProbeLines(probe({ ready: true, blockers: [] }), zh), [zh.computerUse.microsandboxReady]);
    assert.deepEqual(microsandboxProbeLines(probe({ ready: true, blockers: [] }), en), [en.computerUse.microsandboxReady]);
  });

  test("原因码翻成界面语言，事实（路径）原样拼在后面", () => {
    const zhLines = microsandboxProbeLines(probe(), zh);
    assert.equal(zhLines.length, 1);
    assert.match(zhLines[0] ?? "", /没有找到可用的 msb\.exe/);
    assert.match(zhLines[0] ?? "", /C:\msb\.exe/);
    const enLines = microsandboxProbeLines(probe(), en);
    assert.match(enLines[0] ?? "", /No usable msb\.exe/);
    assert.doesNotMatch(enLines[0] ?? "", /[一-鿿]/);
  });

  test("flag 关 + 存的是 microsandbox：画成选中且锁住，启动被拦", () => {
    const view = backendChoicesView("microsandbox", computerUseBackendChoices(false, false));
    assert.equal(view.devBlocked, true);
    assert.equal(view.options.some((option) => option.id === "microsandbox" && option.locked), true);
    assert.equal(microsandboxBlocksStart("microsandbox", probe()), true);
    assert.equal(microsandboxBlocksStart("wsb", probe()), false);
  });

  test("探测还没完成 / 读取失败时也不许启动（只有拿到 ready 才放行）", () => {
    assert.equal(microsandboxBlocksStart("microsandbox", undefined), true);
    assert.equal(microsandboxBlocksStart("microsandbox", null), true);
    assert.equal(microsandboxBlocksStart("microsandbox", probe({ ready: false })), true);
    assert.equal(microsandboxBlocksStart("microsandbox", probe({ ready: true, blockers: [] })), false);
    assert.equal(microsandboxBlocksStart("wsb", undefined), false);
  });

  test("flag 关 + 存的是 microsandbox：警示说的是它自己的开关，不套 qemu 那句", () => {
    for (const texts of [zh, en]) {
      const blocked = backendBlockedText("microsandbox", texts);
      assert.equal(blocked, texts.computerUse.backendMicrosandboxBlocked);
      assert.match(blocked, /ORBITA_CU_MICROSANDBOX/);
      assert.doesNotMatch(blocked, /ORBITA_CU_DEV_BACKENDS/);
      assert.equal(backendBlockedText("qemu", texts), texts.computerUse.backendDevBlocked);
      assert.equal(
        backendBlockedStartText("microsandbox", texts),
        texts.computerUse.backendMicrosandboxBlockedStart,
      );
      assert.equal(backendBlockedStartText("qemu", texts), texts.computerUse.backendDevBlockedStart);
    }
  });

  test("停止语义按后端分支：microsandbox 说磁盘保留，WSB 的「关闭即丢弃」一个字不改", () => {
    for (const texts of [zh, en]) {
      assert.equal(stopConfirmFor("microsandbox", texts), texts.computerUse.stopConfirmMicrosandbox);
      assert.equal(stopConfirmFor("wsb", texts), texts.computerUse.stopConfirm);
      assert.equal(sandboxStateInfoFor("microsandbox", texts), texts.computerUse.sandboxStateInfoMicrosandbox);
      assert.equal(sandboxStateInfoFor("wsb", texts), texts.computerUse.sandboxStateInfo);
      assert.equal(sandboxFeatureInfoFor("microsandbox", texts), texts.computerUse.sandboxFeatureInfoMicrosandbox);
      assert.equal(sandboxFeatureInfoFor("wsb", texts), texts.computerUse.sandboxFeatureInfo);
      // 能力卡标题也按后端取：microsandbox 不能顶着「Windows Sandbox」这个标题
      assert.equal(sandboxFeatureLabelFor("microsandbox", texts), texts.computerUse.sandboxFeatureMicrosandbox);
      assert.equal(sandboxFeatureLabelFor("wsb", texts), texts.computerUse.sandboxFeature);
      assert.doesNotMatch(sandboxFeatureLabelFor("microsandbox", texts), /Windows/);
      assert.equal(stoppingNoteFor("stopping", "microsandbox", texts), texts.computerUse.stoppingNoteMicrosandbox);
      assert.equal(stoppingNoteFor("stopping", "wsb", texts), texts.computerUse.stoppingNote);
      assert.equal(stoppingNoteFor("running", "microsandbox", texts), null);
    }
  });

  test("后端列表拉取失败的回退：microsandbox 已启用（非 feature-disabled）时补进列表", () => {
    assert.deepEqual(fallbackBackendChoices(null).map((choice) => choice.id), ["wsb", "isolation-session"]);
    assert.deepEqual(
      fallbackBackendChoices(
        probe({ blockers: [{ code: "feature-disabled", facts: { env: "ORBITA_CU_MICROSANDBOX" } }] }),
      ).map((choice) => choice.id),
      ["wsb", "isolation-session"],
    );
    assert.deepEqual(
      fallbackBackendChoices(probe({ blockers: [{ code: "msb-missing", facts: {} }] })).map((choice) => choice.id),
      ["wsb", "isolation-session", "microsandbox"],
    );
  });
});

// ── 实例列表（PR2）──────────────────────────────────────────────

function instanceRow(overrides: Partial<SandboxInstanceRow> = {}): SandboxInstanceRow {
  return {
    instanceId: "msb-1",
    sessionId: "session-a",
    msbName: "orbita-test",
    hostPort: 51001,
    viewerPort: 51002,
    state: "running",
    createdAt: "2026-12-12T00:00:00.000Z",
    lastActive: "2026-12-12T00:00:00.000Z",
    templateId: "orbita-linux-desktop",
    error: null,
    ...overrides,
  };
}

describe("实例列表视图派生", () => {
  test("八档状态各有图标与文字，running / error 的色调是 accent / danger", () => {
    const states: SandboxInstanceState[] = [
      "creating",
      "starting",
      "running",
      "stopping",
      "stopped",
      "error",
      "orphan",
      "missing",
    ];
    for (const language of [en, zh]) {
      const labels = new Set(states.map((state) => instanceStateVisual(state, language).label));
      assert.equal(labels.size, states.length);
    }
    const running = instanceStateVisual("running", en);
    assert.equal(running.icon, "monitor");
    assert.equal(running.tone, "var(--color-accent)");
    const error = instanceStateVisual("error", en);
    assert.equal(error.icon, "triangle-alert");
    assert.equal(error.tone, "var(--color-danger)");
    assert.equal(instanceStateVisual("starting", en).spin, true);
  });

  test("接管来的实例标题说「接管自」，普通实例显示会话键", () => {
    assert.equal(instanceRowTitle(instanceRow(), en), "session-a");
    assert.equal(instanceRowTitle(instanceRow(), zh), "session-a");
    assert.equal(
      instanceRowTitle(instanceRow({ sessionId: "adopted:user-box", msbName: "user-box" }), en),
      "Adopted from user-box",
    );
    assert.match(instanceRowTitle(instanceRow({ sessionId: "adopted:user-box", msbName: "user-box" }), zh), /接管自/);
  });

  test("端口未知（孤儿行是 0）不给用户看 0", () => {
    assert.match(instanceRowInfo(instanceRow({ hostPort: 0, viewerPort: 0 }), zh), /端口未知/);
    assert.equal(instanceRowInfo(instanceRow(), zh), "桥端口 51001 · Viewer 端口 51002");
    assert.equal(instanceRowInfo(instanceRow(), en), "Bridge port 51001 · Viewer port 51002");
  });

  test("准入一句话：可用台数 / 台数到顶 / 内存不足（字节换 MB）", () => {
    const ok: SandboxAdmission = {
      ok: true,
      facts: { instances: 1, maxInstances: 2, totalBytes: 0, availableBytes: 0, reserveBytes: 0, instanceBytes: 0 },
    };
    assert.equal(instanceAdmissionLine(ok, en), "1 / 2 instances in use.");
    const limit: SandboxAdmission = { ok: false, code: "instance-limit", facts: { ...ok.facts, instances: 2 } };
    assert.match(instanceAdmissionLine(limit, en), /limit is reached/);
    const memory: SandboxAdmission = {
      ok: false,
      code: "insufficient-memory",
      facts: {
        instances: 0,
        maxInstances: 2,
        totalBytes: 64 * 1024 ** 3,
        availableBytes: 8 * 1024 ** 3,
        reserveBytes: 6 * 1024 ** 3,
        instanceBytes: 2048 * 1024 ** 2,
      },
    };
    const line = instanceAdmissionLine(memory, zh);
    assert.match(line, /可用 8192 MB/);
    assert.match(line, /预留 6144 MB/);
    assert.match(line, /需要 2048 MB/);
  });

  test("操作失败按原因码拼句子，reason 只作括注", () => {
    assert.equal(instanceFailureText({ code: "not-found", facts: {} }, en), "This instance was not found.");
    assert.equal(
      instanceFailureText({ code: "start-failed", facts: { reason: "msb: no such snapshot" } }, en),
      "Starting it failed. (msb: no such snapshot)",
    );
    assert.equal(
      instanceFailureText({ code: "instance-limit", facts: { instances: "2", maxInstances: "2" } }, en),
      "The instance limit is reached (2 / 2): destroy one first, or raise the limit.",
    );
  });

  test("按钮可用性：忙的档位不许叠动作，孤儿只能接管 / 销毁", () => {
    assert.deepEqual(instanceActions(instanceRow()), {
      canStop: true,
      canReset: true,
      canDestroy: true,
      canViewer: true,
      canAdopt: false,
    });
    assert.deepEqual(instanceActions(instanceRow({ state: "orphan", instanceId: "orphan:x", hostPort: 0, viewerPort: 0 })), {
      canStop: false,
      canReset: false,
      canDestroy: true,
      canViewer: false,
      canAdopt: true,
    });
    const busy = instanceActions(instanceRow({ state: "creating" }));
    assert.equal(busy.canStop || busy.canReset || busy.canDestroy || busy.canViewer, false);
    const stopped = instanceActions(instanceRow({ state: "stopped" }));
    assert.equal(stopped.canViewer, false);
    assert.equal(stopped.canStop, true);
    const missing = instanceActions(instanceRow({ state: "missing" }));
    assert.equal(missing.canStop, false);
    assert.equal(missing.canReset, false);
    assert.equal(missing.canDestroy, true);
  });

  test("操作失败后刷新列表：错误仍可见，直到下一次操作开始（PR2 F3）", () => {
    const failed = instanceErrorAfter(null, { kind: "operation-failed", text: "接管失败。" });
    assert.equal(failed, "接管失败。");
    // 操作后的 pull 成功不能把它抹掉（缺陷现场：60 ms 内就被清空）
    const afterRefresh = instanceErrorAfter(failed, { kind: "refresh-succeeded" });
    assert.equal(afterRefresh, "接管失败。");
    // 刷新自己失败：换成「读取失败」的句子，不是两个都丢
    assert.equal(instanceErrorAfter(afterRefresh, { kind: "refresh-failed", text: "读取实例列表失败。" }), "读取实例列表失败。");
    // 下一次操作开始才清
    assert.equal(instanceErrorAfter("读取实例列表失败。", { kind: "operation-started" }), null);
  });

  test("实例列表的刷新成功不清错误（源码守卫）", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const view = readFileSync(join(here, "SettingsView.tsx"), "utf8");
    const start = view.indexOf("function InstancesGroup");
    const end = view.indexOf("function GuardGroup");
    assert.ok(start > 0 && end > start, "找不到 InstancesGroup");
    const group = view.slice(start, end);
    assert.ok(!group.includes("setError(null)"), "InstancesGroup 里又出现了 setError(null)：错误会被刷新清掉");
    assert.equal(
      group.split('{ kind: "refresh-succeeded" }').length - 1,
      1,
      "pull 成功只走 refresh-succeeded（保留错误）",
    );
    assert.match(group, /kind: "operation-started"/, "用户下一次操作开始时清错误");
  });
});

/**
 * 「沙箱浏览器」这一行画不画（2026-12-13 首期验收 F3）。
 *
 * microsandbox 的 guest 把 edge/auto/chrome 一律当 chromium，这一行选了也不生效；继续画
 * 就是让用户以为能选。WSB / L2b / L3 照旧（它们的桥真的读这个选择）。
 */
describe("showsBrowserChoice：microsandbox 不画「沙箱浏览器」行", () => {
  test("microsandbox 不画；其余后端照旧", () => {
    assert.equal(showsBrowserChoice("microsandbox"), false);
    for (const backend of ["wsb", "isolation-session", "qemu"] as const) {
      assert.equal(showsBrowserChoice(backend), true, backend);
    }
  });

  test("源码守卫：SettingsView 里那一行真的挂在这个谓词上（别只改谓词不改界面）", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const view = readFileSync(join(here, "SettingsView.tsx"), "utf8");
    const row = view.indexOf("name={t.computerUse.browser}");
    assert.ok(row > 0, "找不到「沙箱浏览器」那一行");
    // 它前面最近的一段必须是 showsBrowserChoice(backend) && ( 开始的包裹
    const before = view.slice(Math.max(0, row - 600), row);
    assert.match(
      before,
      /showsBrowserChoice\(backend\) && \(/,
      "「沙箱浏览器」行没有挂在 showsBrowserChoice(backend) 上：microsandbox 下又会被画出来",
    );
    // WSB 侧的原文不动：chip 组、label、aria 都还在（条件只包住这一行）
    const after = view.slice(row, row + 900);
    assert.match(after, /role="group" aria-label=\{t\.computerUse\.browserAria\}/);
    assert.match(after, /browserLabel\(choice, t\.computerUse\.browserAuto\)/);
  });
});
