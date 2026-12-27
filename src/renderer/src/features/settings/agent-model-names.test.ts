import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { BuiltinProvider } from "@shared/agent-ipc";
import { modelDisplayName } from "../../../../shared/model-defaults.ts";
import type { RemoteEffort } from "../../../../shared/remote-sessions.ts";
import type { MenuItem } from "../../shell/Menu";
import { filterMenuItems } from "../../shell/menu-items.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { choiceArgs } from "../remote/remote-choice.ts";
import { agentDefaultTarget, agentModelLook, matchAgentModel, newestOfFamily, orbitaKnownModelIds } from "./agent-model-names.ts";
import { agentChoiceInEffect, agentModelsFrom, agentRows, agentRowText, agentTriggerParts, type AgentModel } from "./picker-card-model.ts";

const catalog: BuiltinProvider[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.example.invalid",
    api: "anthropic-messages",
    models: [
      { id: "claude-opus-5", name: "Claude Opus 5" },
      { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
      { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" },
    ],
  } as BuiltinProvider,
];
const known = orbitaKnownModelIds(catalog);

const reported: AgentModel[] = agentModelsFrom([
  { id: "default", name: "Default (recommended)", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: true, resolves: "claude-opus-5-5" },
  { id: "claude-opus-4-6", name: "claude-opus-4-6", levels: ["low", "medium", "high", "max"], isDefault: false },
  { id: "claude-sonnet-5-5-20261120", name: "Sonnet 5.5 (Nov)", levels: ["low", "medium", "high"], isDefault: false },
  { id: "sonnet[1m]", name: "Sonnet (1M context)", levels: ["low", "medium", "high"], isDefault: false },
  { id: "fable", name: "Fable", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: false },
  { id: "opus", name: "Opus", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: false },
  { id: "sonnet", name: "Sonnet", levels: ["low", "medium", "high"], isDefault: false },
  { id: "haiku", name: "Haiku", levels: [], isDefault: false },
  { id: "kestrel-large", name: "Kestrel Large", levels: ["low", "high"], isDefault: false },
]);

const words = (t: typeof zh | typeof en) => ({ defaultLabel: t.picker.agentDefault, defaultSub: t.picker.agentDefaultSub, defaultNamed: t.picker.agentDefaultNamed });
const textOf = (model: AgentModel, t: typeof zh | typeof en = zh) =>
  agentRowText({
    agentName: "Claude Code",
    model,
    look: (row) => agentModelLook("claude-code", row, catalog, known),
    defaultTarget: (resolves) => agentDefaultTarget("claude-code", resolves, catalog, known),
    words: words(t),
  });
const rowOf = (id: string | null): AgentModel => {
  const row = reported.find((model) => model.id === id);
  assert.ok(row !== undefined, String(id));
  return row;
};

describe("命令行智能体的模型对上 Orbita 认得的型号", () => {
  test("具体 id：原样对上", () => {
    assert.deepEqual(matchAgentModel("claude-code", "claude-opus-4-6", known), { modelId: "claude-opus-4-6", variant: null, via: "id" });
    assert.deepEqual(matchAgentModel("claude-code", "claude-haiku-4-5-20251001", known), { modelId: "claude-haiku-4-5-20251001", variant: null, via: "id" }, "a dated id Orbita itself knows stays itself");
  });

  test("带快照日期的 id：去掉日期再对", () => {
    assert.deepEqual(matchAgentModel("claude-code", "claude-sonnet-5-5-20261120", known), { modelId: "claude-sonnet-5-5", variant: null, via: "dated" });
    assert.equal(matchAgentModel("claude-code", "claude-sonnet-9-9-20261120", known), null);
  });

  test("[1m] 这类方括号：摘下来对，再原样带回", () => {
    assert.deepEqual(matchAgentModel("claude-code", "claude-opus-4-6[1m]", known), { modelId: "claude-opus-4-6", variant: "[1m]", via: "id" });
    assert.deepEqual(matchAgentModel("claude-code", "sonnet[1m]", known), { modelId: "claude-sonnet-5-5", variant: "[1m]", via: "alias" });
  });

  test("四个别名：认成 Orbita 认得的那一家族里最新的", () => {
    assert.equal(matchAgentModel("claude-code", "fable", known)?.modelId, "claude-fable-5-2");
    assert.equal(matchAgentModel("claude-code", "opus", known)?.modelId, "claude-opus-5-5");
    assert.equal(matchAgentModel("claude-code", "sonnet", known)?.modelId, "claude-sonnet-5-5");
    assert.equal(matchAgentModel("claude-code", "haiku", known)?.modelId, "claude-haiku-5-5");
    assert.equal(newestOfFamily("claude-opus-", ["claude-opus-4-8", "claude-opus-5", "claude-opus-4-10", "claude-opus-5-5-20261101"]), "claude-opus-5");
    assert.equal(newestOfFamily("claude-opus-", ["claude-opus-4-8", "claude-opus-4-10"]), "claude-opus-4-10", "numbers, not strings");
    assert.equal(newestOfFamily("claude-opus-", []), null);
  });

  test("认不得的、不是别名的、没有写法表的智能体：null", () => {
    assert.equal(matchAgentModel("claude-code", "kestrel-large", known), null);
    assert.equal(matchAgentModel("claude-code", "opusplan", known), null);
    assert.equal(matchAgentModel("claude-code", "default", known), null);
    assert.equal(matchAgentModel("codex", "opus", known), null, "the alias table belongs to Claude Code only");
  });
});

describe("卡片里一行的样子", () => {
  test("认得的：Orbita 的显示名与头像（与 Orbita 自己那一栏同一个型号一样），副行仍是发出去的 id 或别名", () => {
    const opus = textOf(rowOf("opus"));
    assert.equal(opus.label, modelDisplayName(catalog, "claude-opus-5-5"));
    assert.equal(opus.label, "Claude Opus 5.5");
    assert.equal(opus.avatarModelId, "claude-opus-5-5");
    assert.equal(opus.subLabel, "opus");
    assert.equal(opus.subIsId, true);
    assert.equal(textOf(rowOf("claude-opus-4-6")).label, "Claude Opus 4.6");
    assert.equal(textOf(rowOf("claude-sonnet-5-5-20261120")).label, "Claude Sonnet 5.5");
    assert.equal(textOf(rowOf("claude-sonnet-5-5-20261120")).subLabel, "claude-sonnet-5-5-20261120");
  });

  test("[1m]：名字里留着它，照智能体自己的说法；它没说就照方括号", () => {
    assert.equal(textOf(rowOf("sonnet[1m]")).label, "Claude Sonnet 5.5 (1M context)");
    assert.equal(textOf(rowOf("sonnet[1m]")).avatarModelId, "claude-sonnet-5-5");
    assert.equal(agentModelLook("claude-code", { id: "opus[1m]", label: "opus[1m]" }, catalog, known).name, "Claude Opus 5.5 [1m]");
  });

  test("认不得的：照它自己的名字，厂商标（头像不按型号取）", () => {
    const unknown = textOf(rowOf("kestrel-large"));
    assert.equal(unknown.label, "Kestrel Large");
    assert.equal(unknown.avatarModelId, null);
    assert.equal(unknown.subLabel, "kestrel-large");
    const legacy = agentRows(reported, "opusplan").at(-1);
    assert.ok(legacy !== undefined);
    assert.equal(textOf(legacy).label, "opusplan");
  });

  test("「默认」排第一、用厂商标；智能体说了指向哪个时副行用 Orbita 的名字说，没说照旧", () => {
    assert.equal(reported[0]?.id, null);
    const named = textOf(rowOf(null));
    assert.equal(named.label, "默认");
    assert.equal(named.avatarModelId, null);
    assert.equal(named.subLabel, zh.picker.agentDefaultNamed("Claude Code", "Claude Opus 5.5"));
    assert.equal(textOf(rowOf(null), en).subLabel, "Follows Claude Code's settings · now Claude Opus 5.5");
    const silent = textOf({ id: null, label: "", levels: [] });
    assert.equal(silent.subLabel, zh.picker.agentDefaultSub("Claude Code"));
    assert.equal(agentDefaultTarget("claude-code", "kestrel-large", catalog, known), "kestrel-large", "an unknown target is said as the agent says it");
    assert.equal(agentDefaultTarget("claude-code", "sonnet", catalog, known), "Claude Sonnet 5.5");
  });

  test("搜索：按 Orbita 的名字、按 id、按别名、按智能体自己的名字都找得到", () => {
    const items: MenuItem[] = reported.map((model) => {
      const text = textOf(model);
      return { id: model.id ?? "default", label: text.label, searchText: text.searchText };
    });
    const found = (query: string) => filterMenuItems(items, query.toLowerCase()).map((item) => item.id);
    assert.deepEqual(found("Claude Opus 5.5"), ["default", "opus"], "the default row says it points there too");
    assert.ok(found("claude sonnet 5.5").includes("sonnet"));
    assert.ok(found("claude sonnet 5.5").includes("sonnet[1m]"));
    assert.ok(found("opus").includes("opus"));
    assert.ok(found("opus").includes("claude-opus-4-6"));
    assert.deepEqual(found("haiku"), ["haiku"]);
    assert.deepEqual(found("sonnet[1m]"), ["sonnet[1m]"]);
    assert.deepEqual(found("20261120"), ["claude-sonnet-5-5-20261120"]);
    assert.deepEqual(found("Kestrel Large"), ["kestrel-large"]);
  });
});

describe("触发键与发出去的", () => {
  const nameOf = (row: AgentModel): string => textOf(row).label;
  const levelName = (effort: RemoteEffort): string => zh.thinkingLevel(effort, null);
  const trigger = (choice: { model: string | null; effort: RemoteEffort | null }) => {
    const now = agentChoiceInEffect(choice, reported);
    return { parts: agentTriggerParts({ agentName: "Claude Code", ...now, models: reported, nameOf, levelName }), sent: choiceArgs(now) };
  };

  test("触发键写的名字与那一行一样；发出去的仍是它报来的 id 或别名", () => {
    const { parts, sent } = trigger({ model: "opus", effort: "max" });
    assert.equal(parts.model, "Claude Opus 5.5");
    assert.deepEqual(sent, { model: "opus", effort: "max" });
    assert.equal(trigger({ model: "sonnet[1m]", effort: null }).parts.model, "Claude Sonnet 5.5 (1M context)");
    assert.deepEqual(trigger({ model: "sonnet[1m]", effort: null }).sent, { model: "sonnet[1m]" });
    assert.equal(trigger({ model: "kestrel-large", effort: null }).parts.model, "Kestrel Large");
    assert.equal(trigger({ model: null, effort: null }).parts.model, null);
  });

  test("Claude Code 跑：触发键上写的档就是发出去的档；模型不给的档两边都没有", () => {
    const cases: { model: string | null; effort: RemoteEffort | null }[] = [
      { model: null, effort: null },
      { model: null, effort: "high" },
      { model: "opus", effort: "max" },
      { model: "sonnet", effort: "max" },
      { model: "haiku", effort: "high" },
      { model: "kestrel-large", effort: "medium" },
      { model: "opusplan", effort: "xhigh" },
    ];
    for (const choice of cases) {
      const { parts, sent } = trigger(choice);
      assert.equal(parts.level, sent.effort === undefined ? null : levelName(sent.effort), JSON.stringify(choice));
      assert.equal(sent.model ?? null, choice.model, "the model sent is the one reported");
    }
    assert.equal(trigger({ model: "haiku", effort: "high" }).sent.effort, undefined);
    assert.equal(trigger({ model: "sonnet", effort: "max" }).sent.effort, undefined);
    assert.equal(trigger({ model: "opus", effort: "max" }).sent.effort, "max");
  });

  test("不分档的模型，触发键上不写档，哪怕传进来的选择还带着一个档", () => {
    const parts = agentTriggerParts({ agentName: "Claude Code", model: "haiku", effort: "high", models: reported, nameOf, levelName });
    assert.equal(parts.level, null);
    assert.equal(agentTriggerParts({ agentName: "Claude Code", model: "opus", effort: "high", models: reported, nameOf, levelName }).level, levelName("high"));
  });
});
