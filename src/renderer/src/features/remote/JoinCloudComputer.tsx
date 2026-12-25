/**
 * 在一行里加一台：贴邀请或填地址、按「连接」，之后黑绿终端接手。哪一环成立由 join-flow.ts 的事实定，
 * 终端里的「[n/5]」与行头的格子都从 computerLinks（shared/remote-links.ts）来；要人动手的那一环终端停下，下面只有那一件事。
 * 找到之后就记下这一条（重启也在），中途收起再点开从停下的那一环接着走。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { CloudHostKeyRecorded, CloudIdentityChoice, CloudNameResult, CloudPendingAddition, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { PERSON_NAME_MAX, personNameProblem, sameSshAddress } from "@shared/remote-setup";
import { classifyLine, type InvitationLine, type LineCheckDone, type LineProgressBody } from "@shared/remote-line";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import "./join.css";
import { LocalKeyPanel, Unreachable } from "./ConnectHelp.tsx";
import { readInvitation, type InvitationRead } from "./invitation.ts";
import {
  applyProbe,
  admitWaitingShown,
  currentStep,
  displayNameFor,
  lineCheckDue,
  nameFormOf,
  failedTries,
  joinableTarget,
  linesToMeasure,
  pendingRecordOf,
  recordedCheckFor,
  recheckDelayMs,
  redeemDue,
  resumeProgress,
  resumeStartOf,
  startProgress,
  trustedHost,
  withoutInvite,
  type JoinProgress,
  type JoinResume,
  type JoinTarget,
  type NameFormView,
} from "./join-flow.ts";
import { AddressHint, CopyBox, useLocalKey } from "./SetupGuide.tsx";
import { agentSetupPrompt, connectStepOf, existingComputerOf, type HostKeyConfirmed } from "./setup-guide.ts";
import type { AskPageState, InviteEnd } from "./ask-orbita.ts";
import { autoLineStart } from "./line-runs.ts";
import { askShownOf, joinActionOf, joinFinishedOf } from "./computer-row.ts";
import { joinRouteSentenceOf } from "./route-guide.ts";
import { CopyButton, TailscaleSteps } from "./RouteGuide.tsx";
import { computerLinks, type ComputerLinks } from "../../../../shared/remote-links.ts";
import { adviceOf, eventsOfResults, joinStep, measureStep, NO_JOIN, NO_MEASURE, terminalLines, type JoinRun, type MeasureRun } from "./terminal.ts";
import { followRun } from "./progress-run.ts";
import { useFollowBottom } from "./follow-bottom.ts";
import { Terminal } from "./Terminal.tsx";
import { ErrorActions } from "./ErrorActions.tsx";

type Reachable = Extract<CloudProbe, { reachable: true }>;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 存下之后（起好名字）这一行接着用存下的那台的五个环节，终端接着打第 4、5 环 */
export interface JoinedComputer {
  links: ComputerLinks;
  name: string | null;
}

export function linksOfProgress(progress: JoinProgress, attempted: string | null): ComputerLinks | null {
  const record = pendingRecordOf(progress);
  if (record !== null) return computerLinks({ kind: "pending", addition: record, probe: progress.outcome });
  if (progress.target !== null) {
    const { target } = progress;
    const addition: CloudPendingAddition = { ssh: target.ssh, name: target.name, fingerprints: [...target.fingerprints], verified: progress.verified };
    return computerLinks({ kind: "pending", addition, probe: progress.outcome });
  }
  if (attempted === null || progress.outcome === null) return null;
  return computerLinks({ kind: "pending", addition: { ssh: attempted, name: attempted, fingerprints: [], verified: null }, probe: progress.outcome });
}

