/** 中转站要从中转站连通一次、对上了才存；直接连 / Tailscale 选了就存。 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import "./join.css";
import "./route.css";
import {
  CLOUD_ROUTE_KINDS,
  parseSshAddress,
  type CloudAuthMethods,
  type CloudComputer,
  type CloudProbe,
  type CloudRelayDraft,
  type CloudRelayTestResult,
  type CloudRoute,
  type CloudRouteKind,
  type CloudSettings,
} from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import type { CloudViewer } from "./cloud-view.ts";
import { CopyBox, Note } from "./SetupGuide.tsx";
import { copyText } from "./setup-guide.ts";
import {
  authCheckCommand,
  guideModeOf,
  looksTailscale,
  managerRowsOf,
  memberStatementOf,
  passwordOffCommands,
  RELAY_FIELDS,
  relayAskTitle,
  relayFieldsOf,
  relayKeyCommand,
  relayOwnerMessage,
  relayTunnelCommand,
  relayTunnelFull,
  routeOf,
  sshdPortOf,
  tailscalePingCommand,
  tailscaleStepsText,
} from "./route-guide.ts";
import type { AskRouteParts } from "./ask-orbita.ts";
import { useAskReport } from "./ask-orbita-report.ts";
import { AskOrbitaRow } from "./AskOrbitaRow.tsx";

type RouteMessages = Messages["cloud"]["route"];

const TAILSCALE_CONSOLE = "https://console.tailscale.com/admin/machines";

/** 复制的东西不摆出来 */
export function CopyButton(props: { text: string; label: string }) {
  const t = useT();
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  return (
    <span className="route-copy">
      <button type="button" className="pv-btn line" onClick={() => void copyText((text) => navigator.clipboard.writeText(text), props.text).then(setCopied)}>
        <Icon name={copied === "copied" ? "check" : copied === "failed" ? "triangle-alert" : "copy"} size={14} strokeWidth={1.8} />
        {copied === "copied" ? t.cloud.copied : props.label}
      </button>
      {copied === "failed" && (
        <span className="cloud-field-hint" data-bad role="status">
          {t.cloud.copyFailed}
        </span>
      )}
    </span>
  );
}

function ListItem(props: { n: number; children: ReactNode }) {
  return (
    <li>
      <span className="route-num cloud-secondary" aria-hidden="true">{`${String(props.n)}.`}</span>
      <div className="route-li-body">{props.children}</div>
    </li>
  );
}

/** inAddFlow：添加那一屏里只摆前 3 步，「回到 Orbita 贴邀请」他已经在做了 */
export function TailscaleSteps(props: { computer: string; address: string; copyAll: boolean; theirs: boolean; inAddFlow?: boolean }) {
  const r = useT().cloud.route;
  const ping = tailscalePingCommand(props.address);
  const all = [r.tsSteps.install, r.tsSteps.accept, r.tsSteps.ping, r.tsSteps.paste];
  const steps = props.inAddFlow === true ? all.slice(0, 3) : all;
  return (
    <div className="route-ts-steps">
      <ol className="route-list">
        {steps.map((step, index) => (
          <ListItem key={step} n={index + 1}>
            <span>{step}</span>
            {index === 2 && ping !== null && <CopyBox text={ping} where={{ icon: "monitor", label: props.theirs ? r.runTheirs : r.runHere }} />}
          </ListItem>
        ))}
      </ol>
      {props.copyAll && <CopyButton text={tailscaleStepsText(r, props.computer, props.address)} label={r.copySteps} />}
    </div>
  );
}

