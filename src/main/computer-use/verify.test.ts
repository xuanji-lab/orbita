/**
 * 结构化核对（P0-4）：五类断言各自的 matched / mismatch / unsupported 路径。
 *
 * 用车道的**假读取源**测这一层的判定：CDP 只回 cdp-tabs / cdp-extract / cdp-wait 的载荷，
 * UIA 回一份 uia-list，win-list 回窗口标题。重要的是「值原文不回显」与「做不到时不猜 matched」。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { verifyComputerUseExpectation, type ComputerUseVerifySources } from "./verify.ts";
import { computerUseGuestCommands } from "../../shared/computer-use.ts";
import { sha256Hex } from "./expectation.ts";

function uiaItem(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    ref: "g1:r1",
    stableId: "h:1",
    name: "Username",
    controlType: "edit",
    automationId: "",
    className: "",
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    patterns: ["value"],
    enabled: true,
    offscreen: false,
    isPassword: false,
    value: "alice",
    ...overrides,
  };
}

function uiaReply(items: Record<string, unknown>[], ok = true): never {
  return (ok
    ? {
        ok: true,
        hwnd: 7,
        window: { title: "Login", className: "Win32" },
        generation: 1,
        mode: "full",
        items,
        removed: [],
        unchanged: 0,
        rectMoved: 0,
        truncated: false,
        passwordFields: 0,
        editFields: 1,
      }
    : { ok: false, error: "uia-list failed" }) as never;
}

/** 假 CDP：按命令回预设载荷；payload 是函数时可以抛错 */
function cdpOf(payloads: Partial<Record<string, () => Record<string, unknown>>>): ComputerUseVerifySources["cdp"] {
  return {
    async call(_sessionId, command, fields) {
      const key = String(command);
      assert.equal(typeof fields, "object");
      const build = payloads[key];
      if (build === undefined) throw new Error(`unexpected command ${key}`);
      return build();
    },
  };
}

describe("computer_verify：CDP 车道", () => {
  test("url-contains：活动标签页 URL 命中 / 不命中", async () => {
    const sources: ComputerUseVerifySources = {
      cdp: cdpOf({
        [computerUseGuestCommands.cdpTabs]: () => ({
          tabs: [
            { index: 0, title: "a", url: "https://example.com/login", active: false },
            { index: 1, title: "b", url: "https://example.com/done?ok=1", active: true },
          ],
        }),
      }),
    };
    const matched = await verifyComputerUseExpectation(sources, "S", { kind: "url-contains", contains: "/done" });
    assert.equal(matched.matched, true);
    assert.equal(matched.evidence?.kind, "url");
    assert.match(matched.detail, /contains-match=true/);

    const missed = await verifyComputerUseExpectation(sources, "S", { kind: "url-contains", contains: "/other" });
    assert.equal(missed.matched, false);
    assert.equal(missed.nextRung, "browser");
  });

  test("text-contains：整页或某个 selector；不回显被查找的文本", async () => {
    const sources: ComputerUseVerifySources = {
      cdp: cdpOf({
        [computerUseGuestCommands.cdpExtract]: () => ({ text: "Saved successfully. secret=abc", totalLength: 28 }),
      }),
    };
    const hit = await verifyComputerUseExpectation(sources, "S", { kind: "text-contains", contains: "Saved" });
    assert.equal(hit.matched, true);
    assert.equal(JSON.stringify(hit).includes("Saved"), false, "只回字符数，不回显文本");

    const miss = await verifyComputerUseExpectation(sources, "S", {
      kind: "text-contains",
      contains: "Discarded",
      selector: "#msg",
    });
    assert.equal(miss.matched, false);
    assert.equal(miss.nextRung, "observe");
  });

  test("element-exists：appeared 与期望一致才 matched；exists=false 反向", async () => {
    const sources: ComputerUseVerifySources = {
      cdp: cdpOf({
        [computerUseGuestCommands.cdpWait]: () => ({ appeared: true, waitedMs: 12 }),
      }),
    };
    assert.equal((await verifyComputerUseExpectation(sources, "S", { kind: "element-exists", selector: "#ok" })).matched, true);
    assert.equal(
      (await verifyComputerUseExpectation(sources, "S", { kind: "element-exists", selector: "#ok", exists: false })).matched,
      false,
    );
  });

  test("value-equals（selector）：走 cdp-value，只比 chars + SHA-256，不回显原文", async () => {
    const value = "alice";
    const sources: ComputerUseVerifySources = {
      cdp: {
        async call(_sessionId: string, command: string, fields: Record<string, unknown>) {
          assert.equal(command, computerUseGuestCommands.cdpValue);
          assert.deepEqual(fields, { selector: "#user" });
          return { ok: true, chars: value.length, sha256: sha256Hex(value) };
        },
      } as never,
    };
    const hit = await verifyComputerUseExpectation(sources, "S", {
      kind: "value-equals",
      selector: "#user",
      equals: value,
    });
    assert.equal(hit.matched, true);
    assert.match(hit.detail, /chars=5 equal=true/);
    assert.equal(JSON.stringify(hit).includes(value), false, "值原文不回显");

    const missSources: ComputerUseVerifySources = {
      cdp: {
        async call(): Promise<Record<string, unknown>> {
          return { ok: true, chars: 4, sha256: sha256Hex("bob!") };
        },
      } as never,
    };
    const miss = await verifyComputerUseExpectation(missSources, "S", {
      kind: "value-equals",
      selector: "#user",
      equals: value,
    });
    assert.equal(miss.matched, false);
    assert.equal(miss.nextRung, "observe");
  });

  test("value-equals（selector）：密码框 refused → unsupported / user，且不带原文", async () => {
    const sources: ComputerUseVerifySources = {
      cdp: {
        async call(): Promise<Record<string, unknown>> {
          throw Object.assign(new Error("选择器「#pw」是密码框：已拒绝读取"), { errorCode: "password-field" });
        },
      } as never,
    };
    const result = await verifyComputerUseExpectation(sources, "S", {
      kind: "value-equals",
      selector: "#pw",
      equals: "hunter2",
    });
    assert.equal(result.matched, null);
    assert.equal(result.nextRung, "user");
    assert.match(result.detail, /password field/);
    assert.equal(JSON.stringify(result).includes("hunter2"), false);
  });

  test("value-equals（selector）：非 value 控件 → unsupported / observe", async () => {
    const sources: ComputerUseVerifySources = {
      cdp: {
        async call(): Promise<Record<string, unknown>> {
          throw Object.assign(new Error("不是可读值控件"), { errorCode: "not-value-field" });
        },
      } as never,
    };
    const result = await verifyComputerUseExpectation(sources, "S", {
      kind: "value-equals",
      selector: "#title",
      equals: "Orbita Probe Page",
    });
    assert.equal(result.matched, null);
    assert.equal(result.nextRung, "observe");
    assert.match(result.detail, /not a value control/);
  });

  test("CDP 抛错（浏览器没起）→ unsupported，下一档 browser，不猜 matched", async () => {
    const sources: ComputerUseVerifySources = {
      cdp: {
        async call() {
          throw new Error("沙箱浏览器没有在运行");
        },
      },
    };
    const result = await verifyComputerUseExpectation(sources, "S", { kind: "url-contains", contains: "/done" });
    assert.equal(result.matched, null);
    assert.equal(result.nextRung, "browser");
  });
});

