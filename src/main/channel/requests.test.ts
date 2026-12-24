import type { SubAgentProfile } from "../../shared/sub-agent.ts";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionPhase } from "@earendil-works/pi-protocol";
import type { AgentEvent, ChannelEvent, SubmitAgentInput } from "../../shared/agent-ipc.ts";
import { parseChannelPrompt, type ChannelDelivery } from "../../shared/channel.ts";
import type { ProviderDto } from "../../shared/provider.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { DEFAULT_SETTINGS, type AppSettings } from "../../shared/settings.ts";
import {
  applyChannelSend,
  applyDelegate,
  applySpeak,
  applyStop,
  resolveSubSessionModel,
  type ChannelDeps,
} from "./requests.ts";
import { ChannelStore } from "./store.ts";
import { SessionStore } from "../session/store.ts";

const PARENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CHILD = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-8888-7777-6666-555555555555";

const baseMeta = (patch: Partial<SessionMeta> & { id: string }): SessionMeta => ({
  title: "",
  titleSource: "derived",
  stats: null,
  cwd: "/repo",
  workspaceId: null,
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "medium",
  piSessionFile: null,
  pinned: false,
  archived: false,
  recentQueries: [],
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

function provider(id: string, modelIds: string[]): ProviderDto {
  return {
    id,
    displayName: id,
    endpoint: { baseUrl: "https://x.example", api: "openai-completions" },
    auth: { scheme: "api_key", hasSecret: true, masked: "abc…xyz" },
    models: { declared: modelIds.map((modelId) => ({ id: modelId })) },
  };
}

let dir = "";
let sessions: SessionStore;
let channels: ChannelStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-channel-requests-"));
  channels = new ChannelStore(join(dir, "channels"));
  sessions = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"), channels);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 假 deps：submitTurn / steer / abort / broadcast 只记调用，不做真事。 */
function fakeDeps(overrides: {
  providers?: ProviderDto[];
  settings?: AppSettings;
  submitTurn?: (input: SubmitAgentInput) => Promise<void>;
  phases?: Map<string, SessionPhase>;
  /** 指名派活用的档案：键 = 工作区 id / 子智能体 id */
  subAgents?: Record<string, SubAgentProfile>;
} = {}): {
  deps: ChannelDeps;
  submitCalls: SubmitAgentInput[];
  steerCalls: { sessionId: string; text: string; delivery: ChannelDelivery }[];
  abortCalls: string[];
  handoffCancels: string[];
  broadcastCalls: ChannelEvent[];
} {
  const submitCalls: SubmitAgentInput[] = [];
  const steerCalls: { sessionId: string; text: string; delivery: ChannelDelivery }[] = [];
  const abortCalls: string[] = [];
  const handoffCancels: string[] = [];
  const broadcastCalls: ChannelEvent[] = [];
  const deps: ChannelDeps = {
    sessions,
    channels,
    providers: { list: async () => overrides.providers ?? [] },
    settings: { read: async () => overrides.settings ?? DEFAULT_SETTINGS },
    submitTurn:
      overrides.submitTurn ??
      (async (input) => {
        submitCalls.push(input);
      }),
    steer: (sessionId, text, delivery) => {
      steerCalls.push({ sessionId, text, delivery });
    },
    abort: async (sessionId) => {
      abortCalls.push(sessionId);
    },
    cancelBrowserHandoff: (sessionId) => {
      handoffCancels.push(sessionId);
    },
    phases: overrides.phases ?? new Map(),
    broadcast: (event) => {
      broadcastCalls.push(event);
    },
    subAgents: { profile: async (workspaceId, id) => overrides.subAgents?.[`${workspaceId}/${id}`] ?? null },
  };
  return { deps, submitCalls, steerCalls, abortCalls, handoffCancels, broadcastCalls };
}

/** 关着的服务商（服务商开关） */
function off(id: string, modelIds: string[]): ProviderDto {
  return { ...provider(id, modelIds), disabled: true };
}

describe("resolveSubSessionModel", () => {
  const parent = { providerId: "zai", modelId: "glm-5.3" };

  test("requested 命中父的 provider——优先用父那家", () => {
    const providers = [provider("zai", ["glm-5.3", "glm-5.3-flash"]), provider("other", ["special"])];
    assert.deepEqual(
      resolveSubSessionModel({ requested: "glm-5.3-flash", setting: undefined, parent, providers }),
      { ok: true, providerId: "zai", modelId: "glm-5.3-flash", source: "requested" },
    );
  });

  test("requested 命中别家——取第一个声明了它的 provider", () => {
    const providers = [provider("zai", ["glm-5.3"]), provider("other", ["special"])];
    assert.deepEqual(
      resolveSubSessionModel({ requested: "special", setting: undefined, parent, providers }),
      { ok: true, providerId: "other", modelId: "special", source: "requested" },
    );
  });

  test("requested 哪家都没有——报错，附全部可用模型 id（去重）", () => {
    const providers = [provider("zai", ["glm-5.3", "glm-5.3"]), provider("other", ["special"])];
    const result = resolveSubSessionModel({ requested: "nope", setting: undefined, parent, providers });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error.includes("glm-5.3"), true);
    assert.equal(!result.ok && result.error.includes("special"), true);
    // 去重：glm-5.3 在返回的可用列表里只出现一次
    assert.equal(
      !result.ok && (result.error.match(/glm-5\.3/g) ?? []).length === 1,
      true,
    );
  });

  test("没有 requested，setting 有值且 provider 还在——用 setting", () => {
    const providers = [provider("zai", ["glm-5.3"]), provider("fast", ["turbo"])];
    assert.deepEqual(
      resolveSubSessionModel({
        requested: undefined,
        setting: { providerId: "fast", modelId: "turbo" },
        parent,
        providers,
      }),
      { ok: true, providerId: "fast", modelId: "turbo", source: "setting" },
    );
  });

  test("setting 的 provider 已删——退回同父（易耗品处理），source 是 parent 不是 setting", () => {
    const providers = [provider("zai", ["glm-5.3"])];
    assert.deepEqual(
      resolveSubSessionModel({
        requested: undefined,
        setting: { providerId: "gone", modelId: "turbo" },
        parent,
        providers,
      }),
      { ok: true, providerId: "zai", modelId: "glm-5.3", source: "parent" },
    );
  });

  test("requested 与 setting 都没有、父的 provider 还在——同父", () => {
    assert.deepEqual(
      resolveSubSessionModel({ requested: undefined, setting: undefined, parent, providers: [provider("zai", ["glm-5.3"])] }),
      { ok: true, providerId: "zai", modelId: "glm-5.3", source: "parent" },
    );
  });

  test("同父的前提是父的 provider 还在注册表里：占位 provider（导入的会话）或已删的 provider → 报错列出可用模型，让 delegate 带 modelId 重试", () => {
    const providers = [provider("zai", ["glm-5.3"]), provider("kimi", ["kimi-k3"])];
    const unassigned = resolveSubSessionModel({
      requested: undefined,
      setting: undefined,
      parent: { providerId: "orbita:unassigned", modelId: "glm-5.3" },
      providers,
    });
    assert.equal(unassigned.ok, false);
    assert.match(!unassigned.ok ? unassigned.error : "", /Available models: glm-5\.3, kimi-k3/);
    // 注册表空空如也也如实说，不静默同父（父的模型反正也发不出去）
    const empty = resolveSubSessionModel({ requested: undefined, setting: undefined, parent, providers: [] });
    assert.equal(empty.ok, false);
    assert.match(!empty.ok ? empty.error : "", /\(none configured\)/);
  });
});

describe("resolveSubSessionModel · 关着的服务商", () => {
  const parent = { providerId: "zai", modelId: "glm-5.3" };

  test("点名：同名模型两家都声明、先添加的那家关着——只落到开着的那家", () => {
    // pro 排在前面且关着；若不筛，「取第一个声明了它的」会落到 pro 上
    const providers = [off("pro", ["glm-5.3", "gpt-6"]), provider("zai", ["glm-5.3"]), provider("kimi", ["glm-5.3"])];
    assert.deepEqual(
      resolveSubSessionModel({ requested: "glm-5.3", setting: undefined, parent: { providerId: "pro", modelId: "gpt-6" }, providers }),
      { ok: true, providerId: "zai", modelId: "glm-5.3", source: "requested" },
    );
  });

  test("点名：父的那家关着，哪怕它声明了这个型号也不走「优先同父」", () => {
    const providers = [off("zai", ["glm-5.3-flash"]), provider("other", ["glm-5.3-flash"])];
    assert.deepEqual(
      resolveSubSessionModel({ requested: "glm-5.3-flash", setting: undefined, parent, providers }),
      { ok: true, providerId: "other", modelId: "glm-5.3-flash", source: "requested" },
    );
  });

  test("点名的型号只有关着的那家有——报错，且可用清单里不列关着的型号", () => {
    const providers = [off("pro", ["claude-opus-5-5"]), provider("zai", ["glm-5.3"])];
    const result = resolveSubSessionModel({ requested: "claude-opus-5-5", setting: undefined, parent, providers });
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.error : "", /Available models: glm-5\.3$/);
  });

  test("设置里的子会话默认模型指向关着的服务商——不用它，退回同父（和服务商被删同口径）", () => {
    const providers = [provider("zai", ["glm-5.3"]), off("fast", ["turbo"])];
    assert.deepEqual(
      resolveSubSessionModel({ requested: undefined, setting: { providerId: "fast", modelId: "turbo" }, parent, providers }),
      { ok: true, providerId: "zai", modelId: "glm-5.3", source: "parent" },
    );
  });

  test("同父：父的服务商关着、又没点名 → 走「无可用模型」错误，清单只列开着的", () => {
    const providers = [off("zai", ["glm-5.3"]), provider("kimi", ["kimi-k3"]), off("pro", ["gpt-6"])];
    const result = resolveSubSessionModel({ requested: undefined, setting: undefined, parent, providers });
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.error : "", /has no usable model assigned/);
    assert.match(!result.ok ? result.error : "", /Available models: kimi-k3$/);
  });

  test("全关了 = 没有可用模型；disabled: false 与缺省一样算开着", () => {
    const none = resolveSubSessionModel({ requested: "glm-5.3", setting: undefined, parent, providers: [off("zai", ["glm-5.3"])] });
    assert.equal(none.ok, false);
    assert.match(!none.ok ? none.error : "", /\(none configured\)/);
    const explicitOn = { ...provider("zai", ["glm-5.3"]), disabled: false };
    assert.equal(resolveSubSessionModel({ requested: "glm-5.3", setting: undefined, parent, providers: [explicitOn] }).ok, true);
  });
});

