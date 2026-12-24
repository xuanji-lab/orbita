/**
 * 会话当胶囊拖：拖出去带什么（侧栏的行、顶栏与右栏胶囊的标题同一份），拖进输入框（或整个聊天面板）算哪一种。
 * - 本机任务、互联电脑上的会话、文件各一种；
 * - 拖的就是这条对话自己：什么都不算（不插、不说）——靠拖拽里多带的一个「是谁」的类型认出来，拖到上方时就知道；
 * - 互联电脑会话的输入框不收会话引用（那边的智能体读不了别的会话）：两种会话一律是 refuse，什么都不插。
 */
import {
  LINKED_SESSION_MIME,
  TASK_REF_MIME,
  linkedKey,
  linkedRefPayload,
  taskIdKey,
  taskRefPayload,
  type LinkedSessionRef,
  type TaskRef,
} from "../../../shared/task-ref.ts";

export type RefDrop = "task" | "linked" | "files" | "refuse" | null;

/** 拖拽里带的数据：类型 → 值（DataTransfer.setData 逐条写） */
export type RefDrag = readonly (readonly [string, string])[];

const SELF_PREFIX = "application/x-orbita-ref-";

/** 「是谁」的类型：拖到上方时 getData 拿不到值，只有类型名看得到，所以把身份写进类型名（小写十六进制，不会被改写） */
export function taskSelfKey(id: string): string {
  return `${SELF_PREFIX}task-${taskIdKey(id)}`;
}

export function linkedSelfKey(ref: string): string {
  return `${SELF_PREFIX}linked-${linkedKey(ref)}`;
}

export function taskDrag(task: TaskRef): RefDrag {
  return [
    [TASK_REF_MIME, taskRefPayload(task)],
    [taskSelfKey(task.id), ""],
  ];
}

export function linkedDrag(linked: LinkedSessionRef): RefDrag {
  return [
    [LINKED_SESSION_MIME, linkedRefPayload(linked)],
    [linkedSelfKey(linked.ref), ""],
  ];
}

export function startRefDrag(event: { dataTransfer: DataTransfer }, drag: RefDrag): void {
  for (const [type, value] of drag) event.dataTransfer.setData(type, value);
  event.dataTransfer.effectAllowed = "copy";
}

/**
 * refuseRefs = 这个输入框不收会话引用；selfKey = 这条对话自己的「是谁」（taskSelfKey / linkedSelfKey），拖它自己什么都不算
 */
export function refDropOf(types: readonly string[], refuseRefs: boolean, selfKey: string | null = null): RefDrop {
  if (selfKey !== null && types.includes(selfKey)) return null;
  const ref = types.includes(LINKED_SESSION_MIME) ? "linked" : types.includes(TASK_REF_MIME) ? "task" : null;
  if (ref !== null) return refuseRefs ? "refuse" : ref;
  return types.includes("Files") ? "files" : null;
}
