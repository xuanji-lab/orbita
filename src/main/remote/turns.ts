/**
 * 回合在服务器上脱离 ssh 存活（包装进程 + 进程组），断线重连后用 tailTurn 按偏移续读。
 *
 * 提示词不进任何命令行（ps 对同机其他用户可见）：客户端到助手走 ssh 的 stdin；助手到 claude 走 0600 的 payload 文件
 * （runs/<会话>/<回合>.json）+ claude 的 stdin。
 */
import type { RemoteAuthor } from "../../shared/remote-sessions.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { parseAuthor } from "./transcript.ts";
import { optionalEffort, optionalModel, requireNonNegativeInt, requirePosixDir, requirePrompt, requireTurnId, requireUuid } from "./validate.ts";

export interface StartTurnArgs {
  /** 我在这台互联电脑上的身份 id（remote.json 里记着的）：助手按名册核对，不在名册里就拒（no-identity） */
  identityId: string;
  dir: string;
  /** 新会话由客户端生成 UUID；续会话用已有 id */
  sessionId: string;
  prompt: string;
  /** true = 续（--resume），false = 新（--session-id） */
  resume?: boolean;
  /** 缺席 = 互联电脑的默认 */
  model?: string;
  effort?: string;
  claudePath?: string | null;
  claudeConfigDir?: string | null;
  /** "agent" = 这一轮是我的 Orbita 智能体交来的（交接，shared/handoff.ts）：助手登记主人时另记一笔，列表据此标出来 */
  via?: "agent";
  /** 这一次发送的 id（交接按它在账本里认出这一笔起的那一轮）：助手写进 start 行；老助手不认这个键，照常起 */
  requestId?: string;
}

const REQUEST_ID = /^[0-9A-Za-z-]{8,64}$/;

/** 形状不对就不带：带不上只是认不出那一轮，不该挡住这次发送 */
export function requestIdArg(requestId: string | undefined): { requestId: string } | Record<string, never> {
  return requestId !== undefined && REQUEST_ID.test(requestId) ? { requestId } : {};
}

export type StartTurnResult = { started: true; turnId: string } | { started: false; busy: RemoteAuthor | null };

export async function startTurn(exec: SshExecutor, target: string, args: StartTurnArgs): Promise<StartTurnResult> {
  const payload = {
    cmd: "start",
    args: {
      dir: requirePosixDir(args.dir, "dir"),
      sessionId: requireUuid(args.sessionId, "sessionId"),
      prompt: requirePrompt(args.prompt),
      resume: args.resume === true,
      model: optionalModel(args.model),
      effort: optionalEffort(args.effort),
      claudePath: args.claudePath ?? undefined,
      claudeConfigDir: args.claudeConfigDir ?? undefined,
      identityId: args.identityId,
      ...(args.via === "agent" ? { via: "agent" } : {}),
      ...requestIdArg(args.requestId),
    },
  };
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, payload, 45_000);
  if (typeof data !== "object" || data === null) throw new Error("unexpected start result shape");
  if (Reflect.get(data, "started") === true) {
    const turnId = Reflect.get(data, "turnId");
    if (typeof turnId !== "string") throw new Error("start returned started without turnId");
    return { started: true, turnId };
  }
  return { started: false, busy: parseAuthor(Reflect.get(data, "busy")) };
}

export interface StopTurnArgs {
  sessionId: string;
  turnId: string;
  /** 停的人在这台互联电脑上的身份 id；还没起名是 null（停不要求起名，账本里记成不署名） */
  identityId: string | null;
}

export async function stopTurn(
  exec: SshExecutor,
  target: string,
  args: StopTurnArgs,
): Promise<{ stopped: boolean; reason: string | null }> {
  const payload = {
    cmd: "stop",
    args: {
      sessionId: requireUuid(args.sessionId, "sessionId"),
      turnId: requireTurnId(args.turnId),
      ...(args.identityId === null ? {} : { identityId: args.identityId }),
    },
  };
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, payload);
  const stopped = typeof data === "object" && data !== null && Reflect.get(data, "stopped") === true;
  const reason = typeof data === "object" && data !== null ? Reflect.get(data, "reason") : null;
  if (stopped && reason === "subs-unreadable") {
    // 这一轮停了，它开的子会话一条没停：那边的名单读不出。界面暂不说，记一行
    const detail = Reflect.get(data, "detail");
    console.warn(`[remote] ${target} 上停了会话 ${args.sessionId} 的这一轮，但它的子会话名单读不出，子会话没停：${typeof detail === "string" ? detail : ""}`);
  }
  return { stopped, reason: typeof reason === "string" ? reason : null };
}

export interface TailTurnResult {
  /** 从 offset 起的内容（utf-8，最多 256KB） */
  data: string;
  offset: number;
  /**
   * 结束只能以进程退出为准：一次运行可能吐多个 result 事件（被 stop 过且留有后台任务的会话再 --resume，
   * 会先吐一个 num_turns=0、结果为空的 result，再跑真正的提示词、吐第二个 result）。
   * 不要拿第一个 result 事件当回合结束。
   */
  done: boolean;
  size: number;
  /** 包装进程留下的「起不来」原话（.err）；没有是 null */
  failed: string | null;
}

export async function tailTurn(
  exec: SshExecutor,
  target: string,
  args: { sessionId: string; turnId: string; offset: number },
): Promise<TailTurnResult> {
  const payload = {
    cmd: "tail",
    args: {
      sessionId: requireUuid(args.sessionId, "sessionId"),
      turnId: requireTurnId(args.turnId),
      offset: requireNonNegativeInt(args.offset, "offset"),
    },
  };
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, payload);
  if (typeof data !== "object" || data === null) throw new Error("unexpected tail result shape");
  const text = Reflect.get(data, "data");
  const offset = Reflect.get(data, "offset");
  if (typeof text !== "string" || typeof offset !== "number") throw new Error("unexpected tail result shape");
  return {
    data: text,
    offset,
    done: Reflect.get(data, "done") === true,
    size: typeof Reflect.get(data, "size") === "number" ? (Reflect.get(data, "size") as number) : 0,
    failed: typeof Reflect.get(data, "failed") === "string" && Reflect.get(data, "failed") !== "" ? String(Reflect.get(data, "failed")).slice(0, 300) : null,
  };
}

/** 结束只认回合进程退出（同 TailTurnResult.done 的说明）。 */
export type TurnOutcome =
  | { state: "running" }
  | {
      state: "ended";
      /** 失败：auth = Claude Code 登录失效；failed = 出错 / 没起来 / 被杀。null = 正常结束 */
      failure: { code: "auth" | "failed"; detail: string } | null;
      /** 这一轮最后的回答（stream-json 的 result 事件的正文）；没有 result 就结束了是 null */
      finalText: string | null;
      /** 助手说这一轮没有输出文件：可能没起来，也可能包装进程刚在账本记了 start、还没写出它 */
      noOutput?: true;
    }
  | { state: "unreachable"; detail: string };

export function lastResultText(data: string): string | null {
  let found: string | null = null;
  for (const line of data.split("\n")) {
    if (!line.includes('"type":"result"') && !line.includes('"type": "result"')) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null || Reflect.get(obj, "type") !== "result") continue;
    const text: unknown = Reflect.get(obj, "result");
    if (typeof text === "string") found = text;
  }
  return found;
}
