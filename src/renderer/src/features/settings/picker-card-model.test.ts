import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "../../../../shared/thinking.ts";
import {
  AGENT_FALLBACK_MODELS,
  agentChoiceAtOpening,
  agentEffortFor,
  agentEntryOf,
  agentLineView,
  agentModelsFrom,
  inUseVersionOf,
  updateFinished,
  agentLevelIds,
  agentLevelsOf,
  agentRows,
  cardColumns,
  cardWidth,
  choiceOnRunner,
  DEFAULT_LEVEL,
  LEGACY_AGENT_MODELS,
  levelForModel,
  listHeight,
  MAX_RUNNERS,
  mergeLateList,
  orbitaLevelIds,
  type OrbitaOffer,
  PICKER_SIZES,
  runnerEntries,
  runnerNote,
  searchOwner,
  searchPickRunner,
  stripShape,
  stripShowsLabel,
  TRIGGER_NAME_FLOOR,
  triggerFit,
  triggerParts,
  triggerText,
  wishAfter,
} from "./picker-card-model.ts";
import { renameRunnerMemoryHosts, runnerMemoryOf, setRunnerMemory } from "../remote/runner-memory.ts";
import { agentUpdateLabels, agentUpdateWords } from "../remote/agent-update-words.ts";
import { FALLBACK_CLAUDE_MODELS } from "../../../../shared/remote-cli-agents.ts";
import type { ChoiceStorage } from "../remote/remote-choice.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

describe("卡片几栏、多宽", () => {
  test("本机与发过第一句的会话：480；第一句之前的互联会话：629（加 140 一栏与 4/1/4）", () => {
    const local = cardColumns({ linkedUnsent: false, runner: "orbita", entries: 1 });
    assert.deepEqual(local, { runners: false, rail: true });
    assert.equal(cardWidth(local), 480);
    const linked = cardColumns({ linkedUnsent: true, runner: "claude-code", entries: 2 });
    assert.deepEqual(linked, { runners: true, rail: false });
    assert.equal(cardWidth(linked), 629);
    const sent = cardColumns({ linkedUnsent: false, runner: "claude-code", entries: 2 });
    assert.deepEqual(sent, { runners: false, rail: false });
    assert.equal(cardWidth(sent), 480);
  });
  test("只有一个可列的跑的人：不出那一栏", () => {
    assert.equal(cardColumns({ linkedUnsent: true, runner: "orbita", entries: 1 }).runners, false);
  });
  test("高 419：外框 10 + 搜索 33 + 六行清单 298 + 跑的人一行 41 + 档条 37", () => {
    assert.equal(PICKER_SIZES.rows, 6);
    assert.equal(listHeight(PICKER_SIZES.rows, 48, PICKER_SIZES.rowGap), 298);
    assert.equal(PICKER_SIZES.chrome + 33 + listHeight(6, 48, 2) + 41 + 37, 419);
    assert.equal(listHeight(PICKER_SIZES.minRows, 48, 2), 148);
    assert.equal(listHeight(1, 48, 2), 48);
    assert.equal(listHeight(0, 48, 2), 0);
  });
});

describe("跑的人一栏", () => {
  test("Orbita 在最前；确知没装的不列；不知道的列着；最多五个", () => {
    const entries = runnerEntries({
      orbita: null,
      agents: [
        { id: "claude-code", installed: null, block: null },
        { id: "codex", installed: false, block: null },
        { id: "kimi", installed: true, block: "signed-out" },
      ],
    });
    assert.deepEqual(entries, [
      { id: "orbita", block: null },
      { id: "claude-code", block: null },
      { id: "kimi", block: "signed-out" },
    ]);
    const many = runnerEntries({
      orbita: "no-service",
      agents: (["claude-code", "codex", "kimi", "antigravity", "claude-code"] as const).map((id) => ({ id, installed: true, block: null })),
    });
    assert.equal(many.length, MAX_RUNNERS);
    assert.deepEqual(many[0], { id: "orbita", block: "no-service" });
  });
});

