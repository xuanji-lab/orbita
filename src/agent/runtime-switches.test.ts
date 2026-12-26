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
import { fileURLToPath } from "node:url";
import type { FeatureId } from "../shared/settings.ts";
import { SUB_AGENT_TOOL_NAMES } from "./sub-agent-tools.ts";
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
    execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", join(root, "preload.mjs")],
    env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), TMPDIR: tmpdir() },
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
}): Promise<Turn> {
  const sessionId = options.sessionId ?? `s${++sessionCount}`;
  const bodyCount = bodies.length;
  const eventCount = events.length;
  const stderrStart = stderr.length;
  child.send({
    type: "submit",
    sessionId,
    text: "看一下这份文件",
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
