import { ok, strictEqual, deepStrictEqual } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { DOCX_HISTORY_LIMIT, DOCX_HISTORY_SAVED_LIMIT } from "./docx-history.ts";

/**
 * folio patch 的行为守卫（`patches/README.md`）。
 *
 * 未被 patch 的 folio 0.30.0 / 0.62.0：`DocxEditor` 固定 `maxEntries: 100`，
 * `HistoryManager` 每条历史留一整份 Document 模型，而 `DocxEditorRef` 没有
 * clear / trim 入口——8,000 段持续共改 3 分钟，堆从约 76 MB 涨到 1.46 GB。
 *
 * 这里直接加载 node_modules 里**装好并打过 patch** 的 HistoryManager（走 require，
 * 避开包 exports 只暴露部分子路径的限制），断言上限、trim 的语义（只淘汰旧条目、
 * 当前文档不变、近期 undo/redo 仍可用）与留存字节数；再对 folio-react 的 bundle
 * 做一次文本守卫（Ref 方法没法在 node 里真调，类型检查管不到运行时）。
 */
interface HistorySnapshotLike {
  undoCount: number;
  redoCount: number;
}
interface HistoryEntryLike<T> {
  state: T;
  timestamp: number;
}
interface HistoryManagerLike<T> {
  readonly state: T;
  push: (state: T, description?: string) => void;
  undo: () => T | undefined;
  redo: () => T | undefined;
  trim: (keep: number) => HistorySnapshotLike;
  getUndoStack: () => HistoryEntryLike<T>[];
  getRedoStack: () => HistoryEntryLike<T>[];
  getSnapshot: () => HistorySnapshotLike;
  subscribe: (listener: () => void) => () => void;
}
type HistoryManagerCtor = new <T>(
  initialState: T,
  options?: { maxEntries?: number; groupingInterval?: number },
) => HistoryManagerLike<T>;

/** 仓库根（测试文件在 src/renderer/src/features/docx/ 下） */
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const historyModule = createRequire(import.meta.url)(
  join(repoRoot, "node_modules/@stll/folio-core/dist/managers/HistoryManager.js"),
) as { HistoryManager: HistoryManagerCtor };
const HistoryManager = historyModule.HistoryManager;

/** groupingInterval: 0——测试要每一次 push 都是一条独立历史（引擎默认 500 ms 内会合并） */
function makeManager<T>(initial: T, maxEntries: number): HistoryManagerLike<T> {
  return new HistoryManager<T>(initial, { maxEntries, groupingInterval: 0 });
}

const undoStates = <T,>(manager: HistoryManagerLike<T>): T[] => manager.getUndoStack().map((entry) => entry.state);

describe("文档历史上限（P0-1）", () => {
  test("maxEntries 就是硬上限：400 次 push 之后只留最近 10 条（不再留 100 份模型）", () => {
    const manager = makeManager(0, DOCX_HISTORY_LIMIT);
    for (let i = 1; i <= 400; i += 1) manager.push(i);
    strictEqual(manager.getUndoStack().length, DOCX_HISTORY_LIMIT);
    strictEqual(manager.state, 400);
    deepStrictEqual(
      undoStates(manager),
      Array.from({ length: DOCX_HISTORY_LIMIT }, (_, index) => 400 - DOCX_HISTORY_LIMIT + index),
    );
  });

  test("Agent 写入与用户输入共用同一个 HistoryManager：谁 push 都吃同一个上限", () => {
    const manager = makeManager<string>("base", DOCX_HISTORY_LIMIT);
    for (let i = 0; i < 50; i += 1) manager.push(`user-${i}`);
    for (let i = 0; i < 50; i += 1) manager.push(`agent-${i}`);
    strictEqual(manager.getUndoStack().length, DOCX_HISTORY_LIMIT);
    strictEqual(manager.state, "agent-49");
  });
});

