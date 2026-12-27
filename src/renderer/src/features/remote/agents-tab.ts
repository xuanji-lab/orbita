/**
 * 电脑卡上「智能体」那一页摆哪几行、每行第二行说什么、按「登录」要不要先问一句、最下面的「装」列哪几种。
 * 一台互联电脑上团队只有一个账号：每个命令行智能体在那里只该有一份安装、一份登录，所以一种一行，多出来的那份单独说。
 */
import type { LinkedAgentId } from "../../../../shared/remote-agent.ts";
import { cliAgentsOf, type AgentUpdateRefusal, type AgentUpdateState, type AgentVersion, type CliAgentView } from "../../../../shared/remote-cli-agents.ts";
import type { CloudProbe, InstalledAgentId } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import { AGENT_CHOICES, type AgentChoiceId } from "./agent-choices.ts";
import { agentUpdateWords, type AgentUpdateWords } from "./agent-update-words.ts";
import { shortDate } from "./cloud-view.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

/**
 * 第二行开头那一段：谁登录的。
 * signed-in / signed-out 是那边的助手不回「谁」（旧助手）时只照今天的探测说
 */
export type AgentSignIn =
  | { kind: "me"; at: number }
  | { kind: "person"; name: string; at: number }
  | { kind: "unknown" }
  | { kind: "signed-in" }
  | { kind: "signed-out" }
  | { kind: "hidden" };

/** 按「登录」先问一句：要换掉的是谁的登录；name null = 不知道是谁 */
export interface LoginConfirm {
  name: string | null;
}

export interface AgentRow {
  kind: "agent";
  id: LinkedAgentId;
  /** 在用的那一份；null = 只知道装了、不知道在哪（旧的探测） */
  path: string | null;
  signIn: AgentSignIn;
  version: string | null;
  update: AgentUpdateWords;
  confirm: LoginConfirm | null;
}

/**
 * Orbita 的执行器在这台上的样子：there = 这个应用的那一份在；older = 只有更旧的应用放的；
 * installing = 正在放（准备 / 上传 / 核对）；failed = 这次没放成；absent = 没有，也没在放
 */
export type OrbitaState = "there" | "older" | "installing" | "failed" | "absent";

export interface OrbitaRow {
  kind: "orbita";
  state: Exclude<OrbitaState, "absent">;
  /** 什么时候放上去的（互联电脑的钟）；不知道是 null */
  at: number | null;
}

export type AgentsTabRow =
  | AgentRow
  | OrbitaRow
  | { kind: "failed"; id: LinkedAgentId; sentence: string; detail: string }
  | { kind: "copies"; id: LinkedAgentId; copies: { path: string; inUse: boolean }[] }
  | { kind: "login-dir" }
  | { kind: "install"; choices: AgentChoiceId[]; again: boolean }
  | { kind: "install-other" }
  | { kind: "none" };

export interface AgentsTabInput {
  probe: Reachable;
  versions: readonly AgentVersion[];
  updates: ReadonlyMap<LinkedAgentId, AgentUpdateState>;
  refusals: ReadonlyMap<LinkedAgentId, AgentUpdateRefusal>;
  busy: boolean;
  /** 这个应用要用的执行器在那边的样子（orbitaStateOf） */
  orbita: OrbitaState;
  /** 卡上方的状态块已经摆着整个「装哪种智能体」（这台上没有能跑会话的） */
  pickerAbove: boolean;
  /** 「Claude Code 登录目录」那一行今天出不出（loginDirChoicesOf） */
  loginDirs: boolean;
}

const IDLE: AgentUpdateState = { state: "idle" };

/** 探测没给路径时，团队账号的 PATH 上它叫什么 */
const AGENT_COMMANDS: Readonly<Record<LinkedAgentId, string>> = { "claude-code": "claude", codex: "codex", kimi: "kimi", antigravity: "agy" };

export function agentCommandOf(id: LinkedAgentId): string {
  return AGENT_COMMANDS[id];
}

export function installedOf(probe: Reachable, view: CliAgentView): boolean {
  if (view.copies.length > 0) return true;
  if (view.id === "claude-code") return probe.claudePath !== null;
  return probe.agents?.tools.includes(view.id) === true;
}

