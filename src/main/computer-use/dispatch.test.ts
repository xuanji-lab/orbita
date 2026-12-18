/**
 * 接线层（main/computer-use/dispatch.ts）：按动作选资源键 → 要租约 → 下发。
 *
 * 这里只验三件事，都是真实事故的形状：
 *   1. computer_* 拿不到桌面键时**不下发**（否则两条动作序列交错、两边都收到成功）；
 *   2. sandbox_* 在别人持桌面时**照常下发**（每会话一个 Edge 之后的并行，v1.5-2 的关键回归）；
 *   3. 桌面键被硬上限收回后，那个会话的下一条命令收到终态错误，只拦一条。
 *
 * 下发函数是注入的：数调用次数就够，不需要沙箱、不需要 electron。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createComputerUseDispatcher } from "./dispatch.ts";
import { createComputerUseLease, type ComputerUseLease, type LeaseClock } from "./lease.ts";
import { COMPUTER_USE_DESKTOP_KEY, sessionDesktopKey } from "../../shared/computer-use.ts";
import { cuLanguage, setComputerUseUiLanguage } from "./ui-language.ts";
import { computerUseFailureMessage, computerUseReceiptText } from "../../agent/computer-use-receipt.ts";
import type {
  ComputerUseExpectation,
  ComputerUseToolOutcome,
  ComputerUseToolRequest,
  ComputerUseVerification,
} from "../../shared/computer-use.ts";
import {
  computerUseAuditFile,
  createComputerUseAuditWriter,
  readComputerUseTrace,
  type ComputerUseAuditRecord,
} from "./audit.ts";

/** 回执正文由 agent 层渲染（H5 阶段 2）：测试断言读渲染后的文本。 */
const outText = (value: ComputerUseToolOutcome): string =>
  value.ok
    ? computerUseReceiptText(value, cuLanguage())
    : computerUseFailureMessage(value, cuLanguage(), { toolName: "computer-click" });


/** 假时钟（同 lease.test.ts：手动推进，触发期间新挂的定时器也参与本次推进） */
function fakeClock(): LeaseClock & { advance(ms: number): void } {
  let current = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => current,
    setTimeout(callback, ms): () => void {
      const id = nextId++;
      timers.set(id, { at: current + ms, callback });
      return () => timers.delete(id);
    },
    advance(ms: number): void {
      const target = current + ms;
      for (;;) {
        let dueId: number | null = null;
        let dueAt = Number.POSITIVE_INFINITY;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < dueAt) {
            dueId = id;
            dueAt = timer.at;
          }
        }
        if (dueId === null) break;
        const timer = timers.get(dueId);
        timers.delete(dueId);
        if (timer === undefined) continue;
        current = timer.at;
        timer.callback();
      }
      current = target;
    },
  };
}

/**
 * 回执比对：traceId 每轮随机生成，单独校验它存在，其余字段逐字比。
 * 旧回执别的字段一个字都不许变——这是 PR6「旧请求行为不变」在接线层的钉子。
 */
function assertOutcome(outcome: ComputerUseToolOutcome, expected: Record<string, unknown>): void {
  assert.equal(typeof outcome.traceId, "string");
  const record = outcome as unknown as Record<string, unknown>;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "traceId") continue;
    rest[key] = value;
  }
  assert.deepEqual(rest, expected);
}

const SCREENSHOT: ComputerUseToolRequest = { action: "screenshot", maxWidth: 1280 };
const WINDOW_SHOT: ComputerUseToolRequest = { action: "screenshot", maxWidth: 1280, window: 4321 };
const NAVIGATE: ComputerUseToolRequest = { action: "sandbox-navigate", url: "https://example.com" };
const UIA_LIST: ComputerUseToolRequest = { action: "uia-list", window: 4321 };
const UIA_ACT: ComputerUseToolRequest = { action: "uia-act", window: 4321, ref: "g1:r2", perform: "invoke" };
/** 已删除的 focus 动作：旧 agent / 旧会话记录里还可能夹着它（宽化对象模拟，不走正常类型） */
const LEGACY_UIA_FOCUS = { action: "uia-act", window: 4321, ref: 2, perform: "focus" } as unknown as ComputerUseToolRequest;

const titled = (titles: Record<string, string>) => async (sessionId: string) => titles[sessionId] ?? "";

/** 让 microtask / setImmediate 跑一轮：dispatch 内部先 await titleOf 才进队列 */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(titles: Record<string, string> = {}) {
  const clock = fakeClock();
  const lease = createComputerUseLease({ clock });
  const calls: string[] = [];
  const cancelCalls: string[] = [];
  const dispatcher = createComputerUseDispatcher({
    lease,
    titleOf: titled(titles),
    runPixels: async (sessionId): Promise<ComputerUseToolOutcome> => {
      calls.push(`pixels:${sessionId}`);
      return { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
    },
    runBrowser: async (sessionId): Promise<ComputerUseToolOutcome> => {
      calls.push(`browser:${sessionId}`);
      return { ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } };
    },
    cancelGuest: (sessionId) => {
      cancelCalls.push(sessionId);
    },
  });
  return { clock, lease, dispatcher, calls, cancelCalls };
}

describe("接线：computer_* 走桌面独占", () => {
  test("A 持桌面时 B 的 computer_* 不下发，错误点名占用者", async () => {
    const { clock, lease, dispatcher, calls } = setup({ A: "整理发票", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "整理发票");
    const pending = dispatcher.dispatch("B", SCREENSHOT);
    await flush(); // 让 B 真正排进队列（30s 等待是假时钟）
    assert.equal(lease.queueDepth("desktop:exclusive"), 1);
    clock.advance(30_000);
    const outcome = await pending;
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outText(outcome), /整理发票/);
      assert.match(outText(outcome), /不要重试/);
    }
    assert.deepEqual(calls, []); // 一次都没下发
  });

  test("桌面空着时 computer_* 正常下发", async () => {
    const { dispatcher, calls } = setup({ A: "任务甲" });
    const outcome = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["pixels:A"]);
  });
});

describe("接线：sandbox_* 走每会话浏览器（关键回归）", () => {
  test("别人持桌面时 sandbox_* 照常下发（不排队、不失败）", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const outcome = await dispatcher.dispatch("B", NAVIGATE);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["browser:B"]);
    // 桌面仍然在 A 手上，B 没有偷偷占它
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");
  });

  test("两个会话同时做网页任务：都没进桌面的队列", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    const [a, b] = await Promise.all([
      dispatcher.dispatch("A", NAVIGATE),
      dispatcher.dispatch("B", NAVIGATE),
    ]);
    assert.deepEqual([a.ok, b.ok], [true, true]);
    assert.deepEqual(calls.sort(), ["browser:A", "browser:B"]);
    assert.equal(lease.queueDepth("desktop:exclusive"), 0);
    assert.equal(lease.owner("browser:A")?.sessionId, "A");
    assert.equal(lease.owner("browser:B")?.sessionId, "B");
  });
});

