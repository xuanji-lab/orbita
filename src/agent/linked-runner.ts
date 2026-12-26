/**
 * 执行器入口（scripts/build-runner.mjs 把它打成单个可执行文件）。stdin 是助手经管道交来的一轮（RunnerTurnInput，
 * 含密钥），读完即关；之后只靠文件说话。SIGTERM（停止）= 让引擎停下这一轮、把半截回答照常落下，再退出。
 */
import { readFileSync } from "node:fs";
import { attachSink, sendCommand } from "./linked-runner-port.ts";
import "./runtime.ts";
import { parseRunnerTurnInput } from "../shared/remote-agent.ts";
import { createLinkedSink, LINKED_SETTLE_MS, linkedSubmit } from "./linked-runner-core.ts";

const STOP_GRACE_MS = 1_500;

function readInput(): unknown {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
}

const input = parseRunnerTurnInput(readInput());
if (input === null) {
  console.error("[runner] the turn input on stdin is missing or malformed");
  process.exit(2);
}

const sink = createLinkedSink(input);
let submitted = false;
let ending = false;
const end = (code: number, extraFailure?: string): void => {
  if (ending) return;
  ending = true;
  setTimeout(() => {
    sink.finish(extraFailure);
    process.exit(code);
  }, LINKED_SETTLE_MS);
};

attachSink((event) => {
  sink.onEvent(event);
  if (submitted && event.type === "phase" && event.phase === "idle" && event.sessionId === input.sessionId) end(0);
});

process.on("SIGTERM", () => {
  sendCommand({ type: "abort", sessionId: input.sessionId });
  setTimeout(() => end(0), STOP_GRACE_MS).unref();
});
process.on("uncaughtException", (error) => {
  console.error("[runner] crashed:", error instanceof Error ? error.message : String(error));
  end(1, `runner: the runner crashed: ${error instanceof Error ? error.message : String(error)}`);
});

submitted = true;
sendCommand(linkedSubmit(input));
