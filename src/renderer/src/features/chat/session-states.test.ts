import { test, describe, it } from "node:test";
import assert from "node:assert/strict";
import { selectTranscript } from "@earendil-works/pi-coding-agent/client";
import type { FileTurnRecord, RevertRecord } from "@shared/revert";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { AgentEvent, AgentStats, ContextRulesInventory, RetryStatus } from "@shared/agent-ipc";
import type { ChannelMessage } from "@shared/channel";
import type { ChannelMarkRecord, CompactedRecord, IntentRecallRecord, SessionRecord } from "@shared/session";
import {
  EMPTY_ENTRY,
  dequeue,
  applyAgentEvent,
  compactionBoundaryStatus,
  enqueue,
  enqueueChannelMessage,
  requeueFront,
  markAllIdle,
  mergeSideRecords,
  moveQueued,
  parseCompactCommand,
  createSessionStates,
  setPendingEcho,
  nextDeliverable,
  removeSessionEntry,
  revertOptimisticTurn,
  prependOlder,
  seedFromDisk,
  seedUnderLive,
  applyLivePhases,
  setOlderLoading,
  setEntryPhase,
  observedThinkingFor,
  sameModel,
  type QueuedMessage,
  type SessionEntry,
  type SessionStates,
  compactionCount,
} from "./session-states.ts";
import { en } from "../../messages-en.ts";

const assistantDone = (id: string, text: string) => ({
  type: "item_finished" as const,
  item: {
    id,
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    model: { provider: "zai", id: "glm-5.3" },
    timestamp: 0,
    status: "complete" as const,
    stopReason: "stop" as const,
  },
});

const progress = (sessionId: string, item: ReturnType<typeof assistantDone>): AgentEvent => ({
  type: "progress",
  sessionId,
  progress: item,
});

/** 槽里 transcript 的可读形态：assistant 文本按序 */
function texts(states: SessionStates, sessionId: string): string[] {
  const entry = states.get(sessionId);
  if (entry === undefined) return [];
  return selectTranscript(entry.transcript)
    .filter((item): item is TranscriptItem & { role: "assistant" } => item.role === "assistant")
    .flatMap((item) =>
      item.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    );
}

describe("applyAgentEvent —— 每会话一槽", () => {
  test("A/B 事件交错，各槽独立增长、互不含对方内容", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, progress("B", assistantDone("b1", "乙一")));
    states = applyAgentEvent(states, progress("A", assistantDone("a2", "甲二")));

    assert.deepEqual(texts(states, "A"), ["甲一", "甲二"]);
    assert.deepEqual(texts(states, "B"), ["乙一"]);
  });

  test("事件照进自己的槽，与「当前看谁」无关——这就是后台累积", () => {
    // 模块没有「当前会话」的概念：老实现按 sessionRef 丢事件，这里没得丢。
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    // 期间来了 B 的 phase / 失败，都不影响 A 的槽
    states = applyAgentEvent(states, { type: "phase", sessionId: "B", phase: "turn" });
    states = applyAgentEvent(states, progress("A", assistantDone("a2", "甲二")));

    assert.deepEqual(texts(states, "A"), ["甲一", "甲二"]);
    assert.equal(states.get("A")?.phase, "idle");
    assert.equal(states.get("B")?.phase, "turn");
  });

  test("未知会话的事件就地建槽", () => {
    const states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    assert.deepEqual(texts(states, "A"), ["甲一"]);
  });

  test("thinking 事件进自己会话的槽：clamp 真值、支持集与报它的型号各归各", () => {
    let states = applyAgentEvent(new Map(), {
      type: "thinking",
      sessionId: "A",
      providerId: "kimi-coding",
      modelId: "k3",
      level: "low",
      supported: ["minimal", "low", "medium", "high"],
    });
    states = applyAgentEvent(states, {
      type: "thinking",
      sessionId: "B",
      providerId: "p",
      modelId: "plain",
      level: "off",
      supported: ["off"],
    });
    assert.deepEqual(states.get("A")?.thinking, {
      providerId: "kimi-coding",
      modelId: "k3",
      level: "low",
      supported: ["minimal", "low", "medium", "high"],
    });
    assert.deepEqual(states.get("B")?.thinking, { providerId: "p", modelId: "plain", level: "off", supported: ["off"] });
    // 后到的真值整体覆盖先到的（换模型后支持集变了，型号也跟着换）
    states = applyAgentEvent(states, {
      type: "thinking",
      sessionId: "A",
      providerId: "opencode-go",
      modelId: "kimi-k3",
      level: "max",
      supported: ["max"],
    });
    assert.deepEqual(states.get("A")?.thinking, {
      providerId: "opencode-go",
      modelId: "kimi-k3",
      level: "max",
      supported: ["max"],
    });
  });

  describe("observedThinkingFor：运行时报回的支持集只对报它的型号成立", () => {
    const kimiCoding = { providerId: "kimi-coding", modelId: "k3" };
    const opencodeK3 = { providerId: "opencode-go", modelId: "kimi-k3" };
    const reported = (model: { providerId: string; modelId: string }, supported: readonly ("low" | "medium" | "high" | "max")[]) =>
      applyAgentEvent(new Map(), { type: "thinking", sessionId: "A", ...model, level: supported[0] ?? "max", supported })
        .get("A")?.thinking ?? null;

    it("同一型号：生效", () => {
      assert.deepEqual(observedThinkingFor(reported(kimiCoding, ["low", "medium", "high"]), kimiCoding), ["low", "medium", "high"]);
    });

    it("切到别的型号还没开轮：不生效（用户复现：kimi-coding/k3 的三档跟到了 opencode-go/kimi-k3）", () => {
      assert.equal(observedThinkingFor(reported(kimiCoding, ["low", "medium", "high"]), opencodeK3), null);
    });

    it("同一个型号 id、不同服务商：不生效", () => {
      const sameIdOtherProvider = { providerId: "opencode-go", modelId: "k3" };
      assert.equal(observedThinkingFor(reported(kimiCoding, ["low", "medium", "high"]), sameIdOtherProvider), null);
    });

    it("新型号开轮报回后：又生效", () => {
      let states = applyAgentEvent(new Map(), {
        type: "thinking",
        sessionId: "A",
        ...kimiCoding,
        level: "high",
        supported: ["low", "medium", "high"],
      });
      assert.equal(observedThinkingFor(states.get("A")?.thinking ?? null, opencodeK3), null);
      states = applyAgentEvent(states, { type: "thinking", sessionId: "A", ...opencodeK3, level: "max", supported: ["max"] });
      assert.deepEqual(observedThinkingFor(states.get("A")?.thinking ?? null, opencodeK3), ["max"]);
    });

    it("没报过 / 没有当前型号：null", () => {
      assert.equal(observedThinkingFor(null, kimiCoding), null);
      assert.equal(observedThinkingFor(reported(kimiCoding, ["high"]), null), null);
    });
  });

  test("sameModel：服务商与型号 id 都对上才算同一个", () => {
    assert.equal(sameModel({ providerId: "a", modelId: "m" }, { providerId: "a", modelId: "m" }), true);
    assert.equal(sameModel({ providerId: "a", modelId: "m" }, { providerId: "b", modelId: "m" }), false);
    assert.equal(sameModel({ providerId: "a", modelId: "m" }, { providerId: "a", modelId: "n" }), false);
    assert.equal(sameModel(null, { providerId: "a", modelId: "m" }), false);
    assert.equal(sameModel({ providerId: "a", modelId: "m" }, null), false);
  });

  test("phase 按槽独立：A turn 与 B idle 并存", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, { type: "phase", sessionId: "B", phase: "idle" });
    assert.equal(states.get("A")?.phase, "turn");
    assert.equal(states.get("B")?.phase, "idle");
  });

  test("pluginsChanged 是全局信号，不属于任何会话槽：归约原样返回同一引用", () => {
    const states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    assert.equal(applyAgentEvent(states, { type: "pluginsChanged" }), states);
    assert.equal(applyAgentEvent(states, { type: "pluginsChanged", installed: { name: "lit", sessionId: "A" } }), states);
    // 草稿事件也是给 App 层的信号，会话槽不接
    assert.equal(applyAgentEvent(states, { type: "pluginDraft", sessionId: "A", path: "/w/plugins/lit" }), states);
  });

  test("单条 failed 只归位那条，不存在的槽不凭空造", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, { type: "phase", sessionId: "B", phase: "turn" });
    states = applyAgentEvent(states, { type: "failed", sessionId: "A", message: "boom" });

    assert.equal(states.get("A")?.phase, "idle");
    assert.equal(states.get("B")?.phase, "turn");
    assert.equal(states.has("C"), false);
    const untouched = applyAgentEvent(states, {
      type: "failed",
      sessionId: "C",
      message: "boom",
    });
    assert.equal(untouched, states);
  });

  test("failed(null) = runtime 没了：全部归位；全 idle 时返回原引用", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, { type: "phase", sessionId: "B", phase: "turn" });
    states = applyAgentEvent(states, { type: "failed", sessionId: null, message: "exited" });
    assert.equal(states.get("A")?.phase, "idle");
    assert.equal(states.get("B")?.phase, "idle");
    assert.equal(markAllIdle(states), states);
  });

  test("failed(null) 也清掉乐观回显：runtime 没了，真回显不会再来，那句话已放回输入框，对话里不留鬼影气泡", () => {
    let states = setPendingEcho(new Map(), "A", ["没发出去的那句"]);
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "turn" });
    assert.deepEqual(states.get("A")?.pendingEcho?.blocks, ["没发出去的那句"]);
    states = applyAgentEvent(states, { type: "failed", sessionId: null, message: "agent runtime exited with code 9" });
    assert.equal(states.get("A")?.pendingEcho, null);
    assert.equal(states.get("A")?.phase, "idle");
  });

  test("ready / created 等与槽无关的事件原样穿过", () => {
    const states = new Map();
    assert.equal(
      applyAgentEvent(states, { type: "created", sessionId: "A", piSessionFile: null }),
      states,
    );
  });

  test("removeSessionEntry：删槽只删那一条，删不存在的原样返回", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, progress("B", assistantDone("b1", "乙一")));

    const afterRemove = removeSessionEntry(states, "A");
    assert.equal(afterRemove.has("A"), false);
    assert.deepEqual(texts(afterRemove, "B"), ["乙一"]);
    assert.equal(removeSessionEntry(afterRemove, "A"), afterRemove);
  });
});

