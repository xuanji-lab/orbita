/**
 * 哪一步是「现在」只由已经确立的事实定；最近一次探测（outcome）只决定那一步里显示什么。
 * 邀请里带指纹时，本机早就记着这台主机也不直接打勾：拿本机记着的跟邀请比（hostKeyRecorded），读不出才算「以前确认过」。
 */
import {
  isCloudComputerName,
  sameSshAddress,
  type CloudComputer,
  type CloudHostKeyRecorded,
  type CloudHostVerified,
  type CloudPendingAddition,
  type CloudPerson,
  type CloudProbe,
} from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import { defaultComputerName, uniqueComputerName } from "./setup-guide.ts";

export type StepId = "find" | "verify" | "admit" | "name";

export const STEPS: readonly StepId[] = ["find", "verify", "admit", "name"];

type StepState = "done" | "current" | "later";

export interface JoinTarget {
  ssh: string;
  /** 已与本机的名字去过重 */
  name: string;
  /** 空 = 第 2 步由人自己核对 */
  fingerprints: string[];
  /** 第 3 步据此说「发给邀请你的人」还是「发给管这台互联电脑的人」 */
  invited: boolean;
  /** 旧版存进 remote.json、还没起名的那一台；新加的是 null（起好名字才存） */
  computerId: string | null;
  /** 贴进来的邀请带着邀请码、主进程收好了临时钥匙：第 3 步用它让互联电脑认识本机，不用人把公钥发过去 */
  invite?: { expiresAt: number };
}

export interface JoinProgress {
  target: JoinTarget | null;
  verified: CloudHostVerified | null;
  /** 这一次添加里刚记下了主机指纹：ssh 接着过了这一关，第 2 步就按它打勾 */
  trusted: "invitation" | "manual" | null;
  admitted: boolean;
  outcome: CloudProbe | null;
  /** 原话，只进「看原话」 */
  mismatch: string | null;
}

export function startProgress(): JoinProgress {
  return { target: null, verified: null, trusted: null, admitted: false, outcome: null, mismatch: null };
}

export type JoinResume = { kind: "pending"; addition: CloudPendingAddition } | { kind: "computer"; computer: CloudComputer };

export function resumeProgress(resume: JoinResume): JoinProgress {
  if (resume.kind === "pending") {
    const { addition } = resume;
    return {
      target: {
        ssh: addition.ssh,
        name: addition.name,
        fingerprints: [...addition.fingerprints],
        invited: addition.fingerprints.length > 0 || addition.invite !== undefined,
        computerId: null,
        ...(addition.invite === undefined ? {} : { invite: { expiresAt: addition.invite.expiresAt } }),
      },
      // 上次只是「以前确认过」（那时读不出本机记着的）：这次再比一遍
      verified: addition.verified === "known" && addition.fingerprints.length > 0 ? null : addition.verified,
      trusted: null,
      admitted: false,
      outcome: null,
      mismatch: null,
    };
  }
  const { computer } = resume;
  // 以前连通过才会被存下，前三步先照样打勾，探一次再说
  return {
    target: { ssh: computer.ssh, name: computer.name, fingerprints: [], invited: false, computerId: computer.id },
    verified: "known",
    trusted: null,
    admitted: true,
    outcome: null,
    mismatch: null,
  };
}

function reachedServer(probe: CloudProbe): boolean {
  return probe.reachable || probe.reason === "no-key" || probe.reason === "host-key" || probe.reason === "host-key-changed";
}

/** 不用比时回 null；调用方问过主进程，把回答交给 applyProbe 的 recorded */
export function recordedCheckFor(progress: JoinProgress, probe: CloudProbe, candidate?: JoinTarget): JoinTarget | null {
  const target = progress.target ?? candidate ?? null;
  if (target === null || target.fingerprints.length === 0 || progress.verified !== null || progress.trusted !== null) return null;
  return probe.reachable || probe.reason === "no-key" ? target : null;
}

/**
 * quiet：第 3 步自己再看的那一次，没到得了服务器就什么都不变（不闪错、不收回已经打的勾）。
 * recorded：要比却没给，当读不出
 */
export function applyProbe(
  progress: JoinProgress,
  probe: CloudProbe,
  options: { candidate?: JoinTarget; quiet?: boolean; recorded?: CloudHostKeyRecorded } = {},
): JoinProgress {
  if (!reachedServer(probe)) {
    if (options.quiet === true) return progress;
    // 带码的邀请连不上也先记下来（未完成的那一行里留着），线路通了再接着用
    const held = progress.target ?? (options.candidate?.invite === undefined ? null : options.candidate);
    return { ...progress, target: held, outcome: probe };
  }
  const target = progress.target ?? options.candidate ?? null;
  if (target === null) return { ...progress, outcome: probe };
  if (probe.reachable || probe.reason === "no-key") {
    let verified = progress.verified ?? progress.trusted;
    if (verified === null && recordedCheckFor(progress, probe, target) !== null) {
      if (options.recorded?.kind === "mismatch") return { ...progress, target, verified: null, admitted: false, outcome: probe, mismatch: options.recorded.detail };
      verified = options.recorded?.kind === "match" ? "invitation" : "known";
    }
    return { ...progress, target, verified: verified ?? "known", admitted: probe.reachable, outcome: probe, mismatch: null };
  }
  // 第一次连 / 主机密钥变了：第 2 步重新成了「现在」
  return { ...progress, target, verified: null, admitted: false, outcome: probe, mismatch: null };
}

export function trustedHost(progress: JoinProgress, how: "invitation" | "manual"): JoinProgress {
  return { ...progress, trusted: how };
}

export function currentStep(progress: JoinProgress): StepId {
  if (progress.target === null) return "find";
  if (progress.verified === null) return "verify";
  if (!progress.admitted) return "admit";
  return "name";
}

