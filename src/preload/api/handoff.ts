import { ipcRenderer } from "electron";
import {
  handoffChannels,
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
  onEvent: (listener: (event: HandoffEvent) => void): (() => void) => {
    const handler = (_e: unknown, event: HandoffEvent) => listener(event);
    ipcRenderer.on(handoffChannels.event, handler);
    return () => ipcRenderer.removeListener(handoffChannels.event, handler);
  },
};
