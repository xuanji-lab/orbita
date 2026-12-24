/**
 * 共享工作区的 contextBridge 面 —— 四层契约的第 3 层（契约在 shared/remote-sessions.ts）。
 * 只读摘要；打开 / 新开 / 发话这些动作还没有通道（第二层在叠层分支上等界面）。
 * subscribe：订阅后主进程有变化就推整份快照（没有订阅者不轮询）；返回退订函数。
 */
import { ipcRenderer } from "electron";
import {
  remoteChannels,
  remoteChatChannels,
  remotePushChannels,
  type RemoteReadArgs,
  type RemoteReadResult,
  type RemoteSendArgs,
  type RemoteSendResult,
  type RemoteSessionRef,
  type RemoteSnapshot,
  type RemoteStopArgs,
  type RemoteStopResult,
  type RemoteTranscriptUpdate,
  type RemoteWorkspaceRef,
} from "../../shared/remote-sessions.ts";
import {
  remoteNotesChannels,
  type RemoteNotePostArgs,
  type RemoteNotePostResult,
  type RemoteNotesSeenArgs,
  type RemoteNoteUpdateArgs,
  type RemoteNoteUpdateResult,
} from "../../shared/remote-notes.ts";

export const remoteApi = {
  /** 全部共享工作区的摘要；没开数据源回 null */
  list: (): Promise<RemoteSnapshot | null> => ipcRenderer.invoke(remoteChannels.list),
  /** 重连某个共享工作区，回整份新快照 */
  retry: (ref: RemoteWorkspaceRef): Promise<RemoteSnapshot | null> => ipcRenderer.invoke(remoteChannels.retry, ref),
  /** 订阅快照推送；返回退订函数（组件卸载时调） */
  subscribe: (listener: (snapshot: RemoteSnapshot | null) => void): (() => void) => {
    const handler = (_event: unknown, snapshot: RemoteSnapshot | null): void => listener(snapshot);
    ipcRenderer.on(remotePushChannels.snapshot, handler);
    void ipcRenderer.invoke(remotePushChannels.subscribe);
    return () => {
      ipcRenderer.removeListener(remotePushChannels.snapshot, handler);
      void ipcRenderer.invoke(remotePushChannels.unsubscribe);
    };
  },
  /** 对话区：读一条远程会话的记录（cursor 缺席 = 全量） */
  read: (args: RemoteReadArgs): Promise<RemoteReadResult> => ipcRenderer.invoke(remoteChatChannels.read, args),
  /** 在互联电脑上起一个回合（发话） */
  send: (args: RemoteSendArgs): Promise<RemoteSendResult> => ipcRenderer.invoke(remoteChatChannels.send, args),
  /** 停某个回合（任何人都能停任何人的） */
  stop: (args: RemoteStopArgs): Promise<RemoteStopResult> => ipcRenderer.invoke(remoteChatChannels.stop, args),
  /**
   * 看着一条会话：订阅即推一份全量，之后有新增才推；返回退订函数。一个窗口同时只看一条，
   * 看新的一条即隐式退订旧的——监听里按 sessionId 过滤，迟到的旧推送不会串到新会话上。
   */
  watch: (ref: RemoteSessionRef, listener: (update: RemoteTranscriptUpdate) => void): (() => void) => {
    const handler = (_event: unknown, update: RemoteTranscriptUpdate): void => {
      if (update.sessionId === ref.sessionId && update.host === ref.host && update.dir === ref.dir) listener(update);
    };
    ipcRenderer.on(remoteChatChannels.transcript, handler);
    void ipcRenderer.invoke(remoteChatChannels.watch, ref);
    return () => {
      ipcRenderer.removeListener(remoteChatChannels.transcript, handler);
      void ipcRenderer.invoke(remoteChatChannels.unwatch);
    };
  },
  /** 留言：发一条（成功后主进程已同步过快照，新留言跟着快照推过来） */
  postNote: (args: RemoteNotePostArgs): Promise<RemoteNotePostResult> => ipcRenderer.invoke(remoteNotesChannels.post, args),
  /** 留言：标完成 / 重新打开 / 撤回 */
  updateNote: (args: RemoteNoteUpdateArgs): Promise<RemoteNoteUpdateResult> => ipcRenderer.invoke(remoteNotesChannels.update, args),
  /** 留言：记成看过（只记在本机；主进程推一份盖好看过的快照） */
  markNotesSeen: (args: RemoteNotesSeenArgs): Promise<void> => ipcRenderer.invoke(remoteNotesChannels.seen, args),
};