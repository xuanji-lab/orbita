/**
 * 文字定位（锚点失效后的降级）：`searchText` / `pickOccurrence`。
 *
 * 两条硬要求：**唯一命中才写**（出现两次宁可拒绝，绝不猜），以及引文的空白写法与原文不同
 * 形时（排版产生的 nbsp / 换行）仍能找到同一处——但要如实回报命中了几个。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pickOccurrence, searchText } from "./docx-apply.ts";

describe("searchText", () => {
  it("逐字命中：每一处都给出起止偏移", () => {
    assert.deepEqual(searchText("abc abc", "abc"), [
      { start: 0, end: 3 },
      { start: 4, end: 7 },
    ]);
  });

  it("没有命中就是空数组；空引文 / 全空白不返回零宽命中", () => {
    assert.deepEqual(searchText("abc", "zzz"), []);
    assert.deepEqual(searchText("abc", ""), []);
    assert.deepEqual(searchText("abc", "   "), []);
  });

  it("空白不同形（nbsp / 连续空格）：压平后仍能找到，偏移映射回原文", () => {
    const text = "结果\u00a0是   这样";
    const hits = searchText(text, "结果 是 这样");
    assert.deepEqual(hits, [{ start: 0, end: text.length }]);
  });

  it("逐字命中优先：原文里有同样空白时不会被压平后的匹配顶掉", () => {
    const hits = searchText("a  b", "a  b");
    assert.deepEqual(hits, [{ start: 0, end: 4 }]);
  });
});

describe("pickOccurrence", () => {
  it("只有一处才算定位成功", () => {
    assert.deepEqual(pickOccurrence([{ start: 2, end: 5 }]), { start: 2, end: 5 });
    assert.equal(pickOccurrence([]), null);
    assert.equal(
      pickOccurrence([
        { start: 0, end: 1 },
        { start: 3, end: 4 },
      ]),
      null,
    );
  });
});

/* ── 锚点寻址的证据要求（验收 R1） ────────────────────────────────────────
 *
 * 「写哪」是这一刀的安全底线：块内偏移只对「选中那一刻」的文档成立。三项文本佐证
 * （selectedTextHash / quote / find）都缺时，偏移就是盲猜——**必须拒绝**，且一条 op
 * 都不能交给引擎。这里用真 snapshot + 假编辑器跑 resolveRange 分支（不碰 DOM）。
 */

import { schema } from "@stll/folio-core/prosemirror/schema";
import { createFolioAIEditSnapshot, hashFolioAIBlockText } from "@stll/folio-core/ai-edits";
import type { Node } from "prosemirror-model";
import type { DocxEditorRef } from "@stll/folio-react";
import type { DocxAgentEditRequest, DocxAnchor } from "@shared/docx";
import { applyDocxEdit } from "./docx-apply.ts";

const paragraphType = schema.nodes["paragraph"];
const docType = schema.nodes["doc"];
const PARAGRAPH_ID = "AAAA1111";
const BLOCK_TEXT = "今天我去了公园，流域出了结果。";

function makeParagraph(paraId: string, text: string): Node {
  if (paragraphType === undefined) throw new Error("folio schema 变了");
  return paragraphType.create({ paraId }, [schema.text(text)]);
}

/** 多段文档：第 i 段的 paraId 由 i 生成，文字由调用方给 */
function makeDoc(count: number, textAt: (index: number) => string): { doc: Node; paraIds: string[] } {
  if (docType === undefined || paragraphType === undefined) throw new Error("folio schema 变了");
  const paraIds: string[] = [];
  const paragraphs: Node[] = [];
  for (let i = 0; i < count; i += 1) {
    const paraId = i.toString(16).toUpperCase().padStart(8, "0");
    paraIds.push(paraId);
    paragraphs.push(makeParagraph(paraId, textAt(i)));
  }
  return { doc: docType.create(null, paragraphs), paraIds };
}

