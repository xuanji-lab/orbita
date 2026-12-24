/**
 * 交给互联电脑（hand-off）的 contextBridge 面 —— 四层契约的第 3 层（契约在 shared/handoff.ts）。
 * 只依赖 electron 与 src/shared。消费者：子会话面板（列交接、停）与会话的投递路（启动时取没收到的回报）。
 */
import { ipcRenderer } from "electron";
import {
  handoffChannels,
  type HandoffEvent,
  type HandoffPendingReport,
  type HandoffStopArgs,
  type HandoffView,
} from "../../shared/handoff.ts";

export const handoffApi = {
  /** 这个发起会话名下的交接（主进程按落盘的账现算） */
  list: (parentId: string): Promise<HandoffView[]> => ipcRenderer.invoke(handoffChannels.list, parentId),
  /** 用户在面板里停一条交接（互联电脑上那一轮停下，账本落 stop） */
  stop: (args: HandoffStopArgs): Promise<void> => ipcRenderer.invoke(handoffChannels.stop, args),
  /** 已交回、发起会话还没收到的回报（renderer 起来时取一次，走子会话回报的同一条投递路） */
  pending: (): Promise<HandoffPendingReport[]> => ipcRenderer.invoke(handoffChannels.pending),
  onEvent: (listener: (event: HandoffEvent) => void): (() => void) => {
    const handler = (_e: unknown, event: HandoffEvent) => listener(event);
    ipcRenderer.on(handoffChannels.event, handler);
    return () => ipcRenderer.removeListener(handoffChannels.event, handler);
  },
};