describe("命令行智能体的模型", () => {
  test("备用清单：默认、Fable、Opus、Sonnet、Haiku；Haiku 不分档，其余五档", () => {
    assert.deepEqual(
      AGENT_FALLBACK_MODELS.map((model) => model.id),
      [null, "fable", "opus", "sonnet", "haiku"],
    );
    for (const model of AGENT_FALLBACK_MODELS) assert.deepEqual([...model.levels], model.id === "haiku" ? [] : [...EFFORTS]);
    for (const legacy of ["best", "opusplan", "opus[1m]", "sonnet[1m]"]) {
      assert.equal(AGENT_FALLBACK_MODELS.some((model) => model.id === legacy), false);
      assert.ok(LEGACY_AGENT_MODELS.includes(legacy));
    }
  });
  test("存着的旧别名不在清单里：选中时列成最后一行，档同默认；没选中不列", () => {
    const rows = agentRows(AGENT_FALLBACK_MODELS, "opusplan");
    assert.equal(rows.length, AGENT_FALLBACK_MODELS.length + 1);
    assert.deepEqual(rows.at(-1), { id: "opusplan", label: "opusplan", levels: EFFORTS });
    assert.equal(agentRows(AGENT_FALLBACK_MODELS, "opus").length, AGENT_FALLBACK_MODELS.length);
    assert.equal(agentRows(AGENT_FALLBACK_MODELS, null).length, AGENT_FALLBACK_MODELS.length);
  });
  test("晚到的清单按 id 合并：已有的不挪位、新的接在后面、开着时什么都不删", () => {
    const shown = AGENT_FALLBACK_MODELS;
    const incoming = [
      { id: "sonnet", label: "Sonnet 5", levels: ["low", "high"] as const },
      { id: "new-one", label: "New", levels: [] },
      { id: null, label: "", levels: EFFORTS },
    ];
    const merged = mergeLateList(shown, incoming);
    assert.deepEqual(
      merged.map((model) => model.id),
      [null, "fable", "opus", "sonnet", "haiku", "new-one"],
    );
    assert.equal(merged[3]?.label, "Sonnet 5", "对上的行换成新数据");
    assert.equal(merged[1]?.label, "Fable", "新清单里没有的也不删");
  });
  test("下次打开时选中的模型不在了：回默认、说一次；旧别名照留", () => {
    const list = AGENT_FALLBACK_MODELS.filter((model) => model.id !== "fable");
    assert.deepEqual(agentChoiceAtOpening("fable", list), { model: null, gone: true });
    assert.deepEqual(agentChoiceAtOpening("opus", list), { model: "opus", gone: false });
    assert.deepEqual(agentChoiceAtOpening("best", list), { model: "best", gone: false });
    assert.deepEqual(agentChoiceAtOpening(null, list), { model: null, gone: false });
  });
  test("档条：分档的前面加「默认」；不分档的空", () => {
    assert.deepEqual(agentLevelIds(EFFORTS), [DEFAULT_LEVEL, ...EFFORTS]);
    assert.deepEqual(agentLevelIds([]), []);
    assert.deepEqual([...agentLevelsOf("haiku", AGENT_FALLBACK_MODELS)], []);
    assert.deepEqual([...agentLevelsOf(null, AGENT_FALLBACK_MODELS)], [...EFFORTS]);
  });
});

