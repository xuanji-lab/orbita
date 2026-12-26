import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { clearGroup, closeIn, forgetCard, isOpenAnywhere, keepLive, openIn, openOf, START_GROUP, type OpenCards } from "./open-cards.ts";

describe("每个团队记着自己点开的那张卡", () => {
  it("在 A 里点开一张，B 开着的那张不动", () => {
    const state = openIn(openIn({}, "team-b", "b1"), "team-a", "a1");
    deepStrictEqual(state, { "team-b": "b1", "team-a": "a1" });
  });

  it("在 A 里再点开一张，换掉 A 原来那张，B 不动", () => {
    const state = openIn({ "team-a": "a1", "team-b": "b1" }, "team-a", "a2");
    deepStrictEqual(state, { "team-a": "a2", "team-b": "b1" });
  });

  it("去掉 A 里的一台电脑，只清 A 记着的那一项", () => {
    const state: OpenCards = { "team-a": "a1", "team-b": "b1" };
    deepStrictEqual(keepLive(state, new Set(["b1", "b2", "a2"])), { "team-b": "b1" });
  });

  it("都还在就原样返回（不触发重画）", () => {
    const state: OpenCards = { "team-a": "a1" };
    strictEqual(keepLive(state, new Set(["a1"])), state);
    strictEqual(openIn(state, "team-a", "a1"), state);
  });

  it("关上只关这一组里的这一张；这一组开着别的就不动", () => {
    const state: OpenCards = { "team-a": "a1", "team-b": "b1" };
    deepStrictEqual(closeIn(state, "team-a", "a1"), { "team-b": "b1" });
    strictEqual(closeIn(state, "team-a", "a9"), state);
    deepStrictEqual(clearGroup(state, "team-b"), { "team-a": "a1" });
  });

  it("加电脑那张属于它的团队；换到另一个团队去加，原来那个团队里的这一项清掉", () => {
    const inA = openIn({ "team-b": "b1" }, "team-a", "new");
    const inB = openIn(forgetCard(inA, "new"), "team-b", "new");
    deepStrictEqual(inB, { "team-b": "new" });
    strictEqual(isOpenAnywhere(inB, "new"), true);
    strictEqual(openOf(inB, "team-a"), null);
  });

  it("忘掉一张卡只清记着它的那一组，别的组开着的照旧", () => {
    deepStrictEqual(forgetCard({ "team-a": "new", "team-b": "b1", start: "s1" }, "new"), { "team-b": "b1", start: "s1" });
    const state: OpenCards = { "team-a": "a1", "team-b": "b1" };
    strictEqual(forgetCard(state, "zz"), state);
  });

  it("贴邀请码那张在页面那一组里，不算在哪个团队里", () => {
    const state = openIn({ "team-a": "a1" }, START_GROUP, "new");
    strictEqual(openOf(state, START_GROUP), "new");
    strictEqual(openOf(state, "team-a"), "a1");
  });
});
