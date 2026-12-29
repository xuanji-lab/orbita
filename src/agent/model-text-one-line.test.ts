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
const WRAPPED = /^(?:oneLinePath|oneLineName|named|quotedPath|quoted|detailOf|said|displayPath|stripCode|JSON\.stringify|String)\(/;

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
  "src/agent/office-tools.ts": { count: 3, why: "rawPath / item.path 是文档里的节点路径；context.cwd 那一处是拼出交给主进程的路径，不是给模型的字" },
  "src/agent/pdf-tools.ts": { count: 13, why: "pathRaw = 模型自己给的路径参数原样回给它；absolute 拼的是缓存键；label 是「第几条引文」" },
  "src/agent/permission.ts": { count: 2, why: "dir 是函数第一行 oneLinePath 过的" },
  "src/agent/prompt-images.ts": { count: 2, why: "label 是「第几张图片」" },
  "src/agent/slides-tools.ts": { count: 10, why: "raw = 模型自己给的图片参数原样回给它；label 是 ops[i] 这样的序号" },
  "src/agent/tokenrhythm-catalog.ts": { count: 1, why: "拼的是缓存戳，不进模型" },
  "src/main/docx-export/ipc.ts": { count: 2, why: "设置页里试 pandoc 路径的提示，给人看，不进模型" },
  "src/main/handoff/cloud.ts": { count: 2, why: "演示用的假云端（fixture）拼的 detail，到模型之前经 service.ts 的 said()" },
  "src/main/handoff/service.ts": { count: 12, why: "detail 是 sendRefusal 第一行 said() 过的、或调用处 said() 过再传进 failureReport 的" },
  "src/main/remote/chat-service.ts": { count: 3, why: "两处拼的是比较用的键；那句 detail 到模型之前经 handoff/service.ts 的 said()" },
  "src/main/remote/linked-refs.ts": { count: 1, why: "detail 进 RefDelivery，给界面，不给模型" },
  "src/main/remote/linked-rules.ts": { count: 5, why: "dir / path 是同一函数里已经 oneLinePath 过的；root 拼的是前缀比较" },
};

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
    assert.deepEqual(unwrappedPathy("const a = `Work in ${oneLinePath(context.cwd)}; ${named(host)} ${detailOf(error.detail)}`;"), []);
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
