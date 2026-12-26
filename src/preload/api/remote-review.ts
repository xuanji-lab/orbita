import { ipcRenderer } from "electron";
import { remoteReviewChannels, type RemoteReviewDiffArgs, type RemoteReviewDiffResult, type RemoteReviewListResult } from "../../shared/remote-review.ts";
import type { RemoteWorkspaceRef } from "../../shared/remote-sessions.ts";

export const remoteReviewApi = {
  list: (ref: RemoteWorkspaceRef): Promise<RemoteReviewListResult> => ipcRenderer.invoke(remoteReviewChannels.list, ref),
  diff: (args: RemoteReviewDiffArgs): Promise<RemoteReviewDiffResult> => ipcRenderer.invoke(remoteReviewChannels.diff, args),
};
