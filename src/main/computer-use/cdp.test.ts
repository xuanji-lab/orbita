/**
 * CDP 通道的宿主侧这一层的账（main/computer-use/cdp.ts）。
 *
 * 真机行为（起 Edge、WS 拼帧、截图、上传下载落盘）只能由沙箱里的验收验——宿主上碰
 * msedge 是红线。这里用一个**假桥**测这一层独有的活：
 *   - 动作 → cdp-* 命令与字段（一次往返）；
 *   - 「没起过浏览器」时 navigate 自动 cdp-start，其余动作报「先 sandbox_navigate」；
 *   - 缓存自愈（命令报「没有在运行」→ 清缓存 + 重试一次，且只重试一次）；
 *   - 上传把文件拷进映射目录、下载把不可信文件名翻成宿主路径；
 *   - 失败文案带「可以退回像素工具」的降级指引（模型只有这句话能换道）。
 */
import { beforeEach, test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applySandboxBrowserRequest, CdpSession, type CdpGuest } from "./cdp.ts";
import type { GuestCommandReply, GuestShotReply } from "./sandbox.ts";
import {
  COMPUTER_USE_BROWSER_MAX,
  COMPUTER_USE_DIALOG_PENDING_ERROR_CODE,
  computerUseGuestCommands,
  safeBrowserSessionId,
  type ComputerUseGuestCommand,
  type ComputerUseToolRequest,
} from "../../shared/computer-use.ts";
import { cuLanguage, setComputerUseUiLanguage } from "./ui-language.ts";
import type { ComputerUseToolOutcome } from "../../shared/computer-use.ts";
import { computerUseFailureMessage, computerUseReceiptText } from "../../agent/computer-use-receipt.ts";
import { classifyComputerUseFailure } from "./failure.ts";

/** 回执正文由 agent 层渲染（H5 阶段 2）：测试断言读渲染后的文本。 */
const outText = (value: ComputerUseToolOutcome): string =>
  value.ok
    ? computerUseReceiptText(value, cuLanguage())
    : computerUseFailureMessage(value, cuLanguage(), { toolName: "sandbox-click" });


/** 这些用例写的是英文回执（改动前的样子）：先把界面语言固定成 en；中文那一套另有专门的用例 */
beforeEach(() => setComputerUseUiLanguage("en"));

interface Call {
  command: string;
  fields: Record<string, unknown>;
}

type Reply = GuestCommandReply | GuestShotReply;

interface FakeOptions {
  /** 每条命令的回执（按命令名）。没给的走默认：status → running:false */
  replies?: Record<string, (fields: Record<string, unknown>, index: number) => Reply>;
  /** 默认 status 是否 running（未给 replies 时生效） */
  running?: boolean;
}

function fakeGuest(options: FakeOptions = {}): { guest: CdpGuest; calls: Call[] } {
  const calls: Call[] = [];
  const reply = (command: string, fields: Record<string, unknown>, index: number): Reply => {
    const custom = options.replies?.[command];
    if (custom !== undefined) return custom(fields, index);
    if (command === computerUseGuestCommands.cdpStatus) {
      return { ok: true, resp: { ok: true, running: options.running === true, port: 12345 } };
    }
    if (command === computerUseGuestCommands.cdpStart) {
      return { ok: true, resp: { ok: true, port: 12345, product: "Edg/154.0.4258.62" } };
    }
    return { ok: true, resp: { ok: true } };
  };
  const guest: CdpGuest = {
    async guestCommandReply(command, fields) {
      const index = calls.length;
      calls.push({ command, fields });
      return reply(command, fields, index) as Promise<GuestCommandReply> extends never ? never : GuestCommandReply;
    },
    async guestShot(command, fields) {
      const index = calls.length;
      calls.push({ command, fields });
      const custom = options.replies?.[command];
      if (custom !== undefined) return custom(fields, index) as GuestShotReply;
      return {
        ok: true,
        jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        resp: {
          ok: true,
          jpeg: "cmd-000001.jpg",
          width: 1000,
          height: 600,
          nativeWidth: 1366,
          nativeHeight: 820,
          url: "https://example.com/",
          title: "Example",
        },
      };
    },
  };
  return { guest, calls };
}

/** 每个 test 自己的临时映射目录（上传 / 下载的宿主侧落点） */
function tempOutDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-test-"));
}

/** 默认会话（不传 sessionId 的调用等价于之前那个单浏览器） */
const run = (cdp: CdpSession, request: ComputerUseToolRequest, sessionId = "default") =>
  applySandboxBrowserRequest(cdp, sessionId, request);

