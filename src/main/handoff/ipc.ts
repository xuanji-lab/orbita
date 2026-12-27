import { ipcMain } from "electron";
import { handoffChannels, isHandoffStopArgs, type HandoffEvent, type HandoffPendingReport, type HandoffView } from "../../shared/handoff.ts";
import { mainWindows } from "../window/main-windows.ts";
import { validEnginePicks, type HandoffService } from "./service.ts";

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
  ipcMain.handle(handoffChannels.sessions, (): Promise<string[]> => service.startedHere());
  ipcMain.handle(handoffChannels.picks, (_event, raw: unknown): void => {
    service.notePicks(validEnginePicks(raw));
  });
}

export function broadcastHandoffEvent(event: HandoffEvent): void {
  for (const window of mainWindows.list()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(handoffChannels.event, event);
  }
}
