import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HelperCallError } from "./helper-client.ts";
import { startTurn, stopTurn, tailTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { installFakeClaude, makeTestRig, nameOnRig, ownSessionOnRig, sleep, testPersonId, waitFor, type TestRig } from "./test-rig.ts";

const SID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ME = { identityId: testPersonId("a") };
const SAM = { identityId: testPersonId("b") };

/** 起名（Alex、Sam）+ 登记工作区：start 只认名单里的目录，也只认名册里的人 */
async function prepare(rig: TestRig, workDir: string): Promise<void> {
  await nameOnRig(rig, ME.identityId, "Alex");
  await nameOnRig(rig, SAM.identityId, "Sam");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "测试工作区", ...ME });
}

describe("turns（经本地 shell 执行器 + 假 claude，走生产同一条命令路径）", () => {
  test("start 返回后回合还在跑（脱离调用存活），tail 按偏移续读到收尾，账本记 start + turn", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "2" });
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const record = join(rig.root, "claude-record.txt");
      const claudePath = await installFakeClaude(rig, record);
      const started = await startTurn(rig.exec, "local", {
        dir: workDir,
        sessionId: SID,
        prompt: "你好，写个笑话",
        claudePath,
        claudeConfigDir: join(rig.root, "claude-config"),
        ...ME,
      });
      assert.ok(started.started);
      const turnId = started.turnId;
      // start 的 sh（= ssh）已经退出；回合还在跑：tail 立刻读，done 应该是 false
      const early = await tailTurn(rig.exec, "local", { sessionId: SID, turnId, offset: 0 });
      assert.equal(early.done, false);
      // 轮询到回合结束：输出在 start 返回之后还在长
      let offset = 0;
      let all = "";
      let done = false;
      await waitFor(
        async () => {
          const page = await tailTurn(rig.exec, "local", { sessionId: SID, turnId, offset });
          offset = page.offset;
          all += page.data;
          done = page.done;
          return done;
        },
        8000,
        "回合结束",
      );
      assert.ok(all.includes('"假回复"'));
      assert.ok(all.includes('"result"'));
      // 假 claude 的 argv：新会话是 --session-id；提示词走 stdin 不进 argv；CLAUDE_CONFIG_DIR 传到了
      const recorded = await readFile(record, "utf8");
      assert.ok(recorded.includes(`--session-id ${SID}`));
      assert.ok(!recorded.includes("你好"));
      assert.ok(recorded.includes(`CLAUDE_CONFIG_DIR=${join(rig.root, "claude-config")}`));
      assert.ok(recorded.includes(`PWD=${await realpath(workDir)}`)); // pwd 解软链（macOS /var → /private/var）
      assert.equal(await readFile(`${record}.stdin`, "utf8"), "你好，写个笑话");
      // 账本：start + turn（exit 0）；署名只记 id（名字在名册里，读的时候现查）
      const ledger = await readFile(join(rig.home, ".orbita-shared", "ledger.jsonl"), "utf8");
      const kinds = ledger.trim().split("\n").map((line) => (JSON.parse(line) as { kind: string; exit?: number }).kind);
      assert.deepEqual(kinds, ["start", "turn"]);
      const turn = JSON.parse(ledger.trim().split("\n")[1] ?? "{}") as { exit: number; by: Record<string, unknown> };
      assert.equal(turn.exit, 0);
      assert.deepEqual(turn.by, { id: ME.identityId });
    } finally {
      await rig.cleanup();
    }
  });

  test("同一会话第二个 start（我另一台电脑，同一个身份）吃 busy（带锁里的人）；stop 杀掉进程组、记账、tail 变 done", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "30" });
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
      const first = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "第一回合", claudePath, ...ME });
      assert.ok(first.started);
      const second = await startTurn(rig.exec, "local", {
        dir: workDir,
        sessionId: SID,
        prompt: "插队",
        resume: true,
        claudePath,
        ...ME,
      });
      assert.equal(second.started, false);
      if (!second.started) assert.deepEqual(second.busy, { id: ME.identityId, name: "Alex" }); // 锁文件里写的持有者（名字按名册查）
      // stop：杀掉进程组（假 claude 还在 sleep 30）
      const stopped = await stopTurn(rig.exec, "local", { sessionId: SID, turnId: first.turnId, ...ME });
      assert.equal(stopped.stopped, true);
      const after = await tailTurn(rig.exec, "local", { sessionId: SID, turnId: first.turnId, offset: 0 });
      assert.equal(after.done, true);
      // 账本补上 stop；锁放了——可以再起新回合
      const ledger = await readFile(join(rig.home, ".orbita-shared", "ledger.jsonl"), "utf8");
      assert.ok(ledger.includes('"kind": "stop"'));
      const third = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "stop 之后再来", claudePath, ...ME });
      assert.ok(third.started);
      await stopTurn(rig.exec, "local", { sessionId: SID, turnId: third.turnId, ...ME });
    } finally {
      await rig.cleanup();
    }
  });

  test("只有开会话的人能续、能停（助手按 owners.json 认主人，第二道防线）：别人续 / 停我的会话、谁续未署名的会话都吃 not-owner，回合不受影响", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "30" });
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const record = join(rig.root, "record.txt");
      const claudePath = await installFakeClaude(rig, record);
      const mine = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "我开的", claudePath, ...ME });
      assert.ok(mine.started);
      const notOwner = (error: unknown): boolean => error instanceof HelperCallError && error.code === "not-owner";
      // Sam 续我的会话：不论有没有回合在跑，都是 not-owner（不是 busy，也不进锁）
      await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "替他说", resume: true, claudePath, ...SAM }), notOwner);
      // Sam 假装「新开」同一个 id：同样拒（已有主人）
      await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "替他说", resume: false, claudePath, ...SAM }), notOwner);
      // Sam 停我的回合：拒，回合还在跑；不带身份的停也拒
      await assert.rejects(stopTurn(rig.exec, "local", { sessionId: SID, turnId: mine.turnId, ...SAM }), notOwner);
      await assert.rejects(stopTurn(rig.exec, "local", { sessionId: SID, turnId: mine.turnId, identityId: null }), notOwner);
      assert.equal((await tailTurn(rig.exec, "local", { sessionId: SID, turnId: mine.turnId, offset: 0 })).done, false);
      // 我（任何一台电脑）停得了
      assert.equal((await stopTurn(rig.exec, "local", { sessionId: SID, turnId: mine.turnId, ...ME })).stopped, true);
      // 未署名的会话（没有主人：命令行 / 别的工具开的）：谁都续不了，我也一样
      const unsigned = "aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb";
      await assert.rejects(startTurn(rig.exec, "local", { dir: workDir, sessionId: unsigned, prompt: "x", resume: true, claudePath, ...ME }), notOwner);
      const ledger = await readFile(join(rig.home, ".orbita-shared", "ledger.jsonl"), "utf8");
      assert.ok(!ledger.includes(SAM.identityId), "被拒的请求不记账");
      assert.ok(!(await readFile(record, "utf8")).includes("--resume"), "被拒的请求没起 claude");
    } finally {
      await rig.cleanup();
    }
  });

  test("续会话用 --resume；stop 一个没在跑的回合回 not-running", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "1" });
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const record = join(rig.root, "record.txt");
      const claudePath = await installFakeClaude(rig, record);
      await ownSessionOnRig(rig, SID, ME.identityId); // 这条是我开的：只有开它的人能续
      const started = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "续", resume: true, claudePath, ...ME });
      assert.ok(started.started);
      await waitFor(async () => (await tailTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, offset: 0 })).done, 6000, "回合结束");
      assert.ok((await readFile(record, "utf8")).includes(`--resume ${SID}`));
      const again = await stopTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, ...ME });
      assert.deepEqual(again, { stopped: false, reason: "not-running" });
    } finally {
      await rig.cleanup();
    }
  });

  test("权限：~/.orbita-shared 树一律 0700 目录 / 0600 文件（提示词与对话内容不给同机其他人看）", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "1" });
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
      const started = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "悄悄话", claudePath, ...ME });
      assert.ok(started.started);
      await waitFor(async () => (await tailTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, offset: 0 })).done, 6000, "回合结束");
      const shared = join(rig.home, ".orbita-shared");
      const expectMode = async (path: string, mode: number): Promise<void> => {
        assert.equal(((await stat(path)).mode & 0o777).toString(8), mode.toString(8), path);
      };
      await expectMode(shared, 0o700);
      await expectMode(join(shared, "bin"), 0o700);
      await expectMode(join(shared, "locks"), 0o700);
      await expectMode(join(shared, "runs", SID), 0o700);
      await expectMode(join(shared, "ledger.jsonl"), 0o600);
      await expectMode(join(shared, "locks", `${SID}.lock`), 0o600);
      await expectMode(join(shared, "runs", SID, `${started.turnId}.json`), 0o600); // payload：提示词在里面
      await expectMode(join(shared, "runs", SID, `${started.turnId}.ndjson`), 0o600); // 回合输出
      await expectMode(join(shared, "runs", SID, `${started.turnId}.log`), 0o600);
    } finally {
      await rig.cleanup();
    }
  });

  test("目录存在但没登记在任何共享工作区：助手拒（任务书口径：必须在名单里）；登记目录的子目录可以", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "1" });
    try {
      const workDir = join(rig.root, "proj");
      const subDir = join(workDir, "子目录");
      await mkdir(subDir, { recursive: true });
      const claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
      // 没登记：拒（独立原因码 unknown-workspace，契约里 send 的失败码之一）
      await assert.rejects(
        startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "x", claudePath, ...ME }),
        (error: unknown) => error instanceof HelperCallError && error.code === "unknown-workspace",
      );
      // 登记之后，子目录也能起（名单按「等于或在其之下」算）
      await prepare(rig, workDir);
      const started = await startTurn(rig.exec, "local", { dir: subDir, sessionId: SID, prompt: "x", claudePath, ...ME });
      assert.ok(started.started);
      await stopTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, ...ME });
    } finally {
      await rig.cleanup();
    }
  });

  test("入参校验在主进程就抛（一个 ssh 调用都不发）", async () => {
    const rig = await makeTestRig();
    try {
      await assert.rejects(startTurn(rig.exec, "local", { dir: "relative", sessionId: SID, prompt: "x", ...ME }), HelperCallError);
      await assert.rejects(startTurn(rig.exec, "local", { dir: "/tmp", sessionId: "not-uuid", prompt: "x", ...ME }), HelperCallError);
      await assert.rejects(startTurn(rig.exec, "local", { dir: "/tmp", sessionId: SID, prompt: "  ", ...ME }), HelperCallError);
      await assert.rejects(tailTurn(rig.exec, "local", { sessionId: SID, turnId: "zzz", offset: 0 }), HelperCallError);
      await assert.rejects(tailTurn(rig.exec, "local", { sessionId: SID, turnId: "abcdef012345", offset: -1 }), HelperCallError);
      assert.equal(rig.calls(), 0);
    } finally {
      await rig.cleanup();
    }
  });

  test("tail 一个不存在 / 没跑过的回合：not-found；offset 越过末尾钳到末尾", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "1" });
    try {
      await assert.rejects(
        tailTurn(rig.exec, "local", { sessionId: SID, turnId: "abcdef012345", offset: 0 }),
        (error: unknown) => error instanceof HelperCallError && error.code === "not-found",
      );
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
      const started = await startTurn(rig.exec, "local", { dir: workDir, sessionId: SID, prompt: "x", claudePath, ...ME });
      assert.ok(started.started);
      await waitFor(async () => (await tailTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, offset: 0 })).done, 6000, "回合结束");
      const full = await tailTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, offset: 0 });
      const beyond = await tailTurn(rig.exec, "local", { sessionId: SID, turnId: started.turnId, offset: 999_999 });
      assert.equal(beyond.data, "");
      assert.equal(beyond.offset, full.size);
    } finally {
      await rig.cleanup();
    }
  });

  test("claude 秒退（如登录失效）也算起来了：start 不误报 start-failed", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await prepare(rig, workDir);
      const claudePath = join(rig.fakeBin, "claude");
      // 回归：包装进程删 pid 文件比 start 第一次看见它还快时，start 曾经报 start-failed
      await writeFile(claudePath, "#!/bin/sh\ncat > /dev/null\nexit 1\n", "utf8");
      await chmod(claudePath, 0o755);
      for (let i = 0; i < 5; i += 1) {
        const sid = `aaaaaaaa-1111-4111-8111-00000000000${String(i)}`;
        const started = await startTurn(rig.exec, "local", { dir: workDir, sessionId: sid, prompt: "秒退", claudePath, ...ME });
        assert.ok(started.started, `第 ${String(i)} 次`);
      }
    } finally {
      await rig.cleanup();
    }
  });
});