function delegateEvent(
  overrides: Partial<Extract<AgentEvent, { type: "delegateRequest" }>> = {},
): Extract<AgentEvent, { type: "delegateRequest" }> {
  return {
    type: "delegateRequest",
    requestId: "r1",
    sessionId: PARENT,
    title: "调研分支",
    task: "去把这个方案的可行性调研清楚",
    ...overrides,
  };
}

describe("applyDelegate · 服务商开关", () => {
  test("点名一个两家都声明、其中一家关着的型号：子会话 meta 与开轮载荷都落在开着的那家，不落盘到关着的", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, providerId: "pro", modelId: "gpt-6" }));
    const { deps, submitCalls } = fakeDeps({
      providers: [off("pro", ["gpt-6", "glm-5.3"]), provider("zai", ["glm-5.3"])],
    });
    const outcome = await applyDelegate(deps, delegateEvent({ modelId: "glm-5.3" }));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const child = await sessions.load(outcome.childId);
    assert.equal(child?.meta.providerId, "zai");
    assert.equal(child?.meta.modelId, "glm-5.3");
    assert.equal(submitCalls[0]?.providerId, "zai");
  });

  test("父的服务商被关、没点名模型：派出被拒，不建子会话", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, providerId: "pro", modelId: "gpt-6" }));
    const { deps, submitCalls } = fakeDeps({ providers: [off("pro", ["gpt-6"]), provider("zai", ["glm-5.3"])] });
    const outcome = await applyDelegate(deps, delegateEvent());
    assert.equal(outcome.ok, false);
    assert.match(!outcome.ok ? outcome.error : "", /Available models: glm-5\.3$/);
    assert.equal(submitCalls.length, 0);
  });
});