describe("CdpSession：动作 → cdp-* 命令", () => {
  test("navigate：先 cdp-status（没起）→ cdp-start → cdp-nav，回执带 URL 与「下一步 observe」", async () => {
    const { guest, calls } = fakeGuest({
      replies: {
        [computerUseGuestCommands.cdpNav]: () => ({
          ok: true,
          resp: { ok: true, url: "https://example.com/", title: "Example Domain", ms: 812 },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-navigate", url: "example.com" });

    assert.equal(outcome.ok, true);
    assert.deepEqual(
      calls.map((call) => call.command),
      [computerUseGuestCommands.cdpStatus, computerUseGuestCommands.cdpStart, computerUseGuestCommands.cdpNav],
    );
    assert.deepEqual(calls[2]?.fields, { url: "example.com", session: "default" });
    assert.match(outcome.ok ? outText(outcome) : "", /https:\/\/example\.com\//);
    assert.match(outcome.ok ? outText(outcome) : "", /Example Domain/);
    assert.match(outcome.ok ? outText(outcome) : "", /sandbox_observe/);
  });

  test("已启动（status running）时不再 cdp-start：一条命令一次往返", async () => {
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-observe" });

    assert.equal(outcome.ok, true);
    assert.deepEqual(
      calls.map((call) => call.command),
      [computerUseGuestCommands.cdpStatus, computerUseGuestCommands.cdpObserve],
    );
  });

  test("没起过浏览器时 observe 不替模型起空白页：报「先 sandbox_navigate」，且不发 cdp-start", async () => {
    const { guest, calls } = fakeGuest({});
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-observe" });

    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /sandbox_navigate/);
    assert.deepEqual(calls.map((call) => call.command), [computerUseGuestCommands.cdpStatus]);
  });

  test("缓存自愈：命令报「没有在运行」→ 清缓存、重起、重试一次（成功）", async () => {
    let navCalls = 0;
    let statusCalls = 0;
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        // 第一次 status 说 running（缓存对应的就是那个时刻），但紧接着 nav 就报没了
        // （场景：用户在沙箱里关掉了 Edge 窗口 / 沙箱刚重启）——自愈时再问一次 status，
        // 这次必须说 false，宿主才会真的 cdp-start。
        [computerUseGuestCommands.cdpStatus]: () => {
          statusCalls += 1;
          return { ok: true, resp: { ok: true, running: statusCalls === 1, port: 12345 } };
        },
        [computerUseGuestCommands.cdpNav]: () => {
          navCalls += 1;
          if (navCalls === 1) return { ok: false, reason: { code: "guest-error", detail: "沙箱里的 Edge 没有在运行（或已经退出）" } };
          return { ok: true, resp: { ok: true, url: "https://example.com/", title: "Example", ms: 10 } };
        },
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });

    assert.equal(outcome.ok, true);
    // status（首次）→ nav（失败）→ status（自愈时重新确认）→ start → nav（重试）
    assert.deepEqual(
      calls.map((call) => call.command),
      [
        computerUseGuestCommands.cdpStatus,
        computerUseGuestCommands.cdpNav,
        computerUseGuestCommands.cdpStatus,
        computerUseGuestCommands.cdpStart,
        computerUseGuestCommands.cdpNav,
      ],
    );
  });

  test("自愈只重试一次：第二次仍报没有运行就给统一的「页面已重置、重新 navigate」文案，不无限打转", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpNav]: () => ({ ok: false, reason: { code: "guest-error", detail: "沙箱里的 Edge 没有在运行" } }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });

    assert.equal(outcome.ok, false);
    const text = outText(outcome);
    assert.match(text, /current page has been reset/i);
    assert.match(text, /sandbox_navigate/);
    assert.match(text, /not running/);
    assert.equal(
      calls.filter((call) => call.command === computerUseGuestCommands.cdpNav).length,
      2,
    );
  });

  test("A5：取消后（noteCancelled）非导航命令立即回「页面已重置、重新 navigate」，不对空页面发选择器，navigate 后恢复", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpNav]: () => ({
          ok: true,
          resp: { ok: true, url: "https://example.com/", title: "Example", ms: 10 },
        }),
        [computerUseGuestCommands.cdpObserve]: () => ({
          ok: true,
          resp: { ok: true, url: "https://example.com/", title: "Example", text: "ok", elements: [] },
        }),
        [computerUseGuestCommands.cdpExtract]: () => ({ ok: true, resp: { ok: true, text: "ready" } }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const first = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });
    assert.equal(first.ok, true);
    const before = calls.length;

    // 在飞取消：桥会杀掉 CDP worker / Edge，宿主同步记下页面已重置
    cdp.noteCancelled("default");
    const extract = await run(cdp, { action: "sandbox-extract", selector: "#out" });
    assert.equal(extract.ok, false);
    const reset = outText(extract);
    assert.match(reset, /current page has been reset/i);
    assert.match(reset, /sandbox_navigate/);
    assert.match(reset, /do not send selector commands/i);
    assert.equal(calls.length, before, "空页面上不该再发选择器命令（cdp-extract）");

    // 下一条 navigate 重新拉起并清掉重置标记，之后 observe 正常
    const nav = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/again" });
    assert.equal(nav.ok, true, outText(nav));
    const observe = await run(cdp, { action: "sandbox-observe" });
    assert.equal(observe.ok, true, outText(observe));
  });

  test("A5：宿主自动重拉路径（通道意外退出 → 重新拉起）与桥层不重拉路径（status running=false）给同一句重置文案", async () => {
    // 路径 1：宿主侧先收到「通道意外退出」（桥层没重拉），随后下一条非导航命令不重试选择器
    let extractCalls = 0;
    const exited = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpExtract]: () => {
          extractCalls += 1;
          if (extractCalls === 1) {
            return {
              ok: false,
              reason: {
                code: "guest-error",
                detail: "沙箱里的浏览器通道意外退出（cdp-extract 没有回执）：当前页面已重置，需要重新 sandbox_navigate 打开网址",
              },
            };
          }
          return { ok: true, resp: { ok: true, text: "ready" } };
        },
      },
    });
    const cdpExited = new CdpSession(exited.guest, tempOutDir());
    const exitedOutcome = await run(cdpExited, { action: "sandbox-extract" });
    assert.equal(exitedOutcome.ok, false);
    const exitedMessage = outText(exitedOutcome);
    assert.match(exitedMessage, /current page has been reset/i);
    assert.match(exitedMessage, /sandbox_navigate/);
    assert.doesNotMatch(exitedMessage, /自动重新拉起|starts a fresh channel automatically/);
    assert.equal(extractCalls, 1, "非导航命令不能自动重试到空页面");

    // 路径 2：桥层不重拉（会话浏览器不在了）——报同一句重置文案，也不发 cdp-start（那是 navigate 的事）
    const gone = fakeGuest({ running: false });
    const cdpGone = new CdpSession(gone.guest, tempOutDir());
    const goneOutcome = await run(cdpGone, { action: "sandbox-extract" });
    assert.equal(goneOutcome.ok, false);
    const goneMessage = outText(goneOutcome);
    assert.equal(goneMessage, exitedMessage, "两条路径给同一句可操作下一步");
    assert.deepEqual(
      gone.calls.map((call) => call.command),
      [computerUseGuestCommands.cdpStatus],
      "不替模型起空页、也不重试选择器",
    );

    // 宿主自动重拉的导航路径：通道退后再发 navigate → cdp-start / status 后重试一次成功
    let navCalls = 0;
    let statusCalls = 0;
    const navHeal = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpStatus]: () => {
          statusCalls += 1;
          return { ok: true, resp: { ok: true, running: statusCalls === 1, port: 12345 } };
        },
        [computerUseGuestCommands.cdpNav]: () => {
          navCalls += 1;
          if (navCalls === 1) {
            return {
              ok: false,
              reason: { code: "guest-error", detail: "沙箱里的浏览器通道意外退出（cdp-nav 没有回执）：当前页面已重置，需要重新 sandbox_navigate" },
            };
          }
          return { ok: true, resp: { ok: true, url: "https://example.com/", title: "Example", ms: 10 } };
        },
      },
    });
    const cdpHeal = new CdpSession(navHeal.guest, tempOutDir());
    const healed = await run(cdpHeal, { action: "sandbox-navigate", url: "https://example.com/" });
    assert.equal(healed.ok, true, outText(healed));
    assert.equal(navCalls, 2, "导航自动重拉后重试一次");
    assert.ok(
      navHeal.calls.some((call) => call.command === computerUseGuestCommands.cdpStart),
      "自动重拉走 cdp-start",
    );
  });

  test("导航落在浏览器错误页（桥回 ok:false）：那句人话原样到模型面前，不被打补丁、不重试", async () => {
    // 桥侧的判定与文案由 `orbita-guest-bridge.exe --selftest-cdp` 锁住（纯函数）；
    // 这里只锁宿主这一层：ok:false 不能被吞成 ok:true，也不能被改写成别的意思。
    const guestError =
      "页面没有加载：ERR_INTERNET_DISCONNECTED（沙箱可能没有出网、宿主机没联网，或这个地址不可达）。" +
      "确认方式：换一个一定能打开的地址试一次；如果所有站点都是这个错，那是网络的问题，不是这一页的问题。" +
      "仍要操作当前界面时改用 computer_screenshot / computer_click 像素工具。";
    const { guest, calls } = fakeGuest({
      running: true,
      replies: { [computerUseGuestCommands.cdpNav]: () => ({ ok: false, reason: { code: "guest-error", detail: guestError } }) },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });

    assert.equal(outcome.ok, false, "错误页不能报成打开成功");
    // 主进程只回原文；句子由 agent 层按界面语言渲染（这里固定英文）。
    // 文案里已带降级工具：formatter 不能再叠一遍英文那一段（叠了就是两句不同的话）
    assert.equal(outcome.ok === false ? outcome.reason?.detail : "", guestError);
    assert.doesNotMatch(outText(outcome), /If CDP keeps failing/, outText(outcome));
    assert.equal(
      calls.filter((call) => call.command === computerUseGuestCommands.cdpNav).length,
      1,
      "错误页不是「没有在运行」：宿主不该自动重试（那会让模型再等一整轮超时）",
    );
  });
});

