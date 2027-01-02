/**
 * 本机智能体在互联电脑上直接动手（linked_computers / linked_run / linked_read_file / linked_write_file）。
 *
 * 命令与文件经应用已经在用的那个执行器（routedExec：此刻用的线路、同一份身份参数、同一条复用连接），以团队账号的身份走助手：
 * 请求（含命令原文、文件内容）只走 stdin，不上命令行。共享工作区里的文件用文件面板的同一个读命令（tree-read），
 * 别处的读与所有的写用助手的 agent-read / agent-write；命令用 agent-run（无终端、stdin 是空的、到点整组杀掉）。
 *
 * 助手自己的数据、Claude Code 的会话记录与 ~/.ssh 不经这几件读写：这里按字面先拦一道，助手按 realpath 再拦一道。
 */
import type { CloudComputer, CloudProbe } from "../../shared/remote-setup.ts";
import { parseSshAddress, sameSshAddress } from "../../shared/remote-setup.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudTeams } from "../../shared/remote-team.ts";
import { teamOfLocalComputer } from "../../shared/remote-team.ts";
import { computerLinks } from "../../shared/remote-links.ts";
import { hasRefusedNameChar, oneLineName, oneLinePath } from "../../shared/name-chars.ts";
import type { LinkWords } from "../../shared/remote-link-words.ts";
import { LINKED_READ_MAX_BYTES, LINKED_WRITE_MAX_BYTES, type LinkedAction, type LinkedOutcome } from "../../shared/linked-computer.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { linkedAgentFacts } from "./linked-place.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import {
  commandTouchesProtected,
  joinPart,
  listText,
  pickComputer,
  PROTECTED_REFUSAL,
  protectedPathText,
  readText,
  resolvePath,
  runText,
  workspaceNamed,
  workspacePlace,
  type LinkedComputerFacts,
  type LinkedWorkspace,
  type StreamPart,
} from "./linked-rules.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

/** 一台互联电脑此刻的样子，跟卡片同一份算法（computerLinks）、同一个线路口径 */
export function computerFacts(input: {
  computer: CloudComputer;
  probe: CloudProbe | null;
  lastReachable?: Reachable | null;
  teams: CloudTeams | null;
  snapshot: RemoteSnapshot | null;
  ownModel: boolean;
}): LinkedComputerFacts {
  const { computer, probe } = input;
  const teamName = input.teams === null ? undefined : teamOfLocalComputer(input.teams, computer.id)?.team.name;
  const parsed = parseSshAddress(computer.ssh);
  const reached = probe !== null && probe.reachable ? probe : null;
  const lines = reached?.lines ?? computer.roster?.lines ?? [];
  const route = reached !== null && reached.python3 ? (reached.route ?? null) : (computer.roster?.route ?? null);
  const kind = lines.find((line) => sameSshAddress(line.address, computer.ssh))?.kind ?? (route !== null && sameSshAddress(route.address, computer.ssh) ? route.kind : null);
  const workspaces: LinkedWorkspace[] = (input.snapshot?.workspaces ?? [])
    .filter((workspace) => workspace.host === computer.name && workspace.missing !== true)
    .map((workspace) => ({ name: oneLineName(workspace.name), dir: workspace.dir, attached: (workspace.attached ?? []).map((entry) => entry.dir) }));
  return {
    id: computer.id,
    name: oneLineName(computer.name),
    ssh: computer.ssh,
    team: teamName === undefined ? null : oneLineName(teamName),
    account: parsed.ok ? parsed.address.user : null,
    os: reached !== null && reached.python3 ? reached.os : (computer.roster?.os ?? "unknown"),
    line: { kind, address: computer.ssh },
    links: computerLinks({ kind: "saved", computer, probe, lastReachable: input.lastReachable ?? null }, { ownModel: input.ownModel }),
    workspaces,
    agents: linkedAgentFacts(reached ?? input.lastReachable ?? null),
  };
}

export interface LinkedComputersDeps {
  /** fresh = 先探一遍每一台（列出时）；否则用最近一次探到的（动手时，连不上由那一次 ssh 自己说） */
  facts: (fresh: boolean) => Promise<LinkedComputerFacts[]>;
  /** null = 开发用合成数据（ORBITA_REMOTE_FIXTURE）：不连任何电脑，回一段标明是假的结果 */
  exec: SshExecutor | null;
  words: () => Promise<LinkWords>;
}