function inUsePathOf(probe: Reachable, view: CliAgentView): string | null {
  const first = view.copies[0]?.path;
  if (first !== undefined) return first;
  if (view.id === "claude-code") return probe.claudePath !== null && probe.claudePath.startsWith("/") ? probe.claudePath : null;
  return view.id === "codex" || view.id === "kimi" || view.id === "antigravity" ? (probe.agents?.paths?.[view.id] ?? null) : null;
}

export function signInOf(probe: Reachable, view: CliAgentView): AgentSignIn {
  if (view.signedIn === null) return { kind: "hidden" };
  if (!view.signedIn) return { kind: "signed-out" };
  const by = view.by;
  if (by === undefined) return { kind: "signed-in" };
  if (by === null) return { kind: "unknown" };
  const meId = probe.me?.id ?? null;
  return meId !== null && by.personId === meId ? { kind: "me", at: by.at } : { kind: "person", name: by.name, at: by.at };
}

/** 换掉的是别人的、或说不出是谁的登录时才问；我自己的、没登录的、看不见的直接开终端 */
export function loginConfirmOf(signIn: AgentSignIn): LoginConfirm | null {
  if (signIn.kind === "person") return { name: signIn.name };
  if (signIn.kind === "unknown" || signIn.kind === "signed-in") return { name: null };
  return null;
}

function versionOf(versions: readonly AgentVersion[], id: LinkedAgentId, path: string | null): string | null {
  const found = versions.find((each) => each.agent === id && (path === null || each.path === path));
  return found?.version ?? null;
}

/** 互联电脑上的路径：家目录写成 ~ */
export function homeShort(path: string, home: string): string {
  const root = home.replace(/\/+$/, "");
  if (root === "") return path;
  if (path === root) return "~";
  return path.startsWith(`${root}/`) ? `~${path.slice(root.length)}` : path;
}

/** 下面的「装」列：装了的命令行智能体不再列，Orbita 列到执行器放好为止，「其他」一直在 */
export function installChoicesOf(installed: ReadonlySet<LinkedAgentId>, orbitaThere: boolean): AgentChoiceId[] {
  return AGENT_CHOICES.filter((id) => {
    if (id === "orbita") return !orbitaThere;
    if (id === "other") return true;
    return !installed.has(id);
  });
}

/**
 * running = 这次运行里正在放 / 刚放好 / 没放成（null = 这次没动过）。正在放、没放成的以这次为准；
 * 不然看探测：这个应用的那一份在、或这次刚放好是 there，只有旧的是 older
 */
export function orbitaStateOf(probe: Reachable, running: "installing" | "ready" | "failed" | null): OrbitaState {
  if (running === "installing") return "installing";
  if (probe.agents?.runner === true || running === "ready") return "there";
  if (running === "failed") return "failed";
  return probe.agents?.runnerOther === true ? "older" : "absent";
}

const FIXED_ORDER: readonly InstalledAgentId[] = ["claude-code", "codex", "kimi", "antigravity", "orbita"];

/** 按装上这台的先后，早的在前；知道时刻的在前，不知道的照 Claude Code、Codex、Kimi、Antigravity、Orbita */
export function installOrderOf(ids: readonly InstalledAgentId[], at: Partial<Record<InstalledAgentId, number>>): InstalledAgentId[] {
  return [...ids].sort((a, b) => {
    const ta = at[a];
    const tb = at[b];
    if (ta !== undefined && tb !== undefined && ta !== tb) return ta - tb;
    if (ta !== undefined && tb === undefined) return -1;
    if (ta === undefined && tb !== undefined) return 1;
    return FIXED_ORDER.indexOf(a) - FIXED_ORDER.indexOf(b);
  });
}

