import type { RelayKeyResult, RelayTunnelInstallResult, RelayTunnelReport, RelayTunnelStatusResult, RelayTunnelTarget } from "../../../../shared/remote-relay.ts";
import { parseRelayPublicKey, sameRelayTarget } from "../../../../shared/remote-relay.ts";
import {
  isRelayAccount,
  parseSshAddress,
  type CloudAuthMethods,
  type CloudComputer,
  type CloudOs,
  type CloudRelay,
  type CloudRelayDraft,
  type CloudRelaySide,
  type SshAddress,
  type SshAddressProblem,
} from "../../../../shared/remote-setup.ts";
import { teamOfLocalComputer, type CloudTeams } from "../../../../shared/remote-team.ts";
import type { Messages } from "../../messages-en.ts";
import type { RelayTrial } from "./lines-panel.ts";
import { passwordOffRemote, relayPrepareScript } from "./relay-prepare.ts";
import {
  loopbackAuthCommand,
  parseRelayLogin,
  relayFieldsOf,
  relayKeyCommand,
  relayKeyOptions,
  relaySshdSnippet,
  relayTunnelCommand,
  relayTunnelFull,
  sshdPortOf,
} from "./route-guide.ts";
import { isTeamMadeAccount, sameMachine } from "./team-account.ts";
import { sshSessionCommand, type ShellKind } from "./terminal-command.ts";

/** 人没填时先用这两样写进消息；中转站主人要换可以换，换了告诉我们 */
export const RELAY_SUGGESTED = { account: "orbita", port: "2222" } as const;

export function relayDraftWithSuggestions(draft: CloudRelayDraft): CloudRelayDraft {
  return {
    ...draft,
    account: draft.account.trim() === "" ? RELAY_SUGGESTED.account : draft.account,
    port: draft.port.trim() === "" ? RELAY_SUGGESTED.port : draft.port,
  };
}

/** 不出带占位的消息：缺了什么就是 null */
export function relayOwnerRequest(m: Messages["cloud"]["relaySetup"], draft: CloudRelayDraft, publicKey: string): string | null {
  const key = parseRelayPublicKey(publicKey);
  const fields = relayFieldsOf(draft);
  const account = draft.account.trim();
  const port = draft.port.trim();
  if (key === null || fields.bad.port || port === "" || !isRelayAccount(account)) return null;
  const portText = String(Number(port));
  const host = fields.bad.host || draft.host.trim() === "" ? null : draft.host.trim();
  return m.ownerRequest(host, portText, account, relaySshdSnippet(account), `${relayKeyOptions(portText)} ${key}`);
}

export type RelayStepId = "password" | "key" | "side" | "message" | "reply" | "prepare" | "tunnel" | "line";

export type RelaySetupMode = "auto" | "manual";

export type RelayKeyFact =
  | { state: "unknown" }
  | { state: "making" }
  | { state: "made"; publicKey: string }
  | { state: "unavailable" }
  | { state: "failed"; failure: string; detail: string };

export type RelayTunnelFailure = Extract<RelayTunnelInstallResult, { ok: false }>["failure"];

export type RelayTunnelFact =
  | { state: "unknown" }
  | { state: "working" }
  | { state: "report"; tunnel: RelayTunnelReport }
  | { state: "failed"; failure: RelayTunnelFailure; detail: string };

export type RelayLineFact = { state: "idle" } | { state: "busy" } | { state: "done"; result: RelayTrial };

/**
 * 关密码要 root，经哪个登录去：
 * - known：computer.ssh 本身，或者人自己在那台电脑上的登录（本机另一台记着的、或人填的）；
 * - ask：computer.ssh 是团队的账号，人自己的登录还不知道。没有这一条的人（凭邀请码加入的）也停在这里，不给按钮。
 *   account 是那一句里说的团队账号：填进来被拒时是填的那个，否则是 computer.ssh 的。
 *   填的登录要是这台电脑的地址（sameMachine，与找本机另一台记着的登录同一个比法）；不是就是 elsewhere
 */
export type SudoLoginFact = { state: "known"; ssh: string } | { state: "ask"; account: string | null; refused: SshAddressProblem | "no-account" | "team" | "elsewhere" | null };

function addressOf(ssh: string): SshAddress | null {
  const parsed = parseSshAddress(ssh);
  return parsed.ok ? parsed.address : null;
}