describe("点一个跑的人带回什么", () => {
  const offered = new Set(["north:a", "north:b", "south:c"]);
  const levelCalls: [string, string, ThinkingLevel | null][] = [];
  const orbita = (over: Partial<OrbitaOffer> = {}): OrbitaOffer => ({
    offered: (providerId, modelId) => offered.has(`${providerId}:${modelId}`),
    newSession: { providerId: "north", modelId: "b" },
    first: { providerId: "north", modelId: "a" },
    levelFor: (providerId, modelId, wish) => {
      levelCalls.push([providerId, modelId, wish]);
      return wish ?? "medium";
    },
    ...over,
  });
  const input = (over: Partial<OrbitaOffer> = {}) => ({ agentModels: AGENT_FALLBACK_MODELS, orbita: orbita(over) });

  test("命令行智能体：记着的模型与档；没记过是默认", () => {
    assert.deepEqual(choiceOnRunner("claude-code", { kind: "agent", model: "opus", effort: "high" }, input()), { kind: "agent", model: "opus", effort: "high", gone: false });
    assert.deepEqual(choiceOnRunner("claude-code", null, input()), { kind: "agent", model: null, effort: null, gone: false });
  });
  test("命令行智能体：记着的模型没了 → 默认并说一次；记着的档这个模型没有 → 默认档", () => {
    assert.deepEqual(
      choiceOnRunner("claude-code", { kind: "agent", model: "gone-model", effort: "max" }, input()),
      { kind: "agent", model: null, effort: "max", gone: true },
    );
    assert.deepEqual(choiceOnRunner("claude-code", { kind: "agent", model: "haiku", effort: "high" }, input()), { kind: "agent", model: "haiku", effort: null, gone: false });
  });
  test("Orbita：记着的还在就用它，档按它的模型重新落", () => {
    const got = choiceOnRunner("orbita", { kind: "orbita", choice: { providerId: "south", modelId: "c", thinkingLevel: "high" } }, input());
    assert.deepEqual(got, { kind: "orbita", choice: { providerId: "south", modelId: "c", thinkingLevel: "high" }, gone: false });
  });
  test("Orbita：没记过 → 新会话会用的那个；它不能在那台跑 → 第一个能跑的", () => {
    assert.deepEqual(choiceOnRunner("orbita", null, input()), { kind: "orbita", choice: { providerId: "north", modelId: "b", thinkingLevel: "medium" }, gone: false });
    assert.deepEqual(choiceOnRunner("orbita", null, input({ newSession: { providerId: "west", modelId: "z" } })), {
      kind: "orbita",
      choice: { providerId: "north", modelId: "a", thinkingLevel: "medium" },
      gone: false,
    });
  });
  test("Orbita：记着的没了 → 同样的退路，并说一次，档按记着的那档去落", () => {
    const got = choiceOnRunner("orbita", { kind: "orbita", choice: { providerId: "west", modelId: "z", thinkingLevel: "low" } }, input());
    assert.deepEqual(got, { kind: "orbita", choice: { providerId: "north", modelId: "b", thinkingLevel: "low" }, gone: true });
  });
  test("Orbita：一个能跑的都没有 → 不选", () => {
    assert.deepEqual(choiceOnRunner("orbita", null, input({ newSession: null, first: null })), { kind: "orbita", choice: null, gone: false });
  });
  test("别的跑的人记着的不算", () => {
    assert.deepEqual(choiceOnRunner("claude-code", { kind: "orbita", choice: { providerId: "north", modelId: "a", thinkingLevel: "high" } }, input()), {
      kind: "agent",
      model: null,
      effort: null,
      gone: false,
    });
  });
});

