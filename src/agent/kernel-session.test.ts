import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, ProviderDoc } from "@earendil-works/pi-durable";
import type { AgentCommand, AgentEvent } from "../shared/agent-ipc.ts";
import type { KernelTurnResult } from "../shared/kernel.ts";
import { applyTranscriptProgress, createTranscriptState, selectTranscript } from "../shared/transcript-state.ts";
import type { TranscriptItem } from "../shared/transcript.ts";
import { IntentConfirmWaiter } from "./intent-confirm-wait.ts";
import { KernelPool, SessionHistoryDoc, SessionIndexDoc } from "./kernel.ts";
import { compactionSummary, contextUsage, KernelSessions, unansweredSinceCompaction } from "./kernel-session.ts";
import type { KernelTurnRuntime } from "./kernel-turn.ts";
import { book, user as bookUser } from "./legacy-book-fixture.ts";
import { McpHub } from "./mcp.ts";
import { isToolReply, RequestBroker, toolReplyResult } from "./request-broker.ts";
import { writtenByOtherSession } from "./web-artifacts.ts";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-kernel-session-"));
  dirs.push(dir);
  return dir;
}
const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
before(async () => {
  const agentDir = join(await tempDir(), "agent");
  await mkdir(agentDir, { recursive: true });
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
});
/** 每个用例开的库池：收尾时先关库再删目录——用例中途失败走不到它自己的 closeAll，Windows 上删开着的 .sqlite 报 EBUSY */
const pools: KernelPool[] = [];
after(async () => {
  if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
  await Promise.allSettled(pools.map((opened) => opened.closeAll()));
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const faux = fauxProvider({ models: [{ id: "tiny", contextWindow: 100_000, maxTokens: 1000 }] });
const models = createModels();
models.setProvider(faux.provider);
const MODEL = faux.getModel() as Model<Api>;

type Submit = Extract<AgentCommand, { type: "submit" }>;

function submit(cwd: string, overrides: Partial<Submit> = {}): Submit {
  return {
    type: "submit",
    sessionId: "s1",
    text: "go",
    cwd,
    workspaceId: null,
    provider: { id: "faux", api: "faux", baseUrl: "http://127.0.0.1:1", apiKey: "k" } as Submit["provider"],
    modelId: "tiny",
    thinkingLevel: "off",
    piSessionDir: join(cwd, ".pi"),
    attachmentsDir: join(cwd, ".att"),
    protectedPaths: [join(cwd, "sessions")],
    skillsDirs: [],
    mcpServers: {},
    ...overrides,
  };
}

interface Rig {
  sessions: KernelSessions;
  events: AgentEvent[];
  settled: { sessionId: string; result: KernelTurnResult }[];
  storages: Map<string, MemoryStorage> | null;
  pool: KernelPool;
  /** 等到某个事件出现（最多 5 秒） */
  until: (match: (event: AgentEvent) => boolean) => Promise<AgentEvent>;
  transcript: (sessionId?: string) => readonly TranscriptItem[];
  /** 工具请求通道（测试替主进程回执） */
  broker: RequestBroker;
}

/** storages = null：用真的 SQLite 文件（崩溃后重开的测试要它：MemoryStorage 随 Harness 一起关掉） */
async function rig(onEvent?: (event: AgentEvent, rig: Rig) => void, storages: Map<string, MemoryStorage> | null = new Map(), libraryDir?: string): Promise<Rig> {
  const dir = libraryDir ?? (await tempDir());
  const events: AgentEvent[] = [];
  const settled: Rig["settled"] = [];
  const waiters: { match: (event: AgentEvent) => boolean; resolve: (event: AgentEvent) => void }[] = [];
  let self: Rig | null = null;
  const send = (event: AgentEvent): void => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.match(event)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
    if (self !== null) onEvent?.(event, self);
  };
  const runtime: KernelTurnRuntime = {
    broker: new RequestBroker((event) => {
      send(event as AgentEvent);
      const request = event as { type: string; requestId: string };
      // 记忆召回：空命中（主进程那头没有记忆服务）
      if (request.type === "memoryRecallRequest") queueMicrotask(() => runtime.broker.resolve(request.requestId, { ok: true, hits: [] }));
    }),
    mcpHub: new McpHub(),
    send,
    resolveShellPath: () => undefined,
  };
  const pool = new KernelPool({
    dir,
    models: () => models,
    registerProvider: () => MODEL,
    ...(storages === null
      ? {}
      : {
          openStorage: async (file: string) => {
            let storage = storages.get(file);
            if (storage === undefined) {
              storage = new MemoryStorage();
              storages.set(file, storage);
            }
            return storage;
          },
        }),
  });
  pools.push(pool);
  const sessions = new KernelSessions({
    pool,
    runtime,
    intentConfirm: new IntentConfirmWaiter(send),
    settled: (sessionId, result) => settled.push({ sessionId, result }),
    resolveModel: async () => MODEL,
  });
  self = {
    sessions,
    events,
    settled,
    storages,
    pool,
    broker: runtime.broker,
    until: (match) => {
      const found = events.find(match);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for an event")), 5000);
        waiters.push({
          match,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    },
    transcript: (sessionId = "s1") => {
      let state = createTranscriptState({
        id: sessionId,
        cwd: "/",
        createdAt: 0,
        updatedAt: 0,
        phase: "idle",
        model: { provider: "faux", id: "tiny" },
        thinkingLevel: "off",
        attached: true,
        locked: false,
        revision: 0,
        transcript: [],
        queuedSteer: [],
        queuedSteerCount: 0,
      });
      for (const event of events) if (event.type === "progress" && event.sessionId === sessionId) state = applyTranscriptProgress(state, event.progress);
      return selectTranscript(state);
    },
  };
  return self;
}

/** 工具请求的回执（主进程那头）：channelSendRequest 回 ok */
function runtimeReply(r: Rig, requestId: string): void {
  r.broker.resolve(requestId, toolReplyResult({ type: "channelSendResult", requestId, ok: true, messageId: "m1" }));
}

const idle = (sessionId = "s1") => (event: AgentEvent) => event.type === "phase" && event.sessionId === sessionId && event.phase === "idle";
const phases = (events: readonly AgentEvent[]): string[] => events.flatMap((event) => (event.type === "phase" ? [event.phase] : []));

describe("KernelSessions：工具禁区（会话账本、新内核的库目录、自动化记录）在新内核里同样拦", () => {
  it("bash 删库文件、edit 库目录里的文件：都被闸门拒（模型拿到拒绝语），文件原样；工作台照常可写", async () => {
    const cwd = await tempDir();
    const data = join(cwd, "data");
    const durable = join(data, "durable");
    await mkdir(durable, { recursive: true });
    await mkdir(join(data, "workbenches", "w1"), { recursive: true });
    await writeFile(join(durable, "lib.sqlite"), "LIB");
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", { command: `rm -f "${join(durable, "lib.sqlite")}"` }),
          fauxToolCall("edit", { path: join(durable, "lib.sqlite"), edits: [{ oldText: "LIB", newText: "X" }] }),
          fauxToolCall("write", { path: join(data, "workbenches", "w1", "ok.txt"), content: "ok" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("好"),
    ]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { protectedPaths: [join(data, "sessions"), join(data, "pi-sessions"), durable] }));
    await r.until(idle());
    const tools = r.transcript().filter((item) => item.role === "tool");
    assert.deepEqual(
      tools.map((item) => (item.role === "tool" ? item.status : "")),
      ["error", "error", "complete"],
    );
    assert.equal(await readFile(join(durable, "lib.sqlite"), "utf8"), "LIB");
    assert.equal(await readFile(join(data, "workbenches", "w1", "ok.txt"), "utf8"), "ok");
  });
});

/**
 * 主进程的回执经 kernel-runtime.ts 同一条路（isToolReply → toolReplyResult → broker.resolve）送到在途的工具调用。
 * 回执类型漏进白名单（request-broker.ts 的 TOOL_REPLY_TYPES）时这里等满超时变红，不是只验工具注册了。
 */
function replyLikeKernelRuntime(r: Rig, reply: AgentCommand): void {
  assert.ok(isToolReply(reply), `${reply.type} 不在回执白名单里：kernel 会把它静默丢掉`);
  r.broker.resolve(reply.requestId, toolReplyResult(reply));
}

describe("KernelSessions：main 分叉后新长的工具，主进程回执送得到在途调用", () => {
  it("LaTeX（compile_latex / latex_packages）、Office（read_office）、Word 导出（export_docx）：回执的错误原文到了工具结果里", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("compile_latex", {}),
          fauxToolCall("latex_packages", { missing: ["ctexart.cls"] }),
          fauxToolCall("read_office", { path: "a.xlsx" }),
          fauxToolCall("export_docx", { source: "a.md", out: "a.docx" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("好"),
    ]);
    const r = await rig((event, self) => {
      const reply = (type: AgentCommand["type"], extra: Record<string, unknown>): void => {
        setTimeout(() => replyLikeKernelRuntime(self, { type, requestId: (event as { requestId: string }).requestId, ok: false, ...extra } as AgentCommand), 10);
      };
      if (event.type === "latexRequest") reply("latexResult", { error: "MARK-latex" });
      if (event.type === "latexPackageRequest") reply("latexPackageResult", { error: "MARK-latex-package" });
      if (event.type === "officeRequest") reply("officeResult", { error: "MARK-office" });
      if (event.type === "docxExportRequest") reply("docxExportResult", { code: "pandoc-failed", error: "MARK-docx-export", warnings: [] });
    });
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    const tools = r.transcript().filter((item) => item.role === "tool");
    const text = JSON.stringify(tools.map((item) => (item.role === "tool" ? item.content : null)));
    for (const mark of ["MARK-latex", "MARK-latex-package", "MARK-office", "MARK-docx-export"]) assert.ok(text.includes(mark), `${mark} 没到工具结果：${text.slice(0, 400)}`);
  });
});

describe("KernelSessions：子智能体工具（编排形态的主智能体）", () => {
  it("带 subAgentTools：list_sub_agents 的回执送到在途调用", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("list_sub_agents", {}), { stopReason: "toolUse" }), fauxAssistantMessage("好")]);
    const r = await rig((event, self) => {
      if (event.type === "subAgentRequest") setTimeout(() => replyLikeKernelRuntime(self, { type: "subAgentResult", requestId: event.requestId, ok: true, text: "MARK-sub-agents" }), 10);
    });
    await r.sessions.handle("s1", submit(cwd, { subAgentTools: true }));
    await r.until(idle());
    const text = JSON.stringify(r.transcript().filter((item) => item.role === "tool").map((item) => (item.role === "tool" ? item.content : null)));
    assert.ok(text.includes("MARK-sub-agents"), text.slice(0, 300));
  });
});

