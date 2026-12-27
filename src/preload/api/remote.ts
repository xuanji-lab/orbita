/** subscribe：主进程有变化就推整份快照，没有订阅者不轮询。 */
import { ipcRenderer } from "electron";
import {
  remoteChannels,
  remoteChatChannels,
  remotePushChannels,
  type RemoteReadArgs,
  type RemoteReadResult,
  type RemoteRenameSessionArgs,
  type RemoteSendArgs,
  type RemoteSendResult,
  type RemoteSessionEditResult,
  type RemoteSessionRef,
  type RemoteSnapshot,
  type RemoteStopArgs,
  type RemoteStopResult,
  type RemoteTranscriptUpdate,
  type RemoteWorkspaceRef,
} from "../../shared/remote-sessions.ts";
import {
  remoteCommentChannels,
  remoteNotesChannels,
  type RemoteCommentPostArgs,
  type RemoteCommentPostResult,
  type RemoteThreadMarkArgs,
  type RemoteThreadMarkResult,
  type RemoteNotePostArgs,
  type RemoteNotePostResult,
  type RemoteNotesSeenArgs,
  type RemoteNoteUpdateArgs,
  type RemoteNoteUpdateResult,
} from "../../shared/remote-notes.ts";
import { remoteRunnerChannels, type RunnerInstallUpdate, type RunnerPrepareArgs, type RunnerPrepareResult, type RunnerSupply } from "../../shared/remote-agent.ts";

export const remoteApi = {
  /** 往互联电脑上放执行器的进度（我自己发话触发的，所有主窗口都收） */
  onRunnerInstall: (listener: (update: RunnerInstallUpdate) => void): (() => void) => {
    const handler = (_event: unknown, update: RunnerInstallUpdate): void => listener(update);
    ipcRenderer.on(remoteRunnerChannels.install, handler);
    return () => ipcRenderer.removeListener(remoteRunnerChannels.install, handler);
  },
  /** 这个应用的执行器从哪来：从源码跑的现做，打包的只有随包带的那几份 */
  runnerSupply: (): Promise<RunnerSupply> => ipcRenderer.invoke(remoteRunnerChannels.supply),
  /** 不等发话，现在就把执行器放上去；进度经 onRunnerInstall 推 */
  prepareRunner: (args: RunnerPrepareArgs): Promise<RunnerPrepareResult> => ipcRenderer.invoke(remoteRunnerChannels.prepare, args),
  list: (): Promise<RemoteSnapshot | null> => ipcRenderer.invoke(remoteChannels.list),
  retry: (ref: RemoteWorkspaceRef): Promise<RemoteSnapshot | null> => ipcRenderer.invoke(remoteChannels.retry, ref),
  subscribe: (listener: (snapshot: RemoteSnapshot | null) => void): (() => void) => {
    const handler = (_event: unknown, snapshot: RemoteSnapshot | null): void => listener(snapshot);
    ipcRenderer.on(remotePushChannels.snapshot, handler);
    void ipcRenderer.invoke(remotePushChannels.subscribe);
    return () => {
      ipcRenderer.removeListener(remotePushChannels.snapshot, handler);
      void ipcRenderer.invoke(remotePushChannels.unsubscribe);
    };
  },
  /** cursor 缺席 = 全量 */
  read: (args: RemoteReadArgs): Promise<RemoteReadResult> => ipcRenderer.invoke(remoteChatChannels.read, args),
  send: (args: RemoteSendArgs): Promise<RemoteSendResult> => ipcRenderer.invoke(remoteChatChannels.send, args),
  /** 任何人都能停任何人的回合 */
  stop: (args: RemoteStopArgs): Promise<RemoteStopResult> => ipcRenderer.invoke(remoteChatChannels.stop, args),
  /** 只有我开的；成功后主进程已经要了一份新快照 */
  renameSession: (args: RemoteRenameSessionArgs): Promise<RemoteSessionEditResult> => ipcRenderer.invoke(remoteChatChannels.renameSession, args),
  deleteSession: (args: RemoteSessionRef): Promise<RemoteSessionEditResult> => ipcRenderer.invoke(remoteChatChannels.deleteSession, args),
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
  /** 成功后主进程已同步过快照，新留言跟着快照推过来 */
  postNote: (args: RemoteNotePostArgs): Promise<RemoteNotePostResult> => ipcRenderer.invoke(remoteNotesChannels.post, args),
  updateNote: (args: RemoteNoteUpdateArgs): Promise<RemoteNoteUpdateResult> => ipcRenderer.invoke(remoteNotesChannels.update, args),
  /** 只记在本机；主进程推一份盖好看过的快照 */
  markNotesSeen: (args: RemoteNotesSeenArgs): Promise<void> => ipcRenderer.invoke(remoteNotesChannels.seen, args),
  /** 新开一串或回复；撤回一条走 updateNote(retract) */
  postComment: (args: RemoteCommentPostArgs): Promise<RemoteCommentPostResult> => ipcRenderer.invoke(remoteCommentChannels.post, args),
  markThread: (args: RemoteThreadMarkArgs): Promise<RemoteThreadMarkResult> => ipcRenderer.invoke(remoteCommentChannels.mark, args),
};