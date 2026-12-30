/**
 * 守门：拼进给模型的字（工具说明、promptGuidelines、系统提示、工具结果、抛给模型的错误）里的路径、cwd、名字与
 * ssh / 读的原话只占一行——要么过 oneLinePath / oneLineName，要么过已经替它收过的那几个函数。
 *
 * 认得出的：`${…}` 里最后一节名字像路径（cwd、path、dir、folder、root、file、home、dataDir、workbench、detail、
 * target、absolute、raw、pathRaw、rawPath、label、shown）又没包在收一行的函数里的；promptGuidelines 数组里任何没包的
 * `${…}`；以及任何没包的 `${…cwd}`。
 * 认不出的：名字不像路径的变量（`${doc}`、`${title}`）、用 + 拼的、先存进别的名字再拼的、经 JSON 字段交出去的、
 * 主进程里拼好再经 broker 传过来的、pi 自己写进系统提示的那一行 cwd。这几类靠清单（提交说明里那张表）与行为测试。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "../shared/source-text.test-util.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const MODEL_FACING_REMOTE = ["linked-computers.ts", "linked-rules.ts", "read-others.ts", "linked-refs.ts", "chat-service.ts"].map((name) => join("src", "main", "remote", name));
const MODEL_FACING_FOLDERS = [join("src", "agent"), join("src", "main", "docx-export"), join("src", "main", "handoff")];
const PATHY = /(?:^|\.)(?:cwd|path|Path|dir|Dir|folder|root|file|home|dataDir|workbench|detail|target|absolute|raw|rawPath|pathRaw|label|shown)$/;
const WRAPPED = /^(?:oneLinePath|oneLineName|named|quotedPath|quoted|oneRow|displayPath|stripCode|JSON\.stringify|String)\(/;

/**
 * 每个文件里「名字像路径、没包」的个数与理由。新加一处没包的，这里的数就对不上；
 * 真的不用包（不进模型、早已收过、是模型自己给的参数原样回给它），改数并在这里写清为什么。
 */
const UNWRAPPED_ALLOWED: Readonly<Record<string, { count: number; why: string }>> = {
  "src/agent/chat-tools.ts": { count: 2, why: "raw = 模型自己给的路径参数，原样回给它（拒绝理由里），它要认得出自己写的那一串" },
  "src/agent/docx-tools.ts": { count: 7, why: "pathRaw / path = 模型自己给的路径参数，原样回给它" },
  "src/agent/image-tools.ts": { count: 4, why: "path = 模型自己给的参数；shown 是这里拼好的一句，里面的名字与路径已经各自 oneLinePath" },
  "src/agent/latex-tools.ts": { count: 4, why: "label = displayPath() 的结果，displayPath 里已经 oneLinePath" },
  "src/agent/linked-place-prompt.ts": { count: 1, why: "home 是上面已经 oneLinePath 过的那一段" },
  "src/agent/mcp.ts": { count: 1, why: "console.error 的日志，不进模型" },
  "src/agent/office-tools.ts": { count: 2, why: "rawPath 是模型自己给的节点路径；context.cwd 那一处是拼出交给主进程的路径，不是给模型的字" },
  "src/agent/pdf-tools.ts": { count: 13, why: "pathRaw = 模型自己给的路径参数原样回给它；absolute 拼的是缓存键；label 是「第几条引文」" },
  "src/agent/permission.ts": { count: 2, why: "dir 是函数第一行 oneLinePath 过的" },
  "src/agent/prompt-images.ts": { count: 2, why: "label 是「第几张图片」" },
  "src/agent/slides-tools.ts": { count: 10, why: "raw = 模型自己给的图片参数原样回给它；label 是 ops[i] 这样的序号" },
  "src/agent/tokenrhythm-catalog.ts": { count: 1, why: "拼的是缓存戳，不进模型" },
  "src/main/docx-export/ipc.ts": { count: 2, why: "设置页里试 pandoc 路径的提示，给人看，不进模型" },
  "src/main/handoff/cloud.ts": { count: 2, why: "演示用的假云端（fixture）拼的 detail，到模型之前经 service.ts 的 oneRow()" },
  "src/main/handoff/service.ts": { count: 12, why: "detail 是 sendRefusal 第一行 oneRow() 过的、或调用处 oneRow() 过再传进 failureReport 的" },
  "src/main/remote/chat-service.ts": { count: 3, why: "两处拼的是比较用的键；那句 detail 到模型之前经 handoff/service.ts 的 oneRow()" },
  "src/main/remote/linked-refs.ts": { count: 1, why: "detail 进 RefDelivery，给界面，不给模型" },
  "src/main/remote/linked-rules.ts": { count: 5, why: "dir / path 是同一函数里已经 oneLinePath 过的；root 拼的是前缀比较" },
};

