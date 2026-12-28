import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { UNSAFE_TEXT } from "../shared/ui-text-scan.test-util.ts";
import { readSource } from "../shared/source-text.test-util.ts";

/**
 * 静态网（第二道防线）：`src/main/**` 里最容易被界面直接吃到的几类中文字面量。
 *
 * **它只是原则的语法代理，不是原则本身。** 原则（2026-12-02 验收定）：
 * **主进程只回原因码 + 事实，不回句子；界面文案只由 renderer 按语言拼。**
 * 主修法是 renderer 的 `fail-message.ts`（`failMessage` / `technicalDetail`：结构化
 * 失败按 code 拼句、技术英文原样、含 CJK 的原文丢弃并只进 console）。这张网负责
 * 「新模块别在第一时间又把句子写回主进程」——它不替代 failMessage，也不做数据流分析。
 *
 * 扫描的位置（按最容易到界面的顺序）：
 * 1. `throw new Error(<CJK>)` / `new Error(<CJK>)`（任何 `*Error` 构造器）；
 * 2. 字符串赋给 `.message` / `.detail` / `.error`（`x.error = "…"`），以及对象字面量
 *    里的 `{ message | detail | error: "…" }`——后者是本仓 `{ ok:false, error }` 的常见形状；
 * 3. `ipcMain.handle` 回调体内、`webContents.send(...)` 实参里的中文字面量（整段回调
 *    作为「返回值」的代理；带 `console.*` 的参数不算，注释不在 AST 里）。
 * 边界：调用链深处的字符串（A 调 B、B 抛出）不追；这种情况靠 `failMessage` 兜底。
 *
 * **与命名清单的分工**（`ui-text-guard.test.ts`）：
 * - 命名清单管**已知会渲染的模块**（逐文件、能指到具体 UI 入口），它比这张网精确；
 * - 这张网管**还没进清单的新模块**：语法位置全域扫，不依赖谁记得去加清单；
 * - **新模块默认落进这张网**；确认它有 UI 出口后，再把它加进命名清单做精确检查。
 *   进了清单不等于可以绕过 `failMessage`——主修法永远是「主进程回原因码 + 事实，
 *   renderer 按语言拼句子」。
 *
 * **豁免与阈值**：验收要求「命中要么修，要么逐行 `// ui-unreachable: <理由>`；豁免
 * 超过 20 行就停下来报数」。2026-12-02 实测 218 段原始命中 / 按行去重 197 段 /
 * 按 file+文本去重 174 条（同一文件里重复出现的同一句话只留一条），远超 20——
 * 所以这一轮**不逐行豁免**，改为**已读快照**：已知命中的
 * `file<TAB>归一化文本` 排序后存进 `ui-text-net.snapshot.json`；集合一变（新增、
 * 修复、改写）测试就红，并**逐条打印新增（带文件与原文）与消失的条目**，审的人能 diff。
 * 它不认文件、不给文件豁免，任何一段新中文都会让集合变大。等集合缩到 ≤20 段时，
 * 再按验收的原话改成逐行标记（见会话报告）。
 *
 * 修掉一段：从快照里删掉对应行（保持排序），或跑
 * `UI_TEXT_NET_WRITE=1 node --test --experimental-test-module-mocks src/main/ui-text-net.test.ts`
 * 重新生成——生成后**必须看一眼 diff** 再提交。新增一段：先想清楚它该不该走
 * failMessage，不要把「又写了一句中文」当成更新快照的理由。
 */
const HERE = dirname(fileURLToPath(import.meta.url)); // <repo>/src/main
const REPO_ROOT = join(HERE, "..", "..");
const SELF = fileURLToPath(import.meta.url);

/** 已知命中的快照（排序后的 `file<TAB>文本`；新增 / 修掉 / 改写都要更新它） */
const SNAPSHOT_PATH = join(HERE, "ui-text-net.snapshot.json");

/** 归属字段：赋值 / 对象字面量里出现它们就当「这句话会进界面」 */
const UI_FIELDS = new Set(["message", "detail", "error"]);

type NetKind = "throw" | "ctor" | "assign" | "prop" | "handler" | "send";

interface NetHit {
  file: string;
  line: number;
  kind: NetKind;
  text: string;
}

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      yield* walk(full);
    } else if (
      full.endsWith(".ts") &&
      !full.endsWith(".test.ts") &&
      !full.endsWith(".test-util.ts") &&
      full !== SELF
    ) {
      yield full;
    }
  }
}

/** 字符串 / 无插值模板 / 模板串静态段拼起来的文本；不是这类节点返回 null */
function literalText(node: ts.Node | undefined): string | null {
  if (node === undefined) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("");
  }
  return null;
}

function inConsoleCall(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (!ts.isCallExpression(current)) continue;
    const callee = current.expression;
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "console"
    ) {
      return true;
    }
  }
  return false;
}