describe("computer_verify：UIA / 窗口车道", () => {
  test("value-equals（UIA）：按 ref 读 value；密码框回 unsupported 且不带明文", async () => {
    const target = { kind: "value-equals", window: 7, ref: "g1:r1", equals: "alice" } as const;
    const sources: ComputerUseVerifySources = {
      uia: {
        async list() {
          return uiaReply([uiaItem({ ref: "g1:r1", value: "alice" })]);
        },
      },
    };
    const hit = await verifyComputerUseExpectation(sources, "S", target);
    assert.equal(hit.matched, true);
    assert.equal(JSON.stringify(hit).includes("alice"), false);

    const passwordSources: ComputerUseVerifySources = {
      uia: {
        async list() {
          return uiaReply([uiaItem({ ref: "g1:r1", isPassword: true, value: undefined, valueMasked: true, valueLength: 8 })]);
        },
      },
    };
    const unsupported = await verifyComputerUseExpectation(passwordSources, "S", target);
    assert.equal(unsupported.matched, null);
    assert.equal(unsupported.nextRung, "user");
    assert.match(unsupported.detail, /password field/);
  });

  test("value-equals（UIA）：控件不在清单里 → mismatch / observe", async () => {
    const sources: ComputerUseVerifySources = {
      uia: { async list() { return uiaReply([]); } },
    };
    const result = await verifyComputerUseExpectation(sources, "S", {
      kind: "value-equals",
      window: 7,
      name: "Username",
      equals: "alice",
    });
    assert.equal(result.matched, false);
    assert.equal(result.nextRung, "observe");
  });

  test("window-title-contains：任一窗口标题包含即 matched", async () => {
    const sources: ComputerUseVerifySources = {
      windows: {
        async list() {
          return {
            ok: true,
            windows: [
              { hwnd: 1, title: "Program Manager", process: "explorer", className: "Progman" },
              { hwnd: 2, title: "Untitled - Notepad", process: "notepad", className: "Notepad" },
            ],
          } as never;
        },
      },
    };
    const hit = await verifyComputerUseExpectation(sources, "S", { kind: "window-title-contains", contains: "notepad" });
    assert.equal(hit.matched, true);
    assert.equal(hit.evidence?.kind, "window");

    const miss = await verifyComputerUseExpectation(sources, "S", { kind: "window-title-contains", contains: "Edge" });
    assert.equal(miss.matched, false);
  });

  test("没有对应车道 → unsupported（不是 mismatch）", async () => {
    const result = await verifyComputerUseExpectation({}, "S", { kind: "window-title-contains", contains: "x" });
    assert.equal(result.matched, null);
    assert.equal(result.nextRung, "pixel");
  });
});