/**
 * 名单里的一行（以「- 」开头的模板串）里插进去、又没包在收一行的函数里的 ${…}：每个文件的个数与理由。
 * 这些行进的是系统提示或工具结果里的列表，别处来的一段字要是带换行，就会在列表里另起一行冒充一条
 */
const LIST_ROW_ALLOWED: Readonly<Record<string, { count: number; why: string }>> = {
  "src/agent/automation-tools.ts": { count: 2, why: "卡片 id；bits 是状态、次数与上面 oneLineName 过的插件名拼的" },
  "src/agent/docx-export-tools.ts": { count: 2, why: "pandoc 的告警，一条告警本来带续行（没收，报告里列着）" },
  "src/agent/latex-tools.ts": { count: 5, why: "个数、页数与新旧；where 是 whereOf 拼的（displayPath 收过）" },
  "src/agent/linked-place-prompt.ts": { count: 12, why: "名字是常量表；where / who / title / text 是上一行收过的；sessionId 读进来时按 UUID 认过" },
  "src/agent/memory-inject.ts": { count: 3, why: "短 id、日期；记忆正文是本应用记忆工具写下的笔记，原样多行（没收，报告里列着）" },
  "src/agent/memory-tools.ts": { count: 5, why: "短 id、日期、类型、层；记忆正文同上" },
  "src/agent/office-tools.ts": { count: 4, why: "command 是模型自己给的操作名；before / after 上一行 oneLineName 过；个数" },
  "src/agent/plugin-tools.ts": { count: 1, why: "常量" },
  "src/agent/slides-tools.ts": { count: 1, why: "常量表" },
  "src/main/remote/linked-rules.ts": { count: 2, why: "电脑名与团队名在 linked-computers.ts 拼 facts 时 oneLineName 过" },
  "src/main/remote/read-others.ts": { count: 7, why: "署名与在哪是 named() / quoted() 拼的；状态、时间；entry.ref 里带着电脑名原样（要原样才认得回来，没收，报告里列着）" },
};
const ROW_WRAPPED = /^(?:clip\((?:oneLineName|oneRow)\(|(?:oneLinePath|oneLineName|oneRow|named|quotedPath|quoted|displayPath|stripCode|JSON\.stringify|String)\()/;

function listRowHoles(source: string): string[] {
  const holes: string[] = [];
  source.split("\n").forEach((line, index) => {
    const at = line.search(/`\s*- /);
    if (at < 0) return;
    for (const { expr } of interpolations(line.slice(at))) if (!ROW_WRAPPED.test(expr)) holes.push(`${String(index + 1)}: ${expr}`);
  });
  return holes;
}

function sourceFiles(): string[] {
  const folders = MODEL_FACING_FOLDERS.flatMap((folder) =>
    readdirSync(join(REPO, folder))
      .filter((name) => name.endsWith(".ts") && !name.includes(".test"))
      .map((name) => join(folder, name)),
  );
  return [...folders, ...MODEL_FACING_REMOTE];
}

function interpolations(source: string): { line: number; expr: string }[] {
  const found: { line: number; expr: string }[] = [];
  for (const match of source.matchAll(/\$\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
    found.push({ line: source.slice(0, match.index).split("\n").length, expr: (match[1] ?? "").trim() });
  }
  return found;
}

const posix = (file: string): string => file.split("\\").join("/");
const unwrappedPathy = (source: string): { line: number; expr: string }[] => interpolations(source).filter(({ expr }) => !WRAPPED.test(expr) && PATHY.test(expr));

describe("守门：拼进给模型的路径与名字只占一行", () => {
  test("认得出的写法（自测）", () => {
    assert.deepEqual(unwrappedPathy("const a = `Work in ${context.cwd}.`;").map((hit) => hit.expr), ["context.cwd"]);
    assert.deepEqual(unwrappedPathy("const a = `Log: ${log.path} (${size})`;").map((hit) => hit.expr), ["log.path"]);
    assert.deepEqual(unwrappedPathy("const a = `Work in ${oneLinePath(context.cwd)}; ${named(host)} ${oneRow(error.detail, 200)}`;"), []);
  });

  test("promptGuidelines 里每个 ${…} 都包在 oneLinePath / oneLineName 里", () => {
    const found: string[] = [];
    for (const file of sourceFiles()) {
      const source = readSource(join(REPO, file));
      for (const block of source.matchAll(/promptGuidelines:\s*\[([\s\S]*?)\n\s*\],/g)) {
        for (const { expr } of interpolations(block[1] ?? "")) if (!/^(?:oneLinePath|oneLineName)\(/.test(expr)) found.push(`${posix(file)}: ${expr}`);
      }
    }
    assert.deepEqual(found, []);
  });

  test("src/agent 里没有一处没包的 ${…cwd}（拼出交给主进程的路径那一处除外）", () => {
    const found: string[] = [];
    for (const file of sourceFiles()) {
      for (const { line, expr } of unwrappedPathy(readSource(join(REPO, file)))) if (/(?:^|\.)cwd$/.test(expr)) found.push(`${posix(file)}:${String(line)} ${expr}`);
    }
    assert.deepEqual(found.map((hit) => hit.replace(/:\d+ /, " ")), ["src/agent/office-tools.ts context.cwd"]);
  });

  test("名单的一行里插进去的 ${…}：没包的个数与清单一致，新加一处就红", () => {
    assert.deepEqual(listRowHoles("const a = `- ${entry.text}`; const b = `  - ${oneRow(entry.text, 9)} ${clip(oneLineName(m), 3)}`;"), ["1: entry.text"]);
    const counts: Record<string, string[]> = {};
    for (const file of sourceFiles()) {
      const holes = listRowHoles(readSource(join(REPO, file)));
      if (holes.length > 0) counts[posix(file)] = holes;
    }
    const shape = Object.fromEntries(Object.entries(counts).map(([file, holes]) => [file, holes.length]));
    const allowed = Object.fromEntries(Object.entries(LIST_ROW_ALLOWED).map(([file, entry]) => [file, entry.count]));
    assert.deepEqual(shape, allowed, JSON.stringify(counts, null, 2));
  });

  test("每个文件里没包的、名字像路径的 ${…} 个数与清单一致：新加一处就红", () => {
    const counts: Record<string, string[]> = {};
    for (const file of sourceFiles()) {
      const hits = unwrappedPathy(readSource(join(REPO, file)));
      if (hits.length > 0) counts[posix(file)] = hits.map(({ line, expr }) => `${String(line)}: ${expr}`);
    }
    const shape = Object.fromEntries(Object.entries(counts).map(([file, hits]) => [file, hits.length]));
    const allowed = Object.fromEntries(Object.entries(UNWRAPPED_ALLOWED).map(([file, entry]) => [file, entry.count]));
    assert.deepEqual(shape, allowed, JSON.stringify(counts, null, 2));
  });
});