describe("applyDelegate", () => {
  test("成功：子 meta 字段正确、通道仅一条 task、text 是可解析的信封、card.workbench 对", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, cwd: "/work/proj", workspaceId: "ws1" }));
    const { deps, submitCalls } = fakeDeps({ providers: [provider("zai", ["glm-5.3"])] });

    const outcome = await applyDelegate(deps, delegateEvent());
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;

    const child = await sessions.load(outcome.childId);
    assert.equal(child?.meta.parentId, PARENT);
    assert.equal(child?.meta.titleSource, "user");
    assert.equal(child?.meta.title, "调研分支");
    assert.equal(child?.meta.cwd, "/work/proj");
    assert.equal(child?.meta.workspaceId, "ws1");

    const channelMessages = await channels.load({ parentId: PARENT, childId: outcome.childId });
    assert.equal(channelMessages.length, 1);
    assert.equal(channelMessages[0]?.kind, "task");

    assert.equal(submitCalls.length, 1);
    const parsed = parseChannelPrompt(submitCalls[0]?.text ?? "");
    assert.deepEqual(parsed && { from: parsed.from, kind: parsed.kind, peerId: parsed.peerId }, {
      from: "parent",
      kind: "task",
      peerId: PARENT,
    });
    // 首条任务信封带父工作台：子会话要往那几写重要产出，父的行已不进系统提示词
    assert.ok((submitCalls[0]?.text ?? "").includes(`Parent session workbench: ${sessions.workbenchPath(PARENT)}`));

    assert.equal(outcome.card.workbench, sessions.workbenchPath(outcome.childId));
  });

  test("思考档跟着模型走：delegate 显式档 > 模型来自哪（requested/setting → 该模型默认档；parent → 父的档）", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, thinkingLevel: "low" }));
    // zai 声明 glm-5.3-flash：白名单里它的默认思考档是 max（known-providers.ts）
    const providers = [provider("zai", ["glm-5.3", "glm-5.3-flash"]), provider("fast", ["turbo"])];

    // 三者都缺席：同父的档
    const { deps: depsParentOnly } = fakeDeps({ providers });
    const parentOnly = await applyDelegate(depsParentOnly, delegateEvent());
    assert.equal(parentOnly.ok && parentOnly.card.thinkingLevel, "low");

    // delegate 参数指定了模型、没给档：落这个模型的默认档——不是父的档，父可能
    // 跑着完全不同的型号
    const { deps: depsRequested } = fakeDeps({ providers });
    const requested = await applyDelegate(depsRequested, delegateEvent({ modelId: "glm-5.3-flash" }));
    assert.equal(requested.ok && requested.card.modelId, "glm-5.3-flash");
    assert.equal(requested.ok && requested.card.thinkingLevel, "max");

    // 设置指定了子会话模型、没给档（settings.subSessionThinking 缺席）：落这个
    // 模型的默认档
    const { deps: depsSettingNoThinking } = fakeDeps({
      providers,
      settings: { ...DEFAULT_SETTINGS, subSessionModel: { providerId: "zai", modelId: "glm-5.3-flash" } },
    });
    const settingNoThinking = await applyDelegate(depsSettingNoThinking, delegateEvent());
    assert.equal(settingNoThinking.ok && settingNoThinking.card.thinkingLevel, "max");

    // 设置指定了子会话模型、也给了子会话思考档：用设置里的档，不是模型默认档
    const { deps: depsSettingWithThinking } = fakeDeps({
      providers,
      settings: {
        ...DEFAULT_SETTINGS,
        subSessionModel: { providerId: "fast", modelId: "turbo" },
        subSessionThinking: "high",
      },
    });
    const settingWithThinking = await applyDelegate(depsSettingWithThinking, delegateEvent());
    assert.equal(settingWithThinking.ok && settingWithThinking.card.thinkingLevel, "high");

    // delegate 显式档最优先：即使模型来自设置且设置也给了档，事件的档压过一切
    const { deps: depsWithEvent } = fakeDeps({
      providers,
      settings: {
        ...DEFAULT_SETTINGS,
        subSessionModel: { providerId: "fast", modelId: "turbo" },
        subSessionThinking: "high",
      },
    });
    const withEvent = await applyDelegate(depsWithEvent, delegateEvent({ thinkingLevel: "max" }));
    assert.equal(withEvent.ok && withEvent.card.thinkingLevel, "max");
  });

  test("指名派活（subAgentId）：子 meta 记下归属、卡上带 id、档案里的默认模型排在 delegate 参数之后", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, workspaceId: "ws1" }));
    const profile = { id: "agent-1", name: "衡璨", role: "评测", modelId: "glm-5.3-flash", createdAt: 0, updatedAt: 0, source: "chat" as const };
    const { deps, submitCalls } = fakeDeps({ providers: [provider("zai", ["glm-5.3", "glm-5.3-flash"])], subAgents: { "ws1/agent-1": profile } });
    const outcome = await applyDelegate(deps, delegateEvent({ subAgentId: "agent-1" }));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const child = await sessions.load(outcome.childId);
    assert.deepEqual(child?.meta.attribution, { subAgentId: "agent-1", source: "assigned" });
    assert.equal(outcome.card.subAgentId, "agent-1");
    // 档案的默认模型生效（delegate 没给 modelId）
    assert.equal(outcome.card.modelId, "glm-5.3-flash");
    assert.equal(submitCalls[0]?.modelId, "glm-5.3-flash");
    // 重开 meta 读回来还在（parseSessionMeta 认它）
    const reread = await sessions.readMeta(outcome.childId);
    assert.deepEqual(reread?.attribution, { subAgentId: "agent-1", source: "assigned" });
    // delegate 给了 modelId 就听 delegate 的
    const explicit = await applyDelegate(deps, delegateEvent({ subAgentId: "agent-1", modelId: "glm-5.3" }));
    assert.equal(explicit.ok && explicit.card.modelId, "glm-5.3");
  });

  test("指名一个不存在的子智能体 / 父会话不在工作区：拒，不退化成临时子会话", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, workspaceId: "ws1" }));
    const { deps, submitCalls } = fakeDeps({ providers: [provider("zai", ["glm-5.3"])] });
    const missing = await applyDelegate(deps, delegateEvent({ subAgentId: "agent-9" }));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /list_sub_agents/);
    await sessions.ensureSession(baseMeta({ id: OTHER, workspaceId: null }));
    const homeless = await applyDelegate(deps, delegateEvent({ sessionId: OTHER, subAgentId: "agent-1" }));
    assert.equal(homeless.ok, false);
    assert.equal(submitCalls.length, 0);
    // 不指名照旧是临时子会话，没有归属
    const plain = await applyDelegate(deps, delegateEvent());
    assert.equal(plain.ok, true);
    if (plain.ok) assert.equal((await sessions.readMeta(plain.childId))?.attribution, undefined);
  });

  test("子会话再派出被拒——契约允许多层，今天不开这个口", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT, parentId: OTHER }));
    await sessions.ensureSession(baseMeta({ id: OTHER }));
    const { deps } = fakeDeps();
    const outcome = await applyDelegate(deps, delegateEvent({ sessionId: PARENT }));
    assert.equal(outcome.ok, false);
  });

  test("父会话不存在 / 标题或任务为空 / 思考档非法 都拒", async () => {
    const { deps } = fakeDeps();
    assert.equal((await applyDelegate(deps, delegateEvent({ sessionId: OTHER }))).ok, false);

    await sessions.ensureSession(baseMeta({ id: PARENT }));
    assert.equal((await applyDelegate(deps, delegateEvent({ title: "   " }))).ok, false);
    assert.equal((await applyDelegate(deps, delegateEvent({ task: "" }))).ok, false);
    assert.equal(
      (await applyDelegate(deps, delegateEvent({ thinkingLevel: "turbo" as never }))).ok,
      false,
    );
  });

  test("submitTurn 抛错 → ok:false，且子 meta 与通道都不在了（回滚）", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    const { deps } = fakeDeps({
      submitTurn: async () => {
        throw new Error("runtime 挂了");
      },
    });

    const outcome = await applyDelegate(deps, delegateEvent());
    assert.equal(outcome.ok, false);
    // 没有 childId 可查（失败回执不带），改按「父名下没有任何子/通道」核验回滚
    assert.deepEqual(await sessions.list(), [(await sessions.load(PARENT))?.meta]);
    assert.deepEqual(await channels.listForParent(PARENT, async () => ""), []);
  });
});

