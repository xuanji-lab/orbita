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
import type { ComputerUseFailure, ComputerUseToolOutcome } from "../shared/computer-use.ts";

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

describe("兼容与守卫", () => {
  test("旧夹具只有 text / error：formatter 仍能渲染（不把模型拿到空串）", () => {
    assert.equal(computerUseReceiptText({ ok: true, text: "legacy text" }, "zh"), "legacy text");
    assert.match(computerUseFailureMessage({ ok: false, error: "legacy error" }, "zh"), /legacy error/);
  });
});
