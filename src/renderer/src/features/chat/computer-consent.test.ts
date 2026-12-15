/**
 * 电脑使用授权的纯派生层（computer-consent.ts）：三段状态各自对应哪张 UI 元素。
 *
 * 这些断言就是两张 UI 的契约：未授权 / 等回答 / 已允许 / 已拒绝 四种形态下，
 * 确认行与记录行分别出不出现、挂在哪一条工具调用下面。
 */
import test, { describe } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import {
  consentRecordKind,
  firstComputerUseToolCallId,
  groupHoldsPendingAsk,
  isComputerUseToolName,
  pendingComputerUseToolCallId,
  effectiveConsentSource,
  pendingConsentAsks,
  shouldShowConsentAskFallback,
  showsConsentStatusLine,
} from "./computer-consent.ts";

/** 一条 assistant 消息（带 n 个工具调用） */
function assistantToolCalls(id: string, calls: Array<{ id: string; name: string }>): TranscriptItem {
  return {
    role: "assistant",
    id,
    timestamp: 1,
    content: calls.map((call) => ({ type: "toolCall", toolCallId: call.id, toolName: call.name, input: {} })),
  } as unknown as TranscriptItem;
}

/** 一条工具结果 */
function toolResult(id: string, name: string, status: "running" | "success" | "error"): TranscriptItem {
  return {
    role: "tool",
    id: `r-${id}`,
    toolCallId: id,
    toolName: name,
    timestamp: 2,
    status,
    content: [],
  } as unknown as TranscriptItem;
}

const TRANSCRIPT: TranscriptItem[] = [
  assistantToolCalls("a1", [
    { id: "t0", name: "bash" },
    { id: "t1", name: "computer_screenshot" },
  ]),
  toolResult("t0", "bash", "success"),
  assistantToolCalls("a2", [{ id: "t2", name: "sandbox_navigate" }]),
  toolResult("t1", "computer_screenshot", "success"),
];

test("工具名：computer_* 与 sandbox_* 才算电脑操作，别的（bash / read）不算", () => {
  assert.equal(isComputerUseToolName("computer_screenshot"), true);
  assert.equal(isComputerUseToolName("computer_uia"), true);
  assert.equal(isComputerUseToolName("sandbox_navigate"), true);
  assert.equal(isComputerUseToolName("bash"), false);
  assert.equal(isComputerUseToolName("computer"), false);
  assert.equal(isComputerUseToolName("read_task"), false);
});

test("第一处电脑工具调用：名额给最早那条（记录行的挂点），不问它有没有结果", () => {
  assert.equal(firstComputerUseToolCallId(TRANSCRIPT), "t1");
  assert.equal(firstComputerUseToolCallId([]), null);
});

test("正在等授权的调用：最后一条还没有结果的（确认行的挂点，注意它不是 running）；都落定就是 null", () => {
  // t2 还没有结果 → 它是正在跑的那条
  assert.equal(pendingComputerUseToolCallId(TRANSCRIPT), "t2");
  // 加一条 running 的结果帧 → 它才是最靠后、还在等授权的那条
  const withRunning = [
    ...TRANSCRIPT,
    assistantToolCalls("a3", [{ id: "t3", name: "computer_click" }]),
    toolResult("t3", "computer_click", "running"),
  ];
  assert.equal(pendingComputerUseToolCallId(withRunning), "t3");
  // 全部落定 → 没有确认行的挂点（落在 footer 兜底位）
  const settled = [...TRANSCRIPT, assistantToolCalls("a3", [{ id: "t2", name: "sandbox_navigate" }]), toolResult("t2", "sandbox_navigate", "success")];
  assert.equal(pendingComputerUseToolCallId(settled), null);
});

test("记录行：只在第一处电脑调用下面画，且 unset（撤销后）整行消失", () => {
  assert.equal(consentRecordKind("allowed", "answered", "t1", "t1"), "allowed");
  assert.equal(consentRecordKind("denied", "answered", "t1", "t1"), "denied");
  // 不是挂点：别的工具行（哪怕也是电脑工具）下面不重复画
  assert.equal(consentRecordKind("allowed", "answered", "t2", "t1"), null);
  assert.equal(consentRecordKind("allowed", "answered", "t0", "t1"), null);
  // 撤销 / 从没问过：没有记录可画
  assert.equal(consentRecordKind("unset", "revoked", "t1", "t1"), null);
  // 转录里还没有电脑工具：没有挂点
  assert.equal(consentRecordKind("allowed", "answered", "t1", null), null);
});

test("记录行分「你拒绝了」与「没人回答」（2026-11-28 验收 P3-1）", () => {
  // 用户亲手点拒绝
  assert.equal(consentRecordKind("denied", "answered", "t1", "t1"), "denied");
  // 120s 没人答 / 窗口全关没人可问：不是用户拒绝
  assert.equal(consentRecordKind("denied", "timeout", "t1", "t1"), "unanswered");
  assert.equal(consentRecordKind("denied", "unavailable", "t1", "t1"), "unanswered");
  // 重开后的会话分不出来（source 缺席）：按「已拒绝」画，不编原因
  assert.equal(consentRecordKind("denied", null, "t1", "t1"), "denied");
});