function channelSendEvent(
  overrides: Partial<Extract<AgentEvent, { type: "channelSendRequest" }>> = {},
): Extract<AgentEvent, { type: "channelSendRequest" }> {
  return {
    type: "channelSendRequest",
    requestId: "r1",
    sessionId: CHILD,
    to: "parent",
    kind: "progress",
    text: "跑了一半",
    ...overrides,
  };
}

describe("applyChannelSend", () => {
  test("子→父四种 kind 通过，不调 submitTurn/steer", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps, submitCalls, steerCalls } = fakeDeps();
    for (const kind of ["question", "progress", "done", "failed"] as const) {
      const outcome = await applyChannelSend(deps, channelSendEvent({ kind, requestId: kind }));
      assert.equal(outcome.ok, true);
    }
    assert.equal(submitCalls.length, 0);
    assert.equal(steerCalls.length, 0);
  });

  test("子→父发 reply 被拒——reply 只属于父→子方向", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps } = fakeDeps();
    const outcome = await applyChannelSend(deps, channelSendEvent({ kind: "reply" }));
    assert.equal(outcome.ok, false);
  });

  test("模型不能伪造 system 的 interrupted——这一类只由主进程收尾落账", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps } = fakeDeps();
    const outcome = await applyChannelSend(deps, channelSendEvent({ kind: "interrupted", text: "假装我崩了" }));
    assert.equal(outcome.ok, false);
    assert.equal((await channels.load({ parentId: PARENT, childId: CHILD })).length, 0);
  });

  test("根会话（没有父）发 to parent 被拒", async () => {
    await sessions.ensureSession(baseMeta({ id: CHILD }));
    const { deps } = fakeDeps();
    const outcome = await applyChannelSend(deps, channelSendEvent({ sessionId: CHILD }));
    assert.equal(outcome.ok, false);
  });

  test("父→子 reply 通过；父→子 task 被拒（task 只由 delegate 产生）", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps } = fakeDeps();
    const ok = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "reply", text: "继续" }),
    );
    assert.equal(ok.ok, true);
    const rejected = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "task", text: "新任务" }),
    );
    assert.equal(rejected.ok, false);
  });

  test("给不是自己子的会话发被拒", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: OTHER })); // 不是 PARENT 的子
    const { deps } = fakeDeps();
    const outcome = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: OTHER }, kind: "reply", text: "x" }),
    );
    assert.equal(outcome.ok, false);
  });

  test("子空闲（phase 不在 map 里）→ submitTurn，resume 用子的 piSessionFile；reply 信封也带父工作台", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT, piSessionFile: "pi/child.jsonl" }));
    const { deps, submitCalls, steerCalls } = fakeDeps();
    const outcome = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "reply", text: "继续" }),
    );
    assert.equal(outcome.ok, true);
    assert.equal(steerCalls.length, 0);
    assert.equal(submitCalls.length, 1);
    assert.deepEqual(submitCalls[0]?.resume, { piSessionFile: "pi/child.jsonl" });
    assert.ok((submitCalls[0]?.text ?? "").includes(`Parent session workbench: ${sessions.workbenchPath(PARENT)}`));
  });

  test("子 phase 为 turn → steer 带 delivery，不开轮", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const phases = new Map<string, SessionPhase>([[CHILD, "turn"]]);
    const { deps, submitCalls, steerCalls } = fakeDeps({ phases });
    const outcome = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "reply", text: "先停一下", delivery: "followUp" }),
    );
    assert.equal(outcome.ok, true);
    assert.equal(submitCalls.length, 0);
    assert.equal(steerCalls.length, 1);
    assert.equal(steerCalls[0]?.sessionId, CHILD);
    assert.equal(steerCalls[0]?.delivery, "followUp");
    // steer 注入的信封同样带父工作台：就算首条任务被压缩掉，路径也会随 reply 回来
    assert.ok((steerCalls[0]?.text ?? "").includes(`Parent session workbench: ${sessions.workbenchPath(PARENT)}`));
  });

  test("broadcast 收到 message 与 status；message 事件携带子工作台路径", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps, broadcastCalls } = fakeDeps();
    await applyChannelSend(deps, channelSendEvent());
    assert.equal(broadcastCalls.some((e) => e.type === "message"), true);
    assert.equal(broadcastCalls.some((e) => e.type === "status"), true);
    const messageEvents = broadcastCalls.filter((e): e is Extract<ChannelEvent, { type: "message" }> => e.type === "message");
    assert.ok(messageEvents.length > 0);
    for (const event of messageEvents) {
      assert.equal(event.childWorkbench, sessions.workbenchPath(CHILD));
      assert.equal(event.childId, CHILD);
    }
  });
});

