/**
 * 本机记着的东西（草稿、选过的引擎与模型）按 JSON 数组的键记，第一项是电脑的名字。
 * 设置里改了名：旧名字的键换成新名字的；新名字下已经有一份的，留新的那份。
 */
import { currentHostName } from "../../../../shared/remote-sessions.ts";

/** 没有要换的返回 null：调用方据此不写盘 */
export function renamedEntries(all: Readonly<Record<string, unknown>>, renamed: Readonly<Record<string, string>>): Record<string, unknown> | null {
  let changed = false;
  const next: Record<string, unknown> = {};
  const moved: [string, unknown][] = [];
  for (const [key, value] of Object.entries(all)) {
    const parts = parseKey(key);
    const host = parts?.[0];
    if (parts === null || typeof host !== "string" || currentHostName(renamed, host) === host) {
      next[key] = value;
      continue;
    }
    changed = true;
    moved.push([JSON.stringify([currentHostName(renamed, host), ...parts.slice(1)]), value]);
  }
  for (const [key, value] of moved) if (!Object.hasOwn(next, key)) next[key] = value;
  return changed ? next : null;
}

function parseKey(key: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
