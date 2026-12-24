/**
 * 添加互联电脑的四步（2026-12-24，React 无关，配测试）：找到互联电脑 / 确认是这台 / 让互联电脑认识你 / 起个名字。
 *
 * 四步从一开始就都摆着、顺序固定。哪一步是「现在」只由已经确立的事实定：
 * - 找到了（target）：ssh 到得了服务器——通了，或者停在认证这一边（不接受钥、第一次连、主机密钥变了）；
 * - 确认是这台（verified）：ssh 过了主机密钥这一关（通了或不接受钥）。怎么过的：与邀请一致 / 人核对过 / 本机以前就记着；
 * - 认识你了（admitted）：通了；
 * - 剩下起名。
 * 邀请里带指纹、本机却早就记着这台主机（ssh 不再问）：不因为本机认得就打勾——主进程拿本机记着的那几把跟邀请比
 * （hostKeyRecorded）：一致才是「和邀请里写的一致」；对不上就停在第 2 步（mismatch）；读不出才照旧算「以前确认过」。
 * 最近一次探测的结果（outcome）只决定「现在」那一步里显示什么。第 3 步自己隔一会儿再看一次（quiet）：
 * 那几次没到得了服务器（线路慢、超时）就当没发生——不闪错、不把已经打的勾收回去。
 *
 * 还没加完的那一条（CloudPendingAddition）从这里来：找到之后就记下，第 2 步过了再记一次怎么过的；
 * 「继续」从那一条接着走，已经确立的照样打勾，再探一次把能重新核对的核对一遍。
 * 改版前加上、还没起名的互联电脑（remote.json 里 me 为空）同样算没加完，停在第 4 步。
 */
import {
  isCloudComputerName,
  sameSshAddress,
  type CloudComputer,
  type CloudHostKeyRecorded,
  type CloudHostVerified,
  type CloudPendingAddition,
  type CloudProbe,
} from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import { defaultComputerName, uniqueComputerName } from "./setup-guide.ts";

export type StepId = "find" | "verify" | "admit" | "name";

export const STEPS: readonly StepId[] = ["find", "verify", "admit", "name"];

type StepState = "done" | "current" | "later";

/** 要加的这一台 */
export interface JoinTarget {
  ssh: string;
  /** 显示名（邀请里带的或从地址推的，已与本机的名字去过重） */
  name: string;
  /** 邀请里写着的主机指纹；空 = 第 2 步由人自己核对 */
  fingerprints: string[];
  /** 是从邀请来的（第 3 步说「发给邀请你的人」）；手填地址的说「发给管这台互联电脑的人」 */
  invited: boolean;
  /** 改版前已经存进 remote.json、还没起名的那一台；新加的是 null（起好名字才存） */
  computerId: string | null;
}

export interface JoinProgress {
  target: JoinTarget | null;
  verified: CloudHostVerified | null;
  /** 这一次添加里刚记下了主机指纹（怎么核对的）：ssh 接着过了这一关，第 2 步就按它打勾 */
  trusted: "invitation" | "manual" | null;
  admitted: boolean;
  outcome: CloudProbe | null;
  /** 本机记着的主机密钥和邀请里写的对不上（原话，只进「看原话」）：停在第 2 步 */
  mismatch: string | null;
}

export function startProgress(): JoinProgress {
  return { target: null, verified: null, trusted: null, admitted: false, outcome: null, mismatch: null };
}

/** 「继续」：还没加完的那一条，或改版前加上、还没起名的那台 */
export type JoinResume = { kind: "pending"; addition: CloudPendingAddition } | { kind: "computer"; computer: CloudComputer };

export function resumeProgress(resume: JoinResume): JoinProgress {
  if (resume.kind === "pending") {
    const { addition } = resume;
    return {
      target: { ssh: addition.ssh, name: addition.name, fingerprints: [...addition.fingerprints], invited: addition.fingerprints.length > 0, computerId: null },
      // 邀请里带指纹、上次却只是「以前确认过」（那时读不出本机记着的）：这次再比一遍
      verified: addition.verified === "known" && addition.fingerprints.length > 0 ? null : addition.verified,
      trusted: null,
      admitted: false,
      outcome: null,
      mismatch: null,
    };
  }
  const { computer } = resume;
  // 已经存下的那台：以前连通过才会被存下，前三步先照样打勾，探一次再说
  return {
    target: { ssh: computer.ssh, name: computer.name, fingerprints: [], invited: false, computerId: computer.id },
    verified: "known",
    trusted: null,
    admitted: true,
    outcome: null,
    mismatch: null,
  };
}

/** ssh 到得了服务器：通了，或停在认证这一边 */
function reachedServer(probe: CloudProbe): boolean {
  return probe.reachable || probe.reason === "no-key" || probe.reason === "host-key" || probe.reason === "host-key-changed";
}

