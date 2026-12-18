/**
 * composer 草稿的换窗交接（2026-12-18 用户：切液态玻璃时输入框里的一大段文字没了）。
 *
 * 与 view-handoff 同一条路：两扇窗共享 localStorage。旧窗随写，新窗（preload 的
 * `reopened`）第一次渲染前读回；冷启动不拿它恢复草稿，保留「重启应用 = 新草稿」的旧行为。
 *
 * 只装文本与粘贴块：附图的字节不进 localStorage（容量与隐私都不合适），文件引用与
 * 图片仍按原来的纯内存规则走。这里的是「没发出去的文字绝不能因换材质丢」这一条。
 */
import type { ComposerPasteBlock } from "../../shell/paste-blocks.ts";
import type { HandoffStorage } from "../../shell/view-handoff.ts";

export const DRAFT_HANDOFF_KEY = "orbita:composer-handoff";

export interface DraftState {
  text: string;
  pasted: readonly ComposerPasteBlock[];
}

function isPasteBlock(value: unknown): value is ComposerPasteBlock {
  if (typeof value !== "object" || value === null) return false;
  const block = value as Record<string, unknown>;
  const range = block.range;
  const rangeValid =
    range === null ||
    (typeof range === "object" &&
      range !== null &&
      typeof (range as Record<string, unknown>).start === "number" &&
      typeof (range as Record<string, unknown>).end === "number");
  return (
    typeof block.id === "string" &&
    typeof block.seq === "number" &&
    typeof block.text === "string" &&
    typeof block.lines === "number" &&
    rangeValid
  );
}

function isDraftState(value: unknown): value is DraftState {
  if (typeof value !== "object" || value === null) return false;
  const draft = value as Record<string, unknown>;
  return typeof draft.text === "string" && Array.isArray(draft.pasted) && draft.pasted.every(isPasteBlock);
}

/** 读旧窗留下的全部草稿。坏 JSON / 字段不对 = 没有可接的草稿，不抛 */
export function readDraftHandoff(storage: HandoffStorage): ReadonlyMap<string, DraftState> {
  const drafts = new Map<string, DraftState>();
  let raw: string | null;
  try {
    raw = storage.getItem(DRAFT_HANDOFF_KEY);
  } catch {
    return drafts;
  }
  if (raw === null) return drafts;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return drafts;
  }
  if (typeof value !== "object" || value === null) return drafts;
  for (const [key, draft] of Object.entries(value)) {
    if (key !== "" && isDraftState(draft)) drafts.set(key, draft);
  }
  return drafts;
}

/**
 * 写一份草稿。主槽与抽屉槽各自持有一份 map：写时先并上另一槽已经留下的键，
 * 再让本槽的新值赢，避免两边互相把对方刚写的草稿盖掉。
 */
export function writeDraftHandoff(storage: HandoffStorage, drafts: ReadonlyMap<string, DraftState>): void {
  try {
    const merged = new Map([...readDraftHandoff(storage), ...drafts]);
    storage.setItem(DRAFT_HANDOFF_KEY, JSON.stringify(Object.fromEntries(merged)));
  } catch {
    // 存储满 / 被禁：输入本身不受影响；换窗时退回原来的纯内存行为
  }
}
