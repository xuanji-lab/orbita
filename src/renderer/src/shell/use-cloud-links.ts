import { useEffect, useState } from "react";
import { api } from "../api";
import type { CloudLinkView } from "@shared/remote-setup";

/**
 * 共享着的本地工作区（主人侧上传的状态，主进程推整份）。侧栏（组头的共享键、行菜单的「留在本地」）
 * 与输入框（「这条先不共享」开关）都要问「这个工作区共享着吗」，同一份订阅
 */
export function useCloudLinks(): readonly CloudLinkView[] {
  const [links, setLinks] = useState<CloudLinkView[]>([]);
  useEffect(() => {
    let live = true;
    const unsubscribe = api.remoteSetup.onLinks((views) => setLinks(views));
    void api.remoteSetup
      .links()
      .then((views) => live && setLinks(views))
      .catch(() => undefined);
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);
  return links;
}
