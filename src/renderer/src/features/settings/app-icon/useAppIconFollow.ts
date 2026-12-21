/**
 * 图标跟着主智能体的星走（App 挂一次）：星系稿一变（面板里换了形象、窗口回到前台重读、启动时第一次读到），
 * 就用 followDecision 比一次地表指纹；对不上就按应用中的外圈 / 大小 / 眼睛重画、调 app-icon:apply，
 * 成功后把新指纹写回设置。应用没开时换的形象，下次启动读到星系稿时补上。
 */
import { useEffect, useRef } from "react";
import type { AppIconDesign } from "@shared/app-icon";
import type { SettingsPatch } from "@shared/settings";
import { api } from "../../../api";
import { galaxyDesigns } from "../../galaxy-designer/useGalaxyDesign.ts";
import { followDecision, withSurfaceKey } from "./follow.ts";
import { agentSource, agentSurfaceOf, planetPixels } from "./planets.ts";
import { iconParamsOf, iconPngBytes } from "./render.ts";

export function useAppIconFollow(applied: AppIconDesign | undefined, onChange: (patch: SettingsPatch) => void): void {
  /** 正在画 / 已经失败过的指纹：同一张地表不重复画，失败了也不每次星系稿变动都重试刷日志 */
  const tried = useRef<string | null>(null);
  const latest = useRef({ applied, onChange });
  latest.current = { applied, onChange };

  useEffect(() => {
    const check = (): void => {
      const design = latest.current.applied;
      const decision = followDecision(design, agentSurfaceOf);
      if (decision.kind !== "redraw" || design === undefined || tried.current === decision.surfaceKey) return;
      tried.current = decision.surfaceKey;
      void (async () => {
        try {
          const planet = await planetPixels(agentSource(decision.workspaceId, decision.surface));
          const png = await iconPngBytes(iconParamsOf(design, planet));
          const result = await api.appIcon.apply({ png });
          if (!result.ok) {
            console.warn(`[app-icon] 主智能体换了形象，重画应用失败：${result.error}`);
            return;
          }
          // 用户这期间又改了图标（换了星球来源 / 恢复默认）：不拿旧设计稿覆盖
          const now = latest.current.applied;
          if (now === undefined || now.planet.kind !== "agent" || now.planet.workspaceId !== decision.workspaceId) return;
          latest.current.onChange({ appIcon: withSurfaceKey(now, decision.surfaceKey) });
          console.info(`[app-icon] 主智能体换了形象，已按新星球重画应用（${decision.workspaceId}）`);
        } catch (error) {
          console.warn("[app-icon] 主智能体换了形象，重画失败：", error);
        }
      })();
    };
    check();
    return galaxyDesigns.subscribe(check);
    // 设计稿变了（含指纹写回后）也要重新比一次：applied 进依赖
  }, [applied]);
}
