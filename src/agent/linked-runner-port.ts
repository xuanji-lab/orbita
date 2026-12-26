/**
 * 执行器里顶替 Electron 的 parentPort。必须先于 runtime.ts 求值（linked-runner.ts 的 import 顺序保证）：
 * runtime 在模块顶层就取 parentPort、挂监听、发 ready。
 */
import type { AgentCommand, AgentEvent } from "../shared/agent-ipc.ts";

let listener: ((event: { data: unknown }) => void) | null = null;
let sink: ((event: AgentEvent) => void) | null = null;
const early: AgentEvent[] = [];

const fakePort = {
  on: (_event: "message", fn: (event: { data: unknown }) => void) => {
    listener = fn;
  },
  postMessage: (message: unknown) => {
    const event = message as AgentEvent;
    if (sink === null) early.push(event);
    else sink(event);
  },
  start: () => undefined,
};
Reflect.set(process, "parentPort", fakePort);

export function attachSink(next: (event: AgentEvent) => void): void {
  sink = next;
  for (const event of early.splice(0)) next(event);
}

export function sendCommand(command: AgentCommand): void {
  if (listener === null) throw new Error("the turn engine did not start");
  listener({ data: command });
}
