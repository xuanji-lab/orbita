/**
 * renderer 侧的两道时限判定 + 硬超时回滚（与 main/docx/edit-pending.ts 对称）。
 *
 * renderer 是**真正动编辑器**的那一端，所以两道时限在这里的含义是：
 *   - 软 deadline 之前才允许开始写（含 not-ready 的每次重试）；过了就一个字都别写，
 *     回 busy 并**明确**告诉模型「没写」——不能让它以为写了一半；
 *   - apply 回来之后若已越过硬 deadline，主进程那边已经回了 busy；这时写进文档的修订
 *     必须整组回滚，并且**不 markDirty / 不触发自动保存**（回执报 busy，文档回到原样）。
 *
 * 全是纯函数 + 注入的 now：这三段时间不该靠真等 60 秒来测。
 */
import type { DocxEditDeadlines, DocxEditGroup, DocxEditOutcome } from "@shared/docx";

/** 软 deadline 已过（含正好到点）：不许再开始一次写入 / 重试 */
export function softDeadlinePassed(deadlines: DocxEditDeadlines, now: number = Date.now()): boolean {
  return now >= deadlines.softDeadline;
}

/** 硬 deadline 已过：主进程不再等这次写入了 */
export function hardDeadlinePassed(deadlines: DocxEditDeadlines, now: number = Date.now()): boolean {
  return now > deadlines.hardDeadline;
}

/** 请求在开始写入前就已过期：可以断言「一个字都没写」 */
export function expiredEditOutcome(): DocxEditOutcome {
  return {
    ok: false,
    reason: "busy",
    notWritten: true,
    error:
      "这条写入请求到编辑器手里时已经过了软时限，一个字都没有写进文档。" +
      "请先读一遍文档确认现状，再重新发起；也可以让用户重试。",
  };
}

/** 写入越过了硬 deadline、已确认整组回滚：文档没有被改动，但主进程已经回了 busy */
export function rolledBackEditOutcome(groups: number): DocxEditOutcome {
  return {
    ok: false,
    reason: "busy",
    error:
      `编辑器写入了 ${groups} 组修订，但回执越过硬时限，这些改动已全部回滚，文档没有被改动。` +
      "请先读一遍文档确认现状，再决定是否重试，不要直接重复同一条修改。",
  };
}

/** 回滚没能确认全部撤下：状态不确定，不得宣称「已全部回滚」 */
export function rollbackFailedEditOutcome(report: RollbackReport): DocxEditOutcome {
  const remaining =
    report.remaining.length > 0 ? `文档里仍可能残留这些修订：${report.remaining.join(", ")}。` : "";
  return {
    ok: false,
    reason: "engine",
    error:
      `写入越过了硬时限，但只确认撤下 ${report.rolledBack}/${report.attempted} 组修订（回滚未成功）。` +
      `${remaining}改动是否已撤销不确定：不要直接重复同一条修改，先读一遍文档（read_docx），` +
      "并让用户在审阅条里检查是否还有残留修订。",
  };
}

/** apply 之后该干什么：接受（照常记账）/ 回滚（硬 deadline 已过）/ 如实报告失败 */
export type AgentApplyDecision =
  | { kind: "accept"; groups: DocxEditGroup[]; skipped: number }
  | { kind: "rollback"; groups: DocxEditGroup[]; outcome: DocxEditOutcome }
  | { kind: "report"; outcome: DocxEditOutcome };

export function decideAgentApply(
  outcome: DocxEditOutcome,
  deadlines: DocxEditDeadlines,
  now: number = Date.now(),
): AgentApplyDecision {
  if (outcome.ok === false) return { kind: "report", outcome };
  if (hardDeadlinePassed(deadlines, now)) {
    // 越过 renderer 自己允许接受写入的界线：这一次写入不能留（也不标脏、不自动保存）。
    // 回执里带上这个决定时刻，主进程据此确认「越线后已回滚」而不是误判为成功。
    return { kind: "rollback", groups: outcome.groups, outcome: rolledBackEditOutcome(outcome.groups.length) };
  }
  return { kind: "accept", groups: outcome.groups, skipped: outcome.skipped.length };
}

/** 回滚只需要 ref 上的这些方法：测试不必造整份 DocxEditorRef */
export interface RevisionRejector {
  rejectAIEditOperation: (revisionIds: readonly number[]) => boolean;
  /** 引擎此刻的修订清单；有它才能读回确认，没有就只能信 reject 的返回值 */
  getTrackedChanges?: () => readonly { id: number }[];
}

/** 一次整组回滚的结果。`ok:false` = 有组没确认撤下，调用方不得宣称「已全部回滚」 */
export interface RollbackReport {
  ok: boolean;
  /** 需要回滚的组数（revisionIds 非空） */
  attempted: number;
  /** 确认已撤下的组数 */
  rolledBack: number;
  /** 读回仍存在的 revisionIds */
  remaining: number[];
  /** reject 明确返回 false 或抛错的次数（0 = 每次都声称成功） */
  failedRejects: number;
  /** 给日志 / 排查用的原始说明；成功的回滚是 null */
  error: string | null;
}

