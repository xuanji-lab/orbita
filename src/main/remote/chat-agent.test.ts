import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderDto } from "../../shared/provider.ts";
import type { RunnerInstallUpdate } from "../../shared/remote-agent.ts";
import type { RemoteSessionSummary, RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { agentProviderRefusal, resolveAgentProvider } from "./agent-provider.ts";
import { cannedModel, runnerPackage, runnerScript, testProvider, TEST_KEY, type Step } from "./agent-test-rig.ts";
import { classifyTurnFailure, persistedBlocksOf, RemoteChatService } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { NO_NOTES } from "./notes.ts";
import type { RunnerSource } from "./runner-install.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";

const ME_ID = testPersonId("a");
const HOST = "本地扮演的服务器";
const SID = "cccccccc-3333-4333-8333-cccccccccccc";
const CHOICE = { providerId: "canned", modelId: "canned-model", thinkingLevel: "off" as const };

interface AgentRig {
  rig: TestRig;
  chat: RemoteChatService;
  workDir: string;
  snapshot: RemoteSnapshot;
  installs: RunnerInstallUpdate[];
}

async function makeAgentRig(url: string, source: RunnerSource = async () => runnerPackage(runnerScript())): Promise<AgentRig> {
  const rig = await makeTestRig();
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  const config: RemoteConfig = { hosts: [{ id: "local", name: HOST, ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: ME_ID, name: "Alex" } }], links: [] };
  const snapshot: RemoteSnapshot = {
    workspaces: [{ id: "ws-000000000001", host: HOST, dir: workDir, name: "ddpm", me: ME_ID, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
  };
  const installs: RunnerInstallUpdate[] = [];
  const chat = new RemoteChatService({
    exec: rig.exec,
    loadConfig: () => Promise.resolve(config),
    getSnapshot: () => snapshot,
    requestSidebarSync: () => undefined,
    intervalMs: 30,
    resolveAgentProvider: async () => ({ ok: true, secrets: testProvider(url), label: { name: "我的服务", kind: "openai" } }),
    runnerSource: source,
    onRunnerInstall: (update) => installs.push(update),
  });
  return { rig, chat, workDir, snapshot, installs };
}

function summary(rig: AgentRig, overrides: Partial<RemoteSessionSummary>): RemoteSessionSummary {
  return { host: HOST, dir: rig.workDir, id: SID, title: "t", author: { id: ME_ID, name: "Alex" }, state: "idle", lastActiveAt: 1, ...overrides };
}

const ref = (rig: AgentRig) => ({ host: HOST, dir: rig.workDir, sessionId: SID });

async function settled(rig: AgentRig, turnId: string): Promise<void> {
  const pid = join(rig.rig.home, ".orbita-shared", "runs", SID, `${turnId}.pid`);
  await waitFor(
    async () => {
      try {
        await readFile(pid);
        return false;
      } catch {
        return true;
      }
    },
    20_000,
    "turn ended",
  );
}

describe("发话走自己的模型（RemoteChatService）", { skip: POSIX_ONLY }, () => {
  test("第一句：先放执行器（进度推出去，百分比从 0 到 ready），再起一轮；转录按 Orbita 的记录读出来", async () => {
    const model = await cannedModel([[{ text: "你好，我是假模型" }]]);
    const rig = await makeAgentRig(model.url);
    try {
      const sent = await rig.chat.send({ ...ref(rig), isNew: true, text: "打个招呼", agent: CHOICE });
      assert.ok(sent.started, JSON.stringify(sent));
      const phases = rig.installs.map((update) => update.state.phase);
      assert.equal(phases[0], "preparing");
      assert.ok(phases.includes("uploading") && phases.includes("verifying"));
      assert.equal(phases.at(-1), "ready");
      assert.ok(rig.installs.every((update) => update.host === HOST));
      await settled(rig, sent.turnId);
      const read = await rig.chat.read(ref(rig));
      assert.ok(read.ok);
      assert.deepEqual(read.records.map((record) => record.role), ["user", "assistant"]);
      const reply = read.records[1];
      assert.ok(reply?.role === "assistant" && reply.content.some((block) => block.type === "text" && block.text === "你好，我是假模型"));
      rig.installs.length = 0;
      rig.snapshot.workspaces[0]?.sessions.push(summary(rig, { agent: { provider: { id: "canned", name: "我的服务" }, modelId: "canned-model" } }));
      const again = await rig.chat.send({ ...ref(rig), isNew: false, text: "再说一句", agent: CHOICE });
      assert.ok(again.started);
      assert.deepEqual(rig.installs, [], "already installed in this run: no second upload");
      await settled(rig, again.turnId);
      const raw = await readFile(join(rig.rig.home, ".orbita-shared", "agent", SID, "log.jsonl"), "utf8");
      assert.ok(!raw.includes(TEST_KEY));
    } finally {
      await model.close();
      await rig.rig.cleanup();
    }
  });

  test("Orbita 跑的会话：我发的每一句都署上我（和 Claude Code 的会话一样按账本对上）", async () => {
    const model = await cannedModel([[{ text: "一" }], [{ text: "二" }]]);
    const rig = await makeAgentRig(model.url);
    try {
      const sent = await rig.chat.send({ ...ref(rig), isNew: true, text: "第一句  带两个空格\n和换行", agent: CHOICE });
      assert.ok(sent.started, JSON.stringify(sent));
      await settled(rig, sent.turnId);
      rig.snapshot.workspaces[0]?.sessions.push(summary(rig, { agent: { provider: { id: "canned", name: "我的服务" }, modelId: "canned-model" } }));
      const again = await rig.chat.send({ ...ref(rig), isNew: false, text: "第二句".repeat(40), agent: CHOICE });
      assert.ok(again.started);
      await settled(rig, again.turnId);
      const read = await rig.chat.read(ref(rig));
      assert.ok(read.ok);
      const users = read.records.filter((record) => record.role === "user").map((record) => record.id);
      assert.equal(users.length, 2);
      assert.deepEqual(
        read.authors.map((entry) => [entry.recordId, entry.author]),
        users.map((id) => [id, { id: ME_ID, name: "Alex" }]),
      );
    } finally {
      await model.close();
      await rig.rig.cleanup();
    }
  });

  test("引擎按快照先拒：Claude Code 的会话不发自己的模型，自己的模型的会话不发给 Claude Code", async () => {
    const model = await cannedModel([]);
    const rig = await makeAgentRig(model.url);
    try {
      rig.snapshot.workspaces[0]?.sessions.push(summary(rig, {}));
      const toAgent = await rig.chat.send({ ...ref(rig), isNew: false, text: "x", agent: CHOICE });
      assert.ok(!toAgent.started && "failure" in toAgent && toAgent.failure === "engine");
      const sessions = rig.snapshot.workspaces[0]?.sessions ?? [];
      sessions.splice(0, sessions.length, summary(rig, { agent: { provider: { id: "canned", name: "我的服务" }, modelId: "canned-model" } }));
      const toClaude = await rig.chat.send({ ...ref(rig), isNew: false, text: "x" });
      assert.ok(!toClaude.started && "failure" in toClaude && toClaude.failure === "engine");
      assert.equal(model.requests(), 0);
    } finally {
      await model.close();
      await rig.rig.cleanup();
    }
  });

  test("放不上执行器：失败是 runner，带上是哪一种；一轮都不起", async () => {
    const model = await cannedModel([]);
    const rig = await makeAgentRig(model.url, async () => {
      throw new Error("bun build failed");
    });
    try {
      const sent = await rig.chat.send({ ...ref(rig), isNew: true, text: "x", agent: CHOICE });
      assert.ok(!sent.started && "failure" in sent);
      assert.equal(sent.failure, "runner");
      assert.equal(sent.install, "build");
      assert.equal(rig.installs.at(-1)?.state.phase, "failed");
    } finally {
      await model.close();
      await rig.rig.cleanup();
    }
  });

  test("执行器被杀：回合失败码是 runner，原因是那句人话", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const steps: Step[] = [{ text: "开头" }, { hold: held }];
    const model = await cannedModel([steps]);
    const rig = await makeAgentRig(model.url);
    try {
      const sent = await rig.chat.send({ ...ref(rig), isNew: true, text: "x", agent: CHOICE });
      assert.ok(sent.started);
      await waitFor(async () => model.requests() >= 1, 20_000, "model asked");
      const pid = JSON.parse(await readFile(join(rig.rig.home, ".orbita-shared", "runs", SID, `${sent.turnId}.pid`), "utf8")) as { runnerPid: number };
      process.kill(pid.runnerPid, "SIGKILL");
      await settled(rig, sent.turnId);
      release();
      const read = await rig.chat.read(ref(rig));
      assert.ok(read.ok);
      assert.deepEqual(read.turnFailure, { turnId: sent.turnId, code: "runner", detail: "the runner stopped unexpectedly (killed by signal 9)" });
    } finally {
      release();
      await model.close();
      await rig.rig.cleanup();
    }
  });
});

describe("纯函数", () => {
  test("runner: 开头的失败归 runner，别的照旧", () => {
    assert.equal(classifyTurnFailure("t", "runner: the runner stopped unexpectedly (exit code 3)").code, "runner");
    assert.equal(classifyTurnFailure("t", "429 rate limited").code, "failed");
    assert.equal(classifyTurnFailure("t", "Failed to authenticate").code, "auth");
  });

  test("Orbita 的助手记录整条算已落盘：增量里同一条消息不再画一遍", () => {
    const line = JSON.stringify({ id: "m1", role: "assistant", content: [{ type: "thinking", thinking: "想" }, { type: "text", text: "说" }, { type: "text", text: " " }] });
    assert.deepEqual(persistedBlocksOf(line), { messageId: "m1", text: 1, thinking: 1 });
    assert.equal(persistedBlocksOf(JSON.stringify({ id: "u1", role: "user", content: [] })), null);
  });

  const dto = (overrides: Partial<ProviderDto> = {}): ProviderDto => ({
    id: "deepseek",
    displayName: "DeepSeek",
    endpoint: { api: "openai-completions", baseUrl: "https://api.example.invalid/v1" },
    auth: { scheme: "api_key", hasSecret: true, masked: "sk-…" },
    models: { declared: [{ id: "chat" }] },
    ...overrides,
  }) as ProviderDto;

  test("能带去互联电脑的服务：订阅登录、本机回环、关着、没这个型号的都拒，句子说得出是哪种", () => {
    assert.equal(agentProviderRefusal(dto(), "chat"), null);
    assert.match(agentProviderRefusal(dto({ auth: { scheme: "oauth", loggedIn: true, account: null } }), "chat") ?? "", /subscription/);
    assert.match(agentProviderRefusal(dto({ endpoint: { api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1" } }), "chat") ?? "", /this computer/);
    assert.match(agentProviderRefusal(dto({ disabled: true }), "chat") ?? "", /turned off/);
    assert.match(agentProviderRefusal(dto(), "other") ?? "", /no model/);
    assert.match(agentProviderRefusal(undefined, "chat") ?? "", /no longer/);
  });

  test("装配：拒的不去取密钥；取到的带名字与种类", async () => {
    let asked = 0;
    const secrets = async () => {
      asked += 1;
      return testProvider("https://api.example.invalid/v1");
    };
    const refused = await resolveAgentProvider(async () => [dto({ auth: { scheme: "oauth", loggedIn: true, account: null } })], secrets, "deepseek", "chat");
    assert.equal(refused.ok, false);
    assert.equal(asked, 0);
    const resolved = await resolveAgentProvider(async () => [dto()], secrets, "deepseek", "chat");
    assert.ok(resolved.ok);
    assert.equal(resolved.label.name, "DeepSeek");
    assert.equal(resolved.label.kind, "deepseek");
  });
});
