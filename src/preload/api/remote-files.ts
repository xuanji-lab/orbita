import { ipcRenderer } from "electron";
import {
  remoteFileChannels,
  remoteFilePushChannels,
  type RemoteFileDownloadProgress,
  type RemoteFileDownloadResult,
  type RemoteFilePreviewArgs,
  type RemoteFilePreviewResult,
  type RemoteTreeDownloadArgs,
  type RemoteTreeListArgs,
  type RemoteTreeListResult,
} from "../../shared/remote-files.ts";

export const remoteFilesApi = {
  list: (args: RemoteTreeListArgs): Promise<RemoteTreeListResult> => ipcRenderer.invoke(remoteFileChannels.list, args),
  preview: (args: RemoteFilePreviewArgs): Promise<RemoteFilePreviewResult> => ipcRenderer.invoke(remoteFileChannels.preview, args),
  /** 先弹保存框；取完（或取消、失败）才回 */
  download: (args: RemoteTreeDownloadArgs): Promise<RemoteFileDownloadResult> => ipcRenderer.invoke(remoteFileChannels.download, args),
  cancel: (downloadId: string): Promise<void> => ipcRenderer.invoke(remoteFileChannels.cancel, { downloadId }),
  /** 在文件管理器里显示这次取下来的那份；不是这次运行里取完的 downloadId 回 false */
  reveal: (downloadId: string): Promise<boolean> => ipcRenderer.invoke(remoteFileChannels.reveal, { downloadId }),
  onProgress: (listener: (progress: RemoteFileDownloadProgress) => void): (() => void) => {
    const handler = (_event: unknown, progress: RemoteFileDownloadProgress): void => listener(progress);
    ipcRenderer.on(remoteFilePushChannels.progress, handler);
    return () => ipcRenderer.removeListener(remoteFilePushChannels.progress, handler);
  },
};
