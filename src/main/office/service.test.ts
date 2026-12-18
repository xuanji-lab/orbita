/**
 * OfficeService 的账：批改 → 备份 → 改动清单 → 整批回退，全用假 runner 走（不依赖
 * 本机装没装 OfficeCLI）。真二进制的行为由真机验收盖，这里钉的是我们自己的纪律：
 *   - 这一批的第一次编辑才备份，同批后续编辑不覆盖它；
 *   - 读旧值与写分开（读失败不影响写，写失败整批不落盘、清单不记）；
 *   - 回退是整份文件还原，回退前校验备份，回退后清单清空、界面收到通知；
 *   - 超时 / 不确定时保留备份与清单（只有确认文件未变或用户显式放弃才删）；
 *   - 重启后从账本认领（含旧布局），崩溃窗口里的批次仍可回退；
 *   - 保留策略 A：最多 20 个已提交批次 / 512MB，只删最旧 committed。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OfficeRunResult } from "./cli.ts";
import type { OfficeRunner } from "./cli.ts";
import { officeChangesFromCellEdits } from "../../shared/office.ts";
import { OfficeService } from "./service.ts";
import type { OfficeBackupBatch } from "./ledger.ts";

let dir = "";
let bin = "";
let file = "";
let clock = 1_700_000_000_000;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-office-svc-"));
  bin = join(dir, "officecli.exe");
  await writeFile(bin, "");
  file = join(dir, "book.xlsx");
  await writeFile(file, "ORIGINAL");
  clock = 1_700_000_000_000;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Call {
  argv: readonly string[];
  stdin: string | undefined;
}

/** 假 officecli：--version / view html / batch（读与写都按 stdin 的 JSON 答） */
function fakeRunner(
  options: {
    failWrite?: boolean;
    failWrites?: number;
    timeoutWrite?: boolean;
    /** 超时 / 失败之前先把目标文件改掉（模拟「结果不确定但文件可能已经变了」） */
    mutateOnFailure?: boolean;
    versionOk?: boolean;
  } = {},
): {
  run: OfficeRunner;
  calls: Call[];
} {
  const calls: Call[] = [];
  let writeFailuresLeft = options.failWrites ?? 0;
  const run: OfficeRunner = async (_bin, argv, opts): Promise<OfficeRunResult> => {
    calls.push({ argv, stdin: opts.stdin });
    const done = (code: number, stdout: string): OfficeRunResult => ({
      code,
      stdout,
      stderr: code === 0 ? "" : "failed",
      elapsedMs: 7,
      timedOut: false,
    });
    if (argv[0] === "--version") return done(options.versionOk === false ? 1 : 0, options.versionOk === false ? "" : "1.0.158\n");
    if (argv[0] === "view") return done(0, "<!DOCTYPE html><html><body><div data-path=\"/Sheet1/B2\">42</div></body></html>");
    if (argv[0] === "get") return done(0, "/Sheet1\n/Sheet1/B2 (cell) \"42\"\n");
    if (argv[0] === "batch") {
      const target = argv[1] ?? file;
      if (options.timeoutWrite === true) {
        if (options.mutateOnFailure === true) await writeFile(target, "PARTIAL-WRITE");
        return { code: null, stdout: "", stderr: "", elapsedMs: 15_000, timedOut: true };
      }
      const items = JSON.parse(opts.stdin ?? "[]") as { command: string; path?: string; parent?: string; type?: string; props?: Record<string, string> }[];
      if (items.every((item) => item.command === "get")) {
        return done(0, JSON.stringify({
          success: true,
          data: { results: items.map((item, index) => ({ index, success: true, output: { results: [{ path: item.path, text: "42" }] } })) },
        }));
      }
      if (options.failWrite === true || writeFailuresLeft > 0) {
        if (writeFailuresLeft > 0) writeFailuresLeft -= 1;
        if (options.mutateOnFailure === true) await writeFile(target, "HALF-WRITTEN");
        return done(1, JSON.stringify({
          success: false,
          data: { results: items.map((item, index) => ({ index, success: false, error: "Element not found", code: "not_found" })) },
        }));
      }
      await writeFile(target, `AFTER:${JSON.stringify(items)}`);
      return done(0, JSON.stringify({
        success: true,
        data: {
          results: items.map((item, index) => ({
            index,
            success: true,
            output: item.command === "add" ? `Added ${item.type ?? "element"} at /slide[1]/shape[@id=7]` : `Updated ${item.path}: value=99`,
          })),
        },
      }));
    }
    return done(2, "");
  };
  return { run, calls };
}

function service(
  run: OfficeRunner,
  options: {
    configured?: string;
    retention?: { maxBatches?: number; maxBytes?: number };
    now?: () => number;
    /** 测试里让两个“进程”用不同的备份根，避免互相认领 */
    backupRoot?: string;
    /** 测试注入：备份复制；抛错 = 磁盘满 / 文件被占用 */
    copy?: (source: string, target: string) => Promise<void>;
    /** 测试注入：删掉一批；抛错 = 旧的已提交批次删不掉 */
    remove?: (batch: OfficeBackupBatch) => Promise<void>;
    /** 测试注入：暂存目录提升为正式批次；抛错 = 提升失败 */
    promote?: (source: string, target: string) => Promise<void>;
    /** 测试注入：进程崩溃点（open 在该点停止且不清理） */
    crashAt?: "copying" | "reclaiming" | "promoted";
  } = {},
): OfficeService {
  return new OfficeService({
    configuredPath: async () => options.configured,
    candidatesFor: () => [{ path: bin, source: "settings" }],
    backupDir: async () => options.backupRoot ?? join(dir, "backups"),
    run,
    now: options.now ?? (() => 1_700_000_000_000),
    ...(options.retention === undefined ? {} : { retention: options.retention }),
    ...(options.copy === undefined ? {} : { copy: options.copy }),
    ...(options.remove === undefined ? {} : { remove: options.remove }),
    ...(options.promote === undefined ? {} : { promote: options.promote }),
    ...(options.crashAt === undefined ? {} : { crashAt: options.crashAt }),
  });
}

const backupsRoot = (): string => join(dir, "backups");

/** 正式保留批次（暂存目录 `.staging-*` 不算） */
async function batchDirs(): Promise<string[]> {
  const entries = await readdir(backupsRoot(), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".staging-"))
    .map((entry) => entry.name)
    .sort();
}

