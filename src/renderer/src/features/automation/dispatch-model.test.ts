import assert from "node:assert/strict";
import test from "node:test";
import type { PriceChartData } from "../../../../shared/price-chart.ts";
import { dispatchProposalOf, webdevDispatchOptions } from "./dispatch-model.ts";

const proposal = {
  task: "Check the layout",
  confirmDispatch: { category: "webdev", title: "Check the WebDev layout", tonightAt: 1_800_000_000_000 },
};

test("delegate 只有显式带确认提议才走新卡；坏值与普通 running 不变", () => {
  assert.deepEqual(dispatchProposalOf(proposal), {
    title: "Check the WebDev layout",
    task: "Check the layout",
    category: "webdev",
    tonightAt: 1_800_000_000_000,
  });
  assert.equal(dispatchProposalOf({ task: "ordinary delegate" }), null);
  assert.equal(dispatchProposalOf({ task: "x", confirmDispatch: { category: "coding", title: "x", tonightAt: 1 } }), null);
  assert.equal(dispatchProposalOf({ task: "x", confirmDispatch: { category: "webdev", title: "", tonightAt: 1 } }), null);
});

test("WebDev 首选与替补读实测点：DeepSeek $0.062 / 21，K3.1 Pro $7.40 / 40", () => {
  const data = {
    categories: [{
      category: "webdev",
      unit: "rating",
      publishDate: "2026-11-10",
      points: [
        { modelId: "k3.1-pro", thinkingLevel: "max", boardName: "Kimi K3.1 Pro (Max)", score: 1687.66, scoreLower: 1677.91, scoreUpper: 1697.42, cost: 7.4, costBasis: "measured", samples: 40 },
        { modelId: "deepseek-flash", thinkingLevel: "max", boardName: "DeepSeek-V4.1-Flash-20261017 (Max)", score: 1663.65, scoreLower: 1656.85, scoreUpper: 1670.44, cost: 0.062, costBasis: "measured", samples: 21 },
      ],
      unranked: [], unpriced: [],
    }],
    profile: { taskCount: 61, medianTaskTokens: 68_000, mix: { input: 0.3, output: 0.2, cacheRead: 0.4, cacheWrite: 0.1 }, reference: false },
    hasPlanProvider: false,
    source: { dataset: "fixture", url: "", revision: "1", license: "", attribution: "" },
  } satisfies PriceChartData;
  const options = webdevDispatchOptions(data);
  assert.equal(options?.[0].modelId, "deepseek-flash");
  assert.equal(options?.[0].cost, 0.062);
  assert.equal(options?.[0].samples, 21);
  assert.equal(options?.[1].modelId, "k3.1-pro");
  assert.equal(options?.[1].cost, 7.4);
  assert.equal(options?.[1].samples, 40);
});

test("缺一点、不是 max 或不是实测时不做推荐", () => {
  const base = {
    categories: [], profile: { taskCount: 0, medianTaskTokens: 0, mix: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reference: true },
    hasPlanProvider: false, source: { dataset: "fixture", url: "", revision: "1", license: "", attribution: "" },
  } satisfies PriceChartData;
  assert.equal(webdevDispatchOptions(base), null);
});
