/** 要密码、要 sudo 的都交给右栏终端，所以这里没有密码框 */
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LinesView } from "@shared/remote-line";
import { parseRelayPublicKey } from "@shared/remote-relay";
import type { CloudComputer, CloudProbe, CloudRelayDraft, CloudRelaySide, CloudRoute } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { RunInTerminalContext } from "../terminal/terminal-input.ts";
import "./route.css";
import type { CloudViewer } from "./cloud-view.ts";
import { ErrorActions } from "./ErrorActions.tsx";
import { TerminalButton } from "./JoinCloudComputer.tsx";
import { OwnLoginField } from "./TeamAccountStep.tsx";
import { useTeams } from "./team-source.ts";
import { lineEditText, type RelayTrial } from "./lines-panel.ts";
import {
  passwordOffTerminal,
  relayDraftWithSuggestions,
  relayKeyFact,
  relayOwnerRequest,
  relayPrepareNeedOf,
  relayPublicKeyOf,
  relaySetupPlan,
  relaySideOf,
  relayTunnelFact,
  sudoLoginOf,
  type RelayNeed,
  type RelaySetupPlan,
  type RelayStepId,
} from "./relay-setup.ts";
import {
  EMPTY_RELAY_DRAFT,
  chooseRelaySide,
  editRelayDraft,
  failureWords,
  installDue,
  keyCallDue,
  manualTestShown,
  markRelayDraft,
  relayAddOutcomeOf,
  relayAskStateOf,
  relayFactsOf,
  relayRightOf,
  relayRowsOf,
  relayTunnelRemote,
  relayUnreachable,
  replacedLineOf,
  resumeDraft,
  tunnelFactOfStatus,
  tunnelSystemdOf,
  type RelayField,
  type RelayPageState,
} from "./relay-steps.ts";
import { relayPrepareCommand } from "./relay-prepare.ts";
import { relayFieldsOf } from "./route-guide.ts";
import { copyText } from "./setup-guide.ts";
import { CopyAction, StepActions, StepList, StepSay, type StepItem } from "./StepList.tsx";
import { sshSessionCommand, type ShellKind } from "./terminal-command.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;
type Words = Messages["cloud"]["relaySteps"];

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const SAVE_AFTER_MS = 400;

function problemOf(plan: RelaySetupPlan, host: string, computer: string, w: Words): { sentence: string; detail: string } | null {
  const status = plan.steps.find((step) => step.status.state === "current")?.status;
  if (status === undefined || status.state !== "current") return null;
  const need = status.need;
  if (need.kind === "key-failed") return { sentence: w.say.keyFailed(failureWords(need.failure, computer, w)), detail: need.detail };
  if (need.kind === "tunnel-down") return { sentence: w.say.tunnelDown(host), detail: need.detail };
  if (need.kind === "tunnel-failed") return { sentence: w.say.tunnelFailed(failureWords(need.failure, computer, w)), detail: need.detail };
  return null;
}

