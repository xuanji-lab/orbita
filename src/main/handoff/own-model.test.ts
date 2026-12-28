/**
 * 交接在这个人自己的模型上跑（Claude Code 用不了时）：真的对话区服务、真的助手、假执行器（真回合引擎）、回环上的假模型。
 * 互联电脑由测试进程在临时 home 下扮演，ssh 换成本机 sh。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelEvent } from "../../shared/agent-ipc.ts";
import type { ProviderDto } from "../../shared/provider.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { ChannelStore } from "../channel/store.ts";
import { cannedModel, runnerPackage, runnerScript, testProvider, TEST_KEY, type Step } from "../remote/agent-test-rig.ts";
import { RemoteChatService } from "../remote/chat-service.ts";
import type { RemoteConfig } from "../remote/config.ts";
import { callHelper, ensureHelper } from "../remote/helper-client.ts";
import { NO_NOTES } from "../remote/notes.ts";
import type { RunnerSource } from "../remote/runner-install.ts";
import type { SshExecRequest } from "../remote/ssh-exec.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, waitFor } from "../remote/test-rig.ts";
import { addRemoteWorkspace } from "../remote/workspaces.ts";
import { realHandoffCloud } from "./cloud.ts";
import { HandoffService } from "./service.ts";
import { HandoffStore } from "./store.ts";

const ME_ID = testPersonId("a");
const HOST = "团队电脑";
const PARENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** 这个账号下没有 Claude Code：python3 在、claude 不在 */
const NO_CLAUDE: CloudProbe = {
  reachable: true,
  me: null,
  people: [],
  home: "/home/team",
  claudePath: null,
  python3: true,
  os: "linux",
  loginDirs: [],
  loginDir: null,
};

/** 菜单里那家：地址写成外面的（回环的会被挑服务的口径拿掉）；真去请求的地址由 resolveAgentProvider 给，指着回环上的假模型 */
const CANNED_DTO: ProviderDto = {
  id: "canned",
  displayName: "我的服务",
  endpoint: { baseUrl: "https://canned.example.test/v1", api: "openai-completions" },
  auth: { scheme: "api_key", hasSecret: true, masked: "sk-…5d1f" },
  models: { declared: [{ id: "canned-model" }] },
};

function parentMeta(): SessionMeta {
  return {
    id: PARENT,
    title: "论文复现",
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    workspaceId: null,
    providerId: "canned",
    modelId: "canned-model",
    thinkingLevel: "off",
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

async function filesUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  await walk(root);
  return out;
}

async function keyIn(paths: readonly string[]): Promise<string[]> {
  const hits: string[] = [];
  for (const path of paths) {
    if ((await stat(path)).size > 32 * 1024 * 1024) continue;
    if ((await readFile(path)).includes(TEST_KEY)) hits.push(path);
  }
  return hits;
}

async function makeHandoffRig(replies: Step[][], source: RunnerSource = async () => runnerPackage(runnerScript())) {
  const model = await cannedModel(replies);
  const rig = await makeTestRig();
  const local = await mkdtemp(join(tmpdir(), "orbita-handoff-own-"));
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  const commands: string[] = [];
  const exec = (request: SshExecRequest) => {
    commands.push(request.command);
    return rig.exec(request);
  };
  const config: RemoteConfig = { hosts: [{ id: "local", name: HOST, ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: ME_ID, name: "Alex" } }], links: [] };
  const snapshot: RemoteSnapshot = {
    workspaces: [{ id: "ws-000000000001", host: HOST, dir: workDir, name: "ddpm", me: ME_ID, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
  };
  const chat = new RemoteChatService({
    exec,
    loadConfig: () => Promise.resolve(config),
    getSnapshot: () => snapshot,
    requestSidebarSync: () => undefined,
    intervalMs: 30,
    resolveAgentProvider: async () => ({ ok: true, secrets: testProvider(model.url), label: { name: "我的服务", kind: "openai" } }),
    runnerSource: source,
  });
  const channels = new ChannelStore(join(local, "channels"));
  const channelEvents: ChannelEvent[] = [];
  const service = new HandoffService({
    store: new HandoffStore(join(local, "handoffs.json")),
    cloud: realHandoffCloud({ listing: () => Promise.resolve({ workspaces: snapshot.workspaces }), chat, probe: () => Promise.resolve(NO_CLAUDE) }),
    channels,
    sessions: { readMeta: (id) => Promise.resolve(id === PARENT ? parentMeta() : null), recordPath: (id) => join(local, `${id}.jsonl`) },
    broadcastChannel: (event) => channelEvents.push(event),
    broadcast: () => undefined,
    providers: () => Promise.resolve([CANNED_DTO]),
  });
  const cleanup = async (): Promise<void> => {
    await model.close();
    await rig.cleanup();
    await rm(local, { recursive: true, force: true });
  };
  return { model, rig, local, workDir, commands, service, channelEvents, cleanup };
}

/** 把 console 的输出接下来（测完放回去）：密钥不许出现在日志里 */
function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const grab = (...args: unknown[]): void => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg))).join(" "));
  };
  console.log = grab;
  console.warn = grab;
  console.error = grab;
  console.info = grab;
  return { lines, restore: () => Object.assign(console, saved) };
}

