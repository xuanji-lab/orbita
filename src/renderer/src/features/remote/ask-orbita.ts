/**
 * 「问璇玑」带过去的那张卡：互联设置三页此刻的状态 → 一张引用卡的页名与正文。
 *
 * 卡里只放能帮人判断下一步的事实：哪台电脑、哪一步、页面上那个地址、线路体检的数字、报错原话。
 * 钥匙、邀请码、钥匙文件路径一律不进：输入里的这些字段不读，原话里出现的就地换成占位。
 * 地址只给页面自己显示的那一个；原话里别的 IP 字面量也换成占位。
 */
import type { CloudAuthMethods, CloudComputer, CloudProbe, CloudRelayTestResult, CloudRoute, CloudRouteKind, CloudUnreachable } from "../../../../shared/remote-setup.ts";
import { parseSshAddress, sameSshAddress, type CloudOs } from "../../../../shared/remote-setup.ts";
import type { ComputerLinks, LinkId } from "../../../../shared/remote-links.ts";
import type { LineCheckArgs, LineCheckDone, LineLast } from "../../../../shared/remote-line.ts";
import { canonicalHost, parseIPv6 } from "../../../../shared/remote-line.ts";
import type { TextQuote } from "../../../../shared/quote.ts";
import type { Messages } from "../../messages-en.ts";
import type { CloudViewer } from "./cloud-view.ts";
import type { InvitationRead } from "../../../../shared/invitation.ts";
import type { JoinProgress, StepId } from "./join-flow.ts";
import { currentStep, STEPS } from "./join-flow.ts";
import { connectStepOf, nextStepOf, portHintOf, timeoutKindOf } from "./setup-guide.ts";
import { osOf } from "./cloud-view.ts";
import { routeOf } from "./route-guide.ts";
import { accountOfSsh, CLAUDE_INSTALL_ONLY } from "./linked-agent.ts";
import { brokenLinkSentence, type LinkWords } from "../../../../shared/remote-link-words.ts";
import { LINKED_TOOL_NAMES } from "../../../../shared/linked-computer.ts";

type AskMessages = Messages["cloud"]["ask"];

/** 加电脑时邀请码这一次走到头了（used / expired / withdrawn），或者没成、还能再试（offline / failed） */
export type InviteEnd = "used" | "expired" | "withdrawn" | "offline" | "failed";

export interface AskListComputer {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  /** 卡头那一行（cloud-view.ts statusLineOf），页面上是什么就是什么 */
  status: string;
  /** 卡上看得到的那几样：系统、团队与团队账号、没成立的那一环、正在用的线路、缺 Claude Code 时卡上给的做法 */
  facts?: AskComputerFacts;
}

export interface AskComputerFacts {
  os: CloudOs;
  team: string | null;
  account: string | null;
  failing: { link: LinkId; sentence: string } | null;
  line: { kind: CloudRouteKind | null; address: string };
  /** 这个账号下没有 Claude Code（卡上给「在这台电脑上装哪种智能体」） */
  claudeMissing: boolean;
  /** 这台设备有能在互联电脑上跑的模型服务 */
  ownModel: boolean;
  /** 「智能体」页上问的那一种装了不止一份：名字与每一份（在用的在前） */
  copies?: { agent: string; copies: readonly { path: string; inUse: boolean }[] };
}