test("乙的状态行：只有已允许才出现（未授权交给甲，拒绝不常驻打扰）", () => {
  assert.equal(showsConsentStatusLine("allowed"), true);
  assert.equal(showsConsentStatusLine("unset"), false);
  assert.equal(showsConsentStatusLine("denied"), false);
});

/**
 * 2026-11-27 真机验收的阻塞级 bug：确认行两处让位、结果两处都不画。
 * 这里的断言钉住两个新规则——兜底位只认「行内登记过没有」，分组里有挂起提问必须强制展开。
 */
describe("确认行的避让与折叠兜底", () => {
  test("兜底位：没有登记就画（哪怕 ask 带着 toolCallId——行内可能根本没画出来）", () => {
    assert.equal(shouldShowConsentAskFallback({ requestId: "r1" }, new Set()), true);
  });

  test("兜底位：行内为同一个提问登记了就不画；登记的是别的提问也不影响", () => {
    assert.equal(shouldShowConsentAskFallback({ requestId: "r1" }, new Set(["r1"])), false);
    assert.equal(shouldShowConsentAskFallback({ requestId: "r1" }, new Set(["r0"])), true);
    assert.equal(shouldShowConsentAskFallback(null, new Set()), false);
  });

  test("分组里有挂起提问 → 强制展开；提问结了就恢复", () => {
    assert.equal(groupHoldsPendingAsk(["a", "b", "c"], "b"), true);
    assert.equal(groupHoldsPendingAsk(["a", "b"], null), false);
    assert.equal(groupHoldsPendingAsk(["a", "b"], "z"), false);
    assert.equal(groupHoldsPendingAsk([], "z"), false);
  });
});

/**
 * 2026-11-28 验收 P3-2：刷新后「超时」不能又变回「你拒绝了」。来源呢：实时 > 盘上 > answered。
 */
test("effectiveConsentSource：实时优先；没有实时就取盘上的；老文件缺席按 answered；unset 没有来源", () => {
  assert.equal(effectiveConsentSource("denied", "timeout", "answered"), "timeout");
  assert.equal(effectiveConsentSource("denied", null, "timeout"), "timeout", "刷新后从 meta 读回来");
  assert.equal(effectiveConsentSource("denied", null, null), "answered", "老会话文件没有这个键");
  assert.equal(effectiveConsentSource("allowed", null, "answered"), "answered");
  assert.equal(effectiveConsentSource("unset", "revoked", "timeout"), null);
});

/**
 * P3-1：「没人回答」不能沿用 success 绿。样式断言直接读 CSS 源（这条规则只在这一处）。
 */
test("记录行样式：unanswered / unavailable 是中性墨，不是成功绿也不是危险红", () => {
  const css = readFileSync(fileURLToPath(new URL("./computer-consent.css", import.meta.url)), "utf8");
  const rule = css.slice(css.indexOf("[data-decision=\"unanswered\"]"));
  const block = rule.slice(0, rule.indexOf("}"));
  assert.match(block, /\[data-decision="unavailable"\]/, "别名也走同一条规则");
  assert.match(block, /color:\s*var\(--color-text-secondary\)/);
  assert.doesNotMatch(block, /--color-success|--color-danger/);
});

/**
 * G：全局待答清单从各会话槽里汇总。新视图 / 新任务只是换「正看着哪条」，
 * 别的会话挂起的提问仍在它们自己的槽里——按先进先出排队，切过去逐条处理。
 */
describe("全局待答授权清单", () => {
  const ask = (sessionId: string, askedAt: number) => ({
    type: "computerUseConsentAsk" as const,
    sessionId,
    requestId: `${sessionId}:consent:${askedAt}`,
    action: "screenshot" as const,
    askedAt,
  });

  test("汇总两个会话的挂起提问，按 askedAt 先进先出（同刻按 sessionId 定序）", () => {
    const states = new Map([
      ["B", { computerUseConsentAsk: ask("B", 20) }],
      ["A", { computerUseConsentAsk: ask("A", 10) }],
      ["C", { computerUseConsentAsk: null }],
    ]);
    const pending = pendingConsentAsks(states);
    assert.deepEqual(pending.map((item) => item.sessionId), ["A", "B"]);
    assert.equal(pending[0]?.ask.requestId, "A:consent:10");
    assert.equal(pending[1]?.ask.requestId, "B:consent:20");
  });

  test("没有挂起提问时清单为空（关闭当前回答不会留下幽灵项）", () => {
    assert.deepEqual(pendingConsentAsks(new Map()), []);
    assert.deepEqual(
      pendingConsentAsks(new Map([["A", { computerUseConsentAsk: null }]])),
      [],
    );
  });
});
