/**
 * 厂商账号额度 —— IPC 四层契约的第 1 层（唯一真源）。
 *
 * 两类东西装在一个快照里，但**谁也不冒充谁**：
 *   - `credits` = API 余额（按 token 计费，一个带币种的标量）
 *   - `windows` = coding plan 额度（若干窗口的百分比 + 重置时间）
 * 参考实现里 Proma 把余额塞进「剩余百分比」的行里（`remainingLabel` + `showProgress:false`），
 * 下游每个消费者都要再判一次它到底是钱还是百分比；codex 的形状更干净，这里跟它走。
 *
 * 方向只有 `usedPercent`（已用）一个：智谱 / codex 的原始口径都是「已用」，
 * 界面上数字后面永远带 `used`，条本身方向中性（见 decisions 第 6 条）。
 * 窗口标签不跨语言：已知语义类别（`kind`）由渲染层本地化，认不出的才用厂商原文。
 */

/** 这一家能不能查额度，以及查的是哪一类。声明在 `known-providers.ts` 的条目上 */
export type QuotaProbe = "balance" | "plan-windows" | "none";

export interface QuotaCredits {
  /**
   * 金额字符串，**保精度**：厂商给的就是字符串（DeepSeek 的 `total_balance`），
   * 转 number 再转回来会掉末尾的 0，也可能在下一版里丢精度。
   */
  amount: string;
  /** ISO 4217（`CNY` / `USD`）；厂商给什么就放什么，不认识就原样显示 */
  currency: string;
  unlimited?: boolean;
  /**
   * 厂商给的充值 / 赠送拆分（DeepSeek 有），可选：没有就不显示那一行小字。
   * 两者相加应等于 amount，但我们不替厂商做算术——只原样展示。
   */
  granted?: string;
  toppedUp?: string;
}

/**
 * 窗口的语义类别。`mcp` 与 `monthly` **不是同一种额度**：前者是 MCP 工具的每月调用额度，
 * 后者是账号的每月 token / 信用额度——现界面上都写成「每月」就会把两件事说成一件。
 */
export type QuotaWindowKind =
  | "5h"
  | "weekly"
  /**
   * Claude 订阅里「只算某一个型号」的周窗（Opus / Sonnet / Fable…）：与总周窗是**两个**窗口，
   * 不能并成一个「每周」。型号名由厂商给（`limits[].scope.model.display_name`），放在 `label`，
   * 渲染层拼成「每周 · <型号>」——型号名是专有名词，不翻译。
   */
  | "weekly-model"
  | "monthly"
  /** Kimi Code 的 Coding 月窗：与账号总月窗 `limit_month_total` 并存，不能合并成一行「每月」 */
  | "monthly-code"
  | "mcp"
  | "custom";

export interface QuotaWindow {
  /** 厂商侧窗口 id（如 `tokens_limit:3:5`、`usage`），稳定、可作 React key */
  id: string;
  /**
   * 窗口名的**原文兜底**，不翻译。已知 `kind` 时它是一个稳定的英文名
   * （`5-hour window` / `Weekly`），渲染层会按 `kind` 换成中文；`custom` 时它就是
   * 厂商的机器字段原文（`TOKENS_LIMIT`、`45m`）——翻译不了的就原样。
   */
  label: string;
  /**
   * 窗口的**语义类别**：由我们自己从厂商字段推出来（智谱只给 type/unit/number，
   * Kimi 只给 duration + timeUnit），**厂商没有给人读的标签**。
   *
   * 为什么不能只靠 `label`：这些标签是英文的，而中文界面必须纯中文。渲染层优先按
   * `kind` 取本地化文案（`windowLabel`），`label` 只是认不出 `kind`（`custom`）时
   * 的原文兜底。缺省不写 = 旧快照 / 余额类，行为等同 `custom`。
   */
  kind?: QuotaWindowKind;
  /** 已用百分比 0–100。**方向只有这一个** */
  usedPercent: number;
  /** 窗口长度（分钟）。厂商没给就不写 */
  windowMinutes?: number;
  /** 毫秒时间戳；不知道就不写 */
  resetsAt?: number;
}

export interface QuotaSnapshot {
  credits?: QuotaCredits;
  windows: QuotaWindow[];
  /** 这次数据是什么时候取到的（毫秒） */
  fetchedAt: number;
}

/**
 * 失败原因必须分四类（decisions 15），否则用户无法判断该改什么：
 * 钥匙错 / 厂商改版 / 网络。另有两种「这不是错」的情形：
 * `unsupported` = 这家就是查不了（团队账号、未接入）；
 * `no-plan` = 账号没订阅套餐（能查、但不是故障——别把它说成「格式变了」）。
 */