describe("trim：只淘汰旧条目（P0-3 / P0-4）", () => {
  test("trim 后当前文档是同一个对象；undo 只剩最近的几条", () => {
    const manager = makeManager({ rev: "v0" }, 100);
    for (let i = 1; i <= 20; i += 1) manager.push({ rev: `v${i}` });
    const current = manager.state;
    const counts = manager.trim(DOCX_HISTORY_SAVED_LIMIT);
    deepStrictEqual(counts, { undoCount: DOCX_HISTORY_SAVED_LIMIT, redoCount: 0 });
    // 收缩不 reset、不 reload：当前文档还是刚才那一份（同一引用）
    strictEqual(manager.state, current);
    deepStrictEqual(
      undoStates(manager).map((state) => state.rev),
      ["v17", "v18", "v19"],
    );
    strictEqual(manager.undo()?.rev, "v19");
    strictEqual(manager.undo()?.rev, "v18");
    strictEqual(manager.undo()?.rev, "v17");
    strictEqual(manager.undo(), undefined);
  });

  test("trim 之后最近的 redo 仍可用，最远的那条按上限淘汰", () => {
    const manager = makeManager("s0", 100);
    manager.push("s1");
    manager.push("s2");
    manager.push("s3");
    manager.undo();
    manager.undo();
    deepStrictEqual(manager.getRedoStack().map((entry) => entry.state), ["s3", "s2"]);
    manager.trim(1);
    deepStrictEqual(manager.getRedoStack().map((entry) => entry.state), ["s2"]);
    strictEqual(manager.redo(), "s2");
  });

  test("trim(0)：两个栈清空，但当前文档原样保留", () => {
    const manager = makeManager({ rev: "v0" }, 10);
    manager.push({ rev: "v1" });
    manager.push({ rev: "v2" });
    const current = manager.state;
    deepStrictEqual(manager.trim(0), { undoCount: 0, redoCount: 0 });
    strictEqual(manager.state, current);
    strictEqual(manager.undo(), undefined);
  });

  test("已经在上限内时 trim 不动栈、也不发通知（避免多余的 emit / 重渲染）", () => {
    const manager = makeManager(0, 10);
    manager.push(1);
    manager.push(2);
    let notifications = 0;
    const off = manager.subscribe(() => {
      notifications += 1;
    });
    deepStrictEqual(manager.trim(10), { undoCount: 2, redoCount: 0 });
    strictEqual(notifications, 0);
    manager.trim(1);
    strictEqual(notifications, 1);
    off();
  });
});

/**
 * 8,000 段样本的留存回归：只断言「留下来的文档份数 / 字节数」，不断言进程堆——
 * 堆里还有测试自己造的临时对象，要看的是历史**留住**了多少。
 */
type Paragraph = { text: string; style: string };
type LargeDoc = { generation: string; paragraphs: Paragraph[] };

const largeDoc = (generation: number): LargeDoc => ({
  // 定宽：每份样本的序列化字节数一致，「份数」才算得准
  generation: `g${String(generation).padStart(4, "0")}`,
  paragraphs: Array.from({ length: 8000 }, (_, index) => ({
    text: `第 ${index + 1} 段：持续共改时的正文样本，用来量文档历史实际留住的字节。`,
    style: index % 7 === 0 ? "Heading 1" : "Normal",
  })),
});
const byteSize = (value: unknown): number => JSON.stringify(value).length;

describe("8,000 段持续编辑的留存回归（P0-2 的分配量口径）", () => {
  test("3 分钟（360 条）之后，历史留住的文档份数不超过上限 + 当前，保存档更小", () => {
    const manager = makeManager(largeDoc(0), DOCX_HISTORY_LIMIT);
    for (let generation = 1; generation <= 360; generation += 1) manager.push(largeDoc(generation));

    const oneDoc = byteSize(largeDoc(0));
    const retainedBytes = (): number =>
      byteSize(manager.state) +
      manager.getUndoStack().reduce((sum, entry) => sum + byteSize(entry.state), 0) +
      manager.getRedoStack().reduce((sum, entry) => sum + byteSize(entry.state), 0);

    const beforeSave = retainedBytes();
    ok(
      beforeSave <= oneDoc * (DOCX_HISTORY_LIMIT + 1),
      `编辑期留住了 ${beforeSave} 字节（约 ${(beforeSave / oneDoc).toFixed(1)} 份文档），超过上限`,
    );
    // 旧的 100 条上限会留下约 100 份：现在至少小一个量级
    ok(beforeSave * 5 < oneDoc * 100, `编辑期留存 ${beforeSave} 字节，没有比旧的上限小一个量级`);

    manager.trim(DOCX_HISTORY_SAVED_LIMIT);
    const afterSave = retainedBytes();
    ok(
      afterSave <= oneDoc * (DOCX_HISTORY_SAVED_LIMIT + 1),
      `保存档留住了 ${afterSave} 字节（约 ${(afterSave / oneDoc).toFixed(1)} 份文档），超过保存档上限`,
    );
  });
});