/** 一份只有一个段落的文档 + 它的快照 */
function fixture(): { doc: unknown; snapshot: unknown } {
  if (paragraphType === undefined || docType === undefined) throw new Error("folio schema 变了");
  const doc = docType.create(null, [paragraphType.create({ paraId: PARAGRAPH_ID }, [schema.text(BLOCK_TEXT)])]);
  return { doc, snapshot: createFolioAIEditSnapshot(doc) };
}

interface TraversalStats {
  /** `doc.descendants`（全文遍历）被调用了几次 */
  calls: number;
  /** 这些遍历一共访问了多少个节点 */
  visits: number;
}

/**
 * 包一层 `doc.descendants` 来数全文遍历。节点本身不变：`nodeAt` / 子节点都还是真节点，
 * 所以 `applyDocxEdit` 的行为不受影响。P0-3 靠它做结构性断言，而不是只看耗时。
 */
function countingDoc(doc: Node): { doc: Node; stats: TraversalStats } {
  const stats: TraversalStats = { calls: 0, visits: 0 };
  const wrapped = new Proxy(doc, {
    get(target, prop) {
      if (prop === "descendants") {
        return (callback: (node: Node, pos: number) => boolean | void): void => {
          stats.calls += 1;
          target.descendants((node, pos) => {
            stats.visits += 1;
            return callback(node, pos);
          });
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { doc: wrapped, stats };
}

/** 假编辑器：只实现 applyDocxEdit 用到的那几处；`applied` 记下引擎被调用过几次 */
function fakeRef(doc: unknown, snapshot: unknown): { ref: DocxEditorRef; applied: string[][] } {
  const applied: string[][] = [];
  const ref = {
    createAIEditSnapshot: () => snapshot,
    getEditorRef: () => ({ getView: () => ({ state: { doc } }) }),
    getTrackedChanges: () => [{ id: 1 }],
    applyAIEditOperations: (options: { operations: { id: string }[] }) => {
      applied.push(options.operations.map((op) => op.id));
      return { applied: [{ id: "edit_docx", revisionIds: [1] }], skipped: [] };
    },
  } as unknown as DocxEditorRef;
  return { ref, applied };
}

function request(patch: Partial<DocxAgentEditRequest>): DocxAgentEditRequest {
  return {
    sessionId: "s",
    workspaceId: null,
    path: "/tmp/a.docx",
    replace: "X",
    ...patch,
  };
}

const anchorWith = (patch: Record<string, unknown>) => ({
  v: 1 as const,
  path: "",
  blockId: PARAGRAPH_ID,
  blockOrdinal: 1,
  startOffset: 2,
  endOffset: 5,
  selectedTextHash: "",
  blockTextHash: "",
  quote: "",
  contextBefore: "",
  contextAfter: "",
  table: null,
  docHash: "",
  editSeq: 0,
  ...patch,
});

describe("锚点的文本佐证（R1）", () => {
  it("两项佐证都缺、也没有 find：拒绝，一条 op 都不交给引擎", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ anchor: anchorWith({}) }));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "stale");
    assert.match(outcome.ok === false ? outcome.error : "", /锚点缺文本佐证/);
    assert.deepEqual(applied, []);
  });

  it("只有 hash：通过（偏移处的文字哈希对得上才写）", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    const quote = BLOCK_TEXT.slice(2, 5);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ anchor: anchorWith({ selectedTextHash: hashFolioAIBlockText(quote) }) }));
    assert.equal(outcome.ok, true);
    assert.equal(applied.length, 1);
  });

  it("只有 quote：通过（偏移处的文字必须逐字等于引文）", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ anchor: anchorWith({ quote: BLOCK_TEXT.slice(2, 5) }) }));
    assert.equal(outcome.ok, true);
    assert.equal(applied.length, 1);
  });

  it("只有 quote 但偏移指到别处：按引文在该块内重新定位（reanchored），不写错位置", () => {
    const { doc, snapshot } = fixture();
    const { ref } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit(
      { ref, author: "张三" },
      request({ anchor: anchorWith({ startOffset: 0, endOffset: 2, quote: "流域出了" }) }),
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.ok === true ? outcome.groups[0]?.reanchored : false, true);
    assert.equal(outcome.ok === true ? outcome.groups[0]?.before : "", "流域出了");
  });

  it("两项都缺但给了 find：find 就是佐证，按它定位", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ anchor: anchorWith({}), find: "流域出了" }));
    assert.equal(outcome.ok, true);
    assert.equal(applied.length, 1);
    assert.equal(outcome.ok === true ? outcome.groups[0]?.before : "", "流域出了");
  });

  it("只有 blockId（没有任何文字佐证）：拒绝", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ blockId: PARAGRAPH_ID }));
    assert.equal(outcome.ok, false);
    assert.deepEqual(applied, []);
  });
});

