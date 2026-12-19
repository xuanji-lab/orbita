/**
 * 主进程回执守卫（H5 阶段 2）：`ComputerUseToolOutcome` 的构造点只回 receipt / reason。
 *
 * 这是一条**静态**守卫：主进程不再写模型可读的整句，句子统一由 agent 工具层按界面语言渲染
 * （`src/agent/computer-use-receipt.ts`）。有人以后在 `dispatch` / `agent-requests` / `cdp` /
 * `index.ts` 的 computerUse 路径里又塞回 `text:` / `error:`，这条测试会红——那时模型会重新
 * 看到「主进程按某个全局语言拼好的句子」，而切界面语言不再能纠正它。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dirname;

function read(name: string): string {
  return readFileSync(join(DIR, name), "utf8");
}

/** 只看 computerUseRequest 这一段：index.ts 还有很多别的通道的 error 返回值 */
function computerUseBlock(source: string): string {
  const start = source.indexOf('if (event.type === "computerUseRequest")');
  assert.notEqual(start, -1, "index.ts 里应当有 computerUseRequest 分支");
  const end = source.indexOf('if (event.type === "docxExportRequest")', start);
  assert.notEqual(end, -1, "computerUseRequest 分支后面应当是 docxExportRequest");
  return source.slice(start, end);
}

/** 一个 outcome 字面量里紧跟 `ok:` 的 text / error 字段（跨行最多 200 字符） */
const OUTCOME_TEXT = /\bok:\s*true,[\s\S]{0,200}?\btext:/g;
const OUTCOME_ERROR = /\bok:\s*false,[\s\S]{0,200}?\berror:/g;

describe("主进程回执守卫：outcome 不填 text / error 整句", () => {
  for (const name of ["dispatch.ts", "agent-requests.ts", "cdp.ts"]) {
    test(`${name}：成功不填 text、失败不填 error`, () => {
      const source = read(name);
      assert.deepEqual(
        [...source.matchAll(OUTCOME_TEXT)].map((m) => m[0].replace(/\s+/g, " ")),
        [],
        `${name} 的 outcome 里出现了 text 整句`,
      );
      assert.deepEqual(
        [...source.matchAll(OUTCOME_ERROR)].map((m) => m[0].replace(/\s+/g, " ")),
        [],
        `${name} 的 outcome 里出现了 error 整句`,
      );
    });
  }

  test("index.ts 的 computerUse 分支：不填 text / error", () => {
    const block = computerUseBlock(read("../index.ts"));
    assert.doesNotMatch(block, /\btext:/, "computerUse 分支里出现了 text 整句");
    assert.doesNotMatch(block, /\berror:/, "computerUse 分支里出现了 error 整句");
    // status / handoff 已经把句子换成 receipt
    assert.match(block, /receipt: \{ code: "status"/);
    assert.match(block, /code: "handoff"/);
  });
});
