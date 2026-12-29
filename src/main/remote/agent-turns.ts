/**
 * 用自己的模型在互联电脑上跑一轮：请求（含密钥）只走 ssh 的 stdin；助手把它经管道交给执行器，
 * 自己不落盘。停、跟随、读转录与 Claude Code 的回合共用同一套命令（stop / follow / transcript）。
 */
import type { ProviderSecrets } from "../../shared/agent-ipc.ts";
import type { LinkedPlace, RunnerProvider } from "../../shared/remote-agent.ts";
import type { LinkedSubAgent } from "../../shared/linked-sub.ts";
import type { ThinkingLevel } from "../../shared/thinking.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { parseAuthor } from "./transcript.ts";
import { requestIdArg, type StartTurnResult } from "./turns.ts";
import { requirePosixDir, requirePrompt, requireUuid } from "./validate.ts";

export interface StartAgentTurnArgs {
  identityId: string;
  dir: string;
  sessionId: string;
  prompt: string;
  /** 互联电脑上装好的那一份执行器的文件名 */
  runner: string;
  provider: ProviderSecrets;
  /** 列表与模型行上显示的服务名（与本机一致）；不含密钥 */
  label: { name: string; kind?: string };
  modelId: string;
  thinkingLevel: ThinkingLevel;
  /** 本机 Orbita 智能体交来的（交接）：助手登记主人时另记一笔。老助手不认这个键，照常起，只是不标 */
  via?: "agent";
  /** 按最近一次探测说的这台电脑；助手原样转交执行器。老助手不认这个键，那一轮照样起 */
  place?: LinkedPlace;
  /** 这台电脑上哪些命令行智能体能接子会话（shared/linked-sub.ts）；助手原样转交执行器。老助手不认这个键，那一轮没有子会话这件工具 */
  subAgents?: LinkedSubAgent[];
  /** 同 StartTurnArgs.requestId */
  requestId?: string;
}

export function runnerProviderOf(secrets: ProviderSecrets): RunnerProvider {
  return {
    id: secrets.id,
    api: secrets.api,
    baseUrl: secrets.baseUrl,
    apiKey: secrets.apiKey,
    ...(secrets.headers === undefined ? {} : { headers: secrets.headers }),
    models: secrets.models.map((model) => ({ ...model })),
    ...(secrets.catalogId === undefined ? {} : { catalogId: secrets.catalogId }),
    ...(secrets.catalogAuthoritative === true ? { catalogAuthoritative: true } : {}),
  };
}

export async function startAgentTurn(exec: SshExecutor, target: string, args: StartAgentTurnArgs): Promise<StartTurnResult> {
  const payload = {
    cmd: "agent-start",
    args: {
      dir: requirePosixDir(args.dir, "dir"),
      sessionId: requireUuid(args.sessionId, "sessionId"),
      prompt: requirePrompt(args.prompt),
      runner: args.runner,
      provider: runnerProviderOf(args.provider),
      label: args.label,
      modelId: args.modelId,
      thinkingLevel: args.thinkingLevel,
      identityId: args.identityId,
      ...(args.via === "agent" ? { via: "agent" } : {}),
      ...(args.place === undefined ? {} : { place: args.place }),
      ...(args.subAgents === undefined ? {} : { subAgents: args.subAgents }),
      ...requestIdArg(args.requestId),
    },
  };
  const helperPath = await ensureHelper(exec, target);
  const data = await callHelper<unknown>(exec, target, helperPath, payload, 45_000);
  if (typeof data !== "object" || data === null) throw new Error("unexpected agent-start result shape");
  if (Reflect.get(data, "started") === true) {
    const turnId = Reflect.get(data, "turnId");
    if (typeof turnId !== "string") throw new Error("agent-start returned started without turnId");
    return { started: true, turnId };
  }
  return { started: false, busy: parseAuthor(Reflect.get(data, "busy")) };
}
