import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { CloudAuthMethods, CloudHostKeyRecorded, CloudIdentityChoice, CloudNameResult, CloudPendingAddition, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { PERSON_NAME_MAX, personNameProblem, sameSshAddress } from "@shared/remote-setup";
import { classifyLine, type InvitationLine, type LineCheckDone, type LineProgressBody } from "@shared/remote-line";
import { decodeInviteCode, encodeInviteCode } from "@shared/invite-code";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import "./join.css";
import { LocalKeyPanel, Unreachable } from "./ConnectHelp.tsx";
import { readInvitation, type InvitationRead } from "../../../../shared/invitation.ts";
import {
  applyProbe,
  admitWaitingShown,
  currentStep,
  displayNameFor,
  lineCheckDue,
  nameFormOf,
  pickAfter,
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
import { AddressHint, useLocalKey } from "./SetupGuide.tsx";
import { connectStepOf, existingComputerOf, nextStepOf, portHintOf, type HostKeyConfirmed } from "./setup-guide.ts";
import type { AskPageState, InviteEnd } from "./ask-orbita.ts";
import { autoLineStart } from "./line-runs.ts";
import { askShownOf, joinActionOf, joinFinishedOf } from "./computer-row.ts";
import { joinRouteSentenceOf } from "./route-guide.ts";
import { CopyButton, TailscaleSteps } from "./RouteGuide.tsx";
import { computerLinks, type ComputerLinks, type LinkOptions } from "../../../../shared/remote-links.ts";
import { adviceOf, eventsOfResults, joinStep, measureStep, NO_JOIN, NO_MEASURE, type JoinRun, type MeasureRun } from "./line-progress.ts";
import { followRun } from "./progress-run.ts";
import { ErrorActions } from "./ErrorActions.tsx";
import { admitOfferOf, agentTeachOf, stepRightOf, stepRowsOf, type StepFacts } from "./step-rows.ts";
import { StepActions, StepList, StepSay, type StepItem } from "./StepList.tsx";
import { passwordKeyCommand, shellKindOf, sshSessionCommand, claudeLoginRemote, type ShellKind } from "./terminal-command.ts";
import { RunInTerminalContext } from "../terminal/terminal-input.ts";
import { OwnModelContext } from "./linked-agent.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { joinSuggestion } from "./me-name-view.ts";
import { useMeProfile } from "./useMeProfile.ts";
import { NewTeamAccount, TeamAccountQuestion } from "./TeamAccountStep.tsx";
import { forgetPendingTeam, setPendingTeam } from "./pending-team.ts";
import { configUnreadableLine, nameFailedLine, probeRefusedLine, RemoteConfigUnreadableContext } from "./config-unreadable.ts";
import { addPathOf, refusedLinksOf, resumedPathOf, teamAddStageOf, teamFailureActionOf, teamFailureSentenceOf, teamJoinDoneOf, teamJoinFailureSentenceOf, teamJoinSummaryOf, type TeamAccountChoice } from "./team-account.ts";
import type { TeamAccountCheckResult, TeamAddComputerResult } from "@shared/remote-team";

type Reachable = Extract<CloudProbe, { reachable: true }>;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface JoinedComputer {
  links: ComputerLinks;
  name: string | null;
  probe: CloudProbe | undefined;
  recheck: () => void;
}

export function linksOfProgress(progress: JoinProgress, attempted: string | null, options: LinkOptions = {}): ComputerLinks | null {
  const record = pendingRecordOf(progress);
  if (record !== null) return computerLinks({ kind: "pending", addition: record, probe: progress.outcome }, options);
  if (progress.target !== null) {
    const { target } = progress;
    const addition: CloudPendingAddition = { ssh: target.ssh, name: target.name, fingerprints: [...target.fingerprints], verified: progress.verified };
    return computerLinks({ kind: "pending", addition, probe: progress.outcome }, options);
  }
  if (attempted === null || progress.outcome === null) return null;
  return computerLinks({ kind: "pending", addition: { ssh: attempted, name: attempted, fingerprints: [], verified: null }, probe: progress.outcome }, options);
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
  onFinished: () => void;
  /** 管理员在团队里按「加电脑」：先问用哪个账号，账号查过之后由团队那边加，不起名 */
  team?: { id: string } | null;
  /** 团队那边加好了（team 给了的加电脑，或贴的是团队邀请的加入）；computerId / localId 不知道是 null */
  onTeamDone?: (done: { teamId: string; computerId: string | null; localId: string | null }) => void;
  /** 接着加一份贴进来的团队邀请：码不在手里了，照团队邀请的路走 */
  teamJoin?: boolean;
  /** 卡上第二行该说的话（账号给了别的团队时）；平常是 null */
  onNote?: (note: string | null) => void;
}) {
  const t = useT();
  const m = t.cloud.join;
  const rows = t.cloud.rows;
  const me = useMeProfile();
  const ownModel = useContext(OwnModelContext);
  // 本机 remote.json 读不出来：贴邀请、加电脑在连那台电脑之前就停下，什么都不发；修好或移走它这一句自己消失
  const configUnreadable = useContext(RemoteConfigUnreadableContext);
  const [configRefused, setRefused] = useState<string | null>(null);
  useEffect(() => {
    if (!configUnreadable) setRefused(null);
  }, [configUnreadable]);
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
  const fresh = props.resume === null;
  const [teamChoice, setTeamChoice] = useState<TeamAccountChoice | null>(null);
  const [teamLogin, setTeamLogin] = useState("");
  const [notLinux, setNotLinux] = useState<string[]>([]);
  /** 这一次加的是这台设备刚为团队建好的账号 */
  const [teamFor, setTeamFor] = useState<{ teamId: string; account: string } | null>(null);
  const [pastedCode, setPastedCode] = useState<string | undefined>(undefined);
  const path = resumedPathOf(addPathOf(props.team, pastedCode), props.teamJoin === true);
  const [teamCheck, setTeamCheck] = useState<TeamAccountCheckResult | "pending" | null>(null);
  const [teamAdd, setTeamAdd] = useState<TeamAddComputerResult | "pending" | null>(null);
  const refused = path === "team-add" && teamAddStageOf({ admitted: true, check: teamCheck, add: teamAdd }).kind === "other-team";
  /** 团队那边成了之后留着的那一句（加进团队了 / 加入之后每台怎样） */
  const [teamNote, setTeamNote] = useState<string | null>(null);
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
        const refusal = probeRefusedLine(probe, t);
        if (refusal !== null) {
          setRefused(refusal);
          return;
        }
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
    if (configUnreadable) {
      setRefused(configUnreadableLine(t));
      return;
    }
    setRefused(null);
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
    setPastedCode(found.code);
    setTeamCheck(null);
    setTeamAdd(null);
    setTeamNote(null);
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
    if (abandoned !== null) forgetPendingTeam(abandoned.ssh);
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
    setTeamFor(null);
    setPastedCode(undefined);
    setTeamCheck(null);
    setTeamAdd(null);
    setTeamNote(null);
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
          if (!live) return;
          const refusal = probeRefusedLine(probe, t);
          if (refusal !== null) setRefused(refusal);
          else update(applyProbe(progressRef.current, probe, { quiet: true }));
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
  const lineDue = lineCheckDue(progress) && !refused;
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
  const links = props.joined?.links ?? linksOfProgress(progress, attempted, { ownModel });
  const shownSsh = target?.ssh ?? attempted;

  const targetSsh = target?.ssh ?? null;
  const targetName = target?.name ?? null;
  useEffect(() => onTarget(targetSsh === null || targetName === null ? null : { ssh: targetSsh, name: targetName }), [onTarget, targetSsh, targetName]);
  const shownLinks = refused && links !== null ? refusedLinksOf(links) : links;
  const linksKey = shownLinks === null ? "" : shownLinks.links.map((link) => link.state).join(",");
  useEffect(() => {
    onLinks(shownLinks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linksKey]);
  const { onNote } = props;
  const refusedNote = refused ? t.cloud.teamAccount.taken : null;
  useEffect(() => onNote?.(refusedNote), [onNote, refusedNote]);
  const refusedSsh = refused ? (progress.target?.ssh ?? null) : null;
  useEffect(() => {
    if (refusedSsh === null) return;
    forgetPendingTeam(refusedSsh);
    api.remoteSetup.pendingForget({ ssh: refusedSsh }).then(onPending).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refusedSsh]);
  const markSsh = progress.target?.ssh ?? null;
  const markTeam = path === "team-add" ? (props.team?.id ?? null) : null;
  useEffect(() => {
    if (markSsh === null || refused) return;
    if (path === "team-add" && markTeam !== null) setPendingTeam(markSsh, { kind: "add", teamId: markTeam });
    else if (path === "team-join") setPendingTeam(markSsh, { kind: "join" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markSsh, path, markTeam]);

  const teamId = props.team?.id ?? null;
  const admitted = props.joined === null && outcome !== null && outcome.reachable && links?.links[2]?.state === "ok";
  const teamStage = path === "team-add" ? teamAddStageOf({ admitted, check: teamCheck, add: teamAdd }) : null;
  const teamDraft = target === null ? null : { name: target.name, ssh: target.ssh, claudeConfigDir: null };
  const finishTeam = (done: { teamId: string; computerId: string | null; localId: string | null }, ssh: string): void => {
    forgetPendingTeam(ssh);
    api.remoteSetup.pendingForget({ ssh }).then(onPending).catch(() => undefined);
    api.remoteSetup.get().then(props.onDone).catch(() => undefined);
    props.onTeamDone?.(done);
  };
  const teamStageKind = teamStage?.kind ?? null;
  useEffect(() => {
    if (teamId === null || teamDraft === null) return;
    if (teamStageKind === "check" && teamCheck === null) {
      setTeamCheck("pending");
      api.remoteTeam
        .accountCheck({ teamId, draft: teamDraft })
        .then(setTeamCheck)
        .catch((cause: unknown) => setTeamCheck({ ok: false, failure: "invalid", detail: errorText(cause) }));
    }
    if (teamStageKind === "add" && teamAdd === null) {
      setTeamAdd("pending");
      api.remoteTeam
        .addComputer({ teamId, draft: teamDraft })
        .then((result) => {
          setTeamAdd(result);
          if (!result.ok) return;
          setTeamNote(t.cloud.teamAccount.team.added(teamDraft.name));
          finishTeam({ teamId, computerId: result.computerId, localId: result.localId }, teamDraft.ssh);
        })
        .catch((cause: unknown) => setTeamAdd({ ok: false, failure: "invalid", detail: errorText(cause) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teamStageKind, teamCheck, teamAdd, teamId, teamDraft?.ssh]);
  const teamJoin = (name: string): Promise<string | null> => {
    const draft = teamDraft;
    if (draft === null) return Promise.resolve(null);
    const words = t.cloud.teamAccount;
    return api.remoteTeam
      .join({ draft, name })
      .then((result) => {
        if (!result.ok) return teamJoinFailureSentenceOf(result.failure, draft.name, words.team, words.taken, m.inviteGone.used, configUnreadableLine(t));
        const summary = teamJoinSummaryOf(result);
        setTeamNote(words.team.joined(summary.team, summary.joined, summary.waiting));
        finishTeam(teamJoinDoneOf(result), draft.ssh);
        return null;
      })
      .catch((cause: unknown) => errorText(cause));
  };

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

  // 人在终端里补第 5 步，补好了这里得自己发现；越等问得越疏，不一直打扰那台
  const agentRow = stepRowsOf(links)[4];
  const teach = agentRow !== undefined && agentRow.state === "current" && agentRow.reason !== null ? agentTeachOf(agentRow.reason) : null;
  const agentProbe = props.joined !== null ? props.joined.probe : outcome;
  const teachProbe = agentProbe !== null && agentProbe !== undefined && agentProbe.reachable ? agentProbe : null;
  const teachShown = teach !== null && teachProbe !== null && !refused && (action === "none" || action === "retry" || action === "name") && !busy && !measuring && !choosing;
  const agentSince = useRef<number | null>(null);
  const [agentTick, setAgentTick] = useState(0);
  const recheckAgent = props.joined?.recheck ?? null;
  useEffect(() => {
    if (!teachShown) {
      agentSince.current = null;
      return;
    }
    const since = agentSince.current ?? Date.now();
    agentSince.current = since;
    const timer = setTimeout(() => {
      if (recheckAgent !== null) recheckAgent();
      else if (progressRef.current.target !== null) run(progressRef.current.target, false);
      setAgentTick((n) => n + 1);
    }, recheckDelayMs(Date.now() - since));
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teachShown, agentTick, recheckAgent]);

  const [codeProblem, setCodeProblem] = useState<string | null>(null);
  const useCode = (code: string): void => {
    const held = progressRef.current.target;
    if (held === null || busy || redeeming) return;
    setCodeProblem(null);
    setInviteEnd(null);
    setCode(true);
    setBusy(true);
    api.remoteSetup
      .inviteHold({ ssh: held.ssh, code })
      .then((result) => {
        if (!result.ok) {
          setCode(false);
          setBusy(false);
          setCodeProblem(t.cloud.cards.say.codeBad);
          return;
        }
        const next = { ...held, invite: { expiresAt: result.expiresAt } };
        update({ ...progressRef.current, target: next });
        run(next, false);
      })
      .catch(() => {
        setCode(false);
        setBusy(false);
        setCodeProblem(t.cloud.cards.say.codeBad);
      });
  };

  const actionRef = useRef<HTMLDivElement>(null);
  const focusKey = `${action}:${teachShown ? "teach" : ""}`;
  useEffect(() => {
    const box = actionRef.current;
    if (box === null || (action === "none" && !teachShown)) return;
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
  }, [focusKey]);

  const snapshot = (): AskPageState => ({ page: "add", progress: progressRef.current, read, codeRun: codeRunRef.current, inviteEnd, nameProblem: nameProblem.current, line: null });

  const w = t.cloud.cards;
  const lastTry = join?.tries.at(-1)?.ssh ?? null;
  const busyWord =
    joining && lastTry !== null
      ? w.busy.connecting(lastTry)
      : redeeming
        ? w.busy.code
        : measuring || choosing
          ? w.busy.lines
          : busy && shownSsh !== null
            ? w.busy.connecting(shownSsh)
            : null;
  const facts: StepFacts = {
    ssh: shownSsh,
    verified: progress.verified,
    codeUsed: codeRun && links?.links[2]?.state === "ok",
    name: props.joined?.name ?? null,
    loginUnknown: links?.links[4]?.reason === "login-unknown",
    ownModel: links?.links[4]?.ownModel === true,
  };
  const items: StepItem[] = stepRowsOf(refused ? shownLinks : links).map((row) => ({
    id: row.id,
    name: rows.linkName[row.id],
    state: row.state,
    broken: row.reason !== null && row.reason !== "login-unknown",
    right: stepRightOf(row, facts, row.state === "current" ? busyWord : null, w, rows),
  }));
  const ta = t.cloud.teamAccount;
  const otherTeam = teamStage?.kind === "other-team";
  const reachableItem = stepRowsOf(links)
    .slice(0, 1)
    .map((row): StepItem => ({ id: row.id, name: rows.linkName[row.id], state: row.state, broken: true, right: stepRightOf(row, facts, null, w, rows) }))[0];
  if (otherTeam && reachableItem !== undefined) {
    items[0] = {
      ...reachableItem,
      broken: true,
      more: (
        <>
          <StepSay bad>{ta.taken}</StepSay>
          <StepActions>
            <button type="button" className="pv-btn line" data-focus data-team-action="change" onClick={repaste}>
              {ta.changeAccount}
            </button>
          </StepActions>
        </>
      ),
    };
  }

  const teamBody = (): React.ReactNode => {
    if (teamStage === null || teamStage.kind === "steps" || teamStage.kind === "other-team" || teamStage.kind === "done") return null;
    if (teamStage.kind === "check") return <StepSay>{ta.team.checking}</StepSay>;
    if (teamStage.kind === "add") return <StepSay>{ta.team.adding(target?.name ?? "")}</StepSay>;
    const next = teamFailureActionOf(teamStage.failure);
    return (
      <>
        <StepSay bad>{teamFailureSentenceOf(teamStage.failure, target?.name ?? "", ta.team, ta.taken, configUnreadableLine(t))}</StepSay>
        <StepActions>
          <button
            type="button"
            className="pv-btn line"
            data-focus
            data-team-action={next}
            onClick={() => {
              if (next !== "retry") return repaste();
              setTeamCheck(null);
              setTeamAdd(null);
            }}
          >
            {next === "retry" ? ta.team.retry : next === "change" ? ta.changeAccount : ta.team.back}
          </button>
        </StepActions>
      </>
    );
  };

  const actionBody = (): React.ReactNode => {
    if (otherTeam || (path === "team-join" && teamNote !== null)) return null;
    if (teamStage !== null && teamStage.kind !== "steps") return teamBody();
    if (teachShown && teach !== null && teachProbe !== null && shownSsh !== null) {
      return (
        <AgentTeachStep
          teach={teach}
          probe={teachProbe}
          ssh={shownSsh}
          computer={target?.name ?? shownSsh}
          configDir={null}
          snapshot={snapshot}
          onRecheck={() => {
            if (recheckAgent !== null) recheckAgent();
            else if (progressRef.current.target !== null) run(progressRef.current.target, false);
          }}
        />
      );
    }
    if (action === "connect" || action === "connect-again") {
      const find = (
        <FindField
          teamLogin={props.team !== null && props.team !== undefined && fresh && teamFor === null}
          text={text}
          read={read}
          existing={existing?.name ?? null}
          busy={busy}
          failure={action === "connect-again" && outcome !== null && !outcome.reachable && attempted !== null ? { outcome, ssh: attempted } : null}
          refused={configRefused}
          onText={(next) => {
            setText(next);
            const pasted = readInvitation(next);
            if (pasted.kind === "ok" && pasted.code !== undefined && !busy) connectWith(pasted);
          }}
          onConnect={connect}
          ask={askShownOf(action) ? snapshot : null}
        />
      );
      if (props.team === null || props.team === undefined || !fresh || teamFor !== null) return find;
      const team = props.team;
      return (
        <TeamAccountQuestion key={notLinux.length} notLinux={notLinux.length > 0} confirmed={teamChoice} onConfirm={setTeamChoice}>
          {teamChoice === "existing" ? (
            find
          ) : (
            <NewTeamAccount
              teamId={team.id}
              login={teamLogin}
              onLogin={setTeamLogin}
              computers={props.settings.computers}
              notLinux={notLinux}
              onNotLinux={(login) => {
                setNotLinux((before) => (before.includes(login) ? before : [...before, login]));
                setTeamChoice(null);
              }}
              onDone={(done) => {
                const found = readInvitation(done.address);
                if (found.kind !== "ok") return;
                setTeamFor({ teamId: done.teamId, account: done.account });
                setText(done.address);
                connectWith(found);
              }}
            />
          )}
        </TeamAccountQuestion>
      );
    }
    if (target === null || outcome === null) return null;
    if (action === "repaste") {
      return (
        <>
          {stopNote !== null && <StepSay bad>{stopNote}</StepSay>}
          <StepActions>
            <button type="button" className="pv-btn line" data-focus onClick={repaste}>
              {m.repaste}
            </button>
          </StepActions>
        </>
      );
    }
    if (askShownOf(action)) {
      return (
        <>
          <StepSay bad>{stopNote ?? failureSentenceOf(outcome, target.ssh, t)}</StepSay>
          <ErrorActions retry={{ label: rows.retry, busy: busy || redeeming, onRetry: retry }} snapshot={snapshot} />
        </>
      );
    }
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
    if (action === "send-key" && teamFor !== null) {
      return (
        <>
          <StepSay bad>{ta.notReady(teamFor.account)}</StepSay>
          <StepActions>
            <button type="button" className="pv-btn line" data-focus data-team-action="back" onClick={repaste}>
              {ta.action.back}
            </button>
          </StepActions>
        </>
      );
    }
    if (action === "send-key") return <AdmitStep ssh={target.ssh} invited={target.invited} busy={busy || redeeming} onCode={useCode} codeProblem={codeProblem} />;
    if (action === "name" && outcome.reachable) {
      const lineAdvice = afterAdvice ?? advice;
      return (
        <>
          {lineAdvice !== null && <StepSay>{lineAdvice}</StepSay>}
          <NameStep
          key={attempt}
          problemRef={nameProblem}
          target={target}
          probe={outcome}
          suggestion={joinSuggestion(me.name, props.settings.computers)}
          addRun={startAfter}
          onDone={props.onDone}
          {...(path === "team-join" ? { onName: teamJoin } : {})}
        />
        </>
      );
    }
    return null;
  };

  const mainBody = actionBody();
  const body = teamNote === null ? mainBody : (
    <>
      <StepSay>{teamNote}</StepSay>
      {mainBody}
    </>
  );
  return (
    <div className="cl-join" data-join-action={teachShown ? "teach" : action} data-shown-key={shownKey ?? undefined}>
      <StepList items={items} label={t.cloud.ask.page.add} current={<div className="cl-join-action" ref={actionRef}>{body}</div>} />
    </div>
  );
}

function failureSentenceOf(outcome: CloudProbe, ssh: string, t: ReturnType<typeof useT>): string {
  if (outcome.reachable) return t.cloud.rows.linkBroken[outcome.python3 ? "no-claude" : "no-python3"];
  const reason = outcome.reason;
  if (reason === "host-key" || reason === "host-key-changed" || reason === "no-key") return t.cloud.reason[reason](ssh);
  const port = portHintOf(ssh, reason, outcome.detail);
  const head = reason === "timeout" ? t.cloud.reason.timeout(ssh, false) : t.cloud.reason[reason](ssh);
  return `${head} ${nextStepOf(t.cloud, reason, outcome.detail)}${port === null ? "" : ` ${t.cloud.checkPort(port)}`}`;
}

function FindField(props: {
  text: string;
  read: InvitationRead;
  existing: string | null;
  busy: boolean;
  failure: { outcome: Extract<CloudProbe, { reachable: false }>; ssh: string } | null;
  /** 连之前就拒了（本机 remote.json 读不出来）：说的就是那一句 */
  refused: string | null;
  onText: (text: string) => void;
  onConnect: () => void;
  ask: (() => AskPageState) | null;
  /** 团队里加电脑、用已经建好的账号：没有邀请可贴，只要那个账号的登录 */
  teamLogin?: boolean;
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
  const field = (
    <textarea
      className="pv-input cl-paste"
      value={props.text}
      rows={1}
      spellCheck={false}
      data-focus
      aria-label={m.pasteLabel}
      placeholder={t.cloud.lines.addressPlaceholder}
      aria-invalid={read.kind === "address-problem" || read.kind === "two-addresses" || read.kind === "no-address" ? true : undefined}
      onChange={(event) => props.onText(event.target.value)}
      onKeyDown={(event) => {
        if (!isFieldSubmitKey(event, "enter")) return;
        event.preventDefault();
        props.onConnect();
      }}
    />
  );
  return (
    <div className="cl-find">
      <StepSay bad={props.refused !== null || props.failure !== null}>
        {props.refused ?? (props.failure === null ? (props.teamLogin === true ? t.cloud.teamAccount.existingLogin : t.cloud.cards.say.address) : failureSentenceOf(props.failure.outcome, props.failure.ssh, t))}
      </StepSay>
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
      {props.ask === null ? (
        <StepActions>
          {field}
          {connectButton}
        </StepActions>
      ) : (
        <>
          <StepActions>{field}</StepActions>
          <ErrorActions retry={null} snapshot={props.ask}>
            {connectButton}
          </ErrorActions>
        </>
      )}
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
      <StepSay>{sentence}</StepSay>
      {read.route === "tailscale" && <TailscaleSteps computer={computer} address={read.ssh} copyAll={false} theirs={false} inAddFlow />}
    </div>
  );
}

/** 不在主窗口里就没有右栏终端，只能复制 */
export function TerminalButton(props: { label: string; build: (shell: ShellKind) => string | null; primary?: boolean; onRun?: () => void }) {
  const t = useT();
  const runIn = useContext(RunInTerminalContext);
  const local = props.build(shellKindOf("", api.platform));
  if (local === null) return null;
  if (runIn === null) return <CopyButton text={local} label={t.cloud.cards.action.copyCommand} />;
  return (
    <button
      type="button"
      className="pv-btn line"
      data-focus={props.primary || undefined}
      data-terminal-run
      onClick={() => {
        runIn((shell) => props.build(shellKindOf(shell, api.platform)) ?? "");
        props.onRun?.();
      }}
    >
      <Icon name={FEATURE_ICON.terminal} size={14} strokeWidth={1.8} />
      {props.label}
    </button>
  );
}

function AdmitStep(props: { ssh: string; invited: boolean; busy: boolean; onCode: (code: string) => void; codeProblem: string | null }) {
  const t = useT();
  const w = t.cloud.cards;
  const [local, , setKey] = useLocalKey();
  const [auth, setAuth] = useState<{ state: "checking" } | CloudAuthMethods>({ state: "checking" });
  const [coding, setCoding] = useState(false);
  const runIn = useContext(RunInTerminalContext);
  useEffect(() => {
    let live = true;
    setAuth({ state: "checking" });
    api.remoteSetup
      .authMethodsAt({ ssh: props.ssh })
      .then((next) => live && setAuth(next))
      .catch((cause: unknown) => live && setAuth({ state: "unknown", detail: errorText(cause) }));
    return () => {
      live = false;
    };
  }, [props.ssh]);
  const key = local.state === "ready" && local.key !== null ? local.key.line : null;
  if (!admitWaitingShown(local) || key === null) return <LocalKeyPanel local={local} onGenerated={setKey} note="" primary={false} />;
  if (coding) return <CodeField busy={props.busy} problem={props.codeProblem} onUse={props.onCode} onCancel={() => setCoding(false)} />;
  const offer = admitOfferOf(auth);
  const codeButton = (
    <button type="button" className="pv-btn line" onClick={() => setCoding(true)}>
      {w.action.useCode}
    </button>
  );
  return (
    <>
      <StepSay>{offer === "checking" ? w.say.checkingAuth : offer === "ask-manager" ? w.say.askManager(props.invited) : runIn === null ? w.say.passwordCopy : w.say.password}</StepSay>
      <StepActions>
        {codeButton}
        {offer === "ask-manager" && <CopyButton text={key} label={t.cloud.rows.copyKey} />}
        {offer === "terminal" && <TerminalButton label={w.action.password} build={(shell) => passwordKeyCommand(props.ssh, key, shell)} primary />}
      </StepActions>
    </>
  );
}

/** 码只交给 inviteHold：它等于一把钥匙，不进日志和别处 */
function CodeField(props: { busy: boolean; problem: string | null; onUse: (code: string) => void; onCancel: () => void }) {
  const t = useT();
  const w = t.cloud.cards;
  const [text, setText] = useState("");
  const decoded = decodeInviteCode(text);
  const use = (): void => {
    if (decoded === null || props.busy) return;
    props.onUse(encodeInviteCode(decoded));
  };
  const bad = text.trim() !== "" && decoded === null;
  return (
    <>
      <StepSay bad={props.problem !== null}>{props.problem ?? w.say.code}</StepSay>
      {bad && (
        <span className="cloud-field-hint" data-bad role="status">
          {w.say.codeBad}
        </span>
      )}
      <StepActions>
        <input
          className="pv-input cl-code-input"
          value={text}
          spellCheck={false}
          autoComplete="off"
          data-focus
          aria-label={w.codeLabel}
          placeholder={w.codeLabel}
          aria-invalid={bad || undefined}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (isFieldSubmitKey(event, "enter")) use();
            else if (event.key === "Escape" && text !== "") {
              event.stopPropagation();
              setText("");
            }
          }}
        />
        <button type="button" className="pv-btn line" disabled={decoded === null || props.busy} onClick={use}>
          {props.busy && <Icon name="loader-circle" size={14} spin />}
          {w.action.confirm}
        </button>
        <button type="button" className="pv-btn line" onClick={props.onCancel}>
          {t.cloud.cancel}
        </button>
      </StepActions>
    </>
  );
}

export function AgentTeachStep(props: {
  teach: NonNullable<ReturnType<typeof agentTeachOf>>;
  probe: Reachable;
  ssh: string;
  computer: string;
  configDir: string | null;
  snapshot: () => AskPageState;
  onRecheck: () => void;
  /** 「装哪种智能体」这个问题已经由外面当标题画了（电脑卡上那一块） */
  asked?: boolean;
  /** 同一张卡上有 Orbita 自己那一行（电脑卡的「智能体」页） */
  orbitaRow?: boolean;
}) {
  const t = useT();
  const w = t.cloud.cards;
  const { teach, probe } = props;
  const claude = probe.claudePath;
  const loginDir = probe.loginDir?.dir ?? probe.loginDirs[0]?.dir ?? null;
  const noClaude = teach.kind === "install" && teach.missing === "claude";
  const say = teach.kind === "login" ? w.say.login(props.computer) : w.say.install(props.computer, "python3");
  return (
    <>
      {noClaude ? (
        <AgentPicker ssh={props.ssh} computer={props.computer} probe={probe} configDir={props.configDir} asked={props.asked === true} orbitaRow={props.orbitaRow === true} onRecheck={props.onRecheck} />
      ) : (
        <StepSay bad>{say}</StepSay>
      )}
      <ErrorActions retry={null} snapshot={props.snapshot}>
        {teach.kind === "login" && claude !== null ? (
          <TerminalButton label={w.action.loginThere} build={(shell) => sshSessionCommand(props.ssh, shell, claudeLoginRemote(claude, loginDir, probe.home))} primary />
        ) : noClaude ? null : (
          <TerminalButton label={w.action.connectThere} build={(shell) => sshSessionCommand(props.ssh, shell)} primary />
        )}
      </ErrorActions>
    </>
  );
}

export function NamePicker(props: { view: NameFormView; onPick: (personId: string | null) => void; onConfirm: (choice: { personId: string; name: string }) => void }) {
  const t = useT();
  const { view } = props;
  if (view.names.length === 0) return null;
  const current = view.choice?.personId ?? null;
  return (
    <div className="join-adopt" data-adopt>
      <StepSay>{t.cloud.adoptIntro}</StepSay>
      <div className="cl-name-pick">
        {view.names.map((person) => (
          <button
            key={person.id}
            type="button"
            className="pv-btn line cl-name-pick-name"
            title={person.name}
            disabled={person.disabled}
            aria-pressed={person.picked}
            onClick={() => props.onPick(pickAfter(current, person.id))}
          >
            <Icon name="user" size={14} strokeWidth={1.8} />
            <span className="cl-name-pick-text">{person.name}</span>
          </button>
        ))}
        <button
          type="button"
          className="pv-btn line cl-name-pick-confirm"
          data-role="adopt"
          disabled={!view.confirm.enabled}
          onClick={() => view.choice !== null && props.onConfirm(view.choice)}
        >
          {view.confirm.spinning && <Icon name="loader-circle" size={14} spin />}
          {t.cloud.cards.action.confirm}
        </button>
      </div>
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
  /** 团队邀请：起好的名字交给团队那边加入；回一句没成的话，成了是 null */
  onName?: (name: string) => Promise<string | null>;
}) {
  const t = useT();
  const { target, probe } = props;
  const prefill = props.probe.me?.name ?? props.suggestion;
  const [name, setName] = useState(prefill);
  const [typed, setTyped] = useState(false);
  useEffect(() => {
    if (!typed) setName(prefill);
  }, [prefill, typed]);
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
  const view = nameFormOf({ people: probe.people, meId: probe.me?.id ?? null, pickedId, renaming: false, busy: saving });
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
    const { onName } = props;
    if (onName !== undefined && "name" in identity) {
      onName(identity.name)
        .then((failed) => {
          if (failed === null) return;
          setSaving(false);
          setProblem(failed);
        })
        .catch((cause: unknown) => {
          setSaving(false);
          setProblem(errorText(cause));
        });
      return;
    }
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
        } else setProblem(nameFailedLine(outcome.failure, target.name, t));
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
      <StepSay>{t.cloud.rows.todo.named}</StepSay>
      {hint !== null && (
        <span className="cloud-field-hint" data-bad role="alert">
          {hint}
        </span>
      )}
      <StepActions>
        <input
          className="pv-input cloud-me-input"
          data-focus
          value={name}
          aria-label={t.cloud.identityLabel}
          placeholder={t.cloud.identityPlaceholder}
          aria-invalid={hint !== null ? true : undefined}
          onChange={(event) => {
            setName(event.target.value);
            setTyped(true);
            setProblem(null);
            setPickedId(null);
          }}
          onKeyDown={(event) => {
            if (isFieldSubmitKey(event, "enter")) save();
          }}
        />
        <button type="button" className="pv-btn line" data-role="save" disabled={!valid || saving} onClick={save}>
          {saving && pickedId === null && <Icon name="loader-circle" size={14} spin />}
          {t.cloud.cards.action.save}
        </button>
      </StepActions>
      {props.onName === undefined && <NamePicker view={view} onPick={setPickedId} onConfirm={(choice) => submit({ personId: choice.personId }, choice.name)} />}
    </div>
  );
}