/**
 * Orbita 建的团队账号（orbita-<团队 id 前 8 位>）照它自己的脚本从不在 sudo 组里；挂在某个团队下的别的账号（选了「用已经建好的」）
 * 看不出能不能 sudo，按团队的算；团队还没读到时看不出，也按团队的算：多问一句登录，不给一个注定被 sudo 拒掉的按钮
 */
function isPersonalLogin(computer: Pick<CloudComputer, "id" | "ssh">, teams: CloudTeams | null): boolean {
  const user = addressOf(computer.ssh)?.user ?? null;
  if ((user !== null && isTeamMadeAccount(user)) || teams === null) return false;
  const found = teamOfLocalComputer(teams, computer.id);
  return found === null || found.team.provisional === true;
}

export function sudoLoginOf(input: {
  computer: Pick<CloudComputer, "id" | "ssh">;
  computers: readonly Pick<CloudComputer, "id" | "ssh">[];
  teams: CloudTeams | null;
  typed: string;
}): SudoLoginFact {
  const { computer, teams } = input;
  if (isPersonalLogin(computer, teams)) return { state: "known", ssh: computer.ssh };
  const at = addressOf(computer.ssh);
  const account = at?.user ?? null;
  const other =
    at === null
      ? undefined
      : input.computers.find((each) => {
          const there = addressOf(each.ssh);
          return each.id !== computer.id && there !== null && there.user !== null && sameMachine(there, at) && isPersonalLogin(each, teams);
        });
  if (other !== undefined) return { state: "known", ssh: other.ssh };
  const text = input.typed.trim();
  if (text === "") return { state: "ask", account, refused: null };
  const typed = parseSshAddress(text);
  if (!typed.ok) return { state: "ask", account, refused: typed.problem };
  if (typed.address.user === null) return { state: "ask", account, refused: "no-account" };
  if (isTeamMadeAccount(typed.address.user)) return { state: "ask", account: typed.address.user, refused: "team" };
  if (at === null || !sameMachine(typed.address, at)) return { state: "ask", account, refused: "elsewhere" };
  return { state: "known", ssh: text };
}

export type SudoLoginRefusal = NonNullable<Extract<SudoLoginFact, { state: "ask" }>["refused"]>;

/** 框下那一句：refused 的每一种都有一句，新加一种不配一句就编译不过 */
export function sudoRefusalOf(fact: SudoLoginFact, computer: string, m: Messages["cloud"]): string | null {
  if (fact.state === "known" || fact.refused === null) return null;
  const account = fact.account ?? "";
  const sentences: { [K in SudoLoginRefusal]: () => string } = {
    invalid: () => m.teamAccount.refused.invalid,
    port: () => m.teamAccount.refused.port,
    "ipv6-port": () => m.teamAccount.refused["ipv6-port"],
    "no-account": () => m.teamAccount.refused["no-account"],
    team: () => m.relaySteps.say.teamLogin(account),
    elsewhere: () => m.relaySteps.say.loginElsewhere(computer),
  };
  return sentences[fact.refused]();
}

export interface RelaySetupFacts {
  auth: { state: "checking" } | CloudAuthMethods;
  key: RelayKeyFact;
  draft: CloudRelayDraft;
  /** 人做过的：消息复制了、回话填好了、手跑的转发跑了。只能靠这个知道，Orbita 看不见 */
  copied: { message?: boolean; reply?: boolean; tunnel?: boolean; prepared?: boolean };
  /** 旧助手生不了钥匙：人在终端里生成后贴回来的那一行 */
  pastedKey?: string;
  tunnel: RelayTunnelFact;
  line: RelayLineFact;
  os: CloudOs;
  ssh: string;
  sudoLogin: SudoLoginFact;
}

export type RelayNeed =
  | { kind: "wait" }
  /** login：经它登录去跑 command；null = 还不知道人自己的登录，没有按钮 */
  | { kind: "password-off"; command: string; login: string | null }
  /** command 在互联电脑上跑 */
  | { kind: "password-check"; command: string; detail: string }
  | { kind: "make-key" }
  | { kind: "key-failed"; failure: string; detail: string }
  | { kind: "choose"; bad: { port: boolean; account: boolean } }
  | { kind: "send-message"; text: string }
  | { kind: "fill-reply"; bad: RelayFieldsBad }
  | { kind: "choose-side" }
  /** script：几格都合格、钥匙也有了才有；same：转发用的账号就是人登录用的那个 */
  | { kind: "prepare"; script: string | null; login: { account: string; host: string } | null; same: boolean; bad: RelayFieldsBad }
  | { kind: "install-tunnel" }
  | { kind: "tunnel-down"; detail: string }
  | { kind: "tunnel-failed"; failure: RelayTunnelFailure; detail: string }
  /** preview：整段太长时只摆出来看的那一行 */
  | { kind: "run-command"; command: string; preview: string | null }
  | { kind: "paste-key"; command: string }
  | { kind: "test" }
  | { kind: "test-failed"; result: RelayTrial };

