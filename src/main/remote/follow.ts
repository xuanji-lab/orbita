/**
 * 助手 follow 的客户端：一条会话一条长驻 ssh 连接，事件逐行回调；断了按退避重连，重连从调用方
 * 给的当前偏移续上（不重不丢由调用方的偏移保证，见 chat-service 的 applyFollowLines）。
 *
 * 参照（2026-12-05 读的实现）：
 * - Orca `connection/reconnect/ssh-reconnect-ladder.ts`：退避阶梯逐级抬、连上「稳了」（它用 60 秒）
 *   才把阶梯归零——否则「连上就断」的抖动会以最短间隔狂连。这里阶梯 1s → 2s → 5s → 15s 封顶，
 *   连接活过 30 秒才归零。
 * - Orca `system-ssh-sftp-args.ts`：ServerAliveInterval 发现死掉的对端，不用墙钟超时卡健康的长连接
 *   （见 ssh-exec.ts 的 buildSshStreamArgs）；这里另加应用层心跳看门狗：45 秒没有任何事件就当死了重连。
 * - `tail -F` over ssh 的老坑：没有 TTY 时远端收不到 SIGHUP，本机断了远端 tail 永远挂着。助手的
 *   follow 用 stdin EOF + stdout EPIPE + 心跳写入三道发现对端没了（见 helper.ts 的 cmd_follow 注释）。
 */
import type { RemoteAuthor } from "../../shared/remote-sessions.ts";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { offlineReasonOf, type SshExecutor, type SshStream, type SshStreamer } from "./ssh-exec.ts";
import { parseMirrorState, type MirrorState } from "./mirror-read.ts";
import { parseAuthor, parseLedgerTurn, type LedgerTurn, type LiveTurn } from "./transcript.ts";
import { requireNonNegativeInt, requireUuid } from "./validate.ts";

export type FollowEvent =
  | {
      kind: "hello";
      offset: number;
      size: number;
      pid: number;
      live: LiveTurn | null;
      turns: LedgerTurn[];
      /** 只有跟副本时有：这一代的代号与此刻的同步状态（null = 跟的是云端会话） */
      generation: number | null;
      mirror: MirrorState | null;
    }
  | { kind: "lines"; from: number; offset: number; lines: string[]; generation: number | null }
  /** 副本的同步状态变了（标题 / 同步时刻 / 主人在线与否 / 在不在跑） */
  | { kind: "mirror"; state: MirrorState }
  | { kind: "turn-start"; turn: LiveTurn }
  | { kind: "turn-end"; turnId: string; result: { isError: boolean; text: string } | null }
  | { kind: "ledger"; turns: LedgerTurn[] }
  | { kind: "delta"; turnId: string; messageId: string; index: number; channel: "text" | "thinking"; text: string }
  /** t：互联电脑的钟（只有跟副本时带，用来判断主人是否还在线） */
  | { kind: "hb"; t: number | null }
  | { kind: "bye"; reason: string }
  | { kind: "error"; code: string; message: string };

