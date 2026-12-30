/**
 * 「这一笔发送起的是哪一轮」只有 judgeStart 一处认（凭请求 id 这条证据）。新加一处去读账本回合列表、自己挑一轮的，这里就失败：
 * 要么改成经 judgeStart，要么写进下面的清单、说清它挑的不是「某一笔发送的那一轮」。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { readSourceAsync } from "../../shared/source-text.test-util.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");
const repoPath = (path: string): string => relative(REPO, path).split(sep).join("/");

async function mainSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await mainSources(path)));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

/** 问账本回合（turn-starts）的每一处，各自说清拿去做什么 */
const ASKS_TURN_STARTS: Readonly<Record<string, string>> = {
  "src/main/remote/chat-service.ts": "turnStarts 本身：问助手、解析回答，不挑哪一轮",
  "src/main/handoff/cloud.ts": "交接的 cloud 适配：原样转交",
  "src/main/handoff/service.ts": "resolveAll：回答只交给 judgeStart",
};

describe("一笔发送的那一轮只在 judgeStart 里认", () => {
  test("问账本回合的地方一个不漏都在清单里", async () => {
    const asking: string[] = [];
    for (const path of await mainSources(join(REPO, "src", "main"))) {
      if (/\b(turnStarts|startedTurns)\b/.test(await readSourceAsync(path))) asking.push(repoPath(path));
    }
    assert.deepEqual(asking.sort(), Object.keys(ASKS_TURN_STARTS).sort(), "新的地方问了账本回合：经 judgeStart 认，或写进清单说清它挑的是什么");
  });

  test("service.ts：账本的回答只进 judgeStart；回合列表只在 judgeStart / judgeAbsent 里读；认领只用 judgeStart 的结论或 start 回话里拿到的 id", async () => {
    const text = await readSourceAsync(join(REPO, "src/main/handoff/service.ts"));
    assert.equal((text.match(/\.startedTurns\(/g) ?? []).length, 1);
    assert.match(text, /answer = await this\.deps\.cloud\.startedTurns\(refOf\(record\), sending\.requestId\);/);
    assert.equal((text.match(/\bjudgeStart\(/g) ?? []).length, 2, "定义一处、调用一处");
    assert.match(text, /const verdict = judgeStart\(answer, sending, now - sending\.at\);/);
    const from = text.indexOf("export function judgeStart(");
    const to = text.indexOf("/** 交回给模型的那条 failed");
    assert.ok(from > 0 && to > from);
    const outside = text.slice(0, from) + text.slice(to);
    assert.doesNotMatch(outside, /\.(turns|attempts)\b/, "judgeStart 之外有人读回合列表");
    const adopts = [...text.matchAll(/this\.adopt\(([^)]*)\)/g)].map((match) => match[1]);
    assert.deepEqual(adopts, ["record, sending, known", "record, sending, verdict.turnId, true"]);
    const judge = text.slice(from, to);
    assert.match(judge, /entry\.requestId === request/, "有 id 可比时按 id 认");
    assert.doesNotMatch(judge, /\.at\(-1\)/, "不拿列表里最新的一轮当这一笔的");
  });

  test("发出去的每一笔都带着请求 id，先记进交接账再发", async () => {
    const text = await readSourceAsync(join(REPO, "src/main/handoff/service.ts"));
    assert.equal((text.match(/this\.deps\.cloud\.send\(/g) ?? []).length, 2);
    assert.match(text, /sending: \{ at: now, after: null, requestId \}/);
    assert.match(text, /sending: \{ at: this\.now\(\), after: current\.turnId, requestId \}/);
    assert.match(text, /\? \{ isNew: true, text: prompt, agent: agent\.choice, requestId \}/);
    assert.match(text, /isNew: true,\n\s+text: prompt,\n\s+requestId,/);
    assert.match(text, /\{ isNew: false, text: prompt, requestId, /);
  });
});