describe("接线：桌面键被硬上限收回后只拦一条", () => {
  test("收回后的下一条命令收到终态错误且不下发；再下一条照常", async () => {
    const { clock, dispatcher, calls } = setup({ A: "任务甲" });
    await dispatcher.dispatch("A", SCREENSHOT);
    // 模拟租约事件：15 分钟硬上限把这个会话收回了
    dispatcher.noteHoldExpired("A");
    clock.advance(15 * 60_000);

    const blocked = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.match(outText(blocked), /15 分钟/);
      assert.match(outText(blocked), /不要重试/);
    }
    assert.deepEqual(calls, ["pixels:A"]); // 只有第一次真下发了

    const retried = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(retried.ok, true);
    assert.deepEqual(calls, ["pixels:A", "pixels:A"]);
  });

  test("forget 之后不再拦（会话删了 / 重开）", async () => {
    const { dispatcher, calls } = setup({ A: "任务甲" });
    dispatcher.noteHoldExpired("A");
    dispatcher.forget("A");
    const outcome = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["pixels:A"]);
  });
});

describe("接线：按窗口截图不占桌面租约（多会话各拍各的窗口）", () => {
  test("A 持桌面时 B 的窗口截图照常下发，不进队列，桌面仍归 A", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const outcome = await dispatcher.dispatch("B", WINDOW_SHOT);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["pixels:B"]);
    // PrintWindow 读窗口自己的 surface：不需要、也没有偷偷拿到桌面键
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");
    assert.equal(lease.queueDepth("desktop:exclusive"), 0);
  });

  test("桌面空闲时窗口截图也不留下桌面租约（不占就是一次都不碰）", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲" });
    const outcome = await dispatcher.dispatch("A", WINDOW_SHOT);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["pixels:A"]);
    assert.equal(lease.owner("desktop:exclusive"), null);
  });

  test("硬上限收回的标记不会被窗口截图吃掉：下一条真正的像素命令仍收到终态错误", async () => {
    const { dispatcher, calls } = setup({ A: "任务甲" });
    dispatcher.noteHoldExpired("A");
    const window = await dispatcher.dispatch("A", WINDOW_SHOT);
    assert.equal(window.ok, true, "窗口截图不碰桌面，不该被别人的收回事件拦下");

    const blocked = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(outText(blocked), /15 分钟/);
    assert.deepEqual(calls, ["pixels:A"]);
  });

  test("整桌面截图仍然申请桌面租约（回归：新分支没有把老的路径一起放过）", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲" });
    const outcome = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ["pixels:A"]);
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A", "整桌面截图必须持桌面键");
  });
});

describe("接线：UIA 车道不占桌面租约（写操作也不抢前台）", () => {
  test("A 持桌面时 B 的 uia-act / uia-list 照常下发，不进队列，桌面仍归 A", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const act = await dispatcher.dispatch("B", UIA_ACT);
    const list = await dispatcher.dispatch("B", UIA_LIST);
    assert.deepEqual([act.ok, list.ok], [true, true]);
    assert.deepEqual(calls, ["pixels:B", "pixels:B"]);
    // AutoSetFocus 关掉之后不移动前台焦点：没有偷偷拿到桌面键，也没有排队
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");
    assert.equal(lease.queueDepth("desktop:exclusive"), 0);
  });

  test("桌面空闲时 UIA 请求也不留下桌面租约（不占就是一次都不碰）", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲" });
    await dispatcher.dispatch("A", UIA_LIST);
    await dispatcher.dispatch("A", UIA_ACT);
    assert.deepEqual(calls, ["pixels:A", "pixels:A"]);
    assert.equal(lease.owner("desktop:exclusive"), null);
  });

  test("硬上限收回的标记不会被 UIA 吃掉：下一条真正的像素命令仍收到终态错误", async () => {
    const { dispatcher, calls } = setup({ A: "任务甲" });
    dispatcher.noteHoldExpired("A");
    const uia = await dispatcher.dispatch("A", UIA_ACT);
    assert.equal(uia.ok, true, "UIA 不碰桌面，不该被别人的收回事件拦下");

    const blocked = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(outText(blocked), /15 分钟/);
    assert.deepEqual(calls, ["pixels:A"]);
  });

  test("像素输入仍然必须持桌面键（UIA 的分流没把 click / type / key / scroll 一起放过）", async () => {
    const { clock, lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const click = dispatcher.dispatch("B", { action: "click", x: 1, y: 2 });
    await flush();
    assert.equal(lease.queueDepth("desktop:exclusive"), 1, "像素路径必须排队等待");
    clock.advance(30_000); // 等不到就让假时钟到点，收尾这条 promise（不然测试进程挂着不退出）
    const outcome = await click;
    assert.equal(outcome.ok, false);
    assert.deepEqual(calls, [], "拿不到桌面键，像素命令一次都不许下发");
  });
});

describe("接线：已删除的 focus 请求被当场拒，并给出替代路径", () => {
  test("A 持桌面时 B 发 focus：不排队也不下发，直接回一句换路建议", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const outcome = await dispatcher.dispatch("B", LEGACY_UIA_FOCUS);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      // 文案里必须有像素退路与 UIA 退路：模型看不见 UI，不说清它只会重试同一个动作
      assert.match(outText(outcome), /computer_click/);
      assert.match(outText(outcome), /invoke/);
      assert.match(outText(outcome), /setValue/);
      assert.doesNotMatch(outText(outcome), /整理发票/, "它不进桌面队列，不该回「被别人占着」");
    }
    assert.deepEqual(calls, []);
    assert.equal(lease.queueDepth("desktop:exclusive"), 0, "focus 已经没有资格进桌面队列");
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");
  });

  test("桌面空着时也不下发、不拿锁（删掉的动作不能因为锁闲着就放过去）", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲" });
    const outcome = await dispatcher.dispatch("A", LEGACY_UIA_FOCUS);
    assert.equal(outcome.ok, false);
    assert.deepEqual(calls, []);
    assert.equal(lease.owner("desktop:exclusive"), null);
  });

  test("它不消费硬上限收回的标记（不碰桌面，标记留给下一条像素命令）", async () => {
    const { dispatcher, calls } = setup({ A: "任务甲" });
    dispatcher.noteHoldExpired("A");
    const focus = await dispatcher.dispatch("A", LEGACY_UIA_FOCUS);
    assert.equal(focus.ok, false);
    if (!focus.ok) assert.match(outText(focus), /computer_click/, "回的是「动作已删除」，不是 15 分钟终态");

    const blocked = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(outText(blocked), /15 分钟/);
    assert.deepEqual(calls, []);
  });

  test("回归：合法的三条 UIA 动作仍然不拿桌面键（没把整条车道一起塞进队列）", async () => {
    const { lease, dispatcher, calls } = setup({ A: "任务甲", B: "任务乙" });
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const act = await dispatcher.dispatch("B", UIA_ACT);
    const list = await dispatcher.dispatch("B", UIA_LIST);
    assert.deepEqual([act.ok, list.ok], [true, true]);
    assert.deepEqual(calls, ["pixels:B", "pixels:B"]);
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");
    assert.equal(lease.queueDepth("desktop:exclusive"), 0);
  });
});

