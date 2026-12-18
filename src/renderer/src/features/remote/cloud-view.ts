/**
 * 设置 › 云电脑 的纯逻辑：一台云电脑的探测结果怎么读成卡上的几行状态（React 无关，配测试）。
 */
import type { CloudProbe, CloudLoginDir } from "@shared/remote-setup";

/** 卡上的总状态：在线 / 在线但用不了（登录过期、没装 claude）/ 连不上 */
export type CloudHealth = "ok" | "attention" | "offline";

/** 登录目录的状态：可用、过期（有候选但没一个可用）、没有（一个都没找到） */
export type LoginState = { kind: "ok"; dir: CloudLoginDir } | { kind: "expired"; latest: CloudLoginDir | null } | { kind: "none" };

export function loginStateOf(probe: Extract<CloudProbe, { reachable: true }>): LoginState {
  if (probe.loginDir !== null && probe.loginDir.usable) return { kind: "ok", dir: probe.loginDir };
  if (probe.loginDirs.length === 0) return { kind: "none" };
  // 都不可用：报最近过期的那一个（最可能是平时用的）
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
  if (probe.claudePath === null || !probe.python3 || loginStateOf(probe).kind !== "ok" || needsName(probe)) return "attention";
  return "ok";
}

/**
 * 不能免密登录时给用户复制的命令：把本机公钥加到云电脑上。SSH 目标已经过 isSshTarget（没有空白与元字符），
 * 原样拼进去是安全的。
 */
export function copyIdCommand(ssh: string): string {
  return `ssh-copy-id ${ssh}`;
}

/** 日期写成 MM-DD（跨年写 YYYY-MM-DD），和侧栏行尾的日期同一种写法 */
export function shortDate(at: number, now: number): string {
  const d = new Date(at);
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`;
}