/** 未提交的暂存目录：恢复逻辑要么提升、要么清掉，结束后必须为空 */
async function stagingDirs(): Promise<string[]> {
  const entries = await readdir(backupsRoot(), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(".staging-"))
    .map((entry) => entry.name)
    .sort();
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 批量写一个「提升之后、清单之前」的正式目录：backup + sidecar + 事务标记，没有 manifest */
async function writePromotedCrash(
  name: string,
  target: string,
  startedAt: number,
  payload = "ORIGINAL",
): Promise<void> {
  const batchDir = join(backupsRoot(), name);
  await mkdir(batchDir, { recursive: true });
  await writeFile(join(batchDir, "backup.xlsx"), payload);
  await writeFile(
    join(batchDir, "backup.meta.json"),
    JSON.stringify({ size: Buffer.byteLength(payload), sha256: sha256Of(payload) }),
  );
  await writeFile(
    join(batchDir, "transaction.json"),
    JSON.stringify({
      version: 1,
      state: "reclaiming",
      file: target,
      startedAt,
      name,
      backup: "backup.xlsx",
      reclaim: [],
    }),
  );
}

/** 写一个暂存目录（模拟崩在 copying / reclaiming），可选故意弄坏 sidecar 或备份 */
async function writeStagingCrash(
  name: string,
  target: string,
  startedAt: number,
  state: "copying" | "reclaiming",
  options: { reclaim?: { layout: "batch" | "legacy"; name: string }[]; payload?: string; breakSidecar?: boolean } = {},
): Promise<string> {
  const stagingDir = join(backupsRoot(), `.staging-${name}`);
  await mkdir(stagingDir, { recursive: true });
  const payload = options.payload ?? "ORIGINAL";
  await writeFile(join(stagingDir, "backup.xlsx"), payload);
  await writeFile(
    join(stagingDir, "backup.meta.json"),
    JSON.stringify({ size: Buffer.byteLength(payload), sha256: options.breakSidecar === true ? "f".repeat(64) : sha256Of(payload) }),
  );
  await writeFile(
    join(stagingDir, "transaction.json"),
    JSON.stringify({
      version: 1,
      state,
      file: target,
      startedAt,
      name,
      backup: "backup.xlsx",
      reclaim: options.reclaim ?? [],
    }),
  );
  return stagingDir;
}

interface RawManifest {
  file: string;
  startedAt: number;
  state: string;
  backup: string;
  items: { id: string; command: string; path: string; before: string | null; after: string | null }[];
  size: number | null;
  sha256: string | null;
}

async function manifestOf(name: string): Promise<RawManifest> {
  return JSON.parse(await readFile(join(backupsRoot(), name, "manifest.json"), "utf8")) as RawManifest;
}

async function writeRawManifest(name: string, payload: Record<string, unknown>): Promise<void> {
  await mkdir(join(backupsRoot(), name), { recursive: true });
  await writeFile(join(backupsRoot(), name, "manifest.json"), JSON.stringify(payload));
}

describe("status / render / read", () => {
  test("验活成功 → 版本与来源；render 回 HTML；不可用时 status 带人话", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    const status = await office.status();
    assert.equal(status.available, true);
    assert.equal(status.version, "1.0.158");
    assert.equal(status.source, "settings");

    const rendered = await office.render(file);
    assert.equal(rendered.kind, "html");
    assert.ok(rendered.kind === "html");
    assert.match(rendered.html, /data-path/);

    const read = await office.read(file, "/Sheet1", 2);
    assert.equal(read.ok, true);
    assert.ok(read.ok);
    assert.match(read.text, /B2/);
  });

  test("二进制验活失败 → 所有入口都回 unavailable / error，不抛", async () => {
    const { run } = fakeRunner({ versionOk: false });
    const office = service(run);
    const status = await office.status();
    assert.equal(status.available, false);
    assert.equal(status.failure?.code, "all-failed");
    const rendered = await office.render(file);
    assert.equal(rendered.kind, "unavailable");
  });
});

