/**
 * 云电脑设置与共享工作区登记的 contextBridge 面 —— 四层契约的第 3 层（契约在 shared/remote-setup.ts）。
 */
import { ipcRenderer } from "electron";
import {
  remoteSetupChannels,
  type CloudAddWorkspaceArgs,
  type CloudComputerDraft,
  type CloudComputerUpdate,
  type CloudListDirsArgs,
  type CloudListDirsResult,
  type CloudProbe,
  type CloudProbeArgs,
  type CloudRemoveWorkspaceArgs,
  type CloudSettings,
  type CloudWorkspaceResult,
} from "../../shared/remote-setup.ts";

export const remoteSetupApi = {
  get: (): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.get),
  add: (draft: CloudComputerDraft): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.add, draft),
  update: (next: CloudComputerUpdate): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.update, next),
  /** 只是本机不再连它，云电脑上的东西不动 */
  remove: (id: string): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.remove, id),
  setMeName: (name: string | null): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.setMeName, name),
  probe: (args: CloudProbeArgs): Promise<CloudProbe> => ipcRenderer.invoke(remoteSetupChannels.probe, args),
  listDirs: (args: CloudListDirsArgs): Promise<CloudListDirsResult> => ipcRenderer.invoke(remoteSetupChannels.listDirs, args),
  addWorkspace: (args: CloudAddWorkspaceArgs): Promise<CloudWorkspaceResult> => ipcRenderer.invoke(remoteSetupChannels.addWorkspace, args),
  removeWorkspace: (args: CloudRemoveWorkspaceArgs): Promise<CloudWorkspaceResult> =>
    ipcRenderer.invoke(remoteSetupChannels.removeWorkspace, args),
};
