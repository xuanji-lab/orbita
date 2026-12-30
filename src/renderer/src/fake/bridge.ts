/**
 * 假 `window.orbita`：真界面跑在普通浏览器里，后端换成场景数据 + 脚本。
 *
 * - 主屏幕用到的方法在这里手写（会话、设置、工作区、agent 的发送 / 停止 / 事件……），按 `OrbitaApi`
 *   的签名写，preload 改了形状这里就是类型错误；
 * - 其余方法先查场景里录下的调用（按参数配），配上就回录像的结果；
 * - 都没有的走兜底：像 `bridgeless()` 一样 reject，并在控制台记一次方法名（`__fakeBridge.unimplemented`
 *   拿得到全表），缺口一眼可见。订阅（`on…`）一律支持：登记监听，假后端按脚本推事件。
 */
import type { OrbitaApi } from "../../../preload/index.ts";
import type { AgentEvent, SubmitAgentInput } from "@shared/agent-ipc";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { SessionMeta, SessionRecord } from "@shared/session";
import type { AppSettings, SettingsPatch } from "@shared/settings";
import type { RightPanelMemoryFile } from "@shared/right-panel-memory";
import { emptyStatusDigestState, foldStatusRecord, type StatusDigestState } from "@shared/status-digest";
import { planAwaitingIn } from "../features/context/plan-timeline.ts";
import { LiveClock, replyTimeline } from "./live.ts";
import { matchCall, type FakeScenario, type FakeSession } from "./scenario.ts";

type Domains = {
  [K in keyof OrbitaApi as OrbitaApi[K] extends Record<string, unknown> ? K : never]?: Partial<OrbitaApi[K]>;
};

export interface FakeBridgeOptions {
  initialTheme: OrbitaApi["initialTheme"];
  initialLanguage: OrbitaApi["initialLanguage"];
  platform: string;
}

/** 调试面：控制台里 `__fakeBridge` 看得到 */
export interface FakeBridgeDebug {
  scenario: string;
  /** 走了兜底的方法（第一次出现的顺序） */
  unimplemented: string[];
  /** 配不上参数、退回兜底的录像调用（方法 + 参数） */
  unmatched: string[];
}

const ON = /^on[A-Z]/;

function isTranscriptItem(record: SessionRecord): record is TranscriptItem {
  return record.role === "user" || record.role === "assistant" || record.role === "tool";
}

/**
 * 停在「计划等你确认」上的会话：真实例里这个状态只活在亲历过那一轮的窗口（engine 的槽里有那一轮），
 * 新开的窗口要点开会话才知道——侧栏、书脊在点开之前不亮橙色。假后端启动时把这一轮的条目按事件
 * 推一遍，槽里就有了，与「窗口一直开着看过那一轮」一样。在跑的会话不走这里（它们有 live 重放）。
 */
function awaitingTurnEvents(session: FakeSession): AgentEvent[] {
  if (session.phase !== undefined) return [];
  const items = session.transcript.filter(isTranscriptItem);
  if (!planAwaitingIn(items)) return [];
  const lastUser = items.map((item) => item.role).lastIndexOf("user");
  const sessionId = session.meta.id;
  return items.slice(Math.max(0, lastUser)).map((item): AgentEvent => ({
    type: "progress",
    sessionId,
    // 盘上的条目已是终态；item_started 原样收进槽（item_finished 的类型只认带 stopReason 的终态形状）
    progress: { type: "item_started", item },
  }));
}
const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

function digestOf(session: FakeSession): StatusDigestState {
  if (session.digest !== undefined && session.digest !== null) return session.digest;
  const state = emptyStatusDigestState();
  for (const record of session.transcript) foldStatusRecord(state, record);
  return state;
}