describe("KernelSessions：电脑使用（实验开关 + Windows）", () => {
  it("每轮预算跨这一轮的全部调用计数：第 61 次起被软限拒，第 91 次触到硬限——这次调用的结果是硬限说明，然后这一轮像点了「停止」一样停下；回执送得到在途调用", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      // 一批工具调用是先按序全部过闸、再执行（pi 的节奏，ToolRounds 复刻）：所以分两批，第二批里第 61–90 次软限、第 91 次硬限
      fauxAssistantMessage(Array.from({ length: 60 }, () => fauxToolCall("computer_screenshot", {})), { stopReason: "toolUse" }),
      fauxAssistantMessage(Array.from({ length: 31 }, () => fauxToolCall("computer_screenshot", {})), { stopReason: "toolUse" }),
      fauxAssistantMessage("ANSWER-AFTER-LIMIT"),
    ]);
    const r = await rig((event, self) => {
      if (event.type === "computerUseRequest") replyLikeKernelRuntime(self, { type: "computerUseResult", requestId: event.requestId, ok: false, error: "MARK-computer" });
    });
    const computerUse = { enabled: true, platformSupported: true, allowNetwork: true, networkControlled: true, uiLanguage: "en" as const };
    await r.sessions.handle("s1", submit(cwd, { computerUse }));
    await r.until(idle());
    const items = r.transcript();
    const results = items.flatMap((item) => (item.role === "tool" ? [JSON.stringify(item.content)] : []));
    assert.equal(results.filter((text) => text.includes("MARK-computer")).length, 60, "前 60 次都送到了主进程、回执到了工具结果");
    assert.ok(results.some((text) => text.includes("used up its 60-action budget")), "第 61 次起软限拒");
    // 第 91 次：与旧内核一样，这次调用的结果是硬限那句说明（闸门先让它以「被拒」落定，再停这一轮）
    assert.equal(results.length, 91);
    assert.match(results.at(-1) ?? "", /hard limit of 90 actions/);
    assert.ok(!JSON.stringify(items).includes("ANSWER-AFTER-LIMIT"), "硬限停下这一轮：模型不再接着回答");
  });
});

describe("KernelSessions：通道工具带上此刻用户的语言", () => {
  it("用户用中文说话：delegate 的请求带 replyLang zh（子会话据此写可见文字与汇报，旧内核读 session.messages 算的同一个值）", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("delegate", { title: "调研", task: "去查一下" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("好"),
    ]);
    const langs: unknown[] = [];
    const r = await rig((event, self) => {
      if (event.type === "delegateRequest") {
        langs.push(event.replyLang);
        setTimeout(() => replyLikeKernelRuntime(self, { type: "delegateResult", requestId: event.requestId, ok: false, error: "x" }), 10);
      }
    });
    await r.sessions.handle("s1", submit(cwd, { text: "帮我派一个子会话去查一下这个问题的来龙去脉" }));
    await r.until(idle());
    assert.deepEqual(langs, ["zh"]);
  });
});

describe("KernelSessions：轮尾文件账与旁路产物（与 main 的 reportFileTurn 同一份逻辑）", () => {
  it("bash 写出的网页与音频进 webArtifacts / mediaArtifacts；write 写的进文件账、不重复算旁路产物", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", { command: "mkdir -p site && printf '<html><body>hi</body></html>' > site/page.html && printf 'ID3xxxx' > site/clip.mp3" }),
          fauxToolCall("write", { path: "notes.html", content: "<html></html>" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("好"),
    ]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    const turn = await r.until((event) => event.type === "fileTurn");
    assert.ok(turn.type === "fileTurn");
    assert.deepEqual(turn.changes.map((change) => change.path), [join(cwd, "notes.html")]);
    assert.deepEqual(turn.webArtifacts, [join(cwd, "site", "page.html")]);
    assert.deepEqual(turn.mediaArtifacts?.map((media) => media.path), [join(cwd, "site", "clip.mp3")]);
    // 文件账落盘时记了「s1 写了 notes.html」：别的会话轮尾扫到它不当自己的网页产物（TurnFileTracker 的 onWrite）
    assert.equal(writtenByOtherSession("s2", join(cwd, "notes.html"), 0), true);
    assert.equal(writtenByOtherSession("s1", join(cwd, "notes.html"), 0), false);
  });

  it("这一轮没跑过脚本类工具：不扫旁路（write 写的网页只在文件账里）", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path: "a.html", content: "<html></html>" }), { stopReason: "toolUse" }), fauxAssistantMessage("好")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    const turn = await r.until((event) => event.type === "fileTurn");
    assert.ok(turn.type === "fileTurn" && turn.webArtifacts === undefined && turn.mediaArtifacts === undefined);
  });
});

describe("KernelSessions：附图编号", () => {
  it("带图的一句：发给模型的正文后跟「附图按顺序」那一行（与旧内核同一个 composePromptText）", async () => {
    const cwd = await tempDir();
    const sent: string[] = [];
    faux.setResponses([
      (context: { messages: readonly { role: string; content: unknown }[] }) => {
        sent.push(JSON.stringify(context.messages.filter((message) => message.role === "user").at(-1)?.content ?? ""));
        return fauxAssistantMessage("好");
      },
    ]);
    const r = await rig();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    await r.sessions.handle("s1", submit(cwd, { text: "[图 1] 是啥", images: [{ type: "image", data: png, mimeType: "image/png" }] }));
    await r.until(idle());
    assert.ok(sent[0]?.includes("附图按顺序：图 1"), sent[0]);
  });
});