function num(raw: object, key: string): number | null {
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(raw: object, key: string): string | null {
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "string" ? value : null;
}

function parseLive(raw: unknown): LiveTurn | null {
  if (typeof raw !== "object" || raw === null) return null;
  const turnId = str(raw, "turnId");
  if (turnId === null || turnId === "") return null;
  return { turnId, by: parseAuthor(Reflect.get(raw, "by")) satisfies RemoteAuthor | null, startedAt: num(raw, "startedAt") ?? 0 };
}

function parseTurns(raw: unknown): LedgerTurn[] {
  const turns: LedgerTurn[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const turn = parseLedgerTurn(item);
    if (turn !== null) turns.push(turn);
  }
  return turns;
}

/** 一行 → 事件。宽容：坏 JSON、不认识的 kind、缺字段一律回 null（跳过，不断流） */
export function parseFollowEvent(line: string): FollowEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  switch (Reflect.get(raw, "kind")) {
    case "hello": {
      const offset = num(raw, "offset");
      if (offset === null) return null;
      return {
        kind: "hello",
        offset,
        size: num(raw, "size") ?? 0,
        pid: num(raw, "pid") ?? 0,
        live: parseLive(Reflect.get(raw, "live")),
        turns: parseTurns(Reflect.get(raw, "turns")),
        generation: num(raw, "generation"),
        mirror: parseMirrorState(Reflect.get(raw, "mirror")),
      };
    }
    case "lines": {
      const from = num(raw, "from");
      const offset = num(raw, "offset");
      const lines: unknown = Reflect.get(raw, "lines");
      if (from === null || offset === null || !Array.isArray(lines)) return null;
      return {
        kind: "lines",
        from,
        offset,
        lines: lines.filter((line): line is string => typeof line === "string"),
        generation: num(raw, "generation"),
      };
    }
    case "turn": {
      const state = Reflect.get(raw, "state");
      if (state === "start") {
        const turn = parseLive(Reflect.get(raw, "turn"));
        return turn === null ? null : { kind: "turn-start", turn };
      }
      if (state === "end") {
        const turnId = str(raw, "turnId");
        if (turnId === null) return null;
        const result: unknown = Reflect.get(raw, "result");
        const parsed =
          typeof result === "object" && result !== null
            ? { isError: Reflect.get(result, "isError") === true, text: str(result, "text") ?? "" }
            : null;
        return { kind: "turn-end", turnId, result: parsed };
      }
      return null;
    }
    case "mirror": {
      const state = parseMirrorState(raw);
      return state === null ? null : { kind: "mirror", state };
    }
    case "ledger":
      return { kind: "ledger", turns: parseTurns(Reflect.get(raw, "turns")) };
    case "delta": {
      const turnId = str(raw, "turnId");
      const messageId = str(raw, "messageId");
      const channel = Reflect.get(raw, "channel");
      const text = str(raw, "text");
      if (turnId === null || messageId === null || text === null || (channel !== "text" && channel !== "thinking")) return null;
      return { kind: "delta", turnId, messageId, index: num(raw, "index") ?? 0, channel, text };
    }
    case "hb":
      return { kind: "hb", t: num(raw, "t") };
    case "bye":
      return { kind: "bye", reason: str(raw, "reason") ?? "" };
    case "error":
      return { kind: "error", code: str(raw, "code") ?? "unknown", message: str(raw, "message") ?? "" };
    default:
      return null;
  }
}

/** follow 的远端命令串与 stdin（与 callHelper 同一口径：命令行只有助手路径，请求是 stdin 的第一行） */
export function followRequest(
  helperPath: string,
  args: { sessionId: string; offset: number; extra?: Record<string, unknown> },
): { command: string; stdin: string } {
  const payload = {
    cmd: "follow",
    args: { sessionId: requireUuid(args.sessionId, "sessionId"), offset: requireNonNegativeInt(args.offset, "offset"), ...args.extra },
  };
  return { command: helperCommand(helperPath), stdin: helperStdin(payload) };
}

export const FOLLOW_BACKOFF_MS: readonly number[] = [1000, 2000, 5000, 15_000];
/** 连接活过这么久才算稳，下次断了从阶梯第一级重来 */
const STABLE_MS = 30_000;
/** 这么久没有任何事件（心跳 15 秒一次）就当连接死了，kill 掉重连 */
const STALE_MS = 45_000;

export type FollowState = "connecting" | "live" | "down" | "stopped";

export interface FollowStreamOptions {
  exec: SshExecutor;
  streamer: SshStreamer;
  target: string;
  sessionId: string;
  /** 每次（重）连时现取的起始偏移：调用方视图里已经吃下的字节 */
  getOffset: () => number;
  onEvent: (event: FollowEvent) => void;
  /** 状态变化：live = 收到 hello；down = 断了、等重连（期间调用方退回轮询） */
  onState: (state: FollowState, detail: string) => void;
  backoffMs?: readonly number[];
  staleMs?: number;
  stableMs?: number;
  /** 只给测试：传给助手 follow 的额外参数（调小心跳 / 空闲上限 / 轮询间隔） */
  helperArgs?: Record<string, unknown>;
  /** 每次（重）连时现取的额外参数：跟副本时是 {mirror, generation, accept}（代号随视图变） */
  getExtra?: () => Record<string, unknown>;
  now?: () => number;
}

/**
 * 一条会话的 follow 连接。start 后自己管重连，stop 后彻底停（kill 子进程、清所有定时器）。
 * 「对端出错」（not-found / forbidden 等）同样按退避重试：工作区刚被删 / 会话刚出现都是暂态，
 * 期间调用方的轮询会把真实原因推给界面。
 */