describe("想要的思考档跟着模型走", () => {
  test("模型给这一档就用；不给就退它自己的", () => {
    assert.equal(levelForModel("high", ["low", "high"], () => "low"), "high");
    assert.equal(levelForModel("max", ["low", "high"], () => "low"), "low");
  });
  test("想要 max：换到没有 max 的模型显示实际的档，换回有 max 的模型 max 回来", () => {
    let wish = wishAfter(null, "max");
    const levelsA: ThinkingLevel[] = ["low", "medium", "max"];
    const levelsB: ThinkingLevel[] = ["low", "medium"];
    const onB = levelForModel(wish.wish, levelsB, () => "medium");
    assert.equal(onB, "medium");
    wish = { wish: wish.wish, shown: onB };
    wish = wishAfter(wish, onB);
    assert.equal(wish.wish, "max", "会话报回的档就是卡片落的那档：想要的不变");
    assert.equal(levelForModel(wish.wish, levelsA, () => "low"), "max");
  });
  test("外面改了档（不是卡片落的那档）：想要的换成外面的", () => {
    const wish = wishAfter({ wish: "max", shown: "medium" }, "low");
    assert.deepEqual(wish, { wish: "low", shown: "low" });
  });
  test("落到命令行智能体：不分档不传；没有这一档用默认", () => {
    assert.equal(agentEffortFor("high", EFFORTS), "high");
    assert.equal(agentEffortFor("minimal", EFFORTS), null);
    assert.equal(agentEffortFor(DEFAULT_LEVEL, EFFORTS), null);
    assert.equal(agentEffortFor("high", []), null);
  });
  test("想要的档这个模型不给：不传；给的照传", () => {
    assert.equal(agentEffortFor("max", ["low", "medium", "high"]), null);
    assert.equal(agentEffortFor("xhigh", ["low", "medium", "high"]), null);
    assert.equal(agentEffortFor("medium", ["low", "medium", "high"]), "medium");
    assert.equal(agentEffortFor("max", ["low", "medium", "high", "xhigh", "max"]), "max");
  });
  test("我的服务的档条：不知道就全列；只能关的算不分档", () => {
    assert.equal(orbitaLevelIds(null).length, 7);
    assert.deepEqual(orbitaLevelIds(["off"]), []);
    assert.deepEqual(orbitaLevelIds(["off", "high"]), ["off", "high"]);
  });
  test("档条形状：不分档一句话、一档写名字、多档才分段", () => {
    assert.deepEqual(stripShape([]), { kind: "none" });
    assert.deepEqual(stripShape(["max"]), { kind: "one", level: "max" });
    assert.deepEqual(stripShape(["low", "high"]), { kind: "segments", levels: ["low", "high"] });
  });
  test("放不下时丢标签不丢分段", () => {
    assert.equal(stripShowsLabel({ width: 470, label: 76, segments: 380 }), true);
    assert.equal(stripShowsLabel({ width: 470, label: 76, segments: 400 }), false);
  });
  test("字：不分档那一句、标签、默认", () => {
    assert.equal(zh.picker.noLevels, "这个模型不分思考强度");
    assert.equal(zh.picker.thinking, "思考");
    assert.equal(zh.picker.runnersFoot, "发出第一条后不能换");
    assert.equal(zh.picker.agentDefaultSub("Claude Code"), "跟随 Claude Code 的设置");
    for (const words of [zh, en]) assert.equal(typeof words.picker.levelDefault, "string");
  });
});

describe("触发键", () => {
  test("本机 / Orbita：模型 · 档；命令行智能体：它的名字 · 模型 · 档；「默认」从不出现", () => {
    assert.equal(triggerText(triggerParts({ agentName: null, modelName: "North A", levelName: "High" }), true), "North A · High");
    assert.equal(triggerText(triggerParts({ agentName: "Claude Code", modelName: "Opus", levelName: "Max" }), true), "Claude Code · Opus · Max");
    assert.equal(triggerText(triggerParts({ agentName: "Claude Code", modelName: null, levelName: null }), true), "Claude Code");
    assert.equal(triggerText(triggerParts({ agentName: null, modelName: "North A", levelName: "High" }), false), "North A");
  });
  test("名字要被截到不足八个字之前档先让位；只在底栏变宽时放回来", () => {
    const base = { hidden: false, at: 0 };
    const roomy = { bar: 400, truncated: false, name: 20, floor: TRIGGER_NAME_FLOOR, hasModel: true, overflow: false };
    assert.deepEqual(triggerFit(base, roomy), base);
    assert.deepEqual(triggerFit(base, { ...roomy, truncated: true, name: 12 }), base, "截了但还有八个字以上：档留着");
    const hidden = triggerFit(base, { ...roomy, bar: 200, truncated: true, name: 7 });
    assert.deepEqual(hidden, { hidden: true, at: 200 });
    assert.deepEqual(triggerFit(hidden, { ...roomy, bar: 200 }), hidden, "同样宽：不来回跳");
    assert.deepEqual(triggerFit(hidden, { ...roomy, bar: 201 }), { hidden: false, at: 0 });
    assert.deepEqual(triggerFit(base, { ...roomy, hasModel: false, overflow: true, bar: 150 }), { hidden: true, at: 150 });
  });
});