describe("seedFromDisk / setEntryPhase", () => {
  test("整槽覆盖：拿到磁盘真相，phase 归 idle", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });

    const diskItem: TranscriptItem = {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "重做外壳" }],
      timestamp: 1000,
    };
    states = seedFromDisk(states, "A", [diskItem]);

    assert.equal(states.get("A")?.phase, "idle");
    const items = selectTranscript(states.get("A")!.transcript);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.role, "user");
  });

  test("setEntryPhase 对不存在的槽也生效（send 的乐观 turn 先于事件到达）", () => {
    const states = setEntryPhase(new Map(), "A", "turn");
    assert.equal(states.get("A")?.phase, "turn");
  });
});

describe("乐观 turn 的失败归位（revertOptimisticTurn）", () => {
  test("每条 phase 事件把 phaseEpoch 加一；乐观置 phase 不动它；种盘不回零", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "idle" });
    assert.equal(states.get("A")?.phaseEpoch, 2);
    states = setEntryPhase(states, "A", "turn");
    assert.equal(states.get("A")?.phaseEpoch, 2);
    states = seedFromDisk(states, "A", []);
    assert.equal(states.get("A")?.phaseEpoch, 2);
  });

  test("提交以来没来过 phase 事件：归位 idle（主进程装配失败这类，不会有事件收尾）", () => {
    const epoch = EMPTY_ENTRY.phaseEpoch;
    const states = setEntryPhase(new Map(), "A", "turn");
    assert.equal(revertOptimisticTurn(states, "A", epoch).get("A")?.phase, "idle");
  });

  test("期间来过 phase 事件（撞 already running：占坑的那一轮已报 turn）：不踩，原样返回", () => {
    // 复现序：队首投递后 runtime 已占坑 → 用户回车被当成直发（乐观 turn，记下 epoch）
    // → 那一轮的 turn 事件到达 → 直发的 IPC 以 already running 失败。
    // 此时归位 idle 会让之后每次回车都直发、失败、把字回填进输入框
    let states = setEntryPhase(new Map(), "A", "turn");
    const epoch = states.get("A")?.phaseEpoch ?? 0;
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "turn" });
    const after = revertOptimisticTurn(states, "A", epoch);
    assert.equal(after, states);
    assert.equal(after.get("A")?.phase, "turn");
  });

  test("槽不存在原样返回，不凭空造槽", () => {
    const states: SessionStates = new Map();
    assert.equal(revertOptimisticTurn(states, "A", 0), states);
  });
});

test("EMPTY_ENTRY 是稳定兜底：phase idle、无重试", () => {
  assert.equal(EMPTY_ENTRY.phase, "idle");
  assert.deepEqual(EMPTY_ENTRY.compactions, []);
  assert.deepEqual(EMPTY_ENTRY.marks, []);
  assert.equal(EMPTY_ENTRY.retry, null);
  assert.deepEqual(selectTranscript(EMPTY_ENTRY.transcript), []);
});

// ── 刀 0-3：压缩界碑 ──

const compacted = (id: string, timestamp: number): CompactedRecord => ({
  role: "compacted",
  id,
  summary: `## 摘要 ${id}`,
  tokensBefore: 85000,
  timestamp,
});
const userItem = (id: string, timestamp: number): TranscriptItem => ({
  id,
  role: "user",
  content: [{ type: "text", text: id }],
  timestamp,
});
const channelMark = (id: string, timestamp: number): ChannelMarkRecord => ({
  role: "channel-mark",
  id,
  peerId: "child-1",
  messageId: "msg-1",
  from: "child",
  kind: "question",
  timestamp,
});
const roles = (records: readonly { role: string }[]) => records.map((r) => r.role);

describe("压缩界碑的进出槽", () => {
  test("compaction 事件进自己的槽，不碰 transcript 归约器", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, { type: "compaction", sessionId: "A", record: compacted("c1", 500) });

    assert.deepEqual(states.get("A")?.compactions, [compacted("c1", 500)]);
    assert.deepEqual(texts(states, "A"), ["甲一"]);
  });

  test("seedFromDisk 分流：界碑进 compactions，往来进归约器", () => {
    const disk = [userItem("u1", 1000), compacted("c1", 2000), userItem("u2", 3000)];
    const states = seedFromDisk(new Map(), "A", disk);

    assert.deepEqual(states.get("A")?.compactions, [compacted("c1", 2000)]);
    assert.deepEqual(
      selectTranscript(states.get("A")!.transcript).map((item) => item.id),
      ["u1", "u2"],
    );
  });

  test("seedFromDisk 分流：通道标记进 marks（不再丢弃），往来仍进归约器", () => {
    const disk = [userItem("u1", 1000), channelMark("k1", 2000), userItem("u2", 3000)];
    const states = seedFromDisk(new Map(), "A", disk);

    assert.deepEqual(states.get("A")?.marks, [channelMark("k1", 2000)]);
    assert.deepEqual(
      selectTranscript(states.get("A")!.transcript).map((item) => item.id),
      ["u1", "u2"],
    );
  });
});

