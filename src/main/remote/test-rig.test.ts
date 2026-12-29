import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitTurnEnded } from "./test-rig.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";
const TURN = "0123456789ab";

async function withRuns(files: readonly string[], body: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "orbita-wait-turn-"));
  try {
    const runs = join(home, ".orbita-shared", "runs", SESSION);
    await mkdir(runs, { recursive: true });
    for (const file of files) await writeFile(join(runs, `${TURN}.${file}`), "1");
    await body(home);
  } finally {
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
});
