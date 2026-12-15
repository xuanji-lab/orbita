/**
 * 切换闸门的时序行为测试（不是正则守卫）：F1 的形态是「.tex 的 flush 还没回来，
 * 标签已经切走了」，所以这里用真 Promise 卡住 flush，断言在那之前 `apply` 一眼都没跑。
 *
 * 对应验收实测：main.tex 输入 TEXGATE1 → chmod 444 → 文件树点 grid.xlsx，
 * 522 ms 内 active 切到 grid.xlsx、CodeMirror 卸载、磁盘仍无 token。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runSwitchGate, type SwitchGateInput } from "./switch-gate.ts";

/** 让出若干轮微任务 / 宏任务，用来观察「flush 还没回来时有没有偷偷 apply」 */
const settle = async (): Promise<void> => {
  for (let round = 0; round < 4; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("runSwitchGate：docx 落盘 → .tex 脏改动 → 才切", () => {
  it("两道闸都过才 apply，且 docx 在前、.tex 在后", async () => {
    const calls: string[] = [];
    const result = await runSwitchGate({
      flushDocx: async () => {
        calls.push("docx");
        return { ok: true };
      },
      tex: {
        isDirty: () => true,
        flush: async () => {
          calls.push("tex");
          return "saved";
        },
      },
      apply: () => calls.push("apply"),
    });
    assert.deepEqual(result, { kind: "switched" });
    assert.deepEqual(calls, ["docx", "tex", "apply"]);
  });

  it("docx 没落盘：.tex 一眼都不看，也不切", async () => {
    let texTouched = 0;
    let applied = 0;
    const result = await runSwitchGate({
      flushDocx: async () => ({ ok: false }),
      tex: {
        isDirty: () => {
          texTouched += 1;
          return true;
        },
        flush: async () => {
          texTouched += 1;
          return "saved";
        },
      },
      apply: () => {
        applied += 1;
      },
    });
    assert.deepEqual(result, { kind: "docx-blocked" });
    assert.equal(texTouched, 0);
    assert.equal(applied, 0);
  });

  /**
   * F1 回归：.tex 脏、flush 卡在写盘上。此刻**标签绝不能先切**；flush 最终失败
   * （chmod 444 → error）也绝不能切——否则 CodeMirror 一卸载，内存里的字就没了。
   */
  it("F1：.tex flush 未回时不切；flush 回 error 后仍不切（内存文本必须留着）", async () => {
    const writing = deferred<"clean" | "saved" | "conflict" | "error">();
    let flushStarted = 0;
    let applied = 0;
    const running = runSwitchGate({
      flushDocx: async () => ({ ok: true }),
      tex: {
        isDirty: () => true,
        flush: () => {
          flushStarted += 1;
          return writing.promise;
        },
      },
      apply: () => {
        applied += 1;
      },
    });
    await settle();
    assert.equal(flushStarted, 1, "脏的 .tex 应该在这时已经开始 flush");
    assert.equal(applied, 0, "flush 还没回来就 apply 了：F1 的丢字路径复现");

    writing.resolve("error");
    const result = await running;
    assert.deepEqual(result, { kind: "tex-blocked", outcome: "error" });
    assert.equal(applied, 0, "flush 失败仍然切走了：未保存文本会随组件卸载丢掉");
  });

  it("冲突（conflict）同样拦下，不 apply", async () => {
    let applied = 0;
    const result = await runSwitchGate({
      flushDocx: async () => ({ ok: true }),
      tex: { isDirty: () => true, flush: async () => "conflict" },
      apply: () => {
        applied += 1;
      },
    });
    assert.deepEqual(result, { kind: "tex-blocked", outcome: "conflict" });
    assert.equal(applied, 0);
  });

  it("不脏的 .tex 不触发 flush（切标签不该多等一次写盘）", async () => {
    let flushed = 0;
    const result = await runSwitchGate({
      flushDocx: async () => ({ ok: true }),
      tex: {
        isDirty: () => false,
        flush: async () => {
          flushed += 1;
          return "clean";
        },
      },
      apply: () => undefined,
    });
    assert.deepEqual(result, { kind: "switched" });
    assert.equal(flushed, 0);
  });

  it("没有 .tex 把手（docx 标签 / 编辑器已卸载）：只过 docx 闸", async () => {
    let applied = 0;
    const noTex: SwitchGateInput = {
      flushDocx: async () => ({ ok: true }),
      apply: () => {
        applied += 1;
      },
    };
    assert.deepEqual(await runSwitchGate(noTex), { kind: "switched" });
    assert.equal(applied, 1);
  });

  it("apply 只被调一次（闸门不会重复放行）", async () => {
    let applied = 0;
    await runSwitchGate({
      flushDocx: async () => ({ ok: true }),
      tex: { isDirty: () => true, flush: async () => "clean" },
      apply: () => {
        applied += 1;
      },
    });
    assert.equal(applied, 1);
  });
});