export function RouteGuide(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  viewer: CloudViewer;
  managerNames: string;
  onBack: () => void;
  onSaved: (settings: CloudSettings, route: CloudRoute) => void;
}) {
  const t = useT();
  const r = t.cloud.route;
  const { computer, probe } = props;
  const route = routeOf(computer, probe);
  const connected = probe !== undefined && probe.reachable && probe.python3;
  const mode = guideModeOf(props.viewer, connected);
  const title = props.viewer === "manager" ? r.titleManager(computer.name) : r.titleMember(computer.name);
  const parts = useRef<AskRouteParts>({ open: null, saveFailure: null, relay: null });
  useAskReport(() => ({ page: "route", computer, probe, viewer: props.viewer, route, ...parts.current, line: null }));
  return (
    <section className="join route" aria-labelledby="route-title">
      <button type="button" className="pv-btn join-back" onClick={props.onBack}>
        <Icon name="arrow-left" size={14} strokeWidth={1.8} />
        {r.back}
      </button>
      <h2 className="join-title cloud-title" id="route-title">
        {title}
      </h2>
      {mode === "offline" && (
        <div className="route-offline" data-route-mode="offline">
          <Note tone="bad">{r.offline(computer.name)}</Note>
          <p>{r.lastKnown(route === null ? r.unset : r.kind[route.kind])}</p>
          {route !== null && props.viewer === "member" && <p>{memberStatementOf(r, route.kind, computer.name)}</p>}
        </div>
      )}
      {mode === "member" && <MemberPage computer={computer} route={route} managerNames={props.managerNames} />}
      {mode === "manager" && probe !== undefined && probe.reachable && (
        <ManagerPage computer={computer} probe={probe} route={route} onSaved={props.onSaved} askRef={parts} />
      )}
      <AskOrbitaRow />
    </section>
  );
}

function MemberPage(props: { computer: CloudComputer; route: CloudRoute | null; managerNames: string }) {
  const r = useT().cloud.route;
  const { computer, route } = props;
  return (
    <div className="route-member" data-route-mode="member" data-route={route?.kind ?? "unset"}>
      <p className="route-statement">{route === null ? r.unsetMember : memberStatementOf(r, route.kind, computer.name)}</p>
      {route?.kind === "tailscale" && <TailscaleSteps computer={computer.name} address={route.address} copyAll={false} theirs={false} />}
      {props.managerNames !== "" && <p className="cloud-secondary">{r.memberTell(props.managerNames)}</p>}
    </div>
  );
}

type Saving = { state: "idle" } | { state: "busy" } | { state: "saved"; kind: CloudRouteKind } | { state: "failed"; text: string };