describe("锚点字段整个缺省（RV-R1a）", () => {
  it("selectedTextHash / quote / find 都是 undefined：同一句 missing-evidence，不是 TypeError", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    // 线上真的会这么来：模型给的 JSON 少字段，或别的调用方直接构造一个瘦对象
    const bare = {
      v: 1,
      path: "",
      blockId: PARAGRAPH_ID,
      blockOrdinal: 1,
      startOffset: 0,
      endOffset: 2,
      blockTextHash: "",
      contextBefore: "",
      contextAfter: "",
      table: null,
      docHash: "",
      editSeq: 0,
    } as unknown as DocxAnchor;
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ anchor: bare, find: undefined as unknown as string }));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "stale");
    assert.match(outcome.ok === false ? outcome.error : "", /锚点缺文本佐证/);
    // 不能是运行时异常被兜成一句引擎错误
    assert.doesNotMatch(outcome.ok === false ? outcome.error : "", /trim|Cannot read|undefined/);
    assert.deepEqual(applied, []);
  });

  it("只有 hash（quote / find 缺省）照常写入 —— 缺省不影响有佐证的那条路", () => {
    const { doc, snapshot } = fixture();
    const { ref, applied } = fakeRef(doc, snapshot);
    const anchor = {
      v: 1,
      path: "",
      blockId: PARAGRAPH_ID,
      blockOrdinal: 1,
      startOffset: 2,
      endOffset: 5,
      selectedTextHash: hashFolioAIBlockText(BLOCK_TEXT.slice(2, 5)),
      blockTextHash: "",
      contextBefore: "",
      contextAfter: "",
      table: null,
      docHash: "",
      editSeq: 0,
    } as unknown as DocxAnchor;
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ anchor, find: undefined as unknown as string }));
    assert.equal(outcome.ok, true);
    assert.equal(applied.length, 1);
  });
});

/* ── 全文降级定位（只给 find）：正确性 + 线性 ─────────────────────────────
 *
 * 只给 find 时走 resolveRange 分支③。三件事不能用「看起来快」代替：
 *   1. 唯一命中写到正确的块，多处命中拒绝（绝不猜）；
 *   2. 20,000 段仍要在 100 ms 内完成（O(n²) 版本在这里是秒级）；
 *   3. 全文遍历次数与块数无关，总访问节点数随块数线性（结构性，不靠计时）。
 */

