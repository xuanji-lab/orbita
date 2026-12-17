import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseSettings, galaxyBatterySaverOf } from "../../../../shared/settings.ts";
import { createPowerNotice, dustKeepUnderPower, POWER_NOTICE_MS, powerNoticeDue, powerSaveOf, type PowerNoticeIo } from "./power-save.ts";

/** 提示的假出口与假时钟：按顺序记下 show / hide / seen，计时由测试往前拨 */
function noticeHarness() {
  const log: string[] = [];
  let now = 0;
  const timers = new Map<object, { at: number; fire: () => void }>();
  const io: PowerNoticeIo = {
    show: () => {
      log.push("show");
    },
    hide: () => {
      log.push("hide");
    },
    markSeen: () => {
      log.push("seen");
    },
    setTimer: (ms, fire) => {
      const handle = {};
      timers.set(handle, { at: now + ms, fire });
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle as object);
    },
  };
  return {
    log,
    io,
    pending: () => timers.size,
    advance(ms: number): void {
      now += ms;
      for (const [handle, entry] of [...timers]) {
        if (entry.at <= now) {
          timers.delete(handle);
          entry.fire();
        }
      }
    },
  };
}

describe("离电省电档", () => {
  test("离电 → 省电，插电 → 恢复；开关关掉时离电也不省", () => {
    const enabled = galaxyBatterySaverOf(parseSettings({}));
    assert.equal(enabled, true, "缺席 = 开");
    // 一串真实顺序：开机接电 → 拔电 → 插电 → 关掉开关 → 再拔电
    const steps: [boolean, boolean, boolean][] = [
      [false, true, false],
      [true, true, true],
      [false, true, false],
      [false, false, false],
      [true, false, false],
    ];
    for (const [onBattery, on, expected] of steps) assert.equal(powerSaveOf({ onBattery, enabled: on }), expected, `电池 ${onBattery} · 开关 ${on}`);
  });

  test("提示只出一次：第一次进省电档出，记下之后再离电不出；没进省电档不出", () => {
    let seen = false;
    const shown: boolean[] = [];
    for (const saving of [false, true, false, true, true]) {
      const due = powerNoticeDue(saving, seen);
      shown.push(due);
      if (due) seen = true;
    }
    assert.deepEqual(shown, [false, true, false, false, false]);
  });

  test("提示开一次、六秒收：写「看过了」的回包不取消计时（回归：曾一直挂在会话区收不起来）", () => {
    const h = noticeHarness();
    const notice = createPowerNotice(h.io);
    notice.update({ loaded: false, saving: true, seen: false, visible: true });
    assert.deepEqual(h.log, [], "设置还没读回：不开");
    notice.update({ loaded: true, saving: true, seen: false, visible: true });
    assert.deepEqual(h.log, ["show", "seen"], "第一次进省电档：开，并记「看过了」");
    // 回包到了，seen 变 true——真机上正是这一步让旧实现清掉了刚起的计时
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    assert.equal(h.pending(), 1, "计时还在走");
    h.advance(POWER_NOTICE_MS - 1);
    assert.deepEqual(h.log, ["show", "seen"], "六秒没到：还开着");
    h.advance(1);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "六秒到点：收");
    assert.equal(h.pending(), 0);
    notice.update({ loaded: true, saving: false, seen: true, visible: true });
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "之后插电 / 再离电都不再出");
  });

  test("省电档结束（插上电 / 关掉开关）当场收，计时一并清掉", () => {
    const h = noticeHarness();
    const notice = createPowerNotice(h.io);
    notice.update({ loaded: true, saving: true, seen: false, visible: true });
    h.advance(2000);
    notice.update({ loaded: true, saving: false, seen: true, visible: true });
    assert.deepEqual(h.log, ["show", "seen", "hide"], "还没到六秒也收：已经不在省电档了");
    assert.equal(h.pending(), 0, "计时清掉");
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "到点不再多收一次");
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    assert.deepEqual(h.log, ["show", "seen", "hide"], "再离电：提示过一次，不再出");
  });

  test("没进省电档不开（台式机）；点「在设置里改」收", () => {
    const h = noticeHarness();
    const notice = createPowerNotice(h.io);
    notice.update({ loaded: true, saving: false, seen: false, visible: true });
    assert.deepEqual(h.log, []);
    notice.update({ loaded: true, saving: true, seen: false, visible: true });
    notice.dismiss();
    assert.deepEqual(h.log, ["show", "seen", "hide"]);
    assert.equal(h.pending(), 0);
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "点掉之后到点不再收一次");
  });


  test("会话页里进省电档：不出也不记「看过了」；回到首页仍在省电档才出一次，六秒收", () => {
    const h = noticeHarness();
    const notice = createPowerNotice(h.io);
    notice.update({ loaded: true, saving: true, seen: false, visible: false });
    assert.deepEqual(h.log, [], "会话页里进省电档：不开，也不记「看过了」");
    assert.equal(h.pending(), 0, "没有起计时");
    notice.update({ loaded: true, saving: true, seen: false, visible: true });
    assert.deepEqual(h.log, ["show", "seen"], "回到首页仍在省电档：这时才出这一次");
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    h.advance(POWER_NOTICE_MS - 1);
    assert.deepEqual(h.log, ["show", "seen"], "六秒没到：还开着");
    h.advance(1);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "六秒到点：收");
    assert.equal(h.pending(), 0);
    notice.update({ loaded: true, saving: true, seen: true, visible: false });
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "之后离开再回首页都不再出");
  });

  test("出着的时候离开首页：当场收、计时清掉，之后回首页不再出", () => {
    const h = noticeHarness();
    const notice = createPowerNotice(h.io);
    notice.update({ loaded: true, saving: true, seen: false, visible: true });
    h.advance(2000);
    notice.update({ loaded: true, saving: true, seen: true, visible: false });
    assert.deepEqual(h.log, ["show", "seen", "hide"], "还没到六秒也收：已经不在首页");
    assert.equal(h.pending(), 0, "计时清掉");
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "到点不再多收一次");
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "「看过了」已记下，回首页不再出");
  });

  test("出着的时候首页被设置页 / 看板盖住（!visible）：同样当场收、计时清掉，揭开后不再出", () => {
    const h = noticeHarness();
    const notice = createPowerNotice(h.io);
    notice.update({ loaded: true, saving: true, seen: false, visible: true });
    h.advance(1000);
    // 打开设置页 / 看板：主区不再显示首页（overlay 非 null）
    notice.update({ loaded: true, saving: true, seen: true, visible: false });
    assert.deepEqual(h.log, ["show", "seen", "hide"], "当场收");
    assert.equal(h.pending(), 0, "计时清掉");
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"]);
    // 关掉设置页回到首页，仍在省电档
    notice.update({ loaded: true, saving: true, seen: true, visible: true });
    h.advance(POWER_NOTICE_MS);
    assert.deepEqual(h.log, ["show", "seen", "hide"], "揭开后不再出");
  });

  test("省电档碎石带不显示，不省电时照设置的密度", () => {
    assert.equal(dustKeepUnderPower(0.5, true), 0);
    assert.equal(dustKeepUnderPower(0.5, false), 0.5);
    assert.equal(dustKeepUnderPower(1, false), 1);
  });
});
