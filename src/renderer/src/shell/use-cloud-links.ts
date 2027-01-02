import { useEffect, useState } from "react";
import { api } from "../api";
import type { CloudLinkView } from "@shared/remote-setup";
import { useFeature } from "../feature-switches.ts";

const NONE: readonly CloudLinkView[] = [];

/** 侧栏与输入框都要问「这个工作区共享着吗」，同一份订阅；互联关着时一个都不算、也不去读（关联本身留在主进程），开回来再读 */
export function useCloudLinks(): readonly CloudLinkView[] {
  const on = useFeature("interconnect");
  const [links, setLinks] = useState<CloudLinkView[]>([]);
  useEffect(() => {
    if (!on) return;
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
  }, [on]);
  return on ? links : NONE;
}