describe("edit → 清单 → 回退", () => {
  test("先备份再写；读旧值走单独的读批次；清单有前值与后值（新布局：批次目录 + manifest）", async () => {
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, true);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.items.length, 1);
    assert.equal(outcome.items[0]?.before, "42");
    assert.equal(outcome.items[0]?.after, "99");
    assert.equal(outcome.canRevert, true);

    // 新布局：一个批次目录，里面是 manifest.json + backup.xlsx，备份是编辑前的原文件
    const batches = await batchDirs();
    assert.equal(batches.length, 1);
    const name = batches[0] as string;
    const manifest = await manifestOf(name);
    assert.equal(manifest.state, "committed");
    assert.equal(manifest.file, file);
    assert.equal(manifest.items.length, 1);
    assert.equal(manifest.backup, "backup.xlsx");
    assert.equal(manifest.size, "ORIGINAL".length);
    assert.match(String(manifest.sha256), /^[0-9a-f]{64}$/);
    assert.equal(await readFile(join(backupsRoot(), name, "backup.xlsx"), "utf8"), "ORIGINAL");
    // 目录里没有残留临时文件
    assert.deepEqual((await readdir(join(backupsRoot(), name))).sort(), ["backup.xlsx", "manifest.json"]);

    // 读批次用了 --best-effort，写批次没有
    const batchCalls = calls.filter((call) => call.argv[0] === "batch");
    assert.equal(batchCalls.length, 2);
    assert.ok(batchCalls[0]?.argv.includes("--best-effort"));
    assert.equal(batchCalls[1]?.argv.includes("--best-effort"), false);

    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.state, "committed");
    assert.equal(changes.backup, join(backupsRoot(), name, "backup.xlsx"));
  });

  test("同一批的第二次编辑追加到同一份清单，不覆盖备份；回退回到批次开始前", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    const second = await office.edit("s1", file, [{ op: "add", path: "/slide[1]", type: "shape", props: { text: "Hi" } }]);
    assert.ok(second.ok && second.kind === "edit");
    assert.equal(second.canRevert, true);
    const changes = await office.changesOf("s1", file);
    assert.deepEqual(
      changes.items.map((item) => item.path),
      ["/Sheet1/B2", "/slide[1]/shape[@id=7]"],
    );
    assert.equal((await batchDirs()).length, 1);
    // 第二次写盘之后备份仍是批次开始前的那份：回退把两次改动一起撤掉
    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 2);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await batchDirs(), []);
  });

  test("整批回退：文件逐字节还原、清单清空、界面收到通知", async () => {
    const { run } = fakeRunner();
    const notices: string[] = [];
    const withNotify = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async () => join(dir, "backups"),
      run,
      now: () => 1,
      notify: (path) => notices.push(path),
    });
    await withNotify.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    const reverted = await withNotify.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 1);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.equal((await withNotify.changesOf("s1", file)).items.length, 0);
    assert.deepEqual(notices, [file, file]);
    // 没有改动可退
    assert.equal((await service(run).revert("s1", file)).ok, false);
  });

  test("重启后 revert 自己先认领最新批次（不依赖面板先读）", async () => {
    const { run } = fakeRunner();
    const first = service(run);
    await first.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal((await batchDirs()).length, 1);

    // 新进程（内存里的清单没了）：直接 revert
    const second = service(run);
    const changes = await second.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.items[0]?.path, "/Sheet1/B2");
    assert.equal(changes.state, "committed");
    const reverted = await second.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await batchDirs(), []);
  });

  test("写批次原子失败：不回 ok、不记清单、盘上文件一个字节没动（确认未变后备份也删）", async () => {
    const { run } = fakeRunner({ failWrite: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    assert.ok(!outcome.ok);
    assert.match(outcome.error, /nothing was written/i);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 0);
    assert.equal(changes.backup, null);
    assert.equal(changes.startedAt, null);
    assert.equal(changes.state, null);
    // 备份建了之后才发现整批失败：文件与备份相同 → 删掉，不留没人认领的孤儿
    assert.deepEqual(await batchDirs(), []);
  });

  /**
   * 回归：一次被拒的 edit_office 之后再成功改同一份文件，改动必须仍然可回退。
   * 失败的那次已经把自己的备份删了，批次也就没有存在的理由；下一次编辑要重新备份。
   */
  test("被拒一次后重试成功：重新备份、canRevert 为真，回退逐字节还原", async () => {
    const { run } = fakeRunner({ failWrites: 1 });
    const office = service(run);
    const rejected = await office.edit("s1", file, [{ op: "set", path: "/nope/B2", props: { value: 99 } }]);
    assert.equal(rejected.ok, false);
    assert.deepEqual(await batchDirs(), []);

    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true, "成功改动之后回退按钮必须是亮的");
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal((await batchDirs()).length, 1);
    assert.notEqual(changes.backup, null);
    assert.equal(await readFile(String(changes.backup), "utf8"), "ORIGINAL");

    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 1);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await batchDirs(), []);
  });

  test("写批次超时且确认文件未变：删掉备份、不把超时当成功", async () => {
    const { run } = fakeRunner({ timeoutWrite: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    assert.ok(!outcome.ok);
    assert.match(outcome.error, /timed out/);
    assert.match(outcome.error, /nothing to revert/);
    assert.equal((await office.changesOf("s1", file)).backup, null);
    assert.deepEqual(await batchDirs(), []);
  });

  test("写批次超时且文件已经变了：保留 uncertain 备份，可回退（P0-2）", async () => {
    const { run } = fakeRunner({ timeoutWrite: true, mutateOnFailure: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    assert.match(await readFile(file, "utf8"), /PARTIAL-WRITE/);

    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 0);
    assert.notEqual(changes.backup, null);
    assert.equal(changes.state, "uncertain");
    // 重启后仍认领得到这个不确定批次
    const restarted = service(run);
    const adopted = await restarted.changesOf("s1", file);
    assert.equal(adopted.state, "uncertain");
    assert.notEqual(adopted.backup, null);

    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 0);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await batchDirs(), []);
  });

  test("写被拒但文件已经变了：不误删，留成 uncertain 等用户决定", async () => {
    const { run } = fakeRunner({ failWrite: true, mutateOnFailure: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.state, "uncertain");
    assert.notEqual(changes.backup, null);
    assert.equal((await batchDirs()).length, 1);
  });

  test("显式放弃：uncertain 可以删，committed 不行（必须走回退）", async () => {
    const committedRoot = join(dir, "backups-committed");
    const { run: normal } = fakeRunner();
    const committed = service(normal, { backupRoot: committedRoot });
    await committed.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.deepEqual(await committed.discard("s1", file), { ok: false, failure: { code: "not-discardable" } });
    assert.equal((await readdir(committedRoot)).length, 1);

    const { run: broken } = fakeRunner({ timeoutWrite: true, mutateOnFailure: true });
    const uncertain = service(broken);
    await uncertain.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal((await uncertain.changesOf("s1", file)).state, "uncertain");
    assert.deepEqual(await uncertain.discard("s1", file), { ok: true });
    assert.deepEqual(await batchDirs(), []);
    const after = await uncertain.changesOf("s1", file);
    assert.equal(after.state, null);
    assert.equal(after.backup, null);
    // 文件保持被改过的样子（放弃备份不会动文件）
    assert.match(await readFile(file, "utf8"), /PARTIAL-WRITE/);
  });

  test("坏操作（全是不合法路径）→ 直接报错，不 spawn 写批次", async () => {
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "Sheet1/B2", props: { value: 1 } }]);
    assert.equal(outcome.ok, false);
    assert.equal(calls.filter((call) => call.argv[0] === "batch").length, 0);
  });

  /**
   * 人的网格保存（`fs:write-xlsx` 走这条）：备份在写之前、清单只在写成功后记、
   * 写失败就把空备份删掉。与 agent 的 edit_office 共用同一份清单与同一个回退。
   */
  test("网格保存：备份在写盘之前，成功后记进同一份清单（作者是你）", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    const seen: { backup: string | null } = { backup: null };
    const applied = await office.saveGridEdits(
      "s1",
      file,
      async () => {
        // apply 回调里读备份目录：这时候备份必须已经在了（否则回退不回这次改动）
        const names = await batchDirs();
        seen.backup = names[0] === undefined ? null : join(backupsRoot(), names[0], "backup.xlsx");
        await writeFile(file, "AFTER-GRID");
        return { kind: "ok", cells: 1, size: 10, modifiedAt: 99 };
      },
      officeChangesFromCellEdits(
        [{ sheet: "Sheet1", row: 2, col: 2, value: 7, before: "42" }],
        1_700_000_000_000,
      ),
    );
    assert.equal(applied.kind, "ok");
    assert.notEqual(seen.backup, null, "备份要在写盘之前做好");
    assert.equal(await readFile(String(seen.backup), "utf8"), "ORIGINAL");
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.items[0]?.author, "user");
    assert.equal(changes.items[0]?.path, "/Sheet1/B2");
    // 回退仍然回到这次网格保存之前
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("网格保存失败（冲突 / 越界·文件未变）：不记清单，空备份也删掉", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    const result = await office.saveGridEdits(
      "s1",
      file,
      async () => ({ kind: "conflict", size: 8, modifiedAt: 5 }),
      officeChangesFromCellEdits([{ sheet: "Sheet1", row: 1, col: 1, value: 1 }], 1),
    );
    assert.equal(result.kind, "conflict");
    assert.equal((await office.changesOf("s1", file)).items.length, 0);
    assert.deepEqual(await batchDirs(), []);
  });

  test("同一份文件的两次编辑排队（不会交叉写）", async () => {
    const { run } = fakeRunner();
    const order: string[] = [];
    const slow: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        order.push("start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("end");
      }
      return run(b, argv, opts);
    };
    const queued = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async () => join(dir, "backups"),
      run: slow,
      now: () => 1,
    });
    await Promise.all([
      queued.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]),
      queued.edit("s1", file, [{ op: "set", path: "/Sheet1/B3", props: { value: 2 } }]),
    ]);
    assert.deepEqual(order, ["start", "end", "start", "end"]);
    assert.equal((await queued.changesOf("s1", file)).items.length, 2);
  });
});

