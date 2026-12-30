import type { LineEditResult, LinesView } from "../../../../shared/remote-line.ts";
import type { RelayTunnelReport, RelayTunnelStatusResult, RelayTunnelTarget } from "../../../../shared/remote-relay.ts";
import { relayTunnelUnit, sameRelayTarget } from "../../../../shared/remote-relay.ts";
import type { CloudComputer, CloudProbe, CloudRelay, CloudRelayDraft, CloudRelayDraftMarks, CloudRelaySide, CloudRoute } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import type { AskPageState, AskRelay } from "./ask-orbita.ts";
import type { CloudViewer } from "./cloud-view.ts";
import { relayTrialOf, type RelayTrial } from "./lines-panel.ts";
import { relaySideOf, type RelayKeyFact, type RelaySetupFacts, type RelaySetupPlan, type RelayStep, type RelayStepId, type RelayTunnelFact, type RelayTunnelFailure } from "./relay-setup.ts";
import { hostOfLogin, parseRelayLogin, relayFieldsOf, relayTunnelCommand, routeOf } from "./route-guide.ts";
import type { StepState } from "./step-rows.ts";
import { quoteArg } from "./terminal-command.ts";

type Words = Messages["cloud"]["relaySteps"];

export const EMPTY_RELAY_DRAFT: CloudRelayDraft = { host: "", port: "", account: "", sshPort: "" };

export interface RelayPageState {
  auth: RelaySetupFacts["auth"];
  key: RelayKeyFact;
  draft: CloudRelayDraft;
  tunnel: RelayTunnelFact;
  line: RelaySetupFacts["line"];
}

export function relayFactsOf(state: RelayPageState, computer: Pick<CloudComputer, "ssh">, os: RelaySetupFacts["os"], sudoLogin: RelaySetupFacts["sudoLogin"]): RelaySetupFacts {
  const marks = state.draft.marks ?? {};
  return {
    auth: state.auth,
    key: state.key,
    draft: state.draft,
    copied: { message: marks.sent === true, reply: marks.replied === true, tunnel: marks.ranTunnel === true, prepared: marks.prepared === true },
    ...(state.draft.pastedKey === undefined ? {} : { pastedKey: state.draft.pastedKey }),
    tunnel: state.tunnel,
    line: state.line,
    os,
    ssh: computer.ssh,
    sudoLogin,
  };
}

/** 问不到（连不上等）当作还不知道，不当成装失败 */
export function tunnelFactOfStatus(result: RelayTunnelStatusResult): RelayTunnelFact {
  if (result.ok) return { state: "report", tunnel: result.tunnel };
  return result.failure === "unavailable" ? { state: "failed", failure: "unavailable", detail: result.detail } : { state: "unknown" };
}

/** 失败了不自己重来，等人按「再试一次」 */
export function keyCallDue(plan: RelaySetupPlan, started: boolean): boolean {
  if (started) return false;
  const step = plan.steps.find((each) => each.id === "key");
  return step !== undefined && step.status.state === "current" && step.status.need.kind === "make-key";
}

export function installDue(plan: RelaySetupPlan, inFlight: boolean): boolean {
  if (inFlight || plan.target === null) return false;
  const step = plan.steps.find((each) => each.id === "tunnel");
  if (step === undefined || step.status.state !== "current") return false;
  const kind = step.status.need.kind;
  return kind === "install-tunnel" || kind === "tunnel-down" || kind === "tunnel-failed";
}

export type RelayAddOutcome = { kind: "added"; view: LinesView } | { kind: "failed"; trial: RelayTrial; recheck: boolean };

export function relayAddOutcomeOf(result: LineEditResult): RelayAddOutcome {
  if (result.ok) return { kind: "added", view: result.view };
  const trial = relayTrialOf(result);
  return { kind: "failed", trial, recheck: trial.outcome === "password-on" };
}

function targetOfReport(report: RelayTunnelReport): RelayTunnelTarget | null {
  return report.state === "running" || report.state === "not-connected" ? report.target : null;
}

function relayLineOf(lines: readonly CloudRoute[], relay: CloudRelay): CloudRoute | undefined {
  return lines.find((line) => line.kind === "relay" && line.relay.host.toLowerCase() === relay.host.toLowerCase() && line.relay.port === relay.port);
}

/** 那边只留一个常驻转发：装上新的，存成线路的那个旧中转站就没有转发了 */
export function replacedLineOf(report: RelayTunnelReport | null, target: RelayTunnelTarget | null, lines: readonly CloudRoute[]): string | null {
  const current = report === null ? null : targetOfReport(report);
  if (current === null || target === null) return null;
  if (current.relay.host.toLowerCase() === target.relay.host.toLowerCase() && current.relay.port === target.relay.port) return null;
  return relayLineOf(lines, current.relay)?.address ?? null;
}

/**
 * 回来时（重启、别的管理员打开）那边装着的转发说明回话早就有了：填进来、消息与回话都算做过。
 * 已经存成线路的那个中转站不算（那是在加另一个）；本机草稿里填着别的就听草稿的
 */
