/**
 * 真实一支在起 / 停 / 问一轮之前先 await workspaces()：对话区服务按快照认工作区，
 * 应用刚启动、侧栏还没同步过时没有快照，会被当成连不上。
 */
import type { RemoteSessionRef, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { RemoteChatService } from "../remote/chat-service.ts";
import { remoteFixture, type RemoteChatFixture, type RemoteFixtureScene } from "../remote/fixture.ts";
import type { HandoffCloud } from "./service.ts";

export function realHandoffCloud(deps: {
  listing: () => Promise<{ workspaces: readonly RemoteWorkspace[] } | null>;
  chat: Pick<RemoteChatService, "send" | "stop" | "turnOutcome">;
}): HandoffCloud {
  const workspaces = async (): Promise<readonly RemoteWorkspace[] | null> => (await deps.listing())?.workspaces ?? null;
  return {
    fixture: false,
    workspaces,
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
  };
}

const NOT_MINE = "this session was not started by you; only the person who started it can send to it or stop it";

export function fixtureHandoffCloud(scene: RemoteFixtureScene, chat: RemoteChatFixture): HandoffCloud {
  const known = (ref: RemoteSessionRef): boolean => chat.knowsWorkspace(ref);
  return {
    fixture: true,
    workspaces: () => Promise.resolve(remoteFixture(scene, Date.now()).workspaces),
    send: (ref, args) => {
      if (!known(ref)) return Promise.resolve({ started: false, failure: "unknown-workspace", detail: `${ref.host}:${ref.dir}` });
      if (chat.readOnlyReason(ref) !== null) return Promise.resolve({ started: false, failure: "read-only", detail: NOT_MINE });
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
  };
}
