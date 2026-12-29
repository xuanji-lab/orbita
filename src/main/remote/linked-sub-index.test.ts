/**
 * 子会话记录（agent/<发起会话>/subs.json）的两条边：
 * - 条数上限只裁已经结束的：还在跑的哪怕是最早的一条也留着，查它的状态不会变成 not-found；
 * - 发起这一轮在 sub-start 半路被停、或已经结束而发起会话换了一轮在跑：起来的子会话不留在「已开始」，sub-start 回 parent-stopped。
 * 走生产同一条路：真的执行器、回环上的假模型、假 claude。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LinkedSubAgent } from "../../shared/linked-sub.ts";
import { cannedModel, runnerScript, runnerPackage, testProvider } from "./agent-test-rig.ts";
import { startAgentTurn } from "./agent-turns.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { installRunner } from "./runner-install.ts";
import { stopTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, installStreamingFakeClaude, makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";
import { childEnv } from "../../shared/test-env.test-util.ts";

const ME = { identityId: testPersonId("a") };
const PARENT = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CAP = 100;

const CLAUDE: LinkedSubAgent = { id: "claude-code", state: "usable", models: [{ id: "default", levels: [], isDefault: true }] };

interface SubEntry {
  sessionId: string;
  agent: string;
  title: string;
  at: number;
  turnId: string;
  stopped?: string;
}

async function prepare(rig: TestRig): Promise<{ workDir: string; runner: string; helper: string }> {
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME.identityId, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "测试工作区", ...ME });
  const installed = await installRunner({ exec: rig.exec, target: "local", source: async () => runnerPackage(runnerScript()), onState: () => undefined });
  assert.ok(installed.ok, JSON.stringify(installed));
  await installStreamingFakeClaude(rig, join(rig.root, "claude-argv.txt"));
  await writeFile(
    join(rig.home, "fake-plan.json"),
    JSON.stringify([
      { session: { type: "user", message: { role: "user", content: "task" } } },
      { out: { type: "system", subtype: "init" } },
      { sleep: 20 },
      { out: { type: "result", subtype: "success", is_error: false, result: "不会到这里" } },
    ]),
    "utf8",
  );
  return { workDir, runner: installed.name, helper: await ensureHelper(rig.exec, "local") };
}

async function liveParent(rig: TestRig, ctx: { workDir: string; runner: string }, url: string): Promise<string> {
  const parent = await startAgentTurn(rig.exec, "local", {
    dir: ctx.workDir,
    sessionId: PARENT,
    prompt: "起",
    runner: ctx.runner,
    provider: testProvider(url),
    label: { name: "我的服务", kind: "openai" },
    modelId: "canned-model",
    thinkingLevel: "off",
    ...ME,
    subAgents: [CLAUDE],
  });
  assert.ok(parent.started);
  return parent.turnId;
}

const shared = (rig: TestRig): string => join(rig.home, ".orbita-shared");

async function readSubs(rig: TestRig): Promise<SubEntry[]> {
  return (JSON.parse(await readFile(join(shared(rig), "agent", PARENT, "subs.json"), "utf8")) as { subs: SubEntry[] }).subs;
}

function sid(index: number): string {
  return `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
}

function turnOf(index: number): string {
  return index.toString(16).padStart(12, "0");
}

/** 记一条已经结束的（回合输出里有 result）或还在跑的（pid 文件指向一个活着的进程：跑测试的这个） */
async function seed(rig: TestRig, index: number, running: boolean): Promise<SubEntry> {
  const runs = join(shared(rig), "runs", sid(index));
  await mkdir(runs, { recursive: true });
  if (running) await writeFile(join(runs, `${turnOf(index)}.pid`), JSON.stringify({ pid: process.pid, turnId: turnOf(index) }));
  else await writeFile(join(runs, `${turnOf(index)}.ndjson`), `${JSON.stringify({ type: "result", is_error: false, result: `第 ${String(index)} 条的回答` })}\n`);
  return { sessionId: sid(index), agent: "claude-code", title: `第 ${String(index)} 条`, at: index, turnId: turnOf(index) };
}