export type RelayBlockReason = "password-on" | "password-unknown";

type RelayFieldsBad = ReturnType<typeof relayFieldsOf>["bad"];

export type RelayStepStatus =
  | { state: "done" }
  | { state: "current"; need: RelayNeed }
  | { state: "not-yet" }
  | { state: "blocked"; reason: RelayBlockReason; detail: string };

export interface RelayStep {
  id: RelayStepId;
  by: "orbita" | "person";
  status: RelayStepStatus;
}

export interface RelaySetupPlan {
  mode: RelaySetupMode;
  steps: RelayStep[];
  current: RelayStepId | null;
  /** 手动那几步做到哪一步都能试 */
  canTest: boolean;
  target: RelayTunnelTarget | null;
}

interface Draft {
  id: RelayStepId;
  by: "orbita" | "person";
  done: boolean;
  need: RelayNeed;
  blocked: { reason: RelayBlockReason; detail: string } | null;
}

function passwordBlock(auth: RelaySetupFacts["auth"]): { reason: RelayBlockReason; detail: string } | null {
  if (auth.state === "on") return { reason: "password-on", detail: auth.methods.join(", ") };
  if (auth.state === "unknown") return { reason: "password-unknown", detail: auth.detail };
  return null;
}

function passwordStep(facts: RelaySetupFacts, m: Messages["cloud"]): Draft {
  const { auth } = facts;
  const need: RelayNeed =
    auth.state === "checking"
      ? { kind: "wait" }
      : auth.state === "on"
        ? { kind: "password-off", command: passwordOffRemote(m.passwordOff), login: facts.sudoLogin.state === "known" ? facts.sudoLogin.ssh : null }
        : auth.state === "unknown"
          ? { kind: "password-check", command: loopbackAuthCommand(sshdPortOf(facts.ssh)), detail: auth.detail }
          : { kind: "wait" };
  return { id: "password", by: "person", done: auth.state === "off", need, blocked: null };
}

/** 关密码那一条交给终端时的样子：只经 need.login，不经 computer.ssh */
export function passwordOffTerminal(need: Extract<RelayNeed, { kind: "password-off" }>, shell: ShellKind): string | null {
  return need.login === null ? null : sshSessionCommand(need.login, shell, need.command);
}

function isManual(facts: RelaySetupFacts): boolean {
  return facts.key.state === "unavailable" || (facts.tunnel.state === "failed" && facts.tunnel.failure === "unavailable");
}

function targetOf(facts: RelaySetupFacts): RelayTunnelTarget | null {
  const fields = relayFieldsOf(facts.draft);
  if (fields.relay === null || fields.sshPort === null) return null;
  return { relay: fields.relay, relaySshPort: fields.sshPort, sshdPort: sshdPortOf(facts.ssh) };
}

function lineStep(facts: RelaySetupFacts): Draft {
  const { line } = facts;
  const need: RelayNeed =
    line.state === "busy" ? { kind: "wait" } : line.state === "done" && line.result.outcome !== "match" ? { kind: "test-failed", result: line.result } : { kind: "test" };
  return { id: "line", by: "orbita", done: line.state === "done" && line.result.outcome === "match", need, blocked: facts.auth.state === "on" ? passwordBlock(facts.auth) : null };
}

function byHandTunnel(relay: CloudRelay, target: RelayTunnelTarget, os: CloudOs, systemd: boolean): RelayNeed | null {
  const core = relayTunnelCommand(relay, target.relaySshPort, target.sshdPort);
  if (core === null) return null;
  const full = systemd ? relayTunnelFull(relay, target.relaySshPort, target.sshdPort, os) : core;
  if (full === null) return null;
  return { kind: "run-command", command: full, preview: full === core ? null : core };
}

