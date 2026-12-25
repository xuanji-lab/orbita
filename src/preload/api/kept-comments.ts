import { ipcRenderer } from "electron";
import { keptCommentChannels, keptCommentPushChannels, type KeptComment, type KeptMarkResult, type KeptThreadMarkArgs } from "../../shared/kept-comments.ts";

export const keptCommentsApi = {
  list: (sessionId: string): Promise<KeptComment[]> => ipcRenderer.invoke(keptCommentChannels.list, sessionId),
  mark: (args: KeptThreadMarkArgs): Promise<KeptMarkResult> => ipcRenderer.invoke(keptCommentChannels.mark, args),
  onChanged: (listener: (sessionId: string) => void): (() => void) => {
    const handler = (_event: unknown, sessionId: string): void => listener(sessionId);
    ipcRenderer.on(keptCommentPushChannels.changed, handler);
    return () => ipcRenderer.removeListener(keptCommentPushChannels.changed, handler);
  },
};