async function settledOnce(service: HandoffService, kind: string, events: ChannelEvent[]): Promise<void> {
  await waitFor(
    async () => {
      await service.checkAll(true);
      return events.some((event) => event.type === "message" && event.message.from === "child" && event.message.kind === kind);
    },
    30_000,
    `hand-off ${kind}`,
  );
}

describe("交给互联电脑：这个账号没有 Claude Code，用我自己的服务跑", { skip: POSIX_ONLY }, () => {
  test("起在我的服务上、记作智能体起的、做完照常交回；续同一条同一个引擎；密钥不落在本机的账、通道、日志与那边的任何文件里", async () => {
    let speak = (): void => undefined;
    const silent = new Promise<void>((resolve) => (speak = resolve));
    const h = await makeHandoffRig([
      [{ hold: silent }, { text: "要用 v1 还是 v2？\nORBITA-STATUS: blocked — v1 还是 v2？" }],
      [{ text: "用 v2 跑完了。\nORBITA-STATUS: done" }],
    ]);
    const logs = captureConsole();
    try {
      const outcome = await h.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
      assert.equal(outcome.ok, true, outcome.ok ? "" : outcome.error);
      if (!outcome.ok || outcome.card === null) return;
      const id = outcome.card.handoffId;
      const sessionId = outcome.card.sessionId;
      assert.match(outcome.text, /own model service "我的服务" with model "canned-model"/);

      const owners = JSON.parse(await readFile(join(h.rig.home, ".orbita-shared", "owners.json"), "utf8")) as { owners: { sessionId: string; id: string; via?: string }[] };
      const owner = owners.owners.find((entry) => entry.sessionId === sessionId);
      assert.equal(owner?.id, ME_ID);
      assert.equal(owner?.via, "agent");
      const helperPath = await ensureHelper(h.rig.exec, "local");
      const listed = await callHelper<{ workspaces: { sessions: { id: string; byAgent?: boolean; agent?: unknown; author?: { id: string } | null }[] }[] }>(h.rig.exec, "local", helperPath, {
        cmd: "list",
        args: { identityId: ME_ID },
      });
      const row = listed.workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.id === sessionId);
      assert.equal(row?.byAgent, true, "teammates see it as started by the agent");
      assert.equal(row?.author?.id, ME_ID, "signed as the person");
      assert.deepEqual(row?.agent, { provider: { name: "我的服务", kind: "openai", id: "canned" }, modelId: "canned-model", thinkingLevel: "off" });
      const ledger = await readFile(join(h.rig.home, ".orbita-shared", "ledger.jsonl"), "utf8");
      assert.ok(ledger.split("\n").some((line) => line.includes(sessionId) && line.includes('"kind": "start"') && line.includes('"via": "agent"')), ledger);

      await waitFor(async () => h.model.requests() === 1, 20_000, "the model was asked");
      await h.service.checkAll(true);
      assert.equal((await h.service.views(PARENT))[0]?.state, "running", "a turn whose model has not spoken yet is still running, not failed");
      speak();
      await settledOnce(h.service, "question", h.channelEvents);
      const views = await h.service.views(PARENT);
      assert.equal(views[0]?.state, "blocked");
      assert.deepEqual(views[0]?.agent, { providerName: "我的服务", modelId: "canned-model" });

      const replied = await h.service.reply(PARENT, id, "用 v2", "model");
      assert.equal(replied.ok, true, replied.ok ? "" : replied.error);
      await settledOnce(h.service, "done", h.channelEvents);
      assert.equal(h.model.requests(), 2);
      assert.ok(h.model.authorizations.every((header) => header === `Bearer ${TEST_KEY}`), "each turn carried the key to the model");
      const sessions = (await readdir(join(h.rig.home, ".orbita-shared", "agent"))).filter((name) => /^[0-9a-f-]{36}$/.test(name));
      assert.deepEqual(sessions, [sessionId], "the reply continued the same own-model session");

      const status = await h.service.handle(PARENT, { action: "status", handoffId: id });
      assert.equal(status.ok, true);
      if (status.ok) assert.match(status.text, /finished/);

      assert.deepEqual(await keyIn(await filesUnder(h.local)), [], "not in the hand-off ledger or channel files on this device");
      assert.deepEqual(await keyIn(await filesUnder(h.rig.home)), [], "not in any file on the linked computer");
      assert.ok(!h.commands.some((command) => command.includes(TEST_KEY)), "never on a command line");
      assert.ok(!logs.lines.some((line) => line.includes(TEST_KEY)), "never logged");
      const stored = await readFile(join(h.local, "handoffs.json"), "utf8");
      assert.match(stored, /"providerId": ?"canned"/);
    } finally {
      logs.restore();
      await h.cleanup();
    }
  });

  test("执行器放不上：runner 失败，本机不记这条、那边没有在跑的", async () => {
    const h = await makeHandoffRig([], async () => {
      throw new Error("bun build failed");
    });
    try {
      const outcome = await h.service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.match(outcome.error, /The Orbita runner could not be put on the linked computer "团队电脑"/);
      assert.deepEqual(await h.service.views(PARENT), []);
      assert.equal(await h.service.hasRunning(), false);
      assert.equal(h.channelEvents.length, 0);
      assert.equal(h.model.requests(), 0);
      assert.deepEqual(await filesUnder(join(h.rig.home, ".orbita-shared", "runs")), []);
    } finally {
      await h.cleanup();
    }
  });
});
