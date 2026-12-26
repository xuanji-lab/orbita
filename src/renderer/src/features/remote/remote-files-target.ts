/**
 * 「文件」面板看谁的文件：主对话区开着互联电脑上的会话，永远是它；否则右栏前面那条队友的会话只在
 * 「从它那里直接点开文件」时借走面板，换别的面板、收起右栏、主对话区换会话都还回去。
 */

interface Target {
  mirror?: unknown;
}

/** 右栏从 from 换到 to 时，借着的会话还在不在（reading = 右栏前面那条读着的会话，没有是 null） */
export function filesClaimOnPanelChange<T extends Target>(claim: T | null, from: string | null, to: string | null, reading: T | null): T | null {
  if (to !== "files") return null;
  if (from === "drawer") return reading !== null && reading.mirror === undefined ? reading : null;
  return from === "files" ? claim : null;
}

/** claimed = 面板是借来的（主对话区不是互联电脑上的会话）：顶行给「看本机的文件」 */
export function filesPanelTargetOf<T extends Target>(main: T | null, claim: T | null): { target: T | null; claimed: boolean } {
  if (main !== null) return { target: main, claimed: false };
  return claim === null ? { target: null, claimed: false } : { target: claim, claimed: true };
}
