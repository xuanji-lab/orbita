/**
 * 加一台互联电脑时给团队在那台电脑上建一个自己的系统账号：人用自己能 sudo 的登录在 Orbita 的终端里跑一段 bash，
 * 密码只交给那边的 sudo。拼进去的值都先校验、再按 POSIX 单引号转义；跑两次第二次什么都不改；
 * 跑到一半停下的，下一次认得出是这个团队的账号、接着做完（不删账号）。
 */
import {
  isRelayAccount,
  parsePublicKey,
  parseSshAddress,
  sameSshAddress,
  type CloudComputer,
  type CloudOs,
  type SshAddress,
} from "../../../../shared/remote-setup.ts";
import { decodeInviteCode } from "../../../../shared/invite-code.ts";
import type { TeamAccountCheckResult, TeamAddComputerResult, TeamFailure, TeamJoinResult } from "../../../../shared/remote-team.ts";
import type { ComputerLinks, Link } from "../../../../shared/remote-links.ts";
import type { Messages } from "../../messages-en.ts";
import { quoteArg, sshSessionCommand, type ShellKind } from "./terminal-command.ts";
import { relayPrepareRemote, sudoSelf } from "./relay-prepare.ts";

type ScriptWords = Messages["cloud"]["teamAccount"]["script"];

export type TeamAccountChoice = "new" | "existing";

/** 不是 Linux 就不给「新建一个」：useradd、getent 这一套只在 Linux 上 */
export function teamAccountChoicesOf(knownOs: CloudOs | null): TeamAccountChoice[] {
  return knownOs !== null && knownOs !== "linux" && knownOs !== "unknown" ? ["existing"] : ["new", "existing"];
}

const TEAM_ID = /^tm-([0-9a-f]{16})$/;

/** orbita- 加团队 id 的前 8 位十六进制：15 个字符，小写字母开头，是合格的 Linux 用户名 */
export function teamAccountName(teamId: string): string | null {
  const found = TEAM_ID.exec(teamId);
  if (found === null) return null;
  const name = `orbita-${(found[1] ?? "").slice(0, 8)}`;
  return isRelayAccount(name) ? name : null;
}

const TEAM_MADE = /^orbita-[0-9a-f]{8}$/;

/** teamAccountName 起出来的那种名字：teamAccountScript 建的账号，在 sudo 组里就停下，所以从来用不了 sudo */
export function isTeamMadeAccount(user: string): boolean {
  return TEAM_MADE.test(user);
}

export function sameMachine(a: SshAddress, b: SshAddress): boolean {
  return a.host === b.host && (a.port ?? 22) === (b.port ?? 22);
}

/** 同一台电脑上已经加过的别的账号记着的系统；看不出是 null */
export function knownOsOf(computers: readonly Pick<CloudComputer, "ssh" | "roster">[], login: SshAddress): CloudOs | null {
  for (const computer of computers) {
    const parsed = parseSshAddress(computer.ssh);
    const os = computer.roster?.os;
    if (parsed.ok && sameMachine(parsed.address, login) && os !== undefined && os !== "unknown") return os;
  }
  return null;
}

export type TeamLoginProblem = "invalid" | "port" | "ipv6-port" | "no-account" | "same" | "added";

export type TeamLoginCheck =
  | { kind: "empty" }
  | { kind: "refused"; problem: TeamLoginProblem; account: string | null; computer: string | null }
  | { kind: "not-linux"; login: SshAddress }
  | { kind: "ok"; login: SshAddress; teamId: string; account: string; address: string };

