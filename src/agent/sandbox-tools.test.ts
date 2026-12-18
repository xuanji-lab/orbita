/**
 * sandbox_* 工具层的账：参数 → computerUseRequest → pi 工具结果。
 *
 * 沙箱与 CDP 的行为在 guest 桥与 main/computer-use/cdp.ts（bridge.test.mjs、cdp.test.ts），
 * 这里用假 broker 测这一层独有的东西：工具名、只读桶、参数怎么翻成请求、
 * 描述里有没有把「这是沙箱浏览器 / 网页优先 sandbox_* / 像素工具兜底」讲给模型。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { RequestBroker } from "./request-broker.ts";
import { SANDBOX_BROWSER_TOOL_NAMES, SandboxToolError, createSandboxBrowserTools } from "./sandbox-tools.ts";
import { COMPUTER_USE_READ_TOOLS } from "../shared/permission.ts";
import { computerUseUiTexts } from "../shared/computer-use-texts.ts";
import {
  COMPUTER_USE_CDP_TIMEOUT_MS,
  type ComputerUseShot,
  type ComputerUseToolOutcome,
} from "../shared/computer-use.ts";

const guestErr = (detail: string): ComputerUseToolOutcome => ({
  ok: false,
  reason: { code: "guest-error", detail },
});

/** 沙箱浏览器失败句：formatter 会在原始 reason 后补「退回像素工具」提示 */
const zhWithFallback = (raw: string): string => {
  const hint = computerUseUiTexts("zh").cdpFallbackHint;
  return /[.。！？!?]$/.test(raw) ? `${raw} ${hint}` : `${raw}. ${hint}`;
};

/** 夹具：两个事实成对传（与 createSandboxBrowserTools 的入参同一个形状） */
const setup = (allowNetwork = true, networkControlled = true, uiLanguage: "zh" | "en" = "en") => {
  const sent: Record<string, unknown>[] = [];
  const timeouts: Array<number | undefined> = [];
  const broker = new RequestBroker((event) => sent.push(event as Record<string, unknown>));
  // RequestBroker.request 的超时是第二参；包一层只为了记下来（工具层的等待必须比主进程长）
  const original = broker.request.bind(broker);
  broker.request = ((event: Record<string, unknown>, timeoutMs?: number) => {
    timeouts.push(timeoutMs);
    return original(event as never, ...(timeoutMs === undefined ? [] : [timeoutMs]));
  }) as typeof broker.request;

  const tools = new Map(
    createSandboxBrowserTools(broker, "session-1", { allowNetwork, networkControlled }, uiLanguage).map((tool) => [
    tool.name,
    tool,
  ]),
  );
  const answer = (index: number, outcome: ComputerUseToolOutcome): void =>
    broker.resolve(String(sent[index]?.["requestId"]), outcome);
  const run = (name: string, params: unknown) =>
    tools.get(name)!.execute("call", params as never, undefined, undefined, undefined as never);
  /** 发一个工具调用，立刻用给定回执结掉，返回工具结果 */
  const runWith = async (name: string, params: unknown, outcome: ComputerUseToolOutcome = { ok: true, receipt: { code: "typed", params: { chars: 1 } } }) => {
    const pending = run(name, params);
    const index = sent.length - 1;
    answer(index, outcome);
    return pending;
  };
  /** 只看请求：发一个调用、结掉回执、返回 request 载荷 */
  const requestOf = async (name: string, params: unknown): Promise<Record<string, unknown>> => {
    await runWith(name, params);
    const event = sent[sent.length - 1];
    return event?.["request"] as Record<string, unknown>;
  };
  return { sent, timeouts, broker, tools, run, runWith, requestOf };
};

