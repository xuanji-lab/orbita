/**
 * 「继承主智能体的星」时，图标跟着星走：主智能体在星系设计面板里换了形象（地表图变了 / 翻转了），
 * 就按用户在图标里选的外圈、大小、眼睛重画并重新应用，不用回设置再点一次。
 *
 * 判据是地表指纹：应用时把那张地表的指纹记进设计稿（planet.surfaceKey），之后每次星系稿变了比一次。
 * 应用没开时换的形象，下次启动读到星系稿后指纹对不上，同样补画一次。纯函数，不碰 DOM。
 */
import { appIconSurfaceKey, type AppIconDesign } from "../../../../../shared/app-icon.ts";

export interface AgentSurface {
  src: string;
  flip: boolean;
}

/** 地表的指纹：图本身 + 是否翻转（翻转也算换了样子） */
export function agentSurfaceKey(surface: AgentSurface): string {
  return appIconSurfaceKey(surface.flip ? `${surface.src}#flip` : surface.src);
}

export type FollowDecision = { kind: "none" } | { kind: "redraw"; workspaceId: string; surface: AgentSurface; surfaceKey: string };

/**
 * 要不要重画。
 * - 没应用过 DIY、或星球不是「继承主智能体」：不动；
 * - 那个工作区的星系稿还没从盘上读到（undefined）、或主星没有地表图（null，比如形象被删了）：不动，保留现有图标；
 * - 指纹和应用时的一样：不动；不一样（含旧设计稿没记指纹）：重画。
 */
export function followDecision(
  applied: AppIconDesign | undefined,
  surfaceOf: (workspaceId: string) => AgentSurface | null | undefined,
): FollowDecision {
  if (applied === undefined || applied.planet.kind !== "agent") return { kind: "none" };
  const { workspaceId } = applied.planet;
  const surface = surfaceOf(workspaceId);
  if (surface === undefined || surface === null) return { kind: "none" };
  const surfaceKey = agentSurfaceKey(surface);
  if (surfaceKey === applied.planet.surfaceKey) return { kind: "none" };
  return { kind: "redraw", workspaceId, surface, surfaceKey };
}

/** 重画应用成功后写回设置的设计稿：只换指纹，外圈 / 大小 / 眼睛原样 */
export function withSurfaceKey(design: AppIconDesign, surfaceKey: string): AppIconDesign {
  return design.planet.kind === "agent" ? { ...design, planet: { ...design.planet, surfaceKey } } : design;
}