describe("轮尾账的旁路网页产物（webArtifacts）", () => {
  test("fileTurnView 只有 webArtifacts、没有 changes 也进槽（卡片要出）", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, {
      type: "fileTurnView",
      sessionId: "A",
      turnId: "t1",
      changes: [],
      webArtifacts: ["/w/out/proto.html"],
    });
    const turns = states.get("A")?.fileTurns ?? [];
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]?.changes, []);
    assert.deepEqual(turns[0]?.webArtifacts, ["/w/out/proto.html"]);
  });

  test("fileTurnView 只有 mediaArtifacts 也进槽（卡片按回答点名从候选里挑）", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, {
      type: "fileTurnView",
      sessionId: "A",
      turnId: "t1",
      changes: [],
      mediaArtifacts: [{ path: "/w/audio/final.mp3", duration: 231 }],
    });
    const turns = states.get("A")?.fileTurns ?? [];
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]?.mediaArtifacts, [{ path: "/w/audio/final.mp3", duration: 231 }]);
  });

  test("fileTurnView 两样都空不进槽（没有产出的轮不产卡）", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, { type: "fileTurnView", sessionId: "A", turnId: "t1", changes: [] });
    assert.equal(states.get("A")?.fileTurns.length, 0);
  });

  test("fileTurnView 只有批量折叠计数也进槽（卡片要出那一行计数）", () => {
    let states = applyAgentEvent(new Map(), progress("A", assistantDone("a1", "甲一")));
    states = applyAgentEvent(states, {
      type: "fileTurnView",
      sessionId: "A",
      turnId: "t1",
      changes: [],
      webArtifactsBatch: 12,
    });
    const turns = states.get("A")?.fileTurns ?? [];
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.webArtifactsBatch, 12);
    assert.equal(turns[0]?.webArtifacts, undefined);
  });

  test("seedFromDisk：新记录带 webArtifacts 还原；旧记录没有字段照常显示", () => {
    const withWeb: FileTurnRecord = {
      role: "file-turn",
      id: "t1",
      timestamp: 1000,
      changes: [],
      webArtifacts: ["/w/out/report.html"],
    };
    const legacy: FileTurnRecord = {
      role: "file-turn",
      id: "t2",
      timestamp: 2000,
      changes: [
        { path: "/w/src/a.ts", before: { kind: "absent" }, after: { kind: "text", blob: "x" }, added: 1, removed: 0 },
      ],
    };
    const states = seedFromDisk(new Map(), "A", [userItem("u1", 500), withWeb, legacy]);
    const turns = states.get("A")?.fileTurns ?? [];
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[0]?.webArtifacts, ["/w/out/report.html"]);
    assert.equal("webArtifacts" in (turns[1] ?? {}), false);
  });

  test("seedFromDisk：批量折叠计数随种子还原；旧记录没有字段照常显示", () => {
    const folded: FileTurnRecord = {
      role: "file-turn",
      id: "t1",
      timestamp: 1000,
      changes: [],
      webArtifactsBatch: 12,
    };
    const legacy: FileTurnRecord = {
      role: "file-turn",
      id: "t2",
      timestamp: 2000,
      changes: [
        { path: "/w/src/a.ts", before: { kind: "absent" }, after: { kind: "text", blob: "x" }, added: 1, removed: 0 },
      ],
    };
    const states = seedFromDisk(new Map(), "A", [userItem("u1", 500), folded, legacy]);
    const turns = states.get("A")?.fileTurns ?? [];
    assert.equal(turns.length, 2);
    assert.equal(turns[0]?.webArtifactsBatch, 12);
    assert.equal("webArtifactsBatch" in (turns[1] ?? {}), false);
  });
});

describe("mergeSideRecords —— 界碑与通道标记就地插回，历史一条不少", () => {
  test("没有界碑也没有标记时原样全显", () => {
    const items = [userItem("u1", 1), userItem("u2", 2)];
    assert.deepEqual(mergeSideRecords([], [], [], [], [], items), items);
  });

  test("界碑按发生位置插回，此前的往来保持可见——被收起的是摘要，不是历史", () => {
    const records = mergeSideRecords(
      [compacted("c1", 2000)],
      [],
      [],
      [],
      [],
      [userItem("u1", 1000), userItem("u2", 3000), userItem("u3", 4000)],
    );
    assert.deepEqual(roles(records), ["user", "compacted", "user", "user"]);
    assert.deepEqual(
      records.map((r) => r.id),
      ["u1", "c1", "u2", "u3"],
    );
  });

  test("多次压缩各自就位，不吞掉任何一段", () => {
    const records = mergeSideRecords(
      [compacted("c1", 2000), compacted("c2", 6000)],
      [],
      [],
      [],
      [],
      [userItem("u1", 1000), userItem("u2", 3000), userItem("u3", 7000)],
    );
    assert.deepEqual(roles(records), ["user", "compacted", "user", "compacted", "user"]);
    assert.deepEqual(records.map((r) => r.id), ["u1", "c1", "u2", "c2", "u3"]);
  });

  test("同毫秒时界碑在前——先立碑，后发生的消息排在碑后", () => {
    const records = mergeSideRecords([compacted("c1", 3000)], [], [], [], [], [userItem("u2", 3000)]);
    assert.deepEqual(records.map((r) => r.id), ["c1", "u2"]);
  });

  test("通道标记同样按时间就位，与界碑同一条排序规则", () => {
    const records = mergeSideRecords(
      [],
      [channelMark("k1", 2000)],
      [],
      [],
      [],
      [userItem("u1", 1000), userItem("u2", 3000)],
    );
    assert.deepEqual(roles(records), ["user", "channel-mark", "user"]);
    assert.deepEqual(records.map((r) => r.id), ["u1", "k1", "u2"]);
  });

  test("界碑与通道标记混排，各自按时间就位、互不吞没", () => {
    const records = mergeSideRecords(
      [compacted("c1", 4000)],
      [channelMark("k1", 2000)],
      [],
      [],
      [],
      [userItem("u1", 1000), userItem("u2", 3000), userItem("u3", 5000)],
    );
    assert.deepEqual(
      records.map((r) => r.id),
      ["u1", "k1", "u2", "c1", "u3"],
    );
  });

  test("轮尾账与回退界碑按时间就位：账跟在轮末、界碑落在回退点", () => {
    const fileTurn: FileTurnRecord = {
      role: "file-turn",
      id: "t1",
      timestamp: 3500,
      changes: [{ path: "/w/a.ts", before: { kind: "absent" }, after: { kind: "absent" }, added: 1, removed: 0 }],
    };
    const revertRecord: RevertRecord = {
      role: "revert",
      id: "r1",
      targetMessageId: "u2",
      restored: [],
      timestamp: 6000,
    };
    const records = mergeSideRecords(
      [],
      [],
      [fileTurn],
      [revertRecord],
      [],
      [userItem("u1", 1000), userItem("u2", 3000), userItem("u3", 8000)],
    );
    assert.deepEqual(records.map((r) => r.id), ["u1", "u2", "t1", "r1", "u3"]);
  });
});

describe("parseCompactCommand —— 手动压缩指令在本地拦下，不落进模型手里", () => {
  it("/compact 直接压缩，不带要求", () => {
    assert.deepEqual(parseCompactCommand("/compact"), {});
    assert.deepEqual(parseCompactCommand("  /compact  "), {});
  });

  it("/compact <要求> 把要求带回去，前后空白修掉", () => {
    assert.deepEqual(parseCompactCommand("/compact 保留技术术语"), { instructions: "保留技术术语" });
    assert.deepEqual(parseCompactCommand("  /compact   保留术语  "), { instructions: "保留术语" });
  });

  it("/compact 后只有空白等同裸指令，不给空字符串要求", () => {
    assert.deepEqual(parseCompactCommand("/compact   "), {});
  });

  it("别的输入一律不拦——普通消息、别的斜杠、前缀撞车都不算", () => {
    assert.equal(parseCompactCommand("帮我压缩一下上下文"), null);
    assert.equal(parseCompactCommand("/compactx"), null);
    assert.equal(parseCompactCommand("请 /compact"), null);
    assert.equal(parseCompactCommand(""), null);
  });
});

// ── 刀 A-1：用量快照 ──

const stats = (over: Partial<AgentStats> = {}): AgentStats => ({
  tokens: { input: 18200, output: 4100, cacheRead: 120000, cacheWrite: 5100, total: 147400 },
  cost: 0.062,
  contextUsage: null,
  ...over,
});

describe("stats 快照的进出槽", () => {
  test("stats 事件进自己的槽，后到覆盖先到（每轮落定更新一次）", () => {
    let states = applyAgentEvent(new Map(), { type: "stats", sessionId: "A", stats: stats() });
    const first = states.get("A")?.stats;
    assert.equal(first?.cost, 0.062);

    states = applyAgentEvent(
      states,
      { type: "stats", sessionId: "A", stats: stats({ cost: 0.121 }) },
    );
    assert.equal(states.get("A")?.stats?.cost, 0.121);
  });

  test("未知会话的 stats 事件就地建槽——建会话后的首次推送可能先于 renderer 认识它", () => {
    const states = applyAgentEvent(new Map(), { type: "stats", sessionId: "X", stats: stats() });
    assert.equal(states.get("X")?.stats?.tokens.input, 18200);
  });

  test("seedFromDisk 清掉 stats：盘上没有用量，等唤醒后的第一次推送", () => {
    let states = applyAgentEvent(new Map(), { type: "stats", sessionId: "A", stats: stats() });
    assert.notEqual(states.get("A")?.stats, null);
    states = seedFromDisk(states, "A", [userItem("u1", 1000)]);
    assert.equal(states.get("A")?.stats, null);
  });
});

