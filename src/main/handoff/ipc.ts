/**
 * 交接的 IPC —— 四层契约的第 2 层（契约在 shared/handoff.ts）。
 * list = 面板列这个发起会话名下的交接；stop = 面板里用户停；pending = renderer 起来后取「交回了、还没收到」的那些。
 * 推送：HandoffService 的 broadcast 经这里发给所有主窗口。
 */
import { ipcMain } from "electron";
import { handoffChannels, isHandoffStopArgs, type HandoffEvent, type HandoffPendingReport, type HandoffView } from "../../shared/handoff.ts";
import { mainWindows } from "../window/main-windows.ts";
import type { HandoffService } from "./service.ts";

export function registerHandoffIpc(service: HandoffService): void {
  ipcMain.handle(handoffChannels.list, (_event, parentId: unknown): Promise<HandoffView[]> => {
    if (typeof parentId !== "string" || parentId === "") throw new Error("invalid parent session id");
    return service.views(parentId);
  });
  ipcMain.handle(handoffChannels.stop, (_event, raw: unknown): Promise<void> => {
    if (!isHandoffStopArgs(raw)) throw new Error("invalid hand-off stop args");
    return service.stopByUser(raw.parentId, raw.handoffId);
  });
  ipcMain.handle(handoffChannels.pending, (): Promise<HandoffPendingReport[]> => service.pending());
}

export function broadcastHandoffEvent(event: HandoffEvent): void {
  for (const window of mainWindows.list()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(handoffChannels.event, event);
  }
}