describe("全文降级定位（只给 find）", () => {
  const UNIQUE = "只在这一段出现的流域结论句。";

  it("P0-1 唯一命中：定位到正确块并写入", () => {
    const { doc, paraIds } = makeDoc(5, (i) => (i === 3 ? `第 ${i} 段：${UNIQUE}` : `第 ${i} 段：普通文字。`));
    const snapshot = createFolioAIEditSnapshot(doc);
    const { ref, applied } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ find: UNIQUE }));
    assert.equal(outcome.ok, true);
    assert.equal(outcome.ok === true ? outcome.groups[0]?.blockId : "", paraIds[3]);
    assert.equal(outcome.ok === true ? outcome.groups[0]?.before : "", UNIQUE);
    assert.equal(outcome.ok === true ? outcome.groups[0]?.reanchored : false, true);
    assert.equal(applied.length, 1);
  });

  it("P0-1 多处命中：拒绝，一条 op 都不交给引擎", () => {
    const { doc } = makeDoc(6, (i) => (i === 1 || i === 4 ? `第 ${i} 段：${UNIQUE}` : `第 ${i} 段：普通文字。`));
    const snapshot = createFolioAIEditSnapshot(doc);
    const { ref, applied } = fakeRef(doc, snapshot);
    const outcome = applyDocxEdit({ ref, author: "张三" }, request({ find: UNIQUE }));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "stale");
    assert.match(outcome.ok === false ? outcome.error : "", /不止一次/);
    assert.deepEqual(applied, []);
  });

  it("P0-3 全文遍历次数与块数无关，总访问节点数线性增长", () => {
    const run = (count: number): { stats: TraversalStats; hits: number } => {
      // 唯一命中放在最后一段：逼着降级查找扫完全文，不能提前收工
      const { doc } = makeDoc(count, (i) => (i === count - 1 ? `末段：${UNIQUE}` : `第 ${i} 段：普通文字。`));
      const snapshot = createFolioAIEditSnapshot(doc);
      const counted = countingDoc(doc);
      const { ref } = fakeRef(counted.doc, snapshot);
      const outcome = applyDocxEdit({ ref, author: "张三" }, request({ find: UNIQUE }));
      assert.equal(outcome.ok, true);
      return { stats: counted.stats, hits: outcome.ok === true ? outcome.groups.length : 0 };
    };
    const small = run(200);
    const big = run(20_000);
    assert.equal(small.hits, 1);
    assert.equal(big.hits, 1);
    // 结构：全文只遍历少数几次（旧实现对每个块各扫一遍，这里是 20,000 次）
    assert.ok(small.stats.calls <= 2, `200 段的全文遍历次数：${small.stats.calls}`);
    assert.equal(big.stats.calls, small.stats.calls, "全文遍历次数不能随块数增长");
    // 结构：访问节点数 ≤ 每段 3 个节点（段落 + 文字 + 余量），不是 n²
    assert.ok(big.stats.visits <= 3 * 20_000 + 10, `20,000 段的遍历访问节点数：${big.stats.visits}`);
    assert.ok(small.stats.visits <= 3 * 200 + 10, `200 段的遍历访问节点数：${small.stats.visits}`);
  });

  it("P0-2 20,000 段只给 find：applyDocxEdit 定位低于 100 ms", (t) => {
    const { doc, paraIds } = makeDoc(20_000, (i) => (i === 19_999 ? `末段：${UNIQUE}` : `第 ${i} 段：这一段的普通文字，用来把全文撑到两万段。`));
    const snapshot = createFolioAIEditSnapshot(doc);
    const { ref } = fakeRef(doc, snapshot);
    const samples: number[] = [];
    let last: ReturnType<typeof applyDocxEdit> | null = null;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      last = applyDocxEdit({ ref, author: "张三" }, request({ find: UNIQUE }));
      samples.push(performance.now() - started);
    }
    assert.equal(last?.ok, true);
    assert.equal(last?.ok === true ? last.groups[0]?.blockId : "", paraIds[19_999]);
    // 取 3 次的最好成绩：机器抖动（杀毒 / GC）不该单独判失败；O(n²) 版本是秒级，怎么取都过不了
    const best = Math.min(...samples);
    t.diagnostic(`20,000 段只给 find：${samples.map((s) => s.toFixed(1)).join(" / ")} ms`);
    assert.ok(best < 100, `20,000 段只给 find 的最快一次：${best.toFixed(1)} ms（3 次：${samples.map((s) => s.toFixed(1)).join(" / ")} ms）`);
  });
});
