import { ipcMain } from "electron";
import { isRemoteReviewDiffArgs, remoteReviewChannels, type RemoteReviewDiffResult, type RemoteReviewListResult } from "../../shared/remote-review.ts";
import { isRemoteWorkspaceRef } from "../../shared/remote-sessions.ts";
import type { RemoteReviewSource } from "./review.ts";

export function registerRemoteReviewIpc(source: RemoteReviewSource): void {
  ipcMain.handle(remoteReviewChannels.list, async (_event, raw: unknown): Promise<RemoteReviewListResult> => {
    if (!isRemoteWorkspaceRef(raw)) throw new Error("invalid remote workspace ref");
    return source.list({ host: raw.host, dir: raw.dir });
  });
  ipcMain.handle(remoteReviewChannels.diff, async (_event, raw: unknown): Promise<RemoteReviewDiffResult> => {
    if (!isRemoteReviewDiffArgs(raw)) throw new Error("invalid remote review diff args");
    return source.diff({ host: raw.host, dir: raw.dir, folder: raw.folder, path: raw.path, ...(raw.from === undefined ? {} : { from: raw.from }) });
  });
}
