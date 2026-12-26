/**
 * 共享工作区文件的 IPC（shared/remote-files.ts，四层契约的第二层）：列文件夹、预览（取进只读缓存）、下载、取消、在文件夹中显示。
 * 下载的去处只留在主进程，界面只拿 downloadId；只活在这次运行里。
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { join } from "node:path";
import {
  isRemoteFileDownloadIdArgs,
  isRemoteFilePreviewArgs,
  isRemoteTreeDownloadArgs,
  isRemoteTreeListArgs,
  remoteFileChannels,
  remoteFilePushChannels,
  type RemoteFileDownloadResult,
  type RemoteFilePreviewResult,
  type RemoteTreeListResult,
} from "../../shared/remote-files.ts";
import type { RemoteOutputsSource } from "./outputs.ts";
import { downloadFile, outputReader, treeReader, type PreviewCache } from "./tree-files.ts";
import type { RemoteTreeSource } from "./tree.ts";

const TREE_OFF = "shared workspace files not available";

export function registerRemoteTreeIpc(deps: { tree: RemoteTreeSource | null; outputs: RemoteOutputsSource | null; cache: PreviewCache; fixture: boolean }): void {
  const { tree, outputs, cache } = deps;
  const running = new Map<string, AbortController>();
  const saved = new Map<string, string>();
  // 只给 fixture 下的脚本验收：不弹保存框，直接存进这个目录（真实数据源不读它）
  const scriptedDir = deps.fixture ? (process.env["ORBITA_REMOTE_FIXTURE_SAVE_DIR"] ?? "") : "";

  ipcMain.handle(remoteFileChannels.list, async (_event, raw: unknown): Promise<RemoteTreeListResult> => {
    if (!isRemoteTreeListArgs(raw)) throw new Error("invalid remote tree list args");
    if (tree === null) return { ok: false, failure: "offline", detail: TREE_OFF };
    return tree.list(raw);
  });

  ipcMain.handle(remoteFileChannels.preview, async (_event, raw: unknown): Promise<RemoteFilePreviewResult> => {
    if (!isRemoteFilePreviewArgs(raw)) throw new Error("invalid remote file preview args");
    const { file, known } = raw;
    if (file.kind === "tree") {
      if (tree === null) return { ok: false, failure: "offline", detail: TREE_OFF };
      return cache.preview(file, treeReader(tree, file), known);
    }
    if (outputs === null) return { ok: false, failure: "offline", detail: TREE_OFF };
    return cache.preview(file, outputReader(outputs, file), known);
  });

  ipcMain.handle(remoteFileChannels.download, async (event, raw: unknown): Promise<RemoteFileDownloadResult> => {
    if (!isRemoteTreeDownloadArgs(raw)) throw new Error("invalid remote tree download args");
    const { place, downloadId } = raw;
    if (tree === null) return { downloadId, state: "failed", failure: "offline", detail: TREE_OFF };
    if (running.has(downloadId) || saved.has(downloadId)) throw new Error("downloadId already used");
    const controller = new AbortController();
    running.set(downloadId, controller);
    const sender = event.sender;
    try {
      const result = await downloadFile(
        {
          reader: treeReader(tree, place),
          signal: controller.signal,
          onProgress: (progress) => {
            if (!sender.isDestroyed()) sender.send(remoteFilePushChannels.progress, progress);
          },
          chooseTarget: async (fileName) => {
            if (scriptedDir !== "") return join(scriptedDir, fileName);
            const window = BrowserWindow.fromWebContents(sender);
            const options = { defaultPath: join(app.getPath("downloads"), fileName) };
            const chosen = window === null ? await dialog.showSaveDialog(options) : await dialog.showSaveDialog(window, options);
            return chosen.canceled || chosen.filePath === undefined || chosen.filePath === "" ? null : chosen.filePath;
          },
        },
        downloadId,
      );
      if (result.state === "done") saved.set(downloadId, result.path);
      return result.state === "done" ? { downloadId, state: "done", fileName: result.fileName, size: result.size } : result;
    } finally {
      running.delete(downloadId);
    }
  });

  ipcMain.handle(remoteFileChannels.cancel, (_event, raw: unknown): void => {
    if (!isRemoteFileDownloadIdArgs(raw)) throw new Error("invalid download id");
    running.get(raw.downloadId)?.abort();
  });

  ipcMain.handle(remoteFileChannels.reveal, (_event, raw: unknown): boolean => {
    if (!isRemoteFileDownloadIdArgs(raw)) throw new Error("invalid download id");
    const path = saved.get(raw.downloadId);
    if (path === undefined) return false;
    shell.showItemInFolder(path);
    return true;
  });
}