describe("KernelSessions：工具结果在界面上的文字", () => {
  it("bash 非零退出：界面与会话记录里没有 <harness> 标签，退出码是一行正文（模型那份不改）", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi; exit 3" }), { stopReason: "toolUse" }), fauxAssistantMessage("好")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    const tool = r.transcript().find((item) => item.role === "tool");
    assert.ok(tool !== undefined && tool.role === "tool");
    const text = tool.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    assert.doesNotMatch(text, /<harness>|\[error\]/);
    assert.match(text, /hi/);
    assert.match(text, /exited with code 3/);
  });

  /** 跑一条 bash，拿下一次请求里模型看到的那条工具结果文字 */
  const modelSees = async (command: string): Promise<string> => {
    const cwd = await tempDir();
    const seen: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
      (context) => {
        const last = context.messages.findLast((message) => message.role === "toolResult");
        seen.push(last === undefined || last.role !== "toolResult" ? "" : last.content.map((block) => (block.type === "text" ? block.text : "")).join(""));
        return fauxAssistantMessage("好");
      },
    ]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    return seen[0] ?? "";
  };

  it("bash 输出超过 2000 行：保留最后 2000 行，提示与旧内核同一句、数字是真实总量，带完整输出的文件", async () => {
    const text = await modelSees("seq 1 200000");
    const expected = Array.from({ length: 2000 }, (_, index) => String(198001 + index)).join("\n");
    assert.ok(text.startsWith(`${expected}\n\n[Showing lines 198001-200000 of 200000. Full output: `), text.slice(-300));
    const path = /Full output: (.+)\]$/.exec(text)?.[1] ?? "";
    assert.equal((await readFile(path, "utf8")).split("\n").length, 200001);
  });

  it("bash 输出超过 50KB（行数没超）：按字节截，提示带 (50.0KB limit)", async () => {
    const text = await modelSees("for i in $(seq 1 1000); do printf '%099d\\n' $i; done");
    const lines = text.split("\n");
    assert.equal(lines[0], String(489).padStart(99, "0"));
    assert.match(text, /\n\n\[Showing lines 489-1000 of 1000 \(50\.0KB limit\)\. Full output: [^\]]+\]$/);
  });

  it("bash 没有输出、非零退出：与旧内核一样是 (no output) 再接退出码", async () => {
    assert.equal(await modelSees("exit 1"), "(no output)\n\nCommand exited with code 1");
  });
});

describe("KernelSessions：一轮的事件与旧内核同形", () => {
  it("回显 → phase turn → 流式回答（思考、文字）→ 工具开始 / 结束 → 最终回答 → stats 落盘 → idle，转录归约出与旧内核同样的四条", async () => {
    const cwd = await tempDir();
    await writeFile(join(cwd, "note.txt"), "hello\n");
    faux.setResponses([
      fauxAssistantMessage([fauxThinking("想一想"), fauxText("我先读一下"), fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("读到了 hello"),
    ]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { text: "读 note" }));
    await r.until(idle());
    const items = r.transcript();
    assert.deepEqual(
      items.map((item) => `${item.role}:${"status" in item ? item.status : ""}`),
      ["user:", "assistant:complete", "tool:complete", "assistant:complete"],
    );
    const first = items[1] as Extract<TranscriptItem, { role: "assistant" }>;
    assert.deepEqual(
      first.content.map((block) => block.type),
      ["thinking", "text", "toolCall"],
    );
    assert.match(JSON.stringify(items[2]), /hello/);
    // 相位：turn 在前、idle 收尾，中间没有别的 idle
    assert.deepEqual(phases(r.events), ["turn", "idle"]);
    // 开轮时推了思考档真值、created（新会话记 durable 引用）、落盘的 stats
    assert.ok(r.events.some((event) => event.type === "thinking"));
    assert.ok(r.events.some((event) => event.type === "created" && event.piSessionFile === "durable:s1"));
    const lastStats = [...r.events].reverse().find((event) => event.type === "stats");
    assert.ok(lastStats !== undefined && lastStats.type === "stats" && lastStats.persist === true && lastStats.stats.tokens.total > 0);
    // 用量：两次回答的 usage 加总（faux 每次回答带 usage），与 pi.usage 同一份
    const totals = (lastStats as Extract<AgentEvent, { type: "stats" }>).stats.tokens;
    assert.equal(totals.total, totals.input + totals.output + totals.cacheRead + totals.cacheWrite);
    // 落定先于 idle 报给主进程
    assert.equal(r.settled.length, 1);
    assert.equal(r.settled[0]?.result.ok, true);
  });

  it("轮尾落盘的上下文占用与重读整份上下文算出的相同：正常答完（取最后那条回答）、停在工具中途（回答后面还有工具结果，照读）", async () => {
    const cwd = await tempDir();
    const finalUsage = async (r: Rig, sessionId: string) => {
      const lastStats = [...r.events].reverse().find((event) => event.type === "stats" && event.sessionId === sessionId && event.persist === true);
      assert.ok(lastStats?.type === "stats");
      const libraryHarness = (await r.pool.library(`${sessionId}.sqlite`)).harness;
      const index = (await libraryHarness.snapshot(SessionIndexDoc, BACKGROUND_CONTEXT))?.sessions[sessionId];
      const conversation = await libraryHarness.conversation(index as never, BACKGROUND_CONTEXT);
      const read = await conversation?.context(BACKGROUND_CONTEXT);
      assert.ok(read !== undefined);
      return { reported: lastStats.stats.contextUsage, fromFullRead: contextUsage(read.messages, unansweredSinceCompaction(read), 100_000) };
    };
    faux.setResponses([fauxAssistantMessage("答完"), fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 3" }), { stopReason: "toolUse" })]);
    const r = await rig();
    await r.sessions.handle("done", submit(cwd, { sessionId: "done", text: "一句" }));
    await r.until(idle("done"));
    const done = await finalUsage(r, "done");
    assert.deepEqual(done.reported, done.fromFullRead);
    void r.sessions.handle("tool", submit(cwd, { sessionId: "tool", text: "跑" }));
    await r.until((event) => event.type === "progress" && event.sessionId === "tool" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.sessions.handle("tool", { type: "abort", sessionId: "tool" });
    await r.until(idle("tool"));
    const stopped = await finalUsage(r, "tool");
    assert.deepEqual(stopped.reported, stopped.fromFullRead);
    assert.ok(stopped.reported !== null && done.reported !== null && stopped.reported.tokens !== done.reported.tokens);
  });

  it("起标题与旧内核同一个门：这一轮还在开（分支会话的第一句，主进程发送即发标题命令）就跳过；开好、还在跑才生成", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      fauxAssistantMessage("第一轮答"),
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return fauxAssistantMessage("答");
      },
    ]);
    // 标题调用走 pi-ai 的全局注册表（这里的假模型不在里面）：数「[title] 生成失败」的日志就是数尝试了几次
    const attempts: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      if (String(args[0]).startsWith("[title]")) attempts.push(String(args[0]));
      else original(...args);
    };
    try {
      const r = await rig();
      // 先跑完一轮：这条会话的账（note）已经在了——分支会话、续聊的会话都是这样，只差「这一轮开好没有」
      await r.sessions.handle("t1", submit(cwd, { sessionId: "t1", text: "第一句" }));
      await r.until(idle("t1"));
      const turnsBefore = r.events.filter((event) => event.type === "phase" && event.phase === "turn").length;
      void r.sessions.handle("t1", submit(cwd, { sessionId: "t1", text: "第二句" }));
      // 还在开（slot 有了、opened 还没有）：跳过
      await r.sessions.handle("t1", { type: "generateTitle", sessionId: "t1", text: "第一句" });
      await r.until((event) => event.type === "phase" && event.phase === "turn" && r.events.filter((each) => each.type === "phase" && each.phase === "turn").length > turnsBefore);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(attempts.length, 0, "开好之前不生成");
      // 开好了、还在跑：生成（这里因假模型不在全局注册表里失败，失败也是一次尝试）
      await r.sessions.handle("t1", { type: "generateTitle", sessionId: "t1", text: "第一句" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(attempts.length, 1, "开好之后生成了一次");
      await r.until((event) => idle("t1")(event) && r.events.filter(idle("t1")).length >= 2);
    } finally {
      console.error = original;
    }
  });

  it("bash 的实时输出经 onUpdate 上界面（tool item_updated 带部分输出），终态是完整输出", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "echo one; sleep 0.3; echo two" }), { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    const updates = r.events.filter((event) => event.type === "progress" && event.progress.type === "item_updated" && event.progress.item.role === "tool");
    assert.ok(updates.length > 0, "流式输出至少一帧");
    const outputs = updates.map((event) => (event.type === "progress" && "item" in event.progress ? JSON.stringify(event.progress.item.content) : ""));
    assert.ok(outputs.some((output) => output.includes("one") && !output.includes("two")), "two 出来之前界面上已经有 one");
    assert.match(JSON.stringify(r.transcript().find((item) => item.role === "tool")), /one[\s\S]*two/);
  });
});