describe("重启与崩溃窗口", () => {
  test("文件已写、清单未提交（prepared）：items 为空仍显示可恢复备份，回退回到批次前", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    const name = (await batchDirs())[0] as string;
    const manifest = await manifestOf(name);
    // 模拟「编辑成功、committed 清单还没写」的崩溃窗口
    await writeRawManifest(name, { ...manifest, state: "prepared", items: [] });
    assert.match(await readFile(file, "utf8"), /^AFTER:/);

    const restarted = service(run);
    const changes = await restarted.changesOf("s1", file);
    assert.equal(changes.items.length, 0);
    assert.notEqual(changes.backup, null);
    assert.equal(changes.state, "prepared");

    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await batchDirs(), []);
  });

  test("preparing 清单已写、备份还没复制：没有可回退的东西，也不自动删；面板能看到空壳（P0-6）", async () => {
    const startedAt = 1_700_000_000_000;
    await writeRawManifest("stamp-shell", {
      version: 2,
      file,
      startedAt,
      state: "preparing",
      backup: "backup.xlsx",
      items: [],
      size: null,
      sha256: null,
    });
    const { run } = fakeRunner();
    const office = service(run);
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.backup, null, "没有备份字节就不能给回退按钮");
    assert.equal(changes.state, "preparing", "空壳露出状态，面板才能给「放弃」");
    assert.equal(changes.items.length, 0);
    // 没有备份的空壳没有东西可回退；但 preparing 绝不自动删
    assert.deepEqual(await batchDirs(), ["stamp-shell"]);
  });

  test("preparing 空壳：用户显式放弃能删掉，之后回 no-edits（P0-6）", async () => {
    await writeRawManifest("stamp-shell-discard", {
      version: 2,
      file,
      startedAt: 1_700_000_000_000,
      state: "preparing",
      backup: "backup.xlsx",
      items: [],
      size: null,
      sha256: null,
    });
    const { run } = fakeRunner();
    const office = service(run);
    assert.equal((await office.changesOf("s1", file)).state, "preparing");
    assert.deepEqual(await office.discard("s1", file), { ok: true });
    assert.deepEqual(await batchDirs(), [], "空壳目录真的从盘上消失，不永久留盘");
    assert.deepEqual(await office.discard("s1", file), { ok: false, failure: { code: "no-edits" } });
    assert.equal((await office.changesOf("s1", file)).state, null);
  });

  test("空壳之后继续编辑：新开一批，不把改动记进不存在的备份", async () => {
    await writeRawManifest("stamp-shell-then-edit", {
      version: 2,
      file,
      startedAt: 1_700_000_000_000,
      state: "preparing",
      backup: "backup.xlsx",
      items: [],
      size: null,
      sha256: null,
    });
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000) });
    // 面板先看到空壳（不能被当成当前批次缓存进内存）
    assert.equal((await office.changesOf("s1", file)).backup, null);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true);
    assert.equal((await batchDirs()).length, 2, "空壳保留（等用户放弃），新批次另起一个目录");
    const changes = await office.changesOf("s1", file);
    assert.notEqual(changes.backup, null);
    assert.equal(changes.state, "committed");
    // 新批次真的能回退（备份是编辑前的文件）
    assert.deepEqual(await office.revert("s1", file), { ok: true, restored: 1 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("提升之后、清单之前崩溃：重启从 sidecar 补写清单，带 hash，可回退（P0-4）", async () => {
    const startedAt = 1_700_000_000_000;
    await writePromotedCrash("stamp-promoted-crash", file, startedAt);
    await writeFile(file, "AFTER");
    assert.deepEqual(await batchDirs(), ["stamp-promoted-crash"]);

    const { run } = fakeRunner();
    const office = service(run);
    const changes = await office.changesOf("s1", file);
    assert.notEqual(changes.backup, null, "sidecar 让这一批不必等到 commit 就能回退");
    assert.equal(changes.state, "prepared");
    const name = (await batchDirs())[0] as string;
    const manifest = await manifestOf(name);
    assert.equal(manifest.size, Buffer.byteLength("ORIGINAL"));
    assert.equal(manifest.sha256, sha256Of("ORIGINAL"));
    assert.equal(await readFile(join(backupsRoot(), name, "backup.meta.json"), "utf8").catch(() => null), null, "清单写好后 sidecar 清掉");
    assert.equal(await readFile(join(backupsRoot(), name, "transaction.json"), "utf8").catch(() => null), null, "事务标记清掉");

    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("崩溃窗口里备份同长度被改 / 被截断：backup-damaged，原文件不动（P0-4）", async () => {
    for (const damaged of ["ORIGINAQ", "ORIG"]) {
      await rm(backupsRoot(), { recursive: true, force: true });
      await writePromotedCrash("stamp-damaged", file, 1_700_000_000_000);
      await writeFile(join(backupsRoot(), "stamp-damaged", "backup.xlsx"), damaged);
      await writeFile(file, "AFTER");
      const before = await readFile(file, "utf8");

      const { run } = fakeRunner();
      const office = service(run);
      // 认领（不改盘）→ 回退必须拒绝
      assert.notEqual((await office.changesOf("s1", file)).backup, null);
      assert.deepEqual(await office.revert("s1", file), { ok: false, failure: { code: "backup-damaged" }, restored: 0 });
      assert.equal(await readFile(file, "utf8"), before);
      assert.deepEqual(await batchDirs(), ["stamp-damaged"], "拒绝回退不等于删备份");
    }
  });

  test("新布局批次没有任何 hash（无 sidecar 的旧残批）：拒绝回退，不写回内容不明的字节", async () => {
    await writeRawManifest("stamp-nohash", {
      version: 2,
      file,
      startedAt: 1_700_000_000_000,
      state: "preparing",
      backup: "backup.xlsx",
      items: [],
      size: null,
      sha256: null,
    });
    await writeFile(join(backupsRoot(), "stamp-nohash", "backup.xlsx"), "ORIGINAL");
    await writeFile(file, "AFTER");
    const { run } = fakeRunner();
    const office = service(run);
    assert.deepEqual(await office.revert("s1", file), { ok: false, failure: { code: "backup-damaged" }, restored: 0 });
    assert.equal(await readFile(file, "utf8"), "AFTER");
  });

  test("无 hash 的新布局残批：重启续用并 commit 后也不能被“洗白”，回退仍 backup-damaged", async () => {
    await writeRawManifest("stamp-nohash-commit", {
      version: 2,
      file,
      startedAt: 1_700_000_000_000,
      state: "preparing",
      backup: "backup.xlsx",
      items: [],
      size: null,
      sha256: null,
    });
    await writeFile(join(backupsRoot(), "stamp-nohash-commit", "backup.xlsx"), "ORIGINAQ");
    const { run } = fakeRunner();
    const restarted = service(run, { now: () => (clock += 1000) });
    const outcome = await restarted.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    const committed = await manifestOf("stamp-nohash-commit");
    assert.equal(committed.state, "committed");
    assert.equal(committed.sha256, null, "commit 不得拿当前备份重新计算 hash 补写");
    assert.equal(committed.size, Buffer.byteLength("ORIGINAQ"), "size 可以补，用来算配额");
    const afterEdit = await readFile(file, "utf8");

    const again = service(run, { now: () => (clock += 1000) });
    assert.deepEqual(await again.revert("s1", file), { ok: false, failure: { code: "backup-damaged" }, restored: 0 });
    assert.equal(await readFile(file, "utf8"), afterEdit, "原文件一个字节不动");
  });

  test("崩在 copying（暂存完整但未进入回收）：重启清掉暂存，不产生无主备份", async () => {
    const old = join(dir, "copying-old.xlsx");
    await writeFile(old, "ORIGINAL");
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000) });
    assert.ok(await office.edit("s1", old, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    const kept = await batchDirs();
    await writeStagingCrash("stamp-copying", file, 1_700_000_000_500, "copying");
    assert.equal((await stagingDirs()).length, 1);

    const restarted = service(run, { now: () => (clock += 1000) });
    assert.equal((await restarted.changesOf("s1", file)).backup, null, "copying 残目不能变成可回退批次");
    assert.deepEqual(await stagingDirs(), [], "暂存目录被清掉");
    assert.deepEqual(await batchDirs(), kept, "旧批一个不动");
  });

  test("崩在回收中（旧批已删、暂存完整）：重启提升为正式批，旧批不复活、新批可回退", async () => {
    const a = join(dir, "reclaim-a.xlsx");
    const b = join(dir, "reclaim-b.xlsx");
    for (const target of [a, b]) await writeFile(target, "ORIGINAL");
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 2 } });
    for (const target of [a, b]) {
      assert.ok(await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    }
    const [oldest] = await batchDirs();
    assert.ok(oldest !== undefined);
    await writeFile(file, "AFTER");
    // 模拟：新批已完整复制，旧批已删，整目录提升之前进程死掉
    await rm(join(backupsRoot(), oldest), { recursive: true, force: true });
    await writeStagingCrash("stamp-reclaiming", file, 1_700_000_000_500, "reclaiming", {
      reclaim: [{ layout: "batch", name: oldest }],
    });
    assert.deepEqual((await batchDirs()).length, 1);

    const restarted = service(run, { now: () => (clock += 1000), retention: { maxBatches: 2 } });
    const changes = await restarted.changesOf("s1", file);
    assert.notEqual(changes.backup, null, "事务标记 + sidecar 让暂存批在重启后补上");
    assert.equal(changes.state, "prepared");
    assert.deepEqual(await stagingDirs(), []);
    assert.equal((await batchDirs()).length, 2, "正式批次数回到上限，旧批没有被重放删除弄回来");
    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 0 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("暂存目录的 sidecar 与备份对不上：重启删掉残目，不提升损坏的备份", async () => {
    await writeStagingCrash("stamp-sidecar-bad", file, 1_700_000_000_500, "reclaiming", { breakSidecar: true });
    const { run } = fakeRunner();
    const office = service(run);
    assert.equal((await office.changesOf("s1", file)).backup, null);
    assert.deepEqual(await stagingDirs(), []);
    assert.deepEqual(await batchDirs(), []);
  });

  test("旧布局（<backup>.json + 备份文件）仍可认领与回退", async () => {
    const legacyBackup = join(backupsRoot(), "1700000000000-book.xlsx");
    await mkdir(backupsRoot(), { recursive: true });
    await writeFile(legacyBackup, "ORIGINAL");
    await writeFile(
      `${legacyBackup}.json`,
      JSON.stringify({
        file,
        startedAt: 1_700_000_000_000,
        items: [{ id: "1:0", command: "set", path: "/Sheet1/B2", before: "42", after: "99", author: "agent" }],
      }),
    );
    await writeFile(file, "AFTER");

    const { run } = fakeRunner();
    const office = service(run);
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.state, "committed", "旧清单没有 state，按 committed 处理");
    assert.equal(changes.backup, legacyBackup);
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 1);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    // 备份与清单一起删掉
    assert.deepEqual(await readdir(backupsRoot()), []);
  });
});