describe("注入清单的进出槽（上下文面板）", () => {
  const inventory: ContextRulesInventory = {
    files: [{ path: "/ws/proj/AGENTS.md", tokens: 6100, scope: "project" }],
    baseTokens: 8200,
    skillsIndex: { names: ["贾维斯路线图"], tokens: 260 },
    segments: [{ id: "permission", tokens: 180 }],
  };

  test("contextInventory 事件进槽，后到覆盖先到（每轮推一次）", () => {
    let states = applyAgentEvent(new Map(), { type: "contextInventory", sessionId: "A", inventory });
    assert.equal(states.get("A")?.rules?.baseTokens, 8200);

    states = applyAgentEvent(states, {
      type: "contextInventory",
      sessionId: "A",
      inventory: { ...inventory, baseTokens: 9100 },
    });
    assert.equal(states.get("A")?.rules?.baseTokens, 9100);
  });

  test("seedFromDisk 清掉清单：盘上没有它，种盘前的旧值是残影", () => {
    let states = applyAgentEvent(new Map(), { type: "contextInventory", sessionId: "A", inventory });
    assert.notEqual(states.get("A")?.rules, null);
    states = seedFromDisk(states, "A", [userItem("u1", 1000)]);
    assert.equal(states.get("A")?.rules, null);
  });
});

describe("phase 三态 —— 压缩有自己的进行态", () => {
  test("compaction 透传，不再压扁成 turn", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "compaction" });
    assert.equal(states.get("A")?.phase, "compaction");
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "idle" });
    assert.equal(states.get("A")?.phase, "idle");
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "turn" });
    assert.equal(states.get("A")?.phase, "turn");
  });

  test("runtime 没了：压缩中的槽也一并归位", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "compaction" });
    states = markAllIdle(states);
    assert.equal(states.get("A")?.phase, "idle");
  });
});

// ── 刀 A-3：自动重试 ──

const retryStatus = (over: Partial<RetryStatus> = {}): RetryStatus => ({
  attempt: 2,
  maxAttempts: 3,
  delayMs: 4000,
  startedAt: 1000,
  errorMessage: "fetch failed",
  ...over,
});

describe("重试槽 —— phase 事件是清除信号", () => {
  test("retry 事件设槽；未知会话就地建槽", () => {
    const states = applyAgentEvent(new Map(), {
      type: "retry",
      sessionId: "A",
      status: retryStatus(),
    });
    assert.deepEqual(states.get("A")?.retry, retryStatus());
  });

  test("任何 phase 事件清空重试槽——重试尝试开跑的 agent_start 就是天然清除信号", () => {
    for (const phase of ["turn", "idle", "compaction"] as const) {
      let states = applyAgentEvent(new Map(), {
        type: "retry",
        sessionId: "A",
        status: retryStatus(),
      });
      states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase });
      assert.equal(states.get("A")?.retry, null, `phase=${phase} 应清空重试槽`);
    }
  });

  test("status: null 显式清除（auto_retry_end 的翻译）", () => {
    let states = applyAgentEvent(new Map(), {
      type: "retry",
      sessionId: "A",
      status: retryStatus(),
    });
    states = applyAgentEvent(states, { type: "retry", sessionId: "A", status: null });
    assert.equal(states.get("A")?.retry, null);
  });

  test("failed / markAllIdle / seedFromDisk / setEntryPhase 都不留僵尸倒数", () => {
    let states = applyAgentEvent(new Map(), {
      type: "retry",
      sessionId: "A",
      status: retryStatus(),
    });
    states = applyAgentEvent(states, { type: "failed", sessionId: "A", message: "重试 3 次后仍失败" });
    assert.equal(states.get("A")?.retry, null);

    states = applyAgentEvent(states, { type: "retry", sessionId: "A", status: retryStatus() });
    states = markAllIdle(states);
    assert.equal(states.get("A")?.retry, null);

    states = applyAgentEvent(states, { type: "retry", sessionId: "A", status: retryStatus() });
    states = seedFromDisk(states, "A", [userItem("u1", 1000)]);
    assert.equal(states.get("A")?.retry, null);

    states = applyAgentEvent(states, { type: "retry", sessionId: "A", status: retryStatus() });
    states = setEntryPhase(states, "A", "turn");
    assert.equal(states.get("A")?.retry, null);
  });

  test("压缩中摘要也在重试：phase 与重试槽独立共存", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "compaction" });
    states = applyAgentEvent(
      states,
      { type: "retry", sessionId: "A", status: retryStatus({ attempt: 1, maxAttempts: 2, delayMs: 2000 }) },
    );
    assert.equal(states.get("A")?.phase, "compaction");
    assert.equal(states.get("A")?.retry?.attempt, 1);
  });
});

describe("compactionBoundaryStatus —— 界碑折叠行 status 槽文案", () => {
  const base: CompactedRecord = {
    role: "compacted",
    id: "c1",
    summary: "## Goal",
    tokensBefore: 128000,
    timestamp: 3,
  };

  it("有估算的 tokensAfter：N → M，压缩效果摆出来", () => {
    assert.equal(
      compactionBoundaryStatus({ ...base, tokensAfter: 8200 }, en),
      "128,000 → 8,200 tokens",
    );
  });

  it("旧记录没有 tokensAfter：只说压之前多大（~ 前缀声明是估算前的量级）", () => {
    assert.equal(compactionBoundaryStatus(base, en), "~128,000 tokens");
  });
});

describe("排队队列 —— 唯一真源，操作一律按 id", () => {
  const msg = (id: string, text: string): QueuedMessage => ({ id, kind: "text", text });
  const seed = (...items: QueuedMessage[]): SessionStates => {
    let states: SessionStates = new Map();
    for (const item of items) states = enqueue(states, "A", item);
    return states;
  };
  const ids = (states: SessionStates): string[] =>
    (states.get("A")?.queued ?? []).map((item) => item.id);

  test("入队落到队尾，顺序即显示顺序", () => {
    const states = seed(msg("1", "甲"), msg("2", "乙"), msg("3", "丙"));
    assert.deepEqual(ids(states), ["1", "2", "3"]);
  });

  test("按 id 出队；找不到就原样返回同一个槽", () => {
    let states = seed(msg("1", "甲"), msg("2", "乙"));
    states = dequeue(states, "A", "1");
    assert.deepEqual(ids(states), ["2"]);
    const before = states;
    assert.equal(dequeue(states, "A", "不存在"), before);
  });

  test("挪位按 id——下标会随投递前移，那正是旧实现每次连续操作都落空的原因", () => {
    let states = seed(msg("1", "甲"), msg("2", "乙"), msg("3", "丙"));
    // 把丙放到甲前面
    states = moveQueued(states, "A", "3", "1", "before");
    assert.deepEqual(ids(states), ["3", "1", "2"]);
    // 再把丙放到乙后面
    states = moveQueued(states, "A", "3", "2", "after");
    assert.deepEqual(ids(states), ["1", "2", "3"]);
  });

  test("挪位：向下拖时的差一格——源抽走后目标位置前移", () => {
    let states = seed(msg("1", "甲"), msg("2", "乙"), msg("3", "丙"));
    states = moveQueued(states, "A", "1", "2", "after");
    assert.deepEqual(ids(states), ["2", "1", "3"]);
  });

  test("挪到原位 / 挪到自己 / 目标不存在：都不动槽", () => {
    const states = seed(msg("1", "甲"), msg("2", "乙"));
    assert.equal(moveQueued(states, "A", "1", "1", "before"), states);
    assert.equal(moveQueued(states, "A", "1", "2", "before"), states);
    assert.equal(moveQueued(states, "A", "2", "1", "after"), states);
    assert.equal(moveQueued(states, "A", "1", "没这条", "before"), states);
  });

  test("撤回一条不影响其他条的身份——id 稳定，不像下标会整体前移", () => {
    let states = seed(msg("1", "甲"), msg("2", "乙"), msg("3", "丙"));
    states = dequeue(states, "A", "2");
    assert.deepEqual(ids(states), ["1", "3"]);
    // 丙仍然是丙：拿它的 id 去挪，照样命中
    states = moveQueued(states, "A", "3", "1", "before");
    assert.deepEqual(ids(states), ["3", "1"]);
  });
});