describe("sandbox_* 工具注册", () => {
  test("十六个工具一个不少，名字与导出清单一致", () => {
    const { tools } = setup();
    assert.deepEqual([...tools.keys()].sort(), [...SANDBOX_BROWSER_TOOL_NAMES].sort());
    assert.equal(SANDBOX_BROWSER_TOOL_NAMES.length, 16);
  });

  test("只读桶：observe / extract / screenshot / wait 是读件；navigate / click / type / upload / download / tabs 是写件", () => {
    for (const name of ["sandbox_observe", "sandbox_extract", "sandbox_screenshot", "sandbox_wait"]) {
      assert.equal((COMPUTER_USE_READ_TOOLS as readonly string[]).includes(name), true, name);
    }
    for (const name of [
      "sandbox_navigate",
      "sandbox_click",
      "sandbox_type",
      "sandbox_upload",
      "sandbox_download",
      "sandbox_tabs",
      "sandbox_key",
      "sandbox_reload",
      "sandbox_scroll",
      "sandbox_select",
      "sandbox_dialog",
      "sandbox_pdf",
    ]) {
      assert.equal((COMPUTER_USE_READ_TOOLS as readonly string[]).includes(name), false, name);
    }
  });

  test("每个描述都说清「操作的是隔离沙箱里的浏览器」，navigate/observe 还写明网页优先 sandbox_*、像素工具兜底", () => {
    const { tools } = setup();
    for (const [name, tool] of tools) {
      assert.match(tool.description, /Operates the sandbox's browser/, name);
      assert.match(tool.description, /Edge by default/, name);
      assert.match(tool.description, /inside the isolated Windows sandbox/, name);
      assert.match(tool.description, /DOM level/, name);
    }
    assert.match(tools.get("sandbox_navigate")!.description, /Prefer these sandbox_\* tools over computer_\*/);
    assert.match(tools.get("sandbox_observe")!.description, /computer_screenshot/);
    // 网页内容是不可信输入：交互类工具必须写
    for (const name of ["sandbox_click", "sandbox_type", "sandbox_upload", "sandbox_download"]) {
      assert.match(tools.get(name)!.description, /untrusted input written by the website/, name);
    }
  });
});

describe("sandbox_* → computerUseRequest", () => {
  test("broker 兜底比主进程的浏览器命令线更长：否则主进程还在等，agent 先判「失联」", async () => {
    const { requestOf, timeouts } = setup();
    await requestOf("sandbox_observe", {});
    const timeout = timeouts[timeouts.length - 1] ?? 0;
    assert.ok(
      timeout > COMPUTER_USE_CDP_TIMEOUT_MS,
      `broker（${timeout}ms）必须长于主进程等一条 cdp 命令的 ${COMPUTER_USE_CDP_TIMEOUT_MS}ms`,
    );
  });

  test("navigate：url 去空白、走 sandbox-navigate，broker 等待给两次 guest 命令留余量", async () => {
    const { requestOf, timeouts } = setup();
    const request = await requestOf("sandbox_navigate", { url: "  example.com  " });
    assert.deepEqual(request, { action: "sandbox-navigate", url: "example.com" });
    const timeout = timeouts[timeouts.length - 1];
    // cdp-start 与 cdp-nav 都走浏览器命令那条线（70s），两跳都要容下
    assert.ok(
      (timeout ?? 0) >= COMPUTER_USE_CDP_TIMEOUT_MS * 2,
      `导航等待应覆盖 cdp-start + cdp-nav（各 ${COMPUTER_USE_CDP_TIMEOUT_MS}ms），实际 ${timeout}`,
    );
  });

  test("navigate：空 url 当场拒绝，不发请求", async () => {
    const { run, sent } = setup();
    await assert.rejects(run("sandbox_navigate", { url: "   " }), /url is required/);
    assert.equal(sent.length, 0);
  });

  test("observe：maxElements 取整下发；不给就省略（让桥用缺省值）", async () => {
    const { requestOf } = setup();
    assert.deepEqual(await requestOf("sandbox_observe", { maxElements: 42.7 }), {
      action: "sandbox-observe",
      maxElements: 43,
    });
    assert.deepEqual(await requestOf("sandbox_observe", {}), { action: "sandbox-observe" });
  });

  test("click：selector 必填，element 的人话随请求走（PR4 审批卡要这句话）", async () => {
    const { requestOf } = setup();
    assert.deepEqual(await requestOf("sandbox_click", { selector: "#submit", element: "Save button" }), {
      action: "sandbox-click",
      selector: "#submit",
      element: "Save button",
    });
    const { run, sent } = setup();
    await assert.rejects(run("sandbox_click", { element: "Save button" }), /selector is required/);
    assert.equal(sent.length, 0);
  });

  test("type：clear 缺省 true、submit 缺省 false；显式值原样下发", async () => {
    const { requestOf } = setup();
    assert.deepEqual(await requestOf("sandbox_type", { selector: "#q", text: "你好" }), {
      action: "sandbox-type",
      selector: "#q",
      text: "你好",
      submit: false,
      clear: true,
    });
    assert.deepEqual(await requestOf("sandbox_type", { selector: "#q", text: "x", submit: true, clear: false }), {
      action: "sandbox-type",
      selector: "#q",
      text: "x",
      submit: true,
      clear: false,
    });
  });

  test("type：text 不是字符串就拒绝（不把 undefined 变成 \"undefined\" 打进页面）", async () => {
    const { run } = setup();
    await assert.rejects(run("sandbox_type", { selector: "#q" }), /text is required/);
  });

  test("extract：selector 可选，不给就不带字段", async () => {
    const { requestOf } = setup();
    assert.deepEqual(await requestOf("sandbox_extract", {}), { action: "sandbox-extract" });
    assert.deepEqual(await requestOf("sandbox_extract", { selector: "article" }), {
      action: "sandbox-extract",
      selector: "article",
    });
  });

  test("wait：selector 与 ms 至少给一个；两个都给就都传下去", async () => {
    const { run, requestOf } = setup();
    await assert.rejects(run("sandbox_wait", {}), /Pass a selector, or ms/);
    assert.deepEqual(await requestOf("sandbox_wait", { selector: "#done", timeoutMs: 5000 }), {
      action: "sandbox-wait",
      selector: "#done",
      timeoutMs: 5000,
    });
    assert.deepEqual(await requestOf("sandbox_wait", { ms: 300 }), { action: "sandbox-wait", ms: 300 });
  });

  test("screenshot：正文与图片块都交给模型（几何用页面视图尺寸）", async () => {
    const { runWith } = setup();
    const shot: ComputerUseShot = {
      data: "anBlZw==",
      width: 1000,
      height: 600,
      nativeWidth: 1366,
      nativeHeight: 820,
    };
    const result = (await runWith("sandbox_screenshot", {}, {
      ok: true,
      receipt: {
        code: "page-shot",
        params: { url: "https://example.com", title: "x", width: 1000, height: 600, nativeWidth: 1366, nativeHeight: 820 },
      },
      shot,
    })) as {
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    assert.equal(result.content.length, 2);
    assert.equal(result.content[0]?.type, "text");
    assert.equal(result.content[1]?.type, "image");
    assert.equal(result.content[1]?.data, "anBlZw==");
    assert.equal(result.content[1]?.mimeType, "image/jpeg");
  });

  test("upload：selector + 宿主任路径原样下发（拷进映射目录是主进程的活）", async () => {
    const { requestOf } = setup();
    const file = "C:\\Users\\me\\Desktop\\report.pdf";
    assert.deepEqual(await requestOf("sandbox_upload", { selector: "input[file]", path: file }), {
      action: "sandbox-upload",
      selector: "input[file]",
      path: file,
    });
  });

  test("download：selector + 可选子目录名；等待比普通命令更长（guest 内要等文件落盘）", async () => {
    const { requestOf, timeouts } = setup();
    assert.deepEqual(await requestOf("sandbox_download", { selector: "#export", dir: "run1" }), {
      action: "sandbox-download",
      selector: "#export",
      dir: "run1",
    });
    const timeout = timeouts[timeouts.length - 1];
    assert.ok((timeout ?? 0) > COMPUTER_USE_CDP_TIMEOUT_MS, `下载要留出 20s 落盘等待，实际 ${timeout}`);
  });

  test("tabs：list / switch 的 op 与 index 下发；非法 op 当场拒绝", async () => {
    const { requestOf, run } = setup();
    assert.deepEqual(await requestOf("sandbox_tabs", {}), { action: "sandbox-tabs", op: "list" });
    assert.deepEqual(await requestOf("sandbox_tabs", { op: "switch", index: 2 }), {
      action: "sandbox-tabs",
      op: "switch",
      index: 2,
    });
    await assert.rejects(run("sandbox_tabs", { op: "close" }), /op must be/);
  });

  test("PR5：key / scroll / select / dialog / pdf 的参数映射与校验", async () => {
    const { requestOf, run } = setup();
    assert.deepEqual(await requestOf("sandbox_key", { key: "Control+A", repeat: 99 }), {
      action: "sandbox-key",
      key: "Control+A",
      repeat: 20,
    });
    assert.deepEqual(await requestOf("sandbox_scroll", { selector: "#list", deltaY: -300 }), {
      action: "sandbox-scroll",
      selector: "#list",
      deltaY: -300,
    });
    assert.deepEqual(await requestOf("sandbox_select", { selector: "#country", label: "China" }), {
      action: "sandbox-select",
      selector: "#country",
      label: "China",
    });
    assert.deepEqual(await requestOf("sandbox_dialog", { perform: "input", text: "yes" }), {
      action: "sandbox-dialog",
      perform: "input",
      text: "yes",
    });
    assert.deepEqual(await requestOf("sandbox_pdf", { fileName: "report" }), {
      action: "sandbox-pdf",
      fileName: "report",
    });
    await assert.rejects(run("sandbox_select", { selector: "#s" }), /value, label or index/);
    await assert.rejects(run("sandbox_pdf", { fileName: "../evil.pdf" }), /plain file name/);
    await assert.rejects(run("sandbox_dialog", { perform: "explode" }), /accept, dismiss, input or policy/);
  });

  test("失败回执翻成工具错误（pi 侧 throw），错误原话不吞", async () => {
    const { runWith } = setup(true, true, "zh");
    await assert.rejects(
      runWith("sandbox_click", { selector: "#gone" }, guestErr("选择器「#gone」没有匹配到元素")),
      /选择器「#gone」没有匹配到元素/,
    );
  });

  test("信号已 abort 时立刻放手（停止按钮不许失灵）", async () => {
    const { tools, sent } = setup();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      tools.get("sandbox_observe")!.execute("call", {} as never, controller.signal, undefined, undefined as never),
      /Stopped/,
    );
    assert.equal(sent.length, 0);
  });
});

describe("沙箱出网开关（allowNetwork）——设置→模型这条链的末端", () => {
  /** 拿到被拒绝的错误的原文（这里比的是**一个字的差异都不能有**，正则不够） */
  const rejection = async (pending: Promise<unknown>): Promise<string> => {
    try {
      await pending;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    assert.fail("应该被拒绝，实际成功了");
  };

  // guest 桥从 Chromium 错误页里抠出来的那几条原文（见 main/computer-use/cdp.test.ts 的夹具）
  const NET_ERROR =
    "页面没有加载：ERR_INTERNET_DISCONNECTED（沙箱可能没有出网、宿主机没联网，或这个地址不可达）。" +
    "确认方式：换一个一定能打开的地址试一次；如果所有站点都是这个错，那是网络的问题，不是这一页的问题。";

  test("关掉出网：十个描述末尾都拼上「这是设置不是网站」，并给出设置路径与恢复方式", () => {
    const { tools } = setup(false);
    for (const [name, tool] of tools) {
      assert.match(tool.description, /no outbound network/, name);
      // 设置里的实际位置是一级页签「电脑使用」，不是实验功能下面（2026-11-28 真机验收 P3）
      assert.match(tool.description, /Settings › Computer use/, name);
      assert.match(tool.description, /\"Allow network access\" is off/, name);
      assert.match(tool.description, /Do not retry the navigation/, name);
      // 描述的第一句仍是「这是哪个浏览器」：拼在末尾，不能打乱原有的开场
      assert.match(tool.description, /^Operates the sandbox's browser/, name);
    }
  });

  test("开着出网（缺省）：描述里没有那句噪音，与改动前逐字一致", () => {
    const { tools } = setup(true);
    for (const [name, tool] of tools) {
      assert.doesNotMatch(tool.description, /no outbound network/, name);
      assert.doesNotMatch(tool.description, /Allow network access/, name);
    }
  });

  test("关着但后端断不了网（L2b）：拼的是「断不了网」那句，不是「你没有出网」", () => {
    const { tools } = setup(false, false);
    for (const [name, tool] of tools) {
      assert.match(tool.description, /cannot block its network/, name);
      assert.doesNotMatch(tool.description, /no outbound network/, name);
      assert.match(tool.description, /^Operates the sandbox's browser/, name);
    }
  });

  test("关着但后端断不了网（L2b）+ 网络类错误：原话原样——不能把「可能没网」改成「确定没网」", async () => {
    const { runWith } = setup(false, false, "zh");
    assert.equal(
      await rejection(runWith("sandbox_navigate", { url: "example.com" }, guestErr(NET_ERROR))),
      zhWithFallback(NET_ERROR),
    );
  });

  test("关掉出网 + 网络类错误：补上确定句，并保留 guest 的原话（不吞码）", async () => {
    for (const code of ["ERR_INTERNET_DISCONNECTED", "ERR_NAME_NOT_RESOLVED", "ERR_CONNECTION_REFUSED"]) {
      const { runWith } = setup(false, true, "zh");
      const message = await rejection(
        runWith("sandbox_navigate", { url: "example.com" }, guestErr(`页面没有加载：${code}（原因不明）`)),
      );
      assert.match(message, new RegExp(code), code);
      assert.match(message, /不允许出网/, code);
      assert.match(message, /这是设置，不是网站的问题/, code);
      assert.match(message, /允许沙箱出网/, code);
    }
  });

  test("英文界面：关掉出网 + 网络类错误 → 英文结论，不含 CJK", async () => {
    const { runWith } = setup(false, true, "en");
    const message = await rejection(
      runWith("sandbox_navigate", { url: "example.com" }, guestErr("The page did not load: ERR_INTERNET_DISCONNECTED")),
    );
    assert.match(message, /ERR_INTERNET_DISCONNECTED/);
    assert.match(message, /Allow network access is off/);
    assert.doesNotMatch(message, /[一-鿿]/);
  });

  test("关掉出网 + 网络类错误的事件：确定句接在原话后面，且误导的「确认方式」整句被摘掉", async () => {
    const { runWith } = setup(false, true, "zh");
    const message = await rejection(runWith("sandbox_navigate", { url: "example.com" }, guestErr(NET_ERROR)));
    // 前半句（含错误码）与结尾那句像素工具的替代路径原样保留
    assert.ok(message.startsWith("页面没有加载：ERR_INTERNET_DISCONNECTED"), "错误码必须还在");
    assert.ok(message.length > NET_ERROR.length);
    // 「换一个一定能打开的地址试一次」与确定结论自相矛盾：它必须真的消失，而不是只在后面被撤回
    assert.doesNotMatch(message, /换一个一定能打开的地址试一次/);
    assert.match(message, /不要换地址、不要换站点/);
  });

  test("关掉出网 + 非网络类错误：一个字都不改（网站 500 / ERR_ABORTED 不是设置问题）", async () => {
    for (const original of [
      "选择器「#gone」没有匹配到元素",
      "页面没有加载：ERR_ABORTED（导航被中止）",
      "页面没有加载：ERR_HTTP_RESPONSE_CODE_FAILURE（状态码 500）",
    ]) {
      const { runWith } = setup(false, true, "zh");
      assert.equal(
        await rejection(runWith("sandbox_click", { selector: "#x" }, guestErr(original))),
        zhWithFallback(original),
      );
    }
  });

  test("开着出网 + 网络类错误：原话原样交给模型——断网可能是宿主机 / 网站，不是设置", async () => {
    const { runWith } = setup(true, true, "zh");
    assert.equal(
      await rejection(runWith("sandbox_navigate", { url: "example.com" }, guestErr(NET_ERROR))),
      zhWithFallback(NET_ERROR),
    );
  });
});

// ── 审计归属（details.computerUse 的 inputOrigin）───────────────────────────
//
// 沙箱浏览器里哪些算「写件」：真的改了页面或替人提交了东西的那几个——click / type /
// upload。只读件（observe / extract / screenshot / wait / tabs list）与导航不记：
// 每一条都记一遍只会把真动作淡出日志。
describe("sandbox_* 写件的审计归属（inputOrigin）", () => {
  test("click / type / upload：details.computerUse 带 action / args / inputOrigin", async () => {
    const { runWith } = setup();
    const click = await runWith("sandbox_click", { selector: "#submit" });
    const clickAudit = (click.details as { computerUse: { action: string; inputOrigin: string; args: Record<string, unknown> } })
      .computerUse;
    assert.equal(clickAudit.action, "sandbox-click");
    assert.equal(clickAudit.inputOrigin, "agent");
    assert.equal(clickAudit.args["selector"], "#submit");

    const typed = await runWith("sandbox_type", { selector: "#q", text: "orbita" });
    const typeAudit = (typed.details as { computerUse: { action: string; inputOrigin: string; args: Record<string, unknown> } })
      .computerUse;
    assert.equal(typeAudit.action, "sandbox-type");
    assert.equal(typeAudit.inputOrigin, "agent");
    // 正文不进 details：只留字符数（它会被写进会话 JSONL，登录页上这段就是密码）
    assert.equal(typeAudit.args["text"], undefined);
    assert.equal(typeAudit.args["textChars"], "orbita".length);
    assert.equal(typeAudit.args["selector"], "#q");
    // 整份 details 序列化后不许出现输入原文（它会随工具结果写进会话 JSONL）
    assert.equal(JSON.stringify(typed.details).includes("orbita"), false);

    const uploaded = await runWith("sandbox_upload", { selector: "input[file]", path: "C:\tmp\a.pdf" });
    const uploadAudit = (
      uploaded.details as { computerUse: { action: string; inputOrigin: string; args: Record<string, unknown> } }
    ).computerUse;
    assert.equal(uploadAudit.action, "sandbox-upload");
    assert.equal(uploadAudit.inputOrigin, "agent");
    assert.equal(uploadAudit.args["path"], "C:\tmp\a.pdf");
  });

  test("只读件与导航不加审计（details 仍是 undefined）", async () => {
    const { runWith } = setup();
    for (const [name, params] of [
      ["sandbox_observe", {}],
      ["sandbox_extract", {}],
      ["sandbox_navigate", { url: "https://example.com" }],
    ] as const) {
      const result = await runWith(name, params);
      assert.equal(result.details, undefined, name);
    }
  });
});

describe("sandbox_* 结构化失败透传", () => {
  test("dialog-pending 的 errorCode / recoverable / dialog 挂到 SandboxToolError 上", async () => {
    const { runWith } = setup();
    const pending = runWith("sandbox_tabs", { op: "switch", index: 0 }, {
      ok: false,
      reason: {
        code: "guest-error",
        detail:
          "This tab still has an open JavaScript dialog (alert). Handle it first with sandbox_dialog " +
          "(accept / dismiss / input), then retry; the current tab session is unchanged.",
      },
      errorCode: "dialog-pending",
      recoverable: true,
      dialog: { type: "alert", message: "ALERT-CANARY-1", handled: false },
    });
    await assert.rejects(pending, (cause: unknown) => {
      assert.ok(cause instanceof SandboxToolError);
      assert.equal(cause.errorCode, "dialog-pending");
      assert.equal(cause.recoverable, true);
      assert.deepEqual(cause.dialog, { type: "alert", message: "ALERT-CANARY-1", handled: false });
      assert.match(cause.message, /sandbox_dialog/);
      return true;
    });
  });
});

describe("PR6：sandbox_* 的 intent / expect", () => {
  test("navigate 与 type 把 intent / expect 带到请求上", async () => {
    const { requestOf } = setup();
    const navigate = await requestOf("sandbox_navigate", {
      url: "file:///C:/orbita-out/probe.html",
      intent: "打开探针页",
      expect: { kind: "url-contains", contains: "probe.html" },
    });
    assert.equal(navigate["intent"], "打开探针页");
    assert.deepEqual(navigate["expect"], { kind: "url-contains", contains: "probe.html" });

    const typed = await requestOf("sandbox_type", {
      selector: "#edit",
      text: "beta",
      expect: { kind: "value-equals", selector: "#edit", equals: "beta" },
    });
    assert.deepEqual(typed["expect"], { kind: "value-equals", selector: "#edit", equals: "beta" });
  });

  test("失败回执带 failureKind / nextRung 时，错误正文也带一行归类", async () => {
    const { runWith } = setup();
    await assert.rejects(
      runWith("sandbox_click", { selector: "#go" }, {
        ok: false,
        reason: { code: "guest-error", detail: "no such element: #go" },
        failureKind: "selector",
        nextRung: "observe",
      }),
      /failureKind=selector nextRung=observe/,
    );
  });
});

describe("PR6 收尾：intent 是「非秘密的动作描述」", () => {
  test("每个接受 intent 的 sandbox_* 工具，顶层描述与参数描述都写明严禁秘密", () => {
    const { tools } = setup();
    let count = 0;
    for (const tool of tools.values()) {
      const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties;
      if (properties === undefined || properties["intent"] === undefined) continue;
      count += 1;
      assert.match(
        tool.description,
        /intent describes only the goal of this action\. Never include passwords, tokens, one-time codes, typed values, or any other secret/,
        tool.name,
      );
      assert.match(
        tool.description,
        /use expect to check a value instead/,
        `${tool.name} 要给出核对值的替代路径`,
      );
      const intent = properties["intent"] as { description?: string };
      assert.match(intent.description ?? "", /Never include passwords, tokens, one-time codes/, tool.name);
    }
    assert.equal(count, 12, "sandbox_* 里接受 intent 的写工具数");
  });
});
