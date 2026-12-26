import { createContext, useContext } from "react";

/**
 * 互联电脑上的会话里，记录提到的文件在文件面板里打开（同一套预览）。只有那条会话在互联电脑上跑、
 * 那台电脑的助手认得文件树时才提供；canOpen 只认工作区和附加文件夹里的路径。
 */
export interface RemoteFileOpener {
  canOpen: (path: string) => boolean;
  open: (path: string) => void;
}

export const RemoteFileOpenContext = createContext<RemoteFileOpener | null>(null);

export function useRemoteFileOpen(): RemoteFileOpener | null {
  return useContext(RemoteFileOpenContext);
}
