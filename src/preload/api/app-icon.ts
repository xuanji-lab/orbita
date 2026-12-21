/**
 * 应用图标 DIY 的 contextBridge 面 —— 四层契约的第 3 层。失败原因都在返回值里（不抛）。
 */
import { ipcRenderer } from "electron";
import {
  appIconChannels,
  type AppIconApplyRequest,
  type AppIconResult,
  type AppIconUploadReadResult,
  type AppIconUploadSaveRequest,
} from "../../shared/app-icon.ts";

export const appIconApi = {
  /** 把画好的 512×512 PNG 交给主进程：校验、缓存、换 Dock / 任务栏图标 */
  apply: (request: AppIconApplyRequest): Promise<AppIconResult> => ipcRenderer.invoke(appIconChannels.apply, request),
  /** 删缓存，回到打包图标 */
  reset: (): Promise<AppIconResult> => ipcRenderer.invoke(appIconChannels.reset),
  /** 存上传的星球图（PNG，长边 ≤ 1024） */
  saveUpload: (request: AppIconUploadSaveRequest): Promise<AppIconResult> => ipcRenderer.invoke(appIconChannels.saveUpload, request),
  /** 读回上次上传的星球图 */
  readUpload: (): Promise<AppIconUploadReadResult> => ipcRenderer.invoke(appIconChannels.readUpload),
};
