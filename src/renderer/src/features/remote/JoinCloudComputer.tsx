/**
 * 四步从一开始就都摆着，哪一步是「现在」由 join-flow.ts 定。起好名字才真正加上；找到之后就记下这一条（重启也在），中途离开从列表里「继续」接着走。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { CloudHostKeyRecorded, CloudIdentityChoice, CloudNameResult, CloudPendingAddition, CloudPerson, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { PERSON_NAME_MAX, personNameProblem } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import "./join.css";
import { HostKeyMismatch, LocalKeyPanel, Unreachable, Waiting } from "./ConnectHelp.tsx";
import { readInvitation, type InvitationRead } from "./invitation.ts";
import {
  applyProbe,
  currentStep,
  displayNameFor,
  headingOf,
  newlyDone,
  pendingRecordOf,
  recordedCheckFor,
  recheckDelayMs,
  resumeProgress,
  startProgress,
  stepLine,
  stepState,
  STEPS,
  trustedHost,
  type JoinProgress,
  type JoinResume,
  type JoinTarget,
  type StepId,
} from "./join-flow.ts";
import { AddressHint, useLocalKey } from "./SetupGuide.tsx";
import { connectStepOf, existingComputerOf, type HostKeyConfirmed } from "./setup-guide.ts";
import { joinRouteSentenceOf } from "./route-guide.ts";
import { TailscaleSteps } from "./RouteGuide.tsx";

type Reachable = Extract<CloudProbe, { reachable: true }>;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function JoinCloudComputer(props: {
  settings: CloudSettings;
  /** 从教程「也在这台电脑上添加」带回来的地址 */
  initialSsh: string;
  resume: JoinResume | null;
  onBack: () => void;
  onPrepare: () => void;
  onPending: (list: CloudPendingAddition[]) => void;
  onDone: (settings: CloudSettings) => void;
}) {
  const t = useT();
  const m = t.cloud.join;
  const [text, setText] = useState(props.initialSsh);
  const read = useMemo(() => readInvitation(text), [text]);
  const [progress, setProgress] = useState<JoinProgress>(() => (props.resume === null ? startProgress() : resumeProgress(props.resume)));
  const progressRef = useRef(progress);
  /** 人在等的那一次探测；第 3 步自己再看的那几次不算 */
  const [busy, setBusy] = useState(false);
  /** 结果那一块按它重建：同一种结果再来一次也是新的一屏 */
  const [attempt, setAttempt] = useState(0);
  /** 记下了、ssh 还是报第一次连时，据此说「记下了，ssh 还是不认」 */
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const [announce, setAnnounce] = useState("");
  const names = props.settings.computers.map((computer) => computer.name);
  const current = currentStep(progress);
  const { onPending } = props;

  const update = (next: JoinProgress): void => {
    const before = progressRef.current;
    progressRef.current = next;
    setProgress(next);
    const ticked = newlyDone(before, next);
    if (ticked.length > 0) setAnnounce(ticked.map((step) => m.ticked(m.step[step], stepLine(next, step, m) ?? "")).join(" "));
    const record = pendingRecordOf(next);
    if (record !== null && JSON.stringify(record) !== JSON.stringify(pendingRecordOf(before))) {
      api.remoteSetup.pendingSave(record).then(onPending).catch(() => undefined);
    }
  };

  const probeOnce = (target: JoinTarget, quiet: boolean): Promise<CloudProbe> =>
    api.remoteSetup.probe(
      target.computerId !== null
        ? { id: target.computerId, automatic: quiet }
        : { draft: { name: target.name, ssh: target.ssh, claudeConfigDir: null }, automatic: quiet },
    );

  const run = (target: JoinTarget, asCandidate: boolean): void => {
    setBusy(true);
    probeOnce(target, false)
      .then(async (probe) => {
        const candidate = asCandidate ? target : undefined;
        // 问不成就当读不出，照旧算以前确认过
        const check = recordedCheckFor(progressRef.current, probe, candidate);
        const recorded =
          check === null
            ? undefined
            : await api.remoteSetup.hostKeyRecorded({ ssh: check.ssh, expected: check.fingerprints }).catch((cause: unknown): CloudHostKeyRecorded => ({ kind: "unknown", detail: errorText(cause) }));
        update(applyProbe(progressRef.current, probe, { candidate, recorded }));
      })
      .catch((cause: unknown) => update({ ...progressRef.current, outcome: { reachable: false, reason: "unknown", detail: errorText(cause) } }))
      .finally(() => {
        setBusy(false);
        setAttempt((n) => n + 1);
      });
  };

  const understood = read.kind === "ok" ? read : null;
  const existing = understood === null ? undefined : existingComputerOf(props.settings.computers, understood.ssh);
  const connect = (): void => {
    if (understood === null || busy || existing !== undefined) return;
    setConfirmed(null);
    progressRef.current = startProgress();
    run(
      {
        ssh: understood.ssh,
        name: displayNameFor(understood.name, understood.ssh, names),
        fingerprints: understood.fingerprints,
        invited: understood.source === "invitation" || understood.source === "legacy",
        computerId: null,
      },
      true,
    );
  };
  const retry = (): void => {
    const target = progressRef.current.target;
    if (target === null) connect();
    else run(target, false);
  };
  const repaste = (): void => {
    // 对不上的邀请不再记着，等新的一份贴进来、找到了再记
    const abandoned = progressRef.current.target;
    if (abandoned !== null && abandoned.computerId === null) {
      api.remoteSetup.pendingForget({ ssh: abandoned.ssh }).then(onPending).catch(() => undefined);
    }
    setText("");
    setConfirmed(null);
    update(startProgress());
  };

  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const target = progressRef.current.target;
    if (target !== null) run(target, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 没连到的那几次不显示（applyProbe quiet）
  const admitSince = useRef<number | null>(null);
  const [tick, setTick] = useState(0);
  const waitingTarget = current === "admit" ? progress.target : null;
  useEffect(() => {
    if (waitingTarget === null) {
      admitSince.current = null;
      return;
    }
    if (busy) return;
    const since = admitSince.current ?? Date.now();
    admitSince.current = since;
    let live = true;
    const timer = setTimeout(() => {
      probeOnce(waitingTarget, true)
        .then((probe) => {
          if (live) update(applyProbe(progressRef.current, probe, { quiet: true }));
        })
        .catch(() => undefined)
        .finally(() => {
          if (live) setTick((n) => n + 1);
        });
    }, recheckDelayMs(Date.now() - since));
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // update / probeOnce 每次渲染都是新的，按它们触发会一直重排
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingTarget, busy, tick]);

  // 主控件常常晚一点才出来（读完指纹、读完公钥，是子组件自己的状态），所以盯着这一步的内容，出来了再挪过去；
  // 第一次打开时框自己 autoFocus
  const listRef = useRef<HTMLOListElement>(null);
  const lastFocused = useRef<StepId | null>(props.resume === null ? "find" : null);
  useEffect(() => {
    if (lastFocused.current === current) return;
    const body = listRef.current?.querySelector(`[data-join-step="${current}"]`);
    if (body === null || body === undefined) return;
    // 安静的次要动作（notice-exit：再看一次、看原话）不算主控件
    const focusMain = (): boolean => {
      const main = body.querySelector<HTMLElement>("[data-focus], textarea, input, button:not([disabled]):not(.notice-exit)");
      if (main === null) return false;
      lastFocused.current = current;
      main.focus();
      return true;
    };
    if (focusMain()) return;
    // 人自己挪进这一步了就不抢
    if (!body.contains(document.activeElement)) body.querySelector<HTMLElement>(".join-step-title")?.focus();
    const observer = new MutationObserver(() => {
      if (body.contains(document.activeElement) && !document.activeElement?.classList.contains("join-step-title")) return observer.disconnect();
      if (focusMain()) observer.disconnect();
    });
    observer.observe(body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    return () => observer.disconnect();
  }, [current]);

  const target = progress.target;
  const outcome = progress.outcome;
  const content = (step: StepId): React.ReactNode => {
    if (step === "find") {
      return (
        <FindStep
          text={text}
          read={read}
          existing={existing?.name ?? null}
          busy={busy}
          outcome={target === null ? outcome : null}
          attempt={attempt}
          onText={(next) => {
            setText(next);
            if (!busy && progressRef.current.outcome !== null) update(startProgress());
          }}
          onConnect={connect}
        />
      );
    }
    if (target === null) return null;
    // 有了结果再探时，那一步的内容留着，不整块闪成「正在检查」
    if (busy && outcome === null) return <Waiting label={t.cloud.checking} />;
    if (step === "verify") {
      if (progress.mismatch !== null) return <HostKeyMismatch key={attempt} detail={progress.mismatch} onRepaste={repaste} />;
      if (outcome === null || outcome.reachable) return <Waiting label={t.cloud.checking} />;
      return (
        <Unreachable
          key={attempt}
          reason={outcome.reason}
          detail={outcome.detail}
          ssh={target.ssh}
          onRetry={retry}
          busy={busy}
          confirmed={confirmed}
          onConfirmed={(recheck) => {
            setConfirmed({ ssh: target.ssh, recheck });
            update(trustedHost(progressRef.current, target.fingerprints.length > 0 ? "invitation" : "manual"));
            run(target, false);
          }}
          expected={target.fingerprints}
          onRepaste={repaste}
        />
      );
    }
    if (step === "admit") {
      return (
        <>
          <AdmitStep target={target} busy={busy} onCheck={retry} />
          {outcome !== null && !outcome.reachable && outcome.reason !== "no-key" && (
            <Unreachable key={attempt} reason={outcome.reason} detail={outcome.detail} ssh={target.ssh} onRetry={retry} busy={busy} confirmed={confirmed} onConfirmed={() => retry()} />
          )}
        </>
      );
    }
    if (outcome === null) return <Waiting label={t.cloud.checking} />;
    if (!outcome.reachable) {
      return <Unreachable key={attempt} reason={outcome.reason} detail={outcome.detail} ssh={target.ssh} onRetry={retry} busy={busy} confirmed={confirmed} onConfirmed={() => retry()} />;
    }
    return (
      <NameStep
        key={attempt}
        target={target}
        probe={outcome}
        suggestion={props.settings.computers.find((computer) => computer.me !== null)?.me?.name ?? ""}
        busy={busy}
        onRetry={retry}
        onDone={props.onDone}
      />
    );
  };

  return (
    <section className="join" aria-labelledby="join-title">
      <button type="button" className="notice-exit join-back" onClick={props.onBack}>
        <Icon name="arrow-left" size={13} strokeWidth={1.8} />
        {m.back}
      </button>
      <h2 className="join-title" id="join-title">
        {headingOf(progress, understood?.name ?? null, m, t.cloud.add)}
      </h2>
      <ol className="join-steps" ref={listRef}>
        {STEPS.map((step, index) => {
          const state = stepState(progress, step);
          const line = stepLine(progress, step, m);
          return (
            <li key={step} className="join-step" data-state={state} data-join-step={step} aria-current={state === "current" ? "step" : undefined}>
              <span className="join-step-mark" aria-hidden="true">
                {state === "done" ? <Icon name="check" size={13} strokeWidth={2} /> : String(index + 1)}
              </span>
              <div className="join-step-body">
                <div className="join-step-title" tabIndex={-1}>
                  {m.step[step]}
                </div>
                {line !== null && <p className="join-step-line">{line}</p>}
                {state === "current" && <div className="join-step-content">{content(step)}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="join-live" aria-live="polite">
        {announce}
      </p>
      <div className="join-foot">
        <button type="button" className="notice-exit cloud-prepare" onClick={props.onPrepare}>
          <Icon name="circle-help" size={12} strokeWidth={1.8} />
          {t.cloud.connect.prepareLink}
        </button>
      </div>
    </section>
  );
}

function FindStep(props: {
  text: string;
  read: InvitationRead;
  existing: string | null;
  busy: boolean;
  /** 还没找到时最近一次的结果 */
  outcome: CloudProbe | null;
  attempt: number;
  onText: (text: string) => void;
  onConnect: () => void;
}) {
  const t = useT();
  const m = t.cloud.join;
  const { read } = props;
  const ok = read.kind === "ok" ? read : null;
  // 只是一个地址、框里就是它：不重复说一遍
  const plain = ok !== null && ok.source === "address" && props.text.trim() === ok.ssh;
  const canConnect = ok !== null && props.existing === null && !props.busy;
  return (
    <div className="join-find">
      <textarea
        className="pv-input cloud-mono join-paste"
        value={props.text}
        rows={4}
        autoFocus
        spellCheck={false}
        aria-label={m.pasteLabel}
        placeholder={m.pastePlaceholder}
        aria-invalid={read.kind === "address-problem" || read.kind === "two-addresses" || read.kind === "no-address" ? true : undefined}
        onChange={(event) => props.onText(event.target.value)}
        onKeyDown={(event) => {
          if (!isFieldSubmitKey(event, "enter")) return;
          event.preventDefault();
          props.onConnect();
        }}
      />
      <div className="join-understood" role="status">
        {ok !== null && !plain && (
          <span className="join-understood-what" data-understood={ok.source}>
            {m.understood(ok.name === null ? ok.ssh : `${ok.name} · ${ok.ssh}`)}
          </span>
        )}
        {ok !== null && (ok.source === "invitation" || ok.source === "legacy") && (
          <span className="cloud-field-hint">
            {ok.fingerprints.length > 0 ? m.understoodFingerprints(ok.fingerprints.length, ok.name) : ok.unreadableFingerprints ? m.understoodUnreadable : m.understoodNoFingerprint}
          </span>
        )}
        {read.kind === "address-problem" && <AddressHint problem={read.problem} invalid={t.cloud.sshInvalid} />}
        {read.kind === "no-address" && (
          <span className="cloud-field-hint" data-bad>
            {m.noAddress}
          </span>
        )}
        {read.kind === "two-addresses" && (
          <span className="cloud-field-hint" data-bad>
            {m.twoAddresses(read.addresses[0] ?? "", read.addresses[1] ?? "")}
          </span>
        )}
        {props.existing !== null && <span className="cloud-field-hint">{t.cloud.connect.already(props.existing)}</span>}
      </div>
      <span className="join-actions">
        <button type="button" className="pv-btn accent" disabled={!canConnect} onClick={props.onConnect}>
          {props.busy && <Icon name="loader-circle" size={13} spin />}
          {t.cloud.connect.connect}
        </button>
      </span>
      {props.busy && <Waiting label={t.cloud.checking} />}
      {!props.busy && props.outcome !== null && !props.outcome.reachable && ok !== null && (
        <Unreachable
          key={props.attempt}
          reason={props.outcome.reason}
          detail={props.outcome.detail}
          ssh={ok.ssh}
          onRetry={props.onConnect}
          confirmed={null}
          onConfirmed={() => props.onConnect()}
          routeNote={<JoinRouteNote read={ok} />}
        />
      )}
    </div>
  );
}

function JoinRouteNote(props: { read: Extract<InvitationRead, { kind: "ok" }> }) {
  const r = useT().cloud.route;
  const { read } = props;
  const computer = read.name ?? read.ssh;
  const sentence = joinRouteSentenceOf(r, read.route, computer);
  if (sentence === null) return null;
  return (
    <div className="route-join-note" data-route={read.route}>
      <p>{sentence}</p>
      {read.route === "tailscale" && <TailscaleSteps computer={computer} address={read.ssh} copyAll={false} theirs={false} inAddFlow />}
    </div>
  );
}

/** 正常的一步，不是出错 */
function AdmitStep(props: { target: JoinTarget; busy: boolean; onCheck: () => void }) {
  const t = useT();
  const m = t.cloud.join;
  const [local, , setKey] = useLocalKey();
  return (
    <div className="join-admit" data-step="key">
      <p className="join-text">{m.keyNotYet(props.target.ssh)}</p>
      <LocalKeyPanel local={local} onGenerated={setKey} labelOf={m.yourKey} note={m.sendKey(props.target.invited, props.target.name)} />
      <p className="join-waiting" role="status">
        <Icon name="loader-circle" size={12} spin />
        <span>{m.waiting}</span>
        <button type="button" className="notice-exit join-check" disabled={props.busy} onClick={props.onCheck}>
          {m.checkNow}
        </button>
      </p>
    </div>
  );
}

/** 新加的起好名字才写进本机配置（addNamed）；旧版存下的那台照旧 setName / adopt */
function NameStep(props: { target: JoinTarget; probe: Reachable; suggestion: string; busy: boolean; onRetry: () => void; onDone: (settings: CloudSettings) => void }) {
  const t = useT();
  const m = t.cloud.join;
  const c = t.cloud.connect;
  const { target, probe } = props;
  // 本机配置被清过时，互联电脑上记着的我的名字优先于我在别的互联电脑上的名字
  const [name, setName] = useState(props.probe.me?.name ?? props.suggestion);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [adoptOpen, setAdoptOpen] = useState(false);
  const [adopting, setAdopting] = useState<CloudPerson | null>(null);
  const step = connectStepOf(probe);
  if (step.kind === "python3") {
    return (
      <div className="cloud-unreach" role="alert" data-step="python3">
        <p className="cloud-unreach-why">
          <Icon name="triangle-alert" size={12} strokeWidth={1.8} />
          <span>{step.mac ? c.python3Mac(target.name) : c.python3(target.name)}</span>
        </p>
        <button type="button" className="pv-btn sm cloud-key-again" disabled={props.busy} onClick={props.onRetry}>
          <Icon name={props.busy ? "loader-circle" : "refresh-cw"} size={12} strokeWidth={1.8} spin={props.busy} />
          {c.retry}
        </button>
      </div>
    );
  }
  const note = step.kind !== "ready" ? null : step.note === "claude" ? c.claude(target.name) : step.note === "login-expired" ? c.loginExpired(target.name) : step.note === "login-unknown" ? (probe.os === "macos" ? t.cloud.loginUnknownKeychain(target.name) : t.cloud.loginUnknown) : null;
  const nameProblem = personNameProblem(name);
  const valid = nameProblem === null;
  const hint =
    problem ??
    (nameProblem === "too-long"
      ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
      : nameProblem === "bad-char" || nameProblem === "invisible"
        ? t.cloud.identityNameProblem[nameProblem]
        : null);
  const others = probe.people.filter((person) => person.id !== probe.me?.id);
  const submit = (identity: CloudIdentityChoice, attempted: string): void => {
    if (saving) return;
    setSaving(true);
    setProblem(null);
    const id = target.computerId;
    const result: Promise<CloudNameResult> =
      id !== null
        ? "name" in identity
          ? api.remoteSetup.setName({ computerId: id, name: identity.name })
          : api.remoteSetup.adopt({ computerId: id, personId: identity.personId })
        : api.remoteSetup.addNamed({ draft: { name: target.name, ssh: target.ssh, claudeConfigDir: null }, identity });
    result
      .then((outcome) => {
        if (outcome.ok) {
          props.onDone(outcome.settings);
          return;
        }
        setSaving(false);
        if (outcome.failure === "taken") {
          setProblem(
            others.length === 0 ? t.cloud.identityTaken(attempted, target.name) : `${t.cloud.identityTaken(attempted, target.name)} ${t.cloud.identityTakenAdopt}`,
          );
          if (others.length > 0) setAdoptOpen(true);
        } else setProblem(t.cloud.identityFailed[outcome.failure](target.name));
      })
      .catch((cause: unknown) => {
        setSaving(false);
        setProblem(errorText(cause));
      });
  };
  const save = (): void => {
    if (!valid) return;
    const trimmed = name.trim();
    submit({ name: trimmed }, trimmed);
  };
  return (
    <div className="join-name">
      <p className="join-text">{t.cloud.identityIntro(target.name)}</p>
      {note !== null && (
        <p className="cloud-connect-note" role="status">
          <Icon name="info" size={12} strokeWidth={1.8} />
          <span>{note}</span>
        </p>
      )}
      <label className="cloud-field">
        <span>{t.cloud.identityLabel}</span>
        <span className="cloud-field-row">
          <input
            className="pv-input cloud-me-input"
            data-focus
            value={name}
            placeholder={t.cloud.identityPlaceholder}
            aria-invalid={hint !== null ? true : undefined}
            onChange={(event) => {
              setName(event.target.value);
              setProblem(null);
            }}
            onKeyDown={(event) => {
              if (isFieldSubmitKey(event, "enter")) save();
            }}
          />
          <button type="button" className="pv-btn accent" disabled={!valid || saving} onClick={save}>
            {saving && <Icon name="loader-circle" size={13} spin />}
            {t.cloud.identitySave}
          </button>
        </span>
        {hint !== null && (
          <span className="cloud-field-hint" data-bad role="alert">
            {hint}
          </span>
        )}
      </label>
      {others.length > 0 && (
        <div className="join-adopt">
          <button type="button" className="notice-exit join-adopt-toggle" aria-expanded={adoptOpen} onClick={() => setAdoptOpen((open) => !open)}>
            {m.adoptToggle}
            <Icon name={adoptOpen ? "chevron-up" : "chevron-down"} size={12} strokeWidth={1.8} />
          </button>
          {adoptOpen && (
            <div className="cloud-field">
              <span className="cloud-field-hint">{t.cloud.adoptIntro(target.name)}</span>
              <div className="cloud-people">
                {others.map((person) => (
                  <button key={person.id} type="button" className="pv-btn sm" disabled={saving} aria-pressed={adopting?.id === person.id} onClick={() => setAdopting(person)}>
                    <Icon name="user" size={12} strokeWidth={1.8} />
                    {person.name}
                  </button>
                ))}
              </div>
              {adopting !== null && (
                <div className="cloud-adopt-confirm" role="alert">
                  <span>{t.cloud.adoptAsk(adopting.name, target.name)}</span>
                  <span className="cloud-field-hint">{t.cloud.adoptUndo(target.name)}</span>
                  <span className="cloud-confirm">
                    <button type="button" className="notice-exit" disabled={saving} onClick={() => submit({ personId: adopting.id }, adopting.name)}>
                      {t.cloud.adoptConfirm(adopting.name)}
                    </button>
                    <button type="button" className="notice-exit" disabled={saving} onClick={() => setAdopting(null)}>
                      {t.cloud.cancel}
                    </button>
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
