/**
 * 能力页上「互联」那一条打开后的「互联电脑」一节：停用了说停用了，没有互联电脑指到 设置 › 互联，否则一台一行（名字 · 团队）。
 * 纯函数，单独成文件只为可测。
 */
import type { CloudComputer } from "../../../../shared/remote-setup.ts";
import { teamOfLocalComputer, type CloudTeams } from "../../../../shared/remote-team.ts";
import { INTERCONNECT_PLUGIN } from "../../../../shared/linked-computer.ts";
import { parsePluginViewId, type PluginView } from "../../../../shared/plugin.ts";
import { isActive, isBuiltinView } from "./plugin-view.ts";

export type LinkedAbilityState =
  | { kind: "off" }
  | { kind: "loading" }
  | { kind: "none" }
  | { kind: "list"; rows: { id: string; name: string; team: string | null }[] };

/** 这一条是不是内置的「互联」 */
export function isInterconnectView(view: PluginView): boolean {
  return isBuiltinView(view) && parsePluginViewId(view.id)?.key === INTERCONNECT_PLUGIN;
}

/** computers 为 null = 还在读 */
export function linkedAbilityState(view: PluginView, computers: readonly CloudComputer[] | null, teams: CloudTeams | null): LinkedAbilityState {
  if (!isActive(view)) return { kind: "off" };
  if (computers === null) return { kind: "loading" };
  if (computers.length === 0) return { kind: "none" };
  return {
    kind: "list",
    rows: computers.map((computer) => ({
      id: computer.id,
      name: computer.name,
      team: teams === null ? null : (teamOfLocalComputer(teams, computer.id)?.team.name ?? null),
    })),
  };
}