/** 句子与卡上说的同一句 */
export function askFactsOf(
  input: { computer: CloudComputer; probe: CloudProbe | undefined; links: ComputerLinks; teamName: string | null; ownModel: boolean },
  t: Messages,
): AskComputerFacts {
  const { computer, probe, links } = input;
  const rows = t.cloud.rows;
  const w = t.cloud.cards;
  const account = accountOfSsh(computer.ssh);
  const broken = links.links.find((link) => link.state === "broken");
  const reason = broken?.reason ?? null;
  const words: LinkWords = { linkName: rows.linkName, linkState: rows.linkState, linkBroken: rows.linkBroken, todoNamed: rows.todo.named, noClaude: w.say.noClaude, login: w.say.login };
  const sentence = reason === null ? null : brokenLinkSentence(reason, computer.name, account, words);
  const reached = probe !== undefined && probe.reachable ? probe : null;
  const lines = reached?.lines ?? computer.roster?.lines ?? [];
  const route = routeOf(computer, probe);
  const kind = lines.find((line) => sameSshAddress(line.address, computer.ssh))?.kind ?? (route !== null && sameSshAddress(route.address, computer.ssh) ? route.kind : null);
  return {
    os: osOf(computer, probe),
    team: input.teamName,
    account,
    failing: broken === undefined || sentence === null ? null : { link: broken.id, sentence },
    line: { kind, address: computer.ssh },
    claudeMissing: reached !== null && reached.python3 && reached.claudePath === null,
    ownModel: input.ownModel,
  };
}

function factLines(b: Builder, t: Messages, facts: AskComputerFacts, indent: string): void {
  const a = t.cloud.ask;
  b.lines.push(`${indent}${a.label.os}${t.cloud.os[facts.os]}`);
  if (facts.team !== null) b.lines.push(`${indent}${a.label.team}${facts.team}`);
  if (facts.account !== null) b.lines.push(`${indent}${a.label.account}${facts.account}`);
  b.lines.push(`${indent}${a.label.lineInUse}${facts.line.kind === null ? "" : `${a.line.kind[facts.line.kind]}${a.sep}`}${facts.line.address}`);
  if (facts.failing !== null) {
    b.hasError = true;
    b.lines.push(`${indent}${a.label.failing}${t.cloud.rows.linkName[facts.failing.link]}${a.sep}${facts.failing.sentence}`);
  }
  if (facts.claudeMissing) {
    b.lines.push(`${indent}${a.label.offers}${a.offer.installAgent(facts.account)}`);
    b.lines.push(`${indent}${a.label.offers}${a.offer.ownModel(facts.ownModel)}`);
  }
  if (facts.copies !== undefined) {
    b.lines.push(`${indent}${a.label.copies(facts.copies.agent)}`);
    for (const copy of facts.copies.copies) b.lines.push(`${indent}  - ${copy.path}${copy.inUse ? a.inUse : ""}`);
    b.lines.push(`${indent}${a.oneCopy}`);
  }
}

/** 卡尾：可以用 linked_* 自己查、自己修；要 sudo、密码、交互登录的给命令走终端；缺 Claude Code 的可以装、不登录 */
function mayDoLines(b: Builder, t: Messages, computers: readonly AskListComputer[]): void {
  const a = t.cloud.ask;
  const w = t.cloud.cards.action;
  const withFacts = computers.filter((entry) => entry.facts !== undefined);
  if (withFacts.length === 0) return;
  b.lines.push(`${a.label.mayDo}${a.mayDo(LINKED_TOOL_NAMES.filter((name) => name !== "linked_computers").join(a.listSep), [w.connectThere, w.loginThere].join(a.listSep))}`);
  for (const { computer, facts } of withFacts) {
    if (facts?.claudeMissing === true) b.lines.push(`- ${a.mayInstall(computer.name, facts.account, CLAUDE_INSTALL_ONLY, w.install, "linked_run")}`);
  }
}

export interface AskEditing {
  name: string;
  /** 输入框里正在改的地址 */
  ssh: string;
  tested: CloudProbe | null;
}

export type AskRelayAuth = { state: "checking" } | CloudAuthMethods;

export interface AskRelay {
  auth: AskRelayAuth;
  host: string;
  port: string;
  account: string;
  sshPort: string;
  bad: { host: boolean; port: boolean; account: boolean; sshPort: boolean };
  trial: { state: "idle" } | { state: "busy" } | { state: "done"; result: CloudRelayTestResult };
  problem?: { sentence: string; detail: string } | null;
}