describe("KernelSessions：停止 / 抢跑 / 切档 / 插话", () => {
  it("回合级失败：模型回不可重试的错误（400）——挂到这句话下面报一次 failed（turn），不重试，然后 idle", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "API error (400): Model is not available" })]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    const failures = r.events.filter((event) => event.type === "failed" && event.sessionId === "s1");
    assert.equal(failures.length, 1);
    const failure = failures[0];
    assert.ok(failure?.type === "failed" && failure.turn === true && /Model is not available/.test(failure.message));
    assert.ok(!r.events.some((event) => event.type === "retry" && event.status !== null), "400 不进重试");
    assert.equal(r.settled[0]?.result.ok === true && r.settled[0].result.status, "unanswered");
  });

  it("403 带 server_error 的错误体（OpenCode 的形状）走新运行时的重试循环也不重试：只请求一次；同形的 503 会重试", async () => {
    const forbidden = 'OpenAI API error (403): {"type":"server_error","message":"Upstream request failed: Model access is disabled"}';
    let calls = 0;
    faux.setResponses([
      () => {
        calls++;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: forbidden });
      },
      () => {
        calls++;
        return fauxAssistantMessage("不该走到这里");
      },
    ]);
    const cwd = await tempDir();
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd));
    await r.until(idle());
    assert.equal(calls, 1, "403 只请求一次");
    assert.ok(!r.events.some((event) => event.type === "retry" && event.status !== null), "403 不进重试");
    assert.ok(r.events.some((event) => event.type === "failed" && event.sessionId === "s1" && /Model access is disabled/.test(event.message)));

    // 对照：同一个错误体换成 503，重试一次后答出来——证明上面的「不重试」是判定拦下的，不是循环没开
    let retried = 0;
    faux.setResponses([
      () => {
        retried++;
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: forbidden.replace("(403)", "(503)") });
      },
      () => {
        retried++;
        return fauxAssistantMessage("重试后答出");
      },
    ]);
    const cwd2 = await tempDir();
    const r2 = await rig();
    await r2.sessions.handle("s2", submit(cwd2, { sessionId: "s2" }));
    await r2.until(idle("s2"));
    assert.equal(retried, 2, "503 重试了一次");
  });

  it("停止正在跑的 bash：这一轮停下、子进程被杀干净、立刻能再发", async () => {
    const cwd = await tempDir();
    // 子进程每 50ms 往 beat.txt 记一笔：停止后文件不再长 = 子进程被杀了。两个平台都能验（Windows 上没有 ps，
    // 且 Git Bash 下 pwd / 进程命令行都不是 node 认的写法）；node 路径换成正斜杠，bash 双引号里不吃反斜杠
    const node = process.execPath.replace(/\\/g, "/");
    const beat = join(cwd, "beat.txt");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: `"${node}" -e "setInterval(() => require('fs').appendFileSync('beat.txt', '.'), 50)"` }), { stopReason: "toolUse" }),
      fauxAssistantMessage("again"),
    ]);
    const r = await rig();
    void r.sessions.handle("s1", submit(cwd));
    await r.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    for (let waited = 0; waited < 5000; waited += 50) {
      if ((await readFile(beat, "utf8").catch(() => "")).length >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await r.sessions.handle("s1", { type: "abort", sessionId: "s1" });
    await r.until(idle());
    const tool = r.transcript().find((item) => item.role === "tool");
    assert.match(JSON.stringify(tool), /Operation aborted|aborted/);
    // 被我们自己停下的轮不报回合级失败（那不是模型错误；报出去 renderer 会把已发出的话放回输入框）
    assert.ok(!r.events.some((event) => event.type === "failed" && event.turn === true), "停止不报回合级失败");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopped = (await readFile(beat, "utf8")).length;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(stopped >= 3, "子进程跑起来过");
    assert.equal((await readFile(beat, "utf8")).length, stopped, "停止之后子进程不再写（已被杀）");
    // 停完立刻能再发
    const before = r.events.length;
    await r.sessions.handle("s1", submit(cwd, { text: "再来" }));
    await r.until((event) => r.events.indexOf(event) >= before && idle()(event));
    assert.equal(r.transcript().at(-1)?.role, "assistant");
  });

  it("立即发送（interrupt）：旧轮停下但不发 idle，新的一句紧接着跑，历史形状正确", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }), fauxAssistantMessage("新的一句答完")]);
    const r = await rig();
    void r.sessions.handle("s1", submit(cwd, { text: "慢的" }));
    await r.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    void r.sessions.handle("s1", { ...submit(cwd, { text: "立刻这个" }), type: "interrupt" });
    await r.until(idle());
    assert.deepEqual(phases(r.events), ["turn", "turn", "idle"], "中间没有 idle");
    const items = r.transcript();
    assert.deepEqual(
      items.map((item) => item.role),
      ["user", "assistant", "tool", "user", "assistant"],
    );
  });

  it("父→子插话（steer）：放在当前工具轮之后、同一轮里答；与用户排队无关；空闲时插话退回主进程（没有退回通道时回失败语）", async () => {
    const cwd = await tempDir();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.4; echo tool-done" }), { stopReason: "toolUse" }),
      async (context) => {
        await held;
        const texts = JSON.stringify(context.messages);
        return fauxAssistantMessage(texts.includes("STEER: 用 pnpm") ? "收到插话" : "没看到插话");
      },
    ]);
    const r = await rig();
    void r.sessions.handle("s1", submit(cwd));
    await r.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.sessions.handle("s1", { type: "steer", sessionId: "s1", text: "STEER: 用 pnpm", delivery: "steer" });
    release();
    await r.until(idle());
    const items = r.transcript();
    assert.deepEqual(
      items.map((item) => item.role),
      ["user", "assistant", "tool", "user", "assistant"],
      "插话显形在工具结果之后",
    );
    assert.match(JSON.stringify(items.at(-1)), /收到插话/);
    assert.deepEqual(phases(r.events), ["turn", "idle"], "插话没有另开一轮");
    // 空闲时插话：没有退回通道（第三步的形状）回旧内核同一句失败语
    await r.sessions.handle("s1", { type: "steer", sessionId: "s1", text: "late", delivery: "steer" });
    assert.ok(r.events.some((event) => event.type === "failed" && /steer 到达时这一轮已结束/.test(event.message)));
    // 有退回通道：原文退回主进程（由它开一轮），不报失败
    const bounced: string[] = [];
    const withBounce = new KernelSessions({ pool: r.pool, runtime: { broker: new RequestBroker(() => undefined), mcpHub: new McpHub(), send: () => undefined, resolveShellPath: () => undefined }, intentConfirm: new IntentConfirmWaiter(() => undefined), settled: () => undefined, resolveModel: async () => MODEL, bounceSteer: (sessionId, text, delivery) => bounced.push(`${sessionId}:${delivery}:${text}`) });
    await withBounce.handle("s1", { type: "steer", sessionId: "s1", text: "late", delivery: "followUp" });
    assert.deepEqual(bounced, ["s1:followUp:late"]);
  });
});