describe("folio-react patch 装上了（Ref 层的运行时守卫）", () => {
  const dist = join(repoRoot, "node_modules/@stll/folio-react/dist");

  test("DocxEditor 用 historyMaxEntries 建历史，Ref 暴露 trimHistory", () => {
    const bundles = readdirSync(dist).filter((name) => /^renderAsync-.*\.js$/.test(name));
    ok(bundles.length > 0, `没找到 folio-react 的 renderAsync bundle（${dist}）`);
    const source = bundles.map((name) => readFileSync(join(dist, name), "utf8")).join("\n");
    ok(
      source.includes("maxEntries: historyMaxEntries ?? 100"),
      "folio-react patch 没生效：DocxEditor 仍固定 maxEntries: 100",
    );
    ok(
      source.includes("trimHistory: (keep) => history.trim(keep)"),
      "folio-react patch 没生效：DocxEditorRef 没有 trimHistory",
    );
  });

  test("PagedEditor 的布局回调从 ref 取 layout/blocks/measures，不再把整份排版关进闭包上下文", () => {
    const bundles = readdirSync(dist).filter((name) => /^renderAsync-.*\.js$/.test(name));
    const source = bundles.map((name) => readFileSync(join(dist, name), "utf8")).join("\n");
    ok(source.includes("const blocksRef = useRef([]);"), "folio-react patch 没生效：缺少 blocksRef");
    ok(source.includes("const measuresRef = useRef([]);"), "folio-react patch 没生效：缺少 measuresRef");
    ok(source.includes("blocksRef.current = outcome.blocks;"), "排版结束时没有同步 blocksRef");
    ok(source.includes("measuresRef.current = outcome.measures;"), "排版结束时没有同步 measuresRef");
    const shadow = "const layout = layoutRef.current, blocks = blocksRef.current, measures = measuresRef.current;";
    const count = source.split(shadow).length - 1;
    ok(count >= 12, `只有 ${count} 个布局回调改成从 ref 读（应至少 12 个）`);
    // 引发表膨的 updateSelectionOverlay 依赖里不能再有整份 layout/blocks/measures
    const start = source.indexOf("const updateSelectionOverlay = useCallback");
    const end = source.indexOf("runtime.commitSelectionUpdate(updateSelectionOverlay)", start);
    ok(start > 0 && end > start, "没找到 updateSelectionOverlay");
    const block = source.slice(start, end);
    ok(block.includes(shadow), "updateSelectionOverlay 没有从 ref 读布局");
    ok(!/\n\t\t(layout|blocks|measures),/.test(block), "updateSelectionOverlay 的依赖里还挂着 layout/blocks/measures");
  });

  test("类型声明里也带着这两个入口（DocxView 的编译期契约）", () => {
    const declarations = readdirSync(dist)
      .filter((name) => name.endsWith(".d.ts"))
      .map((name) => readFileSync(join(dist, name), "utf8"))
      .join("\n");
    ok(declarations.includes("historyMaxEntries?: number"), "DocxEditorProps 没有 historyMaxEntries");
    ok(declarations.includes("trimHistory: (keep: number)"), "DocxEditorRef 没有 trimHistory");
    ok(declarations.includes("getHistoryStats"), "DocxEditorRef 没有 getHistoryStats");
  });
});
