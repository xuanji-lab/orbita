/**
 * 卡上「在这台电脑上装哪种智能体」：六个选择各自标什么、能不能选，「装」按不按得下去。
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

export interface AgentPickerShown {
  /** 列出来的：only 之外的不列；Orbita 已经在那台（含旧版）就不列；正在放、没放成时照列，除非旁边有 Orbita 自己那一行在说 */
  choices: AgentChoiceView[];
  /** 选中且列着的那个；按钮只认它 */
  chosen: AgentChoiceId | null;
  install: { enabled: boolean; spinning: boolean };
  /** 选择下面那一句说 Orbita 的什么：正在放的进度、没放成的原因 */
  orbita: "installing" | "failed" | null;
  blocked: AgentBlock | null;
}

/**
 * 画在界面上的那一份。picked 为 undefined = 这次还没点过：Orbita 正在放或没放成、又列着时就当选着它，
 * 这样没放成之后按同一个键就是重试；正在放时键灰着。
 * orbitaRow = 同一张卡上有 Orbita 自己那一行（「智能体」页）：进度、出错、重试都在那一行，这里不列 Orbita
 */
export function agentPickerShownOf(input: {
  probe: Reachable;
  supply: RunnerSupply | null;
  picked: AgentChoiceId | null | undefined;
  install: RunnerInstallState | null;
  only?: readonly AgentChoiceId[];
  orbitaRow: boolean;
}): AgentPickerShown {
  const { probe, install, only } = input;
  const running = installRunning(install);
  const note = running ? "installing" : install?.phase === "failed" ? "failed" : null;
  const settled = orbitaThere(probe, install) || (note === null && probe.agents?.runnerOther === true);
  const hidden = settled || (input.orbitaRow && note !== null) || (only !== undefined && !only.includes("orbita"));
  const picked = input.picked === undefined ? (note === null || hidden ? null : "orbita") : input.picked;
  const view = agentPickerOf({ probe, supply: input.supply, picked, install });
  const choices = view.choices.filter((choice) => (only === undefined || only.includes(choice.id)) && !(choice.id === "orbita" && hidden));
  const chosen = choices.find((choice) => choice.picked)?.id ?? null;
  const busy = chosen === "orbita" && running;
  const listed = choices.some((choice) => choice.id === "orbita");
  return { choices, chosen, install: { enabled: chosen !== null && !busy, spinning: busy }, orbita: listed && view.blocked === null ? note : null, blocked: view.blocked };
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

/** 选择器上点一下之后选着哪个：从眼前这一屏当选的那个算起（装 Orbita 没放成时当选的是 Orbita），屏上没有的点了不算 */
export function pickInView(view: AgentPickerShown, clicked: AgentChoiceId): AgentChoiceId | null {
  const choice = view.choices.find((item) => item.id === clicked);
  return choice === undefined ? view.chosen : pickAgentAfter(view.chosen, choice);
}
