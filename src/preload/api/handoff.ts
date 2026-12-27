import { ipcRenderer } from "electron";
import {
  handoffChannels,
  type HandoffEnginePick,
  type HandoffEvent,
  type HandoffPendingReport,
  type HandoffStopArgs,
  type HandoffView,
} from "../../shared/handoff.ts";

export const handoffApi = {
  list: (parentId: string): Promise<HandoffView[]> => ipcRenderer.invoke(handoffChannels.list, parentId),
  stop: (args: HandoffStopArgs): Promise<void> => ipcRenderer.invoke(handoffChannels.stop, args),
  /** 已交回、发起会话还没收到的回报 */
  pending: (): Promise<HandoffPendingReport[]> => ipcRenderer.invoke(handoffChannels.pending),
  /** 发起会话还在这台设备上的交接开的互联电脑会话 id */
  sessions: (): Promise<string[]> => ipcRenderer.invoke(handoffChannels.sessions),
  /** 链接会话输入框记着的服务（整份）：交接挑服务时用 */
  notePicks: (picks: HandoffEnginePick[]): Promise<void> => ipcRenderer.invoke(handoffChannels.picks, picks),
  onEvent: (listener: (event: HandoffEvent) => void): (() => void) => {
    const handler = (_e: unknown, event: HandoffEvent) => listener(event);
    ipcRenderer.on(handoffChannels.event, handler);
    return () => ipcRenderer.removeListener(handoffChannels.event, handler);
  },
};
