import { ipcRenderer } from "electron";
import {
  remoteOutputChannels,
  remoteOutputPushChannels,
  type RemoteOutputDownloadArgs,
  type RemoteOutputDownloadProgress,
  type RemoteOutputDownloadResult,
  type RemoteOutputsResult,
} from "../../shared/remote-outputs.ts";
import type { RemoteSessionRef } from "../../shared/remote-sessions.ts";

export const remoteOutputsApi = {
  list: (ref: RemoteSessionRef): Promise<RemoteOutputsResult> => ipcRenderer.invoke(remoteOutputChannels.list, ref),
  /** 先弹保存框；取完（或取消、失败）才回 */
  download: (args: RemoteOutputDownloadArgs): Promise<RemoteOutputDownloadResult> => ipcRenderer.invoke(remoteOutputChannels.download, args),
  cancel: (downloadId: string): Promise<void> => ipcRenderer.invoke(remoteOutputChannels.cancel, { downloadId }),
  /** 用系统默认的程序打开这次取下来的那份；不是这次运行里取完的 downloadId 回 false */
  open: (downloadId: string): Promise<boolean> => ipcRenderer.invoke(remoteOutputChannels.open, { downloadId }),
  reveal: (downloadId: string): Promise<boolean> => ipcRenderer.invoke(remoteOutputChannels.reveal, { downloadId }),
  onProgress: (listener: (progress: RemoteOutputDownloadProgress) => void): (() => void) => {
    const handler = (_event: unknown, progress: RemoteOutputDownloadProgress): void => listener(progress);
    ipcRenderer.on(remoteOutputPushChannels.progress, handler);
    return () => ipcRenderer.removeListener(remoteOutputPushChannels.progress, handler);
  },
};
