/**
 * agent 的 `edit_docx` 主进程侧中转：把请求送进**持有写权租约的那个窗口**，等它回执。
 *
 * 为什么不是「第一个主窗口」：docx 的唯一写入口是 renderer 里活着的编辑器，而写权按
 * 文件身份收成一份（`lease.ts`）。同一份文档可能在一个窗口里开着、另一个窗口只读，
 * 多开时 `mainWindows.list()[0]` 正好可能是只读那一个，请求会投错地方（被回 not-open，
 * 或者更糟——投给另一份文档的宿主）。租约里记着 owning webContents，按它送。
 *
 * 纯模块（只 import electron 与 shared 类型），Electron harness 可以直接加载它。
 */
import { webContents } from "electron";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import {
  DOCX_EDIT_TIMEOUT_MS,
  type DocxEditOutcome,
  type DocxEditReplyMessage,
  type DocxEditRequestMessage,
} from "../../shared/docx.ts";
import type { DocxLeaseOwner } from "./lease.ts";

/** 在途的 docx 编辑请求：按 requestId 对号，renderer 回执时结账 */
interface PendingEdit {
  settle: (outcome: DocxEditOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
  /** 请求投给的那个窗口：回执必须来自它，别的窗口拿着 requestId 也不算数 */
  ownerWebContentsId: number;
}

const pendingEdits = new Map<string, PendingEdit>();

/**
 * 把一条编辑请求交给持有写权的窗口，等它回执。
 *
 * 三个失败面都回**值**不回异常：窗口没了 / renderer 没回 / 超时——模型据此说一句人话，
 * 不需要理解 Electron 的进程边界。
 */
export function dispatchDocxEdit(message: DocxEditRequestMessage, owner: DocxLeaseOwner): Promise<DocxEditOutcome> {
  const contents = webContents.fromId(owner.webContentsId);
  if (contents === undefined || contents === null || contents.isDestroyed()) {
    return Promise.resolve({
      ok: false,
      reason: "not-open",
      error: "持有这份文档写权的窗口已经关掉了，现在没有可以写入的编辑器。请让用户重新打开它。",
    });
  }
  return new Promise<DocxEditOutcome>((resolve) => {
    const timer = setTimeout(() => {
      pendingEdits.delete(message.requestId);
      resolve({
        ok: false,
        reason: "busy",
        error: `编辑器 ${DOCX_EDIT_TIMEOUT_MS / 1000} 秒内没有回执（文档可能太大或排版卡住了）。`,
      });
    }, DOCX_EDIT_TIMEOUT_MS);
    pendingEdits.set(message.requestId, { settle: resolve, timer, ownerWebContentsId: owner.webContentsId });
    contents.send(ipcChannels.docxEditRequest, message);
  });
}

/**
 * renderer 对 agent 编辑请求的回执。三种都直接丢弃：已超时（迟到）、requestId 不存在、
 * **回执来自别的窗口**（只有被请求的那个 webContents 的回执算数——否则任意窗口拿到一个
 * requestId 就能替别人结账，把真实编辑者的回执挤成「超时」）。
 */
export function settleDocxEditReply(reply: DocxEditReplyMessage, webContentsId: number): void {
  const pending = pendingEdits.get(reply.requestId);
  if (pending === undefined) return;
  if (pending.ownerWebContentsId !== webContentsId) return;
  pendingEdits.delete(reply.requestId);
  clearTimeout(pending.timer);
  pending.settle(reply.outcome);
}
