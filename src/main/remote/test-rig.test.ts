import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathThere, waitTurnEnded } from "./test-rig.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";
const TURN = "0123456789ab";

const NO_PERMISSION_CHECKS = process.platform === "win32" || process.getuid?.() === 0 ? "Windows 与 root 下 chmod 拦不住读" : false;

async function withRuns(files: readonly string[], body: (home: string, runs: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "orbita-wait-turn-"));
  const runs = join(home, ".orbita-shared", "runs", SESSION);
  try {
    await mkdir(runs, { recursive: true });
    for (const file of files) await writeFile(join(runs, `${TURN}.${file}`), "1");
    await body(home, runs);
  } finally {
    await chmod(runs, 0o755).catch(() => undefined);
    for (const file of files) await chmod(join(runs, `${TURN}.${file}`), 0o644).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}

describe("waitTurnEnded：起过、又没在跑，才算结束", () => {
  test("什么都还没有（.started 与 .pid 都不在）：不算结束，等到超时", async () => {
    await withRuns([], async (home) => {
      await assert.rejects(waitTurnEnded(home, SESSION, TURN, 200, "nothing yet"), /timed out waiting for: nothing yet/);
    });
  });

  test("起了、还在跑（.started 与 .pid 都在）：不算结束", async () => {
    await withRuns(["started", "pid"], async (home) => {
      await assert.rejects(waitTurnEnded(home, SESSION, TURN, 200, "still running"), /timed out/);
    });
  });

  test("只有 .pid、没有 .started：不算结束", async () => {
    await withRuns(["pid"], async (home) => {
      await assert.rejects(waitTurnEnded(home, SESSION, TURN, 200, "pid only"), /timed out/);
    });
  });

  test("有 .started、没有 .pid：算结束", async () => {
    await withRuns(["started"], async (home) => {
      await waitTurnEnded(home, SESSION, TURN, 2_000, "ended");
    });
  });

  test(".pid 读不了（mode 0000）、.started 在：pid 还在，不算结束", async () => {
    await withRuns(["started", "pid"], async (home, runs) => {
      await chmod(join(runs, `${TURN}.pid`), 0o000);
      await assert.rejects(waitTurnEnded(home, SESSION, TURN, 200, "pid unreadable"), /timed out/);
    });
  });

  test(".started 读不了（mode 0000）、没有 .pid：起过了，算结束", async () => {
    await withRuns(["started"], async (home, runs) => {
      await chmod(join(runs, `${TURN}.started`), 0o000);
      await waitTurnEnded(home, SESSION, TURN, 2_000, "started unreadable");
    });
  });

  test("在跑时 pid 文件被助手删了：等着等着就算结束", async () => {
    await withRuns(["started", "pid"], async (home, runs) => {
      const waiting = waitTurnEnded(home, SESSION, TURN, 5_000, "pid removed");
      await unlink(join(runs, `${TURN}.pid`));
      await waiting;
    });
  });

  test("目录进不去（问不出在不在）：不当「不在」，直接报错", { skip: NO_PERMISSION_CHECKS }, async () => {
    await withRuns(["started", "pid"], async (home, runs) => {
      await chmod(runs, 0o000);
      await assert.rejects(waitTurnEnded(home, SESSION, TURN, 2_000, "runs unsearchable"), (error: unknown) => typeof error === "object" && error !== null && Reflect.get(error, "code") === "EACCES");
    });
  });
});

describe("pathThere：只有 ENOENT / ENOTDIR 算不在", () => {
  test("在、不在、上一级是文件；读不了的文件也算在", async () => {
    await withRuns(["pid"], async (_home, runs) => {
      const pid = join(runs, `${TURN}.pid`);
      assert.equal(await pathThere(pid), true);
      assert.equal(await pathThere(join(runs, "missing")), false);
      assert.equal(await pathThere(join(pid, "below")), false);
      await chmod(pid, 0o000);
      assert.equal(await pathThere(pid), true);
    });
  });
});