export function stepState(progress: JoinProgress, step: StepId): StepState {
  const current = STEPS.indexOf(currentStep(progress));
  const at = STEPS.indexOf(step);
  return at < current ? "done" : at === current ? "current" : "later";
}

type JoinMessages = Messages["cloud"]["join"];

export function stepLine(progress: JoinProgress, step: StepId, m: JoinMessages): string | null {
  const state = stepState(progress, step);
  if (state === "later") {
    return step === "verify" ? m.verifyLater : step === "admit" ? m.admitLater : step === "name" ? m.nameLater : null;
  }
  if (state === "current") return step === "find" ? m.findHint : null;
  if (step === "find") return progress.target === null ? null : m.found(progress.target.ssh);
  if (step === "verify") {
    return progress.verified === "invitation" ? m.verifiedInvitation : progress.verified === "manual" ? m.verifiedManual : m.verifiedKnown;
  }
  if (step === "admit") return m.admitted;
  return null;
}

/** 给读屏软件礼貌地念一遍 */
export function newlyDone(before: JoinProgress, after: JoinProgress): StepId[] {
  return STEPS.filter((step) => stepState(before, step) !== "done" && stepState(after, step) === "done");
}

export function headingOf(progress: JoinProgress, pastedName: string | null, m: JoinMessages, addTitle: string): string {
  const name = progress.target?.name ?? pastedName;
  return name === null ? addTitle : m.title(name);
}

/** 第 3 步的「正在等对方加上」：有了一把能发出去的公钥才有人可等；还在读、读不出、没有钥匙时都不画 */
export function admitWaitingShown(local: { state: "loading" } | { state: "failed" } | { state: "ready"; key: unknown }): boolean {
  return local.state === "ready" && local.key !== null;
}

/** 头 2 分钟对方多半正对着消息在加，问得勤；往后越来越疏，开着这一屏等一天也不吵 */
export function recheckDelayMs(elapsedMs: number): number {
  if (elapsedMs < 2 * 60_000) return 5_000;
  if (elapsedMs < 10 * 60_000) return 15_000;
  if (elapsedMs < 60 * 60_000) return 60_000;
  return 5 * 60_000;
}

export function pendingRecordOf(progress: JoinProgress): CloudPendingAddition | null {
  const { target } = progress;
  if (target === null || target.computerId !== null) return null;
  return {
    ssh: target.ssh,
    name: target.name,
    fingerprints: [...target.fingerprints],
    verified: progress.verified,
    ...(target.invite === undefined ? {} : { invite: { expiresAt: target.invite.expiresAt } }),
  };
}

/** 到了第 3 步、互联电脑说还不认得本机、手里有码：该拿临时钥匙去登记了 */
export function redeemDue(progress: JoinProgress): boolean {
  const { outcome } = progress;
  return (
    currentStep(progress) === "admit" &&
    progress.target?.invite !== undefined &&
    outcome !== null &&
    !outcome.reachable &&
    outcome.reason === "no-key"
  );
}

export function withoutInvite(progress: JoinProgress): JoinProgress {
  const { target } = progress;
  if (target?.invite === undefined) return progress;
  const { invite: _dropped, ...rest } = target;
  return { ...progress, target: rest };
}

/** 按码走的那一次：前三步收成一行，到了起名字那一步它就是做完了 */
export function inviteLineState(progress: JoinProgress): "current" | "done" {
  return currentStep(progress) === "name" ? "done" : "current";
}

export function displayNameFor(invited: string | null, ssh: string, taken: readonly string[]): string {
  if (invited !== null && isCloudComputerName(invited)) return uniqueComputerName(invited.trim(), taken);
  return defaultComputerName(ssh, taken);
}

export type UnfinishedRow = { kind: "pending"; addition: CloudPendingAddition } | { kind: "computer"; computer: CloudComputer };

export function finishedComputers(computers: readonly CloudComputer[]): CloudComputer[] {
  return computers.filter((computer) => computer.me !== null);
}

/** 地址已经是一台存下的互联电脑的不算：那一条是另一处已经加完了留下的 */
export function unfinishedRows(computers: readonly CloudComputer[], pending: readonly CloudPendingAddition[]): UnfinishedRow[] {
  const unnamed: UnfinishedRow[] = computers.filter((computer) => computer.me === null).map((computer) => ({ kind: "computer", computer }));
  const stillPending: UnfinishedRow[] = pending
    .filter((addition) => !computers.some((computer) => sameSshAddress(computer.ssh, addition.ssh)))
    .map((addition) => ({ kind: "pending", addition }));
  return [...unnamed, ...stillPending];
}

/** 起名那一步：已有的名字不用展开就摆着，点一个先在原地问一句；等确认时框旁的按钮退成次要的，一屏上不会同时有两个主操作 */
export interface NameFormView {
  /** 空 = 不出「在别的设备上用过这台？」那一行 */
  names: { id: string; name: string; picked: boolean }[];
  confirm: { personId: string; name: string } | null;
  saveIsPrimary: boolean;
}

/** renaming：改名时不给认领，认领只在第一次起名时有意义 */
export function nameFormOf(input: { people: readonly CloudPerson[]; meId: string | null; pickedId: string | null; renaming: boolean }): NameFormView {
  const names = input.renaming
    ? []
    : input.people.filter((person) => person.id !== input.meId).map((person) => ({ id: person.id, name: person.name, picked: person.id === input.pickedId }));
  const picked = names.find((entry) => entry.picked);
  return {
    names,
    confirm: picked === undefined ? null : { personId: picked.id, name: picked.name },
    saveIsPrimary: picked === undefined,
  };
}