/** 助手回的一路输出：base64 的头与尾、总字节数 */
function partOf(raw: unknown): StreamPart {
  const head = typeof raw === "object" && raw !== null ? Reflect.get(raw, "head") : null;
  const tail = typeof raw === "object" && raw !== null ? Reflect.get(raw, "tail") : null;
  const total = typeof raw === "object" && raw !== null ? Reflect.get(raw, "total") : null;
  const text = (value: unknown): string => (typeof value === "string" ? Buffer.from(value, "base64").toString("utf8") : "");
  return { head: text(head), tail: text(tail), total: typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? total : 0 };
}

/** 一份正文是不是二进制：前 8 KB 里有 NUL，或不是 UTF-8（末尾被截断的半个字不算） */
export function looksBinary(data: Buffer): boolean {
  const sniff = data.subarray(0, 8192);
  if (sniff.includes(0)) return true;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(sniff);
  const bad = decoded.indexOf("�");
  return bad >= 0 && bad < decoded.length - 4;
}

/** 连不上、不让进、助手太旧……各一句给模型；ssh 的原话截短附在后面 */
export function failureText(computer: string, error: unknown): string {
  if (error instanceof HelperTransportError) {
    if (error.unreachable === "host-key" || error.unreachable === "host-key-changed") {
      return `${computer}'s host key ${error.unreachable === "host-key" ? "isn't confirmed on this device yet" : "changed"} (the "It is this computer" link), so nothing was sent. The person checks it in Settings › Interconnect.`;
    }
    if (error.reason === "auth") return `This device is not let in on ${computer}: the team account there does not accept this device's key (the "It knows you" link). The person fixes it in Settings › Interconnect.`;
    if (error.reason === "timeout") return `Can't reach ${computer} right now (the connection timed out). Check its card in Settings › Interconnect; nothing ran.`;
    return `Can't reach ${computer} right now (${oneLineName(error.detail)}). Check its card in Settings › Interconnect; nothing ran.`;
  }
  if (error instanceof HelperCallError) {
    switch (error.code) {
      case "protected":
        return PROTECTED_REFUSAL;
      case "outside":
        return `Refused: writes go only inside the team account's home folder or a shared workspace on ${computer}.`;
      case "unknown-command":
      case "bad-invocation":
        return `The Orbita helper on ${computer} is older than this app and can't do this yet. Updating Orbita on this device and connecting again replaces it.`;
      case "not-found":
        return `Not found on ${computer}: ${stripCode(error.message)}`;
      case "permission":
        return `Permission denied on ${computer}: the team account can't do that there.`;
      case "unknown-workspace":
      case "forbidden":
        return `That shared workspace is no longer registered on ${computer}, or the path is outside it. Call linked_computers to see the shared workspaces now.`;
      case "not-file":
        return `That is not a regular file on ${computer} (a folder, a device or a socket). List a folder with linked_run (ls).`;
      case "ambiguous":
        return `${stripCode(error.message)} (on ${computer}).`;
      case "too-large":
        return `Too large: ${stripCode(error.message)}.`;
      case "bad-output":
        return `${computer} didn't answer the way Orbita's helper does; most often python3 is missing there, which the person installs in Orbita's terminal.`;
      default:
        return `${computer} answered with an error: ${stripCode(error.message)}`;
    }
  }
  return `Something went wrong on the way to ${computer}: ${oneLineName(error instanceof Error ? error.message : String(error))}`;
}

/** 助手的原话里可能带着路径：收成一行再给模型 */
function stripCode(message: string): string {
  return oneLinePath(message.replace(/^助手报错（[^）]*）：/, ""));
}

export class LinkedComputersService {
  private readonly deps: LinkedComputersDeps;
  /** 每台的助手路径：传过一次就记着（同 RemoteTreeService） */
  private readonly helpers = new Map<string, Promise<string>>();

  constructor(deps: LinkedComputersDeps) {
    this.deps = deps;
  }