/** 另一个进程持着 subs.lock，直到 release */
async function holdSubsLock(rig: TestRig): Promise<() => Promise<void>> {
  const path = join(shared(rig), "agent", PARENT, "subs.lock");
  const child = spawn("python3", ["-c", "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('held', flush=True)\nsys.stdin.read()\n", path], {
    stdio: ["pipe", "pipe", "ignore"],
    env: childEnv(),
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", () => resolve());
    child.on("error", reject);
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  let open = true;
  return async () => {
    if (open) child.stdin.end();
    open = false;
    await closed;
  };
}

async function exists(path: string): Promise<boolean> {
  return readFile(path).then(
    () => true,
    () => false,
  );
}

describe("子会话记录：上限不裁在跑的；发起这一轮半路被停不留下已开始的子会话", { skip: POSIX_ONLY }, () => {
  test(`记满 ${String(CAP)} 条时再起一条：裁的是最早一条已经结束的，最早那条还在跑的留着、照样查得到状态`, async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held }]]);
    try {
      const ctx = await prepare(rig);
      const parentTurn = await liveParent(rig, ctx, model.url);
      await waitFor(async () => model.requests() >= 1, 20_000, "parent turn is live");
      const entries: SubEntry[] = [];
      for (let index = 0; index < CAP; index += 1) entries.push(await seed(rig, index, index === 0 || index === 50));
      await mkdir(join(shared(rig), "agent", PARENT), { recursive: true });
      await writeFile(join(shared(rig), "agent", PARENT, "subs.json"), JSON.stringify({ subs: entries }));

      const started = await callHelper<{ sessionId: string; turnId: string }>(rig.exec, "local", ctx.helper, {
        cmd: "sub-start",
        args: { parentId: PARENT, agent: "claude-code", task: "第 101 条" },
      });
      const after = (await readSubs(rig)).map((entry) => entry.sessionId);
      assert.equal(after.length, CAP);
      assert.ok(after.includes(sid(0)), "the oldest entry is still running: kept");
      assert.ok(after.includes(sid(50)), "a running entry in the middle: kept");
      assert.ok(!after.includes(sid(1)), "the oldest finished entry made room");
      assert.equal(after.at(-1), started.sessionId);
      const state = await callHelper<{ done: boolean }>(rig.exec, "local", ctx.helper, {
        cmd: "sub-state",
        args: { parentId: PARENT, sessionId: sid(0), turnId: turnOf(0) },
      });
      assert.equal(state.done, false, "still running, and still found");
      await stopTurn(rig.exec, "local", { sessionId: started.sessionId, turnId: started.turnId, ...ME });
      release();
      await waitFor(async () => !(await exists(join(shared(rig), "runs", PARENT, `${parentTurn}.pid`))), 40_000, "parent turn ended");
    } finally {
      release();
      await model.close();
      await rig.cleanup();
    }
  });

  test("sub-start 在飞时停发起这一轮：sub-start 回 parent-stopped，记录里那条记作被停，不在跑", async () => {
    const rig = await makeTestRig();
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held }]]);
    let unlock: () => Promise<void> = async () => undefined;
    let started: { sessionId: string; turnId: string } | null = null;
    try {
      const ctx = await prepare(rig);
      const parentTurn = await liveParent(rig, ctx, model.url);
      await waitFor(async () => model.requests() >= 1, 20_000, "parent turn is live");
      await mkdir(join(shared(rig), "agent", PARENT), { recursive: true });
      // sub-start 过了「发起这一轮在跑」那一关、卡在 subs.lock 上；这时停发起这一轮
      unlock = await holdSubsLock(rig);
      const subStart = callHelper<{ sessionId: string; turnId: string }>(rig.exec, "local", ctx.helper, {
        cmd: "sub-start",
        args: { parentId: PARENT, agent: "claude-code", task: "半路" },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      let stopDone = false;
      const stop = stopTurn(rig.exec, "local", { sessionId: PARENT, turnId: parentTurn, ...ME }).finally(() => (stopDone = true));
      const marker = join(shared(rig), "runs", PARENT, `${parentTurn}.stopping`);
      await waitFor(async () => stopDone || (await exists(marker)), 20_000, "the stop is under way");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      assert.equal(stopDone, false, "the stop reads the record under subs.lock: it waits for the sub-start that holds it");
      await unlock();
      const [outcome, stopped] = await Promise.all([subStart, stop]);
      if (outcome.ok) started = outcome.value;
      assert.equal(stopped.stopped, true);
      assert.ok(!outcome.ok, `sub-start must not report a sub-session started behind a stopped turn: ${JSON.stringify(outcome)}`);
      assert.ok(outcome.error instanceof HelperCallError && outcome.error.code === "parent-stopped", String(outcome.error));
      const subs = await exists(join(shared(rig), "agent", PARENT, "subs.json")) ? await readSubs(rig) : [];
      for (const entry of subs) {
        assert.equal(entry.stopped, entry.turnId, `recorded as stopped: ${JSON.stringify(entry)}`);
        await waitFor(async () => !(await exists(join(shared(rig), "runs", entry.sessionId, `${entry.turnId}.pid`))), 20_000, "the sub-session's turn is gone");
      }
    } finally {
      await unlock();
      if (started !== null) await stopTurn(rig.exec, "local", { sessionId: started.sessionId, turnId: started.turnId, ...ME }).catch(() => undefined);
      release();
      await model.close();
      await rig.cleanup();
    }
  });

  test("sub-start 在飞时要它的那一轮结束了、发起会话已经在跑下一轮：sub-start 回 parent-stopped，子会话记作被停、真的停了", async () => {
    const rig = await makeTestRig();
    let release1: () => void = () => undefined;
    let release2: () => void = () => undefined;
    const held1 = new Promise<void>((done) => (release1 = done));
    const held2 = new Promise<void>((done) => (release2 = done));
    const model = await cannedModel([[{ text: "等着" }, { hold: held1 }], [{ text: "下一轮" }, { hold: held2 }]]);
    let unlock: () => Promise<void> = async () => undefined;
    let started: { sessionId: string; turnId: string } | null = null;
    try {
      const ctx = await prepare(rig);
      const firstTurn = await liveParent(rig, ctx, model.url);
      await waitFor(async () => model.requests() >= 1, 20_000, "first parent turn is live");
      await mkdir(join(shared(rig), "agent", PARENT), { recursive: true });
      // sub-start 认过第一轮在跑、卡在 subs.lock 上；这时第一轮自己结束（不是停），第二轮起来
      unlock = await holdSubsLock(rig);
      const subStart = callHelper<{ sessionId: string; turnId: string }>(rig.exec, "local", ctx.helper, {
        cmd: "sub-start",
        args: { parentId: PARENT, agent: "claude-code", task: "上一轮要的" },
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      release1();
      await waitFor(async () => !(await exists(join(shared(rig), "runs", PARENT, `${firstTurn}.pid`))), 40_000, "first parent turn ended");
      const secondTurn = await liveParent(rig, ctx, model.url);
      assert.notEqual(secondTurn, firstTurn);
      await waitFor(async () => model.requests() >= 2, 20_000, "second parent turn is live");
      assert.equal(await exists(join(shared(rig), "runs", PARENT, `${firstTurn}.stopping`)), false, "nobody stopped the first turn");
      await unlock();
      const outcome = await subStart;
      if (outcome.ok) started = outcome.value;
      assert.ok(!outcome.ok, `a sub-session asked for by a turn that is over must not be reported as started: ${JSON.stringify(outcome)}`);
      assert.ok(outcome.error instanceof HelperCallError && outcome.error.code === "parent-stopped", String(outcome.error));
      const subs = await readSubs(rig);
      assert.equal(subs.length, 1, JSON.stringify(subs));
      const entry = subs[0];
      assert.ok(entry !== undefined);
      assert.equal(entry.stopped, entry.turnId, "recorded as stopped");
      // 假 claude 这一轮要睡 20 秒：10 秒内 pid 文件没了 = 是被停掉的，不是自己跑完的
      await waitFor(async () => !(await exists(join(shared(rig), "runs", entry.sessionId, `${entry.turnId}.pid`))), 10_000, "the sub-session was actually stopped");
      release2();
      await waitFor(async () => !(await exists(join(shared(rig), "runs", PARENT, `${secondTurn}.pid`))), 40_000, "second parent turn ended");
    } finally {
      await unlock();
      if (started !== null) await stopTurn(rig.exec, "local", { sessionId: started.sessionId, turnId: started.turnId, ...ME }).catch(() => undefined);
      release1();
      release2();
      await model.close();
      await rig.cleanup();
    }
  });
});