describe("sandbox_* 回执翻成人话", () => {
  test("observe：URL/标题 + 正文 + 元素清单（选择器、文本、坐标、editable）", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpObserve]: () => ({
          ok: true,
          resp: {
            ok: true,
            url: "https://example.com/",
            title: "Example",
            text: "Hello world",
            totalTextLength: 11,
            truncated: false,
            elementCount: 2,
            elements: [
              { selector: "#submit", tag: "button", text: "Save", x: 100, y: 200, role: "", editable: false },
              { selector: "input[email]", tag: "input[email]", text: "Email", x: 10, y: 20, role: "", editable: true },
            ],
          },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-observe", maxElements: 50 });

    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.match(text, /URL: https:\/\/example\.com\//);
    assert.match(text, /Hello world/);
    assert.match(text, /Interactive elements \(2\)/);
    assert.match(text, /selector #submit/);
    assert.match(text, /\[editable\]/);
  });

  test("observe：元素为空时给「可能还在加载」的下一步，而不是一句空清单", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpObserve]: () => ({
          ok: true,
          resp: { ok: true, url: "about:blank", title: "", text: "", elements: [] },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-observe" });
    assert.equal(outcome.ok, true);
    assert.match(outcome.ok ? outText(outcome) : "", /no interactive elements/);
    assert.match(outcome.ok ? outText(outcome) : "", /sandbox_wait/);
  });

  test("type：clear 缺省 true、submit 原样下发，回执报当前值", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpType]: () => ({
          ok: true,
          resp: { ok: true, typed: true, chars: 5, fieldChars: 5, submitted: false },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-type", selector: "#q", text: "hello" });

    assert.equal(outcome.ok, true);
    const call = calls.find((item) => item.command === computerUseGuestCommands.cdpType);
    assert.deepEqual(call?.fields, { selector: "#q", text: "hello", submit: false, clear: true, session: "default" });
    // 回执只说「打进去了几个字符」，不把值抄回来
    assert.match(outcome.ok ? outText(outcome) : "", /Typed 5 character\(s\) into #q/);
    assert.match(outcome.ok ? outText(outcome) : "", /holds 5 character\(s\)/);
    assert.doesNotMatch(outcome.ok ? outText(outcome) : "", /"hello"/);
  });

  test("type：**回执不回显输入的原文**（登录页上那就是密码）", async () => {
    const secret = "S3cr3t-PASSword!";
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpType]: () => ({
          ok: true,
          resp: { ok: true, typed: true, chars: secret.length, fieldChars: secret.length, submitted: true },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-type", selector: "#pw", text: secret, submit: true });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    // 大小写都不许出现（旧实现把 resp.value 原样写进正文，等于把密码落进会话 JSONL）
    assert.equal(text.toLowerCase().includes(secret.toLowerCase()), false, text);
    assert.equal(text.includes("S3cr3t"), false);
    assert.match(text, new RegExp(`Typed ${secret.length} character`));
    assert.match(text, new RegExp(`holds ${secret.length} character`));
    assert.match(text, /not echoed back/);
  });

  test("type：老桥回 value 也不回显（宿主只认长度字段）", async () => {
    const secret = "old-bridge-secret";
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpType]: () => ({
          ok: true,
          resp: { ok: true, value: secret, submitted: false },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-type", selector: "#pw", text: secret });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.equal(text.includes(secret), false, text);
    assert.match(text, /not echoed back/);
  });

  test("type：clear:false / submit:true 都传下去", async () => {
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    await run(cdp, { action: "sandbox-type", selector: "#q", text: "x", clear: false, submit: true });
    const call = calls.find((item) => item.command === computerUseGuestCommands.cdpType);
    assert.deepEqual(call?.fields, { selector: "#q", text: "x", submit: true, clear: false, session: "default" });
  });

  test("extract：超长文本带总数与截断说明", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpExtract]: () => ({
          ok: true,
          resp: { ok: true, text: "abc", totalLength: 20003, truncated: true },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-extract" });
    assert.equal(outcome.ok, true);
    assert.match(outcome.ok ? outText(outcome) : "", /20003 character\(s\) in total/);
    assert.match(outcome.ok ? outText(outcome) : "", /showing the first 3/);
  });

  test("wait：没出现也是 ok:true，但文案要说选择器可能不对 / 可以再等", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpWait]: () => ({
          ok: true,
          resp: { ok: true, appeared: false, waitedMs: 8000 },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-wait", selector: "#nope" });
    assert.equal(outcome.ok, true);
    assert.match(outcome.ok ? outText(outcome) : "", /did not appear within 8000 ms/);
    assert.match(outcome.ok ? outText(outcome) : "", /sandbox_observe/);
  });

  test("screenshot：回执带图与两套尺寸（回图 1000×600 / 视口 1366×820）", async () => {
    const { guest } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });

    assert.equal(outcome.ok, true);
    const shot = outcome.ok ? outcome.shot : undefined;
    assert.ok(shot !== undefined, "截图必须带 shot");
    assert.equal(shot?.width, 1000);
    assert.equal(shot?.nativeWidth, 1366);
    assert.equal(shot?.data, Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"));
  });

  test("screenshot：回执缺尺寸时抛人话（不让 undefined 流进 IPC）", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpShot]: () => ({
          ok: true,
          jpeg: new Uint8Array([0xff, 0xd8]),
          resp: { ok: true, jpeg: "cmd-000001.jpg" },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /missing size fields/);
  });

  test("screenshot：overlay 的标签由宿主按界面语言给（zh→已遮罩 / en→Masked）", async () => {
    for (const [language, expected] of [
      ["zh", "已遮罩"],
      ["en", "Masked"],
    ] as const) {
      const { guest, calls } = fakeGuest({ running: true });
      const cdp = new CdpSession(guest, tempOutDir(), undefined, async () => language);
      await run(cdp, { action: "sandbox-screenshot" });
      const shot = calls.find((call) => call.command === computerUseGuestCommands.cdpShot);
      assert.equal(shot?.fields["maskLabel"], expected, `语言 ${language} 的标签`);
      // 老字段照旧：加一个字段不能把 maxWidth / session 挤掉
      assert.equal(typeof shot?.fields["maxWidth"], "number");
      assert.equal(typeof shot?.fields["session"], "string");
    }
  });

  test("screenshot：没注入语言读取口 / 读失败时按英文（桥的默认值也是 Masked）", async () => {
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    await run(cdp, { action: "sandbox-screenshot" });
    const shot = calls.find((call) => call.command === computerUseGuestCommands.cdpShot);
    assert.equal(shot?.fields["maskLabel"], "Masked");

    const failing = fakeGuest({ running: true });
    const cdp2 = new CdpSession(failing.guest, tempOutDir(), undefined, async () => {
      throw new Error("settings 读不动");
    });
    await run(cdp2, { action: "sandbox-screenshot" });
    const shot2 = failing.calls.find((call) => call.command === computerUseGuestCommands.cdpShot);
    assert.equal(shot2?.fields["maskLabel"], "Masked");
  });

  test("screenshot：桥报了遮罩就添一句人话（几块 / 几帧 / 盖到哪一层）", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpShot]: () => ({
          ok: true,
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          resp: {
            ok: true,
            width: 1000,
            height: 600,
            nativeWidth: 1366,
            nativeHeight: 820,
            url: "https://bank.example/login",
            title: "Sign in",
            maskFieldsCovered: 2,
            maskFramesChecked: 3,
            maskFramesCovered: 3,
            maskMissing: [],
          },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.match(text, /checked 3 frames/);
    assert.match(text, /covered 2 password fields/);
    assert.doesNotMatch(text, /could not reach/);
    // 原有的换道指引不能被挤掉
    assert.match(text, /sandbox_observe/);
  });

  test("screenshot：有没到的帧时逐条点名（不许只给一个「已遮」）", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpShot]: () => ({
          ok: true,
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          resp: {
            ok: true,
            width: 1000,
            height: 600,
            nativeWidth: 1366,
            nativeHeight: 820,
            url: "https://bank.example/login",
            title: "Sign in",
            maskFieldsCovered: 1,
            maskFramesChecked: 2,
            maskFramesCovered: 1,
            maskMissing: ["https://pay.example/ — attachToTarget 没有回 sessionId"],
            maskError: "iframe 未遮：attachToTarget 没有回 sessionId",
          },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.match(text, /could not reach/);
    assert.match(text, /https:\/\/pay\.example\//);
    assert.match(text, /attachToTarget/);
  });

  test("screenshot：一帧没检查时明说「没检查过」，不说「没有密码字段」", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpShot]: () => ({
          ok: true,
          jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          resp: {
            ok: true,
            width: 1000,
            height: 600,
            nativeWidth: 1366,
            nativeHeight: 820,
            url: "https://bank.example/login",
            title: "Sign in",
            maskFieldsCovered: 0,
            maskFramesChecked: 0,
            maskFramesCovered: 0,
            maskMissing: [],
            maskMissingTotal: 0,
            maskError: "时间预算不足（剩 3000ms），这张没遮",
          },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.match(text, /skipped the password-field check/);
    assert.doesNotMatch(text, /found no password field/);
  });

  test("screenshot：老桥（没有遮罩字段）不添任何遮罩的话", async () => {
    const { guest } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.doesNotMatch(text, /password field/);
    assert.doesNotMatch(text, /masked/);
  });
});

describe("上传 / 下载：宿主侧的文件搬运", () => {
  test("upload：宿主文件拷进映射目录 upload/，下发的 guest 路径在 C:\\orbita-out\\upload\\ 下", async () => {
    const outDir = tempOutDir();
    const sourceDir = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-src-"));
    const source = path.join(sourceDir, "report 2026.pdf");
    writeFileSync(source, "PDF-ish bytes");
    const { guest, calls } = fakeGuest({ running: true, replies: {
      [computerUseGuestCommands.cdpUpload]: (fields) => ({
        ok: true,
        resp: { ok: true, path: fields["path"], fileName: "report 2026.pdf" },
      }),
    } });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [sourceDir] });

    try {
      const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: source });
      assert.equal(outcome.ok, true, outText(outcome));

      const call = calls.find((item) => item.command === computerUseGuestCommands.cdpUpload);
      const guestPath = String(call?.fields["path"]);
      assert.ok(guestPath.startsWith("C:\\orbita-out\\upload\\"), guestPath);
      assert.match(guestPath, /report 2026\.pdf$/);

      // 宿主侧真的落了盘（映射目录的另一半），内容原样
      const copied = readFileSync(path.join(outDir, "upload", path.basename(guestPath)), "utf8");
      assert.equal(copied, "PDF-ish bytes");
      assert.match(outcome.ok ? outText(outcome) : "", /report 2026\.pdf/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  test("upload：模型给正斜杠路径（C:/...）也能取对文件名，guest 路径仍落到 upload/", async () => {
    const outDir = tempOutDir();
    const sourceDir = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-src-"));
    const source = path.join(sourceDir, "slash.pdf");
    writeFileSync(source, "bytes");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [sourceDir] });

    try {
      const outcome = await run(cdp, {
        action: "sandbox-upload",
        selector: "#file",
        // Windows 上同一个文件的另一种写法
        path: source.replaceAll("\\", "/"),
      });
      assert.equal(outcome.ok, true, outText(outcome));
      const call = calls.find((item) => item.command === computerUseGuestCommands.cdpUpload);
      const guestPath = String(call?.fields["path"]);
      assert.ok(guestPath.startsWith("C:\\orbita-out\\upload\\"), guestPath);
      assert.ok(guestPath.endsWith("-slash.pdf"), guestPath);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  test("upload：文件不存在 / 目录 / 空文件都当场报错，不发命令", async () => {
    const outDir = tempOutDir();
    const dirSource = path.join(outDir, "a-directory");
    mkdirSync(dirSource, { recursive: true });
    const empty = path.join(outDir, "empty.txt");
    writeFileSync(empty, "");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir);

    try {
      for (const source of [path.join(outDir, "missing.pdf"), dirSource, empty]) {
        const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: source });
        assert.equal(outcome.ok, false, source);
        assert.match(
          outText(outcome),
          /not a file|was not found|is empty|file name is unusable/,
          source,
        );
      }
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("upload：宿主路径不在会话根里 → 拒，不 stat、不发命令", async () => {
    const outDir = tempOutDir();
    const allowed = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-root-"));
    const other = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-other-"));
    const outside = path.join(other, "outside.txt");
    writeFileSync(outside, "should not leave the host");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [allowed] });

    try {
      const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: outside });
      assert.equal(outcome.ok, false);
      assert.match(outText(outcome), /outside the directories|不在本次会话能读取的目录/);
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), false);
      assert.equal(readFileSync(outside, "utf8"), "should not leave the host");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("upload：相对路径直接拒（不许靠进程 cwd 猜根）", async () => {
    const outDir = tempOutDir();
    const allowed = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-root-"));
    writeFileSync(path.join(allowed, "relative.txt"), "bytes");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [allowed] });
    try {
      const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: "relative.txt" });
      assert.equal(outcome.ok, false);
      assert.match(outText(outcome), /outside the directories|不在本次会话能读取的目录/);
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
    }
  });

  test("upload：根内 symlink 指向根外也拒（realpath 双判）", async (t) => {
    const outDir = tempOutDir();
    const allowed = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-root-"));
    const other = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-other-"));
    const outside = path.join(other, "outside.txt");
    writeFileSync(outside, "linked secret");
    const link = path.join(allowed, "link.txt");
    try {
      symlinkSync(outside, link, "file");
    } catch {
      t.skip("当前环境不能创建 symlink（Windows 需要开发者模式 / 提权）");
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
      return;
    }
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [allowed] });
    try {
      const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: link });
      assert.equal(outcome.ok, false);
      assert.match(outText(outcome), /outside the directories|不在本次会话能读取的目录/);
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("upload：根里恰好有 secrets.json / .ssh → 即使落在根内也拒", async () => {
    const outDir = tempOutDir();
    const allowed = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-root-"));
    const secrets = path.join(allowed, "secrets.json");
    writeFileSync(secrets, "{}");
    const sshDir = path.join(allowed, ".ssh");
    mkdirSync(sshDir, { recursive: true });
    const key = path.join(sshDir, "id_rsa");
    writeFileSync(key, "PRIVATE KEY");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [allowed] });
    try {
      for (const source of [secrets, key]) {
        const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: source });
        assert.equal(outcome.ok, false, source);
        assert.match(outText(outcome), /not allowed for upload|禁止上传/, source);
      }
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
    }
  });

  test("upload：保守敏感名单（大小写不敏感）：凭据 / 会话 / 私钥一律拒，普通工作台文件照常可传", async () => {
    const outDir = tempOutDir();
    const allowed = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-root-"));
    const sensitive = [
      "providers.json",
      "settings.json",
      "AUTH.json",
      "Credentials.json",
      "cookies.json",
      "mcp.json",
      ".env",
      ".env.local",
      ".ENV.PROD",
      "id_rsa",
      "ID_ED25519",
      "cert.PEM",
      "bundle.key",
      "identity.pfx",
      "store.P12",
    ];
    for (const name of sensitive) writeFileSync(path.join(allowed, name), "sensitive");
    // 普通文件（包括同目录下的点文件）仍然照常可传：名单只按文件名看，不整棵禁目录
    const normal = path.join(allowed, "notes.txt");
    writeFileSync(normal, "workbench file");
    const normalDot = path.join(allowed, ".notes.txt");
    writeFileSync(normalDot, "workbench dotfile");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, { roots: async () => [allowed] });
    try {
      for (const name of sensitive) {
        const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: path.join(allowed, name) });
        assert.equal(outcome.ok, false, name);
        assert.match(outText(outcome), /not allowed for upload|禁止上传/, name);
      }
      assert.equal(
        calls.some((call) => call.command === computerUseGuestCommands.cdpUpload),
        false,
        "敏感文件一条都不许下发给 guest",
      );

      const allowedOutcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: normal });
      assert.equal(allowedOutcome.ok, true, outText(allowedOutcome));
      // 第二个普通文件：让 "允许" 不是只对第一条出现
      const dotOutcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: normalDot });
      assert.equal(dotOutcome.ok, true, outText(dotOutcome));
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
    }
  });

  test("upload：denied 路径禁读（就算它恰好落在某个会话根里）", async () => {
    const outDir = tempOutDir();
    const allowed = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-root-"));
    const privateDir = path.join(allowed, "userData-private");
    mkdirSync(privateDir, { recursive: true });
    const providers = path.join(privateDir, "providers.json");
    writeFileSync(providers, "{}");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, {
      roots: async () => [allowed],
      denied: [privateDir],
    });
    try {
      const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: providers });
      assert.equal(outcome.ok, false);
      assert.match(outText(outcome), /not allowed for upload|禁止上传/);
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(allowed, { recursive: true, force: true });
    }
  });

  test("upload：工作台文件在 userData 子树里照常可传（只禁 secrets.json，不整棵禁 userData）", async () => {
    const outDir = tempOutDir();
    const userData = mkdtempSync(path.join(os.tmpdir(), "orbita-cdp-userdata-"));
    const workbench = path.join(userData, "workbenches", "s1");
    mkdirSync(workbench, { recursive: true });
    const source = path.join(workbench, "notes.txt");
    writeFileSync(source, "workbench file");
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir, undefined, undefined, {
      roots: async () => [workbench],
      denied: [path.join(userData, "secrets.json")],
    });
    try {
      const outcome = await run(cdp, { action: "sandbox-upload", selector: "#file", path: source });
      assert.equal(outcome.ok, true, outText(outcome));
      assert.equal(calls.some((call) => call.command === computerUseGuestCommands.cdpUpload), true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(userData, { recursive: true, force: true });
    }
  });

  test("download：guest 回的文件名翻成宿主路径；带 .. 的名字只保留末段、不许逃出下载目录", async () => {
    const outDir = tempOutDir();
    const downloadDir = path.join(outDir, "downloads", "run1");
    mkdirSync(downloadDir, { recursive: true });
    writeFileSync(path.join(downloadDir, "notes.txt"), "downloaded");
    writeFileSync(path.join(downloadDir, "secret.txt"), "not really secret");
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpDownload]: () => ({
          ok: true,
          resp: { ok: true, dir: "C:\\orbita-out\\downloads\\run1", files: ["notes.txt", "..\\..\\secret.txt"] },
        }),
      },
    });
    const cdp = new CdpSession(guest, outDir);

    try {
      const outcome = await run(cdp, { action: "sandbox-download", selector: "#export", dir: "run1" });
      assert.equal(outcome.ok, true, outText(outcome));

      const call = calls.find((item) => item.command === computerUseGuestCommands.cdpDownload);
      assert.equal(call?.fields["dir"], "C:\\orbita-out\\downloads\\run1");

      const text = outcome.ok ? outText(outcome) : "";
      assert.match(text, /notes\.txt/);
      assert.ok(text.includes(path.join(downloadDir, "notes.txt")), text);
      // 不可信文件名只取末段：`..\..\secret.txt` 落到下载目录里的 secret.txt，
      // 不会变成上一级目录的路径（拼接前先过 win32.basename，与截图文件名同一道闸门）
      assert.ok(text.includes(path.join(downloadDir, "secret.txt")), text);
      assert.equal(text.includes(".."), false, "宿主路径里不该出现 ..");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("download：dir 里的路径分隔符 / .. 不许逃出 downloads/（回落成时间戳目录）", async () => {
    const outDir = tempOutDir();
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, outDir);

    try {
      for (const bad of ["../../etc", "..", "."]) {
        await run(cdp, { action: "sandbox-download", selector: "#export", dir: bad });
        const call = calls[calls.length - 1];
        const dir = String(call?.fields["dir"]);
        assert.ok(dir.startsWith("C:\\orbita-out\\downloads\\"), dir);
        assert.equal(dir.includes(".."), false, dir);
        // `.` / `..` 都不能变成「就是 downloads 本身」
        assert.notEqual(dir.replace(/\\+$/, ""), "C:\\orbita-out\\downloads", dir);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("download：没文件落盘时翻成失败并说清「链接可能不是下载」，不谎报成功", async () => {
    const outDir = tempOutDir();
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpDownload]: () => ({
          // 桥把「没落盘」当命令失败回（生产里 sendGuestCommand 会把它抛成 Error）
          ok: false,
          reason: { code: "guest-error", detail: "20 秒内没有文件落到下载目录（链接可能不是下载）" },
        }),
      },
    });
    const cdp = new CdpSession(guest, outDir);
    try {
      // 失败要翻成人话，而不是谎报「下载了 0 个文件」
      const outcome = await run(cdp, { action: "sandbox-download", selector: "#export" });
      assert.equal(outcome.ok, false);
      assert.match(outcome.ok === false ? (outcome.reason?.detail ?? "") : "", /20 秒内没有文件/);
      assert.match(outText(outcome), /computer_screenshot/, "失败要带降级指引");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
  test("download：高风险扩展名被隔离，回执不把它当可直接读的文件", { skip: process.platform !== "win32" && "Windows only" }, async () => {
    const outDir = tempOutDir();
    const downloadDir = path.join(outDir, "downloads", "run1");
    mkdirSync(downloadDir, { recursive: true });
    writeFileSync(path.join(downloadDir, "setup.exe"), "MZ");
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpDownload]: () => ({
          ok: true,
          resp: { ok: true, dir: "C:\\orbita-out\\downloads\\run1", files: ["setup.exe"] },
        }),
      },
    });
    const cdp = new CdpSession(guest, outDir);
    try {
      const outcome = await run(cdp, { action: "sandbox-download", selector: "#setup", dir: "run1" });
      assert.equal(outcome.ok, true, outText(outcome));
      const text = outcome.ok ? outText(outcome) : "";
      assert.match(text, /quarantine|隔离/, text);
      assert.doesNotMatch(text, /Use them directly|直接用文件工具/, text);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("sandbox_type：桥拒绝密码框 → refused，正文不回显输入的密码", async () => {
    const outDir = tempOutDir();
    const secret = "hunter2-should-not-leak";
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpType]: () => ({
          ok: false,
          reason: { code: "guest-error", detail: "这是密码框，已拒绝输入" },
          delivery: "refused",
          errorCode: "password-field",
        }),
      },
    });
    const cdp = new CdpSession(guest, outDir);
    try {
      const outcome = await run(cdp, { action: "sandbox-type", selector: "#pw", text: secret });
      const text = outText(outcome);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.ok ? undefined : outcome.delivery, "refused", "密码拒绝必须是确定没发生");
      assert.equal(
        outcome.ok ? undefined : outcome.errorCode,
        "password-field",
        "errorCode 必须透传：dispatch 的结构化分类靠它",
      );
      const verdict = outcome.ok
        ? null
        : classifyComputerUseFailure({
            action: "sandbox-type",
            error: outcome.reason.detail ?? outcome.reason.code,
            errorCode: outcome.errorCode,
            delivery: outcome.delivery,
          });
      assert.deepEqual(verdict, { kind: "permission", nextRung: "user" }, "密码拒绝 → permission / user");
      assert.doesNotMatch(text, new RegExp(secret), "回执不能回显密码原文");
      assert.doesNotMatch(text, /computer_screenshot|computer_click/, "密码拒绝不能叫人退回像素工具（那边也拒）");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe("停浏览器", () => {
  test("stopAll（停沙箱时调）：按会话逐个 cdp-stop、清掉「已启动」缓存", async () => {
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    await run(cdp, { action: "sandbox-observe" }, "a");
    await run(cdp, { action: "sandbox-observe" }, "b");
    assert.equal(calls[0]?.command, computerUseGuestCommands.cdpStatus);

    await cdp.stopAll();
    const stops = calls.filter((call) => call.command === computerUseGuestCommands.cdpStop);
    assert.deepEqual(
      stops.map((call) => call.fields["session"]),
      ["a", "b"],
      "每个起过的会话各一条 cdp-stop（桥按 session 选实例，宿主不发全局 stop）",
    );

    // 缓存清空后再停一次不该再发命令（也不该抛）
    await cdp.stopAll();
    assert.equal(calls.filter((call) => call.command === computerUseGuestCommands.cdpStop).length, 2);
  });

  test("stopAll：桥不回 cdp-stop 时不抛（停沙箱途中桥死掉是常态），缓存仍然清掉", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpStop]: () => ({ ok: false, reason: { code: "guest-error", detail: "guest 桥 45000ms 内没有响应（cdp-stop 超时）" } }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    await run(cdp, { action: "sandbox-observe" }, "a");
    await cdp.stopAll(); // 不抛
    const before = calls.length;
    await run(cdp, { action: "sandbox-observe" }, "a");
    // 缓存已清：下一条命令会重新反问桥的状态，而不是相信自己「已经起过」
    assert.equal(calls[before]?.command, computerUseGuestCommands.cdpStatus);
  });
});

