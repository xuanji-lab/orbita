import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../shared/agent-ipc.ts";
import { FEATURE_IDS } from "../shared/settings.ts";
import type { RunnerTurnInput } from "../shared/remote-agent.ts";
import { createLinkedSink, linkedSubmit, resultLine, streamLinesOf } from "./linked-runner-core.ts";

const SID = "a7f3c1d2-4b8e-4f21-9c3a-0d1e2f3a4b5c";

const progress = (p: Extract<AgentEvent, { type: "progress" }>["progress"]): AgentEvent => ({ type: "progress", sessionId: SID, progress: p });

const assistant = {
  id: "a1",
  role: "assistant" as const,
  content: [{ type: "text" as const, text: "说完了" }],
  model: { provider: "canned", id: "m" },
  timestamp: 2000,
  status: "complete" as const,
  stopReason: "stop" as const,
};

const input: RunnerTurnInput = {
  sessionId: SID,
  turnId: "0123456789ab",
  text: "你好",
  cwd: "/work",
  attached: ["/data"],
  workspaceName: "W",
  provider: { id: "canned", api: "openai-completions", baseUrl: "https://example.invalid/v1", apiKey: "sk-x", models: [{ id: "m" }] },
  modelId: "m",
  thinkingLevel: "off",
  piSessionDir: "/s/pi",
  attachmentsDir: "/s/att",
  logPath: "/s/log.jsonl",
  eventsPath: "/s/ev.ndjson",
  protectedPaths: ["/s"],
};

describe("执行器的事件文件（与 Claude Code 的 stream-json 同形）", () => {
  test("助手消息开头 → message_start；正文与思考的增量 → content_block_delta；别的不写", () => {
    assert.deepEqual(streamLinesOf(progress({ type: "item_started", item: assistant })).map((line) => JSON.parse(line)), [
      { type: "stream_event", event: { type: "message_start", message: { id: "a1" } } },
    ]);
    const text = streamLinesOf(progress({ type: "assistant_delta", messageId: "a1", contentIndex: 2, kind: "text", delta: "字" }));
    assert.deepEqual(JSON.parse(text[0] ?? ""), { type: "stream_event", event: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "字" } } });
    const thinking = streamLinesOf(progress({ type: "assistant_delta", messageId: "a1", contentIndex: 0, kind: "thinking", delta: "想" }));
    assert.deepEqual(JSON.parse(thinking[0] ?? "").event.delta, { type: "thinking_delta", thinking: "想" });
    assert.deepEqual(streamLinesOf(progress({ type: "assistant_delta", messageId: "a1", contentIndex: 0, kind: "text", delta: "" })), []);
    assert.deepEqual(streamLinesOf({ type: "phase", sessionId: SID, phase: "idle" } as AgentEvent), []);
  });

  test("结局行：失败带原因，正常与被停是空的", () => {
    assert.deepEqual(JSON.parse(resultLine(null)), { type: "result", is_error: false, result: "" });
    assert.deepEqual(JSON.parse(resultLine("401 bad key")), { type: "result", is_error: true, result: "401 bad key" });
  });
});

describe("开轮命令", () => {
  test("linked：功能组全关、没有技能与 MCP、附加文件夹照给、会话目录受保护", () => {
    const submit = linkedSubmit(input);
    assert.equal(submit.linked, true);
    assert.deepEqual(submit.featuresOff, [...FEATURE_IDS]);
    assert.deepEqual(submit.skillsDirs, []);
    assert.deepEqual(submit.mcpServers, {});
    assert.deepEqual(submit.directories, { attached: ["/data"], workbench: "" });
    assert.deepEqual(submit.protectedPaths, ["/s"]);
    assert.equal("piSessionFile" in submit, false);
    assert.equal(linkedSubmit({ ...input, piSessionFile: "/s/pi/b.jsonl" }).piSessionFile, "/s/pi/b.jsonl");
    assert.equal(linkedSubmit({ ...input, workspaceName: "" }).workspaceId, null);
  });
});

describe("落盘", () => {
  test("记录进转录、增量进事件文件；别的会话的事件不收；失败的原因写进结局行", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-linked-sink-"));
    try {
      const sink = createLinkedSink({ sessionId: SID, logPath: join(dir, "a", "log.jsonl"), eventsPath: join(dir, "b", "ev.ndjson") });
      sink.onEvent(progress({ type: "item_started", item: assistant }));
      sink.onEvent(progress({ type: "item_finished", item: assistant }));
      sink.onEvent({ type: "progress", sessionId: "other", progress: { type: "item_started", item: assistant } });
      sink.onEvent({ type: "failed", sessionId: SID, message: "429 too many requests" } as AgentEvent);
      assert.equal(sink.finish(), "429 too many requests");
      assert.equal(sink.finish(), "429 too many requests", "finishing twice writes once");
      const events = (await readFile(join(dir, "b", "ev.ndjson"), "utf8")).trim().split("\n");
      assert.equal(events.length, 2);
      assert.deepEqual(JSON.parse(events[1] ?? ""), { type: "result", is_error: true, result: "429 too many requests" });
      const log = (await readFile(join(dir, "a", "log.jsonl"), "utf8")).trim().split("\n");
      assert.equal(log.length, 1);
      assert.equal((JSON.parse(log[0] ?? "") as { role: string }).role, "assistant");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("正常结束：结局行的 result 是最后一条回答的正文（同 Claude Code，交接从这里取 worker 的答复）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-linked-sink-"));
    try {
      const sink = createLinkedSink({ sessionId: SID, logPath: join(dir, "log.jsonl"), eventsPath: join(dir, "ev.ndjson") });
      sink.onEvent(progress({ type: "item_started", item: assistant }));
      sink.onEvent(progress({ type: "item_finished", item: assistant }));
      assert.equal(sink.finish(), null);
      const events = (await readFile(join(dir, "ev.ndjson"), "utf8")).trim().split("\n");
      assert.deepEqual(JSON.parse(events.at(-1) ?? ""), { type: "result", is_error: false, result: "说完了" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("几条回答：结局行取最后一条有字的；最后一条是空的（只调了工具）不把前面的答复冲掉", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-linked-sink-"));
    try {
      const sink = createLinkedSink({ sessionId: SID, logPath: join(dir, "log.jsonl"), eventsPath: join(dir, "ev.ndjson") });
      const say = (id: string, text: string): void => {
        const item = { ...assistant, id, content: [{ type: "text" as const, text }] };
        sink.onEvent(progress({ type: "item_started", item }));
        sink.onEvent(progress({ type: "item_finished", item }));
      };
      say("a1", "先看一眼数据");
      say("a2", "三组都跑完了");
      say("a3", "  ");
      assert.equal(sink.finish(), null);
      const events = (await readFile(join(dir, "ev.ndjson"), "utf8")).trim().split("\n");
      assert.deepEqual(JSON.parse(events.at(-1) ?? ""), { type: "result", is_error: false, result: "三组都跑完了" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("引擎没报错就崩了：用补上的原因收尾", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-linked-sink-"));
    try {
      const sink = createLinkedSink({ sessionId: SID, logPath: join(dir, "log.jsonl"), eventsPath: join(dir, "ev.ndjson") });
      assert.equal(sink.finish("the runner crashed: boom"), "the runner crashed: boom");
      assert.deepEqual(JSON.parse((await readFile(join(dir, "ev.ndjson"), "utf8")).trim()), { type: "result", is_error: true, result: "the runner crashed: boom" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
