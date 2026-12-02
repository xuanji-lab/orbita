/**
 * 星球从哪来：内置四颗（随包的图）、工作区主智能体的星（星系设计稿里选定的地表）、上传的图（userData）。
 * 把设计稿里的 AppIconPlanet 解析成能画的 PlanetSource，并缓存解码后的像素。
 */
import type { AppIconBuiltinPlanet, AppIconPlanet } from "@shared/app-icon";
import type { Workspace } from "@shared/workspace";
import planetGas from "../../../../../../design-system/assets/app-icon/planet-gas-texture.jpg";
import planetRock from "../../../../../../design-system/assets/app-icon/planet-rock.jpg";
import planetStar from "../../../../../../design-system/assets/app-icon/planet-star.jpg";
import planetWhite from "../../../../../../design-system/assets/app-icon/planet-white.jpg";
import { galaxyDesigns } from "../../galaxy-designer/useGalaxyDesign.ts";
import type { AgentSurface } from "./follow.ts";
import { loadPlanet, type PlanetPixels, type PlanetSource } from "./render.ts";

export const BUILTIN_SOURCES: Readonly<Record<AppIconBuiltinPlanet, PlanetSource>> = {
  white: { id: "builtin:white", src: planetWhite, mode: "sphere" },
  star: { id: "builtin:star", src: planetStar, mode: "sphere" },
  // 类木星是一张 2:1 的平面纹理，按「赤道 = 环平面」包上去，条纹和环平行
  gas: { id: "builtin:gas", src: planetGas, mode: "texture", lon0: 0.6 },
  rock: { id: "builtin:rock", src: planetRock, mode: "sphere" },
};

/**
 * 某个工作区主智能体的地表；undefined = 星系稿还没从盘上读到（别当成「没有」），null = 主星没有地表图。
 * 与图标跟随（follow.ts）用同一个口径。
 */
export function agentSurfaceOf(workspaceId: string): AgentSurface | null | undefined {
  if (!galaxyDesigns.has(workspaceId)) return undefined;
  const surface = galaxyDesigns.get(workspaceId).star?.surface ?? null;
  return surface === null ? null : { src: surface.src, flip: surface.flip };
}

export interface AgentPlanetEntry {
  workspaceId: string;
  name: string;
  surface: AgentSurface;
}

/** 列出有地表图的主智能体（按工作区列表的顺序）；名字取主星的名字，没起名用工作区名 */
export function agentPlanets(workspaces: readonly Workspace[]): AgentPlanetEntry[] {
  const out: AgentPlanetEntry[] = [];
  for (const workspace of workspaces) {
    const surface = agentSurfaceOf(workspace.id);
    if (surface === undefined || surface === null) continue;
    const name = galaxyDesigns.get(workspace.id).star?.name.trim() ?? "";
    out.push({ workspaceId: workspace.id, name: name === "" ? workspace.name : name, surface });
  }
  return out;
}

export function agentSource(workspaceId: string, surface: AgentSurface): PlanetSource {
  return { id: `agent:${workspaceId}:${surface.src.length}:${surface.src.slice(-32)}:${surface.flip ? 1 : 0}`, src: surface.src, mode: "sphere", flip: surface.flip };
}

export function uploadSource(dataUrl: string, mode: "sphere" | "texture"): PlanetSource {
  return { id: `upload:${mode}:${dataUrl.length}:${dataUrl.slice(-32)}`, src: dataUrl, mode };
}

/**
 * 设计稿里的星球 → 能画的来源。拿不到（主智能体没有地表了、还没上传过）回 null，界面退回素球并说明。
 */
export function sourceOf(planet: AppIconPlanet, upload: string | null): PlanetSource | null {
  if (planet.kind === "builtin") return BUILTIN_SOURCES[planet.id];
  if (planet.kind === "upload") return upload === null ? null : uploadSource(upload, planet.mode);
  const surface = agentSurfaceOf(planet.workspaceId);
  return surface === undefined || surface === null ? null : agentSource(planet.workspaceId, surface);
}

const cache = new Map<string, Promise<PlanetPixels>>();

/** 解码过的星球按来源 id 缓存（同一张图不重复解码；最多留 24 颗） */
export function planetPixels(source: PlanetSource): Promise<PlanetPixels> {
  let hit = cache.get(source.id);
  if (hit === undefined) {
    hit = loadPlanet(source);
    hit.catch(() => cache.delete(source.id));
    cache.set(source.id, hit);
    if (cache.size > 24) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  return hit;
}