describe("标签页", () => {
  test("D11：pending dialog 的 switch 回结构化可恢复错误，不假装切过去", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpTabs]: () => ({
          ok: false,
          reason: { code: "guest-error", detail: "当前标签页还有一个未处理的 JS 对话框（alert）：先 cdp-dialog accept / dismiss 处理它" },
          errorCode: COMPUTER_USE_DIALOG_PENDING_ERROR_CODE,
          recoverable: true,
          dialog: { type: "alert", message: "ALERT-CANARY-1", action: "", handled: false },
        }),
      },
    });
    const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-tabs", op: "switch", index: 0 });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.errorCode, COMPUTER_USE_DIALOG_PENDING_ERROR_CODE);
    assert.equal(outcome.recoverable, true);
    assert.deepEqual(outcome.dialog, { type: "alert", message: "ALERT-CANARY-1", action: "", handled: false });
    assert.match(outText(outcome), /sandbox_dialog|cdp-dialog/);
    // 结构化错误不叠像素兜底（下一步是处理 dialog，不是换车道）
    assert.doesNotMatch(outText(outcome), /computer_screenshot/);
    assert.equal(calls.filter((c) => c.command === computerUseGuestCommands.cdpTabs).length, 1);
  });

  test("tabs：list 回清单并标出 active；switch 说清「切过去了，要重新 observe」", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpTabs]: (fields) => ({
          ok: true,
          resp: {
            ok: true,
            active: fields["op"] === "switch" ? 1 : 0,
            count: 2,
            tabs: [
              { index: 0, id: "A", url: "https://a.example/", title: "A", active: fields["op"] !== "switch" },
              { index: 1, id: "B", url: "https://b.example/", title: "B", active: fields["op"] === "switch" },
            ],
          },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());

    const listed = await run(cdp, { action: "sandbox-tabs" });
    assert.equal(listed.ok, true);
    const listText = listed.ok ? outText(listed) : "";
    assert.match(listText, /2 tab\(s\)/);
    assert.match(listText, /\* \[0\] A — https:\/\/a\.example\//);

    const switched = await run(cdp, { action: "sandbox-tabs", op: "switch", index: 1 });
    assert.equal(switched.ok, true);
    assert.match(switched.ok ? outText(switched) : "", /Switched to tab 1/);
    assert.match(switched.ok ? outText(switched) : "", /observe again/);
    const call = calls[calls.length - 1];
    assert.deepEqual(call?.fields, { op: "switch", index: 1, session: "default" });
  });
});