/** 人填的「账号@地址」：校验过、算出要建的账号、拼好之后接着加用的地址。notLinux = 这一次跑出来那边不是 Linux 的那几台 */
export function teamLoginCheckOf(
  text: string,
  computers: readonly Pick<CloudComputer, "ssh" | "roster" | "name">[],
  options: { teamId: string; notLinux?: readonly string[] },
): TeamLoginCheck {
  const value = text.trim();
  if (value === "") return { kind: "empty" };
  const parsed = parseSshAddress(value);
  if (!parsed.ok) return { kind: "refused", problem: parsed.problem, account: null, computer: null };
  const login = parsed.address;
  if (login.user === null) return { kind: "refused", problem: "no-account", account: null, computer: null };
  const teamId = options.teamId;
  const account = teamAccountName(teamId);
  if (account === null) return { kind: "refused", problem: "invalid", account: null, computer: null };
  if (login.user === account) return { kind: "refused", problem: "same", account, computer: null };
  const address = `${account}@${login.host}${login.port === null ? "" : `:${String(login.port)}`}`;
  const added = computers.find((computer) => sameSshAddress(computer.ssh, address));
  if (added !== undefined) return { kind: "refused", problem: "added", account, computer: added.name };
  const os = knownOsOf(computers, login);
  const flagged = (options.notLinux ?? []).some((other) => {
    const at = parseSshAddress(other);
    return at.ok && sameMachine(at.address, login);
  });
  if (flagged || (os !== null && os !== "linux")) return { kind: "not-linux", login };
  return { kind: "ok", login, teamId, account, address };
}

function sh(value: string): string {
  return quoteArg(value, "posix") ?? "''";
}

export const TEAM_ACCOUNT_LINE = "orbita-team-account:";

export const TEAM_ACCOUNT_FAILURES = ["not-linux", "root", "same", "taken", "no-useradd", "create", "home", "key", "check", "sudo-group"] as const;

export type TeamAccountFailure = (typeof TEAM_ACCOUNT_FAILURES)[number];

export type TeamAccountState = "new" | "fixed" | "same";

export function teamAccountMark(teamId: string): string {
  return `Orbita team ${teamId}`;
}

/** 以团队账号的身份跑：$1 家目录、$2 公钥行、$3「类型 本体」。不以 root 碰团队自己能改的 ~/.ssh（软链换掉也伤不到别处） */
const AS_ACCOUNT = [
  "set -u",
  "umask 077",
  'cd "$1" || exit 1',
  "CHANGED=",
  "if [ -L .ssh ] || { [ -e .ssh ] && [ ! -d .ssh ]; }; then exit 1; fi",
  "if [ ! -d .ssh ]; then mkdir .ssh || exit 1; CHANGED=1; fi",
  '[ "$(stat -c %a .ssh)" = 700 ] || { chmod 700 .ssh && CHANGED=1; } || exit 1',
  "AK=.ssh/authorized_keys",
  'if [ -L "$AK" ] || { [ -e "$AK" ] && [ ! -f "$AK" ]; }; then exit 1; fi',
  'if ! { [ -f "$AK" ] && grep -v "^[[:space:]]*#" "$AK" | grep -qF -- "$3"; }; then',
  '  NEXT=$(mktemp "$AK.XXXXXX") || exit 1',
  '  { if [ -f "$AK" ]; then cat "$AK"; fi; } > "$NEXT" || { rm -f "$NEXT"; exit 1; }',
  '  if [ -s "$NEXT" ] && [ -n "$(tail -c1 "$NEXT")" ]; then echo >> "$NEXT"; fi',
  '  printf "%s\\n" "$2" >> "$NEXT" && chmod 600 "$NEXT" && mv "$NEXT" "$AK" || { rm -f "$NEXT"; exit 1; }',
  "  CHANGED=1",
  "fi",
  '[ "$(stat -c %a "$AK")" = 600 ] || { chmod 600 "$AK" && CHANGED=1; } || exit 1',
  '[ -z "$CHANGED" ] || echo changed',
].join("\n");

export interface TeamAccountInput {
  teamId: string;
  publicKey: string;
}

/**
 * 以人的账号跑（bash 文件），先看是不是 Linux，再 sudo true、经 sudo 以 root 重跑自己。
 * 倒数第二行是给人看的一句，最后一行是给步骤认的：
 * `orbita-team-account: ok <账号> new|fixed|same home=700 ssh=700 keys=600` 或 `orbita-team-account: fail <原因> <账号>`
 */
