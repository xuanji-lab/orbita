/**
 * 功能开关走真开轮路径：把 runtime.ts 当子进程拉起来（parentPort 换成 fork 的 IPC），模型指向本机一个
 * 假的 OpenAI 兼容端点，截下真正出站的请求体。断言的是模型收到的工具清单、用户消息里的附件说明、
 * 有没有发出记忆召回请求，以及列给提示词的工具名单（它只进提示词稳定性指纹，变了 runtime 往 stderr 记一行）。
 *
 * 每组都有「什么都没关」的对照：只测「关了就没有」在本来就没有时也会通过，那是空转的测试。
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FeatureId } from "../shared/settings.ts";
import { SUB_AGENT_TOOL_NAMES } from "./sub-agent-tools.ts";
import { CHAT_TOOL_NAMES } from "./chat-tools.ts";
import { FEATURE_TOOL_NAMES } from "./feature-tools.ts";
import { TOOLS_FINGERPRINT_KEY } from "./prompt-stability.ts";

const RUNTIME = fileURLToPath(new URL("./runtime.ts", import.meta.url));
const PRELOAD = [
  "const listeners = [];",
  'process.on("message", (data) => { for (const listener of listeners) listener({ data }); });',
  "process.parentPort = { on: (_event, listener) => listeners.push(listener), postMessage: (message) => process.send(message), start() {} };",
].join("\n");

interface RequestBody {
  tools?: { function?: { name?: string } }[];
  messages?: { role: string; content: unknown }[];
}

interface AgentMessage {
  type: string;
  sessionId?: string;
  phase?: string;
  requestId?: string;
}

let root = "";
let server: Server;
let port = 0;
let child: ChildProcess;
const bodies: RequestBody[] = [];
const events: AgentMessage[] = [];
let stderr = "";

function reply(): string {
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "probe", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return chunk({ role: "assistant", content: "ok" }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
}

function waitFor<T>(find: () => T | undefined, what: string, timeoutMs = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      const found = find();
      if (found !== undefined) return resolve(found);
      if (Date.now() - started > timeoutMs) return reject(new Error(`等不到 ${what}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-runtime-switches-"));
  await mkdir(join(root, "home"), { recursive: true });
  await mkdir(join(root, "cwd"), { recursive: true });
  await writeFile(join(root, "preload.mjs"), PRELOAD);
  await writeFile(join(root, "cwd", "notes.docx"), "");
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (part: Buffer) => (raw += part.toString("utf8")));
    request.on("end", () => {
      bodies.push(JSON.parse(raw) as RequestBody);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(reply());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  child = fork(RUNTIME, [], {
    execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", pathToFileURL(join(root, "preload.mjs")).href],
    env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), USERPROFILE: join(root, "home"), TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(), ...(process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}) },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  child.stderr?.on("data", (part: Buffer) => (stderr += part.toString("utf8")));
  child.on("message", (message) => {
    const event = message as AgentMessage;
    events.push(event);
    if (event.type === "memoryRecallRequest" && event.requestId !== undefined) {
      child.send({ type: "memoryRecallResult", requestId: event.requestId, ok: true, hits: [] });
    }
  });
  await waitFor(() => events.find((event) => event.type === "ready"), "runtime ready");
});

after(async () => {
  child.kill();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

interface Turn {
  body: RequestBody;
  events: AgentMessage[];
  stderr: string;
}

let sessionCount = 0;

async function submit(options: {
  featuresOff: FeatureId[];
  subAgentTools?: boolean;
  sessionMemory?: boolean;
  files?: boolean;
  sessionId?: string;
  chat?: boolean;
  answerPreferences?: { global?: string; workspace?: string };
  cloudSessions?: boolean;
  text?: string;
}): Promise<Turn> {
  const sessionId = options.sessionId ?? `s${++sessionCount}`;
  const bodyCount = bodies.length;
  const eventCount = events.length;
  const stderrStart = stderr.length;
  child.send({
    type: "submit",
    sessionId,
    text: options.text ?? "看一下这份文件",
    ...(options.files === true ? { files: [{ path: join(root, "cwd", "notes.docx"), name: "notes.docx", kind: "file" }] } : {}),
    cwd: join(root, "cwd"),
    workspaceId: null,
    provider: {
      id: "probe",
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test",
      models: [{ id: "probe-model", contextWindow: 128_000, maxTokens: 4096 }],
    },
    modelId: "probe-model",
    thinkingLevel: "off",
    piSessionDir: join(root, "pi", sessionId),
    attachmentsDir: join(root, "att", sessionId),
    protectedPaths: [],
    skillsDirs: [],
    mcpServers: {},
    ...(options.featuresOff.length > 0 ? { featuresOff: options.featuresOff } : {}),
    ...(options.subAgentTools === true ? { subAgentTools: true } : {}),
    ...(options.sessionMemory === true ? { sessionMemory: true } : {}),
    ...(options.chat === true ? { chat: true, directories: { attached: [], workbench: join(root, "cwd") } } : {}),
    ...(options.answerPreferences !== undefined ? { answerPreferences: options.answerPreferences } : {}),
    ...(options.cloudSessions === true ? { cloudSessions: true } : {}),
  });
  await waitFor(
    () => events.slice(eventCount).find((event) => event.type === "failed" || (event.type === "phase" && event.sessionId === sessionId && event.phase === "idle")),
    `${sessionId} 收尾`,
  );
  const failed = events.slice(eventCount).find((event) => event.type === "failed");
  assert.equal(failed, undefined, JSON.stringify(failed));
  const body = bodies[bodyCount];
  assert.ok(body !== undefined, "模型没有收到请求");
  return { body, events: events.slice(eventCount), stderr: stderr.slice(stderrStart) };
}

const toolNames = (body: RequestBody): string[] => (body.tools ?? []).map((tool) => tool.function?.name ?? "");
const userText = (body: RequestBody): string => JSON.stringify((body.messages ?? []).filter((message) => message.role === "user"));
const systemText = (body: RequestBody): string => JSON.stringify((body.messages ?? []).filter((message) => message.role === "system" || message.role === "developer"));
const recalled = (turn: Turn): boolean => turn.events.some((event) => event.type === "memoryRecallRequest");

describe("功能开关：真开轮路径上模型收到什么", () => {
  test("什么都没关：各张卡的工具都在模型的清单里", async () => {
    const names = toolNames((await submit({ featuresOff: [], subAgentTools: true })).body);
    for (const name of ["slides_create", "doc_open", "read_docx", "read_office", "browser_navigate", "compile_latex", "terminal_execute", "delegate", ...SUB_AGENT_TOOL_NAMES]) {
      assert.ok(names.includes(name), `${name} 应在清单里`);
    }
  });

  test("关掉的卡：它的工具不进模型的清单，别的卡不受影响", async () => {
    const names = toolNames((await submit({ featuresOff: ["docs-slides", "office", "browser"], subAgentTools: true })).body);
    for (const name of ["slides_create", "doc_open", "read_docx", "read_office", "browser_navigate"]) {
      assert.ok(!names.includes(name), `${name} 不该在清单里`);
    }
    for (const name of ["compile_latex", "terminal_execute", "delegate"]) assert.ok(names.includes(name), `${name} 应在清单里`);
  });

  test("命令里带着 subAgentTools、子会话却关着：注册前的总筛把子智能体工具也拦下", async () => {
    const names = toolNames((await submit({ featuresOff: ["sub-sessions"], subAgentTools: true })).body);
    for (const name of SUB_AGENT_TOOL_NAMES) assert.ok(!names.includes(name), `${name} 不该在清单里`);
    assert.ok(!names.includes("delegate"));
  });
});

describe("功能开关：列给提示词的工具名单（提示词稳定性指纹）", () => {
  test("子会话关着：带不带 subAgentTools，列出的名单都一样，指纹里的工具名单不变", async () => {
    await submit({ featuresOff: ["sub-sessions"], subAgentTools: true, sessionId: "listed-off" });
    const second = await submit({ featuresOff: ["sub-sessions"], sessionId: "listed-off" });
    assert.ok(!second.stderr.includes(TOOLS_FINGERPRINT_KEY), second.stderr);
  });

  test("对照：子会话开着时，去掉 subAgentTools 名单就变，指纹记下工具名单变化", async () => {
    await submit({ featuresOff: [], subAgentTools: true, sessionId: "listed-on" });
    const second = await submit({ featuresOff: [], sessionId: "listed-on" });
    assert.match(second.stderr, new RegExp(`session=listed-on 前缀变化: .*${TOOLS_FINGERPRINT_KEY}`));
  });
});

describe("功能开关：记忆召回", () => {
  test("记忆开着、会话开了记忆：轮前发出召回请求", async () => {
    assert.equal(recalled(await submit({ featuresOff: [], sessionMemory: true })), true);
  });

  test("记忆关着：会话开了记忆也不召回", async () => {
    assert.equal(recalled(await submit({ featuresOff: ["memory"], sessionMemory: true })), false);
  });
});

describe("功能开关：附件说明里的 read_docx", () => {
  test("Office 开着：附件说明点 read_docx 的名", async () => {
    assert.match(userText((await submit({ featuresOff: [], files: true })).body), /use the read_docx tool/);
  });

  test("Office 关着：附件说明不提 read_docx", async () => {
    const text = userText((await submit({ featuresOff: ["office"], files: true })).body);
    assert.match(text, /attached-files/);
    assert.doesNotMatch(text, /read_docx/);
  });
});

describe("功能开关：聊天探索的一轮", () => {
  const owned = (...ids: FeatureId[]): string[] => ids.flatMap((id) => FEATURE_TOOL_NAMES[id] ?? []);

  test("什么都没关：聊天拿到整份名单，提示词讲浏览器与 Office 的读法", async () => {
    const turn = await submit({ featuresOff: [], chat: true });
    assert.deepEqual(toolNames(turn.body).sort(), [...CHAT_TOOL_NAMES].sort());
    const system = systemText(turn.body);
    for (const name of ["read_docx", "read_office", "request_user_action"]) assert.ok(system.includes(name), `${name} 应在提示词里`);
  });

  test("浏览器与文档演示关着：这两组的工具不进清单，提示词不提它们；常开的与 Office 照旧", async () => {
    const turn = await submit({ featuresOff: ["browser", "docs-slides"], chat: true });
    const names = toolNames(turn.body);
    const system = systemText(turn.body);
    for (const name of owned("browser", "docs-slides")) {
      assert.ok(!names.includes(name), `${name} 不该在清单里`);
      assert.ok(!system.includes(name), `${name} 不该在提示词里`);
    }
    for (const name of ["read", "write", "read_pdf", "copy_file", "read_office", "read_docx", "export_docx"]) assert.ok(names.includes(name), `${name} 应在清单里`);
  });

  test("Office 关着：read_office / edit_office / read_docx / edit_docx 都不在，提示词与附件说明都不提", async () => {
    const turn = await submit({ featuresOff: ["office"], chat: true, files: true });
    const names = toolNames(turn.body);
    const system = systemText(turn.body);
    for (const name of owned("office")) {
      assert.ok(!names.includes(name), `${name} 不该在清单里`);
      assert.ok(!system.includes(name), `${name} 不该在提示词里`);
    }
    assert.match(userText(turn.body), /attached-files/);
    assert.doesNotMatch(userText(turn.body), /read_docx/);
    assert.ok(names.includes("browser_navigate") && names.includes("slides_create"));
  });

  test("记忆、自动化、子会话、可见终端以及技能插件、互联、外部会话关着：聊天的清单与提示词一字不差", async () => {
    const control = await submit({ featuresOff: [], chat: true, sessionId: "chat-control" });
    const off = await submit({
      featuresOff: ["memory", "automation", "sub-sessions", "terminal", "skills-plugins", "interconnect", "external-sessions"],
      chat: true,
      sessionId: "chat-others-off",
    });
    assert.deepEqual(toolNames(off.body), toolNames(control.body));
    assert.equal(systemText(off.body).replaceAll("chat-others-off", "chat-control"), systemText(control.body));
  });

  test("论文工具关着：聊天只少 export_docx（FEATURE_TOOL_NAMES 里它归论文工具），提示词不变", async () => {
    const control = await submit({ featuresOff: [], chat: true, sessionId: "chat-paper-on" });
    const off = await submit({ featuresOff: ["paper"], chat: true, sessionId: "chat-paper-off" });
    assert.deepEqual(toolNames(off.body).sort(), toolNames(control.body).filter((name) => name !== "export_docx").sort());
    assert.equal(systemText(off.body).replaceAll("chat-paper-off", "chat-paper-on"), systemText(control.body));
  });

  test("回答偏好：聊天的一轮不带，智能体的一轮带（对照）", async () => {
    const preference = "答案先给结论-偏好探针";
    assert.doesNotMatch(userText((await submit({ featuresOff: [], chat: true, answerPreferences: { global: preference } })).body), new RegExp(preference));
    assert.match(userText((await submit({ featuresOff: [], answerPreferences: { global: preference } })).body), new RegExp(preference));
  });
});

describe("互联：read_task 只在这一轮有互联工具时提它们", () => {
  const readTask = (body: RequestBody): string => JSON.stringify((body.tools ?? []).find((tool) => tool.function?.name === "read_task"));

  test("没配互联：read_task 的说明与整份请求（提示词、工具说明）都不提 read_others、linked computer、cloud:", async () => {
    const turn = await submit({ featuresOff: [], sessionId: "cloud-off" });
    assert.ok(!toolNames(turn.body).includes("read_others"));
    assert.match(readTask(turn.body), /Kimi Code/);
    const all = JSON.stringify(turn.body);
    for (const word of [/read_others/, /linked computer/i, /cloud:/]) assert.doesNotMatch(all, word);
  });

  test("对照：配了互联（cloudSessions）：read_others 在清单里，read_task 讲 linked computer 与 read_others", async () => {
    const turn = await submit({ featuresOff: [], cloudSessions: true, sessionId: "cloud-on" });
    assert.ok(toolNames(turn.body).includes("read_others"));
    const tool = readTask(turn.body);
    assert.match(tool, /read_others/);
    assert.match(tool, /linked computer/);
    assert.match(systemText(turn.body), /try read_others/);
    assert.match(systemText(turn.body), /call read_others with session set to that exact ref/);
  });
});