describe("applySpeak", () => {
  test("author user，不写父侧标记（不变量：标记顶替 pi 本子里的 user 消息，代父发言没有对应的接收方），投递发生", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps, submitCalls } = fakeDeps();

    const message = await applySpeak(deps, { parentId: PARENT, childId: CHILD, text: "帮我问问", delivery: "steer" });
    assert.equal(message.author, "user");
    assert.equal(message.from, "parent");
    assert.equal(message.kind, "reply");

    const parentDetail = await sessions.load(PARENT);
    const mark = parentDetail?.transcript.find(
      (record) => record.role === "channel-mark" && record.messageId === message.id,
    );
    assert.equal(mark, undefined);

    // 子空闲：投递退化为普通开轮
    assert.equal(submitCalls.length, 1);
  });

  test("校验失败抛错：父不存在 / 不是自己的子 / 空文本", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: OTHER }));
    const { deps } = fakeDeps();
    await assert.rejects(() => applySpeak(deps, { parentId: OTHER + "x", childId: CHILD, text: "x", delivery: "steer" }));
    await assert.rejects(() => applySpeak(deps, { parentId: PARENT, childId: OTHER, text: "x", delivery: "steer" }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    await assert.rejects(() => applySpeak(deps, { parentId: PARENT, childId: CHILD, text: "   ", delivery: "steer" }));
  });
});