describe("KernelSessions：压缩、崩溃后的继续", () => {
  it("手动压缩独占一轮：phase compaction → 界碑 → idle", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage("第一轮答"), fauxAssistantMessage("第二轮答"), fauxAssistantMessage("## Goal\n摘要正文")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { text: "一" }));
    await r.until(idle());
    await r.sessions.handle("s1", submit(cwd, { text: "二" }));
    await r.until((event) => r.events.filter(idle()).length >= 2 && idle()(event));
    await r.sessions.handle("s1", { ...submit(cwd), type: "compact" } as Extract<AgentCommand, { type: "compact" }>);
    await r.until((event) => r.events.filter(idle()).length >= 3 && idle()(event));
    assert.deepEqual(phases(r.events).slice(-2), ["compaction", "idle"]);
    const record = await r.until((event) => event.type === "compaction");
    assert.ok(record.type === "compaction" && /摘要正文/.test(record.record.summary));
    // 界碑带「压缩后」的估算（旧内核的 estimatedTokensAfter）：界碑上与旧内核一样显示「压缩前 → 压缩后」
    assert.ok(record.type === "compaction" && typeof record.record.tokensAfter === "number" && record.record.tokensAfter > 0);
    assert.ok(!r.events.some((event) => event.type === "failed"));
  });

  it("手动压缩之后：底栏上下文占用到下一次回答前是未知；界碑 tokensAfter 与旧内核同口径（摘要 + 保留的消息，不含系统提示与工具声明）", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage("第一轮答"), fauxAssistantMessage("第二轮答"), fauxAssistantMessage("## Goal\n摘要正文"), fauxAssistantMessage("第三轮答")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { text: "一" }));
    await r.until(idle());
    await r.sessions.handle("s1", submit(cwd, { text: "二" }));
    await r.until((event) => r.events.filter(idle()).length >= 2 && idle()(event));
    await r.sessions.handle("s1", { ...submit(cwd), type: "compact" } as Extract<AgentCommand, { type: "compact" }>);
    const record = await r.until((event) => event.type === "compaction");
    await r.until((event) => event.type === "stats" && event.persist === true && r.events.indexOf(event) > r.events.indexOf(record));
    const afterCompaction = r.events.filter((event) => event.type === "stats" && event.persist === true && r.events.indexOf(event) > r.events.indexOf(record)).at(-1);
    assert.ok(afterCompaction?.type === "stats");
    assert.deepEqual(afterCompaction.stats.contextUsage, { tokens: null, contextWindow: afterCompaction.stats.contextUsage?.contextWindow, percent: null });
    // 系统提示 + 工具声明有上万 token；旧内核的 estimatedTokensAfter 只数压缩后的消息（pi 0.84.3 buildSessionContext 不含系统消息）
    assert.ok(record.type === "compaction" && typeof record.record.tokensAfter === "number" && record.record.tokensAfter < 200, String(record.type === "compaction" ? record.record.tokensAfter : ""));
    await r.sessions.handle("s1", submit(cwd, { text: "三" }));
    await r.until((event) => r.events.filter(idle()).length >= 4 && idle()(event));
    const next = r.events.filter((event) => event.type === "stats" && event.persist === true).at(-1);
    assert.ok(next?.type === "stats" && typeof next.stats.contextUsage?.tokens === "number", JSON.stringify(next));
  });

  /** 旧本子：8 轮长历史（够切出一段压缩），每次回答的真实用量都是 used；接着发一句，看有没有先压缩 */
  const firstTurnAfterMigration = async (used: number): Promise<string[]> => {
    const cwd = await tempDir();
    const usage = { input: used, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: used, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const legacy = join(cwd, "old.jsonl");
    await writeFile(
      legacy,
      book(
        Array.from({ length: 8 }, (_, turn) => [
          bookUser(`u${turn}`, `第 ${turn} 轮`.padEnd(20_000, "史")),
          { type: "message", id: `a${turn}`, message: { role: "assistant", content: [{ type: "text", text: "答" }], api: "faux", provider: "faux", model: "tiny", usage, stopReason: "stop", timestamp: 2 } },
        ]).flat(),
      ),
    );
    faux.setResponses([fauxAssistantMessage("## Goal\n摘要"), fauxAssistantMessage("接着答"), fauxAssistantMessage("接着答")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { text: "接着聊", piSessionFile: legacy }));
    await r.until(idle());
    return phases(r.events);
  };

  it("迁移来的旧会话：第一句之前的压缩判断与旧内核同口径（旧本子最后一次回答的真实用量），系统提示与工具声明不再多算一遍", async () => {
    // 窗口 100k、保留 20% → 线在 80k。旧本子最后一次回答实际用了 79k（含当时的系统提示与工具声明）：旧内核发送前只看这个数，不压；
    // 以前新内核在它上面再加一遍这一轮要写的系统提示 + 工具声明（约 2 万），过线先压
    assert.ok(!(await firstTurnAfterMigration(79_000)).includes("compaction"));
    // 真过线（81k）：旧内核发送前也会压，这里照样压
    assert.ok((await firstTurnAfterMigration(81_000)).includes("compaction"));
  });

  it("这个判断只对「迁来、还没在新内核里答过」生效：迁来后答过一轮、以及新内核里原生的会话，下一句照常按（实测用量 + 系统条目）判", async () => {
    // 迁来的历史本身就有约 9 万 token（8 × 4 万字），旧本子记的用量是 79k（不到 80k 的线）：第一句不压；
    // 这一轮的回答由新内核实测（假模型按真实提示长度算用量，> 80k），下一句之前照常压
    const cwd = await tempDir();
    const usage = { input: 79_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 79_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const legacy = join(cwd, "old.jsonl");
    await writeFile(
      legacy,
      book(
        Array.from({ length: 8 }, (_, turn) => [
          bookUser(`u${turn}`, `第 ${turn} 轮`.padEnd(40_000, "史")),
          { type: "message", id: `a${turn}`, message: { role: "assistant", content: [{ type: "text", text: "答" }], api: "faux", provider: "faux", model: "tiny", usage, stopReason: "stop", timestamp: 2 } },
        ]).flat(),
      ),
    );
    faux.setResponses([fauxAssistantMessage("接着答"), fauxAssistantMessage("## Goal\n摘要"), fauxAssistantMessage("再答")]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { text: "接着聊", piSessionFile: legacy }));
    await r.until(idle());
    assert.ok(!phases(r.events).includes("compaction"), "迁来后第一句不压");
    await r.sessions.handle("s1", submit(cwd, { text: "再来", piSessionFile: legacy }));
    await r.until((event) => r.events.filter(idle()).length >= 2 && idle()(event));
    assert.ok(phases(r.events).includes("compaction"), "答过一轮之后按实测用量照常压");

    // 新内核里原生的会话：一句 9 万 token 的话答完，下一句之前照常压
    const native = await rig();
    faux.setResponses([fauxAssistantMessage("收到"), fauxAssistantMessage("## Goal\n摘要"), fauxAssistantMessage("再答")]);
    await native.sessions.handle("s1", submit(cwd, { text: "很长".padEnd(330_000, "字") }));
    await native.until(idle());
    assert.ok(!phases(native.events).includes("compaction"));
    await native.sessions.handle("s1", submit(cwd, { text: "下一句" }));
    await native.until((event) => native.events.filter(idle()).length >= 2 && idle()(event));
    assert.ok(phases(native.events).includes("compaction"), "原生会话照常压");
  });

  it("停止一次正在进行的压缩：与旧内核一样报一行 Compaction cancelled，再 idle", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      fauxAssistantMessage("第一轮答"),
      fauxAssistantMessage("第二轮答"),
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return fauxAssistantMessage("## Goal\n摘要正文");
      },
    ]);
    const r = await rig();
    await r.sessions.handle("s1", submit(cwd, { text: "一" }));
    await r.until(idle());
    await r.sessions.handle("s1", submit(cwd, { text: "二" }));
    await r.until((event) => r.events.filter(idle()).length >= 2 && idle()(event));
    void r.sessions.handle("s1", { ...submit(cwd), type: "compact" } as Extract<AgentCommand, { type: "compact" }>);
    await r.until((event) => event.type === "phase" && event.phase === "compaction");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await r.sessions.handle("s1", { type: "abort", sessionId: "s1" });
    await r.until((event) => r.events.filter(idle()).length >= 3 && idle()(event));
    const failed = r.events.filter((event) => event.type === "failed");
    assert.deepEqual(failed.map((event) => (event.type === "failed" ? event.message : "")), ["Compaction cancelled"]);
    const order = r.events.slice(-3).map((event) => event.type);
    assert.ok(r.events.findIndex((event) => event.type === "failed") < r.events.lastIndexOf(r.events.filter(idle()).at(-1) as AgentEvent), String(order));
  });

  it("上一个进程跑到一半被杀：重开库时停下它（不自动续跑），用户再发一句照常答（与旧内核进程死后再发消息同）", async () => {
    const cwd = await tempDir();
    let calls = 0;
    faux.setResponses([
      async () => {
        calls++;
        await new Promise(() => undefined); // 永远不回：模拟进程在模型回答时被杀
        return fauxAssistantMessage("never");
      },
    ]);
    const libraryDir = await tempDir();
    const first = await rig(undefined, null, libraryDir);
    const firstTurn = first.sessions.handle("s1", submit(cwd, { text: "被打断的那句" })).catch(() => undefined);
    await first.until((event) => event.type === "phase" && event.phase === "turn");
    // 第一个进程「没了」：关掉它的库（在途的请求没跑完；durable 重开后 resume 会把它再发一遍——我们不让它发），
    // 同一份存储由新进程重开
    await first.pool.closeAll();
    void firstTurn;
    const answered: string[] = [];
    faux.setResponses([
      (context) => {
        answered.push(JSON.stringify(context.messages.at(-1)));
        return fauxAssistantMessage("接着答完");
      },
      (context) => {
        answered.push(JSON.stringify(context.messages.at(-1)));
        return fauxAssistantMessage("第二次");
      },
    ]);
    const second = await rig(undefined, null, libraryDir);
    const before = calls;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(answered, [], "重开库之后、用户再发消息之前，一次请求都没发");
    await second.sessions.handle("s1", submit(cwd, { text: "再说一遍" }));
    await second.until(idle());
    assert.equal(calls, before, "重开后没有自动把上次那次请求再发一遍");
    assert.match(JSON.stringify(second.transcript()), /接着答完/);
    assert.equal(answered.length, 1, "再发一句只发了一次请求");
    assert.match(answered[0] ?? "", /再说一遍/);
  });
});