export function teamAccountScript(input: TeamAccountInput, words: ScriptWords): string | null {
  const account = teamAccountName(input.teamId);
  const key = parsePublicKey(input.publicKey);
  if (account === null || !key.ok) return null;
  const blob = key.line.split(" ").slice(0, 2).join(" ");
  const fail = (code: TeamAccountFailure, text: string): string => `fail ${code} ${sh(text)}`;
  return [
    `[ "\${1:-}" = again ] || printf '\\033[H\\033[2J\\033[3J%s\\n' ${sh(words.start(account))}`,
    "set -u",
    "export LC_ALL=C",
    `ACCOUNT=${account}`,
    `end() { printf '%s\\n' "$1" "${TEAM_ACCOUNT_LINE} $2"; exit "$3"; }`,
    'fail() { end "$2" "fail $1 $ACCOUNT" 1; }',
    `[ "$(uname -s 2>/dev/null)" = Linux ] || ${fail("not-linux", words.failed["not-linux"])}`,
    ...sudoSelf(fail("root", words.failed.root)),
    `MARK=${sh(teamAccountMark(input.teamId))}`,
    `KEY=${sh(key.line)}`,
    `BLOB=${sh(blob)}`,
    `INNER=${sh(AS_ACCOUNT)}`,
    `[ "$ACCOUNT" != "\${SUDO_USER:-}" ] || ${fail("same", words.failed.same)}`,
    "HOW=same",
    'touched() { [ "$HOW" = new ] || HOW=fixed; }',
    'if ENTRY=$(getent passwd "$ACCOUNT"); then',
    `  [ "$(printf '%s\\n' "$ENTRY" | cut -d: -f5)" = "$MARK" ] || ${fail("taken", words.failed.taken(account))}`,
    "else",
    `  command -v useradd >/dev/null 2>&1 || ${fail("no-useradd", words.failed["no-useradd"])}`,
    "  LOGIN_SHELL=/bin/bash",
    '  [ -x "$LOGIN_SHELL" ] || LOGIN_SHELL=/bin/sh',
    `  useradd -m -s "$LOGIN_SHELL" -c "$MARK" -p '*' "$ACCOUNT" || ${fail("create", words.failed.create)}`,
    "  HOW=new",
    `  ENTRY=$(getent passwd "$ACCOUNT") || ${fail("create", words.failed.create)}`,
    "fi",
    "HOME_DIR=$(printf '%s\\n' \"$ENTRY\" | cut -d: -f6)",
    `GROUP=$(id -gn "$ACCOUNT") || ${fail("home", words.failed.home)}`,
    `case "$HOME_DIR" in /?*) ;; *) ${fail("home", words.failed.home)} ;; esac`,
    `[ ! -L "$HOME_DIR" ] || ${fail("home", words.failed.home)}`,
    `[ -e "$HOME_DIR" ] || { install -d -m 700 -o "$ACCOUNT" -g "$GROUP" "$HOME_DIR" && touched; } || ${fail("home", words.failed.home)}`,
    `[ -d "$HOME_DIR" ] || ${fail("home", words.failed.home)}`,
    `[ "$(stat -c %U "$HOME_DIR")" = "$ACCOUNT" ] || { chown "$ACCOUNT:$GROUP" "$HOME_DIR" && touched; } || ${fail("home", words.failed.home)}`,
    `[ "$(stat -c %a "$HOME_DIR")" = 700 ] || { chmod 700 "$HOME_DIR" && touched; } || ${fail("home", words.failed.home)}`,
    `OUT=$(sudo -u "$ACCOUNT" -- sh -c "$INNER" sh "$HOME_DIR" "$KEY" "$BLOB") || ${fail("key", words.failed.key)}`,
    '[ -z "$OUT" ] || touched',
    "WANT=$(printf '700 %s\\n700 %s\\n600 %s' \"$ACCOUNT\" \"$ACCOUNT\" \"$ACCOUNT\")",
    `[ "$(stat -c '%a %U' "$HOME_DIR" "$HOME_DIR/.ssh" "$HOME_DIR/.ssh/authorized_keys" 2>/dev/null)" = "$WANT" ] || ${fail("check", words.failed.check)}`,
    `case " $(id -nG "$ACCOUNT" 2>/dev/null) " in *" sudo "*|*" wheel "*|*" admin "*) ${fail("sudo-group", words.failed["sudo-group"])} ;; esac`,
    "DONE_HOW=\"home=700 ssh=700 keys=600\"",
    'case "$HOW" in',
    `  new) end ${sh(words.new(account))} "ok $ACCOUNT new $DONE_HOW" 0 ;;`,
    `  fixed) end ${sh(words.fixed(account))} "ok $ACCOUNT fixed $DONE_HOW" 0 ;;`,
    `  *) end ${sh(words.same(account))} "ok $ACCOUNT same $DONE_HOW" 0 ;;`,
    "esac",
  ].join("\n");
}

