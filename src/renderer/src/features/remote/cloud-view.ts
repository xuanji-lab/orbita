/** 管理员与「可以邀请」只是显示上的区分（shared/remote-setup.ts 的 CloudMember）：给谁看什么由这里定，组件只管摆。 */
import type { CloudComputer, CloudInvite, CloudInviteWithdrawResult, CloudLoginDir, CloudMember, CloudOs, CloudPerson, CloudProbe, CloudRetention, CloudUnreachable } from "@shared/remote-setup";
import type { Messages } from "../../messages-en.ts";
import { CLAUDE_DEFAULT_RETENTION_DAYS, retentionNoticeOf, timeoutKindOf } from "./setup-guide.ts";

/** unknown：登录可能在 macOS 钥匙串、环境变量或 apiKeyHelper 里，中性，不催登录 */
export type LoginState = { kind: "ok"; dir: CloudLoginDir } | { kind: "unknown"; dir: CloudLoginDir | null } | { kind: "expired"; latest: CloudLoginDir | null };

export function loginStateOf(probe: Extract<CloudProbe, { reachable: true }>): LoginState {
  const used = probe.loginDir;
  if (used !== null && used.state === "usable") return { kind: "ok", dir: used };
  if (used !== null && used.state === "expired") return { kind: "expired", latest: used };
  if (used !== null || probe.loginDirs.length === 0) return { kind: "unknown", dir: used };
  // 候选全过期时报最近过期的那一个：最可能是平时用的
  const latest = [...probe.loginDirs].sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))[0] ?? null;
  return { kind: "expired", latest };
}

/** 还在连（undefined）或连不上不算：连不上时本机记着的名字照样显示，不催人起名 */
export function needsName(probe: CloudProbe | undefined): boolean {
  return probe !== undefined && probe.reachable && probe.python3 && probe.me === null;
}


