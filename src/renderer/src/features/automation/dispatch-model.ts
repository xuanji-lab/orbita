import type { PriceChartData, PriceChartPoint } from "../../../../shared/price-chart.ts";

/** 派发确认只认 delegate 入参里显式带来的提议；普通 running delegate 仍走旧卡。 */
export interface DispatchProposal {
  title: string;
  task: string;
  category: "webdev";
  tonightAt: number;
}

export interface DispatchModelOption {
  modelId: "deepseek-flash" | "k3.1-pro";
  providerId: "deepseek" | "kimi-coding";
  score: number;
  cost: number;
  samples: number;
}

/** 入参是模型生成的未知值：只取这次原型需要的四个字段，坏值不当提议。 */
export function dispatchProposalOf(input: unknown): DispatchProposal | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  const raw = record["confirmDispatch"];
  if (typeof raw !== "object" || raw === null) return null;
  const proposal = raw as Record<string, unknown>;
  const title = proposal["title"];
  const task = record["task"];
  const tonightAt = proposal["tonightAt"];
  if (
    proposal["category"] !== "webdev" ||
    typeof title !== "string" || title.trim() === "" ||
    typeof task !== "string" || task.trim() === "" ||
    typeof tonightAt !== "number" || !Number.isFinite(tonightAt)
  ) return null;
  return { title, task, category: "webdev", tonightAt };
}

function optionOf(point: PriceChartPoint): DispatchModelOption | null {
  if (point.thinkingLevel !== "max" || point.costBasis !== "measured") return null;
  if (point.modelId === "deepseek-flash") {
    return { modelId: point.modelId, providerId: "deepseek", score: point.score, cost: point.cost, samples: point.samples };
  }
  if (point.modelId === "k3.1-pro") {
    return { modelId: point.modelId, providerId: "kimi-coding", score: point.score, cost: point.cost, samples: point.samples };
  }
  return null;
}

/**
 * 首选 / 替补不是写死的价格表：从现有 model_costs 同源的 WebDev 分类取两个实测点。
 * 首选是在 Arena 分数足够接近时便宜得多的 DeepSeek；缺任何一点就不做推荐。
 */
export function webdevDispatchOptions(data: PriceChartData): [DispatchModelOption, DispatchModelOption] | null {
  const points = data.categories.find((category) => category.category === "webdev")?.points ?? [];
  const options = points.map(optionOf).filter((option): option is DispatchModelOption => option !== null);
  const preferred = options.find((option) => option.modelId === "deepseek-flash");
  const fallback = options.find((option) => option.modelId === "k3.1-pro");
  return preferred === undefined || fallback === undefined ? null : [preferred, fallback];
}