export function teamAccountCommand(login: SshAddress, script: string, shell: ShellKind): string | null {
  const address = `${login.user ?? ""}@${login.host}${login.port === null ? "" : `:${String(login.port)}`}`;
  return sshSessionCommand(address, shell, relayPrepareRemote(script));
}

export type TeamAccountResult = { kind: "ok"; state: TeamAccountState } | { kind: "failed"; failure: TeamAccountFailure };

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

function isFailure(value: string): value is TeamAccountFailure {
  return (TEAM_ACCOUNT_FAILURES as readonly string[]).includes(value);
}

/** 终端里的输出（可能带颜色、\r）里最后一行认得的、说的是这个账号的结果；没有是 null */
export function teamAccountResultOf(output: string, account: string): TeamAccountResult | null {
  const lines = output.replace(ANSI, "").split(/\r\n|\r|\n/);
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = (lines[at] ?? "").trim();
    const ok = /^orbita-team-account: ok (\S+) (new|fixed|same) home=700 ssh=700 keys=600$/.exec(line);
    if (ok !== null && ok[1] === account) return { kind: "ok", state: ok[2] as TeamAccountState };
    const failed = /^orbita-team-account: fail ([a-z-]+) (\S+)$/.exec(line);
    if (failed !== null && failed[2] === account && isFailure(failed[1] ?? "")) return { kind: "failed", failure: failed[1] as TeamAccountFailure };
  }
  return null;
}

/**
 * 这一次走哪条路：
 * - team-add：管理员在团队里按了「加电脑」，账号查过之后由团队那边加（不起名，人在团队里已经有名字）；
 * - team-join：贴的是团队的邀请（码里带团队 id），起名之后加入整个团队；
 * - single：其余（地址、旧的码），照旧一台一台加
 */
export type AddPath = "team-add" | "team-join" | "single";

export function addPathOf(team: { id: string } | null | undefined, code: string | undefined): AddPath {
  if (team !== null && team !== undefined) return "team-add";
  if (code === undefined) return "single";
  return decodeInviteCode(code)?.team !== undefined ? "team-join" : "single";
}

/** 接着加一份团队邀请时码已经不在手里：记着它是团队邀请，就照团队邀请的路走 */
export function resumedPathOf(path: AddPath, teamJoin: boolean): AddPath {
  return path === "single" && teamJoin ? "team-join" : path;
}

/** 账号给了别的团队：第一环停在这里，后面四环都回到还没开始 */
export function refusedLinksOf(links: ComputerLinks): ComputerLinks {
  return {
    links: links.links.map((link, at): Link => (at === 0 ? { id: link.id, state: "broken", reason: "refused" } : { id: link.id, state: "todo", reason: null })),
    firstNotOk: 0,
    okCount: 0,
  };
}