/**
 * 整组回滚：一次 replace 的删除侧 + 插入侧必须一起拒，否则留下半条修订。
 *
 * **不能只看调用完就宣布成功**（2026-12-14 验收）：`rejectAIEditOperation` 会返回 false，
 * 也可能抛错；引擎返回 true 之后修订仍可能留在清单里。所以逐组检查返回值，并用
 * `getTrackedChanges()` 读回确认这些 revisionIds 真的消失了。有读回时以读回为准；
 * 没有读回能力的宿主只能信返回值（如实列在报告里）。
 */
export function rollbackAgentGroups(
  ref: RevisionRejector,
  groups: readonly DocxEditGroup[],
): RollbackReport {
  const attemptedGroups = groups.filter((group) => group.revisionIds.length > 0);
  const rejected = new Set<DocxEditGroup>();
  let failedRejects = 0;
  const notes: string[] = [];
  for (const group of attemptedGroups) {
    try {
      if (ref.rejectAIEditOperation(group.revisionIds) === true) {
        rejected.add(group);
      } else {
        failedRejects += 1;
        notes.push(`拒绝修订 ${group.revisionIds.join(",")} 返回 false`);
      }
    } catch (cause) {
      failedRejects += 1;
      notes.push(
        `拒绝修订 ${group.revisionIds.join(",")} 时引擎报错：${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  let present: Set<number> | null = null;
  if (typeof ref.getTrackedChanges === "function") {
    try {
      present = new Set(ref.getTrackedChanges().map((change) => change.id));
    } catch (cause) {
      notes.push(`读取修订清单失败：${cause instanceof Error ? cause.message : String(cause)}`);
      present = null;
    }
  }

  const stillPresent = (group: DocxEditGroup): number[] =>
    present === null ? [] : group.revisionIds.filter((id) => present.has(id));
  const rolledBack = attemptedGroups.filter((group) =>
    present === null ? rejected.has(group) : stillPresent(group).length === 0,
  ).length;
  const remaining = attemptedGroups.flatMap(stillPresent);
  const ok = attemptedGroups.length === rolledBack && (present !== null || failedRejects === 0);
  return {
    ok,
    attempted: attemptedGroups.length,
    rolledBack,
    remaining,
    failedRejects,
    error: ok ? null : notes.join("；") || "回滚后仍能在修订清单里读到这些 id",
  };
}

/**
 * agent 程序化写入（apply / rollback）之后的 onChange 屏蔽盾。
 *
 * 为什么需要：folio 的 `onChange` 是**防抖 250 ms** 才发的（`scheduleDocumentChangeNotification`），
 * 所以「写入开始时把深度加到 1、写完再减回 0」根本盖不住它——回调到达时深度已经归零。
 * 2026-12-14 验收的 P0：硬过期回滚后，那一次迟到的 onChange 把文档标脏，1.5 s 后自动保存
 * 把回滚后的内容写进了磁盘。
 *
 * 盾是**可消费的 pending 计数**：每次程序化写入 `expect()` 一次（预计一次延迟通知），
 * onChange 先 `consume()`，消费到时这一次不算用户编辑。复位定时器兜底（没有通知来的
 * 写入不会把盾一直举着）；用户自己的输入信号（keydown / beforeinput 等）调 `disarm()`，
 * 因此正常编辑的 onChange 永远不会被盾吞掉。
 */
export const AGENT_CHANGE_QUIET_MS = 1_500;

export interface AgentChangeTimer {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface AgentChangeShield {
  /** 一次程序化写入之后调用：预计一次延迟的 onChange 会来 */
  expect: () => void;
  /** onChange 到了：这次是不是程序化写入引起的（是则吞掉并消耗一次） */
  consume: () => boolean;
  /** 用户自己的编辑信号：以后的通知都算用户改动 */
  disarm: () => void;
  /** 卸载：清掉复位定时器 */
  dispose: () => void;
}

export function createAgentChangeShield(
  timer: AgentChangeTimer,
  quietMs: number = AGENT_CHANGE_QUIET_MS,
): AgentChangeShield {
  let pending = 0;
  let handle: unknown = null;
  const clear = (): void => {
    if (handle !== null) {
      timer.clearTimeout(handle);
      handle = null;
    }
  };
  return {
    expect() {
      pending += 1;
      clear();
      // 复位定时器：预期中的通知没来时，别让盾一直举着
      handle = timer.setTimeout(() => {
        handle = null;
        pending = 0;
      }, quietMs);
    },
    consume() {
      if (pending <= 0) return false;
      pending -= 1;
      return true;
    },
    disarm() {
      clear();
      pending = 0;
    },
    dispose() {
      clear();
      pending = 0;
    },
  };
}