describe("搜索与跑的人那一行", () => {
  test("第二行写谁的：Claude Code / Orbita · 服务商", () => {
    assert.equal(searchOwner("claude-code", { agentName: "Claude Code", provider: null }), "Claude Code");
    assert.equal(searchOwner("orbita", { agentName: "Claude Code", provider: "North" }), "Orbita · North");
    assert.equal(searchPickRunner({ runner: "claude-code", model: "opus" }), "claude-code");
    assert.equal(searchPickRunner({ runner: "orbita", providerId: "n", modelId: "a" }), "orbita");
  });
  test("至多一句：模型没了最先；其余几句只在 Orbita 跑时说", () => {
    const quiet = { runner: "orbita" as const, gone: false, withheld: false, closed: null, locked: false };
    assert.equal(runnerNote(quiet), null);
    assert.deepEqual(runnerNote({ ...quiet, gone: true, withheld: true, closed: 3, locked: true }), { kind: "gone" });
    assert.deepEqual(runnerNote({ ...quiet, withheld: true, closed: 3, locked: true }), { kind: "withheld" });
    assert.deepEqual(runnerNote({ ...quiet, closed: 3, locked: true }), { kind: "closed", models: 3 });
    assert.deepEqual(runnerNote({ ...quiet, locked: true }), { kind: "locked" });
    assert.equal(runnerNote({ ...quiet, runner: "claude-code", withheld: true, closed: 3, locked: true }), null);
    assert.deepEqual(runnerNote({ ...quiet, runner: "claude-code", gone: true }), { kind: "gone" });
  });
});

describe("按电脑 + 跑的人记的模型与档", () => {
  const memoryStorage = (): ChoiceStorage & { raw: () => string | null } => {
    let value: string | null = null;
    return {
      getItem: () => value,
      setItem: (_key, next) => {
        value = next;
      },
      raw: () => value,
    };
  };
  test("写了读得回，两台电脑、两个跑的人互不相干", () => {
    const storage = memoryStorage();
    setRunnerMemory("gpubox", "claude-code", { kind: "agent", model: "opus", effort: "high" }, storage);
    setRunnerMemory("gpubox", "orbita", { kind: "orbita", choice: { providerId: "north", modelId: "a", thinkingLevel: "low" } }, storage);
    setRunnerMemory("labbox", "claude-code", { kind: "agent", model: null, effort: null }, storage);
    assert.deepEqual(runnerMemoryOf("gpubox", "claude-code", storage), { kind: "agent", model: "opus", effort: "high" });
    assert.deepEqual(runnerMemoryOf("gpubox", "orbita", storage), { kind: "orbita", choice: { providerId: "north", modelId: "a", thinkingLevel: "low" } });
    assert.deepEqual(runnerMemoryOf("labbox", "claude-code", storage), { kind: "agent", model: null, effort: null });
    assert.equal(runnerMemoryOf("labbox", "orbita", storage), null);
  });
  test("坏值当没记过；坏的档丢掉", () => {
    const storage = memoryStorage();
    storage.setItem("x", JSON.stringify({ [JSON.stringify(["gpubox", "orbita"])]: { providerId: 3 }, [JSON.stringify(["gpubox", "claude-code"])]: { model: "opus", effort: "huge" } }));
    assert.equal(runnerMemoryOf("gpubox", "orbita", storage), null);
    assert.deepEqual(runnerMemoryOf("gpubox", "claude-code", storage), { kind: "agent", model: "opus", effort: null });
    storage.setItem("x", "not json");
    assert.equal(runnerMemoryOf("gpubox", "orbita", storage), null);
  });
  test("电脑改名：记着的跟到新名字下", () => {
    const storage = memoryStorage();
    setRunnerMemory("old", "claude-code", { kind: "agent", model: "sonnet", effort: "low" }, storage);
    renameRunnerMemoryHosts({ old: "new" }, storage);
    assert.deepEqual(runnerMemoryOf("new", "claude-code", storage), { kind: "agent", model: "sonnet", effort: "low" });
    assert.equal(runnerMemoryOf("old", "claude-code", storage), null);
  });
  test("记过一百对以上只留最近的一百对：最早的先丢，最新的读得回", () => {
    const storage = memoryStorage();
    for (let index = 0; index < 105; index++) setRunnerMemory(`pc-${String(index)}`, "claude-code", { kind: "agent", model: "opus", effort: "low" }, storage);
    const kept = Object.keys(JSON.parse(storage.raw() ?? "{}") as Record<string, unknown>);
    assert.equal(kept.length, 100);
    for (let index = 0; index < 5; index++) assert.equal(runnerMemoryOf(`pc-${String(index)}`, "claude-code", storage), null);
    assert.deepEqual(runnerMemoryOf("pc-5", "claude-code", storage), { kind: "agent", model: "opus", effort: "low" });
    assert.deepEqual(runnerMemoryOf("pc-104", "claude-code", storage), { kind: "agent", model: "opus", effort: "low" });
  });
});

