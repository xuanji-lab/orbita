import { ipcRenderer } from "electron";
import {
  remotePictureChannels,
  remotePicturePushChannels,
  type PersonPictureResult,
  type PersonPictures,
} from "../../shared/remote-pictures.ts";

export const remotePicturesApi = {
  get: (): Promise<PersonPictures> => ipcRenderer.invoke(remotePictureChannels.get),
  /** 本机存下就回成功，传到各台互联电脑在后台做 */
  set: (bytes: Uint8Array): Promise<PersonPictureResult> => ipcRenderer.invoke(remotePictureChannels.set, bytes),
  clear: (): Promise<PersonPictureResult> => ipcRenderer.invoke(remotePictureChannels.clear),
  onChanged: (listener: (pictures: PersonPictures) => void): (() => void) => {
    const handler = (_event: unknown, pictures: PersonPictures): void => listener(pictures);
    ipcRenderer.on(remotePicturePushChannels.changed, handler);
    return () => ipcRenderer.removeListener(remotePicturePushChannels.changed, handler);
  },
};