describe("KernelSessions：被应用退出 / 崩溃打断的工具调用，如实告诉模型与界面", () => {
  /** 第二个进程里用户再发一句时，发给模型的上下文里最后一条工具结果（被打断的那次调用的结果） */
  const lastToolText = (context: { messages: readonly { role: string; content: unknown }[] }): string => {
    const last = context.messages.findLast((message) => message.role === "toolResult");
    return last === undefined ? "no tool result" : JSON.stringify(last.content);
  };
  const toolItem = (r: Rig) => r.transcript().find((item) => item.role === "tool");

  it("崩溃：重开库时结掉的那次调用，写的是「可能没跑、跑了一半或已经跑完」；用户再发一句时界面补上这一步的失败结果", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 3" }), { stopReason: "toolUse" })]);
    const libraryDir = await tempDir();
    const first = await rig(undefined, null, libraryDir);
    void first.sessions.handle("s1", submit(cwd, { text: "跑一条长命令" })).catch(() => undefined);
    await first.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    // 进程没了（不走 shutdown）
    await first.pool.closeAll();
    const seen: string[] = [];
    faux.setResponses([
      (context) => {
        seen.push(lastToolText(context));
        return fauxAssistantMessage("先查了实际状态");
      },
    ]);
    const second = await rig(undefined, null, libraryDir);
    await second.sessions.handle("s1", submit(cwd, { text: "刚才怎么样了" }));
    await second.until(idle());
    assert.equal(seen.length, 1);
    assert.match(seen[0] ?? "", /Interrupted by an app crash/);
    assert.match(seen[0] ?? "", /may have finished on its own/);
    assert.doesNotMatch(seen[0] ?? "", /harness|Operation aborted/);
    const item = toolItem(second);
    assert.ok(item?.role === "tool" && item.status === "error" && /Interrupted by an app crash/.test(JSON.stringify(item.content)), JSON.stringify(item));
  });

  it("正常退出：退出时停掉的那次调用，写的是「退出时停掉的、没跑完」；界面当场就是失败；下次再发消息时不再补发", async () => {
    const cwd = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 3" }), { stopReason: "toolUse" })]);
    const libraryDir = await tempDir();
    const first = await rig(undefined, null, libraryDir);
    void first.sessions.handle("s1", submit(cwd, { text: "跑一条长命令" })).catch(() => undefined);
    await first.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await first.sessions.shutdown();
    assert.deepEqual(first.settled.at(-1)?.result, { ok: false, reason: "shutdown", interrupted: true });
    const stopped = toolItem(first);
    assert.ok(stopped?.role === "tool" && stopped.status === "error" && /Stopped when the app quit/.test(JSON.stringify(stopped.content)), JSON.stringify(stopped));
    await first.pool.closeAll();
    const seen: string[] = [];
    faux.setResponses([
      (context) => {
        seen.push(lastToolText(context));
        return fauxAssistantMessage("接着做");
      },
    ]);
    const second = await rig(undefined, null, libraryDir);
    await second.sessions.handle("s1", submit(cwd, { text: "接着做吧" }));
    await second.until(idle());
    assert.match(seen[0] ?? "", /Stopped when the app quit/);
    assert.equal(toolItem(second), undefined, "界面早就有这一步的结果，再发消息时不重复补");
  });

  it("用户点停止正在跑的 bash：已经打出的输出留着，结尾是旧内核那句 Command aborted（界面与下一次请求里的模型都看到）", async () => {
    const cwd = await tempDir();
    const seen: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: "for i in 1 2 3; do echo tick$i; done; sleep 5" }), { stopReason: "toolUse" }),
      (context) => {
        seen.push(lastToolText(context));
        return fauxAssistantMessage("好");
      },
    ]);
    const r = await rig();
    void r.sessions.handle("s1", submit(cwd, { text: "跑" }));
    await r.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await new Promise((resolve) => setTimeout(resolve, 700));
    await r.sessions.handle("s1", { type: "abort", sessionId: "s1" });
    await r.until(idle());
    const item = toolItem(r);
    const text = item?.role === "tool" ? item.content.map((block) => (block.type === "text" ? block.text : "")).join("") : "";
    assert.ok(item?.role === "tool" && item.status === "error", JSON.stringify(item));
    assert.equal(text, "tick1\ntick2\ntick3\n\n\nCommand aborted");
    await r.sessions.handle("s1", submit(cwd, { text: "刚才停了" }));
    await r.until(idle());
    assert.equal(seen[0], JSON.stringify([{ type: "text", text: "tick1\ntick2\ntick3\n\n\nCommand aborted" }]));
  });

});

describe("contextUsage / compactionSummary", () => {
  const assistant = (tokens: number, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage =>
    ({ role: "assistant", content: [], api: "faux", provider: "faux", model: "tiny", usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason, timestamp: 1 }) as AssistantMessage;
  it("最后一条有效回答的 usage + 其后消息的估算；压缩后还没有新回答 = 未知", () => {
    const user = { role: "user" as const, content: "abcd".repeat(10), timestamp: 1 };
    const usage = contextUsage([user, assistant(100), user], false, 1000);
    assert.ok(usage !== null && usage.tokens !== null && usage.tokens > 100);
    assert.deepEqual(contextUsage([user], true, 1000), { tokens: null, contextWindow: 1000, percent: null });
    assert.equal(contextUsage([user, assistant(50, "aborted")], false, 0), null);
  });
  it("压缩之后有没有新回答：只认压缩条目之后写下的回答，压缩保留下来的旧回答不算", () => {
    const head = { id: 5, kind: "pi.compaction" } as never;
    const kept = { id: 3, kind: "pi.assistant" } as never;
    const fresh = { id: 7, kind: "pi.assistant" } as never;
    assert.equal(unansweredSinceCompaction({ head, entries: [head, kept], contributions: [[], [assistant(900)]] }), true);
    assert.equal(unansweredSinceCompaction({ head, entries: [head, kept, fresh], contributions: [[], [assistant(900)], [assistant(30, "error")]] }), true);
    assert.equal(unansweredSinceCompaction({ head, entries: [head, kept, fresh], contributions: [[], [assistant(900)], [assistant(30)]] }), false);
    assert.equal(unansweredSinceCompaction({ head: undefined, entries: [kept], contributions: [[assistant(900)]] }), false);
  });
  it("剥掉 durable 给摘要包的前后缀", () => {
    const text = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n正文\n</summary>";
    assert.equal(compactionSummary({ id: 1, conversationId: 1, kind: "pi.compaction", model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }] } as never), "正文");
  });
});


