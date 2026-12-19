/**
 * 设置 › 云电脑 的纯逻辑：一台云电脑的探测结果怎么读成卡上的几行状态（React 无关，配测试）。
 */
import type { CloudProbe, CloudLoginDir } from "@shared/remote-setup";

/** 卡上的总状态：在线 / 在线但用不了（登录明确过期、没装 claude）/ 连不上。登录看不出（unknown）不算用不了 */
export type CloudHealth = "ok" | "attention" | "offline";

/**
 * 卡上登录一行的状态：
 * - ok：用的那个登录目录里有能用的令牌；
 * - unknown：看不出（没有 .credentials.json 等——登录可能在 macOS 钥匙串、环境变量或 apiKeyHelper 里），中性，不催登录；
 * - expired：候选全是明确过期的（发话会被拒），报最近过期的那一个
 */
export type LoginState = { kind: "ok"; dir: CloudLoginDir } | { kind: "unknown"; dir: CloudLoginDir | null } | { kind: "expired"; latest: CloudLoginDir | null };

export function loginStateOf(probe: Extract<CloudProbe, { reachable: true }>): LoginState {
  const used = probe.loginDir;
  if (used !== null && used.state === "usable") return { kind: "ok", dir: used };
  if (used !== null && used.state === "expired") return { kind: "expired", latest: used };
  if (used !== null || probe.loginDirs.length === 0) return { kind: "unknown", dir: used };
  // 自动且一个可选的都没有 = 候选全过期：报最近过期的那一个（最可能是平时用的）
  const latest = [...probe.loginDirs].sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))[0] ?? null;
  return { kind: "expired", latest };
}

/**
 * 连上了、助手跑得起来，但我还没在这台云电脑上起名（名册里没有本机记着的 id）：要起名才能用它上面的共享工作区。
 * 还在连（undefined）或连不上不算——连不上时本机记着的名字照样显示，不催人起名
 */
export function needsName(probe: CloudProbe | undefined): boolean {
  return probe !== undefined && probe.reachable && probe.python3 && probe.me === null;
}

export function healthOf(probe: CloudProbe): CloudHealth {
  if (!probe.reachable) return "offline";
  if (probe.claudePath === null || !probe.python3 || loginStateOf(probe).kind === "expired" || needsName(probe)) return "attention";
  return "ok";
}

/** 日期写成 MM-DD（跨年写 YYYY-MM-DD），和侧栏行尾的日期同一种写法 */
export function shortDate(at: number, now: number): string {
  const d = new Date(at);
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`;
}
