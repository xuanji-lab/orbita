import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteAuthor } from "../../shared/remote-sessions.ts";
import { attributeTurns, recordsFromClaudeCodeLines, type LedgerTurn } from "./transcript.ts";

const CWD = "/home/dev/proj";

let seq = 0;
function line(obj: Record<string, unknown>): string {
  seq += 1;
  return JSON.stringify({ uuid: `u${seq}`, parentUuid: `u${seq - 1}`, timestamp: "2026-12-05T10:00:00Z", cwd: CWD, ...obj });
}
function userText(text: string, extra: Record<string, unknown> = {}): string {
  return line({ type: "user", message: { role: "user", content: text }, ...extra });
}
function assistantText(text: string, id: string): string {
  return line({ type: "assistant", message: { id, role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }] } });
}
function toolUse(id: string, toolId: string): string {
  return line({
    type: "assistant",
    message: { id, role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "ls" } }] },
  });
}
function toolResult(toolId: string, text: string): string {
  return line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: text }] } });
}

describe("recordsFromClaudeCodeLines：每条回答是哪个模型答的", () => {
  test("记录里的 message.model 落到 record.model.id；换了模型的那一轮跟着换；没写、合成的错误回复是 unknown", () => {
    const { records } = recordsFromClaudeCodeLines([
      userText("第一问"),
      line({ type: "assistant", message: { id: "m1", role: "assistant", model: "claude-opus-4-5", content: [{ type: "text", text: "甲" }] } }),
      userText("第二问"),
      line({ type: "assistant", message: { id: "m2", role: "assistant", model: "claude-sonnet-4-5-20250929", content: [{ type: "text", text: "乙" }] } }),
      userText("第三问"),
      line({ type: "assistant", message: { id: "m3", role: "assistant", content: [{ type: "text", text: "丙" }] } }),
      userText("第四问"),
      line({ type: "assistant", message: { id: "m4", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "丁" }] } }),
    ]);
    const models = records.flatMap((record) => (record.role === "assistant" ? [record.model.id] : []));
    assert.deepEqual(models, ["claude-opus-4-5", "claude-sonnet-4-5-20250929", "unknown", "unknown"]);
  });
});

