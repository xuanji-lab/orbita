/**
 * 会话的主人（助手的 owners.json）：账本再长也丢不了主人；列表的署名与续 / 停的拒绝同一份；
 * 两个人同时新开同一个 id 只有一个主人；用过的 id（命令行开的会话）不能靠「新开」认领。
 * 走生产同一条命令路径（本地 shell 执行器 + 假 claude），HOME 是临时目录。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { startTurn, stopTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { installFakeClaude, makeTestRig, nameOnRig, ownSessionOnRig, sleep, testPersonId, type TestRig } from "./test-rig.ts";

const ME = { identityId: testPersonId("a") };
const SAM = { identityId: testPersonId("b") };
const ALEX = { id: ME.identityId, name: "Alex" };
/** 助手读账本的尾窗（helper.ts 的 LEDGER_TAIL_BYTES） */
const LEDGER_TAIL_BYTES = 4 * 1024 * 1024;

const notOwner = (error: unknown): boolean => error instanceof HelperCallError && error.code === "not-owner";

async function prepare(rig: TestRig): Promise<{ workDir: string; claudePath: string; record: string }> {
  const workDir = join(rig.root, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME.identityId, "Alex");
  await nameOnRig(rig, SAM.identityId, "Sam");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "测试工作区", ...ME });
  const record = join(rig.root, "record.txt");
  const claudePath = await installFakeClaude(rig, record);
  return { workDir: await realpath(workDir), claudePath, record };
}

/** 往账本尾巴上追加超过一个尾窗的别的会话的记录：之前的 start 全部出窗 */
async function pushLedgerPastWindow(rig: TestRig): Promise<void> {
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true, mode: 0o700 });
  const filler = `${JSON.stringify({ t: 2, sessionId: "ffffffff-0000-4000-8000-ffffffffffff", turnId: "ffffffffffff", kind: "turn", by: { id: SAM.identityId }, cwd: "/x", title: "x".repeat(120) })}\n`;
  const count = Math.ceil((LEDGER_TAIL_BYTES + 65536) / Buffer.byteLength(filler));
  await appendFile(join(shared, "ledger.jsonl"), filler.repeat(count), { mode: 0o600 });
}

/** 一条摆在 ~/.claude/projects 下的会话文件（命令行 / 别的工具开的样子） */
async function writeTranscript(projectsRoot: string, sessionId: string, cwd: string): Promise<void> {
  const dir = join(projectsRoot, "-proj");
  await mkdir(dir, { recursive: true });
  const line = { type: "user", message: { role: "user", content: "在终端里开的" }, cwd, sessionId };
  await writeFile(join(dir, `${sessionId}.jsonl`), `${JSON.stringify(line)}\n`, "utf8");
}

/** list 里各会话的署名（会话 id → author） */
async function listedAuthors(rig: TestRig): Promise<Map<string, unknown>> {
  const helperPath = await ensureHelper(rig.exec, "local");
  const data = await callHelper<{ workspaces: { sessions: { id: string; author: unknown }[] }[] }>(rig.exec, "local", helperPath, {
    cmd: "list",
    args: ME,
  });
  return new Map(data.workspaces.flatMap((workspace) => workspace.sessions.map((session) => [session.id, session.author] as const)));
}

async function ownersFile(rig: TestRig): Promise<{ sessionId: string; id: string }[]> {
  const raw = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "owners.json"), "utf8")) as { owners: { sessionId: string; id: string }[] };
  return raw.owners;
}

/** 另起一个进程拿住 owners.lock（flock，与助手同一种锁），release 时放开 */
async function holdOwnersLock(rig: TestRig): Promise<{ release: () => Promise<void> }> {
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true, mode: 0o700 });
  const script = "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('locked', flush=True)\nsys.stdin.read()\n";
  const child = spawn("python3", ["-c", script, join(shared, "owners.lock")], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve());
  });
  return {
    release: () =>
      new Promise((resolve) => {
        child.once("close", () => resolve());
        child.stdin.end();
      }),
  };
}

