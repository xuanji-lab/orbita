/**
 * 共享工作区的回合操作（第二层）：起 / 停 / 按偏移读输出。
 *
 * 这一层只在叠层分支上备好，没有 IPC 调用点（界面的对话区还没做）——消费者的纪律：
 * 界面来接时直接用这三个函数。回合在服务器上脱离 ssh 存活（包装进程 + 进程组），
 * 断线重连后用 tailTurn 按偏移续读。
 *
 * 提示词不进任何命令行（ps 对同机其他用户可见）：客户端到助手走 ssh 的 stdin（helper-client 的 helperStdin，
 * 远端命令串只有助手路径与 --stdin，本机 ssh 的命令行也是这一串）；助手到 claude 走 0600 的 payload 文件
 * （runs/<会话>/<回合>.json，只有共享账号读得到）+ claude 的 stdin。helper-stdin.test.ts 把这两段都测住。
 */
import type { RemoteAuthor } from "../../shared/remote-sessions.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { parseAuthor } from "./transcript.ts";
import { optionalEffort, optionalModel, requireNonNegativeInt, requirePosixDir, requirePrompt, requireTurnId, requireUuid } from "./validate.ts";

export interface StartTurnArgs {
  /** 我在这台互联电脑上的身份 id（remote.json 里记着的）：助手按名册核对，不在名册里就拒（no-identity） */
  identityId: string;
  /** 服务器上的工作目录（共享工作区登记的目录） */
  dir: string;
  /** 新会话由客户端生成 UUID；续会话用已有 id */
  sessionId: string;
  prompt: string;
  /** true = 续（--resume），false = 新（--session-id） */
  resume?: boolean;
  /** 这一轮的模型与思考档（--model / --effort）；缺席 = 互联电脑的默认 */
  model?: string;
  effort?: string;
  /** 主机配置里的 claudePath / claudeConfigDir（remote.json），没有传 null */
  claudePath?: string | null;
  claudeConfigDir?: string | null;
  /** "agent" = 这一轮是我的 Orbita 智能体交来的（交接，shared/handoff.ts）：助手登记主人时另记一笔，列表据此标出来 */
  via?: "agent";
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
  return { stopped, reason: typeof reason === "string" ? reason : null };
}

export interface TailTurnResult {
  /** 从 offset 起的内容（utf-8，最多 256KB） */
  data: string;
  /** 下次从这个偏移接着读 */
  offset: number;
  /**
   * 回合结束了（回合进程不在）。注意：结束只能以进程退出为准——一次运行可能吐多个
   * result 事件（2026-12-05 真机实测：被 stop 过且留有后台任务的会话再 --resume，会先吐一个
   * num_turns=0、结果为空的 result，再跑真正的提示词、吐第二个 result）。界面接的时候
   * 不要拿第一个 result 事件当回合结束。
   */
  done: boolean;
  size: number;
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
  };
}

/**
 * 一轮现在怎样了（交接的看守用，main/handoff/）：在跑 / 结束了（失败的分类与原文、最后的回答）/ 连不上。
 * 结束只认回合进程退出（同 TailTurnResult.done 的说明）。真实一支由 RemoteChatService.turnOutcome 读回合输出的尾部，
 * fixture 由 RemoteChatFixture.turnOutcome 按合成的时间表给
 */
export type TurnOutcome =
  | { state: "running" }
  | {
      state: "ended";
      /** 失败：auth = Claude Code 登录失效；failed = 出错 / 没起来 / 被杀。null = 正常结束 */
      failure: { code: "auth" | "failed"; detail: string } | null;
      /** 这一轮最后的回答（stream-json 的 result 事件的正文）；没有 result 就结束了是 null */
      finalText: string | null;
    }
  | { state: "unreachable"; detail: string };

/** 回合输出（ndjson）里最后一个 result 事件的正文；没有 / 解析不了 = null */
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