describe("子会话 PR4a：channel 队列条目", () => {
  const channelMsg = (id: string, over: Partial<ChannelMessage> = {}): ChannelMessage => ({
    id,
    from: "child",
    author: "model",
    kind: "question",
    text: "焦点描边用哪个 token？",
    delivery: "followUp",
    createdAt: 1000,
    ...over,
  });
  const item = (id: string, childId = "child-1"): Extract<QueuedMessage, { kind: "channel" }> => ({
    id,
    kind: "channel",
    childId,
    childWorkbench: `/wb/${childId}`,
    message: channelMsg(id),
  });

  test("enqueue 落到队尾，与 text 同一套队列——channel 条目按 message.id 认身份", () => {
    let states = enqueue(new Map(), "parent-1", item("m1"));
    states = enqueue(states, "parent-1", item("m2"));
    assert.deepEqual(
      states.get("parent-1")?.queued.map((entry) => entry.id),
      ["m1", "m2"],
    );
  });

  test("enqueueChannelMessage 按 id 去重：同一条 message.id 重复到达不二次入队", () => {
    let states = enqueueChannelMessage(new Map(), "parent-1", item("m1"));
    const after = enqueueChannelMessage(states, "parent-1", item("m1"));
    assert.equal(after, states); // 同一引用：判定「没有变化」的调用方据此短路
    assert.deepEqual(after.get("parent-1")?.queued.map((entry) => entry.id), ["m1"]);

    // 不同 id 正常入队
    states = enqueueChannelMessage(after, "parent-1", item("m2"));
    assert.deepEqual(states.get("parent-1")?.queued.map((entry) => entry.id), ["m1", "m2"]);
  });

  test("投递失败 requeueFront：按原顺序回队首，新到消息排后，重复 id 不翻倍", () => {
    let states = enqueue(new Map(), "parent-1", item("m3"));
    states = requeueFront(states, "parent-1", [item("m1"), item("m2")]);
    assert.deepEqual(states.get("parent-1")?.queued.map((entry) => entry.id), ["m1", "m2", "m3"]);
    states = requeueFront(states, "parent-1", [item("m2"), item("m1")]);
    assert.deepEqual(states.get("parent-1")?.queued.map((entry) => entry.id), ["m2", "m1", "m3"]);
  });

  test("nextDeliverable 对 channel 条目的规则同 text：只认 phase idle", () => {
    const idleStates = enqueue(new Map(), "parent-1", item("m1"));
    const idleEntry = idleStates.get("parent-1")!;
    assert.equal(nextDeliverable(idleEntry)?.id, "m1");

    const turnEntry: SessionEntry = { ...idleEntry, phase: "turn" };
    assert.equal(nextDeliverable(turnEntry), null);
  });
});

describe("nextDeliverable —— 投递节奏归我们，一次只放一条", () => {
  const entryWith = (
    phase: SessionEntry["phase"],
    queued: QueuedMessage[],
  ): SessionEntry => ({ ...EMPTY_ENTRY, phase, queued });

  test("空闲且队列非空：放队首", () => {
    const head = nextDeliverable(entryWith("idle", [{ id: "1", kind: "text", text: "甲" }]));
    assert.equal(head?.id, "1");
  });

  test("空队列：null", () => {
    assert.equal(nextDeliverable(entryWith("idle", [])), null);
  });

  test("压缩中：一律不放——pi 压缩时连入队入口都关着", () => {
    assert.equal(
      nextDeliverable(entryWith("compaction", [{ id: "1", kind: "text", text: "甲" }])),
      null,
    );
  });

  test("轮跑着：普通消息也不放——一次只跑一轮，等这轮结束的 phase 事件", () => {
    assert.equal(
      nextDeliverable(entryWith("turn", [{ id: "1", kind: "text", text: "甲" }])),
      null,
    );
  });

  test("compact 项要求完全空闲：非 idle 一律不放", () => {
    assert.equal(nextDeliverable(entryWith("turn", [{ id: "c", kind: "compact" }])), null);
    assert.equal(nextDeliverable(entryWith("idle", [{ id: "c", kind: "compact" }]))?.id, "c");
  });
});

describe("markAllIdle —— runtime 没了，相位归位但不丢通道待投", () => {
  test("text / compact 清空，channel 保留在 QueueStrip，无需刷新才找回", () => {
    const channel: QueuedMessage = {
      id: "channel-1",
      kind: "channel",
      childId: "child-1",
      childWorkbench: "/wb/child-1",
      message: {
        id: "channel-1",
        from: "child",
        author: "model",
        kind: "done",
        text: "完成了",
        delivery: "followUp",
        createdAt: 1,
      },
    };
    let states = enqueue(new Map(), "A", { id: "1", kind: "text", text: "甲" });
    states = enqueue(states, "A", { id: "2", kind: "compact" });
    states = enqueue(states, "A", channel);
    states = markAllIdle(states);
    assert.deepEqual(states.get("A")?.queued.map((item) => item.id), ["channel-1"]);
    assert.equal(states.get("A")?.phase, "idle");
  });
});


// ── 回合失败标注（重试耗尽标在对话里，不放输入框上方） ──

describe("turnError —— 回合失败标注的进出槽", () => {
  test("failed(turn) 进槽：phase 归位、标注留档", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, {
      type: "failed",
      sessionId: "A",
      message: "重试 3 次后仍失败：fetch failed",
      turn: true,
    });
    const entry = states.get("A");
    assert.equal(entry?.phase, "idle");
    assert.deepEqual(entry?.turnError, { message: "重试 3 次后仍失败：fetch failed" });
  });

  test("failed(turn) 带额度提示：结构化事实原样进槽，句子留给渲染层", () => {
    const quota = { kind: "5h" as const, label: "5-hour window", resetsAt: 1_900_000_000_000 };
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, {
      type: "failed",
      sessionId: "A",
      message: "429 {\"error\":\"insufficient_quota\"}",
      turn: true,
      quota,
    });
    // 原文与事实都在：主进程不做文案，槽里也不存拼好的句子
    assert.deepEqual(states.get("A")?.turnError, {
      message: "429 {\"error\":\"insufficient_quota\"}",
      quota,
    });
  });

  test("failed 不带 turn：槽里不产生标注（操作级失败走全局红字），归位照旧", () => {
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, { type: "failed", sessionId: "A", message: "两本账对不上" });
    assert.equal(states.get("A")?.phase, "idle");
    assert.equal(states.get("A")?.turnError, null);
  });

  test("落定的 idle phase 事件不清标注——failed 之后紧随的 agent_settled 不能抹掉它", () => {
    // 先建槽（真实时序里这轮一直在跑、槽早就在了），再 failed(turn)，再落定
    let states = applyAgentEvent(new Map(), { type: "phase", sessionId: "A", phase: "turn" });
    states = applyAgentEvent(states, {
      type: "failed",
      sessionId: "A",
      message: "重试 3 次后仍失败：fetch failed",
      turn: true,
    });
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "idle" });
    assert.deepEqual(states.get("A")?.turnError, { message: "重试 3 次后仍失败：fetch failed" });
  });

  test("新一轮开跑即清：phase turn / compaction 与乐观置 turn 都算", () => {
    const base = applyAgentEvent(new Map(), {
      type: "failed",
      sessionId: "A",
      message: "重试 3 次后仍失败：fetch failed",
      turn: true,
    });
    assert.equal(
      applyAgentEvent(base, { type: "phase", sessionId: "A", phase: "turn" }).get("A")?.turnError,
      null,
    );
    assert.equal(
      applyAgentEvent(base, { type: "phase", sessionId: "A", phase: "compaction" }).get("A")
        ?.turnError,
      null,
    );
    assert.equal(setEntryPhase(base, "A", "turn").get("A")?.turnError, null);
  });

  test("seedFromDisk 清标注：盘上没有 ephemeral 的失败", () => {
    let states = applyAgentEvent(new Map(), {
      type: "failed",
      sessionId: "A",
      message: "重试 3 次后仍失败：fetch failed",
      turn: true,
    });
    states = seedFromDisk(states, "A", [userItem("u1", 1000)]);
    assert.equal(states.get("A")?.turnError, null);
  });
});

// ── A-1 回归：关掉应用重开，底栏不该是空的（wafo 2026-09-03 实测）──

describe("seedFromDisk 播种用量", () => {
  test("盘上有快照就放回槽——否则重开应用底栏是空的，而账本明明还在", () => {
    const snapshot = stats({ contextUsage: { tokens: 18200, contextWindow: 200_000, percent: 9 } });
    const states = seedFromDisk(new Map(), "A", [], snapshot);
    assert.deepEqual(states.get("A")?.stats, snapshot);
  });

  test("旧会话没有快照：槽里是 null，环只画底环", () => {
    assert.equal(seedFromDisk(new Map(), "A", []).get("A")?.stats, null);
  });

  test("唤醒后 agent 推的真累计覆盖盘上的快照", () => {
    let states = seedFromDisk(new Map(), "A", [], stats({ cost: 0.001 }));
    states = applyAgentEvent(states, {
      type: "stats",
      sessionId: "A",
      stats: stats({ cost: 0.5 }),
    });
    assert.equal(states.get("A")?.stats?.cost, 0.5);
  });
});