describe("暂存事务的真实崩溃点（注入 open 内部，不清理）", () => {
  test("copying：复制完成后死掉 → 重启清掉暂存，这次编辑没有回退路径，也不留无主备份", async () => {
    const { run } = fakeRunner();
    const crashed = service(run, { crashAt: "copying", now: () => (clock += 1000) });
    const outcome = await crashed.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false);
    assert.equal((await stagingDirs()).length, 1, "崩在 copying 会留下一个暂存目录");
    assert.deepEqual(await batchDirs(), [], "还没进入回收，正式批次一个没多");

    const restarted = service(run, { now: () => (clock += 1000) });
    assert.equal((await restarted.changesOf("s1", file)).backup, null);
    assert.deepEqual(await stagingDirs(), [], "重启后暂存目录必须清掉（要求 3）");
    assert.deepEqual(await batchDirs(), []);
  });

  test("reclaiming：旧批已删、提升前死掉 → 重启提升暂存批，可回退；省下的配额不被算错", async () => {
    const a = join(dir, "crash-reclaim-a.xlsx");
    const b = join(dir, "crash-reclaim-b.xlsx");
    for (const target of [a, b]) await writeFile(target, "ORIGINAL");
    const { run } = fakeRunner();
    const first = service(run, { now: () => (clock += 1000), retention: { maxBatches: 1 } });
    assert.ok(await first.edit("s1", a, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    assert.equal((await batchDirs()).length, 1);

    const crashed = service(run, { crashAt: "reclaiming", now: () => (clock += 1000), retention: { maxBatches: 1 } });
    const outcome = await crashed.edit("s1", b, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false, "开批死在回收里：这一次没有账上的备份");
    assert.equal((await batchDirs()).length, 0, "旧批已删");
    assert.equal((await stagingDirs()).length, 1);

    const restarted = service(run, { now: () => (clock += 1000), retention: { maxBatches: 1 } });
    const changes = await restarted.changesOf("s1", b);
    assert.notEqual(changes.backup, null, "事务标记 + sidecar 让新批在重启后补上，旧批已删也不能丢");
    assert.equal(changes.state, "prepared");
    assert.deepEqual(await stagingDirs(), []);
    assert.equal((await batchDirs()).length, 1);
    assert.deepEqual(await restarted.revert("s1", b), { ok: true, restored: 0 });
    assert.equal(await readFile(b, "utf8"), "ORIGINAL");
  });

  test("promoted：提升后、清单前死掉 → 重启从 sidecar 补清单，回退通过 hash 校验", async () => {
    const { run } = fakeRunner();
    const crashed = service(run, { crashAt: "promoted", now: () => (clock += 1000) });
    const outcome = await crashed.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false);
    assert.deepEqual(await stagingDirs(), [], "暂存目录已经提升成正式目录");
    assert.equal((await batchDirs()).length, 1);
    assert.equal(await readFile(join(backupsRoot(), (await batchDirs())[0] as string, "manifest.json"), "utf8").catch(() => ""), "", "清单还没写");

    const restarted = service(run, { now: () => (clock += 1000) });
    const changes = await restarted.changesOf("s1", file);
    assert.notEqual(changes.backup, null);
    assert.equal(changes.state, "prepared");
    const name = (await batchDirs())[0] as string;
    const manifest = await manifestOf(name);
    assert.equal(manifest.size, Buffer.byteLength("ORIGINAL"));
    assert.equal(manifest.sha256, sha256Of("ORIGINAL"));
    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 0 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("提升失败：暂存与事务标记留着（旧批已删不能丢数据），重启后恢复成正式批", async () => {
    const { run } = fakeRunner();
    const stuck = service(run, {
      now: () => (clock += 1000),
      promote: async () => {
        throw new Error("EPERM: rename failed");
      },
    });
    const outcome = await stuck.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false);
    assert.equal((await batchDirs()).length, 0, "提升失败时不能出现半个正式批次");
    const staging = await stagingDirs();
    assert.equal(staging.length, 1, "暂存目录留给恢复，不当作正式批也不删备份");
    assert.ok(await readFile(join(backupsRoot(), staging[0] as string, "backup.xlsx"), "utf8"));

    const restarted = service(run, { now: () => (clock += 1000) });
    const changes = await restarted.changesOf("s1", file);
    assert.notEqual(changes.backup, null);
    assert.deepEqual(await stagingDirs(), []);
    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 0 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });
});

describe("重启后先编辑：续用盘上的旧批次，不另开一批（P0-6）", () => {
  test("committed 批次：只一批、items 追加、回退到最初", async () => {
    const { run } = fakeRunner();
    const first = service(run);
    const firstEdit = await first.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(firstEdit.ok && firstEdit.kind === "edit");
    const before = await batchDirs();
    assert.equal(before.length, 1);

    // 「重启」：新实例、同一份备份根（进程里的清单都没了）
    const restarted = service(run, { now: () => (clock += 1000) });
    const second = await restarted.edit("s1", file, [{ op: "add", path: "/slide[1]", type: "shape", props: { text: "Hi" } }]);
    assert.ok(second.ok && second.kind === "edit");
    assert.equal(second.canRevert, true);

    const dirs = await batchDirs();
    assert.deepEqual(dirs, before, "续用同一批，不新开目录");
    const manifest = await manifestOf(dirs[0] as string);
    assert.equal(manifest.state, "committed");
    assert.equal(manifest.items.length, 2, "items 追加到同一份清单");
    assert.equal(
      await readFile(join(backupsRoot(), dirs[0] as string, "backup.xlsx"), "utf8"),
      "ORIGINAL",
      "备份仍是这一批开始时那份（没有被第二次编辑覆写）",
    );
    const changes = await restarted.changesOf("s1", file);
    assert.equal(changes.items.length, 2);
    assert.notEqual(changes.backup, null);

    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 2 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await batchDirs(), []);
  });

  test("prepared 批次（编辑成功、清单未提交）：续用而不是另开一批", async () => {
    const { run } = fakeRunner();
    const first = service(run);
    assert.ok(await first.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    const name = (await batchDirs())[0] as string;
    // 模拟「编辑成功、committed 清单还没写」的崩溃窗口
    await writeRawManifest(name, { ...(await manifestOf(name)), state: "prepared", items: [] });

    const restarted = service(run, { now: () => (clock += 1000) });
    assert.equal((await restarted.changesOf("s1", file)).state, "prepared");
    const outcome = await restarted.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 2 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true);

    assert.deepEqual(await batchDirs(), [name], "续用同一批");
    const manifest = await manifestOf(name);
    assert.equal(manifest.state, "committed");
    assert.equal(manifest.items.length, 1);
    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 1 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL", "回退到这一批的最初（不是上次重启后的状态）");
  });

  test("uncertain 批次：续用后状态落成 committed、items 追加、回退到最初", async () => {
    const { run: broken } = fakeRunner({ timeoutWrite: true, mutateOnFailure: true });
    const timedOut = service(broken);
    const failed = await timedOut.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.equal(failed.ok, false);
    const dirs = await batchDirs();
    assert.equal(dirs.length, 1);
    const uncertain = await manifestOf(dirs[0] as string);
    assert.equal(uncertain.state, "uncertain");
    assert.equal(uncertain.items.length, 0);
    assert.equal(await readFile(file, "utf8"), "PARTIAL-WRITE");

    const { run } = fakeRunner();
    const restarted = service(run, { now: () => (clock += 1000) });
    const outcome = await restarted.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 7 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true);

    assert.deepEqual(await batchDirs(), dirs, "复用 uncertain 那一批，不另开");
    const manifest = await manifestOf(dirs[0] as string);
    assert.equal(manifest.state, "committed", "这次写成功了：这一批不再是不确定状态");
    assert.equal(manifest.items.length, 1);
    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 1 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("重启后连续两次编辑：仍然只有一批（第二次也不开新批）", async () => {
    const { run } = fakeRunner();
    const first = service(run);
    assert.ok(await first.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    const before = await batchDirs();

    const restarted = service(run, { now: () => (clock += 1000) });
    for (const value of [2, 3]) {
      const outcome = await restarted.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value } }]);
      assert.ok(outcome.ok && outcome.kind === "edit");
      assert.deepEqual(await batchDirs(), before, "每一步都是同一批");
    }
    assert.equal((await manifestOf(before[0] as string)).items.length, 3);
    assert.deepEqual(await restarted.revert("s1", file), { ok: true, restored: 3 });
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });
});