export function JoinRow(props: {
  settings: CloudSettings;
  initialText: string;
  resume: JoinResume | null;
  joined: JoinedComputer | null;
  onTarget: (target: { ssh: string; name: string } | null) => void;
  onLinks: (links: ComputerLinks | null) => void;
  onPending: (list: CloudPendingAddition[]) => void;
  /** 没加完的那台换了一条线路接着加：地址从 from 变成 to */
  onMoved?: (from: string, to: string) => void;
  onDone: (settings: CloudSettings) => void;
  /** 五环都成立、量线路都停了：这一行换成配好的样子 */
  onFinished: () => void;
}) {
  const t = useT();
  const m = t.cloud.join;
  const rows = t.cloud.rows;
  const [text, setText] = useState(props.initialText);
  const read = useMemo(() => readInvitation(text), [text]);
  const [progress, setProgress] = useState<JoinProgress>(() => (props.resume === null ? startProgress() : resumeProgress(props.resume)));
  const progressRef = useRef(progress);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [attempted, setAttempted] = useState<string | null>(props.resume === null ? null : props.resume.kind === "pending" ? props.resume.addition.ssh : props.resume.computer.ssh);
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const [codeRun, setCodeRun] = useState(props.resume?.kind === "pending" && props.resume.addition.invite !== undefined);
  const codeRunRef = useRef(codeRun);
  const [redeeming, setRedeeming] = useState(false);
  const [inviteEnd, setInviteEnd] = useState<InviteEnd | null>(null);
  const [measure, setMeasure] = useState<MeasureRun | null>(null);
  const [advice, setAdvice] = useState<string | null>(null);
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [join, setJoin] = useState<JoinRun | null>(null);
  const [after, setAfter] = useState<MeasureRun | null>(null);
  const [afterAdvice, setAfterAdvice] = useState<string | null>(null);
  const lineStarted = useRef<string | null>(null);
  const invitation = useRef<{ lines: InvitationLine[]; fingerprints: string[] } | null>(null);
  /** 加入前试过、没用上的那几条（连不上、钥不在邀请里）：之后量线路不再量它们 */
  const joinFailed = useRef<string[]>([]);
  const nameProblem = useRef<string | null>(null);
  const setCode = (on: boolean): void => {
    codeRunRef.current = on;
    setCodeRun(on);
  };
  const names = props.settings.computers.map((computer) => computer.name);
  const current = currentStep(progress);
  const { onPending, onTarget, onLinks, onMoved } = props;

  const update = (next: JoinProgress): void => {
    const before = progressRef.current;
    progressRef.current = next;
    setProgress(next);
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

  const run = (target: JoinTarget, asCandidate: boolean, fallBack = false): void => {
    setBusy(true);
    setAttempted(target.ssh);
    probeOnce(target, false)
      .then(async (probe) => {
        if (fallBack && joinable(target) && !probe.reachable && (probe.reason === "timeout" || probe.reason === "refused" || probe.reason === "not-found")) {
          handedOff.current = true;
          joinOver(target, (next) => {
            if (sameSshAddress(next.ssh, target.ssh)) {
              update(applyProbe(progressRef.current, probe));
              setBusy(false);
              setAttempt((n) => n + 1);
              return;
            }
            moveTo(target, next);
          });
          return;
        }
        const candidate = asCandidate ? target : undefined;
        const check = recordedCheckFor(progressRef.current, probe, candidate);
        const recorded =
          check === null
            ? undefined
            : await api.remoteSetup.hostKeyRecorded({ ssh: check.ssh, expected: check.fingerprints }).catch((cause: unknown): CloudHostKeyRecorded => ({ kind: "unknown", detail: errorText(cause) }));
        update(applyProbe(progressRef.current, probe, { candidate, recorded }));
        if (redeemDue(progressRef.current)) {
          const record = pendingRecordOf(progressRef.current);
          setRedeeming(true);
          await (record === null ? Promise.resolve() : api.remoteSetup.pendingSave(record).then(onPending).catch(() => undefined));
          redeem();
        }
      })
      .catch((cause: unknown) => update({ ...progressRef.current, outcome: { reachable: false, reason: "unknown", detail: errorText(cause) } }))
      .finally(() => {
        if (handedOff.current) {
          handedOff.current = false;
          return;
        }
        setBusy(false);
        setAttempt((n) => n + 1);
      });
  };

  const afterStop = useRef<(() => void) | null>(null);
  useEffect(() => () => afterStop.current?.(), []);
  const startAfter = (): string => {
    afterStop.current?.();
    setAfter(null);
    setAfterAdvice(null);
    const results: LineCheckDone[] = [];
    const follow = followRun("chosen", (event) => {
      if (event.type === "tried") return;
      if (event.type === "done") results.push(event.result);
      setAfter((before) => measureStep(before ?? NO_MEASURE, event));
      if (event.type === "end") {
        follow.stop();
        setAfterAdvice(adviceOf(results, null, rows, t.cloud.line));
      }
    });
    afterStop.current = follow.stop;
    return follow.run;
  };

  const joinable = joinableTarget;
  /** 没加完的那台换到邀请里的另一条接着加：先存新的再忘旧的（这一行不会从列表里少掉） */
  const moveTo = (from: JoinTarget, next: JoinTarget): void => {
    onMoved?.(from.ssh, next.ssh);
    const record = pendingRecordOf({ ...startProgress(), target: next });
    (record === null ? Promise.resolve() : api.remoteSetup.pendingSave(record))
      .then(() => api.remoteSetup.pendingForget({ ssh: from.ssh }))
      .then(onPending)
      .catch(() => undefined);
    progressRef.current = startProgress();
    setProgress(progressRef.current);
    run(next, true);
  };
  const handedOff = useRef(false);
  const joinOver = (target: JoinTarget, then: (next: JoinTarget) => void): void => {
    const lines = target.invitationLines ?? [];
    setBusy(true);
    setJoin(NO_JOIN);
    joinFailed.current = [];
    setAttempted(lines[0]?.ssh ?? target.ssh);
    const follow = followRun("join", (event: LineProgressBody) => {
      if (event.type === "start" || event.type === "tried" || event.type === "end") setJoin((before) => joinStep(before ?? NO_JOIN, event));
    });
    const settle = (next: JoinTarget): void => {
      follow.stop();
      setJoin((before) => joinStep(before ?? NO_JOIN, { type: "end", cancelled: false }));
      then(next);
    };
    api.remoteSetup
      .lineJoin({ lines, fingerprints: target.fingerprints, run: follow.run })
      .then((result) => {
        joinFailed.current = failedTries(result.tries);
        settle(sameSshAddress(result.ssh, target.ssh) ? target : { ...target, ssh: result.ssh });
      })
      .catch(() => settle(target));
  };

  /** 登记成了再探一次；用过了 / 过期了 / 撤回了就停在这里，请人再要一份 */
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
    setMeasure(null);
    setAdvice(null);
    setJoin(null);
    joinFailed.current = [];
    setAfter(null);
    setAfterAdvice(null);
    lineStarted.current = null;
    progressRef.current = startProgress();
    setProgress(progressRef.current);
    const relay = found.route === "relay";
    const lines: InvitationLine[] | null = found.lines === undefined ? null : [{ kind: classifyLine(found.ssh, relay) ?? "direct", ssh: found.ssh }, ...found.lines];
    invitation.current = lines === null ? null : { lines, fingerprints: found.fingerprints };
    const first: JoinTarget = {
      ssh: found.ssh,
      name: displayNameFor(found.name, found.ssh, names),
      fingerprints: found.fingerprints,
      invited: found.source === "invitation" || found.source === "legacy",
      computerId: null,
      ...(relay ? { relay: true as const } : {}),
      ...(lines !== null && lines.length > 1 ? { invitationLines: lines } : {}),
    };
    const code = found.code;
    const go = (target: JoinTarget): void => {
      if (code === undefined) {
        setCode(false);
        run(target, true);
        return;
      }
      setCode(true);
      setBusy(true);
      setAttempted(target.ssh);
      api.remoteSetup
        .inviteHold({ ssh: target.ssh, code })
        .then((held) => {
          if (!held.ok) setCode(false);
          run(held.ok ? { ...target, invite: { expiresAt: held.expiresAt } } : target, true);
        })
        .catch(() => {
          setCode(false);
          run(target, true);
        });
    };
    if (joinable(first)) joinOver(first, go);
    else go(first);
  };
  const connect = (): void => {
    if (understood !== null) connectWith(understood);
  };
  const retry = (): void => {
    const target = progressRef.current.target;
    if (target === null) connect();
    else if (inviteEnd === "offline" || inviteEnd === "failed") redeem();
    else run(target, false);
  };
  const repaste = (): void => {
    const abandoned = progressRef.current.target;
    if (abandoned !== null && abandoned.computerId === null) {
      api.remoteSetup.pendingForget({ ssh: abandoned.ssh }).then(onPending).catch(() => undefined);
    }
    setText("");
    setAttempted(null);
    setConfirmed(null);
    setInviteEnd(null);
    setMeasure(null);
    setAdvice(null);
    setJoin(null);
    setAfter(null);
    setAfterAdvice(null);
    invitation.current = null;
    joinFailed.current = [];
    setCode(false);
    update(startProgress());
  };

  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const target = progressRef.current.target;
    if (target === null) return;
    if (target.invitationLines !== undefined) invitation.current = { lines: target.invitationLines, fingerprints: target.fingerprints };
    if (resumeStartOf(target) === "join") joinOver(target, (next) => (sameSshAddress(next.ssh, target.ssh) ? run(target, false) : moveTo(target, next)));
    else run(target, false, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 第 3 环等对方加上公钥：没连到的那几次不显示（applyProbe quiet），越等问得越疏
  const admitSince = useRef<number | null>(null);
  const [tick, setTick] = useState(0);
  const waitingTarget = current === "admit" && progress.target?.invite === undefined && props.joined === null ? progress.target : null;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingTarget, busy, tick]);

  // 第 3 环成立（这一次真登进去了）就量线路：邀请里有几条量几条，一条接一条；只量一次
  const lineDue = lineCheckDue(progress);
  const lineSsh = progress.target?.ssh ?? null;
  useEffect(() => {
    const next = autoLineStart(lineStarted.current, lineSsh, lineDue);
    lineStarted.current = next.started;
    if (!next.start || lineSsh === null) return;
    let live = true;
    setMeasure(NO_MEASURE);
    setAdvice(null);
    const follow = followRun("measure", (event) => {
      if (live && event.type !== "tried") setMeasure((before) => measureStep(before ?? NO_MEASURE, event));
    });
    const finish = (results: readonly LineCheckDone[], chosen: string | null): void => {
      follow.stop();
      if (!live) return;
      setMeasure((before) => (before !== null && before.ended ? before : eventsOfResults(results).reduce(measureStep, NO_MEASURE)));
      setAdvice(adviceOf(results, chosen, rows, t.cloud.line));
    };
    const failed = (): void => {
      follow.stop();
      if (live) setMeasure((before) => measureStep(before ?? NO_MEASURE, { type: "end", cancelled: false }));
    };
    const invited = invitation.current;
    if (invited !== null && invited.lines.some((line) => sameSshAddress(line.ssh, lineSsh))) {
      const measured = linesToMeasure(invited.lines, joinFailed.current, lineSsh);
      api.remoteSetup
        .lineInvitation({ lines: measured, fingerprints: invited.fingerprints, joinedOver: lineSsh, run: follow.run })
        .then((result) => {
          if (result.outcome !== "compared") return finish([], null);
          const order = measured.map((line) => result.lines.find((each) => sameSshAddress(each.ssh, line.ssh))).filter((each) => each !== undefined);
          finish(order, result.chosen);
        })
        .catch(failed);
    } else {
      const relay = progressRef.current.target?.relay === true;
      api.remoteSetup
        .lineCheck(relay ? { ssh: lineSsh, relay: true, run: follow.run } : { ssh: lineSsh, run: follow.run })
        .then((result) => finish(result.outcome === "invalid" ? [] : [result], null))
        .catch(failed);
    }
    return () => {
      live = false;
      follow.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineSsh, lineDue]);

  const target = progress.target;
  const outcome = progress.outcome;
  const shownMeasure = lineDue && measure === null ? NO_MEASURE : measure;
  const measuring = shownMeasure !== null && !shownMeasure.ended;
  const action = props.joined !== null ? "none" : joinActionOf({
    hasTarget: target !== null,
    busy: busy || redeeming,
    current,
    outcome,
    mismatch: progress.mismatch !== null,
    inviteEnd,
    invite: target?.invite !== undefined,
    measuring,
  });
  const links = props.joined?.links ?? linksOfProgress(progress, attempted);
  const shownSsh = target?.ssh ?? attempted;

  const targetSsh = target?.ssh ?? null;
  const targetName = target?.name ?? null;
  useEffect(() => onTarget(targetSsh === null || targetName === null ? null : { ssh: targetSsh, name: targetName }), [onTarget, targetSsh, targetName]);
  const linksKey = links === null ? "" : links.links.map((link) => link.state).join(",");
  useEffect(() => {
    onLinks(links);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linksKey]);

  const stopNote =
    progress.mismatch !== null
      ? m.mismatch
      : inviteEnd === "used" || inviteEnd === "expired" || inviteEnd === "withdrawn"
        ? m.inviteGone[inviteEnd]
        : inviteEnd === "failed"
          ? m.inviteFailed
          : null;
  const joining = join !== null && !join.ended;
  const choosing = after !== null && !after.ended;
  const done = joinFinishedOf(links, measuring, choosing);
  const finished = done && props.joined !== null;
  const { onFinished } = props;
  useEffect(() => {
    if (finished) onFinished();
  }, [finished, onFinished]);
  const working = joining || choosing || (!done && (busy || redeeming || measuring || action === "none"));
  const lines =
    shownSsh === null
      ? null
      : terminalLines(
          {
            ssh: shownSsh,
            log:
              links === null
                ? null
                : {
                    links,
                    words: outcome !== null && !outcome.reachable ? outcome.detail : null,
                    verified: progress.verified,
                    codeUsed: codeRun && links.links[2]?.state === "ok",
                    name: props.joined?.name ?? null,
                    invited: target?.invited ?? false,
                    hostChecking: target !== null && target.fingerprints.length > 0,
                    shown: action === "confirm-host" || action === "send-key" ? shownKey : null,
                  },
            measure: shownMeasure,
            invitedMeasure: lineSsh !== null && invitation.current !== null && invitation.current.lines.some((line) => sameSshAddress(line.ssh, lineSsh)),
            advice,
            stopNote,
            join,
            after,
            afterAdvice,
          },
          rows,
          t.cloud.line,
        );

  const joinRef = useRef<HTMLDivElement>(null);
  useFollowBottom(joinRef);

  // 要人做的那一件出来时，焦点挪过去；挪焦点不滚页面（要不要滚由 useFollowBottom 定，人自己滚开了就不动）
  const actionRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = actionRef.current;
    if (box === null || action === "none") return;
    const focusMain = (): boolean => {
      const main =
        box.querySelector<HTMLElement>("[data-focus]:not([disabled])") ??
        box.querySelector<HTMLElement>("textarea, input") ??
        box.querySelector<HTMLElement>("button:not([disabled])");
      if (main === null) return false;
      main.focus({ preventScroll: true });
      return true;
    };
    if (focusMain()) return;
    const observer = new MutationObserver(() => {
      if (focusMain()) observer.disconnect();
    });
    observer.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    return () => observer.disconnect();
  }, [action]);

  const snapshot = (): AskPageState => ({ page: "add", progress: progressRef.current, read, codeRun: codeRunRef.current, inviteEnd, nameProblem: nameProblem.current, line: null });

  const actionBody = (): React.ReactNode => {
    if (action === "connect" || action === "connect-again") {
      return (
        <FindField
          text={text}
          read={read}
          existing={existing?.name ?? null}
          busy={busy}
          onText={(next) => {
            setText(next);
            const pasted = readInvitation(next);
            if (pasted.kind === "ok" && pasted.code !== undefined && !busy) connectWith(pasted);
          }}
          onConnect={connect}
          ask={askShownOf(action) ? snapshot : null}
        />
      );
    }
    if (target === null || outcome === null) return null;
    if (action === "repaste") {
      return (
        <div className="cl-actions">
          <button type="button" className="pv-btn line" data-focus onClick={repaste}>
            {m.repaste}
          </button>
        </div>
      );
    }
    if (askShownOf(action)) return <ErrorActions retry={{ label: rows.retry, busy: busy || redeeming, onRetry: retry }} snapshot={snapshot} />;
    if (action === "confirm-host" && !outcome.reachable) {
      return (
        <Unreachable
          key={attempt}
          quiet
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
          onKey={setShownKey}
        />
      );
    }
    if (action === "send-key") return <AdmitStep onKey={setShownKey} />;
    if (action === "name" && outcome.reachable) {
      return (
        <NameStep
          key={attempt}
          problemRef={nameProblem}
          target={target}
          probe={outcome}
          suggestion={props.settings.computers.find((computer) => computer.me !== null)?.me?.name ?? ""}
          addRun={startAfter}
          onDone={props.onDone}
        />
      );
    }
    return null;
  };

  return (
    <div className="cl-join" data-join-action={action} ref={joinRef}>
      {lines !== null && <Terminal lines={lines} working={working} />}
      <div className="cl-join-action" ref={actionRef}>
        {actionBody()}
      </div>
    </div>
  );
}

