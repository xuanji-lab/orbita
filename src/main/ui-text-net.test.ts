import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { UNSAFE_TEXT } from "../shared/ui-text-scan.test-util.ts";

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
 * **已读台账：两个桶，不是一个平铺列表**（2026-12-03 结账）。快照的每一条都必须
 * 说清楚它是哪一种，审的人才能判断该不该动手：
 *
 * - `ui-reachable`：**今天仍会以这段中文出现在界面上**（原生另存为对话框的默认文件名、
 *   页面把 `cause.message` 原样上屏、悬停 tooltip…）。这个桶应当缩到零；留下的每一条
 *   都要写一句为什么还没修。
 * - `not-reachable`：这段中文到不了界面（或到界面时已被换掉）。按组写理由：
 *   模型侧工具回执 / 只进日志（含更新卡丢弃机器原文）/ 内部断言（形状校验、不变量）/
 *   跨 IPC 抛出但 `failMessage` 丢弃 CJK 只剩通用句 / 哨兵前缀由 renderer 换成本地化
 *   通知 / 通道已无 renderer 调用方。
 *
 * **豁免与阈值**：验收要求「命中要么修，要么逐行 `// ui-unreachable: <理由>`；豁免
 * 超过 20 行就停下来报数」。2026-12-02 实测 218 段原始命中，远超 20——所以这一轮
 * **不逐行豁免**，改用已读台账：`file<TAB>归一化文本` → 一句话理由。集合一变（新增、
 * 修复、改写）测试就红，并**逐条打印新增（带文件与原文）与消失的条目**。任何一段
 * 新中文都会让集合变大；新条目在写快照前必须自己归类、写理由。
 *
 * 修掉一段：从快照里删掉对应键（保持排序），或跑
 * `UI_TEXT_NET_WRITE=1 node --test --experimental-test-module-mocks src/main/ui-text-net.test.ts`
 * 重新生成——生成后**必须看一眼 diff** 再提交。新增的键会落在 `ui-reachable` 里、
 * 理由是 `UNCLASSIFIED`，测试随即变红，直到有人真的判过它。
 */
const HERE = dirname(fileURLToPath(import.meta.url)); // <repo>/src/main
const REPO_ROOT = join(HERE, "..", "..");
const SELF = fileURLToPath(import.meta.url);

/** 已读台账（两个桶；键是 `file<TAB>文本`，值是「为什么它在那儿」） */
const SNAPSHOT_PATH = join(HERE, "ui-text-net.snapshot.json");

/** 写模式给新条目留的占位理由：它让测试立刻红，逼人归类 */
const UNCLASSIFIED = "UNCLASSIFIED";

/** 归属字段：赋值 / 对象字面量里出现它们就当「这句话会进界面」 */
const UI_FIELDS = new Set(["message", "detail", "error"]);

type NetKind = "throw" | "ctor" | "assign" | "prop" | "handler" | "send";

interface NetHit {
  file: string;
  line: number;
  kind: NetKind;
  text: string;
}

/** 快照的形状：两个桶，键 `file<TAB>文本` → 理由 */
type Snapshot = {
  "ui-reachable": Record<string, string>;
  "not-reachable": Record<string, string>;
};

const BUCKETS = ["ui-reachable", "not-reachable"] as const;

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
  return scanSource(path, readFileSync(path, "utf8"));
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

function readSnapshot(): Snapshot {
  const parsed = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as Partial<Snapshot>;
  return {
    "ui-reachable": parsed["ui-reachable"] ?? {},
    "not-reachable": parsed["not-reachable"] ?? {},
  };
}

/** 两个桶里已有的键 → 理由（写模式沿用旧理由） */
function reasonsOf(snapshot: Snapshot): Map<string, string> {
  const out = new Map<string, string>();
  for (const bucket of BUCKETS) {
    for (const [key, reason] of Object.entries(snapshot[bucket])) out.set(key, reason);
  }
  return out;
}

function writeSnapshot(current: string[], previous: Snapshot): void {
  const old = reasonsOf(previous);
  const next: Snapshot = { "ui-reachable": {}, "not-reachable": {} };
  for (const key of current) {
    const reason = old.get(key);
    // 新条目落进 ui-reachable 并标成未归类：写快照不等于批准，测试随即变红
    next[reason === undefined ? "ui-reachable" : keepBucket(previous, key)][key] =
      reason ?? `${UNCLASSIFIED} — 新出现的中文字面量：先判断它该不该走 failMessage，再给它一句话理由`;
  }
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`已写入台账 ${SNAPSHOT_PATH}（${current.length} 条）——提交前看一眼 diff`);
}

function keepBucket(snapshot: Snapshot, key: string): (typeof BUCKETS)[number] {
  return key in snapshot["ui-reachable"] ? "ui-reachable" : "not-reachable";
}

describe("主进程静态网：最易上界面的中文字面量（原则见文件头）", () => {
  test("已知集合与台账（新增一条即红；失败时打印新增与消失的条目）", () => {
    const current = currentSnapshot();
    const snapshot = readSnapshot();
    const known = [...Object.keys(snapshot["ui-reachable"]), ...Object.keys(snapshot["not-reachable"])].sort();
    const knownSet = new Set(known);
    const currentSet = new Set(current);
    const added = current.filter((entry) => !knownSet.has(entry));
    const removed = known.filter((entry) => !currentSet.has(entry));
    if (process.env["UI_TEXT_NET_WRITE"] === "1") {
      writeSnapshot(current, snapshot);
      return;
    }
    if (added.length > 0 || removed.length > 0) {
      console.log(`静态网台账不一致：当前 ${current.length} 段，台账 ${known.length} 段`);
      for (const entry of added) console.log(`+ ${entry.replace("\t", "  ←  ")}`);
      for (const entry of removed) console.log(`- ${entry.replace("\t", "  ←  ")}`);
    }
    deepStrictEqual({ added, removed, count: current.length }, { added: [], removed: [], count: known.length });
  });

  test("台账本身：两个桶不重叠、每条都有理由、ui-reachable 没有未归类的条目", () => {
    const snapshot = readSnapshot();
    const overlap = Object.keys(snapshot["ui-reachable"]).filter((key) => key in snapshot["not-reachable"]);
    deepStrictEqual(overlap, []);
    const unreasoned = BUCKETS.flatMap((bucket) =>
      Object.entries(snapshot[bucket])
        .filter(([, reason]) => reason.trim() === "")
        .map(([key]) => `${bucket}: ${key}`),
    );
    deepStrictEqual(unreasoned, []);
    // 写模式先落下 UNCLASSIFIED，这条测试随即红：新中文必须先被归类
    const unclassified = Object.entries(snapshot["ui-reachable"])
      .filter(([, reason]) => reason.startsWith(UNCLASSIFIED))
      .map(([key]) => key);
    deepStrictEqual(unclassified, []);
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
