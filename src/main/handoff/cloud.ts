/**
 * 真实一支在起 / 停 / 问一轮之前先 await workspaces()：对话区服务按快照认工作区，
 * 应用刚启动、侧栏还没同步过时没有快照，会被当成连不上。
 */
import { currentHostName, type RemoteSessionRef, type RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { claudeCodeUsableOf } from "../../shared/remote-links.ts";
import type { RemoteChatService } from "../remote/chat-service.ts";
import { fixtureCurrentName, remoteFixture, type RemoteChatFixture, type RemoteFixtureScene } from "../remote/fixture.ts";
import type { HandoffCloud, LinkedClaudeCode } from "./service.ts";

/** 同选模型菜单的口径（claudeCodeUsableOf）；连不上的探测不下结论 */
export function linkedClaudeCodeOf(probe: CloudProbe | null): LinkedClaudeCode | null {
  if (probe === null || !probe.reachable) return null;
  if (!probe.python3) return "no-python3";
  return claudeCodeUsableOf(probe) ? "usable" : "missing";
}

export function realHandoffCloud(deps: {
  listing: () => Promise<{ workspaces: readonly RemoteWorkspace[]; renamed?: Readonly<Record<string, string>> } | null>;
  chat: Pick<RemoteChatService, "send" | "stop" | "turnOutcome" | "turnStarts">;
  /** 按互联电脑的名字（RemoteWorkspace.host）探一次（新鲜的探测结果直接用）；没有这台是 null */
  probe: (host: string) => Promise<CloudProbe | null>;
}): HandoffCloud {
  const workspaces = async (): Promise<readonly RemoteWorkspace[] | null> => (await deps.listing())?.workspaces ?? null;
  return {
    fixture: false,
    workspaces,
    claudeCode: async (host) => linkedClaudeCodeOf(await deps.probe(host)),
    currentHost: async (host) => currentHostName((await deps.listing())?.renamed, host),
    send: async (ref, args) => {
      await workspaces();
      return deps.chat.send({ ...ref, ...args, byAgent: true });
    },
    stop: async (ref, turnId) => {
      await workspaces();
      return deps.chat.stop({ ...ref, turnId });
    },
    outcome: async (ref, turnId) => {
      await workspaces();
      return deps.chat.turnOutcome(ref, turnId);
    },
    startedTurns: async (ref, requestId) => {
      await workspaces();
      return deps.chat.turnStarts(ref, requestId);
    },
  };
}

const NOT_MINE = "this session was not started by you; only the person who started it can send to it or stop it";

export function fixtureHandoffCloud(scene: RemoteFixtureScene, chat: RemoteChatFixture, probe: (host: string) => CloudProbe | null = () => null): HandoffCloud {
  const known = (ref: RemoteSessionRef): boolean => chat.knowsWorkspace(ref);
  return {
    fixture: true,
    workspaces: () => Promise.resolve(remoteFixture(scene, Date.now()).workspaces),
    claudeCode: (host) => Promise.resolve(linkedClaudeCodeOf(probe(host))),
    currentHost: (host) => Promise.resolve(fixtureCurrentName(host)),
    send: (ref, args) => {
      if (!known(ref)) return Promise.resolve({ started: false, failure: "unknown-workspace", detail: `${ref.host}:${ref.dir}` });
      if (chat.readOnlyReason(ref) !== null) return Promise.resolve({ started: false, failure: "read-only", detail: NOT_MINE });
      if (args.agent !== undefined) return chat.sendAgent({ ...ref, ...args }, () => undefined, { byAgent: true });
      return Promise.resolve(chat.send({ ...ref, ...args }, { byAgent: true }));
    },
    stop: (ref, turnId) => {
      if (!known(ref)) return Promise.resolve({ stopped: false, reason: "not-running", detail: "unknown workspace (fixture)" });
      return Promise.resolve(chat.stop({ ...ref, turnId }));
    },
    outcome: (ref, turnId) => {
      if (!known(ref)) {
        return Promise.resolve({ state: "ended", failure: { code: "failed", detail: `${ref.dir} is no longer a workspace (fixture)` }, finalText: null });
      }
      return Promise.resolve(chat.turnOutcome(ref, turnId));
    },
    startedTurns: () => Promise.resolve({ kind: "listed", turns: [], attempts: [], windowAge: null, exhaustive: true, requestIds: false }),
  };
}
