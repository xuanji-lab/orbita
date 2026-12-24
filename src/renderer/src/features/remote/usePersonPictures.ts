/** 第一个订阅者读一次，之后主进程推来整份就换掉；换下一份时把上一份的 blob: URL 收回 */
import { useEffect, useSyncExternalStore } from "react";
import type { PersonPictures } from "@shared/remote-pictures";
import { api } from "../../api";
import { NO_PICTURES, pictureUrlsOf, type PictureUrls } from "./person-picture-urls.ts";

let current: PictureUrls = NO_PICTURES;
let started = false;
const listeners = new Set<() => void>();

function blobUrl(bytes: Uint8Array, mime: string): string {
  return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
}

export function publishPersonPictures(pictures: PersonPictures): void {
  const previous = current;
  current = pictureUrlsOf(pictures, blobUrl);
  for (const listener of listeners) listener();
  for (const url of previous.urls) URL.revokeObjectURL(url);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePersonPictures(): PictureUrls {
  useEffect(() => {
    if (started) return;
    started = true;
    api.remotePictures.onChanged(publishPersonPictures);
    void api.remotePictures.get().then(publishPersonPictures, () => undefined);
  }, []);
  return useSyncExternalStore(subscribe, () => current);
}
