/**
 * 输入框发送带的 openRefs 走到 openRefsOnSend：submit 与 interrupt 两条 IPC 都交出请求里的那份清单，
 * 自动化发起的一轮什么都不交。走聊天这条最轻的开轮路径（不读 skill / MCP / 工作区）。
 *
 * `ipc.ts` 静态引 electron，node --test 里换成只记 handler 的替身（consent-ipc.test.ts 同款做法）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { ipcChannels, type SubmitAgentInput } from "../../shared/agent-ipc.ts";
import { DEFAULT_SETTINGS, type AppSettings } from "../../shared/settings.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
      on: () => undefined,
    },
    ipcRenderer: { invoke: async () => undefined, on: () => undefined, removeListener: () => undefined },
    shell: {},
    app: {},
    utilityProcess: {},
    BrowserWindow: {},
    dialog: {},
  },
});

const { registerAgentIpc } = await import("./ipc.ts");
type Params = Parameters<typeof registerAgentIpc>;

const WRITING = "11111111-1111-4111-8111-111111111111";
const REF_A = "22222222-2222-4222-8222-222222222222";
const REF_B = "33333333-3333-4333-8333-333333333333";

const opened: Array<{ writingId: string; ids: readonly string[] }> = [];
const sent: string[] = [];
const commands: Record<string, unknown>[] = [];

const host = {
  submit: async (command: Record<string, unknown>) => {
    sent.push("submit");
    commands.push(command);
    return null;
  },
  interrupt: async () => {
    sent.push("interrupt");
    return null;
  },
  generateTitle: () => undefined,
  listBuiltins: () => [],
} as unknown as Params[0];
const providers = {
  list: async () => [
    { id: "openai", displayName: "OpenAI", endpoint: { api: "openai-responses", baseUrl: "http://127.0.0.1:9" }, models: { declared: [] } },
  ],
  resolveOauthCredential: async () => null,
  resolveApiKey: async () => "sk-test",
  resolveEnvKey: async () => null,
} as unknown as Params[1];
const workbenches = mkdtempSync(join(tmpdir(), "open-refs-"));
test.after(() => rmSync(workbenches, { recursive: true, force: true }));
const sessions = {
  readMeta: async () => ({ id: WRITING, kind: "chat" }),
  workbenchPath: (id: string) => join(workbenches, id),
  needsAutoTitle: async () => false,
} as unknown as Params[2];
let currentSettings: AppSettings = DEFAULT_SETTINGS;
const settings = { read: async () => currentSettings } as unknown as Params[12];
const none = {} as never;

const { submitTurn } = registerAgentIpc(
  host,
  providers,
  sessions,
  none,
  none,
  "/nowhere/pi-sessions",
  (id) => `/nowhere/${id}.attachments`,
  [],
  () => [],
  none,
  none,
  none,
  settings,
  undefined,
  undefined,
  () => ({}),
  undefined,
  () => undefined,
  () => undefined,
  () => Promise.resolve(false),
  async (writingId, ids) => {
    opened.push({ writingId, ids });
  },
);

function input(openRefs: string[]): SubmitAgentInput {
  return {
    sessionId: WRITING,
    cwd: "/nowhere",
    workspaceId: null,
    resume: null,
    providerId: "openai",
    modelId: "gpt-test",
    thinkingLevel: "off",
    text: "看看这两条",
    openRefs,
  };
}

function handler(channel: string): (event: unknown, payload: SubmitAgentInput) => Promise<void> {
  const found = handlers.get(channel);
  assert.ok(found !== undefined, `${channel} 没注册`);
  return (event, payload) => Promise.resolve(found(event, payload)).then(() => undefined);
}

test("submit：发出去之后把请求里的 openRefs 交给 openRefsOnSend", async () => {
  opened.length = 0;
  sent.length = 0;
  await handler(ipcChannels.agentSubmit)({}, input([REF_A, REF_B]));
  assert.deepEqual(sent, ["submit"]);
  assert.deepEqual(opened, [{ writingId: WRITING, ids: [REF_A, REF_B] }]);
});

test("interrupt（立即发送）：同样交出请求里的 openRefs", async () => {
  opened.length = 0;
  sent.length = 0;
  await handler(ipcChannels.agentInterrupt)({}, input([REF_B]));
  assert.deepEqual(sent, ["interrupt"]);
  assert.deepEqual(opened, [{ writingId: WRITING, ids: [REF_B] }]);
});

test("自动化发起的一轮：照常发出，openRefs 不开", async () => {
  opened.length = 0;
  sent.length = 0;
  await submitTurn(input([REF_A]), "automation");
  assert.deepEqual(sent, ["submit"]);
  assert.deepEqual(opened, []);
});

test("没带 openRefs：不调 openRefsOnSend", async () => {
  opened.length = 0;
  await handler(ipcChannels.agentSubmit)({}, input([]));
  assert.deepEqual(opened, []);
});

test("聊天的一轮：带上设置里关着的功能，回答偏好照旧不带", async () => {
  commands.length = 0;
  currentSettings = { ...DEFAULT_SETTINGS, features: { browser: false, "docs-slides": false }, answerPreference: "先给结论" };
  try {
    await handler(ipcChannels.agentSubmit)({}, input([]));
  } finally {
    currentSettings = DEFAULT_SETTINGS;
  }
  const command = commands.at(-1);
  assert.ok(command !== undefined);
  assert.equal(command.chat, true);
  assert.deepEqual([...((command.featuresOff as string[] | undefined) ?? [])].sort(), ["browser", "docs-slides"]);
  assert.equal("answerPreferences" in command, false);
});

test("对照：什么都没关时聊天的一轮不带 featuresOff 键", async () => {
  commands.length = 0;
  await handler(ipcChannels.agentSubmit)({}, input([]));
  assert.equal("featuresOff" in (commands.at(-1) ?? {}), false);
});