describe("接线：L2b 的桌面键是「每会话一个」", () => {
  /** 与生产接线同形：desktopKey 由运行时门面给（L2b → desktop:session:<id>） */
  function setupPerSession(titles: Record<string, string> = {}) {
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    const calls: string[] = [];
    const dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: titled(titles),
      desktopKey: (sessionId) => sessionDesktopKey(sessionId),
      runPixels: async (sessionId): Promise<ComputerUseToolOutcome> => {
        calls.push(`pixels:${sessionId}`);
        return { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
      },
      runBrowser: async (sessionId): Promise<ComputerUseToolOutcome> => {
        calls.push(`browser:${sessionId}`);
        return { ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } };
      },
    });
    return { clock, lease, dispatcher, calls };
  }

  test("A 与 B 各自的桌面上课互不排队（L2b 的核心收益）", async () => {
    const { dispatcher, calls, lease } = setupPerSession({ A: "任务甲", B: "任务乙" });
    const [a, b] = await Promise.all([dispatcher.dispatch("A", SCREENSHOT), dispatcher.dispatch("B", SCREENSHOT)]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    // 两次都立刻下发；键是两个不同的键
    assert.deepEqual(calls.sort(), ["pixels:A", "pixels:B"]);
    assert.notEqual(lease.owner(sessionDesktopKey("A"))?.sessionId, lease.owner(sessionDesktopKey("B"))?.sessionId);
  });

  test("同一会话的两条动作仍然串行（同一块桌面、同一个焦点）", async () => {
    const { dispatcher, lease } = setupPerSession({ A: "任务甲" });
    const first = dispatcher.dispatch("A", SCREENSHOT);
    const second = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    // 同一会话的 acquire 是幂等续期，所以两条都能过；关键是键没变、没有为第二个位置排队
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(lease.owner(sessionDesktopKey("A"))?.sessionId, "A");
  });

  test("L2b 的键不会撞上 L2 的全局键（desktop:exclusive 不是某个会话的键）", async () => {
    assert.equal(sessionDesktopKey("exclusive"), "desktop:session:exclusive");
    assert.notEqual(sessionDesktopKey("exclusive"), COMPUTER_USE_DESKTOP_KEY);
    // 空 id 退回全局键：调用方 bug 时宁可拿一把保守的共享锁
    assert.equal(sessionDesktopKey("  "), COMPUTER_USE_DESKTOP_KEY);
  });
});


// ── 出口的语言闸（2026-11-28）─────────────────────────────────────────

/**
 * 所有 computer_* / sandbox_* 回执都从 `dispatch` 出去，所以它是「英文界面不露中文」的最后一道闸：
 * lane 抛上来的、别的模块转进来的中文错误，在这里换成英文（认得出的给完整英文，认不出的给通用句）。
 */
describe("接线：回执出口的语言闸", () => {
  const runWith = (error: string, errorCode?: string) => {
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    const outcome: ComputerUseToolOutcome = {
      ok: false,
      reason: { code: "guest-error", detail: error },
      ...(errorCode === undefined ? {} : { errorCode }),
    };
    return createComputerUseDispatcher({
      lease,
      titleOf: async () => "",
      runPixels: async (): Promise<ComputerUseToolOutcome> => outcome,
      runBrowser: async (): Promise<ComputerUseToolOutcome> => outcome,
    });
  };

  test("英文界面：桥回的中文错误换成英文（不含 CJK）", async () => {
    setComputerUseUiLanguage("en");
    try {
      const dispatcher = runWith("沙箱里的 Edge 没有在运行（或已经退出）");
      const outcome = await dispatcher.dispatch("A", NAVIGATE);
      assert.equal(outcome.ok, false);
      const message = outcome.ok === false ? outText(outcome) : "";
      assert.doesNotMatch(message, /[一-鿿]/);
      assert.match(message, /not running/); // cdp 的自愈判据也要认得出这句
    } finally {
      setComputerUseUiLanguage("zh");
    }
  });

  test("英文界面：认不出的中文错误给通用句（原文不上界面）", async () => {
    setComputerUseUiLanguage("en");
    try {
      const raw = "一句以后才会出现的桥错误";
      const dispatcher = runWith(raw);
      const outcome = await dispatcher.dispatch("A", NAVIGATE);
      assert.equal(outcome.ok, false);
      const message = outcome.ok === false ? outText(outcome) : "";
      assert.doesNotMatch(message, /[一-鿿]/);
      assert.equal(message.includes(raw), false);
      assert.match(message, /Details are in the application log/);
    } finally {
      setComputerUseUiLanguage("zh");
    }
  });

  test("失败分类优先走 errorCode：文案不含密码词也换成当前语言的密码拒绝句", async () => {
    setComputerUseUiLanguage("en");
    try {
      const dispatcher = runWith("request denied", "password-field");
      const outcome = await dispatcher.dispatch("A", NAVIGATE);
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.errorCode, "password-field");
      assert.match(outText(outcome), /password field/i);
      assert.doesNotMatch(outText(outcome), /request denied/);
    } finally {
      setComputerUseUiLanguage("zh");
    }
    setComputerUseUiLanguage("zh");
    const dispatcher = runWith("request denied", "password-field");
    const outcome = await dispatcher.dispatch("A", NAVIGATE);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outText(outcome), /密码框/);
  });

  test("中文界面：原文一个字都不改（归类标签由 agent 层追加）", async () => {
    setComputerUseUiLanguage("zh");
    const raw = "沙箱里的 Edge 没有在运行（或已经退出）";
    const dispatcher = runWith(raw);
    const outcome = await dispatcher.dispatch("A", NAVIGATE);
    assert.equal(outcome.ok === false ? (outcome.reason.detail ?? outcome.reason.code) : "", raw);
    assert.ok(outText(outcome).startsWith(raw));
  });

  test("成功的回执不经过它（正文一个字符都不变）", async () => {
    setComputerUseUiLanguage("en");
    try {
      const { dispatcher } = setup({ A: "任务甲" });
      const outcome = await dispatcher.dispatch("A", SCREENSHOT);
      assertOutcome(outcome, { ok: true, receipt: { code: "typed", params: { chars: 1 } } });
    } finally {
      setComputerUseUiLanguage("zh");
    }
  });
});

