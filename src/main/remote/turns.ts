/**
 * 共享工作区的回合操作（第二层）：起 / 停 / 按偏移读输出。
 *
 * 这一层只在叠层分支上备好，没有 IPC 调用点（界面的对话区还没做）——消费者的纪律：
 * 界面来接时直接用这三个函数。回合在服务器上脱离 ssh 存活（包装进程 + 进程组），
 * 断线重连后用 tailTurn 按偏移续读。
 *
 * 提示词不进远端命令行（ps 对同机其他用户可见）：走 0600 的 payload 文件 + claude 的 stdin。
 */
import type { RemoteAuthor } from "../../shared/remote-sessions.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { optionalModel, requireNonNegativeInt, requirePosixDir, requirePrompt, requireTurnId, requireUuid } from "./validate.ts";

export interface TurnCaller {
  /** Tailscale 查不到身份时的自报名（配置里的 me.name）；缺省用设备名 */
  name?: string;
  /** 本机设备名（os.hostname()） */
  device: string;
}

export interface StartTurnArgs extends TurnCaller {
  /** 服务器上的工作目录（共享工作区登记的目录） */
  dir: string;
  /** 新会话由客户端生成 UUID；续会话用已有 id */
  sessionId: string;
  prompt: string;
  /** true = 续（--resume），false = 新（--session-id） */
  resume?: boolean;
  model?: string;
  /** 主机配置里的 claudePath / claudeConfigDir（remote.json），没有传 null */
  claudePath?: string | null;
  claudeConfigDir?: string | null;
}

export type StartTurnResult = { started: true; turnId: string } | { started: false; busy: RemoteAuthor | null };

function parseAuthorShape(raw: unknown): RemoteAuthor | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const name = Reflect.get(raw, "name");
  if (typeof id !== "string" || id === "" || typeof name !== "string") return null;
  const device = Reflect.get(raw, "device");
  return { id, name, device: typeof device === "string" ? device : "", verified: Reflect.get(raw, "verified") === true };
}

export async function startTurn(exec: SshExecutor, target: string, args: StartTurnArgs): Promise<StartTurnResult> {
  const payload = {
    cmd: "start",
    args: {
      dir: requirePosixDir(args.dir, "dir"),
      sessionId: requireUuid(args.sessionId, "sessionId"),
      prompt: requirePrompt(args.prompt),
      resume: args.resume === true,
      model: optionalModel(args.model),
      claudePath: args.claudePath ?? undefined,
      claudeConfigDir: args.claudeConfigDir ?? undefined,
      name: args.name,
      device: args.device,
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
  return { started: false, busy: parseAuthorShape(Reflect.get(data, "busy")) };
}

export interface StopTurnArgs extends TurnCaller {
  sessionId: string;
  turnId: string;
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
      name: args.name,
      device: args.device,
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