function FindField(props: {
  text: string;
  read: InvitationRead;
  existing: string | null;
  busy: boolean;
  onText: (text: string) => void;
  onConnect: () => void;
  /** 刚才没连成：「连接」旁边并排「问璇玑」 */
  ask: (() => AskPageState) | null;
}) {
  const t = useT();
  const m = t.cloud.join;
  const { read } = props;
  const ok = read.kind === "ok" ? read : null;
  const canConnect = ok !== null && props.existing === null && !props.busy;
  const connectButton = (
    <button type="button" className="pv-btn line" disabled={!canConnect} onClick={props.onConnect}>
      {props.busy && <Icon name="loader-circle" size={14} spin />}
      {t.cloud.connect.connect}
    </button>
  );
  return (
    <div className="cl-find">
      <textarea
        className="pv-input cl-paste"
        value={props.text}
        rows={4}
        spellCheck={false}
        data-focus
        aria-label={m.pasteLabel}
        placeholder={t.cloud.rows.pastePlaceholder}
        aria-invalid={read.kind === "address-problem" || read.kind === "two-addresses" || read.kind === "no-address" ? true : undefined}
        onChange={(event) => props.onText(event.target.value)}
        onKeyDown={(event) => {
          if (!isFieldSubmitKey(event, "enter")) return;
          event.preventDefault();
          props.onConnect();
        }}
      />
      {(ok?.badCode === true || read.kind === "address-problem" || read.kind === "no-address" || read.kind === "two-addresses" || props.existing !== null) && (
        <div className="cl-find-hints" role="status">
          {ok?.badCode === true && <span className="cloud-field-hint">{m.badCode}</span>}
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
      )}
      {props.ask !== null && ok !== null && <JoinRouteNote read={ok} />}
      {props.ask === null ? <div className="cl-actions">{connectButton}</div> : <ErrorActions retry={null} snapshot={props.ask}>{connectButton}</ErrorActions>}
    </div>
  );
}

