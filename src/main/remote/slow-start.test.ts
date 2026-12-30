/**
 * 包装进程报到（.started）晚于起回合那一等的时候：只有证据算没起来（留了 .err、或没报到就退了），等到时候了它还活着就是起了。
 * 「慢」由测试拿着账本锁摆出来（包装进程记 start 时卡住），不靠机器忙不忙。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { runnerPackage, testProvider } from "./agent-test-rig.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { RemoteChatService } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { NO_NOTES } from "./notes.ts";
import { installRunner } from "./runner-install.ts";
import { POSIX_ONLY, holdLedgerLock, installFakeClaude, makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";
import { tailTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";

const ME_ID = testPersonId("a");
const SID = "dddddddd-4444-4444-8444-dddddddddddd";
const HOST = "本地扮演的服务器";

interface Bench {
  rig: TestRig;
  chat: RemoteChatService;
  ref: { host: string; dir: string; sessionId: string };
  record: string;
  runs: string;
}

async function makeBench(claude: "fake" | "missing"): Promise<Bench> {
  const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "0" });
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  const record = join(rig.root, "record.txt");
  const fake = await installFakeClaude(rig, record);
  const claudePath = claude === "fake" ? fake : join(rig.root, "no-such-dir", "claude");
  const config: RemoteConfig = { hosts: [{ id: "local", name: HOST, ssh: "local", claudeConfigDir: null, claudePath, me: { id: ME_ID, name: "Alex" } }], links: [] };
  const snapshot: RemoteSnapshot = {
    workspaces: [{ id: "ws-000000000001", host: HOST, dir: workDir, name: "ddpm", me: ME_ID, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
  };
  const chat = new RemoteChatService({ exec: rig.exec, loadConfig: () => Promise.resolve(config), getSnapshot: () => snapshot, requestSidebarSync: () => undefined, intervalMs: 30 });
  return { rig, chat, ref: { host: HOST, dir: workDir, sessionId: SID }, record, runs: join(rig.home, ".orbita-shared", "runs", SID) };
}

async function ledger(rig: TestRig): Promise<{ kind?: string; sessionId?: string; turnId?: string }[]> {
  const text = await readFile(join(rig.home, ".orbita-shared", "ledger.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind?: string; sessionId?: string; turnId?: string });
}

const there = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

async function ended(bench: Bench, turnId: string): Promise<Awaited<ReturnType<RemoteChatService["turnOutcome"]>>> {
  let last: Awaited<ReturnType<RemoteChatService["turnOutcome"]>> = { state: "running" };
  await waitFor(async () => {
    last = await bench.chat.turnOutcome(bench.ref, turnId);
    return last.state === "ended";
  }, 20_000, "这一轮收尾");
  return last;
}

describe("包装进程报到晚于起回合那一等（账本锁着）", { skip: POSIX_ONLY }, () => {
  test("发话照样算起了、回合 id 照回，此刻它就在跑；第二句这时发是 busy、不起第二轮；放开后跟到做完，账本里只有一轮", async () => {
    const bench = await makeBench("fake");
    const lock = await holdLedgerLock(bench.rig.home);
    try {
      const sent = await bench.chat.send({ ...bench.ref, isNew: true, text: "第一句" });
      assert.ok(sent.started, JSON.stringify(sent));
      assert.equal(await there(join(bench.runs, `${sent.turnId}.started`)), false, "确实还没报到");
      assert.deepEqual(await bench.chat.turnOutcome(bench.ref, sent.turnId), { state: "running" });
      const read = await bench.chat.read(bench.ref);
      assert.ok(read.ok);
      if (read.ok) assert.equal(read.turn?.turnId, sent.turnId, "读记录时这一轮在跑");
      const second = await bench.chat.send({ ...bench.ref, isNew: false, text: "第二句" });
      assert.equal(second.started, false);
      if (!second.started) assert.ok("busy" in second, JSON.stringify(second));
      await lock.release();
      const outcome = await ended(bench, sent.turnId);
      assert.deepEqual(outcome.state === "ended" ? outcome.failure : "running", null);
      const turns = (await ledger(bench.rig)).filter((entry) => entry.sessionId === SID);
      assert.deepEqual(turns.map((entry) => entry.kind), ["start", "turn"], "只起过一轮");
      assert.ok(await there(bench.record), "claude 真的跑了");
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("报到晚、随后留下 .err（claude 不在）：发话算起了；放开后这一轮以失败收尾、原话带上，turnOutcome 与读记录的 turnFailure 都这么说", async () => {
    const bench = await makeBench("missing");
    const lock = await holdLedgerLock(bench.rig.home);
    try {
      const sent = await bench.chat.send({ ...bench.ref, isNew: true, text: "第一句" });
      assert.ok(sent.started, JSON.stringify(sent));
      await lock.release();
      const outcome = await ended(bench, sent.turnId);
      assert.equal(outcome.state, "ended");
      if (outcome.state === "ended") {
        assert.equal(outcome.failure?.code, "failed");
        assert.match(outcome.failure?.detail ?? "", /No such file or directory/);
        assert.notEqual(outcome.noOutput, true, "不是「没有输出、可能没起来」，是起不来、有原话");
      }
      const failures: { code: string; detail: string }[] = [];
      await waitFor(async () => {
        const read = await bench.chat.read(bench.ref);
        if (read.ok && read.turnFailure !== null && read.turnFailure !== undefined) failures.push(read.turnFailure);
        return failures.length > 0;
      }, 10_000, "读记录时报这一轮失败");
      assert.equal(failures[0]?.code, "failed");
      assert.match(failures[0]?.detail ?? "", /No such file or directory/);
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("包装进程在那一等之内就没了、没报到也没留 .err：还是起不来（start-failed），不当起了", async () => {
    const bench = await makeBench("fake");
    const lock = await holdLedgerLock(bench.rig.home);
    try {
      const sending = bench.chat.send({ ...bench.ref, isNew: true, text: "第一句" });
      let pid = 0;
      await waitFor(async () => {
        for (const name of await readdir(bench.runs).catch(() => [])) {
          if (!name.endsWith(".pid")) continue;
          const info = JSON.parse(await readFile(join(bench.runs, name), "utf8").catch(() => "{}")) as { pid?: unknown };
          if (typeof info.pid === "number") pid = info.pid;
        }
        return pid > 0;
      }, 1_500, "包装进程的 pid 记下了");
      process.kill(-pid, "SIGKILL");
      const sent = await sending;
      assert.equal(sent.started, false);
      if (!sent.started) assert.match("detail" in sent ? sent.detail : "", /turn failed to start/);
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("报到之前就停：停得下（包装进程整组停掉），claude 一次都没跑，放开后也不再起来", async () => {
    const bench = await makeBench("fake");
    const lock = await holdLedgerLock(bench.rig.home);
    try {
      const sent = await bench.chat.send({ ...bench.ref, isNew: true, text: "第一句" });
      assert.ok(sent.started, JSON.stringify(sent));
      const pid = (JSON.parse(await readFile(join(bench.runs, `${sent.turnId}.pid`), "utf8")) as { pid: number }).pid;
      const stopping = bench.chat.stop({ ...bench.ref, turnId: sent.turnId });
      await waitFor(async () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, 10_000, "包装进程停掉了");
      await lock.release();
      assert.deepEqual(await stopping, { stopped: true });
      await waitFor(async () => (await ledger(bench.rig)).some((entry) => entry.kind === "stop"), 10_000, "停的那一笔记下了");
      const tail = await tailTurn(bench.rig.exec, "local", { sessionId: SID, turnId: sent.turnId, offset: 0 }).catch(() => null);
      assert.ok(tail === null || tail.done, "不在跑了");
      assert.equal(await there(bench.record), false, "claude 没跑");
      assert.equal((await ledger(bench.rig)).some((entry) => entry.kind === "start"), false);
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("自有服务那一路（agent-start）：报到晚于那一等 → 起了、回合 id 照回；放开后照常做完", async () => {
    const bench = await makeBench("fake");
    const lock = await holdLedgerLock(bench.rig.home);
    try {
      const installed = await installRunner({ exec: bench.rig.exec, target: "local", source: async () => runnerPackage("#!/bin/sh\ncat > /dev/null\n"), onState: () => undefined });
      assert.ok(installed.ok);
      const started = await startAgentTurn(bench.rig.exec, "local", {
        dir: bench.ref.dir,
        sessionId: SID,
        prompt: "x",
        runner: installed.name,
        provider: testProvider("http://127.0.0.1:9/v1"),
        label: { name: "我的服务", kind: "openai" },
        modelId: "canned-model",
        thinkingLevel: "off",
        identityId: ME_ID,
      });
      assert.ok(started.started, JSON.stringify(started));
      assert.equal(await there(join(bench.runs, `${started.turnId}.started`)), false, "确实还没报到");
      assert.deepEqual(await bench.chat.turnOutcome(bench.ref, started.turnId), { state: "running" }, "报到之前问：在跑，不当没起来");
      await lock.release();
      await waitFor(async () => (await ledger(bench.rig)).some((entry) => entry.kind === "turn" && entry.turnId === started.turnId), 20_000, "这一轮做完");
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("没有输出文件、只留了 .err、包装进程也不在了：tail 回结束 + 那边的原话，不回「没有这一轮的输出」", async () => {
    const bench = await makeBench("fake");
    try {
      const turnId = "0000000000e1";
      await mkdir(bench.runs, { recursive: true, mode: 0o700 });
      await writeFile(join(bench.runs, `${turnId}.json`), "{}");
      await writeFile(join(bench.runs, `${turnId}.err`), "claude not found (tried PATH)");
      const tail = await tailTurn(bench.rig.exec, "local", { sessionId: SID, turnId, offset: 0 });
      assert.deepEqual(tail, { data: "", offset: 0, done: true, size: 0, failed: "claude not found (tried PATH)" });
    } finally {
      await bench.rig.cleanup();
    }
  });
});
