/** 只有我看得到的评论（shared/local-comments.ts）：入参当不可信，过不了校验的抛错 */
import { BrowserWindow, ipcMain } from "electron";
import {
  isLocalCommentPostArgs,
  isLocalCommentRetractArgs,
  isLocalThreadMarkArgs,
  localCommentChannels,
  localCommentPushChannels,
  type LocalComment,
  type LocalCommentResult,
} from "../../shared/local-comments.ts";
import { isKeptThreadMarkArgs, keptCommentChannels, keptCommentPushChannels, type KeptComment, type KeptMarkResult } from "../../shared/kept-comments.ts";
import { isUuid } from "../../shared/remote-sessions.ts";
import type { CommentCarry } from "./carry.ts";
import type { KeptCommentStore } from "./kept-store.ts";
import type { LocalCommentStore } from "./local-store.ts";

const COUNT_MAX_SESSIONS = 5000;

export function broadcastLocalComments(sessionId: string): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(localCommentPushChannels.changed, sessionId);
  }
}

export function registerLocalCommentIpc(store: LocalCommentStore, carry: CommentCarry): void {
  ipcMain.handle(localCommentChannels.list, (_e, sessionId: unknown): Promise<LocalComment[]> => {
    if (!isUuid(sessionId)) throw new Error("local-comments:list expects a session id");
    return store.list(sessionId);
  });
  ipcMain.handle(localCommentChannels.post, (_e, raw: unknown): Promise<LocalCommentResult> => {
    if (!isLocalCommentPostArgs(raw)) throw new Error("invalid local comment");
    return store.post(raw);
  });
  ipcMain.handle(localCommentChannels.retract, (_e, raw: unknown): Promise<LocalCommentResult> => {
    if (!isLocalCommentRetractArgs(raw)) throw new Error("invalid local comment retract args");
    return store.retract(raw);
  });
  ipcMain.handle(localCommentChannels.mark, (_e, raw: unknown): Promise<LocalCommentResult> => {
    if (!isLocalThreadMarkArgs(raw)) throw new Error("invalid local thread mark args");
    return store.mark(raw);
  });
  ipcMain.handle(localCommentChannels.count, (_e, raw: unknown): Promise<number> => {
    if (!Array.isArray(raw) || raw.length > COUNT_MAX_SESSIONS || !raw.every(isUuid)) throw new Error("local-comments:count expects session ids");
    return store.count(new Set(raw));
  });
  ipcMain.handle(localCommentChannels.upload, async (_e, raw: unknown): Promise<number> => {
    if (typeof raw !== "object" || raw === null) throw new Error("invalid local comment upload args");
    const localWorkspaceId: unknown = Reflect.get(raw, "localWorkspaceId");
    const sessionId: unknown = Reflect.get(raw, "sessionId");
    if (typeof localWorkspaceId !== "string" || localWorkspaceId === "" || !isUuid(sessionId)) throw new Error("invalid local comment upload args");
    return carry.share(localWorkspaceId, [sessionId]);
  });
}

export function broadcastKeptComments(sessionId: string): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(keptCommentPushChannels.changed, sessionId);
  }
}

export function registerKeptCommentIpc(store: KeptCommentStore): void {
  ipcMain.handle(keptCommentChannels.list, (_e, sessionId: unknown): Promise<KeptComment[]> => {
    if (!isUuid(sessionId)) throw new Error("kept-comments:list expects a session id");
    return store.list(sessionId);
  });
  ipcMain.handle(keptCommentChannels.mark, (_e, raw: unknown): Promise<KeptMarkResult> => {
    if (!isKeptThreadMarkArgs(raw)) throw new Error("invalid kept thread mark args");
    return store.mark(raw);
  });
}