describe("会话的主人（owners.json，2026-12-19）", () => {
  test("账本长过尾窗之后主人还在：主人照样能续、能停，别人照样被拒，列表照样署名；改版前就出了窗的那条一直未署名", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "30" });
    try {
      const SID_NEW = "aaaaaaaa-2222-4222-8222-000000000001"; // 新助手开的：起回合时直接登记
      const SID_OLD = "aaaaaaaa-2222-4222-8222-000000000002"; // 老助手开的：只在账本里，list 时补登记
      const SID_LOST = "aaaaaaaa-2222-4222-8222-000000000003"; // 新助手第一次跑之前第一个 start 就出了窗
      await ownSessionOnRig(rig, SID_LOST, ME.identityId);
      await pushLedgerPastWindow(rig);
      const { workDir, claudePath } = await prepare(rig);
      await ownSessionOnRig(rig, SID_OLD, ME.identityId);
      const projects = join(rig.home, ".claude", "projects");
      for (const sid of [SID_OLD, SID_LOST]) await writeTranscript(projects, sid, workDir);

      // 新开（id 没用过）；开完摆上会话文件，扮演 claude 落盘
      const first = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_NEW, prompt: "我开的", claudePath, ...ME });
      assert.ok(first.started);
      assert.equal((await stopTurn(rig.exec, "local", { sessionId: SID_NEW, turnId: first.turnId, ...ME })).stopped, true);
      await writeTranscript(projects, SID_NEW, workDir);

      const before = await listedAuthors(rig);
      assert.deepEqual(before.get(SID_NEW), ALEX);
      assert.deepEqual(before.get(SID_OLD), ALEX); // 账本尾窗里有 → 补进 owners.json
      assert.equal(before.get(SID_LOST), null); // 改版前就出了窗：补不回来

      await pushLedgerPastWindow(rig); // SID_NEW / SID_OLD 的第一个 start 也出窗了

      const after = await listedAuthors(rig);
      assert.deepEqual(after.get(SID_NEW), ALEX);
      assert.deepEqual(after.get(SID_OLD), ALEX);
      assert.equal(after.get(SID_LOST), null);
      for (const sid of [SID_NEW, SID_OLD]) {
        const resumed = await startTurn(rig.exec, "local", { dir: workDir, sessionId: sid, prompt: "接着聊", resume: true, claudePath, ...ME });
        assert.ok(resumed.started, sid);
        await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: sid, prompt: "替他说", resume: true, claudePath, ...SAM }), notOwner);
        await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: sid, prompt: "替他说", claudePath, ...SAM }), notOwner);
        await assert.rejects(stopTurn(rig.exec, "local", { sessionId: sid, turnId: resumed.turnId, ...SAM }), notOwner);
        assert.equal((await stopTurn(rig.exec, "local", { sessionId: sid, turnId: resumed.turnId, ...ME })).stopped, true, sid);
      }
      await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_LOST, prompt: "x", resume: true, claudePath, ...ME }), notOwner);
      await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_LOST, prompt: "x", claudePath, ...ME }), notOwner);

      const owners = await ownersFile(rig);
      assert.deepEqual(owners.map((entry) => [entry.sessionId, entry.id]).sort(), [
        [SID_NEW, ME.identityId],
        [SID_OLD, ME.identityId],
      ]);
      const shared = join(rig.home, ".orbita-shared");
      assert.equal((await stat(shared)).mode & 0o777, 0o700);
      assert.equal((await stat(join(shared, "owners.json"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(shared, "owners.lock"))).mode & 0o777, 0o600);
    } finally {
      await rig.cleanup();
    }
  });

  test("几个人同时新开同一个 id：只有一个起得来、成为主人，其余都吃 not-owner", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "30" });
    try {
      const { workDir, claudePath } = await prepare(rig);
      const JORDAN = { identityId: testPersonId("c") };
      const ZHOU = { identityId: testPersonId("d") };
      await nameOnRig(rig, JORDAN.identityId, "jordan");
      await nameOnRig(rig, ZHOU.identityId, "周航");
      for (let round = 1; round <= 3; round += 1) {
        const sid = `aaaaaaaa-3333-4333-8333-00000000000${String(round)}`;
        // 先替它们拿住 owners.lock：四个请求都在锁外看到「还没有主人」、堵在锁上，放开后在锁里逐个定——
        // 谁先谁后不定，但只能有一个记上
        const holder = await holdOwnersLock(rig);
        const racing = Promise.all(
          [ME, SAM, JORDAN, ZHOU].map((who) =>
            startTurn(rig.exec, "local", { dir: workDir, sessionId: sid, prompt: "抢", claudePath, ...who }).then(
              (result) => ({ who, result }),
              (error: unknown) => {
                assert.ok(notOwner(error), String(error));
                return { who, result: null };
              },
            ),
          ),
        );
        await sleep(800);
        await holder.release();
        const outcomes = await racing;
        const winners = outcomes.filter((outcome) => outcome.result !== null);
        assert.equal(winners.length, 1, sid);
        const winner = winners[0];
        assert.ok(winner?.result?.started);
        const owners = (await ownersFile(rig)).filter((entry) => entry.sessionId === sid);
        assert.deepEqual(owners.map((entry) => entry.id), [winner.who.identityId]);
        await stopTurn(rig.exec, "local", { sessionId: sid, turnId: winner.result.turnId, ...winner.who });
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("「新开」一个已经有对话记录、没有主人的 id（终端里开的会话）：谁都拒，不登记主人、不记账、不起 claude", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "1" });
    try {
      const { workDir, claudePath, record } = await prepare(rig);
      const SID_TERM = "aaaaaaaa-4444-4444-8444-000000000001";
      const SID_CONFIG = "aaaaaaaa-4444-4444-8444-000000000002";
      await writeTranscript(join(rig.home, ".claude", "projects"), SID_TERM, workDir);
      // 客户端指定了 Claude 配置目录：那里的对话记录同样算用过
      const configDir = join(rig.root, "claude-config");
      await writeTranscript(join(configDir, "projects"), SID_CONFIG, workDir);
      for (const who of [SAM, ME]) {
        await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_TERM, prompt: "认领", claudePath, ...who }), notOwner);
        await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_TERM, prompt: "续", resume: true, claudePath, ...who }), notOwner);
        await assert.rejects(
          startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_CONFIG, prompt: "认领", claudePath, claudeConfigDir: configDir, ...who }),
          notOwner,
        );
      }
      assert.equal((await listedAuthors(rig)).get(SID_TERM), null); // 仍是未署名
      const shared = join(rig.home, ".orbita-shared");
      const owners = await readFile(join(shared, "owners.json"), "utf8").catch(() => "");
      assert.ok(!owners.includes(SID_TERM) && !owners.includes(SID_CONFIG), "没登记主人");
      const ledger = await readFile(join(shared, "ledger.jsonl"), "utf8").catch(() => "");
      assert.ok(!ledger.includes(SID_TERM) && !ledger.includes(SID_CONFIG), "没记账");
      await assert.rejects(stat(record), "没起 claude");
      await assert.rejects(stat(join(shared, "runs", SID_TERM)), "没建回合目录");
    } finally {
      await rig.cleanup();
    }
  });
});

