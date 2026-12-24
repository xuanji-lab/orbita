/**
 * 人的头像图的 contextBridge 面 —— 四层契约的第 3 层（契约在 shared/remote-pictures.ts）。
 */
import { ipcRenderer } from "electron";
import {
  remotePictureChannels,
  remotePicturePushChannels,
  type PersonPictureResult,
  type PersonPictures,
} from "../../shared/remote-pictures.ts";

export const remotePicturesApi = {
  /** 我的图 + 本机存着的同事的图 */
  get: (): Promise<PersonPictures> => ipcRenderer.invoke(remotePictureChannels.get),
  /** 换我的图（已裁成方、缩好的字节）；本机存下就回成功，传到各台互联电脑在后台做 */
  set: (bytes: Uint8Array): Promise<PersonPictureResult> => ipcRenderer.invoke(remotePictureChannels.set, bytes),
  /** 去掉我的图，回到首字 */
  clear: (): Promise<PersonPictureResult> => ipcRenderer.invoke(remotePictureChannels.clear),
  /** 图变了（整份）；回退订函数 */
  onChanged: (listener: (pictures: PersonPictures) => void): (() => void) => {
    const handler = (_event: unknown, pictures: PersonPictures): void => listener(pictures);
    ipcRenderer.on(remotePicturePushChannels.changed, handler);
    return () => ipcRenderer.removeListener(remotePicturePushChannels.changed, handler);
  },
};