export function RelaySteps(props: {
  computer: CloudComputer;
  probe: Reachable;
  viewer: CloudViewer;
  lines: readonly CloudRoute[];
  /** 本机记着的每一台：同一台电脑上人自己的登录可能在里面 */
  computers: readonly CloudComputer[];
  onAdded: (view: LinesView) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const w = t.cloud.relaySteps;
  const r = t.cloud.route;
  const { computer, probe } = props;
  const [state, setState] = useState<RelayPageState | null>(null);
  const [reopened, setReopened] = useState<RelayStepId | null>(null);
  const [scriptShown, setScriptShown] = useState(false);
  const [ownLogin, setOwnLogin] = useState("");
  const teams = useTeams();
  const keyStarted = useRef(false);
  const installing = useRef(false);
  const saved = useRef<string>("");
  const latest = useRef<CloudRelayDraft | null>(null);
  const linesRef = useRef(props.lines);
  linesRef.current = props.lines;

  const save = (draft: CloudRelayDraft): Promise<unknown> => {
    const text = JSON.stringify(draft);
    if (text === saved.current) return Promise.resolve();
    saved.current = text;
    return api.remoteSetup.relayDraftSave({ computerId: computer.id, draft }).catch(() => undefined);
  };
  const update = (change: (s: RelayPageState) => RelayPageState): void => setState((s) => (s === null ? s : change(s)));

  const check = (): void => {
    update((s) => ({ ...s, auth: { state: "checking" } }));
    api.remoteSetup
      .authMethods(computer.id)
      .then((auth) => update((s) => ({ ...s, auth })))
      .catch((cause: unknown) => update((s) => ({ ...s, auth: { state: "unknown", detail: errorText(cause) } })));
  };

  useEffect(() => {
    let live = true;
    keyStarted.current = false;
    setOwnLogin("");
    Promise.all([api.remoteSetup.relayDrafts().catch(() => null), api.remoteSetup.relayTunnelStatus(computer.id).catch(() => null)])
      .then(([drafts, status]) => {
        if (!live) return;
        const stored = drafts?.[computer.id];
        saved.current = stored === undefined ? "" : JSON.stringify(stored);
        const draft = resumeDraft(relayDraftWithSuggestions(stored ?? EMPTY_RELAY_DRAFT), status !== null && status.ok ? status.tunnel : null, linesRef.current);
        setState({ auth: { state: "checking" }, key: { state: "unknown" }, draft, tunnel: status === null ? { state: "unknown" } : tunnelFactOfStatus(status), line: { state: "idle" } });
        check();
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (latest.current !== null) void save(latest.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computer.id]);

  const draft = state?.draft ?? null;
  useEffect(() => {
    latest.current = draft;
    if (draft === null) return;
    const timer = setTimeout(() => void save(draft), SAVE_AFTER_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const sudoLogin = useMemo(() => sudoLoginOf({ computer, computers: props.computers, teams, typed: ownLogin }), [computer, props.computers, teams, ownLogin]);
  const loginAsked = useMemo(() => sudoLoginOf({ computer, computers: props.computers, teams, typed: "" }).state === "ask", [computer, props.computers, teams]);
  const facts = useMemo(() => (state === null ? null : relayFactsOf(state, computer, probe.os, sudoLogin)), [state, computer, probe.os, sudoLogin]);
  const plan = useMemo(() => (facts === null ? null : relaySetupPlan(facts, t.cloud)), [facts, t.cloud]);

  const makeKey = (): void => {
    keyStarted.current = true;
    update((s) => ({ ...s, key: { state: "making" } }));
    void relayKeyFact(() => api.remoteSetup.relayKey(computer.id)).then((key) => update((s) => ({ ...s, key })));
  };
  useEffect(() => {
    if (plan !== null && keyCallDue(plan, keyStarted.current)) makeKey();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan]);

  if (state === null || facts === null || plan === null) return null;

  const mark = (what: "sent" | "replied" | "ranTunnel" | "prepared"): void => {
    setReopened(null);
    update((s) => ({ ...s, draft: markRelayDraft(s.draft, what) }));
  };
  const edit = (field: RelayField, value: string, where: "message" | "reply" | "prepare"): void =>
    update((s) => ({ ...s, draft: editRelayDraft(s.draft, field, value, where), line: s.line.state === "busy" ? s.line : { state: "idle" } }));
  const install = (): void => {
    const target = plan.target;
    if (target === null || !installDue(plan, installing.current)) return;
    installing.current = true;
    update((s) => ({ ...s, tunnel: { state: "working" } }));
    void relayTunnelFact(() => api.remoteSetup.relayTunnelInstall({ computerId: computer.id, relay: target.relay, relaySshPort: target.relaySshPort })).then((tunnel) => {
      installing.current = false;
      update((s) => ({ ...s, tunnel }));
    });
  };
  const test = (): void => {
    const relay = relayFieldsOf(state.draft).relay;
    if (relay === null || state.line.state === "busy") return;
    update((s) => ({ ...s, line: { state: "busy" } }));
    void save(state.draft)
      .then(() => api.remoteSetup.lineAdd({ computerId: computer.id, line: { kind: "relay", relay } }))
      .then((result) => {
        const outcome = relayAddOutcomeOf(result);
        if (outcome.kind === "added") {
          latest.current = null;
          props.onAdded(outcome.view);
          return;
        }
        update((s) => ({ ...s, line: { state: "done", result: outcome.trial } }));
        if (outcome.recheck) check();
      })
      .catch((cause: unknown) => update((s) => ({ ...s, line: { state: "done", result: { outcome: "failed", detail: errorText(cause) } } })));
  };
  const cancel = (): void => {
    void save(state.draft);
    props.onCancel();
  };

  const fields = relayFieldsOf(state.draft);
  const host = fields.relay?.host ?? state.draft.host.trim();
  const at = fields.relay === null ? host : `${fields.relay.host}:${String(fields.relay.port)}`;
  const problem = problemOf(plan, host, computer.name, w);
  const snapshot = () => relayAskStateOf({ computer, probe, viewer: props.viewer, auth: state.auth, draft: state.draft, trial: state.line, problem });
  const messageBad = (() => {
    const need = plan.steps.find((step) => step.id === "message")?.status;
    return need !== undefined && need.state === "current" && need.need.kind === "choose" ? need.need.bad : { port: false, account: false };
  })();

  const field = (key: RelayField, where: "message" | "reply" | "prepare", focus = false, refused: string | null = null): ReactNode => {
    const bad = fields.bad[key] || (where === "message" && (key === "port" || key === "account") && messageBad[key]) || refused !== null;
    const label = where === "prepare" && (key === "account" || key === "port") ? w.prepareField[key] : r.field[key];
    return (
      <label key={key} className="cloud-field relay-field" data-field={key}>
        <span className="cloud-secondary">{label}</span>
        <input
          className="pv-input"
          value={state.draft[key] ?? ""}
          spellCheck={false}
          autoComplete="off"
          data-focus={focus || undefined}
          inputMode={key === "port" || key === "sshPort" ? "numeric" : undefined}
          placeholder={r.fieldPlaceholder[key]}
          aria-invalid={bad || undefined}
          onChange={(event) => edit(key, event.target.value, where)}
          onBlur={() => void save(state.draft)}
          onKeyDown={(event) => {
            if (where === "reply" && isFieldSubmitKey(event, "enter") && plan.target !== null) mark("replied");
          }}
        />
        {bad && (
          <span className="cloud-field-hint" data-bad role="status">
            {refused ?? (key === "port" && fields.portRefused !== null ? r.portRefused[fields.portRefused] : r.fieldBad[key])}
          </span>
        )}
      </label>
    );
  };

  const terminalOf = (remote: string | null) => (shell: ShellKind) => (remote === null ? null : sshSessionCommand(computer.ssh, shell, remote));

  const messageContent = (): ReactNode => {
    const key = relayPublicKeyOf(facts);
    const text = key === null ? null : relayOwnerRequest(t.cloud.relaySetup, state.draft, key);
    return (
      <>
        <StepSay>{text === null ? w.say.messageBlocked : w.say.message}</StepSay>
        <div className="relay-fields" data-fields="message">
          {field("account", "message")}
          {field("port", "message")}
        </div>
        {text !== null && (
          <p className="cl-step-say relay-text" data-relay-message>
            {text}
          </p>
        )}
        {text !== null && (
          <StepActions>
            <CopyAction text={text} label={w.action.copyMessage} onCopied={() => mark("sent")} />
          </StepActions>
        )}
      </>
    );
  };

  const replyContent = (): ReactNode => (
    <>
      <StepSay>{w.say.reply}</StepSay>
      <div className="relay-fields" data-fields="reply">
        {field("host", "reply", state.draft.host.trim() === "")}
        {field("port", "reply")}
        {field("account", "reply")}
        {field("sshPort", "reply")}
      </div>
      <StepActions>
        <button type="button" className="pv-btn line" data-relay-action="reply-done" disabled={plan.target === null} onClick={() => mark("replied")}>
          {w.action.replyDone}
        </button>
      </StepActions>
    </>
  );

  const sideContent = (): ReactNode => (
    <SidePicker
      key={relaySideOf(state.draft) ?? "none"}
      initial={relaySideOf(state.draft)}
      w={w}
      confirm={t.cloud.cards.action.confirm}
      onConfirm={(side) => {
        setReopened(null);
        update((s) => ({ ...s, draft: chooseRelaySide(s.draft, side) }));
      }}
    />
  );

  const prepareContent = (): ReactNode => {
    const need = relayPrepareNeedOf(facts, t.cloud);
    const { script, login } = need;
    const sshPort = fields.sshPort;
    const build = (shell: ShellKind): string | null => (script === null || login === null || sshPort === null ? null : relayPrepareCommand(login, sshPort, script, shell));
    const command = build("posix");
    return (
      <>
        <StepSay>{w.say.prepare}</StepSay>
        <div className="relay-fields" data-fields="prepare">
          {field("login", "prepare", (state.draft.login ?? "").trim() === "")}
          {field("sshPort", "prepare")}
          {field("port", "prepare")}
          {field("account", "prepare", false, need.same ? w.say.sameAccount : null)}
        </div>
        {script !== null && scriptShown && <CommandText text={script} />}
        <StepActions>
          {command !== null && (
            <button type="button" className="pv-btn line" data-relay-action="script" aria-expanded={scriptShown} onClick={() => setScriptShown((shown) => !shown)}>
              {scriptShown ? w.action.hideScript : w.action.showScript}
            </button>
          )}
          {command !== null && <TerminalButton label={w.action.runInTerminal} build={build} primary />}
          <button type="button" className="pv-btn line" data-relay-action="prepared" disabled={command === null} onClick={() => mark("prepared")}>
            {w.action.done}
          </button>
        </StepActions>
      </>
    );
  };

  const busy = (say: string, label: string): ReactNode => (
    <>
      <StepSay>{say}</StepSay>
      <StepActions>
        <button type="button" className="pv-btn line" disabled>
          <Icon name="loader-circle" size={14} spin />
          {label}
        </button>
      </StepActions>
    </>
  );

  const replaced = replacedLineOf(state.tunnel.state === "report" ? state.tunnel.tunnel : null, plan.target, props.lines);
  const needContent = (id: RelayStepId, need: RelayNeed): ReactNode => {
    if (need.kind === "wait") {
      if (id === "key") return <StepSay>{w.say.keyMaking(computer.name)}</StepSay>;
      if (id === "tunnel") return busy(w.say.tunnelWorking(computer.name, host), w.action.install);
      if (id === "line") return busy(w.say.line(computer.name, at), w.action.test);
      return null;
    }
    if (need.kind === "password-off") {
      const refused = sudoLogin.state === "ask" ? sudoLogin.refused : null;
      const account = sudoLogin.state === "ask" ? (sudoLogin.account ?? "") : "";
      const refusal = refused === null ? null : refused === "team" ? w.say.teamLogin(account) : refused === "elsewhere" ? w.say.loginElsewhere(computer.name) : t.cloud.teamAccount.refused[refused];
      return (
        <>
          <StepSay>{w.say.passwordOn(computer.name)}</StepSay>
          {loginAsked && (
            <>
              <StepSay>{w.say.passwordOwnLogin(computer.name)}</StepSay>
              <div className="relay-fields" data-fields="own-login">
                <OwnLoginField login={ownLogin} onLogin={setOwnLogin} refusal={refusal} />
              </div>
            </>
          )}
          <StepActions>
            {need.login !== null && <TerminalButton label={w.action.offInTerminal} build={(shell) => passwordOffTerminal(need, shell)} primary />}
            <button type="button" className="pv-btn line" data-relay-action="recheck" onClick={check}>
              {w.action.recheck}
            </button>
          </StepActions>
        </>
      );
    }
    if (need.kind === "password-check") {
      return (
        <>
          <StepSay>{w.say.passwordUnknown(computer.name)}</StepSay>
          <StepActions>
            <TerminalButton label={w.action.checkInTerminal} build={terminalOf(need.command)} />
            <button type="button" className="pv-btn line" data-relay-action="recheck" data-focus onClick={check}>
              {w.action.recheck}
            </button>
          </StepActions>
        </>
      );
    }
    if (need.kind === "make-key") return <StepSay>{w.say.keyMaking(computer.name)}</StepSay>;
    if (need.kind === "key-failed" || need.kind === "tunnel-down" || need.kind === "tunnel-failed") {
      return (
        <>
          <StepSay bad>{problem?.sentence}</StepSay>
          {need.kind === "tunnel-down" && need.detail !== "" && <p className="cloud-mono relay-text">{need.detail}</p>}
          <ErrorActions retry={{ label: t.cloud.rows.retry, busy: false, onRetry: need.kind === "key-failed" ? makeKey : install }} snapshot={snapshot} />
        </>
      );
    }
    if (need.kind === "paste-key") {
      return (
        <PasteKey
          say={w.say.keyByHand(computer.name)}
          command={need.command}
          build={terminalOf(need.command)}
          w={w}
          onKey={(line) => update((s) => ({ ...s, draft: { ...s.draft, pastedKey: line } }))}
        />
      );
    }
    if (need.kind === "install-tunnel") {
      return (
        <>
          <StepSay>{w.say.tunnel(computer.name, host)}</StepSay>
          {replaced !== null && <StepSay>{w.say.tunnelReplaces(computer.name, replaced)}</StepSay>}
          <StepActions>
            <button type="button" className="pv-btn line" data-relay-action="install" data-focus onClick={install}>
              {w.action.install}
            </button>
          </StepActions>
        </>
      );
    }
    if (need.kind === "run-command") {
      const report = facts.tunnel.state === "report" ? facts.tunnel.tunnel : null;
      const why = facts.os !== "linux" ? w.unsupported["not-linux"] : report !== null && report.state === "unsupported" ? w.unsupported[report.reason] : null;
      const remote = plan.target === null ? null : relayTunnelRemote(plan.target, tunnelSystemdOf(plan, facts));
      return (
        <>
          <StepSay>{why === null ? w.say.tunnelByHand(computer.name) : w.say.unsupported(computer.name, why)}</StepSay>
          <CommandText text={need.command} />
          <StepActions>
            <CommandActions command={need.command} build={terminalOf(remote)} />
            <button type="button" className="pv-btn line" data-relay-action="ran" onClick={() => mark("ranTunnel")}>
              {w.action.done}
            </button>
          </StepActions>
        </>
      );
    }
    if (need.kind === "test") {
      return (
        <>
          <StepSay>{w.say.line(computer.name, at)}</StepSay>
          <StepActions>
            <button type="button" className="pv-btn line" data-relay-action="test" data-focus onClick={test}>
              {w.action.test}
            </button>
          </StepActions>
        </>
      );
    }
    if (need.kind === "test-failed") {
      const result = need.result;
      const detail = result.outcome === "failed" || result.outcome === "save-failed" ? result.detail : "";
      const port = fields.relay === null ? null : String(fields.relay.port);
      if (relayUnreachable(result) && port !== null) {
        const ask = w.say.firewallAsk(host, port);
        return (
          <>
            <StepSay bad>{w.say.unreachable(port)}</StepSay>
            <p className="cl-step-say relay-text" data-relay-ask>
              {ask}
            </p>
            <ErrorActions retry={{ label: t.cloud.rows.retry, busy: false, onRetry: test }} snapshot={snapshot}>
              <CopyAction text={ask} label={w.action.copyAsk} onCopied={() => undefined} />
            </ErrorActions>
          </>
        );
      }
      return (
        <>
          <StepSay bad>{trialText(result, computer.name, host, t)}</StepSay>
          {detail !== "" && <p className="cloud-mono relay-text">{detail}</p>}
          <ErrorActions retry={{ label: t.cloud.rows.retry, busy: false, onRetry: test }} snapshot={snapshot} />
        </>
      );
    }
    return null;
  };

  const rows = relayRowsOf(plan, reopened);
  const ctx = { computer: computer.name, draft: state.draft, tunnel: state.tunnel, plan };
  const testMore = manualTestShown(plan, facts) ? (
    <>
      <StepSay>{w.say.manualLine}</StepSay>
      <StepActions>
        <button type="button" className="pv-btn line" data-relay-action="test" disabled={state.line.state === "busy"} onClick={test}>
          {state.line.state === "busy" && <Icon name="loader-circle" size={14} spin />}
          {w.action.test}
        </button>
      </StepActions>
    </>
  ) : undefined;
  const items: StepItem[] = plan.steps.map((step, index) => {
    const row = rows[index] ?? { id: step.id, state: "todo" as const, broken: false, reopenable: false };
    return {
      id: step.id,
      name: w.name[step.id],
      state: row.state,
      broken: row.broken,
      right: relayRightOf(step, row, ctx, w),
      ...(row.reopenable ? { onReopen: () => setReopened(step.id) } : {}),
      ...(step.id === "line" && testMore !== undefined ? { more: testMore } : {}),
    };
  });
  const open = rows.find((row) => row.state === "current")?.id ?? null;
  const openStatus = plan.steps.find((step) => step.id === open)?.status;
  const current =
    open === "side"
      ? sideContent()
      : open === "message"
        ? messageContent()
        : open === "reply"
          ? replyContent()
          : open === "prepare"
            ? prepareContent()
            : open !== null && openStatus !== undefined && openStatus.state === "current"
              ? needContent(open, openStatus.need)
              : null;

  return (
    <div className="relay-steps" data-mode={plan.mode}>
      <StepList items={items} current={current} label={w.label(computer.name)} />
      <StepActions>
        <button type="button" className="pv-btn line" data-relay-action="cancel" onClick={cancel}>
          {t.cloud.lines.cancel}
        </button>
      </StepActions>
    </div>
  );
}

/** 一个问题，选项在下面靠左，确定钉在右端、一开始就在，选了才能按 */
function SidePicker(props: { initial: CloudRelaySide | null; w: Words; confirm: string; onConfirm: (side: CloudRelaySide) => void }) {
  const [picked, setPicked] = useState<CloudRelaySide | null>(props.initial);
  const choices: { side: CloudRelaySide; label: string }[] = [
    { side: "self", label: props.w.action.sideSelf },
    { side: "owner", label: props.w.action.sideOwner },
  ];
  return (
    <div className="cl-name-pick">
      {choices.map((choice) => (
        <button
          key={choice.side}
          type="button"
          className="pv-btn line cl-name-pick-name"
          aria-pressed={picked === choice.side}
          data-relay-side={choice.side}
          onClick={() => setPicked(choice.side)}
        >
          <span className="cl-name-pick-text">{choice.label}</span>
        </button>
      ))}
      <button type="button" className="pv-btn line cl-name-pick-confirm" data-relay-action="side-confirm" disabled={picked === null} onClick={() => picked !== null && props.onConfirm(picked)}>
        {props.confirm}
      </button>
    </div>
  );
}

/** 一个词放得下一行就整个挪到下一行，不在「-o」的连字符那里断开 */
export function CommandText(props: { text: string }) {
  return (
    <p className="cloud-mono relay-text">
      {props.text.split(/( +|\n)/).map((part, index) => (part === "" || /^( +|\n)$/.test(part) ? part : <span key={index} className="relay-token">{part}</span>))}
    </p>
  );
}

function PasteKey(props: { say: string; command: string; build: (shell: ShellKind) => string | null; w: Words; onKey: (line: string) => void }) {
  const [text, setText] = useState("");
  const line = text.trim();
  const bad = line !== "" && parseRelayPublicKey(line) === null;
  return (
    <>
      <StepSay>{props.say}</StepSay>
      <CommandText text={props.command} />
      <StepActions>
        <CommandActions command={props.command} build={props.build} />
      </StepActions>
      <StepActions>
        <input
          className="pv-input"
          value={text}
          spellCheck={false}
          autoComplete="off"
          aria-label={props.w.say.keyPasteLabel}
          placeholder={props.w.say.keyPasteLabel}
          aria-invalid={bad || undefined}
          onChange={(event) => {
            setText(event.target.value);
            const next = event.target.value.trim();
            if (parseRelayPublicKey(next) !== null) props.onKey(next);
          }}
        />
      </StepActions>
      {bad && (
        <span className="cloud-field-hint" data-bad role="status">
          {props.w.say.keyPasteBad}
        </span>
      )}
    </>
  );
}

function CommandActions(props: { command: string; build: (shell: ShellKind) => string | null }) {
  const t = useT();
  const runIn = useContext(RunInTerminalContext);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  return (
    <>
      {copied === "failed" && (
        <span className="cloud-field-hint" data-bad role="status">
          {t.cloud.copyFailed}
        </span>
      )}
      <button type="button" className="pv-btn line" data-relay-action="copy-command" onClick={() => void copyText((text) => navigator.clipboard.writeText(text), props.command).then(setCopied)}>
        <Icon name={copied === "copied" ? "check" : "copy"} size={14} strokeWidth={1.8} />
        {copied === "copied" ? t.cloud.copied : t.cloud.cards.action.copyCommand}
      </button>
      {runIn !== null && <TerminalButton label={t.cloud.relaySteps.action.runInTerminal} build={props.build} primary />}
    </>
  );
}

function trialText(result: RelayTrial, computer: string, host: string, t: Messages): string {
  const r = t.cloud.route;
  if (result.outcome === "match") return "";
  if (result.outcome === "line") return lineEditText(result.failure, computer, r, t.cloud.lines);
  if (result.outcome === "mismatch") return r.result.mismatch(computer);
  if (result.outcome === "not-found") return r.result["not-found"](host);
  if (result.outcome === "no-fingerprints") return r.result["no-fingerprints"](computer);
  if (result.outcome === "password-on") return r.tryBlocked;
  return r.result[result.outcome];
}