/** 造一对父子 + 一条 task，stopped 系列测试的公共底座 */
async function seedChannel(): Promise<void> {
  await sessions.ensureSession(baseMeta({ id: PARENT }));
  await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
  await channels.append({ parentId: PARENT, childId: CHILD }, {
    id: "task-1",
    from: "parent",
    author: "model",
    kind: "task",
    text: "去把外壳重做",
    delivery: "followUp",
    createdAt: 1,
  });
}

/** 直接在账本里造一条 stop（applyStop 的产物形状），给发信 / 终止测试当底座 */
async function seedStop(): Promise<void> {
  await channels.append({ parentId: PARENT, childId: CHILD }, {
    id: "stop-1",
    from: "parent",
    author: "user",
    kind: "stop",
    text: "",
    delivery: "followUp",
    createdAt: 2,
  });
}

describe("applyStop", () => {
  test("在跑的子：abort + 结交接 + 账本落 stop，广播翻 stopped", async () => {
    await seedChannel();
    const phases = new Map<string, SessionPhase>([[CHILD, "turn"]]);
    const { deps, abortCalls, handoffCancels, broadcastCalls, submitCalls, steerCalls } = fakeDeps({ phases });

    await applyStop(deps, { parentId: PARENT, childId: CHILD });

    assert.deepEqual(abortCalls, [CHILD]);
    assert.deepEqual(handoffCancels, [CHILD]);
    // 终止不开新轮、不注入——只有停
    assert.equal(submitCalls.length, 0);
    assert.equal(steerCalls.length, 0);
    const stop = (await channels.load({ parentId: PARENT, childId: CHILD })).at(-1);
    assert.equal(stop?.kind, "stop");
    assert.equal(stop?.author, "user");
    assert.equal(stop?.from, "parent");
    assert.equal(broadcastCalls.some((event) => event.type === "status" && event.status === "stopped"), true);
    assert.equal(broadcastCalls.some((event) => event.type === "message"), true);
  });

  test("空闲的子（在等回复的那种）：不 abort、不拉起 runtime，其余照旧", async () => {
    await seedChannel();
    const { deps, abortCalls, handoffCancels } = fakeDeps();

    await applyStop(deps, { parentId: PARENT, childId: CHILD });

    assert.deepEqual(abortCalls, []);
    // 交接照样显式结一次（幂等）：不依赖 phase 事件的时序，也覆盖「空闲但交接还挂着」
    assert.deepEqual(handoffCancels, [CHILD]);
    assert.equal((await channels.load({ parentId: PARENT, childId: CHILD })).at(-1)?.kind, "stop");
  });

  test("校验失败抛错：父不存在 / 不是它的子 / 已 stopped（幂等护栏不静默）", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: OTHER }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps } = fakeDeps();
    await assert.rejects(() => applyStop(deps, { parentId: "nope", childId: CHILD }));
    await assert.rejects(() => applyStop(deps, { parentId: PARENT, childId: OTHER }));
    await seedStop();
    await assert.rejects(() => applyStop(deps, { parentId: PARENT, childId: CHILD }), /already stopped/);
    // 幂等护栏拦下后账本里仍只有那一条 stop
    const messages = await channels.load({ parentId: PARENT, childId: CHILD });
    assert.equal(messages.filter((m) => m.kind === "stop").length, 1);
  });
});