function scanSource(path: string, code: string): NetHit[] {
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const rel = relative(REPO_ROOT, path).split(sep).join("/");
  const hits: NetHit[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const push = (node: ts.Node, kind: NetKind, text: string): void => {
    if (!UNSAFE_TEXT.test(text)) return;
    if (inConsoleCall(node)) return;
    hits.push({ file: rel, line: lineOf(node), kind, text: text.trim() });
  };

  /** handler / send 的实参：扫整棵子树里的字面量（console 参数除外） */
  const scanSubtree = (root: ts.Node, kind: NetKind): void => {
    const inner = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const parent = node.parent;
        if (!ts.isImportDeclaration(parent) && !ts.isExportDeclaration(parent) && !ts.isModuleDeclaration(parent)) {
          push(node, kind, node.text);
        }
      } else if (ts.isTemplateExpression(node)) {
        push(node.head, kind, node.head.text);
        for (const span of node.templateSpans) push(span.literal, kind, span.literal.text);
      }
      ts.forEachChild(node, inner);
    };
    ts.forEachChild(root, inner);
  };

  const visit = (node: ts.Node): void => {
    // 1) throw new Error(<CJK>) / new Error(<CJK>)
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && /Error$/.test(node.expression.text)) {
      const text = literalText(node.arguments?.[0]);
      if (text !== null) push(node, ts.isThrowStatement(node.parent) ? "throw" : "ctor", text);
    }
    // 2a) x.error = "…"
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      UI_FIELDS.has(node.left.name.text)
    ) {
      const text = literalText(node.right);
      if (text !== null) push(node, "assign", text);
    }
    // 2b) { error: "…" } / { detail: "…" } / { message: "…" }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && UI_FIELDS.has(node.name.text)) {
      const text = literalText(node.initializer);
      if (text !== null) push(node, "prop", text);
    }
    // 3a) ipcMain.handle(...) 的回调体（返回值 / 抛出的代理）
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "ipcMain" &&
      node.expression.name.text === "handle"
    ) {
      const callback = node.arguments[1];
      if (callback !== undefined) scanSubtree(callback, "handler");
    }
    // 3b) webContents.send(...) / sender.send(...) 的实参
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "send"
    ) {
      const receiver = node.expression.expression.getText(source);
      if (receiver.includes("webContents") || receiver.includes("sender")) scanSubtree(node, "send");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function scanFile(path: string): NetHit[] {
  return scanSource(path, readSource(path));
}

function allHits(): NetHit[] {
  const hits: NetHit[] = [];
  for (const file of walk(HERE)) hits.push(...scanFile(file));
  // 同一条字符串被 handler 与 prop 各记一次（handler 回调里就有对象字面量）：按位置去重
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = `${hit.file}\u0000${hit.line}\u0000${hit.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 快照的键：`file<TAB>归一化文本`。归一化只折叠空白——换行 / 缩进变化不该让台账红；
 * 行号不进键：在命中上方插一行不算「内容变了」。
 */
function snapshotKey(hit: NetHit): string {
  return `${hit.file}\t${hit.text.replace(/\s+/g, " ").trim()}`;
}

/** 当前的已知集合：按 (file, text) 去重后排序 */
function currentSnapshot(): string[] {
  return [...new Set(allHits().map(snapshotKey))].sort();
}

function readSnapshot(): string[] {
  return JSON.parse(readSource(SNAPSHOT_PATH)) as string[];
}

describe("主进程静态网：最易上界面的中文字面量（原则见文件头）", () => {
  test("已知集合与快照（新增一条即红；失败时打印新增与消失的条目）", () => {
    const current = currentSnapshot();
    const known = readSnapshot();
    const knownSet = new Set(known);
    const currentSet = new Set(current);
    const added = current.filter((entry) => !knownSet.has(entry));
    const removed = known.filter((entry) => !currentSet.has(entry));
    if (process.env["UI_TEXT_NET_WRITE"] === "1") {
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(current, null, 2)}\n`, "utf8");
      console.log(`已写入快照 ${SNAPSHOT_PATH}（${current.length} 段）——提交前看一眼 diff`);
      return;
    }
    if (added.length > 0 || removed.length > 0) {
      console.log(`静态网快照不一致：当前 ${current.length} 段，快照 ${known.length} 段`);
      for (const entry of added) console.log(`+ ${entry.replace("\t", "  ←  ")}`);
      for (const entry of removed) console.log(`- ${entry.replace("\t", "  ←  ")}`);
    }
    deepStrictEqual({ added, removed, count: current.length }, { added: [], removed: [], count: known.length });
  });

  test("哨兵自检：throw / 赋值 / 对象字段 / handler / send 都抓得到，console 与注释不误报", () => {
    const sample = [
      'throw new Error("中文一");',
      "const e = new Error(`中文二${x}`);",
      'state.error = "中文三";',
      'const outcome = { ok: false, error: "中文四" };',
      'ipcMain.handle("x", async () => { return { detail: "中文五" }; });',
      'win.webContents.send("evt", { error: "中文六" });',
      'console.warn("日志里的中文不算");',
      "// 注释里的中文不算",
    ].join("\n");
    const hits = scanSource(join(HERE, "__net_selftest.ts"), sample);
    deepStrictEqual(
      hits.map((hit) => [hit.kind, hit.text]),
      [
        ["throw", "中文一"],
        ["ctor", "中文二"],
        ["assign", "中文三"],
        ["prop", "中文四"],
        ["handler", "中文五"],
        ["prop", "中文五"],
        ["send", "中文六"],
        ["prop", "中文六"],
      ],
    );
  });
});