export function agentsTabOf(input: AgentsTabInput, t: Messages): AgentsTabRow[] {
  const { probe } = input;
  const groups = new Map<InstalledAgentId, AgentsTabRow[]>();
  const installed = new Set<LinkedAgentId>();
  const installedAt = probe.agents?.installedAt ?? {};
  for (const view of cliAgentsOf(probe)) {
    if (!installedOf(probe, view)) continue;
    installed.add(view.id);
    const rows: AgentsTabRow[] = [];
    const path = inUsePathOf(probe, view);
    const signIn = signInOf(probe, view);
    const state = input.updates.get(view.id) ?? IDLE;
    const update = agentUpdateWords({ agent: view.id, state, refusal: input.refusals.get(view.id) ?? null, busy: input.busy }, t);
    rows.push({ kind: "agent", id: view.id, path, signIn, version: versionOf(input.versions, view.id, path), update, confirm: loginConfirmOf(signIn) });
    if (update.failure !== null) rows.push({ kind: "failed", id: view.id, sentence: update.failure.sentence, detail: update.failure.detail });
    if (view.copies.length > 1) rows.push({ kind: "copies", id: view.id, copies: view.copies.map((copy) => ({ path: homeShort(copy.path, probe.home), inUse: copy.inUse })) });
    if (view.id === "claude-code" && input.loginDirs) rows.push({ kind: "login-dir" });
    groups.set(view.id, rows);
  }
  if (input.orbita !== "absent") groups.set("orbita", [{ kind: "orbita", state: input.orbita, at: installedAt.orbita ?? null }]);
  const rows: AgentsTabRow[] = installOrderOf([...groups.keys()], installedAt).flatMap((id) => groups.get(id) ?? []);
  if (!input.pickerAbove) {
    const again = groups.size > 0;
    // 有 Orbita 那一行（在、旧版、正在放、没放成）就不再列它：进度、出错、重试都在那一行上
    const choices = installChoicesOf(installed, input.orbita !== "absent");
    if (choices.length === 1 && choices[0] === "other") rows.push({ kind: "install-other" });
    else rows.push({ kind: "install", choices, again });
  }
  if (rows.length === 0) rows.push({ kind: "none" });
  return rows;
}

/** 第二行：谁登录的 · 什么时候 · 版本 · 更新到哪一步。版本还不知道就不写，到了接在后面；没更新成由下面那一行说 */
export function agentLineOf(row: AgentRow, t: Messages, now: number): string {
  const s = t.cloud.agentsTab.signIn;
  const parts: string[] = [];
  const { signIn } = row;
  if (signIn.kind === "me") parts.push(s.me, shortDate(signIn.at, now));
  else if (signIn.kind === "person") parts.push(s.person(signIn.name), shortDate(signIn.at, now));
  else if (signIn.kind === "unknown") parts.push(s.unknown);
  else if (signIn.kind === "signed-in") parts.push(s.signedIn);
  else if (signIn.kind === "signed-out") parts.push(s.signedOut);
  else parts.push(s.hidden);
  if (row.version !== null && !row.update.replacesVersion) parts.push(row.version);
  const saidBelow = row.update.failure !== null && row.update.status === t.cloud.agentUpdate.failed;
  if (row.update.status !== null && !saidBelow) parts.push(row.update.status);
  return parts.join(t.cloud.cards.separator);
}

/** Orbita 那一行的第二行（正在放、没放成的那一句由界面按执行器的进度说）：在 · 哪天放上的；旧版时说下次发话换成新的 */
export function orbitaLineOf(row: OrbitaRow, t: Messages, now: number): string {
  const w = t.cloud.agentsTab.orbita;
  const parts = [w.there];
  if (row.at !== null) parts.push(shortDate(row.at, now));
  if (row.state === "older") parts.push(w.older);
  return parts.join(t.cloud.cards.separator);
}

export interface CopyLine {
  dirs: string[];
  last: string;
}

export function copiesLineOf(row: Extract<AgentsTabRow, { kind: "copies" }>, t: Messages): { title: string; lines: CopyLine[] } {
  const w = t.cloud.agentsTab;
  const lines = row.copies.map((copy) => {
    const parts = copy.path.split("/");
    const last = parts.pop() ?? "";
    return { dirs: parts.map((part) => `${part}/`), last: copy.inUse ? `${last}${w.inUse}` : last };
  });
  return { title: w.copies(row.copies.length, t.cloud.cards.agentPick.name[row.id]), lines };
}

export function loginConfirmBody(agent: LinkedAgentId, confirm: LoginConfirm, t: Messages): string {
  const c = t.cloud.agentsTab.confirm;
  const name = t.cloud.cards.agentPick.name[agent];
  return confirm.name === null ? c.bodyUnknown(name) : c.body(name, confirm.name);
}