describe("stopped 通道上的发信（用户裁决的硬拦）", () => {
  test("父模型的 reply 被拒——错误文本告诉模型子会话已被用户终止，路指向用户", async () => {
    await seedChannel();
    await seedStop();
    const { deps, submitCalls, steerCalls, broadcastCalls } = fakeDeps();
    const outcome = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "reply", text: "继续干" }),
    );
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.error, /stopped by the user/);
    // 不落账、不投递、不广播——终止就是终止
    assert.equal((await channels.load({ parentId: PARENT, childId: CHILD })).length, 2);
    assert.equal(submitCalls.length, 0);
    assert.equal(steerCalls.length, 0);
    assert.equal(broadcastCalls.length, 0);
  });

  test("子的回报同样被拒——通道关了，report_to_parent 不再落账", async () => {
    await seedChannel();
    await seedStop();
    const { deps } = fakeDeps();
    const outcome = await applyChannelSend(deps, channelSendEvent({ kind: "progress", text: "还在跑" }));
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.error, /stopped by the user/);
    assert.equal((await channels.load({ parentId: PARENT, childId: CHILD })).length, 2);
  });

  test("用户代父发言（applySpeak）不被拦：落 user 的 reply、重开、照常投递给子", async () => {
    await seedChannel();
    await seedStop();
    const { deps, submitCalls } = fakeDeps();

    const message = await applySpeak(deps, {
      parentId: PARENT,
      childId: CHILD,
      text: "重新开始，接着做",
      delivery: "steer",
    });
    assert.equal(message.kind, "reply");
    assert.equal(message.author, "user");
    // 子空闲：重开的这条投递退化普通开轮
    assert.equal(submitCalls.length, 1);
    const messages = await channels.load({ parentId: PARENT, childId: CHILD });
    assert.equal(messages.length, 3);
    assert.equal(messages.at(-1)?.id, message.id);
  });

  test("用户重开之后父模型的 reply 恢复可用——通道翻回 running，不再拦", async () => {
    await seedChannel();
    await seedStop();
    const { deps } = fakeDeps();
    await applySpeak(deps, { parentId: PARENT, childId: CHILD, text: "重新开始", delivery: "steer" });

    const outcome = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "reply", text: "补充一点" }),
    );
    assert.equal(outcome.ok, true);
  });
});

