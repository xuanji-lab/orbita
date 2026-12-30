/**
 * 给我开的互联会话改名、删除。谁能做由互联电脑上的助手按它记着的主人再查一遍，
 * 这里只把入参收紧、把助手的错误码翻成契约里的失败。
 */
import { callHelper, ensureHelper, HelperCallError, HelperTransportError, unreadableRecordOf } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { isUuid, type RemoteSessionEditResult } from "../../shared/remote-sessions.ts";

function requireSessionId(sessionId: string): string {
  if (!isUuid(sessionId)) throw new HelperCallError("invalid", "sessionId must be a UUID");
  return sessionId;
}

export async function renameRemoteSession(exec: SshExecutor, target: string, args: { sessionId: string; title: string; identityId: string }): Promise<void> {
  const payload = { cmd: "session-rename", args: { sessionId: requireSessionId(args.sessionId), title: args.title.trim(), identityId: args.identityId } };
  await callHelper<unknown>(exec, target, await ensureHelper(exec, target), payload);
}

export async function deleteRemoteSession(exec: SshExecutor, target: string, args: { sessionId: string; identityId: string }): Promise<void> {
  const payload = { cmd: "session-delete", args: { sessionId: requireSessionId(args.sessionId), identityId: args.identityId } };
  await callHelper<unknown>(exec, target, await ensureHelper(exec, target), payload);
}

export function sessionEditFailure(error: unknown): Extract<RemoteSessionEditResult, { ok: false }> {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.detail };
  if (!(error instanceof HelperCallError)) return { ok: false, failure: "invalid", detail };
  const record = unreadableRecordOf(error);
  if (record !== null) return { ok: false, failure: "unreadable", detail, ...(record.shown === null ? {} : { file: record.shown }) };
  switch (error.code) {
    case "not-owner":
    case "no-identity":
      return { ok: false, failure: "read-only", detail };
    case "running":
      return { ok: false, failure: "running", detail };
    case "not-found":
      return { ok: false, failure: "missing", detail };
    case "unknown-command":
      return { ok: false, failure: "old-helper", detail };
    default:
      return { ok: false, failure: "invalid", detail };
  }
}