describe("意图系统的槽位（实验功能 intent-system）", () => {
  test("intentRecall 流事件归约运行卡；终态记录落桶并收摊运行卡（同 turn 只留最后一张）", () => {
    let states = createSessionStates();
    states = applyAgentEvent(states, {
      type: "intentRecall",
      sessionId: "s1",
      turnId: "t1",
      event: { type: "gate", needIntent: true, why: "需要", forced: false },
    });
    assert.deepEqual(states.get("s1")?.intentRun?.turnId, "t1");
    assert.deepEqual(states.get("s1")?.intentRun?.gate?.needIntent, true);
    const record: IntentRecallRecord = {
      role: "intent-recall",
      id: "c1",
      turnId: "t1",
      status: "done",
      runId: "r1",
      timestamp: 1,
      startedAt: 1,
      finishedAt: 2,
      scene: null,
      qaTotal: null,
      passed: null,
      budgetMs: null,
      peak: false,
      timings: null,
      summary: null,
      selected: [],
      ask: [],
      error: null,
      halted: null,
      skipped: null,
      gateWhy: null,
    };
    states = applyAgentEvent(states, { type: "intentRecallRecord", sessionId: "s1", record });
    assert.deepEqual(states.get("s1")?.intentRun, null);
    assert.deepEqual(states.get("s1")?.intentRecalls.length, 1);
  });

  test("乐观回显：真回显（item_started user）一到即清；phase idle 与失败归位也清", () => {
    let states = setPendingEcho(createSessionStates(), "s1", ["第一句"]);
    assert.deepEqual(states.get("s1")?.pendingEcho?.blocks, ["第一句"]);
    // 同拍置 turn 后真回显到达 → 清
    states = applyAgentEvent(states, {
      type: "progress",
      sessionId: "s1",
      progress: {
        type: "item_started",
        item: { role: "user", id: "u1", content: [{ type: "text", text: "第一句" }], timestamp: 1 },
      },
    });
    assert.deepEqual(states.get("s1")?.pendingEcho, null);
    // 提交失败归位（乐观置 turn 后 setEntryPhase idle）也清——不留鬼影
    states = setPendingEcho(states, "s1", ["第二句"]);
    states = setEntryPhase(states, "s1", "idle");
    assert.deepEqual(states.get("s1")?.pendingEcho, null);
  });

  test("意图卡混排：同毫秒时排在它服务的 user 之后（界碑在前的老规则对它相反）", () => {
    const user = { role: "user" as const, id: "u1", content: [{ type: "text" as const, text: "问" }], timestamp: 100 };
    const recall: IntentRecallRecord = {
      role: "intent-recall",
      id: "c1",
      turnId: "u1",
      status: "done",
      runId: "r1",
      timestamp: 100,
      startedAt: 100,
      finishedAt: 101,
      scene: null,
      qaTotal: null,
      passed: null,
      budgetMs: null,
      peak: false,
      timings: null,
      summary: null,
      selected: [],
      ask: [],
      error: null,
      halted: null,
      skipped: null,
      gateWhy: null,
    };
    // 故意倒序传入（卡在前、气泡在后）：混排必须把卡排到气泡之后
    const merged = mergeSideRecords([], [], [], [], [], [user], [recall]);
    assert.deepEqual(merged.map((record) => record.role), ["user", "intent-recall"]);
  });
});

// ── 源侧分页：更早的一页并到窗口前面（prependOlder）──

describe("prependOlder / setOlderLoading —— 源侧分页向前的方向", () => {
  /** 尾窗种子：窗口 = [u3, a3]，外面还有更早的 */
  const tailSeed = (): SessionStates =>
    seedFromDisk(new Map(), "A", [userItem("u3", 3000), userItem("u4", 4000)], null, { hasMore: true, compactionsBefore: 0 });

  test("并进前面：顺序不乱（更早的在前）、锚点移到新页头一条、hasMore 跟着回执走", () => {
    const seeded = tailSeed();
    assert.equal(seeded.get("A")?.window.firstId, "u3");

    const next = prependOlder(seeded, "A", [userItem("u1", 1000), userItem("u2", 2000)], { hasMore: true });
    assert.deepEqual(selectTranscript(next.get("A")!.transcript).map((item) => item.id), ["u1", "u2", "u3", "u4"]);
    assert.equal(next.get("A")?.window.firstId, "u1");
    assert.equal(next.get("A")?.window.hasMore, true);
    // 原状态不被就地改写（reducer 是纯函数）
    assert.deepEqual(selectTranscript(seeded.get("A")!.transcript).map((item) => item.id), ["u3", "u4"]);
  });

  test("去重：页里混进已经加载过的记录时不重复进列", () => {
    const seeded = tailSeed();
    const next = prependOlder(
      seeded,
      "A",
      [userItem("u1", 1000), userItem("u2", 2000), userItem("u3", 3000), userItem("u1", 1000)],
      { hasMore: false },
    );
    assert.deepEqual(selectTranscript(next.get("A")!.transcript).map((item) => item.id), ["u1", "u2", "u3", "u4"]);
    assert.equal(next.get("A")?.window.firstId, "u1");
    assert.equal(next.get("A")?.window.hasMore, false);
  });

  test("压缩次数：窗口外的界碑算进总数；拉进更早一页时从窗口外挪进窗口，总数不变", () => {
    // 窗口里一块界碑，窗口外还有两块
    const seeded = seedFromDisk(new Map(), "A", [compacted("c3", 2500), userItem("u3", 3000)], null, {
      hasMore: true,
      compactionsBefore: 2,
    });
    assert.equal(compactionCount(seeded.get("A")!), 3);
    // 更早一页带回其中一块
    const next = prependOlder(seeded, "A", [compacted("c2", 1500), userItem("u2", 2000)], { hasMore: true });
    assert.equal(next.get("A")?.window.compactionsBefore, 1);
    assert.equal(next.get("A")?.compactions.length, 2);
    assert.equal(compactionCount(next.get("A")!), 3);
    // 实时压缩：事件进槽，总数 +1
    const live = applyAgentEvent(next, { type: "compaction", sessionId: "A", record: compacted("c4", 5000) });
    assert.equal(compactionCount(live.get("A")!), 4);
  });

  test("压缩次数：不给分页信息（全量种子）时只数窗口里的，空槽为 0", () => {
    const seeded = seedFromDisk(new Map(), "A", [compacted("c1", 1500), userItem("u1", 2000)]);
    assert.equal(compactionCount(seeded.get("A")!), 1);
    assert.equal(compactionCount(EMPTY_ENTRY), 0);
  });

  test("空页（锚点对不上盘）：记录不动、hasMore 归假、锚点保持", () => {
    const seeded = tailSeed();
    const next = prependOlder(seeded, "A", [], { hasMore: false });
    assert.deepEqual(selectTranscript(next.get("A")!.transcript).map((item) => item.id), ["u3", "u4"]);
    assert.equal(next.get("A")?.window.firstId, "u3");
    assert.equal(next.get("A")?.window.hasMore, false);
  });

  test("侧记录一起前置：界碑 / 通道标记 / 轮尾账 / 意图卡进各自的桶", () => {
    const seeded = seedFromDisk(new Map(), "A", [userItem("u5", 5000)], null, { hasMore: true, compactionsBefore: 0 });
    const fileTurn: FileTurnRecord = {
      role: "file-turn",
      id: "f1",
      timestamp: 1500,
      changes: [],
      webArtifacts: ["/w/out/report.html"],
    };
    const recall: IntentRecallRecord = {
      role: "intent-recall",
      id: "c1",
      turnId: "u2",
      status: "done",
      runId: "r1",
      timestamp: 2000,
      startedAt: 2000,
      finishedAt: 2001,
      scene: null,
      qaTotal: null,
      passed: null,
      budgetMs: null,
      peak: false,
      timings: null,
      summary: null,
      selected: [],
      ask: [],
      error: null,
      halted: null,
      skipped: null,
      gateWhy: null,
    };
    const next = prependOlder(
      seeded,
      "A",
      [userItem("u2", 2000), channelMark("k1", 1200), compacted("cp1", 1100), fileTurn, recall],
      { hasMore: false },
    );
    const entry = next.get("A")!;
    assert.deepEqual(entry.compactions.map((record) => record.id), ["cp1"]);
    assert.deepEqual(entry.marks.map((record) => record.id), ["k1"]);
    assert.deepEqual(entry.fileTurns.map((record) => record.id), ["f1"]);
    assert.equal(entry.fileTurns[0]?.webArtifacts?.[0], "/w/out/report.html");
    assert.deepEqual(entry.intentRecalls.map((record) => record.id), ["c1"]);
    // 混排后仍是时间序（界碑与标记在 user 之前、卡在 user 之后）
    const merged = mergeSideRecords(
      entry.compactions,
      entry.marks,
      entry.fileTurns,
      entry.reverts,
      entry.undos,
      selectTranscript(entry.transcript),
      entry.intentRecalls,
    );
    assert.deepEqual(roles(merged), ["compacted", "channel-mark", "file-turn", "user", "intent-recall", "user"]);
  });

  test("尾部实时累积不动：prepend 不洗掉流式中的 progress 条目与 ephemeral 槽", () => {
    let states = tailSeed();
    states = applyAgentEvent(states, progress("A", assistantDone("a9", "正在答")));
    states = applyAgentEvent(states, { type: "phase", sessionId: "A", phase: "turn" });
    const next = prependOlder(states, "A", [userItem("u1", 1000)], { hasMore: true });
    const entry = next.get("A")!;
    assert.deepEqual(selectTranscript(entry.transcript).map((item) => item.id), ["u1", "u3", "u4", "a9"]);
    assert.equal(entry.phase, "turn");
  });

  test("槽不在了（会话被删 / 回到首页）就原样返回，不凭空造槽", () => {
    const seeded = tailSeed();
    const next = prependOlder(seeded, "B", [userItem("u1", 1000)], { hasMore: true });
    assert.equal(next, seeded);
    assert.deepEqual([...next.keys()], ["A"]);
  });

  test("prepend 落定即清 loading（顶部那行「正在加载更早的消息…」跟着收）", () => {
    const loading = setOlderLoading(tailSeed(), "A", true);
    assert.equal(loading.get("A")?.window.loading, true);
    const next = prependOlder(loading, "A", [userItem("u1", 1000)], { hasMore: false });
    assert.equal(next.get("A")?.window.loading, false);
  });

  test("setOlderLoading：同值 / 槽不在都返回原引用（不白激一次渲染）", () => {
    const seeded = tailSeed();
    assert.equal(setOlderLoading(seeded, "A", false), seeded);
    assert.equal(setOlderLoading(seeded, "B", true), seeded);
    const on = setOlderLoading(seeded, "A", true);
    assert.notEqual(on, seeded);
    assert.equal(on.get("A")?.window.loading, true);
    assert.equal(seeded.get("A")?.window.loading, false);
  });
});

