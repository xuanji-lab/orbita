import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderDto } from "@shared/provider";
import { remotePickerPlan } from "../../../../shared/remote-agent.ts";
import type { RemoteAgentInfo } from "../../../../shared/remote-agent.ts";
import {
  effectiveEnginePick,
  orbitaLevelFor,
  pickerProvidersOf,
  rememberPick,
  rememberSent,
  renameEngineHosts,
  sessionEnginePick,
  storedAgentPicks,
  storedEnginePick,
  storeEnginePick,
  type RemoteEnginePick,
} from "./remote-engine-pick.ts";

function memory(): { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void } {
  const map = new Map<string, string>();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) };
}

const provider = (id: string, overrides: Partial<ProviderDto> = {}): ProviderDto =>
  ({
    id,
    displayName: id,
    endpoint: { api: "openai-completions", baseUrl: `https://${id}.example.invalid/v1` },
    auth: { scheme: "api_key", hasSecret: true, masked: "sk-…" },
    models: { declared: [{ id: `${id}-a` }, { id: `${id}-b` }] },
    ...overrides,
  }) as ProviderDto;

const north = provider("north");
const kestrel = provider("kestrel");
const subscription = provider("sub", { auth: { scheme: "oauth", loggedIn: true, account: null } });
const local = provider("local", { endpoint: { api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" }, auth: { scheme: "none" } });
const all = [north, kestrel, subscription, local];

const plan = (engine: "claude-code" | "orbita" | null, claudeCodeUsable = true) =>
  remotePickerPlan({ providers: pickerProvidersOf(all), claudeCodeUsable, engine });

describe("引擎与模型的选择", () => {
  test("菜单口径：订阅登录与本机回环的不列，有就说一句是哪种", () => {
    const fresh = plan(null);
    assert.deepEqual(fresh.providerIds, ["north", "kestrel"]);
    assert.equal(fresh.withheld, "both");
    assert.equal(fresh.claudeCode, true);
    assert.equal(fresh.lockedTo, null);
  });

  test("新开的：没选过 = Claude Code；选过我的服务就用它；它不在菜单里了退回 Claude Code", () => {
    assert.deepEqual(effectiveEnginePick({ stored: null, plan: plan(null), providers: all, session: null, levelFor: orbitaLevelFor(all, []) }), { kind: "claude-code" });
    const mine: RemoteEnginePick = { kind: "orbita", choice: { providerId: "kestrel", modelId: "kestrel-b", thinkingLevel: "high" } };
    assert.deepEqual(effectiveEnginePick({ stored: mine, plan: plan(null), providers: all, session: null, levelFor: orbitaLevelFor(all, []) }), mine);
    const gone: RemoteEnginePick = { kind: "orbita", choice: { providerId: "sub", modelId: "sub-a", thinkingLevel: "high" } };
    assert.deepEqual(effectiveEnginePick({ stored: gone, plan: plan(null), providers: all, session: null, levelFor: orbitaLevelFor(all, []) }), { kind: "claude-code" });
    assert.deepEqual(effectiveEnginePick({ stored: gone, plan: plan(null, false), providers: all, session: null, levelFor: orbitaLevelFor(all, []) }), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "north-a", thinkingLevel: "high" },
    });
  });

  test("已开的会话引擎定死：Claude Code 的恒为 Claude Code；Orbita 的在我的服务之间换，默认是它自己用的那个", () => {
    const mine: RemoteEnginePick = { kind: "orbita", choice: { providerId: "kestrel", modelId: "kestrel-a", thinkingLevel: "low" } };
    assert.deepEqual(effectiveEnginePick({ stored: mine, plan: plan("claude-code"), providers: all, session: { agent: null }, levelFor: orbitaLevelFor(all, []) }), { kind: "claude-code" });
    const agent = { provider: { id: "north", name: "north" }, modelId: "north-b" };
    assert.deepEqual(effectiveEnginePick({ stored: { kind: "claude-code" }, plan: plan("orbita"), providers: all, session: { agent }, levelFor: orbitaLevelFor(all, []) }), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "north-b", thinkingLevel: "medium" },
    });
    assert.deepEqual(effectiveEnginePick({ stored: mine, plan: plan("orbita"), providers: all, session: { agent }, levelFor: orbitaLevelFor(all, []) }), mine);
    assert.equal(effectiveEnginePick({ stored: null, plan: remotePickerPlan({ providers: [], claudeCodeUsable: true, engine: "orbita" }), providers: [], session: { agent }, levelFor: orbitaLevelFor([], []) }), null);
  });

  test("定了引擎、另一种本来能选时才说一句", () => {
    assert.equal(plan("claude-code").lockedTo, "claude-code");
    assert.equal(plan("orbita").lockedTo, "orbita");
    assert.equal(remotePickerPlan({ providers: [], claudeCodeUsable: true, engine: "claude-code" }).lockedTo, null);
  });

  test("按互联电脑 + 工作区记在这台电脑上；坏值当没选", () => {
    const storage = memory();
    assert.equal(storedEnginePick("box", "/w", storage), null);
    const pick: RemoteEnginePick = { kind: "orbita", choice: { providerId: "north", modelId: "north-a", thinkingLevel: "off" } };
    storeEnginePick("box", "/w", pick, storage);
    assert.deepEqual(storedEnginePick("box", "/w", storage), pick);
    assert.equal(storedEnginePick("box", "/other", storage), null);
    storeEnginePick("box", "/w", { kind: "claude-code" }, storage);
    assert.deepEqual(storedEnginePick("box", "/w", storage), { kind: "claude-code" });
    storage.setItem("orbita.remote-engine.v1", JSON.stringify({ [JSON.stringify(["box", "/w"])]: { providerId: "north", modelId: "x y", thinkingLevel: "loud" } }));
    assert.equal(storedEnginePick("box", "/w", storage), null);
  });
});

