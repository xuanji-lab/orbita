/**
 * 包装进程报到（.started）晚于起回合那一等的时候：只有证据算没起来（留了 .err、或没报到就退了），等到时候了它还活着就是起了。
 * 「慢」由测试拿着账本锁摆出来（包装进程记 start 时卡住），不靠机器忙不忙。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { runnerPackage, testProvider } from "./agent-test-rig.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { HelperCallError } from "./helper-client.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { RemoteChatService } from "./chat-service.ts";
import type { RemoteConfig } from "./config.ts";
import { NO_NOTES } from "./notes.ts";
import { installRunner } from "./runner-install.ts";
import { POSIX_ONLY, holdLedgerLock, installFakeClaude, makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";
import { tailTurn } from "./turns.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";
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

/** 起不来之后：runs/ 里没有 .pid，那边不说有哪一次在起（attempts 都不是 started），这一轮的 tail 也不说在跑 */
async function assertNothingLeft(bench: Bench): Promise<void> {
  const names = await readdir(bench.runs).catch(() => []);
  assert.deepEqual(names.filter((name) => name.endsWith(".pid")), [], "没有留下 .pid");
  const starts = await bench.chat.turnStarts(bench.ref);
  assert.equal(starts.kind, "listed");
  if (starts.kind === "listed") assert.deepEqual(starts.attempts.filter((attempt) => attempt.started), [], "没有哪一次算在跑");
  for (const name of names.filter((each) => each.endsWith(".json"))) {
    const tail = await tailTurn(bench.rig.exec, "local", { sessionId: SID, turnId: name.slice(0, -5), offset: 0 }).catch(() => null);
    assert.ok(tail === null || tail.done, `${name}：不在跑`);
  }
}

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
      assert.ok(await there(join(bench.runs, `${sent.turnId}.pid`)), "还活着：早记的那份留着");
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
      await assertNothingLeft(bench);
      const second = await bench.chat.send({ ...bench.ref, isNew: true, text: "再来" });
      assert.ok(!("busy" in second), JSON.stringify(second));
      await lock.release();
      if (second.started) await ended(bench, second.turnId);
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("没报到就留下 .err、随即退出（claude 不在，不锁账本）：start-failed、带原话；没有留下 .pid，第二句不是 busy", async () => {
    const bench = await makeBench("missing");
    try {
      const sent = await bench.chat.send({ ...bench.ref, isNew: true, text: "第一句" });
      assert.equal(sent.started, false);
      if (!sent.started) assert.match("detail" in sent ? sent.detail : "", /No such file or directory/);
      await assertNothingLeft(bench);
      const second = await bench.chat.send({ ...bench.ref, isNew: true, text: "再来" });
      assert.ok(!("busy" in second), JSON.stringify(second));
    } finally {
      await bench.rig.cleanup();
    }
  });

  test("早记的 .pid 不比包装进程活得长：输给了它（已报到、做完、删了 .pid 才补上）当场删；做完还没退、留了 .err 还没退的，等它退了删；等到时候那一下刚好退了，算起不来", async () => {
    const bench = await makeBench("fake");
    try {
      const helperDir = join(bench.rig.home, ".orbita-shared", "bin");
      await bench.chat.turnStarts(bench.ref);
      const helper = join(helperDir, (await readdir(helperDir)).find((name) => name.startsWith("helper-") && name.endsWith(".py")) ?? "");
      const script = [
        "import importlib.util, json, os, subprocess, sys",
        "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
        "h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)",
        "runs = sys.argv[2]; os.makedirs(runs, exist_ok=True)",
        "out = {}",
        "real_exists = os.path.exists",
        "def late(turn_id, proc):",
        "    open(os.path.join(runs, turn_id + '.started'), 'w').close()",
        "    first = [True]",
        "    def exists(path):",
        "        if path.endswith(turn_id + '.started') and first[0]:",
        "            first[0] = False",
        "            return False",
        "        return real_exists(path)",
        "    os.path.exists = exists",
        "    try:",
        "        h.note_wrapper(runs, turn_id, proc, {'pid': proc.pid, 'pgid': proc.pid, 'turnId': turn_id})",
        "    finally:",
        "        os.path.exists = real_exists",
        "    return real_exists(os.path.join(runs, turn_id + '.pid'))",
        "gone = subprocess.Popen(['true']); gone.wait()",
        "out['exitedAfterNote'] = late('0000000000f1', gone)",
        "out['exitedAnswer'] = h.await_turn_start(runs, 'x' * 36, '0000000000f1', gone, 2)['started']",
        "out['exitedAfterAnswer'] = real_exists(os.path.join(runs, '0000000000f1.pid'))",
        "ending = subprocess.Popen(['sleep', '0.3'])",
        "out['endingAfterNote'] = late('0000000000f2', ending)",
        "out['endingAnswer'] = h.await_turn_start(runs, 'x' * 36, '0000000000f2', ending, 2)['started']",
        "out['endingAfterAnswer'] = real_exists(os.path.join(runs, '0000000000f2.pid'))",
        "class Dying:",
        "    def __init__(self, alive_polls):",
        "        done = subprocess.Popen(['true']); done.wait()",
        "        self.pid = done.pid; self.left = alive_polls",
        "    def poll(self):",
        "        self.left -= 1",
        "        return None if self.left >= 0 else 0",
        "def early(turn_id, proc):",
        "    with open(os.path.join(runs, turn_id + '.pid'), 'w') as handle:",
        "        json.dump({'pid': proc.pid, 'pgid': proc.pid, 'turnId': turn_id}, handle)",
        "def answer(turn_id, proc, wait):",
        "    try:",
        "        return h.await_turn_start(runs, 'x' * 36, turn_id, proc, wait)['started']",
        "    except h.HelperError as error:",
        "        return error.code",
        "err_proc = Dying(3); early('0000000000f3', err_proc)",
        "open(os.path.join(runs, '0000000000f3.err'), 'w').write('claude not found')",
        "out['errAnswer'] = answer('0000000000f3', err_proc, 2)",
        "out['errAfterAnswer'] = real_exists(os.path.join(runs, '0000000000f3.pid'))",
        "edge = Dying(1); early('0000000000f4', edge)",
        "out['deadlineDiedAnswer'] = answer('0000000000f4', edge, 0)",
        "out['deadlineDiedAfterAnswer'] = real_exists(os.path.join(runs, '0000000000f4.pid'))",
        "print(json.dumps(out))",
      ].join("\n");
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn("python3", ["-c", script, helper, join(bench.rig.root, "race-runs")], { env: { HOME: bench.rig.home, PATH: "/usr/bin:/bin" } });
        let text = "";
        child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", () => resolve(text.trim()));
      });
      assert.deepEqual(JSON.parse(out), {
        exitedAfterNote: false,
        exitedAnswer: true,
        exitedAfterAnswer: false,
        endingAfterNote: true,
        endingAnswer: true,
        endingAfterAnswer: false,
        errAnswer: "start-failed",
        errAfterAnswer: false,
        deadlineDiedAnswer: "start-failed",
        deadlineDiedAfterAnswer: false,
      });
    } finally {
      await bench.rig.cleanup();
    }
  });

  test("报到了、或留了 .err，包装进程却一直不退、也不换掉早记的 .pid：等到起回合那一等的时候就回（报到了 = 起了、回合 id 照回；.err = start-failed，不说没起来）；交轮次内容失败后那一等同样有时候", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbita-settle-"));
    try {
      const helper = join(root, "helper.py");
      await writeFile(helper, HELPER_SOURCE);
      const script = [
        "import importlib.util, json, os, subprocess, sys, time",
        "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
        "h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)",
        "runs = sys.argv[2]; os.makedirs(runs, exist_ok=True)",
        "class Lingering:",
        "    def __init__(self):",
        "        done = subprocess.Popen(['true']); done.wait()",
        "        self.pid = done.pid",
        "    def poll(self):",
        "        return None",
        "def early(turn_id, proc):",
        "    with open(os.path.join(runs, turn_id + '.pid'), 'w') as handle:",
        "        json.dump({'pid': proc.pid, 'pgid': proc.pid, 'turnId': turn_id}, handle)",
        "def answer(turn_id, proc, wait):",
        "    try:",
        "        return h.await_turn_start(runs, 'x' * 36, turn_id, proc, wait)",
        "    except h.HelperError as error:",
        "        return error.code",
        "out = {}",
        "started = Lingering(); early('0000000000a1', started)",
        "open(os.path.join(runs, '0000000000a1.started'), 'w').close()",
        "out['started'] = answer('0000000000a1', started, 0)",
        "failed = Lingering(); early('0000000000a2', failed)",
        "open(os.path.join(runs, '0000000000a2.err'), 'w').write('claude not found')",
        "out['err'] = answer('0000000000a2', failed, 0)",
        "out['wrapperGone'] = h.wrapper_gone_or_started(runs, '0000000000a3', Lingering(), time.time())",
        "print(json.dumps(out))",
      ].join("\n");
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn("python3", ["-c", script, helper, join(root, "runs")], { env: { HOME: join(root, "home"), PATH: "/usr/bin:/bin" } });
        let text = "";
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
        child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", () => {
          clearTimeout(watchdog);
          resolve(text.trim());
        });
      });
      assert.ok(out !== "", "the helper answered instead of waiting with no deadline");
      assert.deepEqual(JSON.parse(out), { started: { started: true, turnId: "0000000000a1" }, err: "start-failed", wrapperGone: false });
    } finally {
      await rm(root, { recursive: true, force: true });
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

  test("自有服务那一路、交轮次内容的那一下还没写完包装进程就没了：不说起了，记着它 pid 的 .pid 也不留", async () => {
    const bench = await makeBench("fake");
    const lock = await holdLedgerLock(bench.rig.home);
    try {
      const installed = await installRunner({ exec: bench.rig.exec, target: "local", source: async () => runnerPackage("#!/bin/sh\ncat > /dev/null\n"), onState: () => undefined });
      assert.ok(installed.ok);
      const starting = startAgentTurn(bench.rig.exec, "local", {
        dir: bench.ref.dir,
        sessionId: SID,
        prompt: "x".repeat(65_000),
        runner: installed.name,
        provider: testProvider("http://127.0.0.1:9/v1"),
        label: { name: "我的服务", kind: "openai" },
        modelId: "canned-model",
        thinkingLevel: "off",
        identityId: ME_ID,
      }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      let pid = 0;
      await waitFor(async () => {
        for (const name of await readdir(bench.runs).catch(() => [])) {
          if (!name.endsWith(".pid")) continue;
          const info = JSON.parse(await readFile(join(bench.runs, name), "utf8").catch(() => "{}")) as { pid?: unknown };
          if (typeof info.pid === "number") pid = info.pid;
        }
        return pid > 0;
      }, 5_000, "包装进程的 pid 记下了");
      process.kill(-pid, "SIGKILL");
      const outcome = await starting;
      assert.ok(!("value" in outcome) || !outcome.value.started, JSON.stringify(outcome));
      assert.deepEqual((await readdir(bench.runs)).filter((name) => name.endsWith(".pid")), [], "没有留下 .pid");
    } finally {
      await lock.release();
      await bench.rig.cleanup();
    }
  });

  test("自有服务那一路、agent/<id>/log.jsonl 是悬空软链：两次起回合都拒、点名它，不经它往别处写、不留 session.json；挪开后照常起", { skip: NO_SYMLINKS }, async () => {
    const bench = await makeBench("fake");
    try {
      const installed = await installRunner({ exec: bench.rig.exec, target: "local", source: async () => runnerPackage("#!/bin/sh\ncat > /dev/null\n"), onState: () => undefined });
      assert.ok(installed.ok);
      const sdir = join(bench.rig.home, ".orbita-shared", "agent", SID);
      await mkdir(sdir, { recursive: true });
      const elsewhere = join(bench.rig.home, "elsewhere");
      await mkdir(elsewhere);
      await symlink(join(elsewhere, "log.jsonl"), join(sdir, "log.jsonl"));
      const start = (): Promise<unknown> =>
        startAgentTurn(bench.rig.exec, "local", {
          dir: bench.ref.dir, sessionId: SID, prompt: "x", runner: installed.name, provider: testProvider("http://127.0.0.1:9/v1"),
          label: { name: "我的服务", kind: "openai" }, modelId: "canned-model", thinkingLevel: "off", identityId: ME_ID,
        }).then((value) => value, (error: unknown) => error);
      for (const round of [1, 2]) {
        const outcome = await start();
        assert.ok(outcome instanceof HelperCallError && outcome.code === "unreadable-file", `call ${String(round)}: ${String(outcome)}`);
        assert.match(outcome.detail, new RegExp(`agent/${SID}/log\\.jsonl exists but could not be read`));
        assert.equal(await there(join(elsewhere, "log.jsonl")), false, `call ${String(round)}: nothing written through the link`);
        assert.equal(await there(join(sdir, "session.json")), false, `call ${String(round)}`);
      }
      await rm(join(sdir, "log.jsonl"));
      const started = await start();
      assert.ok(typeof started === "object" && started !== null && Reflect.get(started, "started") === true, JSON.stringify(started));
      await waitFor(async () => (await ledger(bench.rig)).some((entry) => entry.kind === "turn"), 20_000, "这一轮做完");
    } finally {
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

/** 起回合那一路回话之前的每个等待循环都有时候：时候从 await_turn_start 的那一等（或交轮次内容的那一等）来 */
const TURN_START_PATH = ["cmd_start", "cmd_agent_start", "await_turn_start", "settle_wrapper_record", "wrapper_gone_or_started", "write_to_pipe", "note_wrapper", "forget_dead_wrapper"];

test("守卫：起回合那一路的 while 循环都看着 deadline", () => {
  const bodies = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of HELPER_SOURCE.split("\n")) {
    const head = /^def ([a-z_0-9]+)\(/.exec(line);
    if (head !== null) {
      current = [];
      bodies.set(head[1] ?? "", current);
    } else if (/^\S/.test(line)) current = null;
    else current?.push(line);
  }
  const loose: string[] = [];
  for (const name of TURN_START_PATH) {
    const body = bodies.get(name);
    assert.ok(body !== undefined, name);
    body.forEach((line, index) => {
      const loop = /^(\s*)while\b/.exec(line);
      if (loop === null) return;
      const indent = (loop[1] ?? "").length;
      const inside = [line];
      for (const next of body.slice(index + 1)) {
        if (next.trim() !== "" && next.search(/\S/) <= indent) break;
        inside.push(next);
      }
      if (!/deadline/.test(inside.join("\n"))) loose.push(`${name}: ${line.trim()}`);
    });
  }
  assert.deepEqual(loose, []);
});
