/**
 * 右栏里看互联电脑上工作区的面板（审查改动、文件）看谁的：主对话区开着互联电脑上的会话时永远是它；
 * 否则右栏前面那条队友的会话，只在「从它那里直接点开这块面板」时借走，借期见 nextPanelClaim。
 */
import type { RemoteSessionState } from "../../../../shared/remote-sessions.ts";
import type { RemoteChatTarget } from "./remote-chat.ts";

export type ClaimablePanel = "review" | "files";

function claimable(panel: string | null): panel is ClaimablePanel {
  return panel === "review" || panel === "files";
}

export interface PanelClaimState {
  /** 上一次看到的显示中的面板 */
  panel: string | null;
  /** 主对话区是哪条会话（换了就结束借期） */
  main: string;
  claim: { panel: ClaimablePanel; target: RemoteChatTarget } | null;
}

export const NO_PANEL_CLAIM: PanelClaimState = { panel: null, main: "", claim: null };

/**
 * 借走只在「右栏前面是那条队友的标签 → 直接点审查改动或文件」这一步发生，且只持续到那块面板不再是显示的面板
 * （换别的面板、收起右栏）或主对话区换了会话；否则本机的面板会一直够不着。副本不借（文件在主人那台电脑上）。
 * 什么都没变时原样返回同一个对象，调用方据此决定要不要 setState。
 */
export function nextPanelClaim(state: PanelClaimState, panel: string | null, main: string, front: RemoteChatTarget | null): PanelClaimState {
  if (state.panel === panel && state.main === main) return state;
  if (state.main === main && claimable(panel) && state.panel === "drawer" && front !== null && front.mirror === undefined) {
    return { panel, main, claim: { panel, target: front } };
  }
  return { panel, main, claim: null };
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
