import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RequestBroker } from "./request-broker.ts";
import {
  LINKED_RUN_DEFAULT_TIMEOUT_S,
  LINKED_RUN_MAX_TIMEOUT_S,
  LINKED_TOOL_NAMES,
  LINKED_WRITE_MAX_BYTES,
  type LinkedAction,
  type LinkedOutcome,
} from "../shared/linked-computer.ts";

/** 列出时要现探每一台（每台一次 ssh），比 broker 默认的 30 秒长；跑命令按它自己的超时再加余量 */
const LIST_TIMEOUT_MS = 90_000;
const FILE_TIMEOUT_MS = 120_000;
const RUN_MARGIN_MS = 60_000;

const SAFETY =
  "The team account has no sudo and must never be given a password: when something needs sudo or a password, do not try — tell the person and give them the exact command to run themselves in Orbita's terminal. " +
  "Never drive an interactive program (a login, an editor, a prompt) through this tool.";

function text(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`"${field}" is required and must be a non-empty string.`);
  return value;
}

function optional(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** 超时：不给是默认值；给了要是 1..上限的整数秒，越界直接说，不悄悄改成别的数 */
export function timeoutOf(raw: unknown): number {
  if (raw === undefined || raw === null) return LINKED_RUN_DEFAULT_TIMEOUT_S;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > LINKED_RUN_MAX_TIMEOUT_S) {
    throw new Error(`"timeoutSeconds" must be a whole number of seconds from 1 to ${String(LINKED_RUN_MAX_TIMEOUT_S)}.`);
  }
  return raw;
}

/** 工具入参 → 主进程的动作；入参不对抛错（模型看到的是一句怎么改） */
export function linkedActionOf(tool: (typeof LINKED_TOOL_NAMES)[number], params: unknown): LinkedAction {
  const args = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
  if (tool === "linked_computers") return { action: "list" };
  const computer = text(args, "computer").trim();
  const team = optional(args, "team");
  const scope = team === undefined ? { computer } : { computer, team };
  if (tool === "linked_run") {
    const cwd = optional(args, "cwd");
    return { action: "run", ...scope, command: text(args, "command"), timeoutS: timeoutOf(args["timeoutSeconds"]), ...(cwd === undefined ? {} : { cwd }) };
  }
  const workspace = optional(args, "workspace");
  const path = text(args, "path").trim();
  if (tool === "linked_read_file") return { action: "read", ...scope, path, ...(workspace === undefined ? {} : { workspace }) };
  const content = args["content"];
  if (typeof content !== "string") throw new Error('"content" is required and must be a string (the whole new file).');
  if (Buffer.byteLength(content) > LINKED_WRITE_MAX_BYTES) throw new Error(`"content" is over ${String(LINKED_WRITE_MAX_BYTES)} bytes; write smaller files.`);
  return { action: "write", ...scope, path, content, ...(workspace === undefined ? {} : { workspace }) };
}

async function ask(broker: RequestBroker, sessionId: string, action: LinkedAction, timeoutMs: number): Promise<{ content: { type: "text"; text: string }[]; details: undefined }> {
  const result = await broker.request<LinkedOutcome>({ type: "linkedRequest", sessionId, ...action }, timeoutMs);
  if (!result.ok) throw new Error(result.error);
  return { content: [{ type: "text", text: result.text }], details: undefined };
}

const COMPUTER = { type: "string", description: "The linked computer, by the name linked_computers lists." };
const TEAM = { type: "string", description: "Optional. The team, only when two linked computers share that name." };

