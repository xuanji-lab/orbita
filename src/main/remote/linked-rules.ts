/**
 * 本机智能体在互联电脑上动手的纯规则：认哪台、哪些地方不碰、输出怎么截、回给模型的那段字怎么写。
 * 句子给模型看（英文），五个环节那一句照卡上的（按界面语言，与卡同一张表）。
 */
import type { ComputerLinks } from "../../shared/remote-links.ts";
import { firstLinkSentence, type LinkWords } from "../../shared/remote-link-words.ts";
import type { CloudOs, CloudRouteKind } from "../../shared/remote-setup.ts";
import { LINKED_OUTPUT_MAX_CHARS } from "../../shared/linked-computer.ts";
import type { LinkedAgentFact, LinkedAgentId } from "../../shared/remote-agent.ts";
import { oneLinePath } from "../../shared/name-chars.ts";

export interface LinkedWorkspace {
  name: string;
  dir: string;
  /** 主文件夹之外的附加文件夹 */
  attached: string[];
}

export interface LinkedComputerFacts {
  id: string;
  name: string;
  /** remote.json 里的地址；命令经 routedExec 按此刻用的线路走 */
  ssh: string;
  team: string | null;
  /** 团队账号（地址里的登录名）；地址没写登录名是 null */
  account: string | null;
  os: CloudOs;
  line: { kind: CloudRouteKind | null; address: string };
  links: ComputerLinks;
  workspaces: LinkedWorkspace[];
  /** 团队账号下的四种命令行智能体（linkedAgentFacts）；缺席 = 不讲这一行 */
  agents?: LinkedAgentFact[];
}

export type ComputerPick = { ok: true; computer: LinkedComputerFacts } | { ok: false; error: string };

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** 按名字认；同名的好几台用团队区分。认不出来、团队里没有、还要区分：各一句 */
export function pickComputer(all: readonly LinkedComputerFacts[], name: string, team: string | undefined): ComputerPick {
  if (all.length === 0) return { ok: false, error: "No linked computer is set up on this device. The person adds one in Settings › Interconnect." };
  const named = all.filter((computer) => sameName(computer.name, name));
  const listed = all.map((computer) => (computer.team === null ? computer.name : `${computer.name} (team ${computer.team})`)).join(", ");
  if (named.length === 0) return { ok: false, error: `There is no linked computer called "${name}". The linked computers are: ${listed}.` };
  const inTeam = team === undefined ? named : named.filter((computer) => computer.team !== null && sameName(computer.team, team));
  if (inTeam.length === 1 && inTeam[0] !== undefined) return { ok: true, computer: inTeam[0] };
  if (inTeam.length === 0) return { ok: false, error: `"${name}" is not in team "${team ?? ""}". The linked computers are: ${listed}.` };
  return { ok: false, error: `More than one linked computer is called "${name}"; say which team: ${inTeam.map((computer) => computer.team ?? "no team").join(", ")}.` };
}

/** 五个环节里前三个成立才连得上；名字（第四个）不成立不挡动手：团队账号的命令不需要我在名册里有名字 */
export function reachableOf(computer: LinkedComputerFacts): boolean {
  return computer.links.links.slice(0, 3).every((link) => link.state === "ok");
}

function homeRelative(path: string): string[] | null {
  if (path === "~") return [];
  if (path.startsWith("~/")) return path.slice(2).split("/").filter((part) => part !== "" && part !== ".");
  return null;
}

/**
 * 字面上就落在不碰的地方：助手自己的数据（~/.orbita-shared）、Claude Code 的会话记录（~/.claude*\/projects）、~/.ssh。
 * 绝对路径要知道家目录才判得了，交给助手按 realpath 再判一次；这里只拦一眼就看得出的
 */
export function protectedPathText(path: string): boolean {
  const parts = homeRelative(path.trim());
  if (parts === null) return /(^|\/)\.orbita-shared(\/|$)/.test(path) || /(^|\/)\.claude[^/]*\/projects(\/|$)/.test(path);
  const [first, second] = parts;
  if (first === undefined) return false;
  if (first === ".orbita-shared" || first === ".ssh") return true;
  return first.startsWith(".claude") && second === "projects";
}

