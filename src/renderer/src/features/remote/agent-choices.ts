/**
 * 卡上「在这台电脑上装哪种智能体」：六个选择各自标什么、能不能选，「装」按不按得下去；详情里「智能体」那一行列什么。
 * 第五格什么时候绿不归这里管（shared/remote-links.ts）。
 */
import type { CloudAgentTool, CloudProbe } from "../../../../shared/remote-setup.ts";
import { runnerCoversOs, type RunnerInstallState, type RunnerSupply } from "../../../../shared/remote-agent.ts";
import { agentInstallRemote, type PresetAgent } from "./linked-agent.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

export type AgentChoiceId = "orbita" | PresetAgent | "other";

export const AGENT_CHOICES: readonly AgentChoiceId[] = ["orbita", "claude-code", "codex", "kimi", "antigravity", "other"];

/** 名字前的厂商标（VendorLogo 的键）；Orbita 的标还没定，「其他」没有标 */
export const AGENT_LOGOS: Readonly<Record<AgentChoiceId, string | null>> = {
  orbita: null,
  "claude-code": "claude",
  codex: "openai",
  kimi: "kimi",
  antigravity: "antigravity",
  other: null,
};

/** Claude Code 分得细：装了没登录、登录了；看不出登录了没有只算装了 */
export type AgentMark = "installed" | "signed-out" | "signed-in";

/** Orbita 选不了的原因：那边没有 python3；那台的系统 Orbita 跑不了；这个应用没带那台系统的执行器 */
export type AgentBlock = "no-python3" | "unsupported-platform" | "no-runner";

export interface AgentChoiceView {
  id: AgentChoiceId;
  mark: AgentMark | null;
  blocked: AgentBlock | null;
  picked: boolean;
}

export interface AgentPickerView {
  choices: AgentChoiceView[];
  install: { enabled: boolean; spinning: boolean };
  /** Orbita 选不了时那一句的原因 */
  blocked: AgentBlock | null;
}

const TOOL_OF: Readonly<Partial<Record<AgentChoiceId, CloudAgentTool>>> = { codex: "codex", kimi: "kimi", antigravity: "antigravity" };

export function installRunning(state: RunnerInstallState | null): boolean {
  return state !== null && (state.phase === "preparing" || state.phase === "local" || state.phase === "uploading" || state.phase === "verifying");
}

export function claudeMarkOf(probe: Reachable): AgentMark | null {
  if (probe.claudePath === null) return null;
  const login = probe.loginDir;
  if (login === null) return probe.loginDirs.length > 0 ? "signed-out" : "installed";
  if (login.state === "expired") return "signed-out";
  return login.state === "usable" ? "signed-in" : "installed";
}

/** 这台已经有这个应用要用的那份执行器，或这次运行里刚放好 */
export function orbitaThere(probe: Reachable, install: RunnerInstallState | null): boolean {
  return probe.agents?.runner === true || install?.phase === "ready";
}

export function orbitaBlockOf(probe: Reachable, supply: RunnerSupply | null): AgentBlock | null {
  if (!probe.python3) return "no-python3";
  if (supply === null || runnerCoversOs(supply, probe.os) !== false) return null;
  return probe.os === "windows" || probe.os === "harmony" ? "unsupported-platform" : "no-runner";
}

function markOf(id: AgentChoiceId, probe: Reachable, install: RunnerInstallState | null): AgentMark | null {
  if (id === "orbita") return orbitaThere(probe, install) ? "installed" : null;
  if (id === "claude-code") return claudeMarkOf(probe);
  const tool = TOOL_OF[id];
  return tool !== undefined && probe.agents?.tools.includes(tool) === true ? "installed" : null;
}

export function agentPickerOf(input: { probe: Reachable; supply: RunnerSupply | null; picked: AgentChoiceId | null; install: RunnerInstallState | null }): AgentPickerView {
  const { probe, install } = input;
  const blocked = orbitaBlockOf(probe, input.supply);
  const picked = input.picked === "orbita" && blocked !== null ? null : input.picked;
  const choices = AGENT_CHOICES.map((id): AgentChoiceView => ({ id, mark: markOf(id, probe, install), blocked: id === "orbita" ? blocked : null, picked: id === picked }));
  const running = picked === "orbita" && installRunning(install);
  return { choices, install: { enabled: picked !== null && !running, spinning: running }, blocked };
}

/** 「智能体」那一行列出来的：Claude Code 带登录的样子，其余只有名字；顺序是 Claude Code、Codex、Kimi、Antigravity、Orbita */
export type AgentFound = { id: "claude-code"; mark: AgentMark } | { id: "codex" | "kimi" | "antigravity" | "orbita" };

export function agentsFoundOf(probe: Reachable, install: RunnerInstallState | null): AgentFound[] {
  const found: AgentFound[] = [];
  const claude = claudeMarkOf(probe);
  if (claude !== null) found.push({ id: "claude-code", mark: claude });
  for (const id of ["codex", "kimi", "antigravity"] as const) if (probe.agents?.tools.includes(id) === true) found.push({ id });
  if (orbitaThere(probe, install)) found.push({ id: "orbita" });
  return found;
}

/** 按「装」时交给终端、在那边跑的那一段；Orbita 不开终端（undefined），「其他」只连上去（null） */
export function agentTerminalRemote(id: AgentChoiceId, configDir: string | null, home: string | null): string | null | undefined {
  if (id === "orbita") return undefined;
  if (id === "other") return null;
  return agentInstallRemote(id, configDir, home);
}

/** 点一个：点别的就换过去，再点选中的那个就不选了；选不了的点了不算 */
export function pickAgentAfter(picked: AgentChoiceId | null, clicked: AgentChoiceView): AgentChoiceId | null {
  if (clicked.blocked !== null) return picked;
  return picked === clicked.id ? null : clicked.id;
}
