/**
 * docx 轻量编辑的 contextBridge 面 —— 四层契约的第 3 层（契约在 `shared/docx.ts`）。
 * 白名单在主进程：renderer 传 root/dir，主进程按会话的三类根现算并校验 realpath。
 *
 * 编辑请求是**主进程 → renderer**（agent 的 `edit_docx`）：renderer 订阅它，把请求交给
 * 当前挂着的 docx 编辑器，再用 `replyEdit` 回执。方向反过来，所以这里不是 invoke。
 *
 * 写权：`open` 回 `writable` + `leaseId`，只有持有者能 `save`；编辑器卸载时 `release`
 * 还权（主进程只认同一条令牌 + 同一个窗口，重复 / 迟到都安全）。
 */
import { ipcRenderer } from "electron";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import type {
  DocxEditReplyMessage,
  DocxEditRequestMessage,
  DocxLeaseUpdateRequest,
  DocxLeaseUpdateResult,
  DocxOpenRequest,
  DocxOpenResult,
  DocxReleaseRequest,
  DocxReleaseResult,
  DocxSaveRequest,
  DocxSaveResult,
} from "../../shared/docx.ts";

export const docxApi = {
  /** 读整份 .docx + 内容 hash（超过上限回 too-large，加密 / 坏包回 invalid） */
  open: (req: DocxOpenRequest): Promise<DocxOpenResult> => ipcRenderer.invoke(ipcChannels.docxOpen, req),
  /** 写回整份 .docx；expectedHash 与磁盘现状不一致回 conflict，不是写权持有者回 read-only */
  save: (req: DocxSaveRequest): Promise<DocxSaveResult> => ipcRenderer.invoke(ipcChannels.docxSave, req),
  /** 还回写权（关标签 / 编辑器卸载）；幂等，迟到或重复的还权不会误删新租约 */
  release: (req: DocxReleaseRequest): Promise<DocxReleaseResult> =>
    ipcRenderer.invoke(ipcChannels.docxRelease, req),
  /** 更新租约的会话 / 工作区（活跃标签切换上下文）；幂等，验证不过回 updated:false */
  updateLease: (req: DocxLeaseUpdateRequest): Promise<DocxLeaseUpdateResult> =>
    ipcRenderer.invoke(ipcChannels.docxLeaseUpdate, req),
  /** 订阅 agent 的 docx 编辑请求；返回值取消订阅（编辑器卸载时必须调，别留一份死宿主） */
  onEditRequest: (handler: (message: DocxEditRequestMessage) => void): (() => void) => {
    const listener = (_event: unknown, message: DocxEditRequestMessage): void => handler(message);
    ipcRenderer.on(ipcChannels.docxEditRequest, listener);
    return () => {
      ipcRenderer.removeListener(ipcChannels.docxEditRequest, listener);
    };
  },
  /** 回执一条编辑请求（主进程按 requestId 结账；超时后的回执会被丢弃） */
  replyEdit: (message: DocxEditReplyMessage): void => {
    void ipcRenderer.invoke(ipcChannels.docxEditReply, message);
  },
} as const;
