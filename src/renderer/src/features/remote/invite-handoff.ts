/**
 * 输入框里认出的邀请交给 设置 › 互联 › 粘贴邀请码：输入框只指路，加入只在那张卡上做。
 * 收着的大段粘贴不在草稿字符串里，它的全文也要看。
 */
import { firstInvitation, withoutInvitation, type InvitationSpan } from "../../../../shared/invite-in-text.ts";
import { pastedTextSize } from "../../../../shared/prompt-attachments.ts";
import { parsePasteTokens, type ComposerPasteBlock } from "../../shell/paste-blocks.ts";

export type DraftInvitation =
  | { where: "draft"; span: InvitationSpan; text: string }
  | { where: "paste"; seq: number; token: { start: number; end: number }; span: InvitationSpan; text: string };

export function invitationInDraft(draft: string, pasted: readonly ComposerPasteBlock[]): DraftInvitation | null {
  const inline = firstInvitation(draft);
  if (inline !== null) return { where: "draft", span: inline, text: draft.slice(inline.start, inline.end) };
  for (const token of parsePasteTokens(draft)) {
    const block = pasted.find((each) => each.seq === token.seq && each.range === null);
    if (block === undefined) continue;
    const span = firstInvitation(block.text);
    if (span !== null) return { where: "paste", seq: block.seq, token, span, text: block.text.slice(span.start, span.end) };
  }
  return null;
}

export interface DraftAfterHandoff {
  draft: string;
  /** 收着的那块剩下的字；null = 不用改块 */
  block: { seq: number; text: string; lines: number } | null;
}

export function draftWithoutInvitation(found: DraftInvitation, draft: string, pasted: readonly ComposerPasteBlock[], pasteToken: (seq: number, lines: number) => string): DraftAfterHandoff {
  if (found.where === "draft") return { draft: withoutInvitation(draft, found.span), block: null };
  const block = pasted.find((each) => each.seq === found.seq);
  const rest = block === undefined ? "" : withoutInvitation(block.text, found.span);
  const before = draft.slice(0, found.token.start);
  const after = draft.slice(found.token.end);
  if (rest.trim() === "") {
    const left = before.replace(/\s+$/, "");
    const right = after.replace(/^\s+/, "");
    return { draft: left === "" ? right : right === "" ? left : `${left}\n${right}`, block: null };
  }
  const { lines } = pastedTextSize(rest);
  return { draft: `${before}${pasteToken(found.seq, lines)}${after}`, block: { seq: found.seq, text: rest, lines } };
}

let handed: string | null = null;
const listeners = new Set<() => void>();

export function handOffInvitation(text: string): void {
  handed = text;
  for (const listener of listeners) listener();
}

/** 只给一次：设置页拿走之后再打开不会又填一遍 */
export function takeHandedInvitation(): string | null {
  const text = handed;
  handed = null;
  return text;
}

export function onInvitationHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
