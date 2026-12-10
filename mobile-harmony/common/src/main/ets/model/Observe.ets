/**
 * 只读可观测字段的界面派生（纯函数）：型号、上下文用量、计划、工具摘要。
 *
 * 这里**只做已知字段的格式化，不猜**：
 * - 用量缺一项就不写那一项；`contextPercent` 为 null 时不拿 token 自己除（窗口为 0 时除不起，
 *   而窗口为 0 就是「不知道」）；
 * - 能力位由调用方把关（宿主没有这一位时根本不带字段），这里只管字段空不空；
 * - 计划取「尾部最近一条带 plan 的 process」——与 host `mobile-tail.ts` 的判据同一口径。
 */
import { SessionSummary, SessionUsage, TailEntry, TailPlan } from '../protocol/Wire';

/** 型号：有服务商就写 `provider/model`，只有型号就写型号；都没有是 '' */
export function modelLabel(summary: SessionSummary): string {
  const model = summary.model;
  if (model === '') {
    return '';
  }
  return summary.provider === '' ? model : `${summary.provider}/${model}`;
}

/**
 * 上下文用量：`42% · 12k/200k`。未知的项不写——只剩百分数是 `42%`，只剩 token 是 `12k/200k`，
 * 都不知道就是 ''（调用方据此整行不显示）。
 */
export function usageLabel(usage: SessionUsage | null): string {
  if (usage === null) {
    return '';
  }
  const parts: string[] = [];
  const percent = usage.contextPercent;
  if (percent !== null) {
    if (percent > 0 && percent < 1) {
      parts.push('<1%');
    } else {
      parts.push(`${Math.round(percent)}%`);
    }
  }
  if (usage.contextTokens !== null && usage.contextWindow > 0) {
    parts.push(`${tokenText(usage.contextTokens)}/${tokenText(usage.contextWindow)}`);
  }
  return parts.join(' · ');
}

/** token 数的短写法：999 / 1.5k / 12k / 200k / 1.2M */
function tokenText(count: number): string {
  if (count < 1000) {
    return String(count);
  }
  if (count < 1000000) {
    return short(count / 1000) + 'k';
  }
  return short(count / 1000000) + 'M';
}

/** 一万以下留一位小数（1.5k），再大取整（12k），整数不挂 `.0` */
function short(value: number): string {
  if (value >= 10) {
    return String(Math.round(value));
  }
  const text = value.toFixed(1);
  return text.endsWith('.0') ? text.substring(0, text.length - 2) : text;
}

/**
 * 尾部里最近一条带计划的 process 条目上的计划；没有就是 null。
 * 从后往前找：尾部是有序的，最近一次 `update_plan` 在最后。
 */
export function latestPlan(entries: TailEntry[]): TailPlan | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind === 'process' && entry.plan !== null) {
      return entry.plan;
    }
  }
  return null;
}