describe("失败文案", () => {
  test("CDP 失败要带「可以退回像素工具」的指引（模型只有这句话能换道）", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpClick]: () => ({
          ok: false,
          reason: { code: "guest-error", detail: "选择器「#nope」在页面上没有匹配到可见元素" },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-click", selector: "#nope" });

    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? (outcome.reason?.detail ?? "") : "", /没有匹配到可见元素/);
    const error = outText(outcome);
    assert.match(error, /computer_screenshot/);
    assert.match(error, /computer_click/);
    // 指引只出现一次，不叠两遍
    assert.equal(error.split("fall back to the pixel tools").length - 1, 1, error);
  });

  test("非 sandbox 动作进错层：报内部错误，不去调 CDP", async () => {
    const { guest, calls } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "click", x: 1, y: 2 });
    assert.equal(outcome.ok, false);
    assert.match(outText(outcome), /Internal error/);
    assert.deepEqual(calls, []);
  });
});

// ── 每会话一个浏览器（v1.5-1）──────────────────────────────────────────────
//
// 这一组用**有状态的假桥**：它像 guest 桥那样按 session 维护「起没起」、执行 4 个实例的上限、
// 汇总 cdp-status。宿主这一层要证明的就是「它真的按会话路由了」；桥内部怎么起 Edge、profile
// 目录怎么建只能由沙箱真机验（宿主上碰 msedge 是红线）。
//
// 上限那句话在两边各有一份：桥的文案由 `orbita-guest-bridge.exe --selftest-session` 锁住
// （guest-bridge/bridge.test.mjs），这里断言宿主**把桥的拒绝原样交给模型**、并且没有再往下发
// 一条注定失败的 cdp-start。

/** 有状态的假桥（形状对齐 0.6.0：session 字段、上限、汇总 status） */
class FakeBrowserBridge implements CdpGuest {
  readonly calls: Call[] = [];
  readonly live = new Set<string>();

