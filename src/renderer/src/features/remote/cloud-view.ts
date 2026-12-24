/**
 * 设置 › 互联 的纯逻辑（React 无关，配测试）：一台互联电脑的探测结果与名册怎么读成列表的一行、成员卡、互联电脑状态卡。
 *
 * 分层（2026-12-24 用户定）：一眼看到的只有系统图标、名字、几个人、邀请同事（与出了事时图标角上的一个小点）；展开是同一张卡里
 * 分隔开的两块——成员（方头像 + 名字 + 一行小字，管理员悬停别人出「···」菜单）与互联电脑状态（一句话，出了事才展开）。
 * 管理员与「可以邀请」只是显示上的区分（见 shared/remote-setup.ts 的 CloudMember）：给谁看什么由这里定，组件只管摆。
 */
import type { CloudComputer, CloudLoginDir, CloudMember, CloudOs, CloudPerson, CloudProbe, CloudUnreachable } from "@shared/remote-setup";
import type { Messages } from "../../messages-en.ts";
import { timeoutKindOf } from "./setup-guide.ts";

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
 * 连上了、助手跑得起来，但我还没在这台互联电脑上起名（名册里没有本机记着的 id）：要起名才能用它上面的共享工作区。
 * 还在连（undefined）或连不上不算——连不上时本机记着的名字照样显示，不催人起名
 */
export function needsName(probe: CloudProbe | undefined): boolean {
  return probe !== undefined && probe.reachable && probe.python3 && probe.me === null;
}


