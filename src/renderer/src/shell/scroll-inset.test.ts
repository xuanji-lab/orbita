import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scrollBoxWatcher, scrollEdges, type ScrollBox, type ScrollEdges, type WatchEnv } from "./scroll-inset.ts";

const box = (over: Partial<Parameters<typeof scrollEdges>[0]>) => ({ offsetWidth: 300, clientWidth: 300, scrollHeight: 400, clientHeight: 400, scrollTop: 0, ...over });

describe("scrollEdges —— 滚动条占宽与底部渐隐", () => {
  test("没有溢出：没有滚动条宽、不渐隐", () => {
    assert.deepEqual(scrollEdges(box({})), { gap: 0, fade: false });
  });
  test("溢出：gap = 滚动条宽；没滚到底渐隐，滚到底（4px 以内）不渐隐", () => {
    assert.deepEqual(scrollEdges(box({ clientWidth: 289, scrollHeight: 700, clientHeight: 400 })), { gap: 11, fade: true });
    assert.equal(scrollEdges(box({ clientWidth: 289, scrollHeight: 700, clientHeight: 400, scrollTop: 297 })).fade, false);
    assert.equal(scrollEdges(box({ clientWidth: 289, scrollHeight: 700, clientHeight: 400, scrollTop: 150 })).fade, true);
  });
  test("1px 的取整误差不算溢出", () => {
    assert.equal(scrollEdges(box({ scrollHeight: 401 })).fade, false);
  });
});

/** 假的浏览器：记下盯了谁、摘了谁，变化与帧都由测试手动触发 */
function fakeEnv() {
  const watching: { box: ScrollBox; onChange: () => void; stopped: boolean }[] = [];
  const frames = new Map<number, () => void>();
  let next = 0;
  const env: WatchEnv<ScrollBox> = {
    watch: (box, onChange) => {
      const entry = { box, onChange, stopped: false };
      watching.push(entry);
      return () => {
        entry.stopped = true;
      };
    },
    frame: (run) => {
      next += 1;
      frames.set(next, run);
      return next;
    },
    cancelFrame: (id) => {
      frames.delete(id);
    },
  };
  const flush = (): void => {
    const pending = [...frames.values()];
    frames.clear();
    for (const run of pending) run();
  };
  return { env, watching, frames, flush };
}

describe("scrollBoxWatcher —— 跟着列表元素挂观察", () => {
  test("挂上就量一次；同一个元素再挂一次不重复观察", () => {
    const { env, watching } = fakeEnv();
    const seen: ScrollEdges[] = [];
    const watcher = scrollBoxWatcher(env, (edges) => seen.push(edges));
    const list = box({ clientWidth: 290, scrollHeight: 700 });
    watcher.attach(list);
    watcher.attach(list);
    assert.equal(watching.length, 1);
    assert.deepEqual(seen, [{ gap: 10, fade: true }]);
  });

  test("侧栏收起再展开换了新元素：旧的摘掉，新的挂上并马上量；之后新元素的变化照样量", () => {
    const { env, watching, flush } = fakeEnv();
    const seen: ScrollEdges[] = [];
    const watcher = scrollBoxWatcher(env, (edges) => seen.push(edges));
    const first = box({});
    watcher.attach(first);
    watcher.attach(null);
    assert.equal(watching[0]?.stopped, true, "收起时没摘掉旧元素的观察");
    const second = box({});
    watcher.attach(second);
    assert.equal(watching.length, 2, "展开后没盯新元素");
    assert.equal(watching[1]?.box, second);
    assert.equal(watching[1]?.stopped, false);
    second.clientWidth = 290;
    second.scrollHeight = 700;
    watching[1]?.onChange();
    flush();
    assert.deepEqual(seen.at(-1), { gap: 10, fade: true }, "新元素出了滚动条却没量到");
  });

  test("直接换成另一个元素（中间没有 null）也一样摘旧挂新", () => {
    const { env, watching } = fakeEnv();
    const watcher = scrollBoxWatcher(env, () => undefined);
    watcher.attach(box({}));
    watcher.attach(box({}));
    assert.deepEqual(watching.map((entry) => entry.stopped), [true, false]);
  });

  test("一帧里的多次变化只量一次；摘掉时没跑的帧撤掉", () => {
    const { env, watching, frames, flush } = fakeEnv();
    let count = 0;
    const watcher = scrollBoxWatcher(env, () => {
      count += 1;
    });
    watcher.attach(box({}));
    count = 0;
    watching[0]?.onChange();
    watching[0]?.onChange();
    assert.equal(frames.size, 1);
    flush();
    assert.equal(count, 1);
    watching[0]?.onChange();
    watcher.attach(null);
    assert.equal(frames.size, 0, "摘掉后还留着一帧");
  });
});
