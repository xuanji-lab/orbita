import { ipcRenderer } from "electron";
import { meProfileChannels, meProfilePushChannels, type MeProfile, type MeSetNameResult } from "../../shared/me-profile.ts";

export const meProfileApi = {
  get: (): Promise<MeProfile> => ipcRenderer.invoke(meProfileChannels.get),
  /** 本机存下就回成功；跟着它的那几台在后台改，结果经 onChanged 推来 */
  setName: (name: string): Promise<MeSetNameResult> => ipcRenderer.invoke(meProfileChannels.setName, { name }),
  onChanged: (listener: (profile: MeProfile) => void): (() => void) => {
    const handler = (_event: unknown, profile: MeProfile): void => listener(profile);
    ipcRenderer.on(meProfilePushChannels.changed, handler);
    return () => ipcRenderer.removeListener(meProfilePushChannels.changed, handler);
  },
};
