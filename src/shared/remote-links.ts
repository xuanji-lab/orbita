/**
 * 从这个人到一台互联电脑的五个环节：连得上 → 是这台（主机密钥）→ 它认识你（本机的钥被接受）→ 你有名字 → 那边的智能体能用。
 * 只用应用已经知道的：存着的这台（或还没加完的那条记录）、最近一次探测、上次连上时的探测。句子由 renderer 按 reason 拼。
 */
import type { CloudComputer, CloudPendingAddition, CloudProbe } from "./remote-setup.ts";

export type LinkState = "ok" | "broken" | "todo";

export type LinkId = "reachable" | "host" | "admitted" | "named" | "agent";

export const LINK_IDS: readonly LinkId[] = ["reachable", "host", "admitted", "named", "agent"];

/**
 * broken 一定带 reason；ok 只有 agent 可能带 login-unknown（看不出登录了没有，不挡发话）；todo 不带。
 * - reachable：timeout / refused / not-found / unknown（同「测试连接」的原因码）
 * - host：host-key = 本机没记着这台的主机密钥；host-key-changed = 出示的不是记着的那把
 * - admitted：no-key = 那边不认本机的钥
 * - agent：no-python3 / no-claude / login-expired
 */
export type LinkReason =
  | "timeout"
  | "refused"
  | "not-found"
  | "unknown"
  | "host-key"
  | "host-key-changed"
  | "no-key"
  | "no-python3"
  | "no-claude"
  | "login-expired"
  | "login-unknown";

export interface Link {
  id: LinkId;
  state: LinkState;
  reason: LinkReason | null;
  /** 只在 agent 那一格、ok 时有：这个账号用不了 Claude Code，会话用这台设备自己的模型服务跑 */
  ownModel?: true;
}

export interface ComputerLinks {
  /** 恰好五个，按 LINK_IDS 的顺序 */
  links: Link[];
  /** 第一个不是 ok 的（从 0 起）；五个都 ok 是 null */
  firstNotOk: number | null;
  okCount: number;
}

type Reachable = Extract<CloudProbe, { reachable: true }>;

/**
 * - saved：remote.json 里的这台。probe = 最近一次探测（还没探过是 null）；lastReachable = 这次运行里上一次连上时的探测，
 *   连不上时后面几环按它算
 * - pending：还没加完的那条记录；probe = 最近一次对它的地址的探测
 */
export type LinkSubject =
  | { kind: "saved"; computer: CloudComputer; probe: CloudProbe | null; lastReachable?: Reachable | null }
  | { kind: "pending"; addition: CloudPendingAddition; probe: CloudProbe | null };

type Cell = Omit<Link, "id">;

const OK: Cell = { state: "ok", reason: null };
const TODO: Cell = { state: "todo", reason: null };

function broken(reason: LinkReason): Cell {
  return { state: "broken", reason };
}

/**
 * 智能体那一环按这台设备算：ownModel = 这台设备至少有一家能在互联电脑上跑的模型服务（ownModelRunsLinked）。
 * 同一台电脑，有这种服务的人是绿的，没有的人照样看到 Claude Code 那一句
 */
export interface LinkOptions {
  ownModel?: boolean;
}

function claudeOf(probe: Reachable): Cell {
  if (!probe.python3) return broken("no-python3");
  if (probe.claudePath === null) return broken("no-claude");
  const login = probe.loginDir;
  if (login === null) return probe.loginDirs.length > 0 ? broken("login-expired") : { state: "ok", reason: "login-unknown" };
  if (login.state === "expired") return broken("login-expired");
  return login.state === "unknown" ? { state: "ok", reason: "login-unknown" } : OK;
}

function agentOf(probe: Reachable, options: LinkOptions): Cell {
  const claude = claudeOf(probe);
  if (claude.state === "ok" || !probe.python3 || options.ownModel !== true) return claude;
  return { state: "ok", reason: null, ownModel: true };
}

/** 这个账号在那边用得了 Claude Code（登录看不出来也算）：选模型菜单出不出「Claude Code」那一项 */
export function claudeCodeUsableOf(probe: Reachable): boolean {
  return claudeOf(probe).state === "ok";
}

/** 名册缓存是那次连上时读的：那时名册里没有我，就算没名字 */
function namedOf(computer: CloudComputer): boolean {
  const me = computer.me;
  if (me === null) return false;
  const people = computer.roster?.people ?? [];
  return people.length === 0 || people.some((person) => person.id === me.id);
}

/** 存进 remote.json 之前就连通过、核过主机密钥、本机的钥进去过（起名要经那边的助手） */
function savedCells(subject: Extract<LinkSubject, { kind: "saved" }>, options: LinkOptions): Cell[] {
  const { computer, probe } = subject;
  const current = probe !== null && probe.reachable ? probe : null;
  const last = current ?? subject.lastReachable ?? null;
  const named = current !== null && current.python3 ? current.me !== null : namedOf(computer);
  const known: Cell[] = [OK, OK, OK, named ? OK : TODO, last === null ? TODO : agentOf(last, options)];
  if (probe === null || probe.reachable) return known;
  return failedAt(probe.reason, known, false);
}

/** 失败在哪一环：前面的 ok，这一环红（等人动手的那几种在还没加完时是空），后面的照 known */
function failedAt(reason: Extract<CloudProbe, { reachable: false }>["reason"], known: Cell[], pending: boolean): Cell[] {
  const at = reason === "host-key" || reason === "host-key-changed" ? 1 : reason === "no-key" ? 2 : 0;
  const cell = pending && (reason === "host-key" || reason === "no-key") ? TODO : broken(reason);
  return known.map((each, index) => (index < at ? OK : index === at ? cell : each));
}

/** 还没加完的：做到哪一环算到哪一环，后面都空；那边的智能体只在已经看出用不了时标红 */
function pendingCells(subject: Extract<LinkSubject, { kind: "pending" }>, options: LinkOptions): Cell[] {
  const { addition, probe } = subject;
  const verified = addition.verified !== null;
  const known: Cell[] = [verified ? OK : TODO, verified ? OK : TODO, TODO, TODO, TODO];
  if (probe === null) return known;
  if (!probe.reachable) return failedAt(probe.reason, known, true);
  const agent = agentOf(probe, options);
  return [OK, OK, OK, TODO, agent.state === "broken" ? agent : TODO];
}

export function computerLinks(subject: LinkSubject, options: LinkOptions = {}): ComputerLinks {
  const cells = subject.kind === "saved" ? savedCells(subject, options) : pendingCells(subject, options);
  const links = LINK_IDS.map((id, index): Link => ({ id, ...(cells[index] ?? TODO) }));
  const first = links.findIndex((link) => link.state !== "ok");
  return { links, firstNotOk: first < 0 ? null : first, okCount: links.filter((link) => link.state === "ok").length };
}