describe("KernelSessions：回退 / 撤销 / 分支（旧内核本子编辑的对位）", () => {
  /** 每次请求里各条 user 消息的正文（去掉逐请求注入的用户情境块） */
  const requests: string[][] = [];
  const answer = (text: string) => (context: { messages: readonly { role: string; content: unknown }[] }) => {
    requests.push(
      context.messages
        .filter((message) => message.role === "user")
        .map((message) => (Array.isArray(message.content) ? message.content.map((block: { text?: string }) => block.text ?? "").join("") : String(message.content)).replace(/<user_context>[\s\S]*?<\/user_context>\s*/g, "").replace(/<reply_language[^>]*>[\s\S]*?<\/reply_language>/g, "").trim()),
    );
    return fauxAssistantMessage(text);
  };
  const say = async (r: Rig, cwd: string, text: string, sessionId = "s1", root = sessionId): Promise<void> => {
    const before = r.events.length;
    await r.sessions.handle(root, submit(cwd, { sessionId, text, ...(sessionId === "s1" ? {} : { piSessionFile: `durable:${sessionId}` }) }));
    await r.until((event) => r.events.indexOf(event) >= before && idle(sessionId)(event));
  };
  const edited = (r: Rig, from: number) => r.until((event) => r.events.indexOf(event) >= from && (event.type === "piBookEdited" || event.type === "failed"));

  it("回退到第二句之前：下一个请求只带第一轮 + 新的一句；被回退的轮次留在库里；对账不过拒绝、在跑时拒绝；用量不因回退变少", async () => {
    const cwd = await tempDir();
    requests.length = 0;
    faux.setResponses([answer("答一"), answer("答二"), answer("答三"), answer("答四")]);
    const r = await rig();
    await say(r, cwd, "一");
    await say(r, cwd, "二");
    await say(r, cwd, "三");
    const statsBefore = [...r.events].reverse().find((event) => event.type === "stats" && event.persist === true);
    // 对账不过（我们这本账说前面有三条 user，库里没有）：拒绝，什么都不动
    let from = r.events.length;
    await r.sessions.handle("s1", { type: "revertPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, roles: ["user", "user", "user"], targetMessageId: "x" });
    const refused = await edited(r, from);
    assert.equal(refused.type, "failed");
    // 回退到「二」之前（前缀 = 第一轮的 user + assistant）
    from = r.events.length;
    await r.sessions.handle("s1", { type: "revertPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, roles: ["user", "assistant"], targetMessageId: "m2" });
    assert.equal((await edited(r, from)).type, "piBookEdited");
    await say(r, cwd, "四");
    assert.deepEqual(requests.at(-1), ["一", "四"]);
    // 被回退的轮次还在库里：索引指向 fork 出来的新会话，原会话的条目一条没少
    const { harness } = await r.pool.library("s1.sqlite");
    const history = (await harness.snapshot(SessionHistoryDoc, BACKGROUND_CONTEXT))?.sessions["s1"] ?? [];
    assert.equal(history.length, 2);
    assert.equal((await harness.snapshot(SessionIndexDoc, BACKGROUND_CONTEXT))?.sessions["s1"], history[1]);
    const original = await harness.conversation(history[0] as never, BACKGROUND_CONTEXT);
    const kept = (await original?.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT))?.items ?? [];
    assert.ok(kept.some((entry) => JSON.stringify(entry.model ?? []).includes("答三")), "被回退的「三」那轮还在原会话里");
    // provider 会话 id 沿用（旧内核回退不换本子，提示缓存的亲和不断）
    const providerOf = async (id: number | undefined) => (await harness.snapshot(ProviderDoc, id as never, BACKGROUND_CONTEXT))?.sessionId;
    assert.equal(await providerOf(history[1]), await providerOf(history[0]));
    // 用量：旧内核数整本本子（含废枝），回退之后不变少
    const statsAfter = [...r.events].reverse().find((event) => event.type === "stats" && event.persist === true);
    assert.ok(statsBefore?.type === "stats" && statsAfter?.type === "stats" && statsAfter.stats.tokens.total > statsBefore.stats.tokens.total);
    // 在跑时拒绝（旧内核同一句话）
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }), fauxAssistantMessage("停了")]);
    void r.sessions.handle("s1", submit(cwd, { text: "慢" }));
    await r.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    from = r.events.length;
    await r.sessions.handle("s1", { type: "revertPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, roles: [], targetMessageId: "m1" });
    const running = await edited(r, from);
    assert.ok(running.type === "failed" && /still running/.test(running.message));
    from = r.events.length;
    await r.sessions.handle("s1", { type: "abort", sessionId: "s1" });
    await r.until((event) => r.events.indexOf(event) >= from && idle()(event));
  });

  it("回退到第一句之前（roles 为空，旧内核 resetLeaf）：下一个请求只有新的一句；连续回退两次照样对得上", async () => {
    const cwd = await tempDir();
    requests.length = 0;
    faux.setResponses([answer("答一"), answer("答二"), answer("答三"), answer("答四")]);
    const r = await rig();
    await say(r, cwd, "一");
    await say(r, cwd, "二");
    let from = r.events.length;
    await r.sessions.handle("s1", { type: "revertPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, roles: ["user", "assistant"], targetMessageId: "m2" });
    assert.equal((await edited(r, from)).type, "piBookEdited");
    from = r.events.length;
    await r.sessions.handle("s1", { type: "revertPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, roles: [], targetMessageId: "m1" });
    assert.equal((await edited(r, from)).type, "piBookEdited");
    await say(r, cwd, "三");
    assert.deepEqual(requests.at(-1), ["三"]);
    await say(r, cwd, "四");
    assert.deepEqual(requests.at(-1), ["三", "四"]);
  });

  it("停在工具中途的轮之后回退：对账按转录算出的角色对得上（停下的调用、被停的工具结果都算在那一轮里）", async () => {
    const cwd = await tempDir();
    requests.length = 0;
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }), answer("答继续"), answer("答新的")]);
    const r = await rig();
    void r.sessions.handle("s1", submit(cwd, { text: "慢的" }));
    await r.until((event) => event.type === "progress" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    let from = r.events.length;
    await r.sessions.handle("s1", { type: "abort", sessionId: "s1" });
    await r.until((event) => r.events.indexOf(event) >= from && idle()(event));
    await say(r, cwd, "继续");
    // 主进程 branchRoles 的同一个口径：user / assistant，跳过空 error 回答
    const items = r.transcript();
    const at = items.findIndex((item) => item.role === "user" && JSON.stringify(item).includes("继续"));
    const roles = items
      .slice(0, at)
      .filter((item) => item.role === "user" || (item.role === "assistant" && !(item.status === "error" && item.content.length === 0)))
      .map((item) => (item.role === "user" ? "user" : "assistant"));
    from = r.events.length;
    await r.sessions.handle("s1", { type: "revertPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, roles, targetMessageId: "m" });
    const reply = await edited(r, from);
    assert.equal(reply.type, "piBookEdited", reply.type === "failed" ? reply.message : "");
    await say(r, cwd, "新的");
    assert.deepEqual(requests.at(-1)?.at(-1), "新的");
    assert.ok(!(requests.at(-1) ?? []).includes("继续"));
  });

  it("撤销 / 挪工作区的告知进下一个请求的上下文（排在最后一轮之后）", async () => {
    const cwd = await tempDir();
    requests.length = 0;
    faux.setResponses([answer("答一"), answer("答二")]);
    const r = await rig();
    await say(r, cwd, "一");
    const from = r.events.length;
    await r.sessions.handle("s1", { type: "undoPiBook", sessionId: "s1", sourcePiSessionFile: "durable:s1", cwd, notice: "The user undid the agent's changes to the following files" });
    assert.equal((await edited(r, from)).type, "piBookEdited");
    await say(r, cwd, "二");
    const last = requests.at(-1) ?? [];
    assert.equal(last[0], "一");
    assert.match(last[1] ?? "", /The user undid the agent's changes/);
    assert.equal(last[2], "二");
  });

  it("分支：源会话「答一」为止的历史复制进新树的库；新会话第一轮带着前缀，源会话不受影响", async () => {
    const cwd = await tempDir();
    requests.length = 0;
    faux.setResponses([answer("答一"), answer("答二"), answer("分支答"), answer("源答")]);
    const r = await rig();
    await say(r, cwd, "一");
    await say(r, cwd, "二");
    const from = r.events.length;
    await r.sessions.handle("b1", { type: "branch", sessionId: "b1", sourcePiSessionFile: "durable:s1", cwd, roles: ["user", "assistant"], sourceSessionId: "s1", sourceRoot: "s1" });
    const created = await r.until((event) => r.events.indexOf(event) >= from && (event.type === "created" || event.type === "failed"));
    assert.ok(created.type === "created" && created.piSessionFile === "durable:b1");
    // 分出来的是新树：它自己的库里有它，源库里没有
    const branched = await r.pool.library("b1.sqlite");
    assert.notEqual((await branched.harness.snapshot(SessionIndexDoc, BACKGROUND_CONTEXT))?.sessions["b1"], undefined);
    const source = await r.pool.library("s1.sqlite");
    assert.equal((await source.harness.snapshot(SessionIndexDoc, BACKGROUND_CONTEXT))?.sessions["b1"], undefined);
    await say(r, cwd, "分支里", "b1");
    assert.deepEqual(requests.at(-1), ["一", "分支里"]);
    await say(r, cwd, "源里");
    assert.deepEqual(requests.at(-1), ["一", "二", "源里"]);
    // 锚点不是回答：拒绝（旧内核 planBranchCut 同一句话）
    const before = r.events.length;
    await r.sessions.handle("b2", { type: "branch", sessionId: "b2", sourcePiSessionFile: "durable:s1", cwd, roles: ["user"], sourceSessionId: "s1", sourceRoot: "s1" });
    const bad = await r.until((event) => r.events.indexOf(event) >= before && (event.type === "created" || event.type === "failed"));
    assert.ok(bad.type === "failed" && /agent reply/.test(bad.message));
  });
});

describe("KernelSessions：删除（删树根 = 删库；删树里的一条 = 摘掉 + 关库时清行）", () => {
  it("删树里的一条（在跑也行）：先停它的轮；库里没有别的轮在跑就当场清行——它的原文从库文件里消失、墓碑不留，同库的父会话照常能聊，库完整", async () => {
    const cwd = await tempDir();
    const libraryDir = await tempDir();
    faux.setResponses([fauxAssistantMessage("父答-PARENT-MARK"), fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }), fauxAssistantMessage("又答")]);
    const r = await rig(undefined, null, libraryDir);
    await r.sessions.handle("p1", submit(cwd, { sessionId: "p1", text: "父说" }));
    await r.until(idle("p1"));
    // 子会话与父同库（root = p1），正跑着一个慢 bash
    void r.sessions.handle("p1", submit(cwd, { sessionId: "c1", text: "子说-CHILD-MARK" }));
    await r.until((event) => event.type === "progress" && event.sessionId === "c1" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.sessions.handle("p1", { type: "forget", sessionId: "c1" });
    assert.equal(r.sessions.isRunning("c1"), false, "删之前先停了它的轮");
    const file = join(libraryDir, "p1.sqlite");
    const onDisk = async (mark: string): Promise<boolean> =>
      (await readFile(file)).includes(Buffer.from(mark)) || (await readFile(`${file}-wal`).catch(() => Buffer.alloc(0))).includes(Buffer.from(mark));
    // 父闲着：forget 回来时已经清完——墓碑没了、原文不在文件里、库完整
    await assert.rejects(readFile(`${file}.purge.json`, "utf8"));
    assert.ok(!(await onDisk("CHILD-MARK")), "子会话的原文不在库文件里（含 WAL）");
    assert.ok(await onDisk("PARENT-MARK"), "父会话的还在");
    const db = new DatabaseSync(file);
    assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
    db.close();
    // 父会话照常能聊（同一个库重新打开）
    const before = r.events.length;
    await r.sessions.handle("p1", submit(cwd, { sessionId: "p1", text: "父又说", piSessionFile: "durable:p1" }));
    await r.until((event) => r.events.indexOf(event) >= before && idle("p1")(event));
    assert.match(JSON.stringify(r.transcript("p1")), /又答/);
    const { harness } = await r.pool.library("p1.sqlite");
    assert.equal((await harness.snapshot(SessionIndexDoc, BACKGROUND_CONTEXT))?.sessions["c1"], undefined);
  });

  it("删树里的一条时同库还有别的轮在跑：不打断它，墓碑留着，关库时清行；kernel 下次起来时没打开的库的遗留墓碑一并清掉", async () => {
    const cwd = await tempDir();
    const libraryDir = await tempDir();
    faux.setResponses([fauxAssistantMessage("子答-CHILD2-MARK"), fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" })]);
    const r = await rig(undefined, null, libraryDir);
    await r.sessions.handle("p2", submit(cwd, { sessionId: "c2", text: "子说" }));
    await r.until(idle("c2"));
    // 父在跑（慢 bash）
    void r.sessions.handle("p2", submit(cwd, { sessionId: "p2", text: "父说" }));
    await r.until((event) => event.type === "progress" && event.sessionId === "p2" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.sessions.handle("p2", { type: "forget", sessionId: "c2" });
    assert.equal(r.sessions.isRunning("p2"), true, "父的轮没被打断");
    const file = join(libraryDir, "p2.sqlite");
    assert.match(await readFile(`${file}.purge.json`, "utf8"), /\d/);
    // 进程「没了」（不关库、不清行）：把这一刻的库文件、WAL、墓碑原样拷到另一个目录当作崩溃后留下的盘，
    // 新进程起来扫一遍遗留墓碑，没打开的库当场清
    await r.sessions.handle("p2", { type: "abort", sessionId: "p2" });
    await r.until(idle("p2"));
    const crashed = await tempDir();
    for (const suffix of ["", "-wal", "-shm", ".purge.json"]) await copyFile(`${file}${suffix}`, join(crashed, `p2.sqlite${suffix}`)).catch(() => undefined);
    const left = join(crashed, "p2.sqlite");
    const leftOnDisk = async (): Promise<boolean> =>
      (await readFile(left)).includes(Buffer.from("CHILD2-MARK")) || (await readFile(`${left}-wal`).catch(() => Buffer.alloc(0))).includes(Buffer.from("CHILD2-MARK"));
    assert.ok(await leftOnDisk(), "崩溃留下的盘上：原文还在");
    await new KernelPool({ dir: crashed, models: () => models }).sweepTombstones();
    await assert.rejects(readFile(`${left}.purge.json`, "utf8"));
    assert.ok(!(await leftOnDisk()), "扫过之后：原文不在库文件里（含 WAL）");
    await r.pool.closeAll();
  });

  it("删树根：先停库里所有在跑的轮（父与子），再关库删文件（库、-wal、-shm、墓碑都不在）", async () => {
    const cwd = await tempDir();
    const libraryDir = await tempDir();
    faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }), fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" })]);
    const r = await rig(undefined, null, libraryDir);
    void r.sessions.handle("p1", submit(cwd, { sessionId: "p1", text: "父" }));
    void r.sessions.handle("p1", submit(cwd, { sessionId: "c1", text: "子" }));
    await r.until((event) => event.type === "progress" && event.sessionId === "p1" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.until((event) => event.type === "progress" && event.sessionId === "c1" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.sessions.closeLibrary("p1.sqlite");
    assert.equal(r.sessions.busy(), false);
    await r.pool.drop("p1.sqlite");
    for (const suffix of ["", "-wal", "-shm", ".purge.json"]) await assert.rejects(readFile(join(libraryDir, `p1.sqlite${suffix}`)));
  });
});

describe("KernelSessions：子会话与父同库", () => {
  it("父与子在同一个库里并行跑、事件不串台；停父不影响子（旧内核同一条规矩）", async () => {
    const cwd = await tempDir();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.5; echo child-done" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("子答完-CHILD"),
    ]);
    const r = await rig();
    void r.sessions.handle("p1", submit(cwd, { sessionId: "p1", text: "父" }));
    await r.until((event) => event.type === "progress" && event.sessionId === "p1" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    void r.sessions.handle("p1", submit(cwd, { sessionId: "c1", text: "子", directories: { attached: [], workbench: join(cwd, "wb-c1"), related: [{ sessionId: "p1", relation: "parent", label: "父会话", path: join(cwd, "wb-p1") }] } }));
    await r.until((event) => event.type === "progress" && event.sessionId === "c1" && event.progress.type === "item_started" && event.progress.item.role === "tool");
    await r.sessions.handle("p1", { type: "abort", sessionId: "p1" });
    await r.until(idle("p1"));
    assert.equal(r.sessions.isRunning("c1"), true, "停父不停子");
    await r.until(idle("c1"));
    assert.match(JSON.stringify(r.transcript("c1")), /子答完-CHILD/);
    assert.doesNotMatch(JSON.stringify(r.transcript("p1")), /CHILD/);
    // 同一个库：两条会话都在 p1 的索引里
    const { harness } = await r.pool.library("p1.sqlite");
    const index = (await harness.snapshot(SessionIndexDoc, BACKGROUND_CONTEXT))?.sessions ?? {};
    assert.ok(index["p1"] !== undefined && index["c1"] !== undefined && index["p1"] !== index["c1"]);
  });

  it("三个子会话并行（一个等父回话、一个模型报错、一个正常答完）：互不串台，报错只挂在它自己那条上，回报的信封是它自己的", async () => {
    const cwd = await tempDir();
    const childDirs = (id: string) => ({ attached: [], workbench: join(cwd, `wb-${id}`), related: [{ sessionId: "p1", relation: "parent" as const, label: "父会话", path: join(cwd, "wb-p1") }] });
    const lastText = (context: { messages: readonly { role: string; content: unknown }[] }): string => JSON.stringify(context.messages.at(-1)?.content ?? "");
    // 回答按最后一条消息定（三条会话的请求交错到达，按序排会错位）
    const respond = (context: { messages: readonly { role: string; content: unknown }[] }) => {
      const last = lastText(context);
      if (last.includes("子一")) return fauxAssistantMessage("子一答完-ONE");
      if (last.includes("子二")) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom-TWO" });
      if (last.includes("子三")) return fauxAssistantMessage(fauxToolCall("report_to_parent", { kind: "question", text: "要用哪个数据集？THREE" }), { stopReason: "toolUse" });
      return fauxAssistantMessage("子三问完-THREE");
    };
    faux.setResponses(Array.from({ length: 30 }, () => respond));
    const r = await rig((event, self) => {
      // 子三的回报：主进程那头记账后回执（这里直接回 ok）
      if (event.type === "channelSendRequest") setTimeout(() => runtimeReply(self, event.requestId), 300);
    });
    await Promise.all(
      [
        ["c1", "子一：说一句"],
        ["c2", "子二：说一句"],
        ["c3", "子三：先问父会话"],
      ].map(([id, text]) => r.sessions.handle("p1", submit(cwd, { sessionId: id as string, text: text as string, directories: childDirs(id as string) }))),
    );
    await Promise.all(["c1", "c2", "c3"].map((id) => r.until(idle(id))));
    const blob = (id: string) => JSON.stringify(r.transcript(id));
    assert.match(blob("c1"), /ONE/);
    assert.doesNotMatch(blob("c1"), /TWO|THREE/);
    assert.doesNotMatch(blob("c2"), /ONE|THREE/);
    assert.match(blob("c3"), /THREE/);
    assert.doesNotMatch(blob("c3"), /ONE|TWO/);
    const failed = r.events.filter((event) => event.type === "failed");
    assert.ok(failed.length > 0 && failed.every((event) => event.type === "failed" && event.sessionId === "c2"), JSON.stringify(failed));
    const sent = r.events.filter((event) => event.type === "channelSendRequest");
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.type === "channelSendRequest" && sent[0].sessionId === "c3" && sent[0].kind === "question" && /THREE/.test(sent[0].text));
  });
});

