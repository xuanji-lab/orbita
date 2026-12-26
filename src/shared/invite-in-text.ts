/**
 * 读法只有 readInvitation 一份：这里只找候选的那几行，交给它判；它说是带码的邀请才算。
 * 一份邀请 = 「邀请码：」那一行（码可能折到下面几行）往上、每加一行读出来都有变化的那几行，再加上紧挨着的开头那句。
 */
import { readInvitation, type InvitationRead } from "./invitation.ts";

export interface InvitationSpan {
  /** UTF-16 下标，[start, end) */
  start: number;
  end: number;
  codeStart: number;
  codeEnd: number;
  codeLanguage: "zh" | "en";
}

const CODE_LINE = /(邀请码|invite\s*code)\s*[:：]/i;
const LEAD = /邀请你加入团队「|邀请你和.+互联|邀请你加入云电脑|You're invited to (?:join the team|link with|the cloud computer)/;
/** 码最多折成几行（同 invitation.ts） */
const CODE_LINES = 6;
/** 「邀请码：」往上最多看几行：Orbita 生成的那一块不超过十行，折过的指纹多占几行 */
const ABOVE = 16;

interface Line {
  text: string;
  start: number;
  /** 不含换行 */
  end: number;
}

function linesOf(text: string): Line[] {
  const out: Line[] = [];
  const pattern = /\r\n|\r|\n|\u2028|\u2029/g;
  let at = 0;
  for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) {
    out.push({ text: text.slice(at, hit.index), start: at, end: hit.index });
    at = hit.index + hit[0].length;
  }
  out.push({ text: text.slice(at), start: at, end: text.length });
  return out;
}

function isCodeLine(line: string): boolean {
  return CODE_LINE.test(line.normalize("NFKC"));
}

function codedInvitation(read: InvitationRead): boolean {
  return read.kind === "ok" && read.source === "invitation" && read.code !== undefined && read.badCode !== true;
}

function readOf(lines: readonly Line[], from: number, to: number): InvitationRead {
  return readInvitation(lines.slice(from, to + 1).map((line) => line.text).join("\n"));
}

/** 往上找：读出来变了的那一行才算这份邀请的；读坏了就停 */
function topOf(lines: readonly Line[], code: number, last: number, floor: number): number | null {
  let top: number | null = null;
  let before = "";
  for (let from = code; from >= floor; from -= 1) {
    const read = readOf(lines, from, last);
    const shape = JSON.stringify(read);
    if (codedInvitation(read)) {
      if (top === null || shape !== before) top = from;
      before = shape;
    } else if (top !== null) break;
  }
  return top;
}

function spanAt(lines: readonly Line[], code: number, floor: number): { span: InvitationSpan; last: number } | null {
  for (let last = code; last < lines.length && last < code + CODE_LINES; last += 1) {
    if (last > code && isCodeLine(lines[last]?.text ?? "")) break;
    const top = topOf(lines, code, last, floor);
    if (top === null) continue;
    let start = lines[top]?.start ?? 0;
    for (let above = top - 1; above >= floor; above -= 1) {
      const line = lines[above];
      if (line === undefined || line.text.trim() === "") continue;
      const lead = LEAD.exec(line.text.normalize("NFKC"));
      if (lead !== null) start = line.start + Math.min(lead.index, line.text.length);
      break;
    }
    const codeLine = lines[code];
    const end = lines[last]?.end ?? 0;
    const language = /invite\s*code/i.test(codeLine?.text.normalize("NFKC") ?? "") ? "en" : "zh";
    return { span: { start, end, codeStart: codeLine?.start ?? 0, codeEnd: end, codeLanguage: language }, last };
  }
  return null;
}

/** 按出现的先后，互不重叠 */
export function invitationsIn(text: string): InvitationSpan[] {
  if (!/邀请码|invite\s*code/i.test(text.normalize("NFKC"))) return [];
  const lines = linesOf(text);
  const out: InvitationSpan[] = [];
  let floor = 0;
  for (let at = 0; at < lines.length; at += 1) {
    if (!isCodeLine(lines[at]?.text ?? "")) continue;
    const found = spanAt(lines, at, Math.max(floor, at - ABOVE));
    if (found === null) {
      floor = at + 1;
      continue;
    }
    out.push(found.span);
    floor = found.last + 1;
    at = found.last;
  }
  return out;
}

export function firstInvitation(text: string): InvitationSpan | null {
  return invitationsIn(text)[0] ?? null;
}

export function withoutInvitation(text: string, span: InvitationSpan): string {
  const before = text.slice(0, span.start).replace(/\s+$/, "");
  const after = text.slice(span.end).replace(/^\s+/, "");
  if (before === "") return after;
  if (after === "") return before;
  return `${before}\n${after}`;
}

export const HIDDEN_CODE_LINE = { zh: "邀请码：（已隐去）", en: "Invite code: (hidden)" } as const;

export function hideInviteCodes(text: string): string {
  const spans = invitationsIn(text);
  if (spans.length === 0) return text;
  let out = "";
  let at = 0;
  for (const span of spans) {
    const line = text.slice(span.codeStart, span.codeEnd);
    const label = CODE_LINE.exec(line);
    const lead = label === null ? "" : line.slice(0, label.index);
    out += text.slice(at, span.codeStart) + lead + HIDDEN_CODE_LINE[span.codeLanguage];
    at = span.codeEnd;
  }
  return out + text.slice(at);
}