describe("报给主进程的那份（交接挑服务用）", () => {
  test("只报记成我的服务的，带上是哪台电脑哪个工作区；记成 Claude Code 的、坏的不报", () => {
    const storage = memory();
    const choice = { providerId: "north", modelId: "north-b", thinkingLevel: "high" as const };
    storeEnginePick("gpubox", "/srv/paper", { kind: "orbita", choice }, storage);
    storeEnginePick("labbox", "/data/sim", { kind: "claude-code" }, storage);
    assert.deepEqual(storedAgentPicks(storage), [{ host: "gpubox", dir: "/srv/paper", choice }]);
    storage.setItem(
      "orbita.remote-engine.v1",
      JSON.stringify({ "not json": choice, [JSON.stringify(["", "/x"])]: choice, [JSON.stringify(["h", ""])]: choice, [JSON.stringify(["h"])]: choice, [JSON.stringify(["h", "/ok"])]: choice }),
    );
    assert.deepEqual(storedAgentPicks(storage), [{ host: "h", dir: "/ok", choice }]);
    assert.deepEqual(storedAgentPicks(null), []);
  });
});

describe("一条 Orbita 会话的思考档跟着这条会话走", () => {
  const gateway = provider("gw", { models: { declared: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-4-6" }] } } as Partial<ProviderDto>);
  const providers = [gateway];
  const levelFor = orbitaLevelFor(providers, []);
  const orbitaPlan = (engine: "orbita" | null) => remotePickerPlan({ providers: pickerProvidersOf(providers), claudeCodeUsable: true, engine });
  const box = { host: "box", dir: "/w" };
  const one = { ...box, sessionId: "11111111-1111-4111-8111-111111111111" };
  const two = { ...box, sessionId: "22222222-2222-4222-8222-222222222222" };
  const sonnet = (thinkingLevel: "low" | "medium" | "high" | "xhigh" | "max"): RemoteEnginePick => ({ kind: "orbita", choice: { providerId: "gw", modelId: "claude-sonnet-5-5", thinkingLevel } });
  const agent = (modelId: string, thinkingLevel?: "xhigh" | "max"): RemoteAgentInfo => ({ provider: { id: "gw", name: "gw" }, modelId, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) });
  const opened = (storage: ReturnType<typeof memory>, target: typeof one, info: RemoteAgentInfo) =>
    effectiveEnginePick({ stored: sessionEnginePick(target.host, target.dir, target.sessionId, storage), plan: orbitaPlan("orbita"), providers, session: { agent: info }, levelFor });

  test("每条会话记下的档最多留 300 条，满了先丢最久没用的；又发过一句的那条算刚用过", () => {
    const storage = memory();
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const send = (n: number) => rememberSent({ ...box, sessionId: id(n) }, sonnet("high"), storage);
    const kept = (n: number) => sessionEnginePick("box", "/w", id(n), storage) !== null;
    for (let n = 0; n < 300; n++) send(n);
    assert.ok(kept(0) && kept(299));
    send(0);
    send(300);
    assert.equal(Object.keys(JSON.parse(storage.getItem("orbita.remote-session-engine.v1") ?? "{}") as object).length, 300);
    assert.ok(kept(0), "written again, so recently used");
    assert.ok(!kept(1), "the least recently used one goes first");
    assert.ok(kept(2) && kept(300));
  });

  test("第一句用什么档发的，发出之后显示的、下一句发的都是它（不落回默认档）", () => {
    const storage = memory();
    rememberPick({ ...one, isNew: true }, sonnet("max"), storage);
    const first = effectiveEnginePick({ stored: storedEnginePick("box", "/w", storage), plan: orbitaPlan(null), providers, session: null, levelFor });
    assert.deepEqual(first, sonnet("max"));
    assert.ok(first !== null);
    rememberSent(one, first, storage);
    assert.deepEqual(opened(storage, one, agent("claude-sonnet-5-5")), sonnet("max"), "after the first message, with a helper that does not record the level");
  });

  test("在已开的会话里换档只算这一条：离开再回来、重启之后（同一份存储重新读）还在；同工作区的新会话与别的会话不受影响", () => {
    const storage = memory();
    rememberPick({ ...one, isNew: true }, sonnet("max"), storage);
    rememberSent(one, sonnet("max"), storage);
    rememberSent(two, sonnet("max"), storage);
    rememberPick({ ...one, isNew: false }, sonnet("low"), storage);
    const restarted = memory();
    restarted.setItem("orbita.remote-session-engine.v1", storage.getItem("orbita.remote-session-engine.v1") ?? "");
    restarted.setItem("orbita.remote-engine.v1", storage.getItem("orbita.remote-engine.v1") ?? "");
    assert.deepEqual(opened(restarted, one, agent("claude-sonnet-5-5")), sonnet("low"));
    assert.deepEqual(opened(restarted, two, agent("claude-sonnet-5-5")), sonnet("max"));
    assert.deepEqual(storedEnginePick("box", "/w", restarted), sonnet("max"), "the workspace's pick for new sessions is untouched");
    assert.deepEqual(effectiveEnginePick({ stored: storedEnginePick("box", "/w", restarted), plan: orbitaPlan(null), providers, session: null, levelFor }), sonnet("max"));
  });

  test("在别的安装上打开（本机什么都没记）：显示上一轮用的档；老助手说不出时是这个型号的默认档，不是 medium", () => {
    const storage = memory();
    assert.deepEqual(opened(storage, one, agent("claude-sonnet-5-5", "xhigh")), sonnet("xhigh"));
    assert.deepEqual(opened(storage, one, agent("claude-sonnet-5-5")), sonnet("high"));
  });

  test("记着的、上一轮的档这个型号不给：显示并发出它的默认档", () => {
    const storage = memory();
    const opus = { providerId: "gw", modelId: "claude-opus-4-6" };
    assert.deepEqual(opened(storage, one, agent("claude-opus-4-6", "xhigh")), { kind: "orbita", choice: { ...opus, thinkingLevel: "high" } });
    rememberSent(one, { kind: "orbita", choice: { ...opus, thinkingLevel: "xhigh" } }, storage);
    assert.deepEqual(opened(storage, one, agent("claude-opus-4-6")), { kind: "orbita", choice: { ...opus, thinkingLevel: "high" } });
    storeEnginePick("box", "/w", { kind: "orbita", choice: { ...opus, thinkingLevel: "xhigh" } }, storage);
    assert.deepEqual(effectiveEnginePick({ stored: storedEnginePick("box", "/w", storage), plan: orbitaPlan(null), providers, session: null, levelFor }), {
      kind: "orbita",
      choice: { ...opus, thinkingLevel: "high" },
    });
  });

  test("Claude Code 的选择、Claude Code 的会话都不进这一份；电脑改名时跟着搬", () => {
    const storage = memory();
    rememberPick({ ...one, isNew: false }, { kind: "claude-code" }, storage);
    rememberSent(one, { kind: "claude-code" }, storage);
    assert.equal(sessionEnginePick("box", "/w", one.sessionId, storage), null);
    rememberSent(one, sonnet("low"), storage);
    renameEngineHosts({ box: "cedar" }, storage);
    assert.deepEqual(sessionEnginePick("cedar", "/w", one.sessionId, storage), sonnet("low"));
    assert.equal(sessionEnginePick("box", "/w", one.sessionId, storage), null);
  });
});
