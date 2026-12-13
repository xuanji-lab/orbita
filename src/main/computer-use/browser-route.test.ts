/**
 * 浏览器路由门（PR3-3）：同一个会话第一次浏览器调用锁定后端，之后换后端一律拒。
 *
 * 这里只验门本身：首次选择、同后端幂等、冲突回原因码 + 两个事实、新会话独立、forget 后
 * 能重选、空 id 与 default 同义。包住两条下发路（browserRequest / sandbox-*）在
 * dispatch.test.ts 与真机双会话里验。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBrowserRouteGate, BROWSER_ROUTE_CONFLICT } from "./browser-route.ts";
import { COMPUTER_USE_DEFAULT_BROWSER_SESSION } from "../../shared/computer-use.ts";

describe("浏览器路由门", () => {
  it("第一次调用锁定后端；同一个后端再来是幂等的", () => {
    const gate = createBrowserRouteGate();
    assert.equal(gate.chosen("A"), null);
    assert.deepEqual(gate.claim("A", "embedded"), { ok: true, route: "embedded" });
    assert.deepEqual(gate.claim("A", "embedded"), { ok: true, route: "embedded" });
    assert.equal(gate.chosen("A"), "embedded");
  });

  it("换了后端就拒：回原因码 + 两个事实，且不改掉已选的那个", () => {
    const gate = createBrowserRouteGate();
    assert.equal(gate.claim("A", "sandbox").ok, true);
    const refused = gate.claim("A", "embedded");
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.code, BROWSER_ROUTE_CONFLICT);
      assert.deepEqual(refused.facts, { chosen: "sandbox", requested: "embedded" });
    }
    assert.equal(gate.chosen("A"), "sandbox", "被拒的请求不能悄悄改掉已选后端");
  });

  it("新会话独立：A 选 sandbox 不影响 B 选 embedded", () => {
    const gate = createBrowserRouteGate();
    assert.equal(gate.claim("A", "sandbox").ok, true);
    assert.equal(gate.claim("B", "embedded").ok, true);
    assert.equal(gate.chosen("A"), "sandbox");
    assert.equal(gate.chosen("B"), "embedded");
  });

  it("会话删了（forget）：这一格清掉，新会话可以重新挑", () => {
    const gate = createBrowserRouteGate();
    gate.claim("A", "sandbox");
    gate.forget("A");
    assert.equal(gate.chosen("A"), null);
    assert.equal(gate.claim("A", "embedded").ok, true);
    assert.equal(gate.chosen("A"), "embedded");
  });

  it("空会话 id 与桥的缺省会话同义（前后空格也归一）", () => {
    const gate = createBrowserRouteGate();
    assert.equal(gate.claim("  ", "embedded").ok, true);
    assert.equal(gate.chosen(COMPUTER_USE_DEFAULT_BROWSER_SESSION), "embedded");
    // 空白 id 再次申报 sandbox：还是同一个键，冲突
    assert.equal(gate.claim("", "sandbox").ok, false);
  });
});