/**
 * 这一次探测过了主机密钥这一关、第 2 步却还没过（这一次也没刚记下）、邀请里又带着指纹：要先拿本机记着的那几把比一比
 * （回要比的那一台；不用比是 null）。调用方问过主进程，把回答交给 applyProbe 的 recorded
 */
export function recordedCheckFor(progress: JoinProgress, probe: CloudProbe, candidate?: JoinTarget): JoinTarget | null {
  const target = progress.target ?? candidate ?? null;
  if (target === null || target.fingerprints.length === 0 || progress.verified !== null || progress.trusted !== null) return null;
  return probe.reachable || probe.reason === "no-key" ? target : null;
}

/**
 * 探了一次之后。candidate：第 1 步正要连的那一台（还没找到时用它）。
 * quiet：第 3 步自己再看的那一次——没到得了服务器就什么都不变。
 * recorded：recordedCheckFor 要比的时候，主进程的回答（一致 / 对不上 / 读不出）。要比却没给，当读不出
 */
export function applyProbe(
  progress: JoinProgress,
  probe: CloudProbe,
  options: { candidate?: JoinTarget; quiet?: boolean; recorded?: CloudHostKeyRecorded } = {},
): JoinProgress {
  if (!reachedServer(probe)) return options.quiet === true ? progress : { ...progress, outcome: probe };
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

/** 刚记下了主机指纹（接着要再探一次）：怎么核对的 */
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

/**
 * 每一步标题下面那一行：做完的说确立了什么；后面的说它是做什么的；「现在」的只有第 1 步有一句（其余的内容自己说）
 */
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

/** 从上一刻到这一刻新打上勾的那几步（读屏软件礼貌地念一遍） */
export function newlyDone(before: JoinProgress, after: JoinProgress): StepId[] {
  return STEPS.filter((step) => stepState(before, step) !== "done" && stepState(after, step) === "done");
}

/** 标题：知道名字了（邀请里带的，或已经找到的那台）就是「加入 名字」，否则是「添加互联电脑」 */
export function headingOf(progress: JoinProgress, pastedName: string | null, m: JoinMessages, addTitle: string): string {
  const name = progress.target?.name ?? pastedName;
  return name === null ? addTitle : m.title(name);
}

/**
 * 第 3 步自己再看一次之前等多久（从进入第 3 步算）：头 2 分钟每 5 秒（对方多半正对着消息在加）、
 * 10 分钟内每 15 秒、1 小时内每分钟、再往后每 5 分钟（开着这一屏等一天也不吵）
 */
export function recheckDelayMs(elapsedMs: number): number {
  if (elapsedMs < 2 * 60_000) return 5_000;
  if (elapsedMs < 10 * 60_000) return 15_000;
  if (elapsedMs < 60 * 60_000) return 60_000;
  return 5 * 60_000;
}

/** 要记下的那一条：找到了、又不是已经存下的那台才记 */
export function pendingRecordOf(progress: JoinProgress): CloudPendingAddition | null {
  const { target } = progress;
  if (target === null || target.computerId !== null) return null;
  return { ssh: target.ssh, name: target.name, fingerprints: [...target.fingerprints], verified: progress.verified };
}

/** 显示名：邀请里带的（合格的话，与本机的名字去重）；没有就从地址推 */
export function displayNameFor(invited: string | null, ssh: string, taken: readonly string[]): string {
  if (invited !== null && isCloudComputerName(invited)) return uniqueComputerName(invited.trim(), taken);
  return defaultComputerName(ssh, taken);
}

/** 设置 › 互联 列表里一行「还没加完」 */
export type UnfinishedRow = { kind: "pending"; addition: CloudPendingAddition } | { kind: "computer"; computer: CloudComputer };

/** 加完了的（起好了名字的）才是卡片 */
export function finishedComputers(computers: readonly CloudComputer[]): CloudComputer[] {
  return computers.filter((computer) => computer.me !== null);
}

/**
 * 还没加完的：改版前加上、还没起名的那几台，加上本机记着的那几条（地址已经是一台存下的互联电脑的不算——
 * 那一条是另一处已经加完了留下的）
 */
export function unfinishedRows(computers: readonly CloudComputer[], pending: readonly CloudPendingAddition[]): UnfinishedRow[] {
  const unnamed: UnfinishedRow[] = computers.filter((computer) => computer.me === null).map((computer) => ({ kind: "computer", computer }));
  const stillPending: UnfinishedRow[] = pending
    .filter((addition) => !computers.some((computer) => sameSshAddress(computer.ssh, addition.ssh)))
    .map((addition) => ({ kind: "pending", addition }));
  return [...unnamed, ...stillPending];
}
