/**
 * 真 OfficeCLI 的取消 / 超时：不许留同目录暂存。
 *
 * 只在设了 `ORBITA_OFFICECLI`（指向真二进制）时跑——CI / 别人的机器上没有它，跳过；
 * 本机验收用 `ORBITA_OFFICECLI=<path> node --test …` 跑。默认的假 runner 用例见 service.test.ts，
 * service 侧「运行前快照 / 运行后只删本次新出现」的接线也由那里覆盖。
 *
 * 实测泄漏形态（1.0.158）：`book.xlsx` 的 batch 被 `taskkill /T /F` 打断时，同目录留下
 * `.book.batch-<32 位 hex>.xlsx`。这里先确认残留真的出现（证明用例打到了泄漏），再用
 * temp-sweep.ts 的同一对快照 / 清理函数确认 0 残留。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runOfficeCli } from "./cli.ts";
import { isOfficeBatchTemp, snapshotOfficeBatchTemps, sweepOfficeBatchTemps } from "./temp-sweep.ts";

const REAL = process.env["ORBITA_OFFICECLI"];
const SKIP = REAL === undefined ? "没有真 OfficeCLI（设 ORBITA_OFFICECLI 指向二进制）" : false;
const FIXTURE = fileURLToPath(new URL("../xlsx/fixtures/grid-pristine.xlsx", import.meta.url));

/** 足够多的写操作：250ms 时 OfficeCLI 必然还在写盘途中（实测 40 条约 250ms） */
function opsJson(count: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, index) => ({
      command: "set",
      path: `/销售数据/A${11 + index}`,
      props: { value: index },
    })),
  );
}

async function fixtureDir(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-officecli-real-"));
  const file = join(dir, "book.xlsx");
  await copyFile(FIXTURE, file);
  return { dir, file };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const batchTemps = async (file: string): Promise<string[]> =>
  (await readdir(dirname(file))).filter((name) => isOfficeBatchTemp(file, name));
const sizeOf = async (file: string): Promise<number> => (await stat(file)).size;

describe("真 OfficeCLI：取消 / 超时后同目录 0 残留", { skip: SKIP }, () => {
  test("abort@250ms：先复现出 .<stem>.batch-<uuid>.<ext>，sweep 后 0 残留，目标文件未动", async () => {
    if (REAL === undefined) return;
    const { dir, file } = await fixtureDir();
    try {
      const originalSize = await sizeOf(file);
      const before = await snapshotOfficeBatchTemps(file);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 250);
      const result = await runOfficeCli(REAL, ["batch", file, "--json", "--input", "-"], {
        timeoutMs: 60_000,
        stdin: opsJson(500),
        signal: controller.signal,
      });
      clearTimeout(timer);
      assert.equal(result.cancelled, true);
      assert.equal(result.spawned, true);

      const leaked = await batchTemps(file);
      assert.ok(leaked.length >= 1, "前提：250ms 打断写盘时确实留下了暂存（否则用例没打到泄漏）");
      await sweepOfficeBatchTemps(file, before);
      await delay(500);
      assert.deepEqual(await batchTemps(file), [], "sweep 之后同目录不能留 OfficeCLI 暂存");
      assert.equal(await sizeOf(file), originalSize, "写到一半被杀：目标文件应保持原样");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("timeout@250ms：被杀的 OfficeCLI 留下的暂存由 sweep 清掉，0 残留", async () => {
    if (REAL === undefined) return;
    const { dir, file } = await fixtureDir();
    try {
      const before = await snapshotOfficeBatchTemps(file);
      const result = await runOfficeCli(REAL, ["batch", file, "--json", "--input", "-"], {
        timeoutMs: 250,
        stdin: opsJson(500),
      });
      assert.equal(result.timedOut, true);
      assert.equal(result.spawned, true);

      const leaked = await batchTemps(file);
      assert.ok(leaked.length >= 1, "前提：超时杀进程时确实留下了暂存（否则用例没打到泄漏）");
      await sweepOfficeBatchTemps(file, before);
      await delay(500);
      assert.deepEqual(await batchTemps(file), [], "sweep 之后同目录不能留 OfficeCLI 暂存");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