// ── 宿主侧取消位（PR1）：撤销 / 急停把在飞的那条结掉，并立刻放资源 ─────────
describe("接线：取消位（cancel / resume）", () => {
  test("空闲 cancel 不通知桥端（开轮胶水每轮都会调 cancel，不能杀空闲的 CDP worker）", () => {
    const { dispatcher, cancelCalls } = setup({ A: "任务甲" });
    // 模拟 submitTurn：setTurnOrigin → onTurnAbandoned → cancel → resume，此前用过浏览器
    dispatcher.cancel("A");
    dispatcher.resume("A");
    dispatcher.cancel("A");
    assert.deepEqual(cancelCalls, [], "没有在飞命令就不该写桥标记（那会杀 CDP worker / Edge）");
  });

  test("有在飞命令时 cancel 仍通知桥端（cancelGuest），且不等待它完成", async () => {
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    const cancelCalls: string[] = [];
    let resolveRun: (() => void) | undefined;
    const dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: async () => "任务甲",
      runPixels: async () => ({ ok: true, receipt: { code: "typed", params: { chars: 1 } } }),
      runBrowser: async () => {
        await new Promise<void>((resolve) => {
          resolveRun = resolve;
        });
        return { ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } };
      },
      cancelGuest: (sessionId) => {
        cancelCalls.push(sessionId);
        return new Promise<void>(() => undefined); // 永不完成：cancel 不许等它
      },
    });
    const flight = dispatcher.dispatch("A", NAVIGATE);
    await flush();
    await flush();
    dispatcher.cancel("A");
    assert.deepEqual(cancelCalls, ["A"], "在飞命令被取消时要通知桥（它得停注入 / 杀 worker）");
    resolveRun?.();
    const outcome = await flight;
    assert.equal(outcome.ok, false);
  });

  test("在飞时 cancelGuest 抛错 / 异步失败不改变宿主侧取消语义", async () => {
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    let resolveRun: (() => void) | undefined;
    const dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: async () => "任务甲",
      runPixels: async () => ({ ok: true, receipt: { code: "typed", params: { chars: 1 } } }),
      runBrowser: async () => {
        await new Promise<void>((resolve) => {
          resolveRun = resolve;
        });
        return { ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } };
      },
      cancelGuest: () => {
        throw new Error("映射目录抖了");
      },
    });
    // 空闲时取消：桥根本不被告知，宿主侧照样生效
    dispatcher.cancel("A");
    assert.equal((await dispatcher.dispatch("A", SCREENSHOT)).ok, false);
    dispatcher.resume("A");

    // 在飞时取消：cancelGuest 抛错也不能把宿主取消拖垮
    const flight = dispatcher.dispatch("A", NAVIGATE);
    await flush();
    await flush();
    assert.doesNotThrow(() => dispatcher.cancel("A"));
    resolveRun?.();
    const outcome = await flight;
    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /已被取消/);
  });

  /** 可控的 runPixels：返回一个手动 resolve 的 promise，用来模拟「命令正在飞」 */
  function setupDeferred(titles: Record<string, string> = { A: "任务甲", B: "任务乙" }) {
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    const calls: string[] = [];
    const pending: Array<() => void> = [];
    const dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: titled(titles),
      runPixels: async (sessionId): Promise<ComputerUseToolOutcome> => {
        calls.push(`pixels:${sessionId}`);
        await new Promise<void>((resolve) => pending.push(resolve));
        return { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
      },
      runBrowser: async (sessionId): Promise<ComputerUseToolOutcome> => {
        calls.push(`browser:${sessionId}`);
        await new Promise<void>((resolve) => pending.push(resolve));
        return { ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } };
      },
    });
    return { clock, lease, dispatcher, calls, pending };
  }

  test("在飞的命令被取消：结果丢掉、回「已取消」、租约立刻释放", async () => {
    setComputerUseUiLanguage("en");
    try {
      const { lease, dispatcher, calls, pending } = setupDeferred();
      const flight = dispatcher.dispatch("A", SCREENSHOT);
      await flush();
      await flush();
      assert.deepEqual(calls, ["pixels:A"]);
      assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");

      dispatcher.cancel("A");
      // 资源立刻放：B 不用等到 idle 线
      assert.equal(lease.owner("desktop:exclusive"), null);
      pending.shift()?.();
      const outcome = await flight;
      assert.equal(outcome.ok, false);
      assert.match(outText(outcome), /was cancelled/);
      assert.doesNotMatch(outText(outcome), /点完了/);
    } finally {
      setComputerUseUiLanguage("zh");
    }
  });

  test("取消不是消费式：cancel 后连续 3 条命令全部被拦，resume 后恢复", async () => {
    setComputerUseUiLanguage("zh");
    const { dispatcher, calls, pending } = setupDeferred();
    dispatcher.cancel("A");
    for (let index = 0; index < 3; index++) {
      const blocked = await dispatcher.dispatch("A", SCREENSHOT);
      assert.equal(blocked.ok, false, `第 ${index + 1} 条`);
      assert.match(outText(blocked), /已被取消/);
    }
    assert.deepEqual(calls, [], "resume 之前到达的命令一条都不许下发");

    dispatcher.resume("A");
    const resumed = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    await flush();
    pending.shift()?.();
    assertOutcome(await resumed, { ok: true, receipt: { code: "typed", params: { chars: 1 } } });
    assert.deepEqual(calls, ["pixels:A"]);
  });

  test("取消标记不被新命令消费：在飞期间 cancel，新命令先到，在飞结果仍然作废", async () => {
    setComputerUseUiLanguage("zh");
    const { dispatcher, calls, pending } = setupDeferred();
    const inFlight = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    await flush();
    dispatcher.cancel("A");

    // 新命令先到：它被拦下，但不会替在飞的那条“签收”/消费取消标记
    const newcomer = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(newcomer.ok, false);
    assert.match(outText(newcomer), /已被取消/);

    pending.shift()?.();
    const old = await inFlight;
    assert.equal(old.ok, false, "在飞的那条即使新命令先到也不许翻身");
    assert.match(outText(old), /已被取消/);
    assert.deepEqual(calls, ["pixels:A"]);
  });

  test("没有命令在飞时取消：下一条命令被拦下、不下发；resume 后恢复", async () => {
    setComputerUseUiLanguage("zh");
    const { lease, dispatcher, calls, pending } = setupDeferred();
    // A 先拿着桌面（模拟上一轮），然后急停：没有 dispatch 在飞
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    dispatcher.cancel("A");
    assert.equal(lease.owner("desktop:exclusive"), null);

    // 取消之后到达的第一条命令必须被入口拦下（消费式：只拦这一条）
    const blocked = await dispatcher.dispatch("A", { action: "click", x: 1, y: 2 });
    assert.equal(blocked.ok, false);
    assert.match(outText(blocked), /已被取消/);
    assert.deepEqual(calls, [], "取消后到达的新命令不许下发");

    // resume（回到 idle / 新一轮开始）清位：下一条照常下发
    dispatcher.resume("A");
    const resumed = dispatcher.dispatch("A", { action: "click", x: 1, y: 2 });
    await flush();
    await flush();
    pending.shift()?.();
    assertOutcome(await resumed, { ok: true, receipt: { code: "typed", params: { chars: 1 } } });
    assert.deepEqual(calls, ["pixels:A"]);
  });

  test("取消标记只由 resume 清掉：没有命令在飞时 cancel，后续多条都拦；resume 后放行", async () => {
    setComputerUseUiLanguage("zh");
    const { dispatcher, calls, pending } = setupDeferred();
    dispatcher.cancel("A");
    assert.equal((await dispatcher.dispatch("A", SCREENSHOT)).ok, false);
    assert.equal((await dispatcher.dispatch("A", SCREENSHOT)).ok, false);
    dispatcher.resume("A");

    const second = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    await flush();
    pending.shift()?.();
    assertOutcome(await second, { ok: true, receipt: { code: "typed", params: { chars: 1 } } });
    assert.deepEqual(calls, ["pixels:A"]);
  });

  test("旧在飞命令 resume 后完成仍然作废（resume 不重置轮次代号）", async () => {
    setComputerUseUiLanguage("zh");
    const { dispatcher, calls, pending } = setupDeferred();
    const old = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    await flush();
    dispatcher.cancel("A");
    dispatcher.resume("A");

    // 新命令（新代号）先跑并成功
    const fresh = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    await flush();
    assert.equal(pending.length, 2);
    pending[0]?.();
    pending[1]?.();
    assert.equal((await old).ok, false, "旧在飞命令属于被取消的那一轮");
    assertOutcome(await fresh, { ok: true, receipt: { code: "typed", params: { chars: 1 } } });
    assert.deepEqual(calls, ["pixels:A", "pixels:A"]);
  });

  test("窗口截图 / UIA 直通路径：真正 runPixels 之前就检查取消，不下发", async () => {
    setComputerUseUiLanguage("zh");
    const { dispatcher, calls } = setupDeferred();
    dispatcher.cancel("A");
    const windowShot = await dispatcher.dispatch("A", { action: "screenshot", maxWidth: 1280, window: 4321 });
    const uia = await dispatcher.dispatch("A", { action: "uia-act", window: 4321, ref: "g1:r2", perform: "invoke" });
    assert.equal(windowShot.ok, false);
    assert.equal(uia.ok, false);
    assert.deepEqual(calls, [], "直通路径也不能把已取消的命令真发下去");
  });

  test("取消落在 preflight 之前：命令被拦且不遗留租约", async () => {
    setComputerUseUiLanguage("zh");
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    let releaseTitle: (() => void) | undefined;
    const calls: string[] = [];
    const dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: async () => {
        await new Promise<void>((resolve) => {
          releaseTitle = resolve;
        });
        return "会话A";
      },
      runPixels: async (sessionId): Promise<ComputerUseToolOutcome> => {
        calls.push(`pixels:${sessionId}`);
        return { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
      },
      runBrowser: async (): Promise<ComputerUseToolOutcome> => ({ ok: true, receipt: { code: "typed", params: { chars: 0 } } }),
    });
    const flight = dispatcher.dispatch("A", SCREENSHOT);
    await flush();
    await flush();
    dispatcher.cancel("A");
    releaseTitle?.();
    const outcome = await flight;
    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /已被取消/);
    assert.deepEqual(calls, []);
    assert.equal(lease.owner("desktop:exclusive"), null, "取消发生在 preflight 之前，不能留下租约");
  });

  test("旧轮晚回来的命令不能放掉新轮正在持有的桌面（resume 后 epoch 不匹配 ≠ 取消态）", async () => {
    setComputerUseUiLanguage("zh");
    const { clock, lease, dispatcher, calls, pending } = setupDeferred();
    // 旧轮的 click 在飞，拿着 desktop:exclusive
    const old = dispatcher.dispatch("A", { action: "click", x: 1, y: 2 });
    await flush();
    await flush();
    assert.deepEqual(calls, ["pixels:A"]);
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A");

    // 撤销 → 新轮开始：旧轮的结果作废，但不许它回来时放掉新轮的锁
    dispatcher.cancel("A");
    dispatcher.resume("A");
    const fresh = dispatcher.dispatch("A", { action: "click", x: 3, y: 4 });
    await flush();
    await flush();
    assert.equal(pending.length, 2);
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A", "新轮已拿到桌面");

    // 旧轮此刻才回来：结果作废，但不能替新轮把锁放掉
    pending[0]?.();
    const stale = await old;
    assert.equal(stale.ok, false);
    assert.match(outText(stale), /已被取消/);
    assert.equal(lease.owner("desktop:exclusive")?.sessionId, "A", "新轮的租约仍归 A");

    // 其它会话抢不到；被拦下且不下发
    const other = dispatcher.dispatch("B", SCREENSHOT);
    await flush();
    assert.equal(lease.queueDepth("desktop:exclusive"), 1);
    clock.advance(30_000);
    const blocked = await other;
    assert.equal(blocked.ok, false);
    assert.deepEqual(calls, ["pixels:A", "pixels:A"], "B 一次都没下发");

    // 新轮正常收尾
    pending[1]?.();
    assertOutcome(await fresh, { ok: true, receipt: { code: "typed", params: { chars: 1 } } });
  });

  test("sandbox_* 同样受取消位约束（浏览器车道也在下发口后面）", async () => {
    setComputerUseUiLanguage("en");
    try {
      const { dispatcher, calls, pending } = setupDeferred();
      const flight = dispatcher.dispatch("A", NAVIGATE);
      await flush();
      await flush();
      assert.deepEqual(calls, ["browser:A"]);
      dispatcher.cancel("A");
      pending.shift()?.();
      const outcome = await flight;
      assert.equal(outcome.ok, false);
      assert.match(outText(outcome), /was cancelled/);
    } finally {
      setComputerUseUiLanguage("zh");
    }
  });

  test("排队期间被取消：拿到租约也不真的下发（下发前最后一道检查）", async () => {
    setComputerUseUiLanguage("zh");
    const { lease, dispatcher, calls } = setupDeferred();
    await lease.acquire("desktop:exclusive", "A", "任务甲");
    const flight = dispatcher.dispatch("B", SCREENSHOT);
    await flush();
    await flush();
    dispatcher.cancel("B");
    lease.release("desktop:exclusive", "A");
    const outcome = await flight;
    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /已被取消/);
    assert.deepEqual(calls, []);
  });

  test("cancel 落在 preflight 之后、runWithLease 的 acquire 与 run 之间：不真正下发、不遗留学租约", async () => {
    setComputerUseUiLanguage("zh");
    const clock = fakeClock();
    const realLease = createComputerUseLease({ clock });
    const calls: string[] = [];
    let dispatcher: ReturnType<typeof createComputerUseDispatcher> | undefined;
    /** preflight 是第 1 次 acquire，runWithLease 内部是第 2 次；在它上面落下 cancel */
    let acquires = 0;
    const lease: ComputerUseLease = {
      ...realLease,
      acquire: async (key, sessionId, title) => {
        acquires += 1;
        if (acquires === 2) dispatcher?.cancel(sessionId);
        return await realLease.acquire(key, sessionId, title);
      },
    };
    dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: async () => "会话A",
      runPixels: async (sessionId): Promise<ComputerUseToolOutcome> => {
        calls.push(`pixels:${sessionId}`);
        return { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
      },
      runBrowser: async (): Promise<ComputerUseToolOutcome> => ({ ok: true, receipt: { code: "typed", params: { chars: 0 } } }),
    });

    const outcome = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(acquires, 2, "preflight + runWithLease 的两次 acquire 都发生了");
    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /已被取消/);
    assert.doesNotMatch(outText(outcome), /点完了/);
    assert.deepEqual(calls, [], "取消态下命令一次都不许下发");
    assert.equal(realLease.owner("desktop:exclusive"), null, "被重新拿到的锁要放掉，不留给下一轮");
  });
});