function autoTunnelStep(facts: RelaySetupFacts, target: RelayTunnelTarget | null): Draft {
  const blocked = passwordBlock(facts.auth);
  const waiting: Draft = { id: "tunnel", by: "orbita", done: false, need: { kind: "install-tunnel" }, blocked };
  if (target === null) return waiting;
  if (facts.os !== "linux") {
    const need = byHandTunnel(target.relay, target, facts.os, false);
    return { id: "tunnel", by: "person", done: facts.copied.tunnel === true, need: need ?? { kind: "install-tunnel" }, blocked: facts.auth.state === "on" ? blocked : null };
  }
  const { tunnel } = facts;
  if (tunnel.state === "working") return { ...waiting, need: { kind: "wait" } };
  if (tunnel.state === "failed") {
    if (tunnel.failure === "password-on" || tunnel.failure === "password-unknown") return waiting;
    return { ...waiting, need: { kind: "tunnel-failed", failure: tunnel.failure, detail: tunnel.detail } };
  }
  if (tunnel.state !== "report") return waiting;
  const report = tunnel.tunnel;
  if (report.state === "unsupported") {
    const need = byHandTunnel(target.relay, target, facts.os, false);
    return { id: "tunnel", by: "person", done: facts.copied.tunnel === true, need: need ?? { kind: "install-tunnel" }, blocked: facts.auth.state === "on" ? blocked : null };
  }
  if (report.state === "absent" || report.target === null || !sameRelayTarget(report.target, target)) return waiting;
  if (report.state === "running") return { ...waiting, done: true };
  return { ...waiting, need: { kind: "tunnel-down", detail: report.detail } };
}

export function relayPublicKeyOf(facts: RelaySetupFacts): string | null {
  if (facts.key.state === "made") return facts.key.publicKey;
  return facts.pastedKey === undefined ? null : parseRelayPublicKey(facts.pastedKey);
}

/** 回话要人说填好了才算：地址一个字母也合格，边敲边算就会在敲的时候收起来 */
function repliedOf(facts: RelaySetupFacts, target: RelayTunnelTarget | null): boolean {
  return target !== null && facts.copied.reply === true;
}

function messageStep(facts: RelaySetupFacts, m: Messages["cloud"], replied: boolean): Draft {
  const fields = relayFieldsOf(facts.draft);
  const key = relayPublicKeyOf(facts);
  const text = key === null ? null : relayOwnerRequest(m.relaySetup, facts.draft, key);
  const accountBad = !isRelayAccount(facts.draft.account.trim());
  const portBad = fields.bad.port || facts.draft.port.trim() === "";
  return {
    id: "message",
    by: "person",
    done: facts.copied.message === true || replied,
    need: text === null ? { kind: "choose", bad: { port: portBad, account: accountBad } } : { kind: "send-message", text },
    blocked: null,
  };
}

/** 没选过、但消息或回话做过（旧版存下的草稿、装着转发回来的）：就是请主人配的那条 */
export function relaySideOf(draft: CloudRelayDraft): CloudRelaySide | null {
  if (draft.side !== undefined) return draft.side;
  return draft.marks?.sent === true || draft.marks?.replied === true ? "owner" : null;
}

/** 点开做完的那一步再来时也用它：不看这一步做没做完 */
export function relayPrepareNeedOf(facts: RelaySetupFacts, m: Messages["cloud"]): Extract<RelayNeed, { kind: "prepare" }> {
  const fields = relayFieldsOf(facts.draft);
  const login = parseRelayLogin(facts.draft.login ?? "");
  const account = facts.draft.account.trim();
  const same = login !== null && login.account === account;
  const key = relayPublicKeyOf(facts);
  const port = fields.bad.port || facts.draft.port.trim() === "" ? null : Number(facts.draft.port.trim());
  const script = login === null || same || key === null || port === null || fields.sshPort === null ? null : relayPrepareScript({ account, port, sshPort: fields.sshPort, publicKey: key }, m.relayPrepare);
  return { kind: "prepare", script, login, same, bad: fields.bad };
}