export function createLinkedTools(broker: RequestBroker, sessionId: string): ToolDefinition[] {
  const tool = (name: (typeof LINKED_TOOL_NAMES)[number], timeoutMs: (action: LinkedAction) => number) => async (_toolCallId: string, params: unknown) => {
    const action = linkedActionOf(name, params);
    return ask(broker, sessionId, action, timeoutMs(action));
  };
  return [
    {
      name: "linked_computers",
      label: "linked_computers",
      description:
        "List the linked computers (互联电脑) set up in Orbita: name, team, system, the line this device uses, the state of the five links " +
        "(reachable, it is this computer, it knows you, you have a name, the agent there works) with the sentence the person's card shows for the first one not in place, " +
        "the command-line agents the team account has (Claude Code, Codex, Kimi, Antigravity: path, and whether Claude Code is logged in), " +
        "and the shared workspaces on each. Checks each computer now. Call it before acting on a linked computer when you don't already know the name.",
      parameters: { type: "object", properties: {} } as never,
      execute: tool("linked_computers", () => LIST_TIMEOUT_MS),
    },
    {
      name: "linked_run",
      label: "linked_run",
      description:
        "Run one shell command on a linked computer, as its team account, over the connection Orbita already uses for it. For short direct actions: checking something, " +
        "installing a tool into the account's home folder, moving a file, reading a log. No terminal and no input: stdin is empty, so a command that waits for input gets end-of-file " +
        "and ends; it is stopped (with everything it started) at the timeout, and anything it leaves running in the background is stopped when it exits. " +
        "To leave a service running on purpose, start it detached in its own session — setsid on Linux (setsid cmd >log 2>&1 </dev/null &; plain nohup or & is not enough), tmux, or a user service (systemd --user, launchd) — then tell the person what was left running and how to stop it. " +
        "Long unattended work (training, big test suites, data jobs) goes to handoff_to_cloud instead. " +
        `${SAFETY} Output comes back capped (head and tail kept, the cut is marked) with the exit status. ` +
        "Leave ~/.orbita-shared, Claude Code's session records (~/.claude*/projects) and ~/.ssh alone; teammates' sessions are read with read_task / read_others. " +
        "A command that names one of them plainly (~/.ssh, $HOME/.ssh, an absolute path to it) is refused as an obvious mistake; that check is not a sandbox — every command runs with all of the team account's rights. " +
        "To see whether Claude Code is installed, check the file (ls -l ~/.local/bin/claude) rather than running claude. " +
        "Never install a command-line agent that linked_computers already lists for that computer; use the listed path.",
      promptSnippet: "Run a short command on a linked computer as its team account (no sudo, no interactive input)",
      parameters: {
        type: "object",
        properties: {
          computer: COMPUTER,
          team: TEAM,
          command: { type: "string", description: "The shell command (run by /bin/sh -c in the team account's login environment)." },
          cwd: { type: "string", description: "Optional working folder: a shared workspace's name, an absolute path or a path starting with ~/. Default: the account's home folder." },
          timeoutSeconds: { type: "integer", minimum: 1, maximum: LINKED_RUN_MAX_TIMEOUT_S, description: `Optional, default ${String(LINKED_RUN_DEFAULT_TIMEOUT_S)}. The command is killed after this many seconds.` },
        },
        required: ["computer", "command"],
      } as never,
      execute: tool("linked_run", (action) => (action.action === "run" ? action.timeoutS * 1000 + RUN_MARGIN_MS : FILE_TIMEOUT_MS)),
    },
    {
      name: "linked_read_file",
      label: "linked_read_file",
      description:
        "Read a text file on a linked computer as its team account (at most the first 256 KB; a binary file is reported, not shown). " +
        "path is absolute, starts with ~/, or is relative to a shared workspace named in workspace. ~/.orbita-shared, Claude Code's session records and ~/.ssh are refused.",
      parameters: {
        type: "object",
        properties: {
          computer: COMPUTER,
          team: TEAM,
          path: { type: "string", description: "The file: absolute, ~/…, or relative to workspace." },
          workspace: { type: "string", description: "Optional. A shared workspace on that computer; relative paths are inside its main folder." },
        },
        required: ["computer", "path"],
      } as never,
      execute: tool("linked_read_file", () => FILE_TIMEOUT_MS),
    },
    {
      name: "linked_write_file",
      label: "linked_write_file",
      description:
        "Write a whole text file on a linked computer as its team account, creating missing parent folders. Only inside the account's home folder or a shared workspace; " +
        "~/.orbita-shared, Claude Code's session records and ~/.ssh are refused. Replaces the file if it exists (its permissions are kept). At most 1 MB. " +
        "Use it instead of echo/heredoc through linked_run, so no shell quoting is involved.",
      parameters: {
        type: "object",
        properties: {
          computer: COMPUTER,
          team: TEAM,
          path: { type: "string", description: "The file: absolute, ~/…, or relative to workspace." },
          content: { type: "string", description: "The whole new content of the file." },
          workspace: { type: "string", description: "Optional. A shared workspace on that computer; relative paths are inside its main folder." },
        },
        required: ["computer", "path", "content"],
      } as never,
      execute: tool("linked_write_file", () => FILE_TIMEOUT_MS),
    },
  ];
}