export class FollowStream {
  private readonly options: Required<Omit<FollowStreamOptions, "helperArgs" | "getExtra">> & {
    helperArgs: Record<string, unknown>;
    getExtra: () => Record<string, unknown>;
  };
  private stream: SshStream | null = null;
  private state: FollowState = "down";
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private ladder = 0;
  private liveSince: number | null = null;
  /** 每次连接一个代号：旧连接迟到的回调一律丢掉 */
  private generation = 0;
  private lastExitDetail = "";

  constructor(options: FollowStreamOptions) {
    this.options = {
      backoffMs: FOLLOW_BACKOFF_MS,
      staleMs: STALE_MS,
      stableMs: STABLE_MS,
      now: () => Date.now(),
      ...options,
      helperArgs: options.helperArgs ?? {},
      getExtra: options.getExtra ?? (() => ({})),
    };
  }

  get currentState(): FollowState {
    return this.state;
  }

  start(): void {
    if (this.state === "stopped") return;
    void this.connect();
  }

  /** 彻底停：kill 子进程（远端 follow 读到 stdin EOF 退出），不再重连 */
  stop(): void {
    this.generation += 1;
    this.setState("stopped", "stopped");
    this.clearTimers();
    this.stream?.kill();
    this.stream = null;
  }

  /** 调用方发现偏移对不上（轮询抢先吃了一段）：立刻断开、按当前偏移重连，不进退避 */
  restartNow(reason: string): void {
    if (this.state === "stopped") return;
    this.generation += 1;
    this.clearTimers();
    this.stream?.kill();
    this.stream = null;
    this.setState("down", reason);
    void this.connect();
  }

  private setState(state: FollowState, detail: string): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onState(state, detail);
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    if (this.staleTimer !== null) clearTimeout(this.staleTimer);
    this.retryTimer = null;
    this.staleTimer = null;
  }

  private armStale(generation: number): void {
    if (this.staleTimer !== null) clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      if (generation !== this.generation) return;
      this.lastExitDetail = "no event within stale window";
      this.stream?.kill();
    }, this.options.staleMs);
    this.staleTimer.unref();
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.setState("connecting", "connecting");
    let helperPath: string;
    try {
      helperPath = await ensureHelper(this.options.exec, this.options.target);
    } catch (error) {
      if (generation !== this.generation) return;
      this.scheduleRetry(error instanceof Error ? error.message : String(error), false);
      return;
    }
    if (generation !== this.generation) return;
    const { command, stdin } = followRequest(helperPath, {
      sessionId: this.options.sessionId,
      offset: this.options.getOffset(),
      extra: { ...this.options.getExtra(), ...this.options.helperArgs },
    });
    let sawBye = false;
    this.lastExitDetail = "";
    this.armStale(generation);
    this.stream = this.options.streamer({
      target: this.options.target,
      command,
      stdin,
      onLine: (line) => {
        if (generation !== this.generation) return;
        this.armStale(generation);
        const event = parseFollowEvent(line);
        if (event === null) return;
        if (event.kind === "hello") {
          this.liveSince = this.options.now();
          this.setState("live", "hello");
        } else if (event.kind === "bye") {
          sawBye = true;
        } else if (event.kind === "error") {
          this.lastExitDetail = `follow error ${event.code}: ${event.message}`.slice(0, 300);
        }
        this.options.onEvent(event);
      },
      onExit: (exit) => {
        if (generation !== this.generation) return;
        this.stream = null;
        if (this.staleTimer !== null) clearTimeout(this.staleTimer);
        this.staleTimer = null;
        const detail =
          this.lastExitDetail ||
          `ssh exited (code ${String(exit.code)}, ${offlineReasonOf({ timedOut: false, stderr: exit.stderr, spawnError: exit.spawnError })}): ${(exit.spawnError ?? exit.stderr).trim().slice(0, 200)}`;
        // 空闲上限到了的正常退出：立刻重连，阶梯归零
        this.scheduleRetry(detail, sawBye);
      },
    });
  }

  private scheduleRetry(detail: string, immediate: boolean): void {
    if (this.state === "stopped") return;
    const now = this.options.now();
    if (immediate || (this.liveSince !== null && now - this.liveSince >= this.options.stableMs)) this.ladder = 0;
    this.liveSince = null;
    this.setState("down", detail);
    const steps = this.options.backoffMs;
    const delay = immediate ? 0 : (steps[Math.min(this.ladder, steps.length - 1)] ?? 15_000);
    if (!immediate) this.ladder += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref();
  }
}