/** 中转站那头：先问谁来配，没选之前两条路的步骤都不列；请主人配是消息与回话两步，自己配是一步 */
function relaySideSteps(facts: RelaySetupFacts, m: Messages["cloud"], target: RelayTunnelTarget | null): { steps: Draft[]; ready: boolean } {
  const side = facts.draft.side ?? (facts.copied.message === true || facts.copied.reply === true ? "owner" : null);
  const sideStep: Draft = { id: "side", by: "person", done: side !== null, need: { kind: "choose-side" }, blocked: null };
  if (side === null) return { steps: [sideStep], ready: false };
  if (side === "self") {
    const need = relayPrepareNeedOf(facts, m);
    const ready = target !== null && need.script !== null && facts.copied.prepared === true;
    return { steps: [sideStep, { id: "prepare", by: "person", done: ready, need, blocked: null }], ready };
  }
  const replied = repliedOf(facts, target);
  const reply: Draft = { id: "reply", by: "person", done: replied, need: { kind: "fill-reply", bad: relayFieldsOf(facts.draft).bad }, blocked: null };
  return { steps: [sideStep, messageStep(facts, m, replied), reply], ready: replied };
}

function autoSteps(facts: RelaySetupFacts, m: Messages["cloud"], target: RelayTunnelTarget | null): Draft[] {
  const { key } = facts;
  const keyNeed: RelayNeed = key.state === "making" ? { kind: "wait" } : key.state === "failed" ? { kind: "key-failed", failure: key.failure, detail: key.detail } : { kind: "make-key" };
  const relaySide = relaySideSteps(facts, m, target);
  return [
    passwordStep(facts, m),
    { id: "key", by: "orbita", done: key.state === "made", need: keyNeed, blocked: null },
    ...relaySide.steps,
    autoTunnelStep(facts, relaySide.ready ? target : null),
    lineStep(facts),
  ];
}

function manualSteps(facts: RelaySetupFacts, m: Messages["cloud"], target: RelayTunnelTarget | null): Draft[] {
  const fields = relayFieldsOf(facts.draft);
  const tunnelNeed = target === null ? null : byHandTunnel(target.relay, target, facts.os, true);
  return [
    passwordStep(facts, m),
    { id: "key", by: "person", done: relayPublicKeyOf(facts) !== null, need: { kind: "paste-key", command: relayKeyCommand() }, blocked: null },
    ...relaySideSteps(facts, m, target).steps,
    {
      id: "tunnel",
      by: "person",
      done: facts.copied.tunnel === true,
      need: tunnelNeed ?? { kind: "fill-reply", bad: fields.bad },
      blocked: facts.auth.state === "on" ? passwordBlock(facts.auth) : null,
    },
    lineStep(facts),
  ];
}

export function relaySetupPlan(facts: RelaySetupFacts, m: Messages["cloud"]): RelaySetupPlan {
  const mode: RelaySetupMode = isManual(facts) ? "manual" : "auto";
  const target = targetOf(facts);
  const drafts = mode === "manual" ? manualSteps(facts, m, target) : autoSteps(facts, m, target);
  const saved = facts.line.state === "done" && facts.line.result.outcome === "match";
  let current: RelayStepId | null = null;
  const steps = drafts.map((step): RelayStep => {
    if (saved || step.done) return { id: step.id, by: step.by, status: { state: "done" } };
    if (step.blocked !== null) return { id: step.id, by: step.by, status: { state: "blocked", ...step.blocked } };
    if (current !== null) return { id: step.id, by: step.by, status: { state: "not-yet" } };
    current = step.id;
    return { id: step.id, by: step.by, status: { state: "current", need: step.need } };
  });
  const canTest = target !== null && facts.auth.state !== "on" && facts.line.state !== "busy" && !saved;
  return { mode, steps, current, canTest, target };
}

function causeOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export async function relayKeyFact(call: () => Promise<RelayKeyResult>): Promise<RelayKeyFact> {
  try {
    const result = await call();
    if (result.ok) return { state: "made", publicKey: result.publicKey };
    return result.failure === "unavailable" ? { state: "unavailable" } : { state: "failed", failure: result.failure, detail: result.detail };
  } catch (cause) {
    return { state: "failed", failure: "failed", detail: causeOf(cause) };
  }
}

export async function relayTunnelFact(call: () => Promise<RelayTunnelInstallResult | RelayTunnelStatusResult>): Promise<RelayTunnelFact> {
  try {
    const result = await call();
    return result.ok ? { state: "report", tunnel: result.tunnel } : { state: "failed", failure: result.failure, detail: result.detail };
  } catch (cause) {
    return { state: "failed", failure: "failed", detail: causeOf(cause) };
  }
}