// ── 窗口中途起来（切液态玻璃重开窗口 / Cmd+R 刷新）：接上在跑的会话 ──

describe("seedUnderLive / applyLivePhases —— 中途起来的窗口接上在跑的会话", () => {
  /** 新窗口刚起来只收到这一轮后半截：a2 正在流式（还没落盘） */
  const liveOnly = (): SessionStates =>
    applyAgentEvent(createSessionStates(), {
      type: "progress",
      sessionId: "A",
      progress: { ...assistantDone("a2", "后半截"), type: "item_updated" },
    } as AgentEvent);

  test("事件就地建的槽没种过盘、phase 停在 idle（这正是 bug 的起点）", () => {
    const states = liveOnly();
    assert.equal(states.get("A")?.seeded, false);
    assert.equal(states.get("A")?.phase, "idle");
  });

  test("打开时把盘上的历史补到实时内容前面：顺序对、不重复、流式那条还在", () => {
    // 盘上：u1 a1 是更早的往来，u2 是这一轮的用户消息；a2 还没落盘
    const disk = [userItem("u1", 1000), { ...assistantDone("a1", "早先的回答").item, timestamp: 1500 }, userItem("u2", 2000)];
    const next = seedUnderLive(liveOnly(), "A", disk, null, { hasMore: true, compactionsBefore: 0 });
    const entry = next.get("A")!;
    assert.deepEqual(selectTranscript(entry.transcript).map((item) => item.id), ["u1", "a1", "u2", "a2"]);
    assert.equal(entry.seeded, true);
    assert.equal(entry.window.firstId, "u1");
    assert.equal(entry.window.hasMore, true);
  });

  test("窗口起来后才落盘的条目（槽里已有）按 id 去重，轮尾文件卡同理", () => {
    let states = liveOnly();
    states = applyAgentEvent(states, progress("A", assistantDone("a2", "说完了")));
    states = applyAgentEvent(states, { type: "fileTurnView", sessionId: "A", turnId: "ft1", changes: [{ path: "/x", added: 1, removed: 0 }] } as AgentEvent);
    const fileTurn: FileTurnRecord = { role: "file-turn", id: "ft1", timestamp: 3000, changes: [] };
    const disk: SessionRecord[] = [userItem("u2", 2000), { ...assistantDone("a2", "说完了").item, timestamp: 2500 }, fileTurn];
    const entry = seedUnderLive(states, "A", disk).get("A")!;
    assert.deepEqual(selectTranscript(entry.transcript).map((item) => item.id), ["u2", "a2"]);
    assert.equal(entry.fileTurns.length, 1);
  });

  test("种过盘的槽不再动；槽不在就整槽种", () => {
    const seeded = seedFromDisk(new Map(), "A", [userItem("u1", 1000)]);
    assert.equal(seedUnderLive(seeded, "A", [userItem("u0", 500)]), seeded);
    const fresh = seedUnderLive(new Map(), "B", [userItem("u1", 1000)]);
    assert.equal(fresh.get("B")?.seeded, true);
    assert.deepEqual(selectTranscript(fresh.get("B")!.transcript).map((item) => item.id), ["u1"]);
  });

  test("盘上什么都没补到（本窗口新开的会话）：分页锚点不动", () => {
    let states = applyAgentEvent(createSessionStates(), progress("A", assistantDone("a1", "x")));
    states = seedUnderLive(states, "A", [{ ...assistantDone("a1", "x").item }], null, { hasMore: true, compactionsBefore: 0 });
    assert.equal(states.get("A")?.window.firstId, null);
    assert.equal(states.get("A")?.window.hasMore, false);
  });

  test("live-phases 把没收到 phase 事件的槽标成在跑；压缩照实标", () => {
    const next = applyLivePhases(liveOnly(), { A: "turn", B: "compaction", C: "retry" });
    assert.equal(next.get("A")?.phase, "turn");
    assert.equal(next.get("B")?.phase, "compaction");
    assert.equal(next.get("C")?.phase, "turn");
  });

  test("回执在路上时已经报过 idle 的会话不被倒回在跑", () => {
    const states = applyAgentEvent(liveOnly(), { type: "phase", sessionId: "A", phase: "idle" });
    assert.equal(applyLivePhases(states, { A: "turn" }).get("A")?.phase, "idle");
  });
});

describe("沙箱交接 banner 的槽位（PR7）", () => {
  test("ask 挂上，state 同 id 清掉并留下结局", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseHandoffAsk",
      sessionId: "s1",
      handoffId: "call-1",
      reason: "sign in",
      askedAt: 10,
    });
    assert.equal(states.get("s1")?.computerUseHandoff?.handoffId, "call-1");
    assert.equal(states.get("s1")?.computerUseHandoffResult, null);

    states = applyAgentEvent(states, {
      type: "computerUseHandoffState",
      sessionId: "s1",
      handoffId: "call-1",
      decision: "done",
      source: "answered",
      at: 20,
    });
    assert.equal(states.get("s1")?.computerUseHandoff, null);
    assert.equal(states.get("s1")?.computerUseHandoffResult?.decision, "done");
  });

  test("陈旧 handoffId 不清新卡、不覆盖新卡的结局", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseHandoffAsk",
      sessionId: "s1",
      handoffId: "new",
      reason: "captcha",
      askedAt: 10,
    });
    states = applyAgentEvent(states, {
      type: "computerUseHandoffState",
      sessionId: "s1",
      handoffId: "old",
      decision: "done",
      source: "answered",
      at: 20,
    });
    assert.equal(states.get("s1")?.computerUseHandoff?.handoffId, "new");
    assert.equal(states.get("s1")?.computerUseHandoffResult, null);
  });

  test("session 切换不串卡：另一条会话的 state 不动这一条", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseHandoffAsk",
      sessionId: "A",
      handoffId: "a1",
      reason: "A 的登录",
      askedAt: 10,
    });
    states = applyAgentEvent(states, {
      type: "computerUseHandoffAsk",
      sessionId: "B",
      handoffId: "b1",
      reason: "B 的验证码",
      askedAt: 11,
    });
    states = applyAgentEvent(states, {
      type: "computerUseHandoffState",
      sessionId: "B",
      handoffId: "b1",
      decision: "cancelled",
      source: "cancelled",
      at: 12,
    });
    assert.equal(states.get("A")?.computerUseHandoff?.handoffId, "a1");
    assert.equal(states.get("B")?.computerUseHandoff, null);
  });

  test("新卡出现时收起上一张的结局尾巴", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseHandoffAsk",
      sessionId: "s1",
      handoffId: "first",
      reason: "x",
      askedAt: 1,
    });
    states = applyAgentEvent(states, {
      type: "computerUseHandoffState",
      sessionId: "s1",
      handoffId: "first",
      decision: "done",
      source: "answered",
      at: 2,
    });
    states = applyAgentEvent(states, {
      type: "computerUseHandoffAsk",
      sessionId: "s1",
      handoffId: "second",
      reason: "y",
      askedAt: 3,
    });
    assert.equal(states.get("s1")?.computerUseHandoffResult, null);
    assert.equal(states.get("s1")?.computerUseHandoff?.handoffId, "second");
  });
});