describe("去设置的那一步", () => {
  test("导航只在一处：Orbita 去模型服务，命令行智能体经 openComputerAgents 去那台电脑卡上的「智能体」", () => {
    const linked = readFileSync(new URL("../remote/LinkedPicker.tsx", import.meta.url), "utf8");
    const fn = linked.slice(linked.indexOf("export function openRunnerFix("));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    assert.match(body, /runner === "orbita"/);
    assert.match(body, /openComputerAgents\(computerId\)/);
    assert.equal((linked.match(/openComputerAgents\(/g) ?? []).length, 1);
  });
});

describe("第二阶段：智能体自己报的表、版本与更新", () => {
  test("报来的表：isDefault 那一项是「默认」（不传 --model），其余按 id；没有默认项时补在最前", () => {
    const rows = agentModelsFrom([
      { id: "default", name: "Default (recommended)", levels: ["low", "high"], isDefault: true },
      { id: "sonnet[1m]", name: "Sonnet (1M context)", levels: ["low"], isDefault: false },
    ]);
    assert.deepEqual(rows, [
      { id: null, label: "", levels: ["low", "high"] },
      { id: "sonnet[1m]", label: "Sonnet (1M context)", levels: ["low"] },
    ]);
    const noDefault = agentModelsFrom([{ id: "opus", name: "Opus", levels: [], isDefault: false }]);
    assert.equal(noDefault[0]?.id, null);
    assert.deepEqual(noDefault.map((row) => row.id), [null, "opus"]);
    assert.deepEqual(AGENT_FALLBACK_MODELS, agentModelsFrom(FALLBACK_CLAUDE_MODELS));
  });
  test("晚到的报来的表按 id 并进来：备用表的行不挪，新的接在后面", () => {
    const late = agentModelsFrom([
      { id: "default", name: "Default", levels: [...EFFORTS], isDefault: true },
      { id: "opus", name: "Opus", levels: [...EFFORTS], isDefault: false },
      { id: "sonnet[1m]", name: "Sonnet (1M context)", levels: ["low"], isDefault: false },
    ]);
    assert.deepEqual(
      mergeLateList(AGENT_FALLBACK_MODELS, late).map((row) => row.id),
      [null, "fable", "opus", "sonnet", "haiku", "sonnet[1m]"],
    );
  });
  test("跑的人一栏里的命令行智能体：没探过照旧列着；确知没登录 = 未登录；装了但那边跑不了 = 用不了；没装不列", () => {
    assert.deepEqual(agentEntryOf(null, true), { installed: null, block: null });
    assert.deepEqual(agentEntryOf({ installed: true, signedIn: false }, false), { installed: true, block: "signed-out" });
    assert.deepEqual(agentEntryOf({ installed: true, signedIn: null }, false), { installed: true, block: "unavailable" });
    assert.deepEqual(agentEntryOf({ installed: true, signedIn: true }, true), { installed: true, block: null });
    assert.deepEqual(agentEntryOf({ installed: true, signedIn: null }, true), { installed: true, block: null });
    const absent = agentEntryOf({ installed: false, signedIn: null }, false);
    assert.equal(runnerEntries({ orbita: null, agents: [{ id: "claude-code", ...absent }] }).length, 1);
  });
  test("在用那份的版本：按路径对；不知道路径取这个智能体的第一条", () => {
    const versions = [
      { agent: "claude-code", path: "/a/claude", version: "2.1.5" },
      { agent: "claude-code", path: "/b/claude", version: "1.0.88" },
      { agent: "codex", path: "/a/codex", version: "0.46.0" },
    ];
    assert.equal(inUseVersionOf(versions, "claude-code", "/b/claude"), "1.0.88");
    assert.equal(inUseVersionOf(versions, "claude-code", null), "2.1.5");
    assert.equal(inUseVersionOf(versions, "kimi", null), null);
  });
  test("跑完的才要说看过了", () => {
    assert.equal(updateFinished({ state: "updated" }), true);
    assert.equal(updateFinished({ state: "current" }), true);
    assert.equal(updateFinished({ state: "failed" }), true);
    assert.equal(updateFinished({ state: "running" }), false);
    assert.equal(updateFinished({ state: "idle" }), false);
  });

  const line = (words: ReturnType<typeof agentUpdateWords>, version: string | null = "2.1.354", note: string | null = null) =>
    agentLineView({ name: "Claude Code", version, note, words, separator: " · " });
  const w = (state: Parameters<typeof agentUpdateWords>[0]["state"], extra: { refusal?: Parameters<typeof agentUpdateWords>[0]["refusal"]; busy?: boolean } = {}) =>
    agentUpdateWords({ agent: "claude-code", state, refusal: extra.refusal ?? null, busy: extra.busy ?? false }, zh);

  test("跑的人那一行：idle 写名字 + 版本，键「更新」；版本不知道只写名字", () => {
    assert.deepEqual(line(w({ state: "idle" })), { fact: "Claude Code 2.1.354", raw: false, button: { label: "更新", enabled: true } });
    assert.equal(line(w({ state: "idle" }), null).fact, "Claude Code");
  });
  test("有会话在跑：键按不下，那一句顶替版本", () => {
    assert.deepEqual(line(w({ state: "idle" }, { busy: true })), { fact: "有会话在跑，跑完再更新", raw: false, button: { label: "更新", enabled: false } });
    assert.deepEqual(line(w({ state: "idle" }, { refusal: "busy" })).fact, "有会话在跑，跑完再更新");
  });
  test("正在更新：键写「正在更新…」按不下，左边照旧名字 + 版本", () => {
    assert.deepEqual(line(w({ state: "running", startedAt: 1 })), { fact: "Claude Code 2.1.354", raw: false, button: { label: "正在更新…", enabled: false } });
  });
  test("已更新 / 已是最新：那一句顶替版本，键按不下", () => {
    assert.deepEqual(line(w({ state: "updated", from: "2.1.3", to: "2.1.9" })), { fact: "已更新到 2.1.9", raw: false, button: { label: "更新", enabled: false } });
    assert.equal(line(w({ state: "current", version: "2.1.4" })).fact, "已是最新 2.1.4");
  });
  test("没更新成：左边「没更新成」，看原话（有原话时）与「重试」", () => {
    assert.deepEqual(line(w({ state: "failed", detail: "EACCES" })), { fact: "没更新成", raw: true, button: { label: "重试", enabled: true } });
    assert.equal(line(w({ state: "failed", detail: "" })).raw, false);
  });
  test("连不上 / 找不到它：版本后面接那一句，键还能按", () => {
    assert.deepEqual(line(w({ state: "idle" }, { refusal: "unreachable" })), {
      fact: "Claude Code 2.1.354 · 这台电脑现在连不上",
      raw: false,
      button: { label: "更新", enabled: true },
    });
  });
  test("manual（登录不能用、没有更新命令）：不出键，只写名字 + 版本", () => {
    assert.deepEqual(line(w({ state: "idle" }, { refusal: "manual" })), { fact: "Claude Code 2.1.354", raw: false, button: null });
  });
  test("之前选的模型不在了：idle 时那一句占名字的位置，有更新的话更新那一句优先", () => {
    assert.equal(line(w({ state: "idle" }), "2.1.4", "之前选的模型已经不在了").fact, "之前选的模型已经不在了");
    assert.equal(line(w({ state: "current", version: "2.1.4" }), "2.1.4", "之前选的模型已经不在了").fact, "已是最新 2.1.4");
  });
  test("键按最宽的那个字排：更新、正在更新…、重试都在宽度尺里", () => {
    assert.deepEqual(agentUpdateLabels(zh), ["更新", "正在更新…", "重试"]);
    assert.deepEqual(agentUpdateLabels(en), ["Update", "Updating…", "Retry"]);
    const card = readFileSync(new URL("./PickerCard.tsx", import.meta.url), "utf8");
    assert.match(card, /className="picker-button-stack"/);
  });
  test("看原话盖在清单上，不改卡片大小：Menu 的 cover 放在清单那一块里", () => {
    const shell = readFileSync(new URL("../../shell/Menu.tsx", import.meta.url), "utf8");
    assert.match(shell, /<div className="picker-body">[\s\S]*?\{card\.cover !== undefined && card\.cover !== null && <div className="picker-cover">\{card\.cover\}<\/div>\}/);
    const css = readFileSync(new URL("./picker-card.css", import.meta.url), "utf8");
    assert.match(css, /\.picker-cover \{\s*position: absolute;\s*inset: 0;/);
  });
  test("关卡片时开着时看到过的跑完结果说一声看过了；开着时没看到的留到下次", () => {
    const hook = readFileSync(new URL("../remote/linked-agent-runner.ts", import.meta.url), "utf8");
    assert.match(hook, /if \(shown\.open && shown\.finished && computerId !== null\) void agentsIpc\.updateSeen\(\{ computerId, agent \}\)/);
    assert.doesNotMatch(hook, /window\.orbita|api\.remoteAgents/);
  });
  test("看原话用卡里自己的短字：英文两键并排时左边那句不被截", () => {
    assert.equal(zh.picker.showRaw, "看原话");
    assert.ok(en.picker.showRaw.length < en.cloud.showDetail.length);
    const card = readFileSync(new URL("./PickerCard.tsx", import.meta.url), "utf8");
    assert.match(card, /\{t\.picker\.showRaw\}/);
  });
  test("键按下去变灰时焦点回到搜索框，不掉到页面上", () => {
    const card = readFileSync(new URL("./PickerCard.tsx", import.meta.url), "utf8");
    assert.match(card, /if \(lost\) button\.closest\("\.picker-card"\)\?\.querySelector<HTMLInputElement>\("input"\)\?\.focus\(\)/);
  });
  test("「思考」比槽宽时槽跟着变宽，不压到分段上", () => {
    const card = readFileSync(new URL("./PickerCard.tsx", import.meta.url), "utf8");
    assert.match(card, /className="picker-strip-label" style=\{\{ minWidth: props\.labelSlot \}\}/);
    assert.match(card, /label: labelRef\.current\?\.offsetWidth \?\? props\.labelSlot/);
  });
});

describe("Menu 的卡片模式（源码）", () => {
  const shell = readFileSync(new URL("../../shell/Menu.tsx", import.meta.url), "utf8");
  test("行间 2px 算进定高；至少三行", () => {
    assert.match(shell, /const CARD_ROW_GAP = 2;/);
    assert.match(shell, /const CARD_MIN_ROWS = 3;/);
    assert.match(shell, /listHeight\(/);
  });
  test("点外面关卡片：那一下不落到下面（除非点在输入框里）", () => {
    assert.match(shell, /swallowNextClick\(\)/);
    assert.match(shell, /passThrough\(/);
  });
  test("其它菜单不受影响：没有 card 时照旧画 footer", () => {
    assert.match(shell, /card === undefined \? \(/);
  });
});

describe("跑的人一栏的悬停（样式源码）", () => {
  const css = readFileSync(new URL("./picker-card.css", import.meta.url), "utf8");
  test("没选中的一格悬停底是悬停墨的一半；选中的一格不改", () => {
    assert.match(css, /\.picker-runner:not\(\[aria-selected="true"\]\) \{\s*--option-hover-bg: color-mix\(in srgb, var\(--color-bg-hover\) 50%, transparent\);\s*\}/);
    assert.doesNotMatch(css, /\.picker-runner\[aria-selected="true"\][^{]*\{[^}]*--option-hover-bg/);
  });
});
