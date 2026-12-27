/**
 * 从别处（选模型那张卡：装了、还没登录的命令行智能体）打开 设置 › 互联，那台电脑的卡开着、停在「智能体」。
 * 同 invite-handoff：App 听见了就切到设置的互联页，互联页拿走这一次请求。
 */
let wanted: string | null = null;
const listeners = new Set<() => void>();

export function openComputerAgents(computerId: string): void {
  wanted = computerId;
  for (const listener of listeners) listener();
}

/** 只给一次：拿走之后再进互联页不会又跳过去 */
export function takeComputerAgents(): string | null {
  const id = wanted;
  wanted = null;
  return id;
}

export function onComputerAgents(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
