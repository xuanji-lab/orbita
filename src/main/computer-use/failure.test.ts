/**
 * 失败分类（P0-2）：每类都要有，**结构化优先、文本只兜底**。
 *
 * 断言的重点不是「全对」，而是：
 *   · errorCode / delivery / expectMatched 一到，文本就不参与判定（桥的中文改了也不影响）；
 *   · 六类 + unknown 都有下一档，且不会把「通道没通」误判成「参数错」（模型会照着改参数重试）；
 *   · 中英文只认词根，不做整句匹配。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { classifyComputerUseFailure } from "./failure.ts";
import { computerUseReceiptTexts } from "../../shared/computer-use-receipt-texts.ts";

describe("失败分类", () => {
  test("errorCode=password-field → permission / user（不看文本）", () => {
    const verdict = classifyComputerUseFailure({
      action: "type",
      error: "whatever text, even invalid parameter",
      errorCode: "password-field",
    });
    assert.deepEqual(verdict, { kind: "permission", nextRung: "user" });
  });

  test("delivery=refused → parameter / retry（桥明确没发出去）", () => {
    assert.deepEqual(
      classifyComputerUseFailure({ action: "click", error: "任意的中文", delivery: "refused" }),
      { kind: "parameter", nextRung: "retry" },
    );
    // 权限拒绝也走 refused：这一支要看词根，不能当成参数错让模型重试
    assert.deepEqual(
      classifyComputerUseFailure({ action: "clipboard", error: "剪贴板共享未开启，已拒绝", delivery: "refused" }),
      { kind: "permission", nextRung: "user" },
    );
  });

  test("delivery=suspected_noop → noop / observe", () => {
    assert.deepEqual(
      classifyComputerUseFailure({ action: "click", error: "value unchanged", delivery: "suspected_noop" }),
      { kind: "noop", nextRung: "observe" },
    );
  });

  test("expectMatched=false → noop，并沿用核对建议的升级档", () => {
    assert.deepEqual(
      classifyComputerUseFailure({
        action: "sandbox-click",
        error: "",
        expectMatched: false,
        verification: { kind: "url-contains", matched: false, detail: "url=…", nextRung: "browser" },
      }),
      { kind: "noop", nextRung: "browser" },
    );
  });

  test("超时 / 权限 / 选择器 / 通道 / 参数：中文与英文都认（词根，不是整句）", () => {
    assert.deepEqual(classifyComputerUseFailure({ action: "click", error: "命令超时（45s）" }), {
      kind: "timeout",
      nextRung: "observe",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "sandbox-click", error: "Timed out waiting for selector" }), {
      kind: "timeout",
      nextRung: "observe",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "type", error: "用户拒绝了电脑操作" }), {
      kind: "permission",
      nextRung: "user",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "uia-act", error: "旧代次的 ref 已作废" }), {
      kind: "selector",
      nextRung: "uia",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "sandbox-click", error: "no such element: #go" }), {
      kind: "selector",
      nextRung: "observe",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "screenshot", error: "沙箱没有在运行" }), {
      kind: "channel",
      nextRung: "user",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "sandbox-observe", error: "CDP 连接失败" }), {
      kind: "channel",
      nextRung: "browser",
    });
    assert.deepEqual(classifyComputerUseFailure({ action: "click", error: "invalid x: must be a number" }), {
      kind: "parameter",
      nextRung: "retry",
    });
  });

  test("回归：桥的参数错正文带 cdpFallbackHint / 裸 cdp-ref 也不能误判成 channel / selector", () => {
    const hint = computerUseReceiptTexts("zh").cdpFallbackHint;
    // sandbox-select 缺 value/label/index：正文以 cdp-select 开头，宿主还会追加降级提示
    assert.deepEqual(
      classifyComputerUseFailure({
        action: "sandbox-select",
        error: `cdp-select 需要 value、label 或 index 之一：要选哪一项。${hint}`,
      }),
      { kind: "parameter", nextRung: "retry" },
      "剥掉 fallback hint 后按参数错；裸 cdp 不再算 channel",
    );
    // 像素 / UIA 的「需要 ref 或 name 之一」：ref 只是参数名，不是失效上下文
    assert.deepEqual(
      classifyComputerUseFailure({ action: "uia-act", error: "需要 ref 或 name 之一：要动哪个控件" }),
      { kind: "parameter", nextRung: "retry" },
    );
    assert.deepEqual(
      classifyComputerUseFailure({
        action: "uia-wm",
        error: `需要 ref 或 name 之一。${computerUseReceiptTexts("en").cdpFallbackHint}`,
      }),
      { kind: "parameter", nextRung: "retry" },
    );
    // 真正的 ref 失效仍归 selector
    assert.deepEqual(
      classifyComputerUseFailure({ action: "uia-act", error: "旧代次的 ref 已作废，请重新 list" }),
      { kind: "selector", nextRung: "uia" },
    );
    // 真正的通道错仍归 channel
    assert.deepEqual(
      classifyComputerUseFailure({ action: "sandbox-click", error: "CDP 连接失败：没有在运行" }),
      { kind: "channel", nextRung: "browser" },
    );
  });

  test("判不出来 → unknown / observe（不猜成参数错）", () => {
    assert.deepEqual(classifyComputerUseFailure({ action: "click", error: "桥说了句没头没尾的话" }), {
      kind: "unknown",
      nextRung: "observe",
    });
  });
});
