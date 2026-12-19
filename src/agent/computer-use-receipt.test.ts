/**
 * agent 侧回执渲染的契约测试（H5 阶段 2）。
 *
 * 主进程只回 receipt / reason；这里锁三件事：
 *   1. 代表性成功路径在中英两种界面下都说出完整的话；
 *   2. 代表性失败原因码都能翻成一句话（不是空串）；
 *   3. 英文输出不含 CJK，且输入框里的原文（可能是密码）不进回执。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { computerUseFailureMessage, computerUseReceiptText } from "./computer-use-receipt.ts";
import { COMPUTER_USE_DIALOG_PENDING_ERROR_CODE, type ComputerUseFailure, type ComputerUseToolOutcome } from "../shared/computer-use.ts";
import { computerUseUiTexts } from "../shared/computer-use-texts.ts";

type Success = Extract<ComputerUseToolOutcome, { ok: true }>;
type Failure = Extract<ComputerUseToolOutcome, { ok: false }>;

const CJK = /[\u4e00-\u9fff]/;

const ok = (receipt: Success["receipt"]): Success => ({ ok: true, ...(receipt === undefined ? {} : { receipt }) });
const fail = (reason: ComputerUseFailure, extra: Partial<Failure> = {}): Failure => ({
  ok: false,
  reason,
  ...extra,
});

describe("成功回执：中英两种界面", () => {
  test("桌面截图：尺寸与两套像素都在", () => {
    const outcome = ok({
      code: "desktop-shot",
      params: { width: 1280, height: 720, nativeWidth: 2560, nativeHeight: 1440 },
    });
    const zh = computerUseReceiptText(outcome, "zh");
    const en = computerUseReceiptText(outcome, "en");
    assert.match(zh, /1280×720/);
    assert.match(zh, /2560×1440/);
    assert.match(en, /1280×720/);
    assert.doesNotMatch(en, CJK);
  });

  test("点击：按钮、坐标、交付档位都在，英文无 CJK", () => {
    const outcome = ok({
      code: "click",
      params: { button: "left", double: false, x: 200, y: 400, delivery: "unverifiable", noEvidence: false },
    });
    const zh = computerUseReceiptText(outcome, "zh");
    const en = computerUseReceiptText(outcome, "en");
    assert.match(zh, /200, 400/);
    assert.match(en, /200, 400/);
    assert.match(en, /Do not immediately repeat/i);
    assert.doesNotMatch(en, CJK);
  });

  test("打字只报字符数：输入原文（可能是密码）不进回执", () => {
    const outcome = ok({ code: "typed", params: { chars: 8, delivery: "unverifiable", noEvidence: false } });
    for (const language of ["zh", "en"] as const) {
      const text = computerUseReceiptText(outcome, language);
      assert.match(text, /8/);
      assert.doesNotMatch(text, /hunter2/);
    }
  });

  test("UIA 清单：标题、代次、控件行与遮罩提示都在", () => {
    const outcome = ok({
      code: "uia-list",
      uiaList: {
        hwnd: 4321,
        window: { title: "Untitled - Notepad", className: "Notepad" },
        generation: 4,
        mode: "full",
        items: [
          {
            ref: "g4:r1",
            stableId: "s1",
            name: "Text editor",
            controlType: "document",
            automationId: "15",
            className: "Edit",
            x: 0,
            y: 0,
            w: 800,
            h: 600,
            patterns: ["value"],
            enabled: true,
            offscreen: false,
            isPassword: false,
          },
        ],
        removed: [],
        unchanged: 0,
        rectMoved: 0,
        truncated: false,
        passwordFields: 1,
        editFields: 1,
      },
    });
    const en = computerUseReceiptText(outcome, "en");
    assert.match(en, /Untitled - Notepad/);
    assert.match(en, /g4:r1/);
    assert.match(en, /password/i);
    assert.doesNotMatch(en, CJK);
  });

  test("核对结果：匹配 / 未匹配 / 做不到三支都有下一步", () => {
    const matched = ok({
      code: "verify",
      verification: { kind: "url-contains", matched: true, detail: "the URL contains the fragment" },
    });
    const mismatch = ok({
      code: "verify",
      verification: { kind: "url-contains", matched: false, detail: "the URL is about:blank", nextRung: "observe" },
    });
    const unsupported = ok({
      code: "verify",
      verification: { kind: "text-contains", matched: null, detail: "no CDP lane", nextRung: "user" },
    });
    assert.match(computerUseReceiptText(matched, "zh"), /URL/);
    assert.match(computerUseReceiptText(mismatch, "en"), /about:blank/);
    assert.match(computerUseReceiptText(unsupported, "en"), /cannot check/i);
  });

  test("交接结局：完成说等了几秒，取消说没执行", () => {
    const done = ok({ code: "handoff", params: { decision: "done", seconds: 42, source: "answered" } });
    const cancelled = ok({ code: "handoff", params: { decision: "cancelled", seconds: 0, source: "cancelled" } });
    assert.match(computerUseReceiptText(done, "zh"), /42/);
    assert.match(computerUseReceiptText(cancelled, "en"), /cancel/i);
  });

  test("sandbox_*：导航 / 提取 / 下载 / 标签页都按事实拼句", () => {
    const nav = ok({
      code: "nav-opened",
      params: { url: "https://example.com/", title: "Example", ms: 120, warning: "" },
    });
    const extract = ok({
      code: "extract",
      params: { body: "hello", total: 5, truncated: false, warning: "", noSelector: false },
    });
    const download = ok({
      code: "download",
      params: { selector: "#export", hostDir: "C:\\out\\downloads" },
      files: ["C:\\out\\downloads\\a.csv"],
      quarantined: [],
    });
    const tabs = ok({
      code: "tabs",
      params: { op: "list", active: 0 },
      tabs: [{ index: 0, url: "https://example.com/", title: "Example", active: true }],
    });
    assert.match(computerUseReceiptText(nav, "en"), /https:\/\/example\.com\//);
    assert.match(computerUseReceiptText(extract, "en"), /hello/);
    assert.match(computerUseReceiptText(download, "en"), /a\.csv/);
    assert.match(computerUseReceiptText(tabs, "en"), /Example/);
  });

  test("回执收口：failureKind / safeStop 由 agent 层追加（主进程只回字段）", () => {
    const outcome: Success = {
      ...ok({ code: "click", params: { button: "left", x: 1, y: 2, delivery: "suspected_noop" } }),
      failureKind: "noop",
      nextRung: "observe",
      safeStop: { blockedUntilResume: true, invalidCount: 3, signature: "click@1,2" },
    };
    const zh = computerUseReceiptText(outcome, "zh");
    assert.match(zh, /failureKind=noop/);
    assert.match(zh, /3/);
  });
});

describe("失败原因：代表性原因码都有完整的话", () => {
  const cases: ReadonlyArray<{ reason: ComputerUseFailure; en: RegExp }> = [
    { reason: { code: "request-cancelled" }, en: /cancel/i },
    { reason: { code: "hold-expired", params: { seconds: 15 } }, en: /15/ },
    { reason: { code: "safe-stop-blocked", params: { count: 3 } }, en: /3/ },
    { reason: { code: "uia-focus-removed" }, en: /focus/i },
    { reason: { code: "wrong-lane", params: { action: "click", lane: "pixel" } }, en: /pixel/i },
    { reason: { code: "invalid-region" }, en: /region/i },
    {
      reason: { code: "mask-unavailable", params: { variant: "stale", ageSeconds: 90, ttlSeconds: 60 } },
      en: /password/i,
    },
    { reason: { code: "consent-denied" }, en: /denied/i },
    { reason: { code: "consent-denied-unanswered" }, en: /no answer/i },
    { reason: { code: "consent-stopped" }, en: /stopped/i },
    { reason: { code: "consent-main-session-only" }, en: /main/i },
    { reason: { code: "consent-unattended" }, en: /automation/i },
    { reason: { code: "lease-busy", params: { owner: "Session A" } }, en: /Session A/ },
    { reason: { code: "lease-queue-full", params: { owner: "Session A", limit: 8 } }, en: /8/ },
    { reason: { code: "lease-timeout", params: { owner: "Session A" } }, en: /Session A/ },
    { reason: { code: "lease-revoked", params: { reason: "app exiting" } }, en: /app exiting/ },
    { reason: { code: "guest-error", detail: "选择器「#x」没有匹配到元素" }, en: /selector/i },
    { reason: { code: "internal-error", detail: "boom" }, en: /boom/ },
    { reason: { code: "pdf-missing", params: { path: "C:\\out" } }, en: /C:\\out/ },
    {
      reason: { code: "download-quarantined", params: { selector: "#x", files: ["a.exe"], reasons: ["high-risk-type"] } },
      en: /a\.exe/,
    },
    // 阶段 1 的启动失败码也走同一层（自动启沙箱失败）
    { reason: { code: "start-failed", detail: "VM 起不来" }, en: /error|sandbox|log/i },
    { reason: { code: "qemu-vm-files-missing", params: { missing: ["a.qcow2"] } }, en: /qemu|VM|image/i },
  ];

  for (const item of cases) {
    test(`${item.reason.code}：英文完整、无 CJK；中文非空`, () => {
      const outcome = fail(item.reason);
      const en = computerUseFailureMessage(outcome, "en", { toolName: "sandbox-click" });
      const zh = computerUseFailureMessage(outcome, "zh", { toolName: "sandbox-click" });
      assert.ok(en.trim() !== "", item.reason.code);
      assert.doesNotMatch(en, CJK, `${item.reason.code}: ${en}`);
      assert.ok(zh.trim() !== "", item.reason.code);
      assert.match(en, item.en, `${item.reason.code}: ${en}`);
    });
  }

  test("密码框拒绝优先认 errorCode：不依赖文案词根", () => {
    const outcome = fail({ code: "guest-error", detail: "request denied" }, { errorCode: "password-field" });
    const zh = computerUseFailureMessage(outcome, "zh");
    assert.match(zh, /密码框/);
    assert.doesNotMatch(zh, /request denied/);
  });

  test("failureKind 一行仍由 agent 层追加（位置与迁移前一致）", () => {
    const outcome = fail({ code: "guest-error", detail: "no such element" }, { failureKind: "selector", nextRung: "observe" });
    assert.match(computerUseFailureMessage(outcome, "en"), /\[failureKind=selector nextRung=observe\]/);
  });

  test("窗口截图失败：候选窗口作为事实追加在原因后面", () => {
    const outcome = fail(
      { code: "guest-error", detail: "没找到那个窗口" },
      {
        candidates: [{ hwnd: 4321, title: "Edge - 新建标签页", process: "msedge", className: "", x: 0, y: 0, w: 0, h: 0, minimized: false, visible: true }],
      },
    );
    const zh = computerUseFailureMessage(outcome, "zh");
    assert.match(zh, /hwnd 4321/);
    assert.match(zh, /Edge - 新建标签页/);
  });
});

describe("守卫", () => {
  test("outcome 没有 text / error 兼容字段（主进程只回 receipt / reason）", () => {
    const ok: ComputerUseToolOutcome = { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
    const bad: ComputerUseToolOutcome = { ok: false, reason: { code: "internal-error" } };
    assert.equal("text" in ok, false);
    assert.equal("error" in bad, false);
    assert.equal(computerUseReceiptText({ ok: true }, "zh"), "");
  });

  test("dialog-pending 由 formatter 按 errorCode + dialog 组句（zh/en）", () => {
    const outcome: ComputerUseToolOutcome = {
      ok: false,
      reason: { code: "guest-error", detail: "当前标签页还有一个未处理的 JS 对话框（alert）" },
      errorCode: COMPUTER_USE_DIALOG_PENDING_ERROR_CODE,
      recoverable: true,
      dialog: { type: "alert", message: "m", handled: false },
    };
    assert.match(computerUseFailureMessage(outcome, "zh"), /sandbox_dialog/);
    const en = computerUseFailureMessage(outcome, "en");
    assert.match(en, /sandbox_dialog/);
    assert.doesNotMatch(en, CJK);
  });

  test("guest 超时 / 桥协议错 / guest 拒绝都在 formatter 组句（en 无 CJK）", () => {
    const timeout = fail({ code: "guest-timeout", params: { action: "cdp-nav", timeoutMs: 45_000 } });
    assert.match(computerUseFailureMessage(timeout, "zh"), /沙箱里的浏览器没有响应/);
    const enTimeout = computerUseFailureMessage(timeout, "en");
    assert.match(enTimeout, /timed out after 45s/);
    assert.doesNotMatch(enTimeout, CJK);

    const protocol = fail({ code: "guest-protocol-error", params: { variant: "shot-shape" } });
    assert.match(computerUseFailureMessage(protocol, "zh"), /截图响应缺字段/);
    const enProtocol = computerUseFailureMessage(protocol, "en");
    assert.match(enProtocol, /screenshot reply is missing fields/);
    assert.doesNotMatch(enProtocol, CJK);

    const empty = fail({ code: "guest-error" });
    assert.equal(computerUseFailureMessage(empty, "en"), computerUseUiTexts("en").bridgeNoReason);
  });

  test("guest-transport-error：zh 保留 raw TCP 原因，en 不露 CJK 且尽量保留可映射原因", () => {
    const mappable = fail({
      code: "guest-transport-error",
      params: { action: "cdp-nav" },
      detail: "沙箱里的 Edge 没有在运行（或已经退出）",
    });
    const zhMappable = computerUseFailureMessage(mappable, "zh");
    assert.match(zhMappable, /沙箱里的 Edge 没有在运行/);
    assert.match(zhMappable, /cdp-nav/);
    const enMappable = computerUseFailureMessage(mappable, "en");
    assert.doesNotMatch(enMappable, CJK);
    assert.match(enMappable, /current page has been reset/i);

    const generic = fail({
      code: "guest-transport-error",
      params: { action: "screenshot" },
      detail: "连接被关",
    });
    assert.match(computerUseFailureMessage(generic, "zh"), /连接被关/);
    const enGeneric = computerUseFailureMessage(generic, "en");
    assert.doesNotMatch(enGeneric, CJK);
    assert.match(enGeneric, /Details are in the application log/);

    const ascii = fail({
      code: "guest-transport-error",
      params: { action: "click" },
      detail: "ECONNREFUSED",
    });
    assert.match(computerUseFailureMessage(ascii, "zh"), /ECONNREFUSED/);
    assert.match(computerUseFailureMessage(ascii, "en"), /ECONNREFUSED/);
  });
});

// ── 全量 golden：每个 ComputerUseReceiptCode / 工具失败码都要有中英两份 ──────────

import type { ComputerUseReceipt, ComputerUseReceiptCode } from "../shared/computer-use.ts";

const RECEIPTS: Record<ComputerUseReceiptCode, ComputerUseReceipt> = {
  "desktop-shot": { code: "desktop-shot", params: { width: 1280, height: 720, nativeWidth: 2560, nativeHeight: 1440 } },
  "window-shot": {
    code: "window-shot",
    params: { title: "Edge", hwnd: 4321, width: 800, height: 600, nativeWidth: 1600, nativeHeight: 1200, restored: false },
  },
  click: { code: "click", params: { button: "left", double: false, x: 10, y: 20, delivery: "unverifiable", noEvidence: false } },
  typed: { code: "typed", params: { chars: 5, delivery: "unverifiable", noEvidence: false } },
  key: { code: "key", params: { key: "enter", delivery: "unverifiable", noEvidence: false } },
  scroll: { code: "scroll", params: { deltaY: 3, x: 10, y: 20, delivery: "unverifiable", noEvidence: false } },
  "uia-list": {
    code: "uia-list",
    uiaList: {
      hwnd: 4321,
      window: { title: "Notepad", className: "Notepad" },
      generation: 2,
      mode: "full",
      items: [],
      removed: [],
      unchanged: 0,
      rectMoved: 0,
      truncated: false,
      passwordFields: 0,
      editFields: 0,
    },
  },
  "uia-act": {
    code: "uia-act",
    uiaAct: { hwnd: 4321, action: "invoke", usedPattern: "invoke", name: "OK", controlType: "button", autoSetFocus: true, elapsedMs: 7 },
    params: { delivery: "confirmed", noEvidence: false },
  },
  "uia-find-missing": { code: "uia-find-missing", params: { property: "name", value: "Missing" } },
  "uia-find-found": {
    code: "uia-find-found",
    params: { name: "Save", controlType: "button", property: "name", value: "Save", scrolled: true },
  },
  "uia-wait": {
    code: "uia-wait",
    params: { condition: "exists", matched: true, timedOut: false, polls: 3, elapsedMs: 120, state: "{\"exists\":true}" },
  },
  "uia-wm": {
    code: "uia-wm",
    uiaWm: { hwnd: 4321, action: "type", targetHwnd: 99, name: "Edit", controlType: "edit", posted: 5, expected: 5, verified: true, elapsedMs: 4 },
    params: { delivery: "confirmed" },
  },
  "win-act": {
    code: "win-act",
    winAct: { action: "activate", hwnd: 4321, title: "Notepad", activated: true, newWindows: [], newWindowCount: 0 },
  },
  dialog: { code: "dialog", dialogReply: { action: "fill", dialogKind: "open", title: "Open", pathSet: true } },
  clipboard: { code: "clipboard", clipboardReply: { action: "read", hasText: true, length: 5, text: "hello" } },
  verify: {
    code: "verify",
    verification: { kind: "url-contains", matched: true, detail: "the URL contains the fragment" },
  },
  status: {
    code: "status",
    statusFacts: {
      backend: "wsb",
      state: "running",
      running: true,
      bridgeVersion: "0.18.0",
      capabilities: null,
      isolationTier: "l1",
      idleStopInMs: 90000,
      lease: null,
      probeReady: true,
    },
  },
  handoff: { code: "handoff", params: { decision: "done", seconds: 3, source: "answered" } },
  "nav-opened": { code: "nav-opened", params: { url: "https://example.com/", title: "Example", ms: 120, warning: "" } },
  observe: { code: "observe", params: { url: "https://example.com/", title: "Example", body: "hello", truncated: false }, elements: [] },
  "page-click": {
    code: "page-click",
    params: { action: "left", tag: "button", label: "Go", selector: "#go", x: "10", y: "20", url: "https://example.com/" },
  },
  "page-type": { code: "page-type", params: { chars: 5, selector: "#q", clear: true, fieldChars: 5, expected: 5, submitted: false, outcome: "confirmed" } },
  extract: { code: "extract", params: { body: "hello", total: 5, truncated: false, warning: "", noSelector: false } },
  wait: { code: "wait", params: { selector: "#go", appeared: true, waited: "120 ms" } },
  "page-shot": {
    code: "page-shot",
    params: { url: "https://example.com/", title: "Example", width: 1280, height: 720, nativeWidth: 1280, nativeHeight: 720 },
  },
  upload: { code: "upload", params: { fileName: "a.pdf", selector: "#file", guestFileName: "a.pdf" } },
  download: { code: "download", params: { selector: "#x", hostDir: "C:\out" }, files: ["C:\out\a.txt"], quarantined: [] },
  tabs: { code: "tabs", params: { op: "list", active: 0 }, tabs: [{ index: 0, url: "https://example.com/", title: "Example", active: true }] },
  "page-key": { code: "page-key", params: { key: "enter", repeat: 1 } },
  reload: { code: "reload", params: { ms: 120, warning: "" } },
  "page-scroll": { code: "page-scroll", params: { deltaY: 3, where: "viewport" } },
  select: { code: "select", params: { selector: "#c", value: "cn", label: "China" } },
  "dialog-policy": { code: "dialog-policy", params: { auto: true } },
  "dialog-none": { code: "dialog-none", params: { last: "", message: "", action: "" } },
  "dialog-handled": { code: "dialog-handled", params: { type: "alert", message: "hi", action: "accept" } },
  "pdf-done": { code: "pdf-done", params: { path: "C:\out\a.pdf", bytes: "2048 bytes" } },
};

describe("全量 golden：所有 receipt code 在中英两种界面下都成句", () => {
  for (const code of Object.keys(RECEIPTS) as ComputerUseReceiptCode[]) {
    test(`${code}: zh 非空、en 非空且无 CJK`, () => {
      const outcome = ok(RECEIPTS[code]);
      const zh = computerUseReceiptText(outcome, "zh");
      const en = computerUseReceiptText(outcome, "en");
      assert.ok(zh.trim() !== "", `${code} zh 是空串`);
      assert.ok(en.trim() !== "", `${code} en 是空串`);
      assert.doesNotMatch(en, CJK, `${code}: ${en}`);
    });
  }
});

type ToolFailureCode =
  | "request-cancelled"
  | "hold-expired"
  | "safe-stop-blocked"
  | "uia-focus-removed"
  | "wrong-lane"
  | "invalid-region"
  | "mask-unavailable"
  | "consent-denied"
  | "consent-denied-unanswered"
  | "consent-stopped"
  | "consent-main-session-only"
  | "consent-unattended"
  | "lease-busy"
  | "lease-queue-full"
  | "lease-timeout"
  | "lease-revoked"
  | "guest-error"
  | "internal-error"
  | "pdf-missing"
  | "download-quarantined"
  | "start-failed"
  | "screenshot-failed"
  | "qemu-vm-files-missing"
  | "qemu-no-free-ports";

const TOOL_FAILURES: Record<ToolFailureCode, ComputerUseFailure> = {
  "request-cancelled": { code: "request-cancelled" },
  "hold-expired": { code: "hold-expired", params: { seconds: 15 } },
  "safe-stop-blocked": { code: "safe-stop-blocked", params: { count: 3 } },
  "uia-focus-removed": { code: "uia-focus-removed" },
  "wrong-lane": { code: "wrong-lane", params: { action: "click", lane: "pixel" } },
  "invalid-region": { code: "invalid-region" },
  "mask-unavailable": { code: "mask-unavailable", params: { variant: "stale", ageSeconds: 90, ttlSeconds: 60 } },
  "consent-denied": { code: "consent-denied" },
  "consent-denied-unanswered": { code: "consent-denied-unanswered" },
  "consent-stopped": { code: "consent-stopped" },
  "consent-main-session-only": { code: "consent-main-session-only" },
  "consent-unattended": { code: "consent-unattended" },
  "lease-busy": { code: "lease-busy", params: { owner: "Session A" } },
  "lease-queue-full": { code: "lease-queue-full", params: { owner: "Session A", limit: 8 } },
  "lease-timeout": { code: "lease-timeout", params: { owner: "Session A", waitedMs: 30000 } },
  "lease-revoked": { code: "lease-revoked", params: { reason: "app exiting" } },
  "guest-error": { code: "guest-error", detail: "选择器「#x」没有匹配到元素" },
  "internal-error": { code: "internal-error", detail: "boom" },
  "pdf-missing": { code: "pdf-missing", params: { path: "C:\out" } },
  "download-quarantined": { code: "download-quarantined", params: { selector: "#x", files: ["a.exe"], reasons: ["high-risk-type"] } },
  "start-failed": { code: "start-failed", detail: "Windows sandbox launcher exited with code 5" },
  "screenshot-failed": { code: "screenshot-failed", detail: "The handle is invalid." },
  "qemu-vm-files-missing": { code: "qemu-vm-files-missing", params: { missing: ["C:\\p3\\desktop.qcow2"] } },
  "qemu-no-free-ports": { code: "qemu-no-free-ports", params: { range: "6200..6400" } },
};

describe("全量 golden：所有工具失败码在中英两种界面下都成句", () => {
  for (const code of Object.keys(TOOL_FAILURES) as ToolFailureCode[]) {
    test(`${code}: zh 非空、en 非空且无 CJK`, () => {
      const outcome = fail(TOOL_FAILURES[code]);
      const zh = computerUseFailureMessage(outcome, "zh", { toolName: "sandbox-click" });
      const en = computerUseFailureMessage(outcome, "en", { toolName: "sandbox-click" });
      assert.ok(zh.trim() !== "", `${code} zh 是空串`);
      assert.ok(en.trim() !== "", `${code} en 是空串`);
      assert.doesNotMatch(en, CJK, `${code}: ${en}`);
    });
  }

  test("结构化启动失败走 params 映射，细节不丢", () => {
    const en = computerUseFailureMessage(fail(TOOL_FAILURES["qemu-vm-files-missing"]), "en");
    assert.match(en, /desktop\.qcow2/, en);
    const ports = computerUseFailureMessage(fail(TOOL_FAILURES["qemu-no-free-ports"]), "en");
    assert.match(ports, /6200\.\.6400/, ports);
  });

  test("generic start-failed：ASCII raw detail 原样保留，中文 detail 在英文下安全翻译", () => {
    const ascii = computerUseFailureMessage(fail(TOOL_FAILURES["start-failed"]), "en");
    assert.equal(ascii, "Windows sandbox launcher exited with code 5");
    const zhDetail = computerUseFailureMessage(fail({ code: "start-failed", detail: "VM 起不来" }), "en");
    assert.doesNotMatch(zhDetail, CJK, zhDetail);
  });
});