function ManagerPage(props: {
  askRef: React.RefObject<AskRouteParts>;
  computer: CloudComputer;
  probe: Extract<CloudProbe, { reachable: true }>;
  route: CloudRoute | null;
  onSaved: (settings: CloudSettings, route: CloudRoute) => void;
}) {
  const t = useT();
  const r = t.cloud.route;
  const { computer, route } = props;
  const rows = managerRowsOf(route, computer.ssh);
  const [open, setOpen] = useState<CloudRouteKind | null>(rows.open);
  const [addresses, setAddresses] = useState<Record<"direct" | "tailscale", string>>({
    direct: route?.kind === "direct" ? route.address : computer.ssh,
    tailscale: route?.kind === "tailscale" ? route.address : computer.ssh,
  });
  const [saving, setSaving] = useState<Saving>({ state: "idle" });
  const { askRef } = props;
  useEffect(() => {
    askRef.current = { ...askRef.current, open, saveFailure: saving.state === "failed" ? saving.text : null };
  }, [askRef, open, saving]);
  const save = (kind: "direct" | "tailscale"): void => {
    const address = addresses[kind].trim();
    if (!parseSshAddress(address).ok) return;
    setSaving({ state: "busy" });
    api.remoteSetup
      .routeSet({ computerId: computer.id, route: { kind, address } })
      .then((result) => {
        if (result.ok) {
          setSaving({ state: "saved", kind });
          props.onSaved(result.settings, result.route);
        } else setSaving({ state: "failed", text: r.failed[result.failure](computer.name) });
      })
      .catch((cause: unknown) => setSaving({ state: "failed", text: cause instanceof Error ? cause.message : String(cause) }));
  };
  const pick = (kind: CloudRouteKind): void => {
    setOpen(kind);
    setSaving({ state: "idle" });
    if (kind !== "relay" && route?.kind !== kind) save(kind);
  };
  return (
    <div className="route-rows" role="radiogroup" aria-label={r.titleManager(computer.name)} data-route-mode="manager">
      {CLOUD_ROUTE_KINDS.map((kind) => (
        <div key={kind} className="route-row" data-route-row={kind} data-open={open === kind || undefined} data-saved={route?.kind === kind || undefined}>
          <label className="route-row-head">
            <input type="radio" name={`route-${computer.id}`} checked={open === kind} onChange={() => pick(kind)} />
            <span className="route-row-text">
              <span className="route-row-name">
                <span className="cloud-title">{r.kind[kind]}</span>
                {rows.looks === kind && <span className="route-looks cloud-secondary">{r.looksLike}</span>}
              </span>
              <span className="route-row-desc cloud-secondary">{r.rowDesc[kind](computer.name)}</span>
            </span>
          </label>
          {open === kind && (
            <div className="route-row-body">
              {kind === "relay" ? (
                <RelaySteps computer={computer} probe={props.probe} route={route} onSaved={props.onSaved} askRef={askRef} />
              ) : (
                <>
                  <AddressField
                    value={addresses[kind]}
                    savedAddress={route?.kind === kind ? route.address : null}
                    saving={saving}
                    onChange={(value) => {
                      setAddresses((current) => ({ ...current, [kind]: value }));
                      setSaving({ state: "idle" });
                    }}
                    onSave={() => save(kind)}
                  />
                  {kind === "tailscale" && <TailscaleManager computer={computer.name} address={addresses.tailscale.trim()} />}
                </>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function AddressField(props: { value: string; savedAddress: string | null; saving: Saving; onChange: (value: string) => void; onSave: () => void }) {
  const t = useT();
  const r = t.cloud.route;
  const trimmed = props.value.trim();
  const valid = parseSshAddress(trimmed).ok;
  const changed = props.savedAddress !== null && trimmed !== props.savedAddress;
  return (
    <label className="cloud-field">
      <span>{r.addressLabel}</span>
      <span className="cloud-field-row">
        <input
          className="pv-input route-address"
          value={props.value}
          spellCheck={false}
          aria-invalid={!valid || undefined}
          onChange={(event) => props.onChange(event.target.value)}
        />
        {changed && (
          <button type="button" className="pv-btn line" disabled={!valid || props.saving.state === "busy"} onClick={props.onSave}>
            {props.saving.state === "busy" && <Icon name="loader-circle" size={14} spin />}
            {r.saveAddress}
          </button>
        )}
      </span>
      {!valid && (
        <span className="cloud-field-hint" data-bad role="alert">
          {r.addressInvalid}
        </span>
      )}
      {props.saving.state === "busy" && !changed && (
        <span className="cloud-field-hint" role="status">
          {r.saving}
        </span>
      )}
      {props.saving.state === "saved" && (
        <Note tone="ok" role="status">
          {r.saved(r.kind[props.saving.kind])}
        </Note>
      )}
      {props.saving.state === "failed" && (
        <span className="cloud-field-hint" data-bad role="alert">
          {props.saving.text}
        </span>
      )}
    </label>
  );
}

function TailscaleManager(props: { computer: string; address: string }) {
  const r = useT().cloud.route;
  const parsed = parseSshAddress(props.address);
  const ipAddress = parsed.ok && looksTailscale(props.address) && !parsed.address.host.toLowerCase().endsWith(".ts.net");
  return (
    <div className="route-ts">
      {ipAddress && <p className="cloud-field-hint">{r.tsIpNote}</p>}
      <div className="route-sub">
        <span className="route-sub-title">{r.tsYouDo}</span>
        <ol className="route-list">
          <ListItem n={1}>
            <span>{r.tsShare}</span>
            <a className="pv-btn line route-link" href={TAILSCALE_CONSOLE} target="_blank" rel="noreferrer">
              <Icon name="external-link" size={14} strokeWidth={1.8} />
              {r.tsConsole}
            </a>
          </ListItem>
          <ListItem n={2}>
            <span>{r.tsSend}</span>
          </ListItem>
        </ol>
      </div>
      <div className="route-sub">
        <span className="route-sub-title">{r.tsTheirSteps}</span>
        <TailscaleSteps computer={props.computer} address={props.address} copyAll theirs />
      </div>
    </div>
  );
}

const EMPTY_DRAFT: CloudRelayDraft = { host: "", port: "", account: "", sshPort: "" };

type Auth = { state: "checking" } | CloudAuthMethods;
type Trial = { state: "idle" } | { state: "busy" } | { state: "done"; result: CloudRelayTestResult };

/** 只有第 1 步（密码登录关了）与第 5 步（连通了）会打勾 */
function RelaySteps(props: {
  askRef: React.RefObject<AskRouteParts>;
  computer: CloudComputer;
  probe: Extract<CloudProbe, { reachable: true }>;
  route: CloudRoute | null;
  onSaved: (settings: CloudSettings, route: CloudRoute) => void;
}) {
  const t = useT();
  const r = t.cloud.route;
  const { computer } = props;
  const [auth, setAuth] = useState<Auth>({ state: "checking" });
  const [draft, setDraft] = useState<CloudRelayDraft | null>(null);
  const [trial, setTrial] = useState<Trial>({ state: "idle" });
  /** 离开一格、离开这一页、试一次之前才存，不每敲一个字就写一次盘 */
  const unsaved = useRef<CloudRelayDraft | null>(null);
  const flush = (): Promise<unknown> => {
    const next = unsaved.current;
    if (next === null) return Promise.resolve();
    unsaved.current = null;
    return api.remoteSetup.relayDraftSave({ computerId: computer.id, draft: next }).catch(() => undefined);
  };
  useEffect(
    () => () => {
      void flush();
    },
    [computer.id],
  );

  const check = (): void => {
    setAuth({ state: "checking" });
    api.remoteSetup
      .authMethods(computer.id)
      .then(setAuth)
      .catch((cause: unknown) => setAuth({ state: "unknown", detail: cause instanceof Error ? cause.message : String(cause) }));
  };
  useEffect(check, [computer.id]);
  useEffect(() => {
    let live = true;
    api.remoteSetup
      .relayDrafts()
      .then((drafts) => {
        if (!live) return;
        const saved = props.route?.kind === "relay" ? props.route.relay : null;
        setDraft(drafts[computer.id] ?? (saved === null ? EMPTY_DRAFT : { host: saved.host, port: String(saved.port), account: saved.account, sshPort: "" }));
      })
      .catch(() => live && setDraft(EMPTY_DRAFT));
    return () => {
      live = false;
    };
  }, [computer.id]);

  const { askRef } = props;
  useEffect(() => {
    if (draft === null) return;
    const fields = relayFieldsOf(draft);
    askRef.current = {
      ...askRef.current,
      relay: { auth, host: draft.host, port: draft.port, account: draft.account, sshPort: draft.sshPort ?? "", bad: fields.bad, trial },
    };
  }, [askRef, auth, draft, trial]);
  useEffect(
    () => () => {
      askRef.current = { ...askRef.current, relay: null };
    },
    [askRef],
  );

  if (draft === null) return null;
  const edit = (key: keyof CloudRelayDraft, value: string): void => {
    const next = { ...draft, [key]: value };
    setDraft(next);
    setTrial({ state: "idle" });
    unsaved.current = next;
  };
  const fields = relayFieldsOf(draft);
  const relay = fields.relay;
  const sshdPort = sshdPortOf(computer.ssh);
  const tunnel = relay === null || fields.sshPort === null ? null : relayTunnelCommand(relay, fields.sshPort, sshdPort);
  const tunnelFull = relay === null || fields.sshPort === null ? null : relayTunnelFull(relay, fields.sshPort, sshdPort, props.probe.os);
  const passwordOn = auth.state === "on";
  const matched = (trial.state === "done" && trial.result.outcome === "match") || (trial.state === "idle" && props.route?.kind === "relay" && relay !== null && sameRelay(props.route, relay));
  const runOn = { icon: "server" as const, label: r.runOn(computer.name) };
  const tryOnce = (): void => {
    if (relay === null || passwordOn) return;
    setTrial({ state: "busy" });
    void flush()
      .then(() => api.remoteSetup.relayTest({ computerId: computer.id, relay }))
      .then((result) => {
        setTrial({ state: "done", result });
        if (result.outcome === "match") props.onSaved(result.settings, result.route);
        if (result.outcome === "password-on") check();
      })
      .catch((cause: unknown) => setTrial({ state: "done", result: { outcome: "failed", detail: cause instanceof Error ? cause.message : String(cause) } }));
  };
  const command = authCheckCommand(computer.ssh);
  const off = passwordOffCommands();

  return (
    <ol className="join-steps route-steps">
      <RelayStep n={1} done={auth.state === "off"} title={r.relayStep.password(computer.name)} id="password">
        <p>{r.passwordWhy}</p>
        {auth.state === "checking" && (
          <Note tone="wait" quiet role="status">
            {r.checking}
          </Note>
        )}
        {auth.state === "off" && (
          <div data-auth="off">
            <Note tone="ok" role="status">
              {r.passwordOff(computer.name)}
            </Note>
          </div>
        )}
        {auth.state === "on" && (
          <div className="route-auth" data-auth="on">
            <Note tone="warn">{r.passwordOn(computer.name)}</Note>
            <span className="cloud-field-hint">{r.passwordWrite}</span>
            <CopyBox text={off.write} where={runOn} />
            <span className="cloud-field-hint">{r.passwordReload}</span>
            <CopyBox text={off.reload} where={runOn} />
          </div>
        )}
        {auth.state === "unknown" && (
          <div className="route-auth" data-auth="unknown">
            <p>{r.passwordUnknown(computer.name)}</p>
            {auth.detail !== "" && <pre className="cloud-detail cloud-mono">{auth.detail}</pre>}
            {command !== null && (
              <>
                <span className="cloud-field-hint">{r.passwordByHand}</span>
                <CopyBox text={command} where={{ icon: "monitor", label: r.runHere }} />
              </>
            )}
          </div>
        )}
        {auth.state !== "checking" && auth.state !== "off" && (
          <span className="cloud-actions">
            <button type="button" className="pv-btn line" onClick={check}>
              <Icon name="refresh-cw" size={14} strokeWidth={1.8} />
              {r.recheck}
            </button>
          </span>
        )}
      </RelayStep>
      <RelayStep n={2} done={false} title={relayAskTitle(r)} id="ask">
        <p>{r.askHint}</p>
        <CopyButton text={relayOwnerMessage(r, draft)} label={r.copyAsk} />
        <div className="route-fields">
          {RELAY_FIELDS.map((key) => (
            <label key={key} className="cloud-field" data-field={key}>
              <span>{r.field[key]}</span>
              <input
                className="pv-input"
                value={draft[key] ?? ""}
                spellCheck={false}
                inputMode={key === "port" || key === "sshPort" ? "numeric" : undefined}
                placeholder={r.fieldPlaceholder[key]}
                aria-invalid={fields.bad[key] || undefined}
                onChange={(event) => edit(key, event.target.value)}
                onBlur={() => void flush()}
              />
              {fields.bad[key] && (
                <span className="cloud-field-hint" data-bad role="alert">
                  {r.fieldBad[key]}
                </span>
              )}
            </label>
          ))}
        </div>
      </RelayStep>
      <RelayStep n={3} done={false} title={r.relayStep.key} id="key">
        {tunnel === null ? (
          <p className="cloud-field-hint">{r.needFields}</p>
        ) : (
          <>
            <p>{r.keyHint(computer.name)}</p>
            <CopyBox text={relayKeyCommand()} where={runOn} />
          </>
        )}
      </RelayStep>
      <RelayStep n={4} done={false} title={r.relayStep.tunnel} id="tunnel">
        {tunnel === null || tunnelFull === null ? (
          <p className="cloud-field-hint">{r.needFields}</p>
        ) : (
          <>
            <p>{props.probe.os === "linux" ? r.tunnelLinux(computer.name) : r.tunnelOther(computer.name)}</p>
            <CopyBox text={tunnelFull} preview={tunnelFull === tunnel ? undefined : tunnel} where={runOn} />
          </>
        )}
      </RelayStep>
      <RelayStep n={5} done={matched} title={r.relayStep.test} id="test">
        <span className="cloud-actions">
          <button type="button" className="pv-btn accent" disabled={relay === null || passwordOn || trial.state === "busy"} onClick={tryOnce}>
            {trial.state === "busy" && <Icon name="loader-circle" size={14} spin />}
            {trial.state === "busy" ? r.trying : r.tryOnce}
          </button>
        </span>
        {relay === null && <p className="cloud-field-hint">{r.needFields}</p>}
        {relay !== null && passwordOn && <p className="cloud-field-hint">{r.tryBlocked}</p>}
        {trial.state === "idle" && matched && props.route !== null && <p className="cloud-field-hint">{r.relaySaved(props.route.address)}</p>}
        {trial.state === "done" && <TrialLine result={trial.result} computer={computer.name} host={relay?.host ?? draft.host.trim()} r={r} />}
      </RelayStep>
    </ol>
  );
}

function sameRelay(route: Extract<CloudRoute, { kind: "relay" }>, relay: { host: string; port: number; account: string }): boolean {
  return route.relay.host === relay.host && route.relay.port === relay.port && route.relay.account === relay.account;
}

function RelayStep(props: { n: number; done: boolean; title: string; id: string; children: ReactNode }) {
  return (
    <li className="join-step" data-state={props.done ? "done" : "current"} data-relay-step={props.id}>
      <span className="join-step-mark cloud-secondary" aria-hidden="true">
        {props.done ? <Icon name="check" size={13} strokeWidth={2} /> : String(props.n)}
      </span>
      <div className="join-step-body">
        <div className="join-step-title cloud-title">{props.title}</div>
        <div className="join-step-content">{props.children}</div>
      </div>
    </li>
  );
}

function TrialLine(props: { result: CloudRelayTestResult; computer: string; host: string; r: RouteMessages }) {
  const { result, r } = props;
  if (result.outcome === "match") {
    return (
      <div data-trial="match">
        <Note tone="ok" role="status">
          {r.result.match(props.computer, result.route.address)}
        </Note>
      </div>
    );
  }
  const text =
    result.outcome === "mismatch"
      ? r.result.mismatch(props.computer)
      : result.outcome === "not-found"
        ? r.result["not-found"](props.host)
        : result.outcome === "no-fingerprints"
          ? r.result["no-fingerprints"](props.computer)
          : result.outcome === "password-on"
            ? r.tryBlocked
            : r.result[result.outcome];
  const detail = result.outcome === "failed" || result.outcome === "save-failed" ? result.detail : "";
  return (
    <div className="route-trial" role="alert" data-trial={result.outcome}>
      <Note tone="bad">{text}</Note>
      {detail !== "" && <pre className="cloud-detail cloud-mono">{detail}</pre>}
    </div>
  );
}
