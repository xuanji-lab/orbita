/** 只有我看得到的评论（shared/local-comments.ts）。入参非法时主进程抛错，这里原样返回 rejected promise */
import { ipcRenderer } from "electron";
import {
  localCommentChannels,
  localCommentPushChannels,
  type LocalComment,
  type LocalCommentPostArgs,
  type LocalCommentResult,
  type LocalCommentRetractArgs,
  type LocalCommentUploadArgs,
  type LocalThreadMarkArgs,
} from "../../shared/local-comments.ts";

export const localCommentsApi = {
  list: (sessionId: string): Promise<LocalComment[]> => ipcRenderer.invoke(localCommentChannels.list, sessionId),
  post: (args: LocalCommentPostArgs): Promise<LocalCommentResult> => ipcRenderer.invoke(localCommentChannels.post, args),
  retract: (args: LocalCommentRetractArgs): Promise<LocalCommentResult> => ipcRenderer.invoke(localCommentChannels.retract, args),
  mark: (args: LocalThreadMarkArgs): Promise<LocalCommentResult> => ipcRenderer.invoke(localCommentChannels.mark, args),
  count: (sessionIds: readonly string[]): Promise<number> => ipcRenderer.invoke(localCommentChannels.count, sessionIds),
  upload: (args: LocalCommentUploadArgs): Promise<number> => ipcRenderer.invoke(localCommentChannels.upload, args),
  /** 参数是改了的那条会话的 id；返回退订函数 */
  onChanged: (listener: (sessionId: string) => void): (() => void) => {
    const handler = (_event: unknown, sessionId: string): void => listener(sessionId);
    ipcRenderer.on(localCommentPushChannels.changed, handler);
    return () => ipcRenderer.removeListener(localCommentPushChannels.changed, handler);
  },
};
