import { describe, it } from "node:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import type { AgentUpdateRefusal, AgentUpdateState } from "../../../../shared/remote-cli-agents.ts";
import type { LinkedAgentId } from "../../../../shared/remote-agent.ts";
import { zh } from "../../messages-zh.ts";
import { en } from "../../messages-en.ts";
import { agentUpdateLabels, agentUpdateManual, agentUpdateWords, type AgentUpdateInput } from "./agent-update-words.ts";

const IDLE: AgentUpdateState = { state: "idle" };

function input(state: AgentUpdateState, extra: Partial<AgentUpdateInput> = {}): AgentUpdateInput {
  return { agent: "claude-code", state, refusal: null, busy: false, ...extra };
}

describe("更新的字：每个状态在中英两张表里", () => {
  it("idle：只说版本，按钮「更新」能按", () => {
    deepStrictEqual(agentUpdateWords(input(IDLE), zh), { status: null, replacesVersion: false, button: { label: "更新", enabled: true, action: "update" }, failure: null });
    deepStrictEqual(agentUpdateWords(input(IDLE), en), { status: null, replacesVersion: false, button: { label: "Update", enabled: true, action: "update" }, failure: null });
  });

  it("running：按钮读「正在更新…」、按不下去；不另说一句", () => {
    const words = agentUpdateWords(input({ state: "running", startedAt: 1 }), zh);
    deepStrictEqual(words.button, { label: "正在更新…", enabled: false, action: "update" });
    equal(words.status, null);
    equal(agentUpdateWords(input({ state: "running", startedAt: 1 }), en).button.label, "Updating…");
  });

  it("running 压过有会话在跑：已经在更新的不改口说「跑完再更新」", () => {
    deepStrictEqual(agentUpdateWords(input({ state: "running", startedAt: 1 }, { busy: true }), zh).button.label, "正在更新…");
  });

  it("updated：「已更新到 2.1.9」顶替版本，按钮灰着；到的版本读不出时只说已更新", () => {
    const words = agentUpdateWords(input({ state: "updated", from: "2.1.4", to: "2.1.9" }), zh);
    deepStrictEqual([words.status, words.replacesVersion, words.button.enabled, words.button.label], ["已更新到 2.1.9", true, false, "更新"]);
    equal(agentUpdateWords(input({ state: "updated", from: "2.1.4", to: "2.1.9" }), en).status, "Updated to 2.1.9");
    equal(agentUpdateWords(input({ state: "updated", from: null, to: null }), zh).status, "已更新");
    equal(agentUpdateWords(input({ state: "updated", from: null, to: null }), en).status, "Updated");
  });

  it("current：「已是最新 2.1.4」顶替版本，按钮灰着", () => {
    const words = agentUpdateWords(input({ state: "current", version: "2.1.4" }), zh);
    deepStrictEqual([words.status, words.replacesVersion, words.button.enabled], ["已是最新 2.1.4", true, false]);
    equal(agentUpdateWords(input({ state: "current", version: "2.1.4" }), en).status, "Already the latest, 2.1.4");
    equal(agentUpdateWords(input({ state: "current", version: null }), zh).status, "已是最新");
  });

  it("failed：第二行接「没更新成」（不顶替版本），按钮「重试」能按，另给一整句和原话", () => {
    const words = agentUpdateWords(input({ state: "failed", detail: "npm ERR! network" }), zh);
    deepStrictEqual(words, {
      status: "没更新成",
      replacesVersion: false,
      button: { label: "重试", enabled: true, action: "update" },
      failure: { sentence: "Claude Code 没更新成。", detail: "npm ERR! network" },
    });
    const english = agentUpdateWords(input({ state: "failed", detail: "x" }), en);
    deepStrictEqual([english.status, english.button.label, english.failure?.sentence], ["Didn't update", "Retry", "Claude Code didn't update."]);
    equal(agentUpdateWords(input({ state: "failed", detail: "" }, { agent: "codex" }), zh).failure?.sentence, "Codex 没更新成。");
  });

  it("有会话在跑（快照，或按下去被拒）：顶替版本说「有会话在跑，跑完再更新」，按钮灰着", () => {
    for (const extra of [{ busy: true }, { refusal: "busy" as const }]) {
      const words = agentUpdateWords(input(IDLE, extra), zh);
      deepStrictEqual([words.status, words.replacesVersion, words.button.enabled, words.button.label], ["有会话在跑，跑完再更新", true, false, "更新"]);
    }
    equal(agentUpdateWords(input(IDLE, { busy: true }), en).status, "A session is running; update after it finishes");
  });

  it("没更新成又有会话在跑：「重试」灰着，那一整句照旧给", () => {
    const words = agentUpdateWords(input({ state: "failed", detail: "d" }, { busy: true }), zh);
    deepStrictEqual([words.status, words.button.label, words.button.enabled, words.failure !== null], ["有会话在跑，跑完再更新", "重试", false, true]);
  });

  it("连不上：接「这台电脑现在连不上」，按钮还是「更新」、能再按", () => {
    for (const refusal of ["unreachable", "not-found"] as const) {
      const words = agentUpdateWords(input(IDLE, { refusal }), zh);
      deepStrictEqual([words.status, words.replacesVersion, words.button.label, words.button.enabled], ["这台电脑现在连不上", false, "更新", true]);
    }
    equal(agentUpdateWords(input(IDLE, { refusal: "unreachable" }), en).status, "Can't reach this computer right now");
  });

  it("not-installed 有一句；manual 不另说，按钮改开终端", () => {
    equal(agentUpdateWords(input(IDLE, { refusal: "not-installed" }), zh).status, "这台上找不到它了");
    const manual = agentUpdateWords(input(IDLE, { agent: "codex", refusal: "manual" }), zh);
    deepStrictEqual([manual.status, manual.button.label, manual.button.enabled, manual.button.action], [null, "更新", true, "terminal"]);
  });

  it("Kimi、Antigravity 没有自己的更新命令：一开始就开终端；Claude Code、Codex 走更新", () => {
    const action = (agent: LinkedAgentId, refusal: AgentUpdateRefusal | null = null) => agentUpdateWords(input(IDLE, { agent, refusal }), zh).button.action;
    deepStrictEqual([action("claude-code"), action("codex"), action("kimi"), action("antigravity")], ["update", "update", "terminal", "terminal"]);
    equal(agentUpdateManual("codex", "manual"), true);
    equal(agentUpdateManual("claude-code", null), false);
  });

  it("按钮宽度按的那几个字：更新、正在更新…、重试，都在里面", () => {
    deepStrictEqual(agentUpdateLabels(zh), ["更新", "正在更新…", "重试"]);
    deepStrictEqual(agentUpdateLabels(en), ["Update", "Updating…", "Retry"]);
    for (const state of [IDLE, { state: "running", startedAt: 1 }, { state: "failed", detail: "" }, { state: "updated", from: null, to: "1" }, { state: "current", version: "1" }] as AgentUpdateState[]) {
      ok(agentUpdateLabels(zh).includes(agentUpdateWords(input(state), zh).button.label));
    }
  });

  it("输出不假定在哪一行：字里没有行、页的说法，也没有分隔符", () => {
    for (const table of [zh, en]) {
      for (const text of Object.values(table.cloud.agentUpdate).map((value) => (typeof value === "function" ? value("2.1.9") : value))) {
        ok(!text.includes(table.cloud.cards.separator), text);
      }
    }
  });
});