  async handle(action: LinkedAction): Promise<LinkedOutcome> {
    if (action.action === "list") {
      const [all, words] = await Promise.all([this.deps.facts(true), this.deps.words()]);
      return { ok: true, text: listText(all, words) };
    }
    const picked = pickComputer(await this.deps.facts(false), action.computer, action.team);
    if (!picked.ok) return { ok: false, error: picked.error };
    const computer = picked.computer;
    try {
      if (action.action === "run") return await this.run(computer, action);
      if (action.action === "read") return await this.read(computer, action);
      return await this.write(computer, action);
    } catch (error) {
      return { ok: false, error: failureText(computer.name, error) };
    }
  }

  private async call(computer: LinkedComputerFacts, cmd: string, args: Record<string, unknown>, timeoutMs: number, body?: string): Promise<unknown> {
    const exec = this.deps.exec;
    if (exec === null) throw new Error("no executor");
    const run = async (): Promise<unknown> => {
      let helper = this.helpers.get(computer.ssh);
      if (helper === undefined) {
        helper = ensureHelper(exec, computer.ssh);
        this.helpers.set(computer.ssh, helper);
        helper.catch(() => this.helpers.delete(computer.ssh));
      }
      return callHelper<unknown>(exec, computer.ssh, await helper, { cmd, args }, timeoutMs, body);
    };
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof HelperCallError) || error.code !== "bad-output") throw error;
      this.helpers.delete(computer.ssh);
      return run();
    }
  }

  private workspaceOf(computer: LinkedComputerFacts, name: string | undefined): LinkedWorkspace | null | { error: string } {
    if (name === undefined) return null;
    const found = workspaceNamed(computer, name);
    if (found !== null) return found;
    const known = computer.workspaces.map((workspace) => workspace.name).join(", ");
    return { error: `${computer.name} has no shared workspace called "${oneLineName(name)}".${known === "" ? "" : ` Its shared workspaces: ${known}.`}` };
  }

  private async run(computer: LinkedComputerFacts, action: Extract<LinkedAction, { action: "run" }>): Promise<LinkedOutcome> {
    if (commandTouchesProtected(action.command)) return { ok: false, error: PROTECTED_REFUSAL };
    let cwd: string | undefined;
    if (action.cwd !== undefined) {
      const named = workspaceNamed(computer, action.cwd);
      if (named !== null) cwd = named.dir;
      else {
        const resolved = resolvePath(action.cwd, null);
        if (!resolved.ok) return { ok: false, error: `The working folder "${oneLinePath(action.cwd)}" is neither a shared workspace on ${computer.name} nor an absolute or ~/ path.` };
        cwd = resolved.path;
      }
      if (protectedPathText(cwd)) return { ok: false, error: PROTECTED_REFUSAL };
    }
    if (this.deps.exec === null) return { ok: true, text: fixtureRun(computer, action, cwd) };
    const data = await this.call(computer, "agent-run", { command: action.command, timeout: action.timeoutS, ...(cwd === undefined ? {} : { cwd }) }, action.timeoutS * 1000 + 30_000);
    const exit = typeof data === "object" && data !== null ? Reflect.get(data, "exit") : null;
    const ms = typeof data === "object" && data !== null ? Reflect.get(data, "ms") : 0;
    const where = typeof data === "object" && data !== null ? Reflect.get(data, "cwd") : null;
    return {
      ok: true,
      text: runText(
        computer.name,
        action.command,
        {
          exit: typeof exit === "number" && Number.isInteger(exit) ? exit : null,
          timedOut: typeof data === "object" && data !== null && Reflect.get(data, "timedOut") === true,
          ms: typeof ms === "number" && ms >= 0 ? ms : 0,
          cwd: typeof where === "string" ? where : (cwd ?? "~"),
          stdout: joinPart(partOf(typeof data === "object" && data !== null ? Reflect.get(data, "stdout") : null)),
          stderr: joinPart(partOf(typeof data === "object" && data !== null ? Reflect.get(data, "stderr") : null)),
        },
        action.timeoutS,
      ),
    };
  }

  private async read(computer: LinkedComputerFacts, action: Extract<LinkedAction, { action: "read" }>): Promise<LinkedOutcome> {
    const workspace = this.workspaceOf(computer, action.workspace);
    if (workspace !== null && "error" in workspace) return { ok: false, error: workspace.error };
    const resolved = resolvePath(action.path, workspace);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const path = resolved.path;
    if (protectedPathText(path)) return { ok: false, error: PROTECTED_REFUSAL };
    if (this.deps.exec === null) return { ok: true, text: fixtureRead(computer, path) };
    const place = path.startsWith("/") ? workspacePlace(computer.workspaces, path) : null;
    if (place !== null) {
      const data = await this.call(computer, "tree-read", { dir: place.dir, root: place.root, path, offset: 0, length: LINKED_READ_MAX_BYTES, via: "agent" }, 60_000);
      const encoded = typeof data === "object" && data !== null ? Reflect.get(data, "data") : null;
      const size = typeof data === "object" && data !== null ? Reflect.get(data, "size") : null;
      const bytes = Buffer.from(typeof encoded === "string" ? encoded : "", "base64");
      const total = typeof size === "number" && size >= 0 ? size : bytes.length;
      const binary = looksBinary(bytes);
      return { ok: true, text: readText(computer.name, { path, size: total, binary, text: binary ? "" : bytes.toString("utf8"), shown: bytes.length }) };
    }
    const data = await this.call(computer, "agent-read", { path }, 60_000);
    const real = typeof data === "object" && data !== null ? Reflect.get(data, "path") : null;
    const size = typeof data === "object" && data !== null ? Reflect.get(data, "size") : null;
    const encoded = typeof data === "object" && data !== null ? Reflect.get(data, "data") : null;
    const bytes = Buffer.from(typeof encoded === "string" ? encoded : "", "base64");
    const binary = (typeof data === "object" && data !== null && Reflect.get(data, "binary") === true) || looksBinary(bytes);
    return {
      ok: true,
      text: readText(computer.name, {
        path: typeof real === "string" ? real : path,
        size: typeof size === "number" && size >= 0 ? size : bytes.length,
        binary,
        text: binary ? "" : bytes.toString("utf8"),
        shown: bytes.length,
      }),
    };
  }

  private async write(computer: LinkedComputerFacts, action: Extract<LinkedAction, { action: "write" }>): Promise<LinkedOutcome> {
    const workspace = this.workspaceOf(computer, action.workspace);
    if (workspace !== null && "error" in workspace) return { ok: false, error: workspace.error };
    const resolved = resolvePath(action.path, workspace);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const path = resolved.path;
    if (protectedPathText(path)) return { ok: false, error: PROTECTED_REFUSAL };
    if (hasRefusedNameChar(path.slice(path.lastIndexOf("/") + 1))) return { ok: false, error: `The file name in ${oneLinePath(path)} carries a line break, tab or other control character; nothing was written. Pick a name without one.` };
    const bytes = Buffer.byteLength(action.content);
    if (bytes > LINKED_WRITE_MAX_BYTES) return { ok: false, error: `Too large: ${String(bytes)} bytes; one write takes at most ${String(LINKED_WRITE_MAX_BYTES)} bytes.` };
    if (this.deps.exec === null) return { ok: true, text: `Wrote ${String(bytes)} bytes to ${oneLinePath(path)} on ${computer.name} (development data: nothing was written anywhere).` };
    const data = await this.call(computer, "agent-write", { path }, 60_000, action.content);
    const real = typeof data === "object" && data !== null ? Reflect.get(data, "path") : null;
    const created = typeof data === "object" && data !== null && Reflect.get(data, "created") === true;
    return { ok: true, text: `${created ? "Created" : "Replaced"} ${oneLinePath(typeof real === "string" ? real : path)} on ${computer.name} (${String(bytes)} bytes).` };
  }
}

/** 开发用合成数据：一眼看得出是假的，但形状与真的一样（状态行、stdout） */
function fixtureRun(computer: LinkedComputerFacts, action: Extract<LinkedAction, { action: "run" }>, cwd: string | undefined): string {
  const sample = /^\s*ls\b/.test(action.command)
    ? "README.md\ndata\nscripts\ntrain.py"
    : /\buname\b/.test(action.command)
      ? "Linux"
      : `(development data: nothing ran; this stands in for the output of "${action.command}")`;
  return runText(computer.name, action.command, { exit: 0, timedOut: false, ms: 420, cwd: cwd ?? "~", stdout: `${sample}\n`, stderr: "" }, action.timeoutS);
}

function fixtureRead(computer: LinkedComputerFacts, path: string): string {
  const text = `# ${oneLinePath(path.split("/").pop() ?? path)}\n(development data: this file was not read from ${computer.name})\n`;
  return readText(computer.name, { path, size: Buffer.byteLength(text), binary: false, text, shown: Buffer.byteLength(text) });
}