describe("智能体开的会话（交给互联电脑，2026-12-21）", () => {
  test("start 带 via agent：owners.json 那条记 via、账本 start 记 via、列表里这条带 byAgent；不带的没有；老的 owners 条目（没有 via）照旧", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "30" });
    try {
      const SID_AGENT = "aaaaaaaa-3333-4333-8333-000000000001";
      const SID_PLAIN = "aaaaaaaa-3333-4333-8333-000000000002";
      const { workDir, claudePath } = await prepare(rig);
      const byAgent = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_AGENT, prompt: "交接", via: "agent", claudePath, ...ME });
      assert.ok(byAgent.started);
      const plain = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID_PLAIN, prompt: "我自己开的", claudePath, ...ME });
      assert.ok(plain.started);
      for (const [sid, turnId] of [[SID_AGENT, byAgent.turnId], [SID_PLAIN, plain.turnId]] as const) {
        await stopTurn(rig.exec, "local", { sessionId: sid, turnId, ...ME });
        await writeTranscript(join(rig.home, ".claude", "projects"), sid, workDir);
      }
      const owners = (await ownersFile(rig)) as { sessionId: string; id: string; via?: string }[];
      assert.equal(owners.find((entry) => entry.sessionId === SID_AGENT)?.via, "agent");
      assert.equal(owners.find((entry) => entry.sessionId === SID_PLAIN)?.via, undefined);
      const ledger = (await readFile(join(rig.home, ".orbita-shared", "ledger.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { kind: string; sessionId: string; via?: string });
      assert.equal(ledger.find((entry) => entry.kind === "start" && entry.sessionId === SID_AGENT)?.via, "agent");
      assert.equal(ledger.find((entry) => entry.kind === "start" && entry.sessionId === SID_PLAIN)?.via, undefined);
      const helperPath = await ensureHelper(rig.exec, "local");
      const listed = await callHelper<{ workspaces: { sessions: { id: string; author: unknown; byAgent?: boolean }[] }[] }>(rig.exec, "local", helperPath, {
        cmd: "list",
        args: SAM,
      });
      const sessions = new Map(listed.workspaces.flatMap((workspace) => workspace.sessions.map((session) => [session.id, session] as const)));
      // 队友（Sam）看列表：署名是 Alex，标着是智能体开的
      assert.deepEqual(sessions.get(SID_AGENT)?.author, ALEX);
      assert.equal(sessions.get(SID_AGENT)?.byAgent, true);
      assert.equal(sessions.get(SID_PLAIN)?.byAgent, undefined);
    } finally {
      await rig.cleanup();
    }
  });
});
