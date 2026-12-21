/**
 * 交接对云电脑的两种接法（HandoffCloud，见 service.ts）：
 * - 真实一支：工作区名单走 read_others 同一个读者（快照新鲜就用，旧了同步一次），起 / 停 / 问一轮走对话区服务
 *   （RemoteChatService：与界面发话同一条路，只多带 byAgent）。问之前先确保快照在（对话区服务按快照认工作区；
 *   应用刚启动、侧栏还没同步过时没有快照，会被当成连不上）。
 * - fixture（ORBITA_REMOTE_FIXTURE）：同一份合成数据（RemoteChatFixture），口径同 ipc.ts 的对话区 fixture 一支——
 *   工作区不在快照里回 unknown-workspace、不是我的回 read-only。结局按简报里的记号定（fixture.ts 的 fixtureHandoffPlan）。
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

/** fixture 的发话 / 停的拒绝原话（同 ipc.ts 的口径，英文技术事实） */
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
      if (!known(ref)) return Promise.resolve({ stopped: false, reason: "not-running", detail: "unknown shared workspace (fixture)" });
      return Promise.resolve(chat.stop({ ...ref, turnId }));
    },
    outcome: (ref, turnId) => {
      if (!known(ref)) {
        return Promise.resolve({ state: "ended", failure: { code: "failed", detail: `${ref.dir} is no longer a shared workspace (fixture)` }, finalText: null });
      }
      return Promise.resolve(chat.turnOutcome(ref, turnId));
    },
  };
}