/** ~/.ssh、$HOME/.ssh、${HOME}/.ssh 或一个绝对路径里的 /.ssh，后面是路径的结尾或下一段 */
const SSH_DIR_IN_COMMAND = /(?:^|[\s'"`=:;|&(<>])(?:~|\$HOME|\$\{HOME\}|\/[^\s'"`;|&()<>]*)?\/\.ssh(?=$|[/\s'"`;|&()<>])/;

/** 命令里照直写出了不碰的地方：拦下这几种明显的失误。不是沙箱，变着法写的拦不住，工具说明里照实说 */
export function commandTouchesProtected(command: string): boolean {
  return /\.orbita-shared/.test(command) || /\.claude[^\s/'"]*\/projects/.test(command) || /authorized_keys/.test(command) || SSH_DIR_IN_COMMAND.test(command);
}

export const PROTECTED_REFUSAL =
  "Refused: that touches Orbita's own records on the linked computer (~/.orbita-shared, Claude Code's session records under ~/.claude*/projects) or the account's keys (~/.ssh). " +
  "Teammates' sessions stay read-only; read sessions with read_task / read_others instead.";

export interface StreamPart {
  head: string;
  tail: string;
  /** 这一路一共吐了多少字节 */
  total: number;
}

/** 一路输出：头尾都在、中间掐掉的说一声掐了多少 */
export function joinPart(part: StreamPart): string {
  const kept = Buffer.byteLength(part.head) + Buffer.byteLength(part.tail);
  const cut = part.total - kept;
  if (part.tail === "") return part.head;
  if (cut <= 0) return part.head + part.tail;
  return `${part.head}\n[… ${String(cut)} bytes cut from the middle …]\n${part.tail}`;
}

/** 再按字数截一次（给模型看的总量）：留头 40%、尾 60%，尾巴通常是报错 */
export function capText(text: string, max: number = LINKED_OUTPUT_MAX_CHARS): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${String(text.length - head - tail)} characters cut from the middle …]\n${text.slice(text.length - tail)}`;
}

export interface RunResult {
  exit: number | null;
  timedOut: boolean;
  ms: number;
  cwd: string;
  stdout: string;
  stderr: string;
}

export function runText(computer: string, command: string, result: RunResult, timeoutS: number): string {
  const status = result.timedOut
    ? `Stopped after ${String(timeoutS)} s (timeout): the command and everything it started on ${computer} were killed. Long unattended work belongs in handoff_to_cloud.`
    : result.exit === null
      ? "The command ended without an exit status."
      : `Exit status ${String(result.exit)}.`;
  const half = Math.floor(LINKED_OUTPUT_MAX_CHARS / 2);
  const out = capText(result.stdout, result.stderr === "" ? LINKED_OUTPUT_MAX_CHARS : half);
  const err = capText(result.stderr, result.stdout === "" ? LINKED_OUTPUT_MAX_CHARS : half);
  const lines = [`On ${computer} in ${oneLinePath(result.cwd)}: ${command}`, `${status} (${String(Math.round(result.ms / 100) / 10)} s)`];
  lines.push(out === "" ? "stdout: (empty)" : `stdout:\n${out}`);
  if (err !== "") lines.push(`stderr:\n${err}`);
  if (/sudo: (a terminal is required|a password is required|interactive authentication is required)/.test(result.stderr)) {
    lines.push("This needs sudo, which the team account does not have and must never be given a password for. Tell the person, and give them the exact command to run themselves in Orbita's terminal.");
  }
  return lines.join("\n");
}

function workspaceLine(workspace: LinkedWorkspace): string {
  const dir = oneLinePath(workspace.dir);
  return workspace.attached.length === 0 ? `${workspace.name} (${dir})` : `${workspace.name} (${dir}; also ${workspace.attached.map(oneLinePath).join(", ")})`;
}

const AGENT_NAME: Readonly<Record<LinkedAgentId, string>> = { "claude-code": "Claude Code", codex: "Codex", kimi: "Kimi", antigravity: "Antigravity" };

function agentFactText(fact: LinkedAgentFact): string {
  const name = AGENT_NAME[fact.id];
  if (fact.present === null) return `${name} unknown`;
  if (!fact.present) return `${name} not installed`;
  const where = fact.path === undefined ? "installed, path unknown" : oneLinePath(fact.path);
  if (fact.id !== "claude-code") return `${name} ${where}`;
  return `${name} ${where} (${fact.loggedIn === true ? "logged in" : fact.loggedIn === false ? "not logged in" : "login unknown"})`;
}

const OS_NAME: Record<CloudOs, string> = { linux: "Linux", macos: "macOS", windows: "Windows", harmony: "HarmonyOS", unknown: "unknown" };
const LINE_NAME: Record<CloudRouteKind, string> = { direct: "direct", tailscale: "Tailscale", relay: "relay" };

/** linked_computers 回给模型的那一段：名字、团队、系统、线路、五个环节与第一个没成立的那一句、命令行智能体、共享工作区。不带钥匙与邀请码 */
export function listText(all: readonly LinkedComputerFacts[], words: LinkWords): string {
  if (all.length === 0) return "No linked computer is set up on this device. The person adds one in Settings › Interconnect.";
  const blocks = all.map((computer) => {
    const lines = [`- ${computer.name}${computer.team === null ? "" : ` · team ${computer.team}`}`];
    if (computer.account !== null) lines.push(`  team account: ${computer.account}`);
    lines.push(`  system: ${OS_NAME[computer.os]}`);
    lines.push(`  line in use: ${computer.line.kind === null ? "" : `${LINE_NAME[computer.line.kind]} · `}${computer.line.address}`);
    lines.push(`  links: ${computer.links.links.map((link) => `${words.linkName[link.id]}: ${words.linkState[link.state]}`).join("; ")} (${String(computer.links.okCount)}/5)`);
    const first = firstLinkSentence(computer.links, computer.name, computer.account, words);
    if (first !== null) lines.push(`  not in place — ${words.linkName[first.link]}: ${first.sentence}`);
    if (computer.agents !== undefined) lines.push(`  command-line agents: ${computer.agents.map(agentFactText).join("; ")}`);
    lines.push(computer.workspaces.length === 0 ? "  shared workspaces: none" : `  shared workspaces: ${computer.workspaces.map(workspaceLine).join("; ")}`);
    if (!reachableOf(computer)) lines.push("  commands and files can't reach it until the first links hold again.");
    return lines.join("\n");
  });
  return [`Linked computers (${String(all.length)}):`, ...blocks].join("\n");
}

export interface ReadResult {
  path: string;
  size: number;
  binary: boolean;
  text: string;
  /** 只给了前面这么多字节 */
  shown: number;
}

export function readText(computer: string, result: ReadResult): string {
  const path = oneLinePath(result.path);
  if (result.binary) return `${path} on ${computer} is a binary file (${String(result.size)} bytes); it is not shown as text.`;
  const head = `${path} on ${computer} (${String(result.size)} bytes)`;
  const cut = result.size > result.shown ? `\n[… only the first ${String(result.shown)} bytes are shown; read the rest with linked_run (for example sed -n or tail) …]` : "";
  return `${head}:\n${result.text}${cut}`;
}

/** 一个 ~/ 或绝对路径落在哪个共享工作区的哪个文件夹里（只认字面，按最长的根）；不在任何一个里是 null */
export function workspacePlace(workspaces: readonly LinkedWorkspace[], path: string): { dir: string; root: string } | null {
  let best: { dir: string; root: string } | null = null;
  for (const workspace of workspaces) {
    for (const root of [workspace.dir, ...workspace.attached]) {
      const prefix = root.endsWith("/") ? root : `${root}/`;
      if (path !== root && !path.startsWith(prefix)) continue;
      if (best === null || root.length > best.root.length) best = { dir: workspace.dir, root };
    }
  }
  return best;
}

/** 相对路径按共享工作区的主文件夹解；不给工作区的相对路径不认（不猜家目录） */
export function resolvePath(path: string, workspace: LinkedWorkspace | null): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = path.trim();
  if (trimmed.includes("\u0000")) return { ok: false, error: "The path contains a NUL character." };
  const joined = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("/") ? trimmed : workspace === null ? null : `${workspace.dir.replace(/\/+$/, "")}/${trimmed}`;
  if (joined === null) return { ok: false, error: `"${trimmed}" is relative. Give an absolute path, a path starting with ~/, or name the shared workspace it is in.` };
  const normalized = normalize(joined);
  if (normalized === null) return { ok: false, error: `"${trimmed}" climbs above the home folder with ..; give the absolute path instead.` };
  return { ok: true, path: normalized };
}

/** 折掉 . 与 ..；~ 开头的往上爬出家目录是 null（不知道家目录在哪，不替它猜） */
function normalize(path: string): string | null {
  const lead = path.startsWith("~") ? "~" : "";
  const parts: string[] = [];
  for (const part of path.slice(lead.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.length > 0) parts.pop();
    else if (lead === "~") return null;
  }
  return `${lead}/${parts.join("/")}`.replace(/^~\/$/, "~");
}

/** 共享工作区按名字认（不分大小写）；认不出是 null */
export function workspaceNamed(computer: LinkedComputerFacts, name: string): LinkedWorkspace | null {
  return computer.workspaces.find((workspace) => sameName(workspace.name, name)) ?? null;
}
