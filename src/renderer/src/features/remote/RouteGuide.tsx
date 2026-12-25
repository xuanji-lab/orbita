/** 中转站那条线路要先从中转站读到主机钥匙、和这台记着的对上了才加；Tailscale 几步给加入的人看。 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LinesView } from "@shared/remote-line";
import "./join.css";
import "./route.css";
import { type CloudAuthMethods, type CloudComputer, type CloudProbe, type CloudRelayDraft } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { CopyBox, Note } from "./SetupGuide.tsx";
import { copyText } from "./setup-guide.ts";
import {
  authCheckCommand,
  passwordOffCommands,
  RELAY_FIELDS,
  relayAskTitle,
  relayFieldsOf,
  relayKeyCommand,
  relayOwnerMessage,
  relayTunnelCommand,
  relayTunnelFull,
  sshdPortOf,
  tailscalePingCommand,
  tailscaleStepsText,
} from "./route-guide.ts";
import { lineEditText, relayTrialOf, type RelayTrial } from "./lines-panel.ts";

type RouteMessages = Messages["cloud"]["route"];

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

const EMPTY_DRAFT: CloudRelayDraft = { host: "", port: "", account: "", sshPort: "" };

type Auth = { state: "checking" } | CloudAuthMethods;
type Trial = { state: "idle" } | { state: "busy" } | { state: "done"; result: RelayTrial };

/**
 * 管理员加一条中转站线路：第 1 步（密码登录关了）与第 5 步（对上了主机钥匙、加上了）会打勾。
 * 加的时候主进程先从中转站那个端口读主机钥匙，和这台记着的对上了才存（lineAdd）
 */
export function RelayLineSteps(props: {
  computer: CloudComputer;
  probe: Extract<CloudProbe, { reachable: true }>;
  onAdded: (view: LinesView) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const r = t.cloud.route;
  const words = t.cloud.lines;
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
        setDraft(drafts[computer.id] ?? EMPTY_DRAFT);
      })
      .catch(() => live && setDraft(EMPTY_DRAFT));
    return () => {
      live = false;
    };
  }, [computer.id]);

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
  const matched = trial.state === "done" && trial.result.outcome === "match";
  const runOn = { icon: "server" as const, label: r.runOn(computer.name) };
  const tryOnce = (): void => {
    if (relay === null || passwordOn) return;
    setTrial({ state: "busy" });
    void flush()
      .then(() => api.remoteSetup.lineAdd({ computerId: computer.id, line: { kind: "relay", relay } }))
      .then((result) => {
        const outcome = relayTrialOf(result);
        setTrial({ state: "done", result: outcome });
        if (result.ok) props.onAdded(result.view);
        if (outcome.outcome === "password-on") check();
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
          <button type="button" className="pv-btn line" disabled={relay === null || passwordOn || trial.state === "busy"} onClick={tryOnce}>
            {trial.state === "busy" && <Icon name="loader-circle" size={14} spin />}
            {trial.state === "busy" ? words.adding : words.relayConfirm}
          </button>
          <button type="button" className="pv-btn line" onClick={props.onCancel}>
            {words.cancel}
          </button>
        </span>
        {relay === null && <p className="cloud-field-hint">{r.needFields}</p>}
        {relay !== null && passwordOn && <p className="cloud-field-hint">{r.tryBlocked}</p>}
        {trial.state === "done" && <TrialLine result={trial.result} computer={computer.name} host={relay?.host ?? draft.host.trim()} r={r} words={words} />}
      </RelayStep>
    </ol>
  );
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

function TrialLine(props: { result: RelayTrial; computer: string; host: string; r: RouteMessages; words: Messages["cloud"]["lines"] }) {
  const { result, r } = props;
  if (result.outcome === "match") {
    return (
      <div data-trial="match">
        <Note tone="ok" role="status">
          {r.result.match(props.computer, result.address)}
        </Note>
      </div>
    );
  }
  if (result.outcome === "line") {
    return (
      <div className="route-trial" role="alert" data-trial={result.failure}>
        <Note tone="bad">{lineEditText(result.failure, props.computer, r, props.words)}</Note>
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
