import { useEffect, useRef, useSyncExternalStore } from "react";
import type { RemoteSnapshot } from "@shared/remote-sessions";
import { activeEntry, LEAVE_GRACE_MS, parseSeenBook, REMOTE_SEEN_KEY, seenMarks, serializeSeenBook, withSeen, type SeenBook } from "./remote-seen.ts";

let book: SeenBook | null = null;
const listeners = new Set<() => void>();

function read(): SeenBook {
  if (book !== null) return book;
  try {
    book = parseSeenBook(window.localStorage.getItem(REMOTE_SEEN_KEY));
  } catch {
    book = new Map();
  }
  return book;
}

function write(next: SeenBook): void {
  book = next;
  try {
    window.localStorage.setItem(REMOTE_SEEN_KEY, serializeSeenBook(next));
  } catch {
    // 存不下只是重启后多亮几个点
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // 另一个窗口记下的
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== REMOTE_SEEN_KEY) return;
    book = parseSeenBook(event.newValue);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useRemoteSeenBook(): SeenBook {
  return useSyncExternalStore(subscribe, read);
}

/** App 里挂一次：主区开着的那条（盖着设置等时传 null）每来一份快照记一次看过，离开后宽限一会儿 */
export function useMarkRemoteSeen(snapshot: RemoteSnapshot | null | "loading", active: string | null): void {
  const left = useRef(new Map<string, number>());
  const previous = useRef<{ key: string; finished: boolean } | null>(null);
  useEffect(() => {
    if (snapshot === null || snapshot === "loading") return;
    const now = Date.now();
    const current = activeEntry(snapshot, active);
    const before = previous.current;
    if (before !== null && before.key !== current?.key && before.finished) left.current.set(before.key, now + LEAVE_GRACE_MS);
    previous.current = current;
    for (const [key, until] of left.current) if (until <= now) left.current.delete(key);
    const next = withSeen(read(), seenMarks(snapshot, active, left.current, now));
    if (next !== null) write(next);
  }, [snapshot, active]);
}