export type AskPageState =
  | {
      page: "list";
      computers: readonly AskListComputer[];
      unfinished: readonly string[];
      loadError: string | null;
      editing: AskEditing | null;
      lines: ReadonlyMap<string, LineLast>;
    }
  | {
      page: "add";
      progress: JoinProgress;
      read: InvitationRead;
      codeRun: boolean;
      inviteEnd: InviteEnd | null;
      nameProblem: string | null;
      line: LineLast | null;
    }
  | {
      page: "route";
      computer: CloudComputer;
      probe: CloudProbe | undefined;
      viewer: CloudViewer;
      route: CloudRoute | null;
      open: CloudRouteKind | null;
      saveFailure: string | null;
      relay: AskRelay | null;
      line: LineLast | null;
    };

export interface AskCard {
  title: string;
  text: string;
  hasError: boolean;
}

/** 页面状态还没读到线路体检时用的空表 */
export const NO_LINES: ReadonlyMap<string, LineLast> = new Map();

const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const PUBLIC_KEY = /\b(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-[a-z0-9]+|sk-[a-z0-9@.-]+)\s+AAAA[0-9A-Za-z+/]+={0,3}(?:[ \t]+[^\s"'`]+)?/g;
const KEY_BLOB = /\bAAAA[0-9A-Za-z+/]{40,}={0,3}/g;
const INVITE_GROUPED = /\b[0-9A-HJKMNP-TV-Z]{5}(?:[-‐‑‒–—―_ ][0-9A-HJKMNP-TV-Z]{5}){7}\b/gi;
const PATH = /(?:[A-Za-z]:)?(?:~|\.{1,2})?(?:[\\/][^\s"'`\\/<>|:;,()[\]]+)+/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6 = /(?<![0-9A-Za-z:])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?::\d{1,3}(?:\.\d{1,3}){3})?(?![0-9A-Za-z:])/g;

function isKeyPath(path: string): boolean {
  const segments = path.split(/[\\/]/);
  const base = segments[segments.length - 1] ?? "";
  if (base === "known_hosts" || base.startsWith("known_hosts.")) return false;
  if (segments.includes(".ssh")) return true;
  return /^(?:id_[A-Za-z0-9_-]+(?:\.pub)?|identity(?:\.pub)?|orbita_relay(?:\.pub)?|.+\.(?:pem|key|ppk))$/i.test(base);
}

/** 已知的秘密不论大小写、带不带分隔、用什么分隔都认得：只比字母数字，字与字之间容一个分隔符 */
function secretPattern(secret: string): RegExp | null {
  const compact = secret.replace(/[^0-9A-Za-z]/g, "");
  if (compact.length < 8) return null;
  return new RegExp([...compact].join("[^0-9A-Za-z\\r\\n]?"), "gi");
}

function hostOf(ssh: string): string | null {
  const parsed = parseSshAddress(ssh);
  return parsed.ok ? parsed.address.host : null;
}

/**
 * 原话里的秘密换成占位：私钥块、公钥行、公钥本体、邀请码（已知的那一串与分组写法）、钥匙文件路径；
 * 不是页面上那个地址的 IP 字面量也换掉。known_hosts 的路径留着：改它是主机密钥变了时的下一步
 */
export function scrubDetail(text: string, a: AskMessages, keep: { addresses: readonly string[]; secrets: readonly string[] }): string {
  let out = text;
  for (const secret of keep.secrets) {
    const pattern = secretPattern(secret);
    if (pattern !== null) out = out.replace(pattern, a.hidden.code);
  }
  out = out.replace(PEM, a.hidden.privateKey);
  out = out.replace(PUBLIC_KEY, a.hidden.publicKey);
  out = out.replace(KEY_BLOB, a.hidden.publicKey);
  out = out.replace(INVITE_GROUPED, a.hidden.code);
  out = out.replace(PATH, (path) => (isKeyPath(path) ? a.hidden.keyPath : path));
  const shown = new Set(
    keep.addresses
      .map(hostOf)
      .filter((host): host is string => host !== null)
      .map(canonicalHost),
  );
  out = out.replace(IPV4, (ip) => (shown.has(canonicalHost(ip)) ? ip : a.hidden.address));
  out = out.replace(IPV6, (ip) => (parseIPv6(ip) === null || shown.has(canonicalHost(ip)) ? ip : a.hidden.address));
  return out;
}

interface Builder {
  lines: string[];
  hasError: boolean;
}

function verbatim(b: Builder, a: AskMessages, detail: string, keep: { addresses: readonly string[]; secrets: readonly string[] }, indent = ""): void {
  const clean = scrubDetail(detail, a, keep).trim();
  if (clean === "") return;
  b.lines.push(`${indent}${a.label.verbatim}`);
  for (const line of clean.split(/\r?\n/)) b.lines.push(`${indent}  ${line}`);
}

function unreachableSentence(t: Messages, reason: CloudUnreachable, detail: string, ssh: string): string {
  const head = reason === "timeout" ? t.cloud.reason.timeout(ssh, timeoutKindOf(detail) === "slow") : t.cloud.reason[reason](ssh);
  const port = portHintOf(ssh, reason, detail);
  return `${head} ${nextStepOf(t.cloud, reason, detail)}${port === null ? "" : ` ${t.cloud.checkPort(port)}`}`;
}

function errorBlock(b: Builder, t: Messages, sentence: string, detail: string, keep: { addresses: readonly string[]; secrets: readonly string[] }, indent = ""): void {
  const a = t.cloud.ask;
  b.hasError = true;
  b.lines.push(`${indent}${a.label.shown}${sentence}`);
  verbatim(b, a, detail, keep, indent);
}

function lineRow(t: Messages, line: LineCheckDone, shown: string): string {
  const a = t.cloud.ask;
  const which = line.ssh === shown ? `${a.line.kind[line.kind]}${a.line.thisAddress}` : a.line.kind[line.kind];
  if (line.outcome === "cancelled") return `- ${which}${a.sep}${a.line.cancelled}`;
  if (line.outcome === "no-echo") return `- ${which}${a.sep}${a.line.noEcho}`;
  if (line.outcome === "unreachable") return `- ${which}${a.sep}${t.cloud.reason[line.reason](line.ssh)}`;
  const parts = [a.line.numbers(line.sent, line.failed, line.medianMs, line.slowestMs, line.readyMs)];
  if (line.tailscale !== null && line.tailscale.path !== "unknown") parts.push(line.tailscale.path === "direct" ? a.line.tsDirect : a.line.tsRelayed(line.tailscale.via, line.tailscale.region));
  parts.push(a.line.band[line.verdict.band]);
  if (line.verdict.suggestions.length > 0) parts.push(a.line.suggest(line.verdict.suggestions.map((s) => a.line.suggestion[s])));
  return `- ${which}${a.sep}${parts.join(a.listSep)}`;
}

function lineBlock(b: Builder, t: Messages, last: LineLast | null, shown: string, indent = ""): void {
  if (last === null) return;
  const done: LineCheckDone[] =
    last.compare !== null && last.compare.outcome === "compared"
      ? last.compare.lines
      : last.check !== null && last.check.outcome !== "invalid"
        ? [last.check]
        : [];
  if (done.length === 0) return;
  b.lines.push(`${indent}${t.cloud.ask.label.lines}`);
  for (const line of done) b.lines.push(`${indent}${lineRow(t, line, shown)}`);
}

function listCard(t: Messages, state: Extract<AskPageState, { page: "list" }>): AskCard {
  const a = t.cloud.ask;
  const b: Builder = { lines: [], hasError: false };
  if (state.loadError !== null) errorBlock(b, t, state.loadError, "", { addresses: [], secrets: [] });
  if (state.computers.length === 0) b.lines.push(a.noComputers);
  else b.lines.push(a.label.computers(state.computers.length));
  for (const { computer, probe, status, facts } of state.computers) {
    b.lines.push(`- ${computer.name}${a.sep}${a.label.address}${computer.ssh}${a.sep}${status}`);
    const keep = { addresses: [computer.ssh], secrets: [] };
    if (facts !== undefined) factLines(b, t, facts, "  ");
    if (probe !== undefined && !probe.reachable) {
      b.hasError = true;
      verbatim(b, a, probe.detail, keep, "  ");
    } else if (probe !== undefined && probe.reachable) {
      const step = connectStepOf(probe);
      if (step.kind === "python3") b.hasError = true;
    }
    lineBlock(b, t, state.lines.get(computer.id) ?? null, computer.ssh, "  ");
  }
  if (state.unfinished.length > 0) b.lines.push(`${a.label.unfinished}${state.unfinished.join(a.listSep)}`);
  mayDoLines(b, t, state.computers);
  if (state.editing !== null) {
    const { editing } = state;
    b.lines.push(a.editing(editing.name));
    b.lines.push(`${a.label.address}${editing.ssh}`);
    const keep = { addresses: [editing.ssh], secrets: [] };
    if (editing.tested !== null && !editing.tested.reachable) {
      errorBlock(b, t, unreachableSentence(t, editing.tested.reason, editing.tested.detail, editing.ssh), editing.tested.detail, keep);
    } else if (editing.tested !== null) b.lines.push(`${a.label.shown}${t.cloud.testOk}`);
  }
  return { title: a.page.list, text: b.lines.join("\n"), hasError: b.hasError };
}

function addStep(progress: JoinProgress, codeRun: boolean): { step: StepId; n: number; total: number } {
  const step = currentStep(progress);
  if (codeRun) return { step, n: step === "name" ? 2 : 1, total: 2 };
  return { step, n: STEPS.indexOf(step) + 1, total: STEPS.length };
}

function addCard(t: Messages, state: Extract<AskPageState, { page: "add" }>): AskCard {
  const a = t.cloud.ask;
  const m = t.cloud.join;
  const b: Builder = { lines: [], hasError: false };
  const { progress, read } = state;
  const target = progress.target;
  const ok = read.kind === "ok" ? read : null;
  const address = target?.ssh ?? ok?.ssh ?? null;
  const name = target?.name ?? ok?.name ?? null;
  const secrets = ok?.code === undefined ? [] : [ok.code];
  const keep = { addresses: address === null ? [] : [address], secrets };
  if (name !== null) b.lines.push(`${a.label.computer}${name}`);
  if (address !== null) b.lines.push(`${a.label.address}${address}`);
  const { step, n, total } = addStep(progress, state.codeRun);
  const stepName = state.codeRun && step !== "name" ? m.inviteStepsLabel : m.step[step];
  b.lines.push(`${a.label.step}${a.stepOf(n, total)}${a.sep}${stepName}`);
  if (ok !== null) {
    b.lines.push(`${a.label.pasted}${a.source[ok.source]}${ok.code !== undefined ? `${a.sep}${a.withCode}` : ""}`);
    if (ok.fingerprints.length > 0) b.lines.push(`${a.label.fingerprints}${ok.fingerprints.join(a.listSep)}`);
    if (ok.route !== undefined) b.lines.push(`${a.label.inviteRoute}${t.cloud.route.kind[ok.route]}`);
    if (ok.badCode === true) b.lines.push(`${a.label.shown}${m.badCode}`);
  }
  if (read.kind === "address-problem") {
    b.hasError = true;
    b.lines.push(`${a.label.shown}${read.problem === "port" ? t.cloud.sshPortInvalid : read.problem === "ipv6-port" ? t.cloud.sshIpv6Port : t.cloud.sshInvalid}`);
  } else if (read.kind === "no-address") {
    b.hasError = true;
    b.lines.push(`${a.label.shown}${m.noAddress}`);
  } else if (read.kind === "two-addresses") {
    b.hasError = true;
    b.lines.push(`${a.label.shown}${m.twoAddresses(read.addresses[0] ?? "", read.addresses[1] ?? "")}`);
  }
  const outcome = progress.outcome;
  if (state.inviteEnd === "used" || state.inviteEnd === "expired" || state.inviteEnd === "withdrawn") {
    errorBlock(b, t, m.inviteGone[state.inviteEnd], "", keep);
  } else if (state.inviteEnd === "failed") {
    errorBlock(b, t, m.inviteFailed, "", keep);
  } else if (state.inviteEnd === "offline" && address !== null) {
    errorBlock(b, t, unreachableSentence(t, "timeout", "", address), "", keep);
  }
  if (progress.mismatch !== null) {
    errorBlock(b, t, m.mismatch, progress.mismatch, keep);
  } else if (outcome !== null && !outcome.reachable && address !== null) {
    errorBlock(b, t, unreachableSentence(t, outcome.reason, outcome.detail, address), outcome.detail, keep);
  } else if (outcome !== null && outcome.reachable && target !== null) {
    const connect = connectStepOf(outcome);
    if (connect.kind === "python3") errorBlock(b, t, connect.mac ? t.cloud.connect.python3Mac(target.name) : t.cloud.connect.python3(target.name), "", keep);
    else if (connect.kind === "ready" && connect.note === "claude") b.lines.push(`${a.label.shown}${t.cloud.connect.claude(target.name)}`);
    else if (connect.kind === "ready" && connect.note === "login-expired") b.lines.push(`${a.label.shown}${t.cloud.connect.loginExpired(target.name)}`);
  }
  if (state.nameProblem !== null) errorBlock(b, t, scrubDetail(state.nameProblem, a, keep), "", keep);
  if (address !== null) lineBlock(b, t, state.line, address);
  return { title: `${a.page.add}${a.sep}${a.stepOf(n, total)}`, text: b.lines.join("\n"), hasError: b.hasError };
}

function trialSentence(t: Messages, result: CloudRelayTestResult, computer: string, host: string): string {
  const r = t.cloud.route;
  if (result.outcome === "match") return r.result.match(computer, result.route.address);
  if (result.outcome === "mismatch") return r.result.mismatch(computer);
  if (result.outcome === "not-found") return r.result["not-found"](host);
  if (result.outcome === "no-fingerprints") return r.result["no-fingerprints"](computer);
  if (result.outcome === "password-on") return r.tryBlocked;
  return r.result[result.outcome];
}

function routeCard(t: Messages, state: Extract<AskPageState, { page: "route" }>): AskCard {
  const a = t.cloud.ask;
  const r = t.cloud.route;
  const b: Builder = { lines: [], hasError: false };
  const { computer, probe, route } = state;
  const relayHost = state.relay?.host.trim() ?? "";
  const keep = { addresses: [computer.ssh, ...(relayHost === "" ? [] : [relayHost])], secrets: [] };
  b.lines.push(`${a.label.computer}${computer.name}`);
  b.lines.push(`${a.label.address}${computer.ssh}`);
  b.lines.push(`${a.label.role}${a.role[state.viewer]}`);
  const connected = probe !== undefined && probe.reachable && probe.python3;
  b.lines.push(`${a.label.saved}${route === null ? r.unset : r.kind[route.kind]}`);
  if (!connected) {
    errorBlock(b, t, r.offline(computer.name), probe !== undefined && !probe.reachable ? probe.detail : "", keep);
  } else if (state.viewer === "manager") {
    if (state.open !== null) b.lines.push(`${a.label.picked}${r.kind[state.open]}`);
    if (route !== null && route.kind !== "relay") b.lines.push(`${a.label.routeAddress}${route.address}`);
  } else if (route !== null && route.kind === "tailscale") {
    b.lines.push(`${a.label.routeAddress}${route.address}`);
  }
  if (state.saveFailure !== null) errorBlock(b, t, state.saveFailure, "", keep);
  const relay = state.relay;
  if (relay !== null && connected && state.viewer === "manager" && state.open === "relay") {
    const auth = relay.auth;
    if (auth.state === "on") {
      b.hasError = true;
      b.lines.push(`${a.label.password}${r.passwordOn(computer.name)}`);
    } else if (auth.state === "off") b.lines.push(`${a.label.password}${r.passwordOff(computer.name)}`);
    else if (auth.state === "unknown") {
      b.lines.push(`${a.label.password}${r.passwordUnknown(computer.name)}`);
      verbatim(b, a, auth.detail, keep);
    }
    const port = relay.port.trim();
    if (relayHost !== "") b.lines.push(`${a.label.relay}${relayHost}${port === "" ? "" : `${a.sep}${r.field.port}${port}`}`);
    const filled = (["host", "port", "account", "sshPort"] as const).filter((key) => (key === "sshPort" ? relay.sshPort : relay[key]).trim() !== "");
    const missing = (["host", "port", "account"] as const).filter((key) => relay[key].trim() === "");
    if (missing.length > 0) b.lines.push(`${a.label.relayMissing}${missing.map((key) => r.field[key]).join(a.listSep)}`);
    const bad = filled.filter((key) => relay.bad[key]);
    if (bad.length > 0) {
      b.hasError = true;
      for (const key of bad) b.lines.push(`${a.label.shown}${r.fieldBad[key]}`);
    }
    if (relay.problem !== undefined && relay.problem !== null) errorBlock(b, t, relay.problem.sentence, relay.problem.detail, keep);
    if (relay.trial.state === "done") {
      const result = relay.trial.result;
      const sentence = trialSentence(t, result, computer.name, relayHost);
      const detail = result.outcome === "failed" || result.outcome === "save-failed" ? result.detail : "";
      if (result.outcome === "match") b.lines.push(`${a.label.trial}${sentence}`);
      else errorBlock(b, t, sentence, detail, keep);
    }
  }
  lineBlock(b, t, state.line, computer.ssh);
  return { title: a.page.route, text: b.lines.join("\n"), hasError: b.hasError };
}

/** 点按钮时要去主进程读哪几条线路体检的最近结果（只读内存里的，不量） */
export function askLineQueries(state: AskPageState): { key: string; args: LineCheckArgs }[] {
  if (state.page === "list") return state.computers.map(({ computer }) => ({ key: computer.id, args: { computerId: computer.id } }));
  if (state.page === "route") return [{ key: state.computer.id, args: { computerId: state.computer.id } }];
  const ok = state.read.kind === "ok" ? state.read : null;
  const ssh = state.progress.target?.ssh ?? ok?.ssh ?? null;
  if (ssh === null) return [];
  return [{ key: ssh, args: ok?.route === "relay" ? { ssh, relay: true } : { ssh } }];
}

export function withAskLines(state: AskPageState, found: ReadonlyMap<string, LineLast>): AskPageState {
  if (state.page === "list") return { ...state, lines: found };
  const query = askLineQueries(state)[0];
  return { ...state, line: query === undefined ? null : (found.get(query.key) ?? null) };
}

export function askCardOf(state: AskPageState, t: Messages): AskCard {
  if (state.page === "list") return listCard(t, state);
  if (state.page === "add") return addCard(t, state);
  return routeCard(t, state);
}

export function askQuoteOf(card: AskCard): TextQuote {
  return { text: card.text, messageId: "", role: "user", page: { title: card.title } };
}

/**
 * 卡放进输入框：之前放进去的页面卡换成这一张（页面状态可能已经变了，旧卡会误导），别的引用留着；
 * 输入框里是人自己写的字就不动，空着或还是上一次预填的那句才换成这次的（有错预填，没错空着）
 */
export function seedAskDraft(
  current: { draft: string; quotes: readonly TextQuote[] },
  card: AskCard,
  prefills: readonly string[],
  prefill: string,
): { draft: string; quotes: TextQuote[] } {
  const quotes = [...current.quotes.filter((quote) => quote.page === undefined), askQuoteOf(card)];
  const typed = current.draft.trim();
  const ours = typed === "" || prefills.includes(typed);
  return { draft: ours ? (card.hasError ? prefill : "") : current.draft, quotes };
}

/** 没有能发消息的模型时按钮不能点，旁边说一句为什么 */
export function askAvailability(usable: number): { enabled: boolean } {
  return { enabled: usable > 0 };
}

/** 最后那一行画什么：没接上（不在设置里）就只有页面自己的键；不能问时按钮灰着、后面跟原因与「添加服务商」 */
export interface AskRow {
  ask: { disabled: boolean } | null;
  why: boolean;
}

export function askRowOf(actions: { enabled: boolean } | null): AskRow {
  if (actions === null) return { ask: null, why: false };
  return { ask: { disabled: !actions.enabled }, why: !actions.enabled };
}