/** 只把一段话放上剪贴板，什么都不发出去：人把它交给能操作服务器的智能体，再把回答整段贴回来 */
export function AgentSheet(props: { onSelf: () => void }) {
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

/** 没连上、邀请里写着线路：说一句这条线路要先做什么（Tailscale 给前 3 步） */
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

/** 第 3 环：把本机的公钥发过去；对方加上之后自己接着走，也可以马上再看一次 */
/** 公钥印在终端里，下面只有「复制公钥」；对方加上之后这一行自己接着走 */
function AdmitStep(props: { onKey: (line: string | null) => void }) {
  const t = useT();
  const [local, , setKey] = useLocalKey();
  const line = local.state === "ready" && local.key !== null ? local.key.line : null;
  const { onKey } = props;
  useEffect(() => {
    onKey(line);
  }, [onKey, line]);
  useEffect(() => () => onKey(null), [onKey]);
  return (
    <div className="join-admit" data-step="key">
      {admitWaitingShown(local) && line !== null ? (
        <div className="cl-actions">
          <CopyButton text={line} label={t.cloud.rows.copyKey} />
        </div>
      ) : (
        <LocalKeyPanel local={local} onGenerated={setKey} note="" primary={false} />
      )}
    </div>
  );
}

/** 起名那一环与「详情」里改名字共用 */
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
            <button type="button" className="pv-btn line" data-role="adopt" disabled={props.busy} onClick={() => view.confirm !== null && props.onConfirm(view.confirm)}>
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
  /** addNamed 之后默认选最好那条时量线路：起一个 run、开始收它的事件 */
  addRun: () => string;
  onDone: (settings: CloudSettings) => void;
}) {
  const t = useT();
  const { target, probe } = props;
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
  const view = nameFormOf({ people: probe.people, meId: probe.me?.id ?? null, pickedId, renaming: false });
  const nameProblem = personNameProblem(name);
  const valid = nameProblem === null && connectStepOf(probe).kind !== "python3";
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
        : api.remoteSetup.addNamed({ draft: { name: target.name, ssh: target.ssh, claudeConfigDir: null }, identity, run: props.addRun() });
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
          <button type="button" className="pv-btn line" data-role="save" disabled={!valid || saving} onClick={save}>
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
      <NamePicker view={view} busy={saving} onPick={setPickedId} onCancel={() => setPickedId(null)} onConfirm={(choice) => submit({ personId: choice.personId }, choice.name)} />
    </div>
  );
}
