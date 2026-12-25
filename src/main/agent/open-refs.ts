/**
 * 发送请求里的 openRefs（输入框上方留着「开给同伴」的会话）→ 交给上传侧再判、记下。
 * 只认用户从输入框发的这一轮；自动化、子会话通道、主进程自己开的轮一律不开任何会话，消息正文更不看。
 */
import type { ComputerUseTurnOrigin } from "../../shared/computer-use.ts";
import { OPENED_REFS_MAX } from "../../shared/session.ts";

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function openRefsOf(input: { sessionId: string; openRefs?: unknown }, origin: ComputerUseTurnOrigin): string[] {
  if (origin !== "user" || !Array.isArray(input.openRefs)) return [];
  const ids: string[] = [];
  for (const id of input.openRefs) {
    if (typeof id !== "string" || !SESSION_ID_RE.test(id) || id === input.sessionId || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= OPENED_REFS_MAX) break;
  }
  return ids;
}

export async function openRefsAfterSend(
  input: { sessionId: string; openRefs?: unknown },
  origin: ComputerUseTurnOrigin,
  open: (writingId: string, ids: readonly string[]) => Promise<unknown>,
): Promise<void> {
  const ids = openRefsOf(input, origin);
  if (ids.length === 0) return;
  await open(input.sessionId, ids).catch((error: unknown) => {
    console.error("[mirror] 发送时开给同伴的会话没记上", input.sessionId, error);
  });
}
