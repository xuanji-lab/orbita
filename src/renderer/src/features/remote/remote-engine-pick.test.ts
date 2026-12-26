import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ProviderDto } from "@shared/provider";
import { remotePickerPlan } from "../../../../shared/remote-agent.ts";
import { effectiveEnginePick, pickerProvidersOf, storedAgentPicks, storedEnginePick, storeEnginePick, type RemoteEnginePick } from "./remote-engine-pick.ts";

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
    assert.deepEqual(effectiveEnginePick({ stored: null, plan: plan(null), providers: all, session: null }), { kind: "claude-code" });
    const mine: RemoteEnginePick = { kind: "orbita", choice: { providerId: "kestrel", modelId: "kestrel-b", thinkingLevel: "high" } };
    assert.deepEqual(effectiveEnginePick({ stored: mine, plan: plan(null), providers: all, session: null }), mine);
    const gone: RemoteEnginePick = { kind: "orbita", choice: { providerId: "sub", modelId: "sub-a", thinkingLevel: "high" } };
    assert.deepEqual(effectiveEnginePick({ stored: gone, plan: plan(null), providers: all, session: null }), { kind: "claude-code" });
    assert.deepEqual(effectiveEnginePick({ stored: gone, plan: plan(null, false), providers: all, session: null }), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "north-a", thinkingLevel: "high" },
    });
  });

  test("已开的会话引擎定死：Claude Code 的恒为 Claude Code；Orbita 的在我的服务之间换，默认是它自己用的那个", () => {
    const mine: RemoteEnginePick = { kind: "orbita", choice: { providerId: "kestrel", modelId: "kestrel-a", thinkingLevel: "low" } };
    assert.deepEqual(effectiveEnginePick({ stored: mine, plan: plan("claude-code"), providers: all, session: { agent: null } }), { kind: "claude-code" });
    const agent = { provider: { id: "north", name: "north" }, modelId: "north-b" };
    assert.deepEqual(effectiveEnginePick({ stored: { kind: "claude-code" }, plan: plan("orbita"), providers: all, session: { agent } }), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "north-b", thinkingLevel: "medium" },
    });
    assert.deepEqual(effectiveEnginePick({ stored: mine, plan: plan("orbita"), providers: all, session: { agent } }), mine);
    assert.equal(effectiveEnginePick({ stored: null, plan: remotePickerPlan({ providers: [], claudeCodeUsable: true, engine: "orbita" }), providers: [], session: { agent } }), null);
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