describe("状态缺失 / 认不出的清单（保守按 uncertain）", () => {
  const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

  async function writeUnknownBatch(name: string, target: string, startedAt: number): Promise<void> {
    await writeRawManifest(name, {
      version: 2,
      file: target,
      startedAt,
      state: "needs-review", // 认不出的状态（例如更新版本 / 清单被改坏）
      backup: "backup.xlsx",
      items: [{ id: "1:0", command: "set", path: "/Sheet1/B2", before: "42", after: "99", author: "agent" }],
      size: "ORIGINAL".length,
      sha256: sha256Of("ORIGINAL"),
    });
    await writeFile(join(backupsRoot(), name, "backup.xlsx"), "ORIGINAL");
  }

  test("认不出的 state 当成 uncertain：不被配额回收，可以回退", async () => {
    const target = join(dir, "unknown.xlsx");
    await writeFile(target, "AFTER");
    await writeUnknownBatch("stamp-unknown", target, 1_600_000_000_000);

    const { run } = fakeRunner();
    // 配额 1 批：如果认不出的 state 被当成 committed（且最旧），下面两次编辑会把它删掉
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 1 } });
    const b = join(dir, "b.xlsx");
    const c = join(dir, "c.xlsx");
    await writeFile(b, "ORIGINAL-B");
    await writeFile(c, "ORIGINAL-C");
    assert.ok(await office.edit("s1", b, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    assert.ok(await office.edit("s1", c, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));

    const dirs = await batchDirs();
    assert.ok(dirs.includes("stamp-unknown"), "认不出状态的批次不能被配额当已提交批次删掉");
    assert.equal(dirs.length, 2, "只回收最旧的 committed（b），留下 uncertain 与最新 c");

    const restarted = service(run);
    const changes = await restarted.changesOf("s1", target);
    assert.equal(changes.state, "uncertain");
    assert.equal(changes.items.length, 1);
    assert.notEqual(changes.backup, null);
    const reverted = await restarted.revert("s1", target);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(target, "utf8"), "ORIGINAL");
    assert.equal((await batchDirs()).includes("stamp-unknown"), false);
  });

  test("认不出的 state 可以显式放弃", async () => {
    const target = join(dir, "unknown-discard.xlsx");
    await writeFile(target, "AFTER");
    await writeUnknownBatch("stamp-unknown-discard", target, 1_600_000_000_000);
    const { run } = fakeRunner();
    const office = service(run);
    const changes = await office.changesOf("s1", target);
    assert.equal(changes.state, "uncertain");
    assert.deepEqual(await office.discard("s1", target), { ok: true });
    assert.deepEqual(await batchDirs(), []);
  });
});

describe("完整性校验（P0-4）", () => {
  test("备份被截断：拒绝回退，原文件一个字节不动", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    const name = (await batchDirs())[0] as string;
    await writeFile(join(backupsRoot(), name, "backup.xlsx"), "ORIG");
    const before = await readFile(file, "utf8");

    const restarted = service(run);
    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, false);
    assert.deepEqual(reverted.failure, { code: "backup-damaged" });
    assert.equal(await readFile(file, "utf8"), before);
    // 备份还在（拒绝回退不等于删备份），用户可以自己处理
    assert.equal((await batchDirs()).length, 1);
  });

  test("备份字节被改（大小相同、hash 不同）：拒绝回退", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    const name = (await batchDirs())[0] as string;
    await writeFile(join(backupsRoot(), name, "backup.xlsx"), "ORIGINAQ");
    const before = await readFile(file, "utf8");
    const restarted = service(run);
    assert.deepEqual((await restarted.revert("s1", file)).failure, { code: "backup-damaged" });
    assert.equal(await readFile(file, "utf8"), before);
  });
});

describe("保留策略 A（P0-5）", () => {
  test("最多 maxBatches 个已提交批次：超限删最旧，最新仍可回退", async () => {
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 2 } });
    const files = [join(dir, "a.xlsx"), join(dir, "b.xlsx"), join(dir, "c.xlsx")];
    for (const target of files) await writeFile(target, "ORIGINAL");
    for (const target of files) {
      const outcome = await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
      assert.ok(outcome.ok);
    }
    assert.equal((await batchDirs()).length, 2);
    assert.equal((await office.changesOf("s1", files[0] as string)).backup, null, "最旧的批次被回收");
    assert.equal((await office.changesOf("s1", files[1] as string)).state, "committed");
    const changes = await office.changesOf("s1", files[2] as string);
    assert.equal(changes.state, "committed");
    assert.notEqual(changes.backup, null);
    const reverted = await office.revert("s1", files[2] as string);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(files[2] as string, "utf8"), "ORIGINAL");
  });

  test("30 批之后备份数量有界（20）且体积不超过配额", async () => {
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000) });
    const files: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      const target = join(dir, `book-${index}.xlsx`);
      files.push(target);
      await writeFile(target, `ORIGINAL-${index}`);
      const outcome = await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
      assert.ok(outcome.ok);
    }
    const dirs = await batchDirs();
    assert.equal(dirs.length, 20);
    let total = 0;
    for (const name of dirs) {
      const manifest = await manifestOf(name);
      total += manifest.size ?? 0;
    }
    assert.ok(total <= 512 * 1024 * 1024);
    assert.ok(total < 30 * 1024, "体积也是有界的（每份备份只有几十字节）");
  });

  test("额度被 uncertain 占满：新编辑不备份但继续，canRevert=false，且不删 uncertain", async () => {
    const { run: broken } = fakeRunner({ timeoutWrite: true, mutateOnFailure: true });
    const blocked = service(broken, { retention: { maxBytes: 10 } });
    const first = join(dir, "first.xlsx");
    await writeFile(first, "ORIGINAL1");
    await blocked.edit("s1", first, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.equal((await blocked.changesOf("s1", first)).state, "uncertain");

    const { run: normal } = fakeRunner();
    const office = service(normal, { retention: { maxBytes: 10 } });
    const second = join(dir, "second.xlsx");
    await writeFile(second, "ORIGINAL2");
    const outcome = await office.edit("s1", second, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false, "配额腾不出来：编辑继续，但没有备份");
    assert.equal(outcome.noBackupReason, "quota", "原因要如实说是配额，不是工作台不可用");
    assert.match(await readFile(second, "utf8"), /^AFTER:/);
    // uncertain 批次一个都没被删
    const dirs = await batchDirs();
    assert.equal(dirs.length, 1);
    assert.equal((await manifestOf(dirs[0] as string)).state, "uncertain");
  });

  test("没有工作台：编辑照常，但回执说清原因（no-workbench）", async () => {
    const { run } = fakeRunner();
    const office = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async () => null,
      run,
      now: () => 1,
    });
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false);
    assert.equal(outcome.noBackupReason, "no-workbench");
    assert.match(await readFile(file, "utf8"), /^AFTER:/);
  });
});