  async guestCommandReply(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestCommandReply> {
    this.calls.push({ command, fields });
    const session = typeof fields["session"] === "string" ? fields["session"] : "";
    if (command === computerUseGuestCommands.cdpStatus) {
      if (session === "") {
        // 汇总形态：不传 session。宿主只在「缓存说到上限」时问它
        const sessions = [...this.live].map((key) => ({ session: key, running: true }));
        return { ok: true, resp: { ok: true, running: sessions.length > 0, count: sessions.length, sessions } };
      }
      return { ok: true, resp: { ok: true, session, running: this.live.has(session), port: 12345 } };
    }
    if (command === computerUseGuestCommands.cdpStart) {
      if (this.live.has(session)) return { ok: true, resp: { ok: true, session, alreadyRunning: true } };
      if (this.live.size >= COMPUTER_USE_BROWSER_MAX) {
        return { ok: false, reason: { code: "browser-too-many", params: { max: COMPUTER_USE_BROWSER_MAX } } };
      }
      this.live.add(session);
      return { ok: true, resp: { ok: true, session, alreadyRunning: false } };
    }
    if (command === computerUseGuestCommands.cdpStop) {
      this.live.delete(session);
      return { ok: true, resp: { ok: true, session } };
    }
    if (!this.live.has(session)) {
      return { ok: false, reason: { code: "guest-error", detail: `沙箱里这个会话的浏览器没有在运行（会话 ${session}）` } };
    }
    if (command === computerUseGuestCommands.cdpNav) {
      return { ok: true, resp: { ok: true, url: String(fields["url"] ?? ""), title: "", ms: 1 } };
    }
    return { ok: true, resp: { ok: true } };
  }

  async guestShot(command: ComputerUseGuestCommand, fields: Record<string, unknown>): Promise<GuestShotReply> {
    this.calls.push({ command, fields });
    return {
      ok: true,
      jpeg: new Uint8Array([0xff, 0xd8]),
      resp: {
        ok: true, jpeg: "cmd-000001.jpg", width: 1000, height: 600,
        nativeWidth: 1366, nativeHeight: 820, url: "", title: "",
      },
    };
  }

  /** 桥自己把某个会话回收了（空闲 5 分钟）——宿主的缓存不知道这件事 */
  reap(session: string): void {
    this.live.delete(session);
  }
}

describe("每会话一个浏览器", () => {
  test("两个会话的 start / nav 互不串：各自 cdp-start，导航只进自己的实例", async () => {
    const bridge = new FakeBrowserBridge();
    const cdp = new CdpSession(bridge, tempOutDir());

    const a = await run(cdp, { action: "sandbox-navigate", url: "https://a.example/" }, "session-a");
    const b = await run(cdp, { action: "sandbox-navigate", url: "https://b.example/" }, "session-b");

    assert.equal(a.ok, true, outText(a));
    assert.equal(b.ok, true, outText(b));
    assert.deepEqual([...bridge.live].sort(), ["session-a", "session-b"], "两个实例各自起、各自活着");

    const navs = bridge.calls.filter((call) => call.command === computerUseGuestCommands.cdpNav);
    assert.deepEqual(
      navs.map((call) => [call.fields["session"], call.fields["url"]]),
      [
        ["session-a", "https://a.example/"],
        ["session-b", "https://b.example/"],
      ],
    );
    // 第一条命令是问「session-a 自己」的状态，不是全局状态
    assert.deepEqual(bridge.calls[0]?.fields, { session: "session-a" });

    // 缓存也是按会话的：session-a 再来一条只发 cdp-nav（不再问状态、不再起实例）
    const before = bridge.calls.length;
    await run(cdp, { action: "sandbox-navigate", url: "https://a.example/2" }, "session-a");
    assert.deepEqual(
      bridge.calls.slice(before).map((call) => call.command),
      [computerUseGuestCommands.cdpNav],
    );
  });

  test("第 5 个实例被拒：文案给出下一步，且不再发一条注定失败的 cdp-start", async () => {
    const bridge = new FakeBrowserBridge();
    const cdp = new CdpSession(bridge, tempOutDir());
    for (let i = 1; i <= COMPUTER_USE_BROWSER_MAX; i++) {
      const outcome = await run(cdp, { action: "sandbox-navigate", url: `https://s${i}.example/` }, `s${i}`);
      assert.equal(outcome.ok, true, `前 ${COMPUTER_USE_BROWSER_MAX} 个应当都起得来：${outText(outcome)}`);
    }

    const fifth = await run(cdp, { action: "sandbox-navigate", url: "https://s5.example/" }, "s5");
    assert.equal(fifth.ok, false);
    const error = outText(fifth);
    assert.match(error, /at most 4 browsers/, error);
    assert.match(error, /stop one with cdp-stop/, "要告诉模型下一步做什么");
    assert.equal(bridge.live.size, COMPUTER_USE_BROWSER_MAX, "第 5 个不许挤掉已经在跑的实例");
    assert.equal(
      bridge.calls.some((call) => call.command === computerUseGuestCommands.cdpStart && call.fields["session"] === "s5"),
      false,
      "宿主提前拦下：不该再发一条注定被桥拒的 cdp-start",
    );
  });

  test("汇总 cdp-status：桥已回收的会话从宿主缓存里剔掉，名额因此真的放出来", async () => {
    const bridge = new FakeBrowserBridge();
    const cdp = new CdpSession(bridge, tempOutDir());
    for (let i = 1; i <= COMPUTER_USE_BROWSER_MAX; i++) {
      await run(cdp, { action: "sandbox-navigate", url: `https://s${i}.example/` }, `s${i}`);
    }
    // 桥按空闲线回收了两个，宿主的缓存还停在那四个上
    bridge.reap("s2");
    bridge.reap("s3");

    const fifth = await run(cdp, { action: "sandbox-navigate", url: "https://s5.example/" }, "s5");
    assert.equal(fifth.ok, true, outText(fifth));
    assert.deepEqual([...bridge.live].sort(), ["s1", "s4", "s5"]);

    // 汇总查询只发生一次、且**不带 session**（那就是桥的「不传就汇总」形态）
    const aggregates = bridge.calls.filter(
      (call) => call.command === computerUseGuestCommands.cdpStatus && call.fields["session"] === undefined,
    );
    assert.equal(aggregates.length, 1, "只在缓存说到上限时问一次真值");
  });

  test("sessionId 安全化：路径字符换下划线、超长截断 48、空串回落 default", async () => {
    const bridge = new FakeBrowserBridge();
    const cdp = new CdpSession(bridge, tempOutDir());

    // 穿越用的 id：桥只会看到安全化之后的键（profile 目录就是按它拼的）
    const evil = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" }, String.raw`..\..\evil/session`);
    assert.equal(evil.ok, true, outText(evil));
    const nav = bridge.calls.find((call) => call.command === computerUseGuestCommands.cdpNav);
    assert.equal(nav?.fields["session"], "______evil_session");
    assert.deepEqual([...bridge.live], ["______evil_session"]);

    // 空 id：回落 default（单会话 / 老调用那条线）
    const fallback = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" }, "");
    assert.equal(fallback.ok, true);
    assert.equal(bridge.calls[bridge.calls.length - 1]?.fields["session"], "default");

    // 纯函数本身也钉一张表（两边逐字一致的规则：宿主 cdp.ts ↔ guest-bridge/Cdp.cs）
    assert.equal(safeBrowserSessionId("5408f95e-cc30-4689-a8bb-3abfdc4ff044"), "5408f95e-cc30-4689-a8bb-3abfdc4ff044");
    assert.equal(safeBrowserSessionId("a b"), "a_b");
    assert.equal(safeBrowserSessionId("中 文"), "___");
    assert.equal(safeBrowserSessionId("a".repeat(60)), "a".repeat(48));
    assert.equal(safeBrowserSessionId("///"), "___", "全非法字符不回 default（否则两个会话会撞成一个浏览器）");
    assert.equal(safeBrowserSessionId(undefined), "default");
    assert.equal(safeBrowserSessionId(""), "default");
  });

  test("sandbox-screenshot 也带 session（走兄弟文件的命令不能漏）", async () => {
    const bridge = new FakeBrowserBridge();
    const cdp = new CdpSession(bridge, tempOutDir());
    await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" }, "a");
    await run(cdp, { action: "sandbox-screenshot" }, "a");
    const shot = bridge.calls.find((call) => call.command === computerUseGuestCommands.cdpShot);
    assert.equal(shot?.fields["session"], "a");
  });
});

// ── 可杀的 worker（v1.5-3）：一条卡住的 CDP 命令不再堵住整条桥 ─────────────────
//
// 执行已经搬进 guest 里的 worker 子进程（guest-bridge/WorkerHost.cs），宿主这一层
// **一个字段都没变**。这里要钉的只有一件事：桥把「慢命令」换成的**那句人话**必须原样
// 到模型面前，并且宿主不会自作聪明去重试——重试等于再等一轮 40 秒的超时。
//
// 真实行为（worker 被 taskkill、Edge 跟着走）由桥的自测覆盖：
// `orbita-guest-bridge.exe --selftest-worker`（guest-bridge/bridge.test.mjs），宿主上碰
// msedge 是红线。

describe("worker 超时", () => {
  test("桥的 worker 超时文案原样透传 + 降级指引；宿主不重试", async () => {
    const timeoutText =
      "沙箱里的浏览器没有响应（cdp-nav 超时），已重启该会话的浏览器通道——可以用 cdp-status 确认，或改用像素工具";
    const { guest, calls } = fakeGuest({
      running: true,
      replies: { [computerUseGuestCommands.cdpNav]: () => ({ ok: false, reason: { code: "guest-error", detail: timeoutText } }) },
    });
    const cdp = new CdpSession(guest, tempOutDir());

    const outcome = await run(cdp, { action: "sandbox-navigate", url: "https://slow.example/" }, "a");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason?.detail : "", timeoutText, "桥的原话要原样回给 agent 层");
    const error = outText(outcome);
    assert.match(error, /computer_screenshot/, "还要告诉模型能退回像素工具");
    assert.equal(
      calls.filter((call) => call.command === computerUseGuestCommands.cdpNav).length,
      1,
      "超时不是「没有在运行」：宿主不该自动重试（那会再等一整轮超时）",
    );
  });
});

// ── 沙箱浏览器的选择：设置 → cdp-start 的 fields → 桥的回执 ────────────────────────
//
// 这一层最容易出的错是「配了 Chrome 但实际还是 Edge」而且没人发现：`cdp-*` 在 worker
// 子进程里执行，browser 字段不进 cdp-start 就等于没配；回执里不回 browser，就没有任何
// 地方能看出回退了。所以三件事各钉一条：字段下发、不认识的值兜底、回退被说出来。