export function createFakeBridge(scenario: FakeScenario, options: FakeBridgeOptions): { api: OrbitaApi; debug: FakeBridgeDebug } {
  const debug: FakeBridgeDebug = { scenario: scenario.id, unimplemented: [], unmatched: [] };
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emitTo = (path: string, payload: unknown): void => {
    for (const listener of [...(listeners.get(path) ?? [])]) listener(clone(payload));
  };
  const emitAgent = (event: AgentEvent): void => {
    // 主进程的副作用跟着事件走：phase 落定 = 不在跑了
    if (event.type === "phase") {
      const session = byId.get(event.sessionId);
      if (session !== undefined) {
        if (event.phase === "idle") delete session.phase;
        else session.phase = event.phase;
      }
    }
    emitTo("agent.onEvent", event);
  };
  const clock = new LiveClock(emitAgent);

  const sessions: FakeSession[] = scenario.sessions.map((s) => clone(s));
  const byId = new Map(sessions.map((s) => [s.meta.id, s]));
  let settings: AppSettings = clone(scenario.settings);
  let panelMemory = clone(scenario.rightPanelMemory) as RightPanelMemoryFile | null;
  const outbox = new Map<string, Parameters<OrbitaApi["session"]["outboxPut"]>[0]>();

  const touch = (id: string, patch: Partial<SessionMeta>): void => {
    const session = byId.get(id);
    if (session !== undefined) session.meta = { ...session.meta, ...patch };
  };

  /** 启动时把在跑会话那条还在流的消息重放出来：等窗口问过 livePhases、订阅已在 */
  let bootPlayed = false;
  const playBoot = (): void => {
    if (bootPlayed) return;
    bootPlayed = true;
    setTimeout(() => {
      for (const session of sessions) {
        if (session.live !== undefined) clock.play(`boot:${session.meta.id}`, session.live);
        for (const event of awaitingTurnEvents(session)) emitAgent(event);
      }
    }, 0);
  };

  const newSessionMeta = (input: SubmitAgentInput, now: number): SessionMeta => {
    const template = sessions[0]?.meta;
    const title = input.text.split("\n")[0]?.slice(0, 60) ?? "";
    const base: SessionMeta = {
      ...(template ?? ({} as SessionMeta)),
      id: input.sessionId,
      title,
      titleSource: "auto",
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      providerId: input.providerId,
      modelId: input.modelId,
      thinkingLevel: input.thinkingLevel,
      pinned: false,
      archived: false,
      starred: false,
      unread: null,
      stats: null,
      recentQueries: [],
      createdAt: now,
      updatedAt: now,
    };
    return base;
  };

  const submit = (input: SubmitAgentInput): Promise<void> => {
    const now = Date.now();
    let session = byId.get(input.sessionId);
    const fresh = session === undefined;
    if (session === undefined) {
      session = { meta: newSessionMeta(input, now), transcript: [] };
      sessions.unshift(session);
      byId.set(session.meta.id, session);
    }
    clock.stop(`boot:${input.sessionId}`);
    clock.stop(input.sessionId);
    const timeline = replyTimeline({
      sessionId: input.sessionId,
      text: input.text,
      model: { provider: input.providerId, id: input.modelId },
      now,
      messages: scenario.reply,
      newId: () => crypto.randomUUID(),
    });
    // 新会话：真 agent 稍后用模型起的标题回一条 title 事件，界面据此重读这一条 meta
    if (fresh) timeline.events.push({ at: 40, event: { type: "title", sessionId: input.sessionId, title: session.meta.title } });
    const target = session;
    target.phase = "turn";
    touch(input.sessionId, { updatedAt: now, recentQueries: [input.text.slice(0, 60), ...target.meta.recentQueries].slice(0, 3) });
    clock.play(input.sessionId, timeline.events, () => {
      target.transcript = [...target.transcript, ...timeline.items];
      target.window = { total: target.transcript.length, hasMore: false, compactionsBefore: 0 };
      delete target.digest;
      touch(input.sessionId, { updatedAt: Date.now() });
    });
    return Promise.resolve();
  };

  const abort = (sessionId: string): Promise<void> => {
    clock.stop(sessionId);
    clock.stop(`boot:${sessionId}`);
    emitAgent({ type: "phase", sessionId, phase: "idle" });
    return Promise.resolve();
  };

  const domains: Domains = {
    agent: {
      submit,
      interrupt: (input) => abort(input.sessionId).then(() => submit(input)),
      abort,
      livePhases: () => {
        playBoot();
        const live: Record<string, Exclude<FakeSession["phase"], undefined>> = {};
        for (const s of sessions) if (s.phase !== undefined) live[s.meta.id] = s.phase;
        return Promise.resolve(live);
      },
      setModel: (sessionId, providerId, modelId) => {
        touch(sessionId, { providerId, modelId });
        return Promise.resolve();
      },
      setThinkingLevel: (sessionId, level) => {
        touch(sessionId, { thinkingLevel: level });
        return Promise.resolve();
      },
    },
    session: {
      list: () => Promise.resolve(sessions.map((s) => clone(s.meta))),
      meta: (id) => Promise.resolve(clone(byId.get(id)?.meta ?? null)),
      load: (id) => {
        const s = byId.get(id);
        if (s === undefined) return Promise.resolve(null);
        return Promise.resolve(
          clone({
            meta: s.meta,
            transcript: s.transcript,
            window: s.window ?? { total: s.transcript.length, hasMore: false, compactionsBefore: 0 },
          }),
        );
      },
      loadOlder: () => Promise.resolve({ records: [], hasMore: false }),
      statusDigests: (ids) => {
        const out: Record<string, StatusDigestState | null> = {};
        for (const id of ids) {
          const s = byId.get(id);
          out[id] = s === undefined ? null : clone(digestOf(s));
        }
        return Promise.resolve(out);
      },
      rename: (id, title) => {
        touch(id, { title, titleSource: "user" });
        return Promise.resolve();
      },
      pin: (id, pinned) => {
        touch(id, { pinned });
        return Promise.resolve();
      },
      star: (id, starred) => {
        touch(id, { starred });
        return Promise.resolve();
      },
      archive: (id, archived) => {
        touch(id, { archived });
        return Promise.resolve();
      },
      setUnread: (id, unread) => {
        touch(id, { unread });
        return Promise.resolve();
      },
      outboxPut: (entry) => {
        outbox.set(entry.id, clone(entry));
        return Promise.resolve();
      },
      outboxRemove: (id) => {
        outbox.delete(id);
        return Promise.resolve();
      },
      outboxList: () => Promise.resolve([...outbox.values()].map(clone)),
    },
    settings: {
      get: () => Promise.resolve(clone(settings)),
      set: (patch: SettingsPatch) => {
        settings = { ...settings, ...(patch as Partial<AppSettings>) };
        return Promise.resolve(clone(settings));
      },
      dataDir: () => Promise.resolve("/Users/alex/Library/Application Support/Orbita"),
    },
    workspace: {
      list: () => Promise.resolve(clone(scenario.workspaces)),
    },
    provider: {
      list: () => Promise.resolve(clone(scenario.providers)),
    },
    rightPanelMemory: {
      load: () => Promise.resolve(clone(panelMemory)),
      save: (file) => {
        panelMemory = clone(file);
        return Promise.resolve();
      },
    },
    window: {
      minimize: () => Promise.resolve(),
      toggleMaximize: () => Promise.resolve(),
      close: () => Promise.resolve(),
      // 浏览器里拿不到拖入文件的磁盘路径：空串 = 调用方按拒绝处理（与剪贴板无来源同一条路）
      getPathForFile: () => "",
    },
    docs: {
      watch: () => Promise.resolve(),
      unwatch: () => Promise.resolve(),
    },
    notify: {
      logChime: () => Promise.resolve(),
    },
  };

  const missing = (path: string, args: readonly unknown[]): Promise<never> => {
    if (!debug.unimplemented.includes(path)) {
      debug.unimplemented.push(path);
      console.warn(`[fake-bridge] 未实现：${path}`, args);
    }
    return Promise.reject(new Error(`[fake-bridge] ${path} 在假后端里没有实现`));
  };

  /** 一个域：手写的优先，其次录像，再其次兜底；on… 一律登记监听 */
  const domainProxy = (name: string, impl: Record<string, unknown> | undefined): object =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (typeof key !== "string") return undefined;
          const own = impl?.[key];
          if (typeof own === "function") return own;
          const path = `${name}.${key}`;
          if (ON.test(key)) {
            return (listener: (payload: unknown) => void) => {
              const set = listeners.get(path) ?? new Set();
              set.add(listener);
              listeners.set(path, set);
              return () => set.delete(listener);
            };
          }
          return (...args: unknown[]) => {
            const entries = scenario.calls[path];
            const hit = matchCall(entries, args);
            if (hit?.error !== undefined) return Promise.reject(new Error(hit.error));
            if (hit !== undefined) return Promise.resolve(clone(hit.result));
            if (entries !== undefined) {
              const label = `${path} ${JSON.stringify(args).slice(0, 200)}`;
              if (!debug.unmatched.includes(label)) {
                debug.unmatched.push(label);
                console.warn(`[fake-bridge] 录像里没有这组参数：${label}`);
              }
            }
            return missing(path, args);
          };
        },
      },
    );

  const cache = new Map<string, object>();
  const api = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === "platform") return options.platform;
        if (key === "initialTheme") return options.initialTheme;
        if (key === "initialLanguage") return options.initialLanguage;
        if (typeof key !== "string") return undefined;
        let domain = cache.get(key);
        if (domain === undefined) {
          domain = domainProxy(key, (domains as Record<string, Record<string, unknown> | undefined>)[key]);
          cache.set(key, domain);
        }
        return domain;
      },
    },
  ) as OrbitaApi;

  return { api, debug };
}