export function resumeDraft(draft: CloudRelayDraft, report: RelayTunnelReport | null, lines: readonly CloudRoute[]): CloudRelayDraft {
  const target = report === null ? null : targetOfReport(report);
  if (target === null) return draft;
  const { relay } = target;
  if (relayLineOf(lines, relay) !== undefined) return draft;
  const filled: CloudRelayDraft = {
    ...draft,
    host: relay.host,
    port: String(relay.port),
    account: relay.account,
    sshPort: target.relaySshPort === 22 ? "" : String(target.relaySshPort),
  };
  const fields = relayFieldsOf(draft);
  const same = fields.relay !== null && fields.sshPort !== null && sameRelayTarget({ relay: fields.relay, relaySshPort: fields.sshPort, sshdPort: target.sshdPort }, target);
  if (draft.host.trim() !== "" && !same) return draft;
  return { ...filled, marks: { ...draft.marks, sent: true, replied: true, prepared: true } };
}

export type RelayField = "host" | "port" | "account" | "sshPort" | "login";

/**
 * 改一格作废哪些：在消息那一步改账号或端口，发出去的那段话就不对了；在回话那一步改，消息不用重发，
 * 但「填好了」和手跑过的转发都要重来；中转站那头配好了也要重配。改自己的登录，地址跟着换
 */
export function editRelayDraft(draft: CloudRelayDraft, field: RelayField, value: string, where: "message" | "reply" | "prepare"): CloudRelayDraft {
  const marks: CloudRelayDraftMarks = { ...draft.marks, replied: false, ranTunnel: false, prepared: false, ...(where === "message" ? { sent: false } : {}) };
  return { ...draft, [field]: value, ...(field === "login" ? { host: hostOfLogin(value) } : {}), marks };
}

/** 换一边不丢填过的；人自己配时地址取自己的登录 */
export function chooseRelaySide(draft: CloudRelayDraft, side: CloudRelaySide): CloudRelayDraft {
  const host = side === "self" && parseRelayLogin(draft.login ?? "") !== null ? hostOfLogin(draft.login ?? "") : draft.host;
  return { ...draft, side, host };
}

export function markRelayDraft(draft: CloudRelayDraft, mark: keyof CloudRelayDraftMarks): CloudRelayDraft {
  return { ...draft, marks: { ...draft.marks, [mark]: true } };
}

export interface RelayRow {
  id: RelayStepId;
  state: StepState;
  broken: boolean;
  reopenable: boolean;
}

const REOPENABLE: ReadonlySet<RelayStepId> = new Set<RelayStepId>(["side", "message", "reply", "prepare"]);

/** 挡着不算坏：只收密码时方块不红，那是人还没做，不是做坏了 */
export function relayRowsOf(plan: RelaySetupPlan, reopened: RelayStepId | null): RelayRow[] {
  const open = reopened !== null && REOPENABLE.has(reopened) && plan.current !== null && plan.steps.some((step) => step.id === reopened && step.status.state === "done") ? reopened : null;
  return plan.steps.map((step): RelayRow => {
    const reopenable = REOPENABLE.has(step.id) && step.status.state === "done" && plan.current !== null;
    if (open !== null) {
      if (step.id === open) return { id: step.id, state: "current", broken: false, reopenable: false };
      if (step.status.state === "current") return { id: step.id, state: "todo", broken: false, reopenable: false };
    }
    if (step.status.state === "done") return { id: step.id, state: "done", broken: false, reopenable };
    if (step.status.state === "current") return { id: step.id, state: "current", broken: needBroken(step), reopenable: false };
    return { id: step.id, state: "todo", broken: false, reopenable: false };
  });
}

function needBroken(step: RelayStep): boolean {
  if (step.status.state !== "current") return false;
  const kind = step.status.need.kind;
  return kind === "key-failed" || kind === "tunnel-down" || kind === "tunnel-failed" || kind === "test-failed";
}

export interface RightContext {
  computer: string;
  draft: CloudRelayDraft;
  tunnel: RelayTunnelFact;
  plan: RelaySetupPlan;
}

function tunnelFact(ctx: RightContext, w: Words): string {
  if (ctx.plan.mode === "manual" || ctx.tunnel.state !== "report") return w.fact.tunnelByHand;
  const report = ctx.tunnel.tunnel;
  if (report.state === "unsupported") return w.fact.tunnelByHand;
  return report.state === "running" && report.atBoot === true ? w.fact.tunnelBoot : w.fact.tunnel;
}