describe("recordsFromClaudeCodeLines（复用导入管线的清洗与派生）", () => {
  test("用户原文进 transcript，assistant 文本与工具调用/结果成对渲染", () => {
    const { records, title, cwd } = recordsFromClaudeCodeLines([
      userText("帮我看一下目录"),
      line({ type: "ai-title", aiTitle: "看目录" }),
      toolUse("msg-1", "tool-1"),
      toolResult("tool-1", "file-a\nfile-b"),
      assistantText("有两个文件", "msg-2"),
    ]);
    assert.equal(title, "看目录");
    assert.equal(cwd, CWD);
    assert.deepEqual(
      records.map((record) => record.role),
      ["user", "assistant", "tool", "assistant"],
    );
    const user = records[0];
    assert.ok(user !== undefined && user.role === "user");
    assert.deepEqual(user.content, [{ type: "text", text: "帮我看一下目录" }]);
    const tool = records[2];
    assert.ok(tool !== undefined && tool.role === "tool");
    assert.equal(tool.toolName, "Bash");
    assert.deepEqual(tool.input, { command: "ls" }); // 跨行的配对：结果从调用拿到入参
  });

  test("isMeta 注入与合成错误不进 transcript；排队消息插到正确位置", () => {
    const { records, stats } = recordsFromClaudeCodeLines([
      userText("第一句"),
      // isMeta 的用户行（skill 正文、粘贴说明等）：模型读到了，界面不显示
      line({ type: "user", isMeta: true, message: { role: "user", content: "Base directory for this skill: ..." } }),
      toolUse("msg-1", "tool-1"),
      // 排队消息（agent 忙时用户打的字）：attachment 形态，插在下一条 assistant 之前
      line({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "顺便看下隐藏文件" } }),
      toolResult("tool-1", "ok"),
      assistantText("好", "msg-2"),
      // 合成的 API 错误回复：不是模型说的
      line({ type: "assistant", isApiErrorMessage: true, message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: 500" }] } }),
    ]);
    assert.equal(stats.apiErrors, 1);
    assert.equal(stats.queued, 1);
    const texts = records.filter((record) => record.role === "user").map((record) => (record.role === "user" ? record.content : []));
    assert.deepEqual(
      texts.map((content) => (Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "")),
      ["第一句", "顺便看下隐藏文件"],
    );
  });

  test("工具调用与结果跨两次增量：对全部行重转后配对正确（全量重转策略的存在理由）", () => {
    const firstBatch = [userText("跑一下"), toolUse("msg-1", "tool-1")];
    const partial = recordsFromClaudeCodeLines(firstBatch);
    // 第一次转换：结果还没到，工具调用悬空（导入管线会补合成结果，不丢调用）
    assert.deepEqual(partial.records.map((record) => record.role), ["user", "assistant", "tool"]);
    const secondBatch = [...firstBatch, toolResult("tool-1", "跑完了"), assistantText("完了", "msg-2")];
    const full = recordsFromClaudeCodeLines(secondBatch);
    const tool = full.records[2];
    assert.ok(tool !== undefined && tool.role === "tool");
    assert.deepEqual(tool.input, { command: "ls" });
    assert.equal(tool.status, "complete");
  });

  test("用户回退重写：旧枝作废，只留下新枝（rewind 需要全局视图，增量状态做不了）", () => {
    // 真实的回退：新用户行的 parentUuid 指回被放弃那一轮之前的一行（claude-code.ts 文件头的口径）
    const u1 = line({ type: "user", uuid: "a", parentUuid: null, message: { role: "user", content: "第一版问题" } });
    const a1 = line({ type: "assistant", uuid: "b", parentUuid: "a", message: { id: "msg-1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "第一版回答" }] } });
    const u2 = line({ type: "user", uuid: "c", parentUuid: "a", message: { role: "user", content: "第二版问题" } });
    const a2 = line({ type: "assistant", uuid: "d", parentUuid: "c", message: { id: "msg-2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "第二版回答" }] } });
    const { records, stats } = recordsFromClaudeCodeLines([u1, a1, u2, a2]);
    assert.equal(stats.rewinds, 1);
    const texts = records.map((record) =>
      record.role === "user" && Array.isArray(record.content) && record.content[0]?.type === "text" ? record.content[0].text : record.role,
    );
    assert.deepEqual(texts, ["第一版问题", "第二版问题", "assistant"]);
  });

  test("停过再续：用户原文与用户消息不错位（2026-12-05 联调实抓的回归）", () => {
    // 按真会话 903ff986 的行结构合成：很多行的 parent 指向中间的 attachment / system 行，
    // 第二轮被 stop，第三轮前 Claude Code 自己注入 isMeta 续跑提示与它的一来一回
    const lines = [
      line({ type: "user", uuid: "q1", parentUuid: "ccdea5", message: { role: "user", content: "只回复这四个字：联调成功" } }),
      line({ type: "system", subtype: "turn_duration" }), // 非消息行夹在中间
      line({ type: "assistant", uuid: "a1", parentUuid: "x1", message: { id: "m-a1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "联调成功" }] } }),
      line({ type: "user", uuid: "q2", parentUuid: "x2", message: { role: "user", content: "运行这条命令并等它结束" } }),
      line({ type: "assistant", uuid: "a2", parentUuid: "q2", message: { id: "m-a2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "sleep 600" } }] } }),
      line({ type: "user", uuid: "r2", parentUuid: "a2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "（被停）" }] } }),
      // 第三轮前：Claude Code 注入的续跑提示（isMeta，不是人写的）与它的应答
      line({ type: "user", uuid: "meta1", parentUuid: "x3", isMeta: true, message: { role: "user", content: "Continue from where you left off." } }),
      line({ type: "assistant", uuid: "nr1", parentUuid: "meta1", message: { id: "m-nr", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "No response requested." }] } }),
      line({ type: "user", uuid: "q3", parentUuid: "x4", message: { role: "user", content: "我第一句话让你回复哪四个字？" } }),
      line({ type: "assistant", uuid: "a3", parentUuid: "x5", message: { id: "m-a3", role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "想" }, { type: "text", text: "联调成功" }] } }),
    ];
    const { records } = recordsFromClaudeCodeLines(lines);
    const seq = records.map((record) => {
      if (record.role === "user") return `用户「${record.content[0]?.type === "text" ? record.content[0].text : ""}」`;
      if (record.role === "tool") return `工具 ${record.toolName}`;
      const text = record.content.find((block) => block.type === "text");
      return `助手${text !== undefined && text.type === "text" ? `「${text.text}」` : "（思考/工具）"}`;
    });
    assert.deepEqual(seq, [
      "用户「只回复这四个字：联调成功」",
      "助手「联调成功」",
      "用户「运行这条命令并等它结束」",
      "助手（思考/工具）",
      "工具 Bash",
      "用户「我第一句话让你回复哪四个字？」",
      "助手「联调成功」",
    ]);
    // isMeta 续跑提示与「No response requested.」都不显示
    assert.ok(!JSON.stringify(records).includes("Continue from where you left off"));
    assert.ok(!JSON.stringify(records).includes("No response requested"));
  });

  test("续跑应答的剔除不误伤：文本相同但父行不是续跑提示的 assistant 照显示", () => {
    const lines = [
      userText("正常问题"),
      line({ type: "assistant", uuid: "a1", parentUuid: "别的行", message: { id: "m-a1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "No response requested." }] } }),
    ];
    const { records } = recordsFromClaudeCodeLines(lines);
    assert.deepEqual(records.map((record) => record.role), ["user", "assistant"]);
  });

  test("大会话耗时：几千行 / 约 5MB 的全量重转在可忽略量级（每 2 秒轮询只在有新行时重转）", () => {
    const lines: string[] = [userText("开工")];
    for (let index = 0; index < 800; index += 1) {
      lines.push(toolUse(`msg-${index}`, `tool-${index}`));
      lines.push(toolResult(`tool-${index}`, `输出 ${index}\n${"x".repeat(2000)}`));
      lines.push(assistantText(`第 ${index} 步完成`, `msg-a-${index}`));
      lines.push(line({ type: "system", subtype: "turn_duration", durationMs: 100 }));
    }
    const raw = lines.join("\n");
    const mb = Buffer.byteLength(raw) / 1024 / 1024;
    const started = performance.now();
    const { records } = recordsFromClaudeCodeLines(lines);
    const ms = performance.now() - started;
    console.log(`    [实测] ${lines.length} 行 / ${mb.toFixed(1)}MB 全量重转 ${ms.toFixed(0)}ms，${records.length} 条记录`);
    assert.ok(records.length > 2000);
    assert.ok(ms < 3000, `全量重转 ${ms.toFixed(0)}ms 超预算（3s）——考虑增量状态`);
  });
});

describe("attributeTurns（账本回合 → 用户消息署名）", () => {
  const ME: RemoteAuthor = { id: "a".repeat(32), name: "Alex Lin" };
  const SAM: RemoteAuthor = { id: "b".repeat(32), name: "Sam Lee" };
  const T0 = Date.parse("2026-12-05T10:00:00Z");

  function userRecord(id: string, text: string, timestamp: number) {
    return { id, role: "user" as const, content: [{ type: "text" as const, text }], timestamp };
  }
  function turn(turnId: string, t: number, by: RemoteAuthor, title: string): LedgerTurn {
    return { turnId, t, by, title };
  }

  test("按提示词前缀 + 时间邻近对上；对不上的留空（宁缺毋错）", () => {
    const records = [
      userRecord("m0", "帮我跑实验", T0 + 1000),
      userRecord("m1", "经 Orca 发的消息，账本里没有", T0 + 60_000),
    ];
    const map = attributeTurns(records, [turn("t1", T0, ME, "帮我跑实验")]);
    assert.equal(map.get("m0")?.id, ME.id);
    assert.equal(map.has("m1"), false);
  });

  test("同一句话连发两次：按时间顺序各归各的回合", () => {
    const records = [userRecord("m0", "再来一遍", T0 + 1000), userRecord("m1", "再来一遍", T0 + 30_000)];
    const map = attributeTurns(records, [turn("t1", T0, ME, "再来一遍"), turn("t2", T0 + 29_000, SAM, "再来一遍")]);
    assert.equal(map.get("m0")?.id, ME.id);
    assert.equal(map.get("m1")?.id, SAM.id);
  });

  test("被 stop 的回合（账本只有 start 没有 turn）照样归上；时间窗外的不归", () => {
    const records = [userRecord("m0", "跑一下", T0 + 800), userRecord("m1", "跑一下", T0 + 120_000)];
    // 被 stop 的回合：transcript 只回 kind=start 的记录，所以「没有 turn 记录」天然就是这种情况
    const map = attributeTurns(records, [turn("t1", T0, ME, "跑一下")]);
    assert.equal(map.get("m0")?.id, ME.id);
    assert.equal(map.has("m1"), false); // 超出 +15s 窗，且 t1 已认领 m0
  });

  test("提示词超 80 字：账本是前 80 字，前缀对上即归", () => {
    const long = `长提示词${"啊".repeat(200)}`;
    const records = [userRecord("m0", long, T0 + 500)];
    const map = attributeTurns(records, [turn("t1", T0, ME, long.slice(0, 80))]);
    assert.equal(map.get("m0")?.id, ME.id);
  });
});