describe("用户的语言（lang）：父会话算好、随通道消息送进子会话", () => {
  test("delegate 带 replyLang：task 通道消息存 lang，首条信封首行带 lang 属性，解析得回", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    const { deps, submitCalls } = fakeDeps({ providers: [provider("zai", ["glm-5.3"])] });
    const outcome = await applyDelegate(deps, delegateEvent({ replyLang: "zh" }));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const ledger = await channels.load({ parentId: PARENT, childId: outcome.childId });
    assert.equal(ledger[0]?.lang, "zh");
    const text = submitCalls[0]?.text ?? "";
    assert.ok(text.split("\n")[0]?.endsWith(' lang="zh">'));
    assert.equal(parseChannelPrompt(text)?.lang, "zh");
  });

  test("旧事件没有 replyLang / 值不认识：不带 lang，信封首行没有属性，不报错", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    const { deps, submitCalls } = fakeDeps({ providers: [provider("zai", ["glm-5.3"])] });
    const none = await applyDelegate(deps, delegateEvent());
    assert.equal(none.ok, true);
    const odd = await applyDelegate(deps, delegateEvent({ replyLang: "fr" as never }));
    assert.equal(odd.ok, true);
    for (const call of submitCalls) {
      assert.equal(call.text.split("\n")[0]?.includes("lang="), false);
      assert.equal(parseChannelPrompt(call.text)?.lang, undefined);
    }
  });

  test("父模型 reply_subsession 带 replyLang：reply 的信封带 lang；子→父的消息从不带", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps, submitCalls } = fakeDeps();
    const ok = await applyChannelSend(
      deps,
      channelSendEvent({ sessionId: PARENT, to: { childId: CHILD }, kind: "reply", text: "继续", replyLang: "zh" }),
    );
    assert.equal(ok.ok, true);
    assert.equal(parseChannelPrompt(submitCalls[0]?.text ?? "")?.lang, "zh");
    const up = await applyChannelSend(deps, channelSendEvent({ kind: "done", text: "done", replyLang: "zh" }));
    assert.equal(up.ok, true);
    const ledger = await channels.load({ parentId: PARENT, childId: CHILD });
    assert.equal(ledger.find((message) => message.from === "child")?.lang, undefined);
  });

  test("用户在通道里代父发言：按这句话自己算 lang；太短判不出就不带", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    await sessions.ensureSession(baseMeta({ id: CHILD, parentId: PARENT }));
    const { deps, submitCalls } = fakeDeps();
    const zh = await applySpeak(deps, { parentId: PARENT, childId: CHILD, text: "帮我问问", delivery: "steer" });
    assert.equal(zh.lang, "zh");
    assert.equal(parseChannelPrompt(submitCalls[0]?.text ?? "")?.lang, "zh");
    const short = await applySpeak(deps, { parentId: PARENT, childId: CHILD, text: "ok", delivery: "steer" });
    assert.equal(short.lang, undefined);
  });
});

describe("交给互联电脑的那些（没有本机 meta 的子）", () => {
  const HANDOFF = "00000000-0000-4000-8000-000000000001";
  function withHandoffs() {
    const calls: { op: string; parentId: string; handoffId: string; text?: string; author?: string }[] = [];
    const rigged = fakeDeps();
    rigged.deps.handoffs = {
      owns: async (parentId, handoffId) => parentId === PARENT && handoffId === HANDOFF,
      reply: async (parentId, handoffId, text, author) => {
        calls.push({ op: "reply", parentId, handoffId, text, author });
        return { ok: true, message: { id: "m-reply", from: "parent", author, kind: "reply", text, delivery: "followUp", createdAt: 1 } };
      },
      stopByUser: async (parentId, handoffId) => {
        calls.push({ op: "stop", parentId, handoffId });
      },
    };
    return { ...rigged, calls };
  }

  test("reply_subsession 指到交接 id：改走交接续同一条互联电脑会话（作者 model），不开本机轮", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    const { deps, calls, submitCalls, steerCalls } = withHandoffs();
    const outcome = await applyChannelSend(deps, channelSendEvent({ sessionId: PARENT, to: { childId: HANDOFF }, kind: "reply", text: "用 v2" }));
    assert.deepEqual(outcome, { ok: true, messageId: "m-reply" });
    assert.deepEqual(calls, [{ op: "reply", parentId: PARENT, handoffId: HANDOFF, text: "用 v2", author: "model" }]);
    assert.equal(submitCalls.length + steerCalls.length, 0);
    const task = await applyChannelSend(deps, channelSendEvent({ sessionId: PARENT, to: { childId: HANDOFF }, kind: "task", text: "x" }));
    assert.equal(task.ok, false);
  });

  test("别的会话的交接 id 照旧「不是你的子会话」", async () => {
    await sessions.ensureSession(baseMeta({ id: OTHER }));
    const { deps, calls } = withHandoffs();
    const outcome = await applyChannelSend(deps, channelSendEvent({ sessionId: OTHER, to: { childId: HANDOFF }, kind: "reply", text: "x" }));
    assert.equal(outcome.ok, false);
    assert.deepEqual(calls, []);
  });

  test("面板里回答 / 停：作者 user 续交接、停交接", async () => {
    await sessions.ensureSession(baseMeta({ id: PARENT }));
    const { deps, calls } = withHandoffs();
    const message = await applySpeak(deps, { parentId: PARENT, childId: HANDOFF, text: "用 v2 的数据", delivery: "steer" });
    assert.equal(message.id, "m-reply");
    await applyStop(deps, { parentId: PARENT, childId: HANDOFF });
    assert.deepEqual(
      calls.map((call) => [call.op, call.author]),
      [
        ["reply", "user"],
        ["stop", undefined],
      ],
    );
  });
});