describe("沙箱浏览器：设置 → cdp-start → 回执", () => {
  /** 取 cdp-start 那一次的 fields（没发过 = undefined） */
  const startFields = (calls: { command: string; fields: Record<string, unknown> }[]) =>
    calls.find((call) => call.command === computerUseGuestCommands.cdpStart)?.fields;

  test("默认（没注入读取口）：cdp-start 带 browser=edge，与桥的缺省一致", async () => {
    const { guest, calls } = fakeGuest();
    const cdp = new CdpSession(guest, tempOutDir());
    await run(cdp, { action: "sandbox-navigate", url: "example.com" });
    assert.deepEqual(startFields(calls), { session: "default", browser: "edge" });
  });

  test("注入 chrome：字段原样下发（这条命令真的到 worker，参数必须跟着走）", async () => {
    const { guest, calls } = fakeGuest();
    const cdp = new CdpSession(guest, tempOutDir(), async () => "chrome");
    await run(cdp, { action: "sandbox-navigate", url: "example.com" });
    assert.equal(startFields(calls)?.["browser"], "chrome");
  });

  test("每次 cdp-start 现读一次设置：换了浏览器，下一个会话用新值", async () => {
    const { guest, calls } = fakeGuest();
    let current = "edge";
    const cdp = new CdpSession(guest, tempOutDir(), async () => current);
    await run(cdp, { action: "sandbox-navigate", url: "a.example" }, "s1");
    current = "brave";
    await run(cdp, { action: "sandbox-navigate", url: "b.example" }, "s2");
    const starts = calls.filter((call) => call.command === computerUseGuestCommands.cdpStart);
    assert.deepEqual(
      starts.map((call) => call.fields["browser"]),
      ["edge", "brave"],
    );
  });

  test("读取口给了不认识的值 / 抛错：都按 edge 兜底，导航照常成功（设置坏了不该打开不了网页）", async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const bad = fakeGuest();
      await run(new CdpSession(bad.guest, tempOutDir(), async () => "firefox"), {
        action: "sandbox-navigate",
        url: "example.com",
      });
      assert.equal(startFields(bad.calls)?.["browser"], "edge");

      const boom = fakeGuest();
      const outcome = await run(
        new CdpSession(boom.guest, tempOutDir(), async () => {
          throw new Error("settings.json 读不了");
        }),
        { action: "sandbox-navigate", url: "example.com" },
      );
      assert.equal(outcome.ok, true);
      assert.equal(startFields(boom.calls)?.["browser"], "edge");
    } finally {
      console.warn = warn;
    }
  });

  test("回执说回退了：navigate 正文里告诉模型「配的那个不在沙箱里」，并留一行日志", async () => {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const { guest } = fakeGuest({
        replies: {
          [computerUseGuestCommands.cdpStart]: () => ({
            ok: true,
            resp: {
              ok: true,
              port: 12345,
              browser: "edge",
              browserPath: "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              browserFallbackFrom: "chrome",
            },
          }),
        },
      });
      const cdp = new CdpSession(guest, tempOutDir(), async () => "chrome");
      const outcome = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });
      assert.equal(outcome.ok, true);
      const text = outcome.ok ? outText(outcome) : "";
      assert.match(text, /configured browser \(chrome\) is not inside this sandbox/);
      assert.match(text, /runs edge instead/);
      assert.match(text, /Settings › Computer use/);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /请求的浏览器是 chrome/);
      assert.match(warnings[0] ?? "", /实际用的是 edge/);
    } finally {
      console.warn = warn;
    }
  });

  test("回执里没有 browser（老桥 / 没回退）：不加那句提示，也不记日志", async () => {
    const { guest } = fakeGuest();
    const cdp = new CdpSession(guest, tempOutDir(), async () => "chrome");
    const outcome = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });
    assert.equal(outcome.ok, true);
    assert.doesNotMatch(outcome.ok ? outText(outcome) : "", /configured browser/);
  });
});

