import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DOCX_HISTORY_IDLE_MS,
  DOCX_HISTORY_LIMIT,
  DOCX_HISTORY_SAVED_LIMIT,
  createDocxHistoryTrim,
  type DocxHistoryHost,
} from "./docx-history.ts";

/**
 * 保存后 / 空闲时的收缩决策。**只测决定与调用时机**：trim 本身在引擎里（见
 * folio-history-patch.test.ts 对 HistoryManager 的直接断言）。
 */
type FakeState = {
  undoCount: number;
  pending: boolean;
  time: number;
  trims: number[];
};

function fakeHost(init: { undoCount: number; pending?: boolean; now?: number }): {
  host: DocxHistoryHost;
  state: FakeState;
} {
  const state: FakeState = {
    undoCount: init.undoCount,
    pending: init.pending ?? false,
    time: init.now ?? 0,
    trims: [],
  };
  return {
    state,
    host: {
      trim: (keep) => {
        state.trims.push(keep);
        state.undoCount = Math.min(state.undoCount, keep);
      },
      undoCount: () => state.undoCount,
      pending: () => state.pending,
      now: () => state.time,
    },
  };
}

describe("docx 文档历史：保存成功才收缩（P0-5）", () => {
  test("保存成功且已经干净：收到保存档，返回 true", () => {
    const { host, state } = fakeHost({ undoCount: 10 });
    const trim = createDocxHistoryTrim(host);
    strictEqual(trim.afterSave({ ok: true }), true);
    deepStrictEqual(state.trims, [DOCX_HISTORY_SAVED_LIMIT]);
    strictEqual(state.undoCount, DOCX_HISTORY_SAVED_LIMIT);
  });

  test("保存失败 / 冲突 / 闸门拦下：一条不淘汰（都是 ok:false）", () => {
    const { host, state } = fakeHost({ undoCount: 10 });
    const trim = createDocxHistoryTrim(host);
    strictEqual(trim.afterSave({ ok: false }), false);
    deepStrictEqual(state.trims, []);
    strictEqual(state.undoCount, 10);
  });

  test("保存成功了但写入期间又改了（仍有待存改动）：不收缩", () => {
    const { host, state } = fakeHost({ undoCount: 10, pending: true });
    const trim = createDocxHistoryTrim(host);
    strictEqual(trim.afterSave({ ok: true }), false);
    deepStrictEqual(state.trims, []);
  });

  test("历史本来就不超过保存档：不重复 trim（不触发多余的 emit）", () => {
    const { host, state } = fakeHost({ undoCount: DOCX_HISTORY_SAVED_LIMIT });
    const trim = createDocxHistoryTrim(host);
    strictEqual(trim.afterSave({ ok: true }), false);
    deepStrictEqual(state.trims, []);
  });
});

describe("docx 文档历史：空闲收缩（P0-3 / P0-4）", () => {
  test("未到空闲阈值不动；到阈值才收到保存档", () => {
    const { host, state } = fakeHost({ undoCount: DOCX_HISTORY_LIMIT, now: 1000 });
    const trim = createDocxHistoryTrim(host);
    state.time = 1000 + DOCX_HISTORY_IDLE_MS - 1;
    strictEqual(trim.pollIdle(), false);
    deepStrictEqual(state.trims, []);
    state.time = 1000 + DOCX_HISTORY_IDLE_MS;
    strictEqual(trim.pollIdle(), true);
    deepStrictEqual(state.trims, [DOCX_HISTORY_SAVED_LIMIT]);
  });

  test("有空闲但仍有未保存改动：不收缩（等它落盘）", () => {
    const { host, state } = fakeHost({ undoCount: DOCX_HISTORY_LIMIT, pending: true, now: 0 });
    const trim = createDocxHistoryTrim(host);
    state.time = DOCX_HISTORY_IDLE_MS * 10;
    strictEqual(trim.pollIdle(), false);
    deepStrictEqual(state.trims, []);
  });

  test("改动会重置空闲计时（noteEdit）", () => {
    const { host, state } = fakeHost({ undoCount: DOCX_HISTORY_LIMIT, now: 0 });
    const trim = createDocxHistoryTrim(host);
    state.time = DOCX_HISTORY_IDLE_MS - 1000;
    trim.noteEdit();
    state.time = DOCX_HISTORY_IDLE_MS + 1000; // 距上次改动 2 s
    strictEqual(trim.pollIdle(), false);
    state.time = DOCX_HISTORY_IDLE_MS - 1000 + DOCX_HISTORY_IDLE_MS;
    strictEqual(trim.pollIdle(), true);
  });

  test("历史条数已经很小：空闲不重复 trim", () => {
    const { host, state } = fakeHost({ undoCount: 2, now: 0 });
    const trim = createDocxHistoryTrim(host);
    state.time = DOCX_HISTORY_IDLE_MS * 5;
    strictEqual(trim.pollIdle(), false);
    deepStrictEqual(state.trims, []);
  });
});