export function relayRightOf(step: RelayStep, row: RelayRow, ctx: RightContext, w: Words): string {
  if (row.state === "done") {
    if (step.id === "password") return w.fact.password;
    if (step.id === "key") return ctx.plan.mode === "manual" ? w.fact.keyPasted : w.fact.key;
    if (step.id === "message") return w.fact.message(ctx.draft.account.trim(), ctx.draft.port.trim());
    if (step.id === "reply") {
      const fields = relayFieldsOf(ctx.draft);
      return fields.relay === null ? "" : w.fact.reply(fields.relay.host, String(fields.relay.port));
    }
    if (step.id === "tunnel") return tunnelFact(ctx, w);
    if (step.id === "side") {
      const side = relaySideOf(ctx.draft);
      return side === null ? "" : w.fact.side[side];
    }
    if (step.id === "prepare") {
      const fields = relayFieldsOf(ctx.draft);
      return fields.relay === null ? "" : w.fact.prepare(fields.relay.host, String(fields.relay.port));
    }
    return "";
  }
  if (step.status.state === "blocked") return w.blocked[step.status.reason];
  if (row.state === "current" && step.status.state === "current" && step.status.need.kind === "wait") {
    if (step.id === "password") return w.busy.checking;
    if (step.id === "key") return w.busy.key;
    if (step.id === "tunnel") return w.busy.tunnel;
    if (step.id === "line") return w.busy.line;
  }
  if (row.state === "current") return "";
  if (step.id === "key") return ctx.plan.mode === "manual" ? w.need.keyByHand : w.need.key(ctx.computer);
  if (step.id === "tunnel") return ctx.plan.mode === "manual" ? w.need.tunnelByHand : w.need.tunnel(ctx.computer);
  return w.need[step.id];
}

export function manualTestShown(plan: RelaySetupPlan, facts: RelaySetupFacts): boolean {
  if (plan.mode !== "manual" || !plan.canTest || plan.current === "line" || facts.auth.state !== "off") return false;
  return plan.steps.find((step) => step.id === "reply" || step.id === "prepare")?.status.state === "done";
}

/** 交给终端、经 ssh 在互联电脑上跑的那一段只能是一行（cmd 里包不住换行）：服务文件用 printf 一行一行写，字节同手抄的那份 */
export function relayTunnelRemote(target: RelayTunnelTarget, systemd: boolean): string | null {
  if (!systemd) return relayTunnelCommand(target.relay, target.relaySshPort, target.sshdPort);
  const unit = relayTunnelUnit(target);
  if (unit === null) return null;
  const lines = unit.split("\n").map((line) => quoteArg(line, "posix") ?? "''").join(" ");
  return [
    "mkdir -p ~/.config/systemd/user",
    `printf '%s\\n' ${lines} > ~/.config/systemd/user/orbita-relay.service`,
    "systemctl --user daemon-reload",
    "systemctl --user enable --now orbita-relay.service",
    "loginctl enable-linger",
  ].join(" && ");
}

export function tunnelSystemdOf(plan: RelaySetupPlan, facts: RelaySetupFacts): boolean {
  if (plan.mode !== "manual" || facts.os !== "linux") return false;
  return !(facts.tunnel.state === "report" && facts.tunnel.tunnel.state === "unsupported");
}

/** 连不上那个端口（没有回应）：多半是云厂商那层防火墙，人自己够不着 */
export function relayUnreachable(result: RelayTrial): boolean {
  return result.outcome === "timeout" || (result.outcome === "line" && result.failure === "timeout");
}

/** 更新的助手可能报来不认得的说法，按「没成功」说 */
export function failureWords(failure: RelayTunnelFailure | string, computer: string, w: Words): string {
  if (failure === "offline") return w.failure.offline(computer);
  const known: unknown = Reflect.get(w.failure, failure);
  return typeof known === "string" ? known : w.failure.failed;
}

/** 路径与公钥由 ask-orbita 去掉 */
export function relayAskStateOf(input: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  viewer: CloudViewer;
  auth: RelaySetupFacts["auth"];
  draft: CloudRelayDraft;
  trial: RelaySetupFacts["line"];
  problem: { sentence: string; detail: string } | null;
}): AskPageState {
  const { draft } = input;
  const fields = relayFieldsOf(draft);
  const relay: AskRelay = {
    auth: input.auth,
    host: draft.host,
    port: draft.port,
    account: draft.account,
    sshPort: draft.sshPort ?? "",
    bad: fields.bad,
    trial: trialForAsk(input.trial),
    problem: input.problem,
  };
  return { page: "route", computer: input.computer, probe: input.probe, viewer: input.viewer, route: routeOf(input.computer, input.probe), open: "relay", saveFailure: null, relay, line: null };
}

function trialForAsk(trial: RelaySetupFacts["line"]): AskRelay["trial"] {
  if (trial.state !== "done") return trial.state === "busy" ? { state: "busy" } : { state: "idle" };
  const result: RelayTrial = trial.result;
  if (result.outcome === "match") return { state: "idle" };
  if (result.outcome === "line") return { state: "done", result: { outcome: "failed", detail: result.failure } };
  return { state: "done", result: { outcome: result.outcome, detail: result.detail } };
}

export function removeAskOf(line: Pick<CloudRoute, "kind" | "address">, computer: string, words: Messages["cloud"]["lines"]): string {
  return line.kind === "relay" ? words.removeAskRelay(line.address, computer) : words.removeAsk(line.address);
}
