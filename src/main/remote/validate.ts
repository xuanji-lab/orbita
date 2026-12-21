/**
 * 共享工作区写路径（起 / 停 / 读回合、名单管理）的入参校验。
 * 主进程先校验一遍（坏的当场抛，不发 ssh），助手在服务器上再校验一遍——两边都当入参不可信。
 */
import { isRemoteEffort, isRemoteModel, type RemoteEffort } from "../../shared/remote-sessions.ts";
import { HelperCallError } from "./helper-client.ts";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TURN_ID_RE = /^[0-9a-f]{12}$/;

export function requireUuid(value: string, field: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new HelperCallError("invalid", `${field} 必须是 UUID`);
  }
  return value;
}

export function requireTurnId(value: string): string {
  if (typeof value !== "string" || !TURN_ID_RE.test(value)) {
    throw new HelperCallError("invalid", "turnId 形状不对");
  }
  return value;
}

/** POSIX 绝对路径（远端是 Linux / macOS）：/ 开头、无 NUL、限长；尾部 / 去掉（根目录除外） */
export function requirePosixDir(value: string, field: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed.startsWith("/") || trimmed.includes("\0") || trimmed.length > 512) {
    throw new HelperCallError("invalid", `${field} 必须是绝对路径`);
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

export function requirePrompt(value: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 64 * 1024) {
    throw new HelperCallError("invalid", "prompt 空或超长（上限 64KB）");
  }
  return value;
}

/** 模型（进远端 argv 的 --model）：与契约同一个形状（Claude Code 的别名或完整型号名，不以 - 开头、无空白、至多 64 个） */
export function optionalModel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!isRemoteModel(value)) throw new HelperCallError("invalid", "model 名字形状不对");
  return value;
}

/** 思考档（进远端 argv 的 --effort）：只收契约里那几档 */
export function optionalEffort(value: string | undefined): RemoteEffort | undefined {
  if (value === undefined) return undefined;
  if (!isRemoteEffort(value)) throw new HelperCallError("invalid", "effort 不是认得的档位");
  return value;
}

export function requireNonNegativeInt(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new HelperCallError("invalid", `${field} 必须是非负整数`);
  }
  return value;
}
