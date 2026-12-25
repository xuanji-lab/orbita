/**
 * 四步从一开始就都摆着，哪一步是「现在」由 join-flow.ts 定。起好名字才真正加上；找到之后就记下这一条（重启也在），中途离开从列表里「继续」接着走。
 * 贴进来的邀请带着邀请码时一贴就开始连，前三步收成一行：指纹按邀请自动核对，第 3 步由主进程拿临时钥匙登记本机的公钥，只剩起名字。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { CloudHostKeyRecorded, CloudIdentityChoice, CloudNameResult, CloudPendingAddition, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { PERSON_NAME_MAX, personNameProblem } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import "./join.css";
import { HostKeyMismatch, LocalKeyPanel, RetryButton, Unreachable, Waiting } from "./ConnectHelp.tsx";
import { readInvitation, type InvitationRead } from "./invitation.ts";
import {
  admitWaitingShown,
  applyProbe,
  inviteLineState,
  redeemDue,
  withoutInvite,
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
  nameFormOf,
  type JoinTarget,
  type NameFormView,
  type StepId,
} from "./join-flow.ts";
import { AddressHint, CopyBox, Note, useLocalKey } from "./SetupGuide.tsx";
import { agentSetupPrompt, connectStepOf, existingComputerOf, type HostKeyConfirmed } from "./setup-guide.ts";
import { joinRouteSentenceOf } from "./route-guide.ts";
import { TailscaleSteps } from "./RouteGuide.tsx";
import type { InviteEnd } from "./ask-orbita.ts";
import { useAskReport } from "./ask-orbita-report.ts";
import { AskOrbitaRow } from "./AskOrbitaRow.tsx";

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
  /** 这一次按邀请码走：前三步收成一行 */
  const [codeRun, setCodeRun] = useState(props.resume?.kind === "pending" && props.resume.addition.invite !== undefined);
  const codeRunRef = useRef(codeRun);
  const [redeeming, setRedeeming] = useState(false);
  const [inviteEnd, setInviteEnd] = useState<InviteEnd | null>(null);
  const setCode = (on: boolean): void => {
    codeRunRef.current = on;
    setCodeRun(on);
  };
  const names = props.settings.computers.map((computer) => computer.name);
  const current = currentStep(progress);
  const { onPending } = props;
  const nameProblem = useRef<string | null>(null);
  useAskReport(() => ({ page: "add", progress: progressRef.current, read, codeRun: codeRunRef.current, inviteEnd, nameProblem: nameProblem.current, line: null }));

  const update = (next: JoinProgress): void => {
    const before = progressRef.current;
    progressRef.current = next;
    setProgress(next);
    const ticked = newlyDone(before, next);
    if (codeRunRef.current) {
      if (ticked.includes("admit")) setAnnounce(m.inviteStepsDone);
    } else if (ticked.length > 0) setAnnounce(ticked.map((step) => m.ticked(m.step[step], stepLine(next, step, m) ?? "")).join(" "));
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
        if (redeemDue(progressRef.current)) {
          // 主进程按存下的那一条找码的到期时刻：先存好再登记，不和 update 里那次存赛跑
          const record = pendingRecordOf(progressRef.current);
          setRedeeming(true);
          await (record === null ? Promise.resolve() : api.remoteSetup.pendingSave(record).then(onPending).catch(() => undefined));
          redeem();
        }
      })
      .catch((cause: unknown) => update({ ...progressRef.current, outcome: { reachable: false, reason: "unknown", detail: errorText(cause) } }))
      .finally(() => {
        setBusy(false);
        setAttempt((n) => n + 1);
      });
  };

  /** 登记成了再探一次（这回本机的钥匙能进去了）；用过了 / 过期了 / 撤回了就停在这里，请人再要一份 */
  const redeem = (): void => {
    const target = progressRef.current.target;
    if (target === null) return;
    setRedeeming(true);
    setInviteEnd(null);
    api.remoteSetup
      .inviteRedeem({ ssh: target.ssh })
      .then((result) => {
        if (result.ok) {
          update(withoutInvite(progressRef.current));
          const next = progressRef.current.target;
          if (next !== null) run(next, false);
          return;
        }
        if (result.failure === "used" || result.failure === "expired" || result.failure === "withdrawn") {
          update(withoutInvite(progressRef.current));
          setInviteEnd(result.failure);
        } else if (result.failure === "no-code" || result.failure === "no-key") {
          // 码用不上了：照没有码的办法走第 3 步
          update(withoutInvite(progressRef.current));
          setCode(false);
        } else setInviteEnd(result.failure === "offline" ? "offline" : "failed");
      })
      .catch(() => setInviteEnd("failed"))
      .finally(() => setRedeeming(false));
  };

  const understood = read.kind === "ok" ? read : null;
  const existing = understood === null ? undefined : existingComputerOf(props.settings.computers, understood.ssh);
  const connectWith = (found: Extract<InvitationRead, { kind: "ok" }>): void => {
    if (busy || redeeming || existingComputerOf(props.settings.computers, found.ssh) !== undefined) return;
    setConfirmed(null);
    setInviteEnd(null);
    progressRef.current = startProgress();
    const target: JoinTarget = {
      ssh: found.ssh,
      name: displayNameFor(found.name, found.ssh, names),
      fingerprints: found.fingerprints,
      invited: found.source === "invitation" || found.source === "legacy",
      computerId: null,
    };
    if (found.code === undefined) {
      setCode(false);
      run(target, true);
      return;
    }
    setCode(true);
    setBusy(true);
    api.remoteSetup
      .inviteHold({ ssh: found.ssh, code: found.code })
      .then((held) => {
        if (!held.ok) setCode(false);
        run(held.ok ? { ...target, invite: { expiresAt: held.expiresAt } } : target, true);
      })
      .catch(() => {
        setCode(false);
        run(target, true);
      });
  };
  const connect = (): void => {
    if (understood !== null) connectWith(understood);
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
    setInviteEnd(null);
    setCode(false);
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
  // 拿着码的那一次由登记来定，不去一遍遍地探
  const waitingTarget = current === "admit" && progress.target?.invite === undefined ? progress.target : null;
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
    // 安静的次要动作（再看一次、看原话、显示指纹）不算主控件；有主按钮先挪到主按钮
    const focusMain = (): boolean => {
      const main =
        body.querySelector<HTMLElement>("[data-focus], textarea, input, .pv-btn.accent:not([disabled])") ??
        body.querySelector<HTMLElement>("button:not([disabled]):not(.notice-exit):not(.cloud-disclosure)");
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
            // 带码的整段贴进来就开始，不用再点「连接」
            const pasted = readInvitation(next);
            if (pasted.kind === "ok" && pasted.code !== undefined && !busy) connectWith(pasted);
          }}
          onConnect={connect}
          onPrepare={props.onPrepare}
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
          invited={target.invited}
          onRepaste={repaste}
        />
      );
    }
    if (step === "admit") {
      if (target.invite !== undefined) return null;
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
        problemRef={nameProblem}
        target={target}
        probe={outcome}
        suggestion={props.settings.computers.find((computer) => computer.me !== null)?.me?.name ?? ""}
        busy={busy}
        onRetry={retry}
        onDone={props.onDone}
      />
    );
  };

  const inviteContent = (): React.ReactNode => {
    if (inviteEnd === "used" || inviteEnd === "expired" || inviteEnd === "withdrawn") {
      return (
        <div className="join-invite-end" role="alert" data-invite-end={inviteEnd}>
          <Note tone="bad">{m.inviteGone[inviteEnd]}</Note>
          <button type="button" className="pv-btn line" onClick={repaste}>
            {m.repaste}
          </button>
        </div>
      );
    }
    if (inviteEnd === "offline" && target !== null) {
      return <Unreachable key={attempt} reason="timeout" detail="" ssh={target.ssh} onRetry={retry} busy={busy || redeeming} confirmed={null} onConfirmed={() => retry()} />;
    }
    if (inviteEnd === "failed") {
      return (
        <div className="join-invite-end" role="alert" data-invite-end="failed">
          <Note tone="bad">{m.inviteFailed}</Note>
          <RetryButton onRetry={retry} busy={busy || redeeming} />
        </div>
      );
    }
    // 前三步收成一行时，正在跑的那几下只有行首在转：不闪上一次的结果，也不闪手动发公钥那一块
    if (busy || redeeming) return null;
    if (target === null) return content("find");
    return content(current);
  };

  const inviteLine = (): React.ReactNode => {
    const state = inviteLineState(progress);
    const working = state === "current" && (busy || redeeming) && inviteEnd === null;
    const lineContent = state === "current" ? inviteContent() : null;
    return (
      <li className="join-step" data-state={state} data-join-step={state === "current" ? current : "invite"} data-invite-line={state} aria-current={state === "current" ? "step" : undefined}>
        <span className="join-step-mark cloud-secondary" aria-hidden="true">
          {state === "done" ? <Icon name="check" size={13} strokeWidth={2} /> : working ? <Icon name="loader-circle" size={13} spin /> : "1"}
        </span>
        <div className="join-step-body">
          <p className="join-step-title" tabIndex={-1}>
            {state === "done" ? m.inviteStepsDone : working ? m.inviteSteps : m.inviteStepsLabel}
          </p>
          {lineContent !== null && <div className="join-step-content">{lineContent}</div>}
        </div>
      </li>
    );
  };

  return (
    <section className="join" aria-labelledby="join-title">
      <button type="button" className="pv-btn join-back" onClick={props.onBack}>
        <Icon name="arrow-left" size={14} strokeWidth={1.8} />
        {m.back}
      </button>
      <h2 className="join-title cloud-title" id="join-title">
        {headingOf(progress, understood?.name ?? null, m, t.cloud.add)}
      </h2>
      <ol className="join-steps" ref={listRef} data-invite-code={codeRun ? "" : undefined}>
        {codeRun && inviteLine()}
        {(codeRun ? (["name"] as const) : STEPS).map((step, position) => {
          const index = codeRun ? position + 1 : position;
          const state = stepState(progress, step);
          return (
            <li key={step} className="join-step" data-state={state} data-join-step={step} aria-current={state === "current" ? "step" : undefined}>
              <span className="join-step-mark cloud-secondary" aria-hidden="true">
                {state === "done" ? <Icon name="check" size={13} strokeWidth={2} /> : String(index + 1)}
              </span>
              <div className="join-step-body">
                <div className={state === "current" ? "join-step-title cloud-title" : "join-step-title"} tabIndex={-1}>
                  {m.step[step]}
                </div>
                {state === "current" && <div className="join-step-content">{content(step)}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="join-live" aria-live="polite">
        {announce}
      </p>
      <AskOrbitaRow />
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
  onPrepare: () => void;
}) {
  const t = useT();
  const m = t.cloud.join;
  const { read } = props;
  const [agent, setAgent] = useState(false);
  const ok = read.kind === "ok" ? read : null;
  // 只是一个地址、框里就是它：不重复说一遍
  const plain = ok !== null && ok.source === "address" && props.text.trim() === ok.ssh;
  const canConnect = ok !== null && props.existing === null && !props.busy;
  return (
    <div className="join-find">
      <p>{m.findHint}</p>
      <textarea
        className="pv-input join-paste"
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
          <span className="cloud-field-hint join-understood-what" data-understood={ok.source}>
            {m.understood(ok.ssh)}
          </span>
        )}
        {ok?.badCode === true && (
          <span className="cloud-field-hint" data-bad-code>
            {m.badCode}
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
      <span className="cloud-actions">
        <button type="button" className="pv-btn accent" disabled={!canConnect} onClick={props.onConnect}>
          {props.busy && <Icon name="loader-circle" size={14} spin />}
          {t.cloud.connect.connect}
        </button>
        <button type="button" className="pv-btn line" aria-expanded={agent} data-agent-toggle onClick={() => setAgent((open) => !open)}>
          <Icon name="bot" size={14} strokeWidth={1.8} />
          {t.cloud.agent.action}
        </button>
      </span>
      {agent && <AgentSheet onSelf={props.onPrepare} />}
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

/** 只把一段话放上剪贴板，什么都不发出去：人把它交给能操作服务器的智能体，再把回答整段贴回上面的框 */
function AgentSheet(props: { onSelf: () => void }) {
  const t = useT();
  const a = t.cloud.agent;
  const [local, , setKey] = useLocalKey();
  const key = local.state === "ready" ? local.key : null;
  return (
    <div className="join-agent" data-agent-sheet={key === null ? "no-key" : "prompt"}>
      <LocalKeyPanel local={local} onGenerated={setKey} note={a.howTo} primary={false} noKeyText={a.needKey}>
        {key !== null && <CopyBox text={agentSetupPrompt(t.cloud, key.line)} tall />}
      </LocalKeyPanel>
      <button type="button" className="pv-btn line cloud-self" onClick={props.onSelf}>
        {a.self}
      </button>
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
      <LocalKeyPanel local={local} onGenerated={setKey} note={m.sendKey(props.target.invited)} primary />
      {admitWaitingShown(local) && (
        <p className="join-waiting cloud-secondary" role="status">
          <Icon name="loader-circle" size={14} spin />
          <span>{m.waiting}</span>
          <button type="button" className="notice-exit join-check" disabled={props.busy} onClick={props.onCheck}>
            {m.checkNow}
          </button>
        </p>
      )}
    </div>
  );
}

/** 添加的第 4 步与列表里的起名面板共用 */
export function NamePicker(props: {
  view: NameFormView;
  busy: boolean;
  onPick: (personId: string) => void;
  onConfirm: (choice: { personId: string; name: string }) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const { view } = props;
  if (view.names.length === 0) return null;
  return (
    <div className="join-adopt" data-adopt>
      <p className="cloud-secondary">{t.cloud.adoptIntro}</p>
      <div className="cloud-people">
        {view.names.map((person) => (
          <button key={person.id} type="button" className="pv-btn line" disabled={props.busy} aria-pressed={person.picked} onClick={() => props.onPick(person.id)}>
            <Icon name="user" size={14} strokeWidth={1.8} />
            {person.name}
          </button>
        ))}
      </div>
      {view.confirm !== null && (
        <div className="cloud-adopt-confirm" role="alert">
          <p>{t.cloud.adoptAsk(view.confirm.name)}</p>
          <span className="cloud-actions">
            <button type="button" className="pv-btn accent" data-role="adopt" disabled={props.busy} onClick={() => view.confirm !== null && props.onConfirm(view.confirm)}>
              {t.cloud.adoptConfirm(view.confirm.name)}
            </button>
            <button type="button" className="pv-btn line" disabled={props.busy} onClick={props.onCancel}>
              {t.cloud.cancel}
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

/** 新加的起好名字才写进本机配置（addNamed）；旧版存下的那台照旧 setName / adopt */
function NameStep(props: {
  problemRef: React.RefObject<string | null>;
  target: JoinTarget;
  probe: Reachable;
  suggestion: string;
  busy: boolean;
  onRetry: () => void;
  onDone: (settings: CloudSettings) => void;
}) {
  const t = useT();
  const c = t.cloud.connect;
  const { target, probe } = props;
  // 本机配置被清过时，互联电脑上记着的我的名字优先于我在别的互联电脑上的名字
  const [name, setName] = useState(props.probe.me?.name ?? props.suggestion);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const { problemRef } = props;
  useEffect(() => {
    problemRef.current = problem;
  }, [problemRef, problem]);
  useEffect(
    () => () => {
      problemRef.current = null;
    },
    [problemRef],
  );
  const step = connectStepOf(probe);
  if (step.kind === "python3") {
    return (
      <div className="cloud-unreach" role="alert" data-step="python3">
        <Note tone="bad">{step.mac ? c.python3Mac(target.name) : c.python3(target.name)}</Note>
        <button type="button" className="pv-btn line cloud-key-again" disabled={props.busy} onClick={props.onRetry}>
          <Icon name={props.busy ? "loader-circle" : "refresh-cw"} size={14} strokeWidth={1.8} spin={props.busy} />
          {c.retry}
        </button>
      </div>
    );
  }
  // 看不出登录的那种不挡、也不用现在做什么：不说
  const note = step.kind !== "ready" ? null : step.note === "claude" ? c.claude(target.name) : step.note === "login-expired" ? c.loginExpired(target.name) : null;
  const view = nameFormOf({ people: probe.people, meId: probe.me?.id ?? null, pickedId, renaming: false });
  const nameProblem = personNameProblem(name);
  const valid = nameProblem === null;
  const hint =
    problem ??
    (nameProblem === "too-long"
      ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
      : nameProblem === "bad-char" || nameProblem === "invisible"
        ? t.cloud.identityNameProblem[nameProblem]
        : null);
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
          setProblem(view.names.length === 0 ? t.cloud.identityTaken(attempted, target.name) : `${t.cloud.identityTaken(attempted, target.name)} ${t.cloud.identityTakenAdopt}`);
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
    setPickedId(null);
    submit({ name: trimmed }, trimmed);
  };
  return (
    <div className="join-name">
      <p>{t.cloud.identityIntro}</p>
      {note !== null && (
        <Note tone="warn" quiet role="status">
          {note}
        </Note>
      )}
      <div className="cloud-field">
        <span className="cloud-field-row">
          <input
            className="pv-input cloud-me-input"
            data-focus
            value={name}
            aria-label={t.cloud.identityLabel}
            placeholder={t.cloud.identityPlaceholder}
            aria-invalid={hint !== null ? true : undefined}
            onChange={(event) => {
              setName(event.target.value);
              setProblem(null);
              setPickedId(null);
            }}
            onKeyDown={(event) => {
              if (isFieldSubmitKey(event, "enter")) save();
            }}
          />
          <button type="button" className={view.saveIsPrimary ? "pv-btn accent" : "pv-btn line"} data-role="save" disabled={!valid || saving} onClick={save}>
            {saving && pickedId === null && <Icon name="loader-circle" size={14} spin />}
            {t.cloud.identitySave}
          </button>
        </span>
        {hint !== null && (
          <span className="cloud-field-hint" data-bad role="alert">
            {hint}
          </span>
        )}
      </div>
      <NamePicker
        view={view}
        busy={saving}
        onPick={setPickedId}
        onCancel={() => setPickedId(null)}
        onConfirm={(choice) => submit({ personId: choice.personId }, choice.name)}
      />
    </div>
  );
}