describe("备份复制 / 配额回收失败不吞旧批次（P0-7）", () => {
  test("配额要回收旧批、复制却失败：旧 committed 全部仍在、新批不留、回执说 backup-failed", async () => {
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 2 } });
    const old = [join(dir, "old-a.xlsx"), join(dir, "old-b.xlsx")];
    for (const target of old) {
      await writeFile(target, "ORIGINAL");
      assert.ok(await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    }
    const kept = await batchDirs();
    assert.equal(kept.length, 2);

    let copies = 0;
    const flaky = service(run, {
      now: () => (clock += 1000),
      retention: { maxBatches: 2 },
      copy: async () => {
        copies += 1;
        throw new Error("ENOSPC");
      },
    });
    const third = join(dir, "old-c.xlsx");
    await writeFile(third, "ORIGINAL");
    const outcome = await flaky.edit("s1", third, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false);
    assert.equal(outcome.noBackupReason, "backup-failed");
    assert.equal(copies, 1, "确实走到了复制这一步（失败点就在它）");
    assert.deepEqual(await batchDirs(), kept, "旧批次一个都没被删，新批也不留残骸");
    assert.deepEqual(await stagingDirs(), [], "复制失败不留暂存目录");
    for (const name of kept) {
      const manifest = await manifestOf(name);
      assert.equal(manifest.state, "committed");
      assert.equal(manifest.items.length, 1);
    }
    // 旧批次不只是目录还在：真的还能回退
    assert.deepEqual(await office.revert("s1", old[0] as string), { ok: true, restored: 1 });
    assert.equal(await readFile(old[0] as string, "utf8"), "ORIGINAL");
  });

  test("失败之后配额账没走偏：下一次成功开批只回收够用的那一个", async () => {
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 2 } });
    const a = join(dir, "quota-a.xlsx");
    const b = join(dir, "quota-b.xlsx");
    const c = join(dir, "quota-c.xlsx");
    for (const target of [a, b, c]) await writeFile(target, "ORIGINAL");
    for (const target of [a, b]) {
      assert.ok(await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    }

    const flaky = service(run, {
      now: () => (clock += 1000),
      retention: { maxBatches: 2 },
      copy: async () => {
        throw new Error("ENOSPC");
      },
    });
    const failed = await flaky.edit("s1", c, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(failed.ok && failed.kind === "edit");
    assert.equal(failed.canRevert, false);
    assert.equal((await batchDirs()).length, 2);

    const outcome = await office.edit("s1", c, [{ op: "set", path: "/Sheet1/B2", props: { value: 2 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true, "配额只被真正删掉的批次释放");
    const dirs = await batchDirs();
    assert.equal(dirs.length, 2, "仍然只删到能放下新批为止");
    assert.equal((await office.changesOf("s1", a)).backup, null, "最旧的 a 被回收");
    assert.notEqual((await office.changesOf("s1", b)).backup, null, "b 仍在");
    assert.notEqual((await office.changesOf("s1", c)).backup, null);
    assert.deepEqual(await office.revert("s1", b), { ok: true, restored: 1 });
    assert.equal(await readFile(b, "utf8"), "ORIGINAL");
  });
  test("旧已提交批次删不掉：新批不落地、旧批全在、回执说配额腾不出、下次成功仍只回收够用的", async () => {
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 2 } });
    const a = join(dir, "stuck-a.xlsx");
    const b = join(dir, "stuck-b.xlsx");
    const c = join(dir, "stuck-c.xlsx");
    for (const target of [a, b, c]) await writeFile(target, "ORIGINAL");
    for (const target of [a, b]) {
      assert.ok(await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]));
    }
    const kept = await batchDirs();
    assert.equal(kept.length, 2);

    let deletions = 0;
    const stuck = service(run, {
      now: () => (clock += 1000),
      retention: { maxBatches: 2 },
      remove: async () => {
        deletions += 1;
        throw new Error("EBUSY: resource busy or locked");
      },
    });
    const outcome = await stuck.edit("s1", c, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, false, "没腾出额度就不给回退按钮");
    assert.equal(outcome.noBackupReason, "quota", "原因是配额腾不出，而不是复制失败");
    assert.equal(deletions, 1, "确实尝试过删最旧的那批");
    assert.match(await readFile(c, "utf8"), /^AFTER:/, "编辑照常继续");
    assert.deepEqual(await batchDirs(), kept, "新批目录不落地，旧批一个不少");
    assert.deepEqual(await stagingDirs(), [], "删不掉旧批时新批的暂存目录也清掉，不留无主备份");
    for (const name of kept) {
      const manifest = await manifestOf(name);
      assert.equal(manifest.state, "committed");
      assert.equal(manifest.items.length, 1);
      // 备份字节也还在（不只看目录名）
      assert.equal(await readFile(join(backupsRoot(), name, "backup.xlsx"), "utf8"), "ORIGINAL");
    }

    // 删得掉的时候：下一次成功开批只回收够用的那一个（a 最旧，被回收；b 留下）
    const retried = await office.edit("s1", c, [{ op: "set", path: "/Sheet1/B2", props: { value: 2 } }]);
    assert.ok(retried.ok && retried.kind === "edit");
    assert.equal(retried.canRevert, true);
    assert.equal((await batchDirs()).length, 2, "仍然只删到能放下新批为止");
    assert.equal((await office.changesOf("s1", a)).backup, null, "最旧的 a 被回收");
    assert.notEqual((await office.changesOf("s1", b)).backup, null, "b 仍在");
    assert.notEqual((await office.changesOf("s1", c)).backup, null);
    assert.deepEqual(await office.revert("s1", b), { ok: true, restored: 1 });
    assert.equal(await readFile(b, "utf8"), "ORIGINAL");
  });
});

describe("认领性能（P0-3）", () => {
  test("200 份清单 adopt 小于 100ms（只读清单，不读备份字节）", async () => {
    await mkdir(backupsRoot(), { recursive: true });
    for (let index = 0; index < 200; index += 1) {
      const name = `stamp-${String(index).padStart(3, "0")}`;
      await writeRawManifest(name, {
        version: 2,
        file: index === 199 ? file : join(dir, `other-${index}.xlsx`),
        startedAt: 1_700_000_000_000 + index,
        state: "committed",
        backup: "backup.xlsx",
        items: [{ id: `${index}:0`, command: "set", path: "/Sheet1/B2", before: "42", after: "99", author: "agent" }],
        size: 1234,
        sha256: "0".repeat(64),
      });
    }
    const { run } = fakeRunner();
    const office = service(run);
    const started = performance.now();
    const changes = await office.changesOf("s1", file);
    const elapsed = performance.now() - started;
    assert.equal(changes.items.length, 1);
    assert.equal(changes.startedAt, 1_700_000_000_000 + 199);
    assert.ok(elapsed < 100, `adopt took ${elapsed.toFixed(1)}ms`);
  });
});

