/**
 * 验收矩阵 S6b：交接在这个人自己的模型服务上跑（这个账号没有 Claude Code），续一轮时那边的 agent/<会话>/session.json 读不出来。
 * 正常 → 弄坏 → 续一轮（第一次）→ 什么都不改再续（第二次）→ 修好 → 同一句再发、回话丢了 → 凭请求 id 认出那一轮、照常交回。
 * 真的对话区服务、真的助手、真的执行器（回合引擎）、回环上的假模型；互联电脑是临时 HOME，ssh 换成本机 sh。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelEvent } from "../../shared/agent-ipc.ts";
import type { ProviderDto } from "../../shared/provider.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { ChannelStore } from "../channel/store.ts";
import { cannedModel, runnerPackage, runnerScript, testProvider } from "../remote/agent-test-rig.ts";
import { RemoteChatService } from "../remote/chat-service.ts";
import type { RemoteConfig } from "../remote/config.ts";
import { NO_NOTES } from "../remote/notes.ts";
import type { SshExecRequest, SshExecResult } from "../remote/ssh-exec.ts";
import { HELPER_WAIT_MS, orAbsent } from "../remote/scenario-rig.test-util.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, waitFor } from "../remote/test-rig.ts";
import { addRemoteWorkspace } from "../remote/workspaces.ts";
import { realHandoffCloud } from "./cloud.ts";
import { HandoffService } from "./service.ts";
import { HandoffStore } from "./store.ts";

const ME_ID = testPersonId("a");
const HOST = "团队电脑";
const PARENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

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

const OWN_SERVICE: ProviderDto = {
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

const LOST: SshExecResult = { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection timed out", timedOut: false, spawnError: null };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 这个测试经助手起的包装进程都退出（等不到就按它们的进程组收掉，并让测试失败） */
async function settleWrappers(home: string): Promise<void> {
  const runs = join(home, ".orbita-shared", "runs");
  const wrappers = async (): Promise<{ pid: number; pgid: number }[]> => {
    const out: { pid: number; pgid: number }[] = [];
    for (const sid of await orAbsent(readdir(runs), [] as string[])) {
      for (const name of await orAbsent(readdir(join(runs, sid)), [] as string[])) {
        if (!name.endsWith(".pid")) continue;
        const info = JSON.parse(await readFile(join(runs, sid, name), "utf8").catch(() => "{}")) as { pid?: unknown; pgid?: unknown };
        if (typeof info.pid === "number" && typeof info.pgid === "number") out.push({ pid: info.pid, pgid: info.pgid });
      }
    }
    return out;
  };
  try {
    await waitFor(async () => (await wrappers()).every((entry) => !alive(entry.pid)), HELPER_WAIT_MS, "every wrapper this test started has exited");
  } catch (cause) {
    for (const entry of await wrappers()) if (alive(entry.pid)) process.kill(-entry.pgid, "SIGKILL");
    throw cause;
  }
}