/** 和侧栏行尾的日期同一种写法 */
export function shortDate(at: number, now: number): string {
  const d = new Date(at);
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/** staleSince = 读到它的本机时刻；都没有是 null */
export function membersOf(
  probe: CloudProbe | undefined,
  computer: Pick<CloudComputer, "roster">,
): { people: readonly CloudMember[]; staleSince: number | null } | null {
  if (probe !== undefined && probe.reachable && probe.python3) return { people: probe.people, staleSince: null };
  if (computer.roster !== null) return { people: computer.roster.people, staleSince: computer.roster.seenAt };
  return null;
}

/** 名册看不出谁是管理员时按 manager 显示：维护要用的东西都在 */
export type CloudRole = "unnamed" | "manager" | "member";

export function roleOf(me: CloudPerson | null, people: readonly CloudMember[] | null): CloudRole {
  if (me === null) return "unnamed";
  if (people === null || !people.some((person) => person.manager)) return "manager";
  return people.some((person) => person.id === me.id && person.manager) ? "manager" : "member";
}

/** empty：我起了名就是第一个，即管理员 */
export type RosterState = "unreadable" | "empty" | "people";

export function rosterStateOf(members: { people: readonly unknown[] } | null): RosterState {
  if (members === null) return "unreadable";
  return members.people.length === 0 ? "empty" : "people";
}

/** 还没起名而名册是空的或读不到也算 manager：我起了名就是管理员 */
export type CloudViewer = "manager" | "member";

export function viewerOf(role: CloudRole, roster: RosterState): CloudViewer {
  if (role === "member") return "member";
  if (role === "unnamed" && roster === "people") return "member";
  return "manager";
}

export function mayInviteOf(role: CloudRole, me: CloudPerson | null, people: readonly CloudMember[] | null): boolean {
  if (role === "manager") return true;
  if (role === "member") return people?.find((person) => person.id === me?.id)?.mayInvite === true;
  return false;
}

export function managersOf(people: readonly CloudMember[]): CloudMember[] {
  return people.filter((person) => person.manager);
}

export type StatusFact =
  | { kind: "checking" }
  /** slow：超时里「连到了但没及时回应」的那一种（按 ssh 的原话分） */
  | { kind: "offline"; reason: CloudUnreachable; slow: boolean }
  /** mac：python3 随命令行工具一起装，句子里说怎么装 */
  | { kind: "python3"; mac: boolean }
  | { kind: "unnamed" }
  | { kind: "claude" }
  | { kind: "login-expired" }
  | { kind: "login-unknown" }
  | { kind: "ok" };

export function statusFactOf(probe: CloudProbe | undefined): StatusFact {
  if (probe === undefined) return { kind: "checking" };
  if (!probe.reachable) return { kind: "offline", reason: probe.reason, slow: probe.reason === "timeout" && timeoutKindOf(probe.detail) === "slow" };
  if (!probe.python3) return { kind: "python3", mac: probe.os === "macos" };
  if (probe.me === null) return { kind: "unnamed" };
  if (probe.claudePath === null) return { kind: "claude" };
  const login = loginStateOf(probe).kind;
  if (login === "expired") return { kind: "login-expired" };
  if (login === "unknown") return { kind: "login-unknown" };
  return { kind: "ok" };
}

/** 小点是可以整个拿掉的一层：拿掉只少一个提示，状态卡照旧 */
export type StatusDot = "red" | "amber";

export function statusDotOf(fact: StatusFact): StatusDot | null {
  if (fact.kind === "offline") return "red";
  if (fact.kind === "python3" || fact.kind === "unnamed" || fact.kind === "claude" || fact.kind === "login-expired") return "amber";
  return null;
}

export function statusStartsOpen(fact: StatusFact): boolean {
  return statusDotOf(fact) !== null;
}

/** managers 已经用顿号连好；空 = 名册看不出谁管，按管理员说。我还没起名的那一句恒是对我说的 */
export function statusLineOf(fact: StatusFact, viewer: CloudViewer, managers: string, ssh: string, computer: string, t: Messages): string {
  if (fact.kind === "checking") return t.cloud.status.checking;
  if (fact.kind === "ok") return t.cloud.status.ok;
  if (fact.kind === "offline") return fact.reason === "timeout" ? t.cloud.reason.timeout(ssh, fact.slow) : t.cloud.reason[fact.reason](ssh);
  const self = fact.kind === "unnamed" || viewer === "manager" || managers === "";
  if (fact.kind === "python3" && fact.mac) return self ? t.cloud.status.self.python3Mac(computer) : t.cloud.status.tell.python3Mac(managers, computer);
  if (self) return t.cloud.status.self[fact.kind](computer);
  return t.cloud.status.tell[fact.kind](managers, computer);
}

/** 只补头一行（statusLineOf）没说的，不把头一行重说一遍 */
export interface StatusDetails {
  claude: boolean;
  login: "full" | "expired-on" | "dir" | "keychain" | null;
  retry: boolean;
}

export function statusDetailsOf(fact: StatusFact, probe: CloudProbe | undefined, viewer: CloudViewer): StatusDetails {
  if (probe === undefined || !probe.reachable) return { claude: false, login: null, retry: false };
  const upkeep = viewer === "manager";
  const login = loginStateOf(probe);
  const loginRow = (): StatusDetails["login"] => {
    if (!upkeep || !probe.python3) return null;
    if (fact.kind === "login-expired") return login.kind === "expired" && login.latest !== null ? "expired-on" : null;
    if (fact.kind === "login-unknown") {
      if (probe.os === "macos") return "keychain";
      return login.kind === "unknown" && login.dir !== null ? "dir" : null;
    }
    return "full";
  };
  return {
    claude: upkeep && probe.claudePath === null && fact.kind !== "claude",
    login: loginRow(),
    retry: statusDotOf(fact) !== null && fact.kind !== "unnamed",
  };
}

export interface CloudRowView {
  /** 连不上 / 还在连时是本机记着的，都没有是 unknown */
  os: CloudOs;
  /** null = 不写人数 */
  count: number | null;
  invite: boolean;
  dot: StatusDot | null;
}

export function osOf(computer: Pick<CloudComputer, "roster">, probe: CloudProbe | undefined): CloudOs {
  if (probe !== undefined && probe.reachable && probe.python3) return probe.os;
  return computer.roster?.os ?? "unknown";
}

export function cloudRowOf(computer: Pick<CloudComputer, "me" | "roster">, probe: CloudProbe | undefined): CloudRowView {
  const members = membersOf(probe, computer);
  const people = members?.people ?? null;
  const me = shownMeOf(computer, probe);
  const connected = probe !== undefined && probe.reachable && probe.python3;
  return {
    os: osOf(computer, probe),
    count: people !== null && people.length > 0 ? people.length : null,
    invite: connected && mayInviteOf(roleOf(me, people), me, people),
    dot: statusDotOf(statusFactOf(probe)),
  };
}

export function shownMeOf(computer: Pick<CloudComputer, "me">, probe: CloudProbe | undefined): CloudPerson | null {
  return probe !== undefined && probe.reachable && probe.python3 ? probe.me : computer.me;
}

/** 同一档里按名册的顺序（助手已按名字排好） */
export function memberOrderOf(people: readonly CloudMember[], meId: string | null): CloudMember[] {
  const rank = (person: CloudMember): number => (person.id === meId ? 0 : person.manager ? 1 : 2);
  return people
    .map((person, index) => ({ person, index }))
    .sort((a, b) => rank(a.person) - rank(b.person) || a.index - b.index)
    .map((entry) => entry.person);
}

/** 管理员不写可以邀请（总能邀请） */
export type MemberCaption = "you" | "manager" | "mayInvite";

export function memberCaptionOf(person: CloudMember, meId: string | null): MemberCaption[] {
  const parts: MemberCaption[] = [];
  if (person.id === meId) parts.push("you");
  if (person.manager) parts.push("manager");
  else if (person.mayInvite) parts.push("mayInvite");
  return parts;
}

/** step-down-blocked：唯一的管理员照样列出这一项但点不了，带着原因，不悄悄不见 */
export type MemberMenuItem =
  | { kind: "make-manager" }
  | { kind: "unset-manager" }
  | { kind: "grant-invite" }
  | { kind: "revoke-invite" }
  | { kind: "remove" }
  | { kind: "rename-me" }
  | { kind: "picture-me" }
  | { kind: "step-down" }
  | { kind: "step-down-blocked" };

/** 空 = 不出「···」。连不上时的旧名单只读 */
export function memberMenuOf(target: CloudMember, people: readonly CloudMember[], meId: string | null, role: CloudRole, live: boolean): MemberMenuItem[] {
  if (!live || meId === null) return [];
  if (target.id === meId) {
    const items: MemberMenuItem[] = [{ kind: "rename-me" }, { kind: "picture-me" }];
    if (role === "manager" && target.manager) items.push({ kind: managersOf(people).length > 1 ? "step-down" : "step-down-blocked" });
    return items;
  }
  if (role !== "manager") return [];
  const items: MemberMenuItem[] = [{ kind: target.manager ? "unset-manager" : "make-manager" }];
  if (!target.manager) items.push({ kind: target.mayInvite ? "revoke-invite" : "grant-invite" });
  items.push({ kind: "remove" });
  return items;
}

/** 还作不作数按此刻的名单重算：菜单里已经没有这一项了就作废 */
export type PendingMember = { kind: "step-down" | "remove"; personId: string };

export function pendingMemberOf(
  pending: PendingMember | null,
  people: readonly CloudMember[],
  meId: string | null,
  role: CloudRole,
  live: boolean,
): PendingMember | null {
  if (pending === null) return null;
  const target = people.find((person) => person.id === pending.personId);
  if (target === undefined) return null;
  return memberMenuOf(target, people, meId, role, live).some((item) => item.kind === pending.kind) ? pending : null;
}

/**
 * 会话保留那一行谁都看得到；「保留更久」只给管理员、只在保留得短时出（够长就没什么要做的）。
 * 旧助手不报保留天数（undefined）：不出这一行
 */
export type RetentionRow = { value: { kind: "days"; days: number } | { kind: "unknown" }; longer: boolean } | null;

export function retentionRowOf(retention: CloudRetention | undefined, viewer: CloudViewer): RetentionRow {
  if (retention === undefined) return null;
  if (retention.days === "unknown") return { value: { kind: "unknown" }, longer: false };
  const days = retention.days === "default" ? CLAUDE_DEFAULT_RETENTION_DAYS : retention.days;
  return { value: { kind: "days", days }, longer: viewer === "manager" && retentionNoticeOf(retention.days)?.kind === "short" };
}

const HOUR_MS = 3_600_000;

/** 到了期的不再列（互联电脑下次跑助手时自己清掉）；只给能邀请的人看，谁邀请的谁不写 */
export function invitesShownOf(invites: readonly CloudInvite[] | undefined, mayInvite: boolean, now: number): { id: string; hoursLeft: number }[] {
  if (!mayInvite || invites === undefined) return [];
  return invites
    .filter((invite) => invite.expiresAt > now)
    .sort((a, b) => a.expiresAt - b.expiresAt)
    .map((invite) => ({ id: invite.id, hoursLeft: Math.floor((invite.expiresAt - now) / HOUR_MS) }));
}

/** 邀请窗关上时：码开出来了、消息一次都没复制过（复制按钮、在框里选中复制都算），那份邀请没人收到，撤掉 */
export function unsentInviteOf(sheet: { invite: { id: string } | null; copied: boolean }): string | null {
  return sheet.invite !== null && !sheet.copied ? sheet.invite.id : null;
}

/** 撤不成就不动那一行：它照样会到期，也能手动撤 */
export function invitesAfterUnsentWithdraw(result: CloudInviteWithdrawResult): CloudInvite[] | null {
  return result.ok ? result.invites : null;
}
