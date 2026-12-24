import { useEffect, useState } from "react";
import { api } from "../api";
import type { CloudLinkView } from "@shared/remote-setup";

/** 侧栏与输入框都要问「这个工作区共享着吗」，同一份订阅 */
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