describe("S6b · 我的服务上的交接，续一轮撞上读不出来的 session.json", { skip: POSIX_ONLY }, () => {
  test("S6b · session.json 读不出 · 第一次、第二次都在起进程前拒、说没起来并点名那份文件 · 修好后同一句再发、回话丢了，凭 id 交回", async () => {
    const model = await cannedModel([[{ text: "第一轮跑完了。\nORBITA-STATUS: done" }], [{ text: "修好后这一轮跑完了。\nORBITA-STATUS: done" }]]);
    const rig = await makeTestRig();
    const local = await mkdtemp(join(realpathSync(tmpdir()), "orbita-s6b-"));
    try {
      const workDir = join(rig.home, "proj");
      await mkdir(workDir, { recursive: true });
      await nameOnRig(rig, ME_ID, "Alex");
      await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
      const lose = { nextAgentStart: false };
      const exec = async (request: SshExecRequest): Promise<SshExecResult> => {
        const result = await rig.exec(request);
        if (lose.nextAgentStart && request.stdin?.startsWith('{"cmd":"agent-start"') === true) {
          lose.nextAgentStart = false;
          return LOST;
        }
        return result;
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
        runnerSource: async () => runnerPackage(runnerScript()),
      });
      const events: ChannelEvent[] = [];
      const service = new HandoffService({
        store: new HandoffStore(join(local, "handoffs.json")),
        cloud: realHandoffCloud({ listing: () => Promise.resolve({ workspaces: snapshot.workspaces }), chat, probe: () => Promise.resolve(NO_CLAUDE) }),
        channels: new ChannelStore(join(local, "channels")),
        sessions: { readMeta: (id) => Promise.resolve(id === PARENT ? parentMeta() : null), recordPath: (id) => join(local, `${id}.jsonl`) },
        broadcastChannel: (event) => events.push(event),
        broadcast: () => undefined,
        providers: () => Promise.resolve([OWN_SERVICE]),
      });
      const done = (): string[] => events.flatMap((event) => (event.type === "message" && event.message.from === "child" && event.message.kind === "done" ? [event.message.text] : []));
      const shared = join(rig.home, ".orbita-shared");
      const ledger = async (): Promise<{ kind?: string; sessionId?: string; requestId?: string }[]> =>
        (await orAbsent(readFile(join(shared, "ledger.jsonl"), "utf8"), ""))
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as { kind?: string; sessionId?: string; requestId?: string });
      /** 那边第 count 轮做完了（只读本地盘上的账本）再问交接服务：等的时候不一趟趟起助手去问 */
      const handedBack = async (sessionId: string, count: number, what: string): Promise<void> => {
        await waitFor(async () => (await ledger()).filter((entry) => entry.kind === "turn" && entry.sessionId === sessionId).length >= count, HELPER_WAIT_MS, `${what}: the turn ended there`);
        await waitFor(
          async () => {
            await service.checkAll(true);
            return done().length >= count;
          },
          HELPER_WAIT_MS,
          what,
        );
      };

      const outcome = await service.handle(PARENT, { action: "start", workspace: "ddpm", title: "跑消融", brief: "在 proj 里跑三组消融" });
      assert.ok(outcome.ok && outcome.card !== null, JSON.stringify(outcome));
      const { handoffId: id, sessionId } = outcome.card;
      await handedBack(sessionId, 1, "normal: the first turn is handed back");

      const starts = async (): Promise<{ requestId?: string }[]> => (await ledger()).filter((entry) => entry.kind === "start" && entry.sessionId === sessionId);
      const payloads = async (): Promise<string[]> => (await orAbsent(readdir(join(shared, "runs", sessionId)), [] as string[])).filter((name) => name.endsWith(".json")).sort();
      const sessionFile = join(shared, "agent", sessionId, "session.json");
      const good = await readFile(sessionFile, "utf8");
      await writeFile(sessionFile, "{ not json");
      const startsBefore = await starts();
      const payloadsBefore = await payloads();
      const asked = model.requests();

      for (const call of ["call 1", "call 2"]) {
        const refused = await service.reply(PARENT, id, "再跑一组", "model");
        assert.equal(refused.ok, false, `${call}: refused`);
        if (!refused.ok) {
          assert.ok(refused.error.includes(`agent/${sessionId}/session.json`), `${call}: names the file: ${refused.error}`);
          assert.match(refused.error, /Nothing (is running|was started)/, `${call}: says it did not start: ${refused.error}`);
          assert.doesNotMatch(refused.error, /Not confirmed|could not confirm/i, `${call}: not left unconfirmed`);
        }
        const stored = JSON.parse(await readFile(join(local, "handoffs.json"), "utf8")) as { handoffs: { sending?: unknown; failure?: { code: string } }[] };
        assert.equal(stored.handoffs.length, 1, `${call}: the hand-off is still recorded`);
        assert.equal(stored.handoffs[0]?.sending, undefined, `${call}: no unconfirmed send is kept`);
        assert.deepEqual(await starts(), startsBefore, `${call}: no new start line`);
        assert.deepEqual(await payloads(), payloadsBefore, `${call}: no new run payload`);
        assert.equal(model.requests(), asked, `${call}: the model was not asked`);
        assert.equal(done().length, 1, `${call}: nothing else handed back`);
      }

      await writeFile(sessionFile, good);
      lose.nextAgentStart = true;
      const again = await service.reply(PARENT, id, "再跑一组", "model");
      assert.equal(again.ok, false, "repaired: the reply is lost, so it is unconfirmed until the ledger says which turn");
      const sending = (JSON.parse(await readFile(join(local, "handoffs.json"), "utf8")) as { handoffs: { sending?: { requestId?: string } }[] }).handoffs[0]?.sending;
      assert.ok(sending?.requestId !== undefined, "the send carries its request id");
      await handedBack(sessionId, 2, "repaired: the turn is recognised by its request id and handed back");
      assert.equal((await starts()).at(-1)?.requestId, sending.requestId);
      assert.match(done().at(-1) ?? "", /修好后这一轮跑完了/);
    } finally {
      await settleWrappers(rig.home).finally(async () => {
        await model.close();
        await rig.cleanup();
        await rm(local, { recursive: true, force: true });
      });
    }
  });
});
