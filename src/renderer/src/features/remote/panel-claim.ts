/**
 * 右栏里看互联电脑上工作区的面板（审查改动、文件）看谁的：主对话区开着互联电脑上的会话时永远是它；
 * 否则右栏前面那条队友的会话，只在人从它那里直接点开这块面板时借走（startPanelClaim），借期见 nextPanelClaim。
 */
import type { RemoteSessionState } from "../../../../shared/remote-sessions.ts";
import type { RemoteChatTarget } from "./remote-chat.ts";

export type ClaimablePanel = "review" | "files";

export interface PanelClaimState {
  /** 上一次看到的显示中的面板 */
  panel: string | null;
  /** 主对话区是哪条会话（换了就结束借期） */
  main: string;
  claim: { panel: ClaimablePanel; target: RemoteChatTarget } | null;
}

export const NO_PANEL_CLAIM: PanelClaimState = { panel: null, main: "", claim: null };

/** 人按下那一刻的局面：显示中的面板、主对话区是哪条（是不是互联电脑上的会话）、右栏前面那条读着的会话 */
export interface ClaimStart {
  shown: string | null;
  main: string;
  mainLinked: boolean;
  front: RemoteChatTarget | null;
}

/**
 * 借期只从人的动作开始：右栏正显示着、前面是队友的会话（不是副本）时，人按了审查改动或文件、或在那条会话里点开一个文件。
 * 按会话记着的面板、程序打开的面板都不经过这里，所以借不走。主对话区是互联电脑上的会话时它赢，不借。
 */
export function startPanelClaim(state: PanelClaimState, panel: ClaimablePanel, at: ClaimStart): PanelClaimState {
  if (at.shown !== "drawer" || at.mainLinked || at.front === null || at.front.mirror !== undefined) return state;
  return { panel: at.shown, main: at.main, claim: { panel, target: at.front } };
}

/**
 * 借期的结束由渲染推导：借着的面板不再是显示的面板（换别的面板、收起右栏）、或主对话区换了会话。
 * 刚按下时显示的还是右栏，下一次渲染换成借的那块面板才算接上。什么都没变时原样返回同一个对象，调用方据此决定要不要 setState。
 */
export function nextPanelClaim(state: PanelClaimState, panel: string | null, main: string): PanelClaimState {
  if (state.panel === panel && state.main === main) return state;
  const keep = state.claim !== null && state.main === main && state.claim.panel === panel;
  return { panel, main, claim: keep ? state.claim : null };
}

export function releasePanelClaim(state: PanelClaimState): PanelClaimState {
  return state.claim === null ? state : { ...state, claim: null };
}

/** 这块面板此刻被哪条队友的会话借着；没借 = null */
export function claimOf(state: PanelClaimState, panel: ClaimablePanel): RemoteChatTarget | null {
  return state.claim !== null && state.claim.panel === panel ? state.claim.target : null;
}

/** 「看本机的改动 / 文件」：只在借期里、主对话区是本机会话时出现 */
export function showsBackToLocal(main: RemoteChatTarget | null, mainSessionId: string | null, claim: RemoteChatTarget | null): boolean {
  return main === null && mainSessionId !== null && claim !== null && claim.mirror === undefined;
}

/** 这条会话的一轮做完了（跑着 / 等着 → 停下 / 失败）：两块面板都在这时重读 */
export function remoteTurnEnded(previous: RemoteSessionState | null, next: RemoteSessionState | null): boolean {
  return (previous === "running" || previous === "waiting") && (next === "idle" || next === "failed");
}