/** 日期写成 MM-DD（跨年写 YYYY-MM-DD），和侧栏行尾的日期同一种写法 */
export function shortDate(at: number, now: number): string {
  const d = new Date(at);
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

// ———————————— 名册：我是谁、谁管、谁能邀请 ————————————

/** 卡上用哪份名册：连上了（有 python3）用探测读到的；否则本机记着的那份（staleSince = 读到它的本机时刻）；都没有是 null */
export function membersOf(
  probe: CloudProbe | undefined,
  computer: Pick<CloudComputer, "roster">,
): { people: readonly CloudMember[]; staleSince: number | null } | null {
  if (probe !== undefined && probe.reachable && probe.python3) return { people: probe.people, staleSince: null };
  if (computer.roster !== null) return { people: computer.roster.people, staleSince: computer.roster.seenAt };
  return null;
}

/**
 * 我在这台上是什么角色：
 * - unnamed：还没在这台上起名；
 * - manager / member：按名册里我那一条的标记；
 * - 名册看不出谁是管理员（还没读到过、没有 python3 读不了）：按 manager 显示——维护要用的东西都在
 */
export type CloudRole = "unnamed" | "manager" | "member";

export function roleOf(me: CloudPerson | null, people: readonly CloudMember[] | null): CloudRole {
  if (me === null) return "unnamed";
  if (people === null || !people.some((person) => person.manager)) return "manager";
  return people.some((person) => person.id === me.id && person.manager) ? "manager" : "member";
}

/**
 * 这台互联电脑的名册读到了什么（连上时探测读到的，或本机记着的那份）：
 * - unreadable：怎么都读不到（没有 python3、也没记过）；
 * - empty：读到了，一个人都没有（我起了名就是第一个，即管理员）；
 * - people：读到了，已经有人
 */
export type RosterState = "unreadable" | "empty" | "people";

export function rosterStateOf(members: { people: readonly unknown[] } | null): RosterState {
  if (members === null) return "unreadable";
  return members.people.length === 0 ? "empty" : "people";
}

/**
 * 互联电脑状态卡是站在谁的位置说话：manager = 我自己能修（管理员；名册看不出谁管；还没起名而名册是空的或读不到——
 * 我起了名就是管理员）；member = 告诉管理员（成员；还没起名、名册里已经有人——被邀请来加入现成的团队）
 */
export type CloudViewer = "manager" | "member";

export function viewerOf(role: CloudRole, roster: RosterState): CloudViewer {
  if (role === "member") return "member";
  if (role === "unnamed" && roster === "people") return "member";
  return "manager";
}

/**
 * 我能不能邀请同事（列表行上的「邀请同事」，还要连得上）：管理员总能；成员要名册里记着「可以邀请」；还没起名时不出。
 * （2026-12-24 起从没起过名的互联电脑不是卡、是一行「还没加完」；还会是 unnamed 的只有本机记着名字、名册里却没有了的那几台，
 * 那时名册是读到了的——原来「名册读不到就照改版前的样子」那一支走不到了，去掉）
 */
export function mayInviteOf(role: CloudRole, me: CloudPerson | null, people: readonly CloudMember[] | null): boolean {
  if (role === "manager") return true;
  if (role === "member") return people?.find((person) => person.id === me?.id)?.mayInvite === true;
  return false;
}

export function managersOf(people: readonly CloudMember[]): CloudMember[] {
  return people.filter((person) => person.manager);
}

// ———————————— 互联电脑状态：一句话（行上小点的提示也是它） ————————————

/**
 * 这台互联电脑此刻的状态，按先后取第一样：还在连 → 连不上 → 没有 python3（助手跑不了，名也起不了）→ 我还没起名 →
 * 没装 Claude Code → 登录明确过期 → 登录看不出 → 一切正常
 */
export type StatusFact =
  | { kind: "checking" }
  /** slow：超时里「连到了但没及时回应」的那一种（按 ssh 的原话分，同连不上的说明） */
  | { kind: "offline"; reason: CloudUnreachable; slow: boolean }
  /** mac：它是 macOS（python3 随命令行工具一起装，句子里说怎么装） */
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

/**
 * 列表行上系统图标角上的小点：连不上是红的；别的要处理的（还没起名、没有 python3、没装 Claude Code、登录过期）是琥珀色；
 * 一切正常、还在连、登录看不出（不挡发话）都不画。小点是可以整个拿掉的一层：拿掉只少一个提示，状态卡照旧
 */
export type StatusDot = "red" | "amber";

export function statusDotOf(fact: StatusFact): StatusDot | null {
  if (fact.kind === "offline") return "red";
  if (fact.kind === "python3" || fact.kind === "unnamed" || fact.kind === "claude" || fact.kind === "login-expired") return "amber";
  return null;
}

/** 出了事（有小点）：状态卡一打开详情就是展开的；没事时收成一行 */
export function statusStartsOpen(fact: StatusFact): boolean {
  return statusDotOf(fact) !== null;
}

/**
 * 状态卡的第一行（也是行上小点的提示与读屏文字）：站在看的人的位置说。管理员：事实加上该做什么；成员：事实加上该告诉谁
 * （managers = 管理员的名字，已经用顿号连好；空 = 名册看不出谁管，按管理员说）。连不上：照旧说连不上的原因。
 * 我还没起名的那一句恒是对我说的
 */
export function statusLineOf(fact: StatusFact, viewer: CloudViewer, managers: string, ssh: string, computer: string, t: Messages): string {
  if (fact.kind === "checking") return t.cloud.status.checking;
  if (fact.kind === "ok") return t.cloud.status.ok;
  if (fact.kind === "offline") return fact.reason === "timeout" ? t.cloud.reason.timeout(ssh, fact.slow) : t.cloud.reason[fact.reason](ssh);
  const self = fact.kind === "unnamed" || viewer === "manager" || managers === "";
  if (fact.kind === "python3" && fact.mac) return self ? t.cloud.status.self.python3Mac(computer) : t.cloud.status.tell.python3Mac(managers, computer);
  if (self) return t.cloud.status.self[fact.kind](computer);
  return t.cloud.status.tell[fact.kind](managers, computer);
}

/**
 * 状态那一块展开后除了地址、系统还摆什么——只补头一行（statusLineOf）没说的（2026-12-24 验收：不再把头一行重说一遍）：
 * - claude：「Claude Code 没找到」一行（只给能修的人看；头一行说的就是它时不出；没有 python3 只在头一行说）；
 * - login：登录一行怎么写——full 有效到哪天 / 过期带目录 / 看不出；expired-on 头一行已说过期，只补哪天与目录；
 *   dir 头一行已说看不出，只补是哪个目录；keychain 头一行已说看不出、它是 macOS：补一句登录在钥匙串里、对话失败时查什么；null 不出；
 * - retry：连得上但要处理（起名除外）时给「再试一次」，修好后在这里再测；连不上的下一步与再试一次在连不上的说明里
 */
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

/**
 * 列表的一行：名字、几个人（名册里有人才写；连不上时用本机记着的那份）、邀请同事（我能邀请且连得上）、小点。
 * 地址、我是谁、在线与否、还没起名这些都不在这一行
 */
export interface CloudRowView {
  /** 它跑的系统（行首的图标）：连上时是这次探测的，连不上 / 还在连时是本机记着的，都没有是 unknown */
  os: CloudOs;
  /** null = 不写人数 */
  count: number | null;
  invite: boolean;
  dot: StatusDot | null;
}

/** 系统：这次连上读到的（助手判断了的）为准，否则本机记着的那次 */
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

/** 名册里的我（连上时）；连不上 / 还在连时用本机记着的那份 */
export function shownMeOf(computer: Pick<CloudComputer, "me">, probe: CloudProbe | undefined): CloudPerson | null {
  return probe !== undefined && probe.reachable && probe.python3 ? probe.me : computer.me;
}

// ———————————— 成员卡 ————————————

/** 成员卡上的顺序：我在最前，然后是管理员，其余的人；同一档里按名册的顺序（助手已按名字排好） */
export function memberOrderOf(people: readonly CloudMember[], meId: string | null): CloudMember[] {
  const rank = (person: CloudMember): number => (person.id === meId ? 0 : person.manager ? 1 : 2);
  return people
    .map((person, index) => ({ person, index }))
    .sort((a, b) => rank(a.person) - rank(b.person) || a.index - b.index)
    .map((entry) => entry.person);
}

/** 名字下面那一行小字：你 / 管理员 / 可以邀请，几样之间用「 · 」；管理员不写可以邀请（总能邀请）；都没有是空的 */
export type MemberCaption = "you" | "manager" | "mayInvite";

export function memberCaptionOf(person: CloudMember, meId: string | null): MemberCaption[] {
  const parts: MemberCaption[] = [];
  if (person.id === meId) parts.push("you");
  if (person.manager) parts.push("manager");
  else if (person.mayInvite) parts.push("mayInvite");
  return parts;
}

/**
 * 「···」菜单里的一项。组件按 kind 取文字与动作；再加一样（以后的什么）就是这里多一个 kind、组件多一个分支。
 * step-down-blocked：我是唯一的管理员，「取消我的管理员」照样列出来但点不了，带着原因（不悄悄不见）
 */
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

/**
 * 一个人身上的「···」菜单有哪几项（空 = 不出「···」）。都要连得上、看的是此刻的名单（连不上时的旧名单只读）：
 * - 我自己：谁都有「改我的名字」与紧跟着的「换头像」；我是管理员时另有「取消我的管理员」（唯一的一位时点不了、写明原因）；
 * - 别人：只有管理员看得到——设为 / 取消管理员；不是管理员的人另有让他邀请 / 不再让他邀请（管理员总能邀请，不列）；
 *   最后是移除（另起一组）
 */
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

/**
 * 等着在成员卡里确认的那一件（只有两样会走到这里：取消我自己的管理员、移除一个人）。
 * 还作不作数按此刻的名单重算：菜单里已经没有这一项了（名单在底下变了、连不上了、我不再是管理员）就作废，回 null
 */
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