// ── PR6：traceId / expect / 失败分类 / safe stop / 审计 ─────────────────────
describe("接线：PR6 收口（traceId / expect / 卡住检测 / 审计）", () => {
  /** 假审计器：只记内存，不碰盘（真实写盘在 audit.test.ts） */
  function fakeAudit() {
    const records: ComputerUseAuditRecord[] = [];
    const shots: { traceId: string; seq: number; mime: string | undefined }[] = [];
    return {
      records,
      shots,
      async append(record: ComputerUseAuditRecord) {
        records.push(record);
      },
      async archiveShot(_sessionId: string, traceId: string, seq: number, _data: string, mime: string | undefined) {
        shots.push({ traceId, seq, mime });
        return `/tmp/${traceId}/${seq}.jpg`;
      },
      async flush() {},
    };
  }

  function pr6Setup(
    options: {
      pixels?: (request: ComputerUseToolRequest) => ComputerUseToolOutcome | Promise<ComputerUseToolOutcome>;
      verify?: (expect: ComputerUseExpectation) => Promise<ComputerUseVerification>;
    } = {},
  ) {
    const clock = fakeClock();
    const lease = createComputerUseLease({ clock });
    const calls: string[] = [];
    const audit = fakeAudit();
    let counter = 0;
    const dispatcher = createComputerUseDispatcher({
      lease,
      titleOf: async () => "任务甲",
      runPixels: async (sessionId, request) => {
        calls.push(`pixels:${sessionId}:${request.action}`);
        return options.pixels?.(request) ?? { ok: true, receipt: { code: "typed", params: { chars: 1 } } };
      },
      runBrowser: async (sessionId, request) => {
        calls.push(`browser:${sessionId}:${request.action}`);
        return { ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } };
      },
      ...(options.verify === undefined ? {} : { runVerify: async (_sessionId, expect) => options.verify!(expect) }),
      audit,
      newTraceId: () => `trace-${++counter}`,
      now: () => 1_000,
    });
    return { dispatcher, lease, calls, audit };
  }

  test("traceId：同一轮所有动作共享；resume 开新 trace；审计按 seq 记录", async () => {
    const { dispatcher, audit } = pr6Setup();
    const first = await dispatcher.dispatch("A", SCREENSHOT);
    const second = await dispatcher.dispatch("A", { action: "click", x: 3, y: 4 });
    assert.equal(typeof first.traceId, "string");
    assert.equal(second.traceId, first.traceId);
    assert.deepEqual(audit.records.map((record) => record.seq), [1, 2]);
    assert.deepEqual(audit.records.map((record) => record.action), ["screenshot", "click"]);

    dispatcher.resume("A");
    const third = await dispatcher.dispatch("A", SCREENSHOT);
    assert.notEqual(third.traceId, first.traceId, "resume 开新 trace");
    assert.equal(audit.records[2]?.seq, 1, "新 trace 的序号从 1 开始");
  });

  test("expect：核对通过 → expectMatched=true + verification；未通过 → failureKind=noop", async () => {
    const pass = pr6Setup({
      pixels: () => ({ ok: true, receipt: { code: "typed", params: { chars: 1, delivery: "confirmed", noEvidence: false } }, delivery: "confirmed", evidence: { kind: "value", detail: "x=1" } }),
      verify: async () => ({ kind: "element-exists", matched: true, detail: "selector=\"#ok\" appeared=true expected=true" }),
    });
    const ok = await pass.dispatcher.dispatch("A", {
      action: "click",
      x: 1,
      y: 2,
      intent: "点确定",
      expect: { kind: "element-exists", selector: "#ok" },
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.expectMatched, true);
      assert.equal(ok.verification?.kind, "element-exists");
      assert.equal(ok.evidence?.kind, "text", "核对证据跟着回执走");
      assert.match(outText(ok), /核对通过/);
    }

    const denied = pr6Setup({
      pixels: () => ({ ok: true, receipt: { code: "typed", params: { chars: 1, delivery: "confirmed", noEvidence: false } }, delivery: "confirmed", evidence: { kind: "value", detail: "x=1" } }),
      verify: async () => ({
        kind: "element-exists",
        matched: false,
        detail: "selector=\"#ok\" appeared=false expected=true",
        nextRung: "observe",
      }),
    });
    const missed = await denied.dispatcher.dispatch("A", {
      action: "click",
      x: 1,
      y: 2,
      expect: { kind: "element-exists", selector: "#ok" },
    });
    assert.equal(missed.ok, true);
    if (missed.ok) {
      assert.equal(missed.expectMatched, false);
      assert.equal(missed.failureKind, "noop");
      assert.equal(missed.nextRung, "observe");
      assert.ok(missed.evidence !== undefined, "未命中也要给读到的证据");
      assert.match(outText(missed), /核对未通过/);
    }
  });

  test("失败动作带 expect：回执补 expectMatched=false，且不发核对命令；审计也带上", async () => {
    let verifyCalls = 0;
    const { dispatcher, audit } = pr6Setup({
      pixels: () => ({ ok: false, reason: { code: "guest-error", detail: "没有找到目标" } }),
      verify: async () => {
        verifyCalls += 1;
        return { kind: "element-exists", matched: true, detail: "unexpected" };
      },
    });
    const outcome = await dispatcher.dispatch("A", {
      action: "click",
      x: 1,
      y: 1,
      expect: { kind: "element-exists", selector: "#ok" },
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.expectMatched, false);
    assert.equal(verifyCalls, 0, "失败动作不许为 expect 额外发读取命令");
    assert.equal(audit.records[0]?.expectMatched, false);
  });

  test("密码拒绝的 errorCode 透传到分类：permission / user（不看中文词根）", async () => {
    const { dispatcher } = pr6Setup({
      pixels: () => ({
        ok: false,
        reason: { code: "guest-error", detail: "选择器「#pw」是密码框：已拒绝输入" },
        delivery: "refused",
        errorCode: "password-field",
      }),
    });
    const outcome = await dispatcher.dispatch("A", { action: "type", text: "hunter2" });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.errorCode, "password-field", "errorCode 要留在失败回执上");
      assert.equal(outcome.failureKind, "permission");
      assert.equal(outcome.nextRung, "user");
    }
  });

  test("失败分类上到回执：超时 → failureKind=timeout / nextRung=observe", async () => {
    const { dispatcher } = pr6Setup({ pixels: () => ({ ok: false, reason: { code: "guest-error", detail: "命令超时（45s）" } }) });
    const outcome = await dispatcher.dispatch("A", { action: "click", x: 1, y: 2 });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.failureKind, "timeout");
      assert.equal(outcome.nextRung, "observe");
    }
  });

  test("同一无效写动作连续 3 次：第 3 次正常完成并回 safeStop；之后写动作被拦、只读件照常；resume 解封", async () => {
    const { dispatcher, calls, lease } = pr6Setup({
      pixels: () => ({ ok: true, receipt: { code: "typed", params: { chars: 1, delivery: "suspected_noop", noEvidence: false } }, delivery: "suspected_noop" }),
    });
    const click: ComputerUseToolRequest = { action: "click", x: 9, y: 9 };
    const one = await dispatcher.dispatch("A", click);
    const two = await dispatcher.dispatch("A", click);
    const three = await dispatcher.dispatch("A", click);
    assert.equal(one.ok, true);
    assert.equal(one.safeStop, undefined);
    assert.equal(two.safeStop, undefined);
    assert.equal(three.ok, true, "第 3 次本身正常完成");
    assert.equal(three.safeStop?.blockedUntilResume, true);
    assert.equal(three.safeStop?.invalidCount, 3);
    assert.match(three.ok ? outText(three) : "", /卡住检测/);
    assert.equal(lease.owner("desktop:exclusive"), null, "触发后租约按现有路径释放");

    const before = calls.length;
    const blocked = await dispatcher.dispatch("A", { action: "click", x: 9, y: 9 });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.match(outText(blocked), /写操作已停/);
      assert.equal(blocked.failureKind, "noop");
      assert.equal(blocked.nextRung, "stop");
      assert.equal(blocked.safeStop?.blockedUntilResume, true);
    }
    assert.equal(calls.length, before, "被拦的写动作不许下发");

    // 只读件照常（诊断通道不能被停掉）
    const shot = await dispatcher.dispatch("A", SCREENSHOT);
    assert.equal(shot.ok, true);
    assert.equal(calls[calls.length - 1], "pixels:A:screenshot");

    dispatcher.resume("A");
    const afterResume = await dispatcher.dispatch("A", { action: "click", x: 9, y: 9 });
    assert.equal(afterResume.ok, true);
    assert.equal(afterResume.safeStop, undefined);
  });

  test("失败同样计数：连续 3 次同一目标失败也触发 safe stop", async () => {
    const { dispatcher } = pr6Setup({ pixels: () => ({ ok: false, reason: { code: "guest-error", detail: "没有找到目标" } }) });
    const click: ComputerUseToolRequest = { action: "click", x: 1, y: 1 };
    await dispatcher.dispatch("A", click);
    await dispatcher.dispatch("A", click);
    const third = await dispatcher.dispatch("A", click);
    assert.equal(third.safeStop?.blockedUntilResume, true);
  });

  test("verify 动作走 runVerify：只读、不占桌面、回 matched + 证据", async () => {
    const { dispatcher, calls } = pr6Setup({
      verify: async (expect) => ({ kind: expect.kind, matched: true, detail: "ok" }),
    });
    const outcome = await dispatcher.dispatch("A", {
      action: "verify",
      expect: { kind: "url-contains", contains: "/done" },
    });
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.expectMatched, true);
      assert.equal(outcome.verification?.matched, true);
    }
    assert.deepEqual(calls, [], "verify 不经过像素 / 浏览器下发口");
  });

  test("取消出口写审计：入口已取消与在飞被取消都落 ok:false / cancel / stop / traceId / seq，且不记录原文", async () => {
    // 入口已取消：不进入下发，但审计仍要有一行可回放
    {
      const { dispatcher, audit } = pr6Setup();
      dispatcher.cancel("A");
      const blocked = await dispatcher.dispatch("A", {
        action: "uia-act",
        window: 4321,
        ref: "g1:r2",
        perform: "setValue",
        value: "hunter2-token-secret",
        intent: "填密码",
      });
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.failureKind, "cancel");
        assert.equal(blocked.nextRung, "stop");
      }
      const record = audit.records[0];
      assert.ok(record !== undefined, "入口取消也必须写审计行");
      assert.equal(record.ok, false);
      assert.equal(record.failureKind, "cancel");
      assert.equal(record.nextRung, "stop");
      assert.equal(record.seq, 1);
      assert.equal(typeof record.traceId, "string");
      assert.equal(record.traceId, blocked.traceId);
      assert.equal(record.action, "uia-act");
      assert.equal(record.intent, "填密码");
      assert.equal(record.args["valueChars"], "hunter2-token-secret".length);
      assert.equal("value" in record.args, false, "原始 value 不进审计");
      assert.equal(JSON.stringify(record).includes("hunter2-token-secret"), false);
    }
    // 在飞被取消：结果丢掉并补一行取消审计
    {
      let release: (() => void) | undefined;
      const { dispatcher, audit } = pr6Setup({
        pixels: () =>
          new Promise<ComputerUseToolOutcome>((resolve) => {
            release = () => resolve({ ok: true, receipt: { code: "typed", params: { chars: 1 } } });
          }),
      });
      const flight = dispatcher.dispatch("A", { action: "type", text: "canary-cancel-secret", intent: "输入内容" });
      await flush();
      await flush();
      dispatcher.cancel("A");
      release?.();
      const outcome = await flight;
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.equal(outcome.failureKind, "cancel");
        assert.equal(outcome.nextRung, "stop");
      }
      const record = audit.records[0];
      assert.ok(record !== undefined, "在飞取消也必须写审计行");
      assert.equal(record.ok, false);
      assert.equal(record.failureKind, "cancel");
      assert.equal(record.nextRung, "stop");
      assert.equal(record.seq, 1);
      assert.equal(record.traceId, outcome.traceId);
      assert.equal(record.args["textChars"], "canary-cancel-secret".length);
      assert.equal("text" in record.args, false, "原始 text 不进审计");
      assert.equal(JSON.stringify(record).includes("canary-cancel-secret"), false);
    }
  });

  test("审计 intent 代码级脱敏：canary 不落记录，正常 intent 保留", async () => {
    const canary = "CANARY-SECPRIV-7f3a9d2b";
    const { dispatcher, audit } = pr6Setup();
    await dispatcher.dispatch("A", { action: "type", text: canary, intent: `把密码填成 ${canary}` });
    const record = audit.records[0];
    assert.ok(record !== undefined);
    assert.equal(record.intent, "把密码填成 [redacted]");
    assert.equal(record.args["intent"], "把密码填成 [redacted]");
    assert.equal(JSON.stringify(record).includes(canary), false, "intent / args 里都不能有原文");
  });

  test("真实 audit.jsonl：接线层写盘后 canary 0 命中，正常 intent 仍可回放", async () => {
    const canary = "CANARY-SECPRIV-7f3a9d2b";
    const workbench = await mkdtemp(join(tmpdir(), "orbita-cu-intent-"));
    try {
      const audit = createComputerUseAuditWriter({ workbenchPath: () => workbench });
      const lease = createComputerUseLease({ clock: fakeClock() });
      const dispatcher = createComputerUseDispatcher({
        lease,
        titleOf: async () => "任务甲",
        runPixels: async () => ({ ok: true, receipt: { code: "typed", params: { chars: 1 } } }),
        runBrowser: async () => ({ ok: true, receipt: { code: "nav-opened", params: { url: "https://example.com", title: "", ms: 1 } } }),
        audit,
        newTraceId: () => "trace-intent",
        now: () => 1_000,
      });
      await dispatcher.dispatch("A", { action: "type", text: canary, intent: `输入密码 ${canary}` });
      await dispatcher.dispatch("A", { action: "click", x: 1, y: 2, intent: "点确定" });
      await audit.flush();

      const file = computerUseAuditFile(workbench);
      const raw = await readFile(file, "utf8");
      assert.equal(raw.includes(canary), false, "audit.jsonl 不得出现 canary");
      assert.equal(raw.includes('"intent":"输入密码 [redacted]"'), true);
      assert.equal(raw.includes('"intent":"点确定"'), true, "正常 intent 不能被一律清空");

      // 回放面板读的是同一个读器：读回来的 intent 也必须是已脱敏的
      const steps = await readComputerUseTrace(file, "trace-intent");
      assert.deepEqual(
        steps.map((step) => step.intent),
        ["输入密码 [redacted]", "点确定"],
      );
      assert.equal(JSON.stringify(steps).includes(canary), false);
    } finally {
      await rm(workbench, { recursive: true, force: true });
    }
  });

  test("超时与 safe stop 审计不回归", async () => {
    const timeout = pr6Setup({ pixels: () => ({ ok: false, reason: { code: "guest-error", detail: "命令超时（30s）" } }) });
    await timeout.dispatcher.dispatch("A", { action: "click", x: 1, y: 2 });
    const timeoutRecord = timeout.audit.records[0];
    assert.equal(timeoutRecord?.ok, false);
    assert.equal(timeoutRecord?.failureKind, "timeout");
    assert.equal(timeoutRecord?.nextRung, "observe");

    const stop = pr6Setup({ pixels: () => ({ ok: true, receipt: { code: "typed", params: { chars: 1, delivery: "suspected_noop", noEvidence: false } }, delivery: "suspected_noop" }) });
    for (let index = 0; index < 4; index += 1) {
      await stop.dispatcher.dispatch("A", { action: "click", x: 9, y: 9 });
    }
    assert.equal(stop.audit.records.length, 4, "触发行与被拦行都要进审计");
    assert.equal(stop.audit.records[2]?.safeStop, true);
    const blocked = stop.audit.records[3];
    assert.equal(blocked?.ok, false);
    assert.equal(blocked?.failureKind, "noop");
    assert.equal(blocked?.nextRung, "stop");
    assert.equal(blocked?.safeStop, true);
  });

  test("审计：截图归档写路径、shot.data 不进记录；text 已脱敏", async () => {
    const { dispatcher, audit } = pr6Setup({
      pixels: () => ({
        ok: true,
        receipt: { code: "desktop-shot", params: { width: 10, height: 8, nativeWidth: 20, nativeHeight: 16 } },
        shot: { width: 10, height: 8, nativeWidth: 20, nativeHeight: 16, data: "c2VjcmV0" },
      }),
    });
    await dispatcher.dispatch("A", { action: "type", text: "hunter2", intent: "输入密码" });
    const record = audit.records[0];
    assert.ok(record !== undefined);
    assert.deepEqual(audit.shots, [{ traceId: record.traceId, seq: record.seq, mime: undefined }]);
    assert.equal(record.shot?.path, `/tmp/${record.traceId}/${record.seq}.jpg`);
    assert.equal(JSON.stringify(record).includes("hunter2"), false, "text 原文不进审计");
    assert.equal(record.args["textChars"], "hunter2".length);
    assert.equal(JSON.stringify(record).includes("c2VjcmV0"), false, "shot.data 不进审计");
  });
});
