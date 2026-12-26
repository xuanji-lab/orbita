/** 第一个订阅者读一次，之后主进程推来整份就换掉（同 usePersonPictures） */
import { useEffect, useSyncExternalStore } from "react";
import type { MeProfile } from "@shared/me-profile";
import { api } from "../../api";

let current: MeProfile = { name: null, renames: [] };
let started = false;
const listeners = new Set<() => void>();

export function publishMeProfile(profile: MeProfile): void {
  current = profile;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMeProfile(): MeProfile {
  useEffect(() => {
    if (started) return;
    started = true;
    api.meProfile.onChanged(publishMeProfile);
    void api.meProfile.get().then(publishMeProfile, () => undefined);
  }, []);
  return useSyncExternalStore(subscribe, () => current);
}