export type QuotaFailure =
  | "auth"
  | "unsupported"
  | "no-plan"
  /** 平台**不给 API 查**：余额只在网页控制台里（tokenrhythm 的 /api/me 只认控制台会话） */
  | "console-only"
  | "network"
  /** 厂商回了 200 但什么都不给（`{}`）：查不到用量，不是我们的解析坏了 */
  | "empty"
  | "protocol";

export type QuotaResult =
  | { status: "ok"; snapshot: QuotaSnapshot; fromCache: boolean }
  /** 这家没有可查的额度（capability = none）：整块不渲染，不留「—」 */
  | { status: "none" }
  /** `cached` = 上一次成功的快照（可能为 null）。失败**保留旧值**，不覆盖成 0 */
  | { status: "error"; reason: QuotaFailure; cached: QuotaSnapshot | null };

/** `provider:quota` 的入参。`refresh` = 用户点了刷新（绕过 60s 复用） */
export interface QuotaQuery {
  providerId: string;
  refresh?: boolean;
}

/**
 * 超过 24 小时的值不展示（decisions 14）：一周前的余额比「不知道」更容易误导。
 * 边界取**严格大于**——正好 24h 仍算有效，否则同一份快照在两台机器上会有两种结论。
 */
export const QUOTA_STALE_MS = 24 * 60 * 60 * 1000;

export function quotaIsStale(fetchedAt: number, now: number): boolean {
  return now - fetchedAt > QUOTA_STALE_MS;
}

/**
 * 「这一轮失败是因为某个额度窗口用尽」的结构化随件（`failed` 事件的可选字段）。
 *
 * **只带事实，不带句子**：窗口名由 renderer 按 `kind` 本地化（`windowLabel`），
 * 「N 后重置」由 renderer 用 `resetsAt` 现算——主进程没有文案表，中文界面不能
 * 从主进程冒出来。
 */
export interface QuotaExhaustedHint {
  /** 窗口的语义类别；厂商没给可推的语义时是 `custom`（名字走 `label` 原文） */
  kind: QuotaWindowKind;
  /** 窗口名的原文兜底（`kind` 认不出时 renderer 直接显示它） */
  label: string;
  /** 重置时刻（毫秒时间戳）。判定时已保证它在未来，但渲染时可能已过点 */
  resetsAt: number;
}

/**
 * 额度判定只认**快照**，不认厂商文案（decisions 22 的落地边界）。
 *
 * 为什么不做错误串匹配：各家措辞不同（429、`insufficient_quota`、`额度已用尽`、
 * `credit balance is too low`……），匹配表一定会漏；更糟的是「钥匙错」与「额度满」
 * 在文案上常有交集，一张表会把 401 误判成用尽，把用户引到错误的自救方向。
 * 快照里的 `usedPercent` + `resetsAt` 是厂商自己报的事实，判据只有这一个。
 */
export function exhaustedWindowOf(snapshot: QuotaSnapshot, now: number): QuotaWindow | null {
  for (const window of snapshot.windows) {
    // 厂商可能给 99.7：取 99 而不是 100，否则永远命不中
    if (window.usedPercent < 99) continue;
    // 没有重置时刻 = 不知道什么时候恢复，宁可不说；已过点 = 窗口本该续上了，也不说
    if (window.resetsAt === undefined || window.resetsAt <= now) continue;
    return window;
  }
  return null;
}

/**
 * 失败提示只认**5 分钟内的缓存**。
 *
 * 失败已经发生了，再为解释它发一次 8s 探测只会让界面更慢（任务约束 2）。
 * 缓存太旧时宁可只显示厂商原文——「宁可不解释，也不编」。
 */
export const QUOTA_HINT_FRESH_MS = 5 * 60 * 1000;

/** 快照 → 这条失败该带的额度提示；没有（窗口没满 / 缓存过期 / 没查过）就 null */
export function quotaHintOf(snapshot: QuotaSnapshot | null, now: number): QuotaExhaustedHint | null {
  if (snapshot === null) return null;
  if (now - snapshot.fetchedAt > QUOTA_HINT_FRESH_MS) return null;
  const window = exhaustedWindowOf(snapshot, now);
  if (window === null || window.resetsAt === undefined) return null;
  return { kind: window.kind ?? "custom", label: window.label, resetsAt: window.resetsAt };
}
