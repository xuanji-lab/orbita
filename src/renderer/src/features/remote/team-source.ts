/**
 * 页面与侧栏取团队、改团队只经这一处：remote-team:* 的每个通道一个方法，加上 changed 的推送。
 */
import { useEffect, useSyncExternalStore } from "react";
import type { CloudTeams, TeamInvite } from "@shared/remote-team";
import { api } from "../../api";
import { useFeature } from "../../feature-switches.ts";
import { orderedTeams } from "./team-view.ts";

export type TeamSource = typeof api.remoteTeam;

export const teamSource: TeamSource = api.remoteTeam;

let shown: CloudTeams | null = null;
let subscribed = false;
const watchers = new Set<() => void>();

function show(next: CloudTeams): void {
  shown = orderedTeams(next);
  for (const watcher of watchers) watcher();
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

/** 改名这类操作回来的就是新的整份团队：先换上，不等推送 */
export function showTeams(next: CloudTeams): void {
  show(next);
}

/** 开出、撤回邀请只回这个团队的邀请：就地换上，不等下一次推送 */
export function showInvites(teamId: string, invites: TeamInvite[]): void {
  if (shown === null) return;
  show({ teams: shown.teams.map((team) => (team.id === teamId ? { ...team, invites } : team)) });
}

/** 互联开着时第一个订阅者读一次主进程记着的团队，之后跟着推送换；关着不读、当没有团队。什么时候去连电脑由主进程定 */
export function useTeams(): CloudTeams | null {
  const on = useFeature("interconnect");
  useEffect(() => {
    if (!on || subscribed) return;
    subscribed = true;
    teamSource.onChanged(show);
    void teamSource
      .list()
      .then(show)
      .catch(() => undefined);
  }, [on]);
  const teams = useSyncExternalStore(subscribe, () => shown);
  return on ? teams : null;
}