describe("电脑使用授权的槽位（2026-11-27）", () => {
  test("确认行的进与出：ask 事件挂上，带同一 requestId 的状态事件把它清掉", () => {
    let states = createSessionStates();
    states = applyAgentEvent(states, {
      type: "computerUseConsentAsk",
      sessionId: "s1",
      requestId: "s1:consent:1",
      action: "screenshot",
      askedAt: 1,
    });
    assert.equal(states.get("s1")?.computerUseConsentAsk?.requestId, "s1:consent:1");
    assert.equal(states.get("s1")?.computerUseConsent, null, "问到之前还没有状态镜像");

    states = applyAgentEvent(states, {
      type: "computerUseConsentState",
      sessionId: "s1",
      state: "allowed",
      source: "answered",
      requestId: "s1:consent:1",
    });
    assert.equal(states.get("s1")?.computerUseConsentAsk, null);
    assert.equal(states.get("s1")?.computerUseConsent, "allowed");
  });

  test("陈旧的 requestId 不清别的提问；撤销 / 急停（无 requestId）收掉挂起的确认行", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseConsentAsk",
      sessionId: "s1",
      requestId: "s1:consent:2",
      action: "click",
      askedAt: 1,
    });
    // 别的号（上一轮的迟到回答）不动这一行
    states = applyAgentEvent(states, {
      type: "computerUseConsentState",
      sessionId: "s1",
      state: "denied",
      source: "timeout",
      requestId: "s1:consent:1",
    });
    assert.equal(states.get("s1")?.computerUseConsentAsk?.requestId, "s1:consent:2");
    assert.equal(states.get("s1")?.computerUseConsent, "denied");
    // 撤销：状态回 unset，挂起的那一行一起收掉
    states = applyAgentEvent(states, {
      type: "computerUseConsentState",
      sessionId: "s1",
      state: "unset",
      source: "revoked",
    });
    assert.equal(states.get("s1")?.computerUseConsentAsk, null);
    assert.equal(states.get("s1")?.computerUseConsent, "unset");
  });

  test("事件给还没建槽的会话时就地建槽（renderer 重载后照样开始累积）", () => {
    const states = applyAgentEvent(createSessionStates(), {
      type: "computerUseConsentState",
      sessionId: "fresh",
      state: "denied",
      source: "unavailable",
    });
    assert.equal(states.get("fresh")?.computerUseConsent, "denied");
    assert.equal(states.get("fresh")?.computerUseConsentAsk, null);
  });
});

describe("电脑使用授权的槽位（2026-11-27 验收后）", () => {
  test("本轮结束：askCancelled 撤掉确认行，但授权状态一个字节都不动（不是拒绝）", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseConsentAsk",
      sessionId: "s1",
      requestId: "s1:consent:9",
      action: "click",
      askedAt: 1,
    });
    states = applyAgentEvent(states, {
      type: "computerUseConsentAskCancelled",
      sessionId: "s1",
      requestId: "s1:consent:9",
      reason: "turn-ended",
    });
    assert.equal(states.get("s1")?.computerUseConsentAsk, null);
    assert.equal(states.get("s1")?.computerUseConsent, null, "没有写状态：它不是拒绝");
  });

  test("陈旧的 askCancelled（requestId 对不上）不动现在那一行", () => {
    let states = applyAgentEvent(createSessionStates(), {
      type: "computerUseConsentAsk",
      sessionId: "s1",
      requestId: "s1:consent:2",
      action: "click",
      askedAt: 1,
    });
    states = applyAgentEvent(states, {
      type: "computerUseConsentAskCancelled",
      sessionId: "s1",
      requestId: "s1:consent:1",
      reason: "turn-ended",
    });
    assert.equal(states.get("s1")?.computerUseConsentAsk?.requestId, "s1:consent:2");
  });

  /**
   * G：两个会话同时有待答授权。各自槽里的提问互不覆盖——回答 / 超时 / 取消一条，
   * 另一条原样挂着（结果按 session + requestId 隔离，不串会话）。
   */
  test("两个会话同时待答：回答 / 超时一条不串另一条，后台槽里的提问不被视图切换盖掉", () => {
    let states = createSessionStates();
    states = applyAgentEvent(states, {
      type: "computerUseConsentAsk",
      sessionId: "A",
      requestId: "A:consent:1",
      action: "screenshot",
      askedAt: 10,
    });
    states = applyAgentEvent(states, {
      type: "computerUseConsentAsk",
      sessionId: "B",
      requestId: "B:consent:1",
      action: "click",
      askedAt: 20,
    });
    assert.equal(states.get("A")?.computerUseConsentAsk?.requestId, "A:consent:1");
    assert.equal(states.get("B")?.computerUseConsentAsk?.requestId, "B:consent:1");
    // 打开别的会话只种历史：不会把后台槽里挂着的提问清掉
    states = applyAgentEvent(states, {
      type: "computerUseConsentState",
      sessionId: "B",
      state: "allowed",
      source: "answered",
      requestId: "B:consent:1",
    });
    assert.equal(states.get("B")?.computerUseConsentAsk, null);
    assert.equal(states.get("B")?.computerUseConsent, "allowed");
    assert.equal(states.get("A")?.computerUseConsentAsk?.requestId, "A:consent:1", "A 仍在等回答");
    assert.equal(states.get("A")?.computerUseConsent, null, "A 的状态没被 B 的结果改掉");
    // A 超时按拒绝结掉：B 的镜像不受影响
    states = applyAgentEvent(states, {
      type: "computerUseConsentState",
      sessionId: "A",
      state: "denied",
      source: "timeout",
      requestId: "A:consent:1",
    });
    assert.equal(states.get("A")?.computerUseConsentAsk, null);
    assert.equal(states.get("A")?.computerUseConsentSource, "timeout");
    assert.equal(states.get("B")?.computerUseConsent, "allowed", "B 的结果不被 A 的超时覆盖");
  });

  test("后台会话的取消只撤自己那一条（按 requestId）；seedUnderLive 保留挂在槽里的提问", () => {
    let states = createSessionStates();
    states = applyAgentEvent(states, {
      type: "computerUseConsentAsk",
      sessionId: "A",
      requestId: "A:consent:1",
      action: "screenshot",
      askedAt: 10,
    });
    states = applyAgentEvent(states, {
      type: "computerUseConsentAsk",
      sessionId: "B",
      requestId: "B:consent:1",
      action: "click",
      askedAt: 20,
    });
    // B 的轮结束：只撤 B；A 的确认行还在
    states = applyAgentEvent(states, {
      type: "computerUseConsentAskCancelled",
      sessionId: "B",
      requestId: "B:consent:1",
      reason: "turn-ended",
    });
    assert.equal(states.get("B")?.computerUseConsentAsk, null);
    assert.equal(states.get("B")?.computerUseConsent, null, "取消不是拒绝：不写状态");
    assert.equal(states.get("A")?.computerUseConsentAsk?.requestId, "A:consent:1");
    // 打开后台会话时把盘上历史补到实时前面：挂起的提问必须留着
    states = seedUnderLive(states, "A", [], null);
    assert.equal(states.get("A")?.computerUseConsentAsk?.requestId, "A:consent:1");
  });
});