describe("并发开关的配额边界（P0-5）", () => {
  interface QuotaSample {
    batches: number;
    committed: number;
    bytes: number;
    staging: number;
  }

  /**
   * 按盘上真实状态数：**正式保留批次**（目录数 / 已提交批次数 / 占用的字节）。
   * `.staging-*` 是未提交临时态，单独计数，不计入保留配额；
   * 已提升、清单还没写的批次按 sidecar 的 size 计（不能少算体积）。
   */
  async function snapshot(): Promise<QuotaSample> {
    const entries = await readdir(backupsRoot(), { withFileTypes: true }).catch(() => []);
    let batches = 0;
    let committed = 0;
    let bytes = 0;
    let staging = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".staging-")) {
        staging += 1;
        continue;
      }
      batches += 1;
      try {
        const manifest = JSON.parse(await readFile(join(backupsRoot(), entry.name, "manifest.json"), "utf8")) as RawManifest;
        if (manifest.state === "committed") committed += 1;
        bytes += manifest.size ?? 0;
      } catch {
        // 提升后清单还没写：正式批次仍占体积，按 sidecar 算
        try {
          const meta = JSON.parse(await readFile(join(backupsRoot(), entry.name, "backup.meta.json"), "utf8")) as { size?: number };
          bytes += meta.size ?? 0;
        } catch {
          // 目录刚建、标记还没写：开批临界区的一段，长度很短
        }
      }
    }
    return { batches, committed, bytes, staging };
  }

  /** 跑任务的同时每 2ms 采一次盘上状态，用来证「任何时刻」都不超限 */
  async function sampleWhile(task: () => Promise<void>): Promise<QuotaSample[]> {
    const samples: QuotaSample[] = [];
    let done = false;
    const poll = (async () => {
      while (!done) {
        samples.push(await snapshot());
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    await task();
    done = true;
    await poll;
    samples.push(await snapshot());
    return samples;
  }

  /** 写批次慢一点：让 25 次开批都落在「上一批还没 commit」的窗口里（真并发） */
  function slowWrite(setup: ReturnType<typeof fakeRunner>): OfficeRunner {
    return async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return setup.run(b, argv, opts);
    };
  }

  /**
   * 在**提升发生的这一刻**（rename 之后、清单之前）取一次盘上快照——这是旧实现
   * 「先复制新备份、再回收旧批」真正会超配额的那一瞬间，不用靠 2ms 采样碰运气。
   */
  function recordPeaks(): { peaks: QuotaSample[]; promote: (source: string, target: string) => Promise<void> } {
    const peaks: QuotaSample[] = [];
    return {
      peaks,
      promote: async (source, target) => {
        await rename(source, target);
        peaks.push(await snapshot());
      },
    };
  }

  test("25 个不同文件同时编辑：任一瞬间已提交批次不超过 20，总数有界", async () => {
    const setup = fakeRunner();
    const recorded = recordPeaks();
    const office = service(slowWrite(setup), { now: () => (clock += 1000), promote: recorded.promote });
    const files: string[] = [];
    for (let index = 0; index < 25; index += 1) {
      const target = join(dir, `burst-${index}.xlsx`);
      files.push(target);
      await writeFile(target, `ORIGINAL-${index}`);
    }

    const outcomes: boolean[] = [];
    const samples = await sampleWhile(async () => {
      await Promise.all(
        files.map(async (target) => {
          const outcome = await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
          assert.ok(outcome.ok && outcome.kind === "edit");
          outcomes.push(outcome.canRevert);
        }),
      );
    });

    assert.equal(outcomes.length, 25);
    assert.equal(recorded.peaks.length, 25);
    assert.ok(
      recorded.peaks.every((sample) => sample.batches <= 20),
      `提升那一瞬间正式保留批次也 ≤ 20：${recorded.peaks.map((sample) => sample.batches).join(",")}`,
    );
    assert.ok(
      samples.every((sample) => sample.committed <= 20),
      `任一瞬间 committed 都 ≤ 20：${samples.map((sample) => sample.committed).join(",")}`,
    );
    assert.ok(
      samples.every((sample) => sample.batches <= 20),
      `任一瞬间正式保留批次都 ≤ 20（含已提升、清单未写的那一瞬）：${samples.map((sample) => sample.batches).join(",")}`,
    );
    const final = await snapshot();
    assert.ok(final.batches <= 20, `批次目录不能超过 20（实际 ${final.batches}）`);
    assert.equal(final.staging, 0, "结束后暂存目录必须清空");
    assert.deepEqual(await stagingDirs(), []);
    const dirs = await batchDirs();
    assert.ok(dirs.length <= 20);
    const states = await Promise.all(dirs.map(async (name) => (await manifestOf(name)).state));
    assert.ok(states.every((state) => state === "committed"));
    assert.ok(final.committed <= 20);
  });

  test("12 个 100B 文件同时编辑（配额 1000B）：任一瞬间体积不超配额", async () => {
    const setup = fakeRunner();
    const recorded = recordPeaks();
    const office = service(slowWrite(setup), { now: () => (clock += 1000), retention: { maxBytes: 1000 }, promote: recorded.promote });
    const files: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const target = join(dir, `bytes-${index}.xlsx`);
      files.push(target);
      await writeFile(target, "x".repeat(100));
    }

    const samples = await sampleWhile(async () => {
      await Promise.all(
        files.map(async (target) => {
          const outcome = await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
          assert.ok(outcome.ok);
        }),
      );
    });

    assert.equal(recorded.peaks.length, 12);
    assert.ok(
      recorded.peaks.every((sample) => sample.bytes <= 1000),
      `提升那一瞬间保留体积也 ≤ 1000：${recorded.peaks.map((sample) => sample.bytes).join(",")}`,
    );
    assert.ok(
      samples.every((sample) => sample.bytes <= 1000),
      `任一瞬间保留体积都 ≤ 1000：${samples.map((sample) => sample.bytes).join(",")}`,
    );
    assert.ok(
      samples.every((sample) => sample.batches <= 10),
      `任一瞬间正式保留批次都 ≤ 10：${samples.map((sample) => sample.batches).join(",")}`,
    );
    const final = await snapshot();
    assert.ok(final.bytes <= 1000, `最终 ${final.bytes}B`);
    assert.ok(final.batches <= 10, `100B × 1000B 配额最多 10 批（实际 ${final.batches}）`);
    assert.equal(final.staging, 0, "结束后暂存目录必须清空");
    assert.deepEqual(await stagingDirs(), []);
    // 每个落盘的已提交批次都有真实备份（不是只写了清单）
    for (const name of await batchDirs()) {
      const manifest = await manifestOf(name);
      assert.equal(manifest.size, 100);
      assert.match(await readFile(join(backupsRoot(), name, "backup.xlsx"), "utf8"), /^x{100}$/);
    }
  });

  test("超额时只删够用的最旧批次（顺序 6 次，maxBatches=3）", async () => {
    const { run } = fakeRunner();
    const office = service(run, { now: () => (clock += 1000), retention: { maxBatches: 3 } });
    const files: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const target = join(dir, `seq-${index}.xlsx`);
      files.push(target);
      await writeFile(target, `ORIGINAL-${index}`);
      const outcome = await office.edit("s1", target, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
      assert.ok(outcome.ok);
      // 每一步都不超限
      assert.ok((await batchDirs()).length <= 3);
    }
    const dirs = await batchDirs();
    assert.equal(dirs.length, 3, "只删到能放下新批次为止，不多删");
    const kept = new Set((await Promise.all(dirs.map(async (name) => manifestOf(name)))).map((manifest) => manifest.file));
    assert.deepEqual(kept, new Set(files.slice(3)), "留下最新的 3 批，删掉最旧的 3 批");
  });
});
