/**
 * 电脑卡上「智能体」那一页摆哪几行、每行第二行说什么、按「登录」要不要先问一句、最下面的「装」列哪几种。
 * 一台互联电脑上团队只有一个账号：每个命令行智能体在那里只该有一份安装、一份登录，所以一种一行，多出来的那份单独说。
 */
import type { LinkedAgentId } from "../../../../shared/remote-agent.ts";
import { cliAgentsOf, type AgentUpdateRefusal, type AgentUpdateState, type AgentVersion, type CliAgentView } from "../../../../shared/remote-cli-agents.ts";
import type { CloudProbe } from "../../../../shared/remote-setup.ts";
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

export type AgentsTabRow =
  | AgentRow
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
  /** 这个应用要用的执行器已经放在那边 */
  orbitaThere: boolean;
  /** 执行器正在往那边放（准备 / 上传 / 核对） */
  orbitaInstalling: boolean;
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

export function agentsTabOf(input: AgentsTabInput, t: Messages): AgentsTabRow[] {
  const { probe } = input;
  const rows: AgentsTabRow[] = [];
  const installed = new Set<LinkedAgentId>();
  for (const view of cliAgentsOf(probe)) {
    if (!installedOf(probe, view)) continue;
    installed.add(view.id);
    const path = inUsePathOf(probe, view);
    const signIn = signInOf(probe, view);
    const state = input.updates.get(view.id) ?? IDLE;
    const update = agentUpdateWords({ agent: view.id, state, refusal: input.refusals.get(view.id) ?? null, busy: input.busy }, t);
    rows.push({ kind: "agent", id: view.id, path, signIn, version: versionOf(input.versions, view.id, path), update, confirm: loginConfirmOf(signIn) });
    if (update.failure !== null) rows.push({ kind: "failed", id: view.id, sentence: update.failure.sentence, detail: update.failure.detail });
    if (view.copies.length > 1) rows.push({ kind: "copies", id: view.id, copies: view.copies.map((copy) => ({ path: homeShort(copy.path, probe.home), inUse: copy.inUse })) });
    if (view.id === "claude-code" && input.loginDirs) rows.push({ kind: "login-dir" });
  }
  if (!input.pickerAbove) {
    const again = installed.size > 0 || input.orbitaThere;
    // 「再装一种」时 Orbita 正在放上去就不再列它；一种都没有时它留着，进度挂在它下面
    const choices = installChoicesOf(installed, input.orbitaThere || (again && input.orbitaInstalling));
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