describe("浏览器回退说一次 + 正文不写死 Edge", () => {
  const fallbackStart = () => ({
    ok: true as const,
    resp: {
      ok: true,
      port: 12345,
      browser: "edge",
      browserFallbackFrom: "chrome",
    },
  });

  test("第一个碰到浏览器的动作就把回退说出来（observe 也算），之后不再重复", async () => {
    const { guest } = fakeGuest({
      replies: {
        [computerUseGuestCommands.cdpStatus]: () => ({ ok: true, resp: { ok: true, running: false, port: 0 } }),
        [computerUseGuestCommands.cdpStart]: fallbackStart,
        [computerUseGuestCommands.cdpObserve]: () => ({
          ok: true,
          resp: { ok: true, elements: [], text: "", totalTextLength: 0, truncated: false },
        }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir(), async () => "chrome");
    // 第一次拉起浏览器的是 navigate：回退说明跟它一起出去
    const first = await run(cdp, { action: "sandbox-navigate", url: "https://example.com/" });
    assert.equal(first.ok, true);
    const firstText = first.ok ? outText(first) : "";
    assert.match(firstText, /configured browser \(chrome\) is not inside this sandbox/);
    assert.match(firstText, /runs edge instead/);
    // 之后的动作不再重复（否则每张图 / 每次 observe 都顶一段）
    const second = await run(cdp, { action: "sandbox-observe" });
    assert.equal(second.ok, true);
    assert.doesNotMatch(second.ok ? outText(second) : "", /configured browser/);
  });

  test("没回退时一个字都不加（老桥 / 本来就是 Edge）", async () => {
    const { guest } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir(), async () => "edge");
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.doesNotMatch(outcome.ok ? outText(outcome) : "", /configured browser/);
  });

  test("screenshot 正文不写死 Edge（浏览器可能是 Chrome / Brave / Chromium）", async () => {
    const { guest } = fakeGuest({ running: true });
    const cdp = new CdpSession(guest, tempOutDir());
    const outcome = await run(cdp, { action: "sandbox-screenshot" });
    assert.equal(outcome.ok, true);
    const text = outcome.ok ? outText(outcome) : "";
    assert.doesNotMatch(text, /Edge window/);
    assert.match(text, /browser window/);
  });
});

// ── 回执正文的双语（2026-11-28 真机验收 P1）───────────────────────────────

/** 英文虚词只属于英文句子；专名（Edge / CDP / sandbox_observe）不受影响 */
const ENGLISH_PROSE = [" the ", " and ", " is ", " are ", " to ", " of ", " you ", " this ", " with ", " not "];

function assertNoEnglishProse(text: string, where: string): void {
  for (const word of ENGLISH_PROSE) {
    assert.equal(text.includes(word), false, `${where} 里有英文虚词「${word.trim()}」：${text.slice(0, 200)}`);
  }
  assert.match(text, /[一-鿿]/, `${where} 里一个汉字都没有：${text.slice(0, 200)}`);
}

describe("浏览器回执跟界面语言走（中文界面不许出现整句英文）", () => {
  const replies: Record<string, () => Reply> = {
    [computerUseGuestCommands.cdpNav]: () => ({
      ok: true,
      resp: { ok: true, url: "https://example.com/", title: "Example Domain", ms: 187 },
    }),
    [computerUseGuestCommands.cdpObserve]: () => ({
      ok: true,
      resp: {
        ok: true,
        url: "https://example.com/",
        title: "Example Domain",
        text: "Example Domain",
        elements: [{ selector: "#a", tag: "a", text: "More information", x: 10, y: 20, role: "", editable: false }],
      },
    }),
    [computerUseGuestCommands.cdpClick]: () => ({
      ok: true,
      resp: { ok: true, tag: "a", text: "More", x: 10, y: 20, url: "https://example.com/next" },
    }),
    [computerUseGuestCommands.cdpType]: () => ({ ok: true, resp: { ok: true, chars: 5, fieldChars: 5, submitted: false } }),
    [computerUseGuestCommands.cdpWait]: () => ({ ok: true, resp: { ok: true, appeared: true, waitedMs: 120 } }),
    [computerUseGuestCommands.cdpShot]: () => ({
      ok: true,
      jpeg: new Uint8Array([0xff, 0xd8]),
      resp: {
        ok: true,
        width: 1280,
        height: 771,
        nativeWidth: 1280,
        nativeHeight: 771,
        url: "https://example.com/",
        title: "",
      },
    }),
    [computerUseGuestCommands.cdpTabs]: () => ({ ok: true, resp: { ok: true, tabs: [], active: 0 } }),
  };

  test("中文界面：navigate / observe / click / type / wait / screenshot / tabs 都不含整句英文", async () => {
    setComputerUseUiLanguage("zh");
    try {
      const cases: Array<[string, ComputerUseToolRequest]> = [
        ["navigate", { action: "sandbox-navigate", url: "example.com" }],
        ["observe", { action: "sandbox-observe" }],
        ["click", { action: "sandbox-click", selector: "#a" }],
        ["type", { action: "sandbox-type", selector: "#q", text: "abcde" }],
        ["wait", { action: "sandbox-wait", selector: "#a" }],
        ["screenshot", { action: "sandbox-screenshot" }],
        ["tabs", { action: "sandbox-tabs" }],
      ];
      for (const [name, request] of cases) {
        const { guest } = fakeGuest({ running: true, replies });
        const outcome = await run(new CdpSession(guest, tempOutDir()), request);
        assert.equal(outcome.ok, true, `${name}：${outText(outcome)}`);
        if (outcome.ok) assertNoEnglishProse(outText(outcome), name);
      }
    } finally {
      setComputerUseUiLanguage("en");
    }
  });

  test("英文界面：同一条 navigate 的回执不含 CJK（两面都守）", async () => {
    setComputerUseUiLanguage("en");
    const { guest } = fakeGuest({ running: true, replies });
    const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-navigate", url: "example.com" });
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.doesNotMatch(outText(outcome), /[一-鿿]/);
  });

  test("失败时的降级指引也是中文（FALLBACK_HINT 不再中英混排）", async () => {
    setComputerUseUiLanguage("zh");
    try {
      const { guest } = fakeGuest({
        running: true,
        replies: { [computerUseGuestCommands.cdpNav]: () => ({ ok: false, reason: { code: "guest-error", detail: "沙箱里的 Edge 没有在运行" } }) },
      });
      const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-navigate", url: "example.com" });
      assert.equal(outcome.ok, false);
      const text = outText(outcome);
      assertNoEnglishProse(text, "navigate 失败");
      assert.match(text, /computer_screenshot/); // 换道指引里的工具名两种语言都保留
    } finally {
      setComputerUseUiLanguage("en");
    }
  });
});

describe("失败回执的句末标点（中文「。」与英文「.」都认）", () => {
  const failureWith = (error: string) =>
    fakeGuest({
      running: true,
      replies: { [computerUseGuestCommands.cdpNav]: () => ({ ok: false, reason: { code: "guest-error", detail: error } }) },
    });

  test("中文句以「。」结尾：只加一个空格，不补半角句号", async () => {
    setComputerUseUiLanguage("zh");
    try {
      const { guest } = failureWith("沙箱里的浏览器没有响应。");
      const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-navigate", url: "example.com" });
      const text = outText(outcome);
      assert.doesNotMatch(text, /。。|\. /, text);
      assert.match(text, /没有响应。 如果 CDP 一直失败/, text);
    } finally {
      setComputerUseUiLanguage("en");
    }
  });

  test("英文句以「.」结尾：同样不重复", async () => {
    setComputerUseUiLanguage("en");
    const { guest } = failureWith("The browser is not responding.");
    const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-navigate", url: "example.com" });
    const text = outText(outcome);
    assert.doesNotMatch(text, /\.\./, text);
    assert.match(text, /not responding\. If CDP keeps failing/, text);
  });

  test("没有句末标点的句子：照旧补一个英文句号（两种语言都是）", async () => {
    setComputerUseUiLanguage("zh");
    try {
      const { guest } = failureWith("沙箱没在运行");
      const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-navigate", url: "example.com" });
      const text = outText(outcome);
      assert.match(text, /沙箱没在运行\. 如果 CDP 一直失败/, text);
    } finally {
      setComputerUseUiLanguage("en");
    }
  });
});

describe("PR5：键鼠 / 滚动 / select / 对话框 / PDF", () => {
  test("click：right / double / hover 原样下发，回执用对应动词", async () => {
    const cases: Array<[Record<string, unknown>, string, Record<string, unknown>]> = [
      [{ button: "right" }, "Right-clicked", { button: "right" }],
      [{ double: true }, "Double-clicked", { double: true }],
      [{ hover: true }, "Hovered over", { hover: true }],
    ];
    for (const [extra, verb, expected] of cases) {
      const action = typeof extra.button === "string" ? extra.button : extra.double === true ? "double" : "hover";
      const { guest, calls } = fakeGuest({
        running: true,
        replies: {
          [computerUseGuestCommands.cdpClick]: () => ({
            ok: true,
            resp: { ok: true, tag: "a", text: "Docs", x: 10, y: 20, url: "https://e/", action },
          }),
        },
      });
      const outcome = await run(new CdpSession(guest, tempOutDir()), {
        action: "sandbox-click",
        selector: "#a",
        ...extra,
      } as ComputerUseToolRequest);
      assert.equal(outcome.ok, true);
      assert.ok(outcome.ok && outText(outcome).includes(verb), outcome.ok ? outText(outcome) : "");
      const fields = calls.find((c) => c.command === computerUseGuestCommands.cdpClick)?.fields;
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(fields?.[key], value, `cdp-click 要带 ${key}=${String(value)}`);
      }
    }
  });

  test("key：key / repeat 下发；reload / scroll / select 走各自的 cdp-* 命令", async () => {
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpKey]: () => ({ ok: true, resp: { ok: true, key: "Control+A", repeat: 2 } }),
        [computerUseGuestCommands.cdpReload]: () => ({ ok: true, resp: { ok: true, ms: 120 } }),
        [computerUseGuestCommands.cdpScroll]: () => ({ ok: true, resp: { ok: true, deltaY: 300, where: "viewport" } }),
        [computerUseGuestCommands.cdpSelect]: () => ({ ok: true, resp: { ok: true, value: "cn", label: "China" } }),
      },
    });
    const cdp = new CdpSession(guest, tempOutDir());
    assert.equal((await run(cdp, { action: "sandbox-key", key: "Control+A", repeat: 2 })).ok, true);
    assert.equal((await run(cdp, { action: "sandbox-reload", ignoreCache: true })).ok, true);
    assert.equal((await run(cdp, { action: "sandbox-scroll", deltaY: 300 })).ok, true);
    const selected = await run(cdp, { action: "sandbox-select", selector: "#country", value: "cn" });
    assert.ok(selected.ok && outText(selected).includes("China"));
    const byCommand = (name: string) => calls.find((c) => c.command === name)?.fields;
    assert.equal(byCommand(computerUseGuestCommands.cdpKey)?.["key"], "Control+A");
    assert.equal(byCommand(computerUseGuestCommands.cdpKey)?.["repeat"], 2);
    assert.equal(byCommand(computerUseGuestCommands.cdpReload)?.["ignoreCache"], true);
    assert.equal(byCommand(computerUseGuestCommands.cdpScroll)?.["deltaY"], 300);
    assert.equal(byCommand(computerUseGuestCommands.cdpSelect)?.["value"], "cn");
  });

  test("P0-5：type 的 fieldChars 与请求一致 → confirmed + evidence；不一致 → suspected_noop", async () => {
    const matching = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpType]: () => ({ ok: true, resp: { ok: true, chars: 5, fieldChars: 5 } }),
      },
    });
    const good = await run(new CdpSession(matching.guest, tempOutDir()), {
      action: "sandbox-type",
      selector: "#q",
      text: "hello",
    });
    assert.equal(good.ok, true);
    assert.equal(good.ok ? good.delivery : undefined, "confirmed");
    assert.equal(good.ok ? good.evidence?.kind : undefined, "value");
    assert.match(good.ok ? (good.evidence?.detail ?? "") : "", /fieldChars=5/);

    const mismatch = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpType]: () => ({ ok: true, resp: { ok: true, chars: 5, fieldChars: 3 } }),
      },
    });
    const bad = await run(new CdpSession(mismatch.guest, tempOutDir()), {
      action: "sandbox-type",
      selector: "#q",
      text: "hello",
    });
    assert.equal(bad.ok, true);
    assert.equal(bad.ok ? bad.delivery : undefined, "suspected_noop");
    assert.equal(bad.ok ? bad.evidence : undefined, undefined);
  });

  test("P0-1：回执里的 dialog 被翻成一句人话（自动处理过的那一个）", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpClick]: () => ({
          ok: true,
          resp: {
            ok: true,
            tag: "button",
            text: "Delete",
            x: 1,
            y: 2,
            url: "https://e/",
            action: "left",
            dialog: { type: "confirm", message: "Really delete?", action: "accept", handled: true },
          },
        }),
      },
    });
    const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-click", selector: "#del" });
    assert.ok(outcome.ok);
    assert.match(outcome.ok ? outText(outcome) : "", /confirm/);
    assert.match(outcome.ok ? outText(outcome) : "", /Really delete\?/);
  });

  test("P0-1：手动模式下回执说「等你处理」，不说已自动接受", async () => {
    const { guest } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpClick]: () => ({
          ok: true,
          resp: {
            ok: true,
            tag: "button",
            text: "confirm",
            x: 1,
            y: 2,
            url: "",
            action: "left",
            dialog: { type: "confirm", message: "sure?", action: "", handled: false },
          },
        }),
      },
    });
    const outcome = await run(new CdpSession(guest, tempOutDir()), { action: "sandbox-click", selector: "#confirm" });
    assert.ok(outcome.ok);
    assert.match(outcome.ok ? outText(outcome) : "", /waiting for you/);
    assert.match(outcome.ok ? outText(outcome) : "", /sandbox_dialog/);
    assert.doesNotMatch(outcome.ok ? outText(outcome) : "", /automatically/);
  });

  test("P0-6：cdp-pdf 落到本会话下载目录，回执带宿主绝对路径；文件名不合法时桥拒", async () => {
    const outDir = tempOutDir();
    const { guest, calls } = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpPdf]: () => ({ ok: true, resp: { ok: true, file: "report.pdf", bytes: 2048 } }),
      },
    });
    const pdfDir = path.join(outDir, "downloads", "run1");
    mkdirSync(pdfDir, { recursive: true });
    writeFileSync(path.join(pdfDir, "report.pdf"), "%PDF-1.4");
    const outcome = await run(new CdpSession(guest, outDir), { action: "sandbox-pdf", dir: "run1", fileName: "report" });
    assert.ok(outcome.ok);
    assert.match(outcome.ok ? outText(outcome) : "", /report\.pdf/);
    assert.match(outcome.ok ? outText(outcome) : "", /downloads/);
    const fields = calls.find((c) => c.command === computerUseGuestCommands.cdpPdf)?.fields;
    assert.equal(fields?.["fileName"], "report");
    assert.match(String(fields?.["dir"]), /C:\\orbita-out\\downloads\\/);
  });
});

describe("H5 阶段 2 守卫：主进程回执只回 receipt / reason", () => {
  test("成功回执不带 text、失败回执不带 error 整句", async () => {
    const okGuest = fakeGuest({
      running: true,
      replies: {
        [computerUseGuestCommands.cdpNav]: () =>
          ({ ok: true, resp: { ok: true, url: "https://example.com/", title: "Example" } }),
      },
    });
    const good = await run(new CdpSession(okGuest.guest, tempOutDir()), {
      action: "sandbox-navigate",
      url: "https://example.com/",
    });
    assert.equal(good.ok, true);
    assert.equal("text" in good, false, "正文由 agent 层渲染，主进程不再填 text");
    assert.equal(good.ok ? good.receipt?.code : undefined, "nav-opened");

    const badGuest = fakeGuest({
      running: true,
      replies: { [computerUseGuestCommands.cdpClick]: () => ({ ok: false, reason: { code: "guest-error", detail: "no such element" } }) },
    });
    const bad = await run(new CdpSession(badGuest.guest, tempOutDir()), {
      action: "sandbox-click",
      selector: "#x",
    });
    assert.equal(bad.ok, false);
    assert.equal("error" in bad, false, "失败只有 reason，句子由 agent 层渲染");
    assert.equal(bad.ok ? undefined : bad.reason?.code, "guest-error");
  });
});