export type TeamAddStage =
  | { kind: "steps" }
  | { kind: "check" }
  | { kind: "other-team" }
  | { kind: "add" }
  | { kind: "failed"; failure: TeamFailure }
  | { kind: "done"; computerId: string; localId: string };

/**
 * 团队那边加一台：前三步（连得上、是这台、它认识你）过了才问账号装着什么；别的团队的就停；
 * 空的或本来就是这个团队的就加。check / add：还没问是 null，问着是 "pending"
 */
export function teamAddStageOf(input: {
  admitted: boolean;
  check: TeamAccountCheckResult | "pending" | null;
  add: TeamAddComputerResult | "pending" | null;
}): TeamAddStage {
  if (!input.admitted) return { kind: "steps" };
  const { check, add } = input;
  if (add !== null && add !== "pending") {
    if (add.ok) return { kind: "done", computerId: add.computerId, localId: add.localId };
    return add.failure === "other-team" ? { kind: "other-team" } : { kind: "failed", failure: add.failure };
  }
  if (add === "pending") return { kind: "add" };
  if (check === null || check === "pending") return { kind: "check" };
  if (!check.ok) return { kind: "failed", failure: check.failure };
  return check.fit === "other-team" ? { kind: "other-team" } : { kind: "add" };
}

type TeamWords = Messages["cloud"]["teamAccount"]["team"];

/** 团队那边没成：每一种一句话；other-team 用「换一个账号」那一句，config-damaged 用 unreadable（configUnreadableLine，与侧栏、设置页同一句） */
export function teamFailureSentenceOf(failure: TeamFailure, computer: string, words: TeamWords, taken: string, unreadable: string): string {
  if (failure === "config-damaged") return unreadable;
  return failure === "other-team" ? taken : words.failure[failure](computer);
}

/** 加入没成：码在团队的另一台上先被别人用了，说的就是用码那一步的「已经用过了」 */
export function teamJoinFailureSentenceOf(failure: Extract<TeamJoinResult, { ok: false }>["failure"], computer: string, words: TeamWords, taken: string, used: string, unreadable: string): string {
  return failure === "used" ? used : teamFailureSentenceOf(failure, computer, words, taken, unreadable);
}

/** 没成之后能做的：other-team 换账号；连不上、回答看不懂再试；其余（不是管理员、不在团队里、已经加过……）只能回去 */
export function teamFailureActionOf(failure: TeamFailure): "change" | "retry" | "back" {
  if (failure === "other-team") return "change";
  return failure === "offline" || failure === "invalid" ? "retry" : "back";
}

export interface TeamJoinSummary {
  team: string;
  joined: string[];
  waiting: string[];
}

/** 加入之后每台怎样：能用了的、等队友带过去的；名字取团队里的，找不到的那台不列 */
export function teamJoinSummaryOf(result: Extract<TeamJoinResult, { ok: true }>): TeamJoinSummary {
  const team = result.teams.teams.find((each) => each.id === result.teamId);
  const nameOf = (id: string): string | null => team?.computers.find((computer) => computer.id === id)?.name ?? null;
  const pick = (outcome: "joined" | "waiting"): string[] => result.computers.flatMap((each) => (each.outcome === outcome ? [nameOf(each.computerId)].filter((name) => name !== null) : []));
  return { team: team?.name ?? "", joined: pick("joined"), waiting: pick("waiting") };
}

/** 加入之后交给页面的：团队、第一台（邀请里那台）在团队里的 id 与本机的 id */
export function teamJoinDoneOf(result: Extract<TeamJoinResult, { ok: true }>): { teamId: string; computerId: string | null; localId: string | null } {
  const first = result.computers[0]?.computerId ?? null;
  const team = result.teams.teams.find((each) => each.id === result.teamId);
  const localId = first === null ? null : (team?.computers.find((computer) => computer.id === first)?.localId ?? null);
  return { teamId: result.teamId, computerId: first, localId };
}
