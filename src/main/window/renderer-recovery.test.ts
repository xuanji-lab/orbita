import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  RECOVERY_MAX_RELOADS,
  RECOVERY_WINDOW_MS,
  createRendererRecovery,
  recoveryLabels,
  type RendererGoneDetails,
} from "./renderer-recovery.ts";

const CRASHED: RendererGoneDetails = { reason: "crashed", exitCode: 159 };

/** 可拨的表 */
function rig() {
  let now = 1_000_000;
  const decide = createRendererRecovery(() => now);
  return {
    decide,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("createRendererRecovery（界面进程没了之后怎么办）", () => {
  test("第一次崩：自动重载（界面进程死掉，会话都还在主进程）", () => {
    const r = rig();
    assert.deepEqual(r.decide(CRASHED), { action: "reload" });
  });

  test("各种死法都先重载：崩溃、内存超限、被系统回收、被杀、异常退出", () => {
    for (const reason of ["crashed", "oom", "cleaned", "killed", "abnormal-exit"]) {
      assert.deepEqual(rig().decide({ reason, exitCode: 0 }), { action: "reload" }, reason);
    }
  });

  test("同一个窗口里接连崩：窗口期内重载到上限就停手", () => {
    const r = rig();
    for (let i = 0; i < RECOVERY_MAX_RELOADS; i++) {
      r.advance(5_000);
      assert.deepEqual(r.decide(CRASHED), { action: "reload" }, `第 ${i + 1} 次应该重载`);
    }
    r.advance(5_000);
    assert.deepEqual(r.decide(CRASHED), { action: "give-up", why: "loop" }, "第 RECOVERY_MAX_RELOADS + 1 次停手");
  });

  test("窗口期过了再崩，重新计数：偶发的崩溃不会因为很久以前崩过就被放弃", () => {
    const r = rig();
    r.decide(CRASHED);
    r.decide(CRASHED);
    r.advance(RECOVERY_WINDOW_MS + 1);
    assert.deepEqual(r.decide(CRASHED), { action: "reload" });
  });

  test("界面进程根本起不来：不重载（重载多少次都一样）", () => {
    const r = rig();
    assert.deepEqual(r.decide({ reason: "launch-failed", exitCode: 0 }), { action: "give-up", why: "launch-failed" });
  });

  test("每个窗口各数各的：另一扇窗崩过，不影响这扇窗的计数", () => {
    const a = rig();
    const b = rig();
    a.decide(CRASHED);
    a.decide(CRASHED);
    assert.deepEqual(b.decide(CRASHED), { action: "reload" });
  });
});

describe("recoveryLabels（停手时那句话）", () => {
  test("中英两套都说清：崩了几次、东西没丢、该重启", () => {
    const zh = recoveryLabels("zh");
    const en = recoveryLabels("en");
    assert.match(zh.title, /崩溃/);
    assert.match(zh.body, /重启/);
    assert.match(zh.body, /还在/);
    assert.match(en.title, /crash/i);
    assert.match(en.body, /restart/i);
    assert.match(en.body, /safe/i);
    // 文案里的次数跟着上限走：改了 RECOVERY_MAX_RELOADS，这句话不能停在旧数字上
    const times = String(RECOVERY_MAX_RELOADS + 1);
    assert.ok(zh.body.includes(`${times} 次`), `中文文案应写「${times} 次」`);
    assert.ok(en.body.includes(`${times} times`), `英文文案应写「${times} times」`);
  });
});
