/**
 * OfficeService 的账：批改 → 备份 → 改动清单 → 整批回退，全用假 runner 走（不依赖
 * 本机装没装 OfficeCLI）。真二进制的行为由真机验收盖，这里钉的是我们自己的纪律：
 *   - 这一批的第一次编辑才备份，同批后续编辑不覆盖它；
 *   - 读旧值与写分开（读失败不影响写，写失败整批不落盘、清单不记）；
 *   - 回退是整份文件还原，回退后清单清空、界面收到通知。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import type { OfficeRunResult } from "./cli.ts";
import type { OfficeRunner } from "./cli.ts";
import { officeChangesFromCellEdits, type OfficeAgentOutcome } from "../../shared/office.ts";
import { holdExclusive, waitReadable } from "../xlsx/hold-lock.test-util.ts";
import { guardXlsxWrite } from "../xlsx/guard.ts";
import { OfficeService } from "./service.ts";

let dir = "";
let bin = "";
let file = "";
/** 样张的原始字节（回退 / 被拒之后要逐字节比回去） */
let original: Buffer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-office-svc-"));
  bin = join(dir, "officecli.exe");
  await writeFile(bin, "");
  file = join(dir, "book.xlsx");
  // 真 xlsx：写前检查（guard.ts）要解 zip / 工作表，假文本文件过不了这一关
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Sheet1");
  sheet.getCell("A1").value = "ORIGINAL";
  sheet.getCell("C2").value = 2;
  sheet.getCell("D2").value = { formula: "C2*2", result: 4 };
  sheet.getCell("D3").value = { sharedFormula: "D2", result: 6 };
  await workbook.xlsx.writeFile(file);
  original = await readFile(file);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Call {
  argv: readonly string[];
  stdin: string | undefined;
}

/** 假 officecli：--version / view html / batch（读与写都按 stdin 的 JSON 答）。`failWrites` = 先失败几次写批次（之后成功） */
function fakeRunner(options: {
  failWrite?: boolean;
  failWrites?: number;
  timeoutWrite?: boolean;
  versionOk?: boolean;
  /** 写批次被文件锁挡住：report = batch JSON 里逐项报 EBUSY，envelope = 真 officecli 的顶层 io_error，stderr = 只有退出码 + stderr 原文 */
  lockWrite?: "report" | "envelope" | "stderr";
} = {}): {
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
      if (options.timeoutWrite === true) {
        return { code: null, stdout: "", stderr: "", elapsedMs: 15_000, timedOut: true };
      }
      const items = JSON.parse(opts.stdin ?? "[]") as { command: string; path?: string; parent?: string; type?: string; props?: Record<string, string> }[];
      if (items.every((item) => item.command === "get")) {
        return done(0, JSON.stringify({
          success: true,
          data: { results: items.map((item, index) => ({ index, success: true, output: { results: [{ path: item.path, text: "42" }] } })) },
        }));
      }
      if (options.lockWrite === "report") {
        return done(1, JSON.stringify({
          success: false,
          data: {
            results: items.map((item, index) => ({
              index,
              success: false,
              error: "EBUSY: resource busy or locked, open 'book.xlsx'",
            })),
          },
        }));
      }
      if (options.lockWrite === "envelope") {
        // 真机（1.0.158）被另一个进程以 FileShare.Read 占着时就是这个形状：
        // 顶层 success:false + error{code:io_error}，没有 data.results（parse 会退成 parsed:false）
        return done(1, JSON.stringify({
          success: false,
          error: {
            error: "The process cannot access the file because it is being used by another process.",
            code: "io_error",
          },
        }));
      }
      if (options.lockWrite === "stderr") {
        return {
          code: 1,
          stdout: "",
          stderr: "Unhandled exception: System.IO.IOException: EBUSY: resource busy or locked, rename 'book.xlsx'",
          elapsedMs: 7,
          timedOut: false,
        };
      }
      if (options.failWrite === true || writeFailuresLeft > 0) {
        if (writeFailuresLeft > 0) writeFailuresLeft -= 1;
        return done(1, JSON.stringify({
          success: false,
          data: { results: items.map((item, index) => ({ index, success: false, error: "Element not found", code: "not_found" })) },
        }));
      }
      await fakeWrite(file, items);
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

/**
 * 假写盘：往 zip 里塞一个标记条目（文件仍是合法的 .xlsx）。不能直接把样张写成文本——
 * 写前检查（guard.ts）下一次编辑还要解它。
 */
async function fakeWrite(path: string, items: readonly unknown[]): Promise<void> {
  const zip = await JSZip.loadAsync(await readFile(path));
  zip.file("orbita-test/after.json", JSON.stringify(items));
  await writeFile(path, await zip.generateAsync({ type: "nodebuffer" }));
}

/** 假写盘的标记（没写过回 null） */
async function afterMarkerOf(path: string): Promise<string | null> {
  const zip = await JSZip.loadAsync(await readFile(path));
  const entry = zip.file("orbita-test/after.json");
  return entry === null ? null : entry.async("string");
}

function service(run: OfficeRunner, configured?: string): OfficeService {
  return new OfficeService({
    configuredPath: async () => configured,
    candidatesFor: () => [{ path: bin, source: "settings" }],
    backupDir: async () => join(dir, "backups"),
    run,
    now: () => 1_700_000_000_000,
    // 单测不依赖打包产物 out/main/xlsx-worker.js：进程内跑同一份 guard
    guard: (path, input) => guardXlsxWrite(path, input),
  });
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
  test("先备份再写；读旧值走单独的读批次；清单有前值与后值", async () => {
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, true);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.items.length, 1);
    assert.equal(outcome.items[0]?.before, "42");
    assert.equal(outcome.items[0]?.after, "99");
    assert.equal(outcome.canRevert, true);

    // 备份里有原文件（同目录还有一份清单 .json）
    const backups = await readdir(join(dir, "backups"));
    assert.equal(backups.filter((name) => !name.endsWith(".json")).length, 1);
    const backupName = backups.find((name) => !name.endsWith(".json")) as string;
    assert.equal(Buffer.compare(original, await readFile(join(dir, "backups", backupName))), 0);

    // 读批次用了 --best-effort，写批次没有
    const batches = calls.filter((call) => call.argv[0] === "batch");
    assert.equal(batches.length, 2);
    assert.ok(batches[0]?.argv.includes("--best-effort"));
    assert.equal(batches[1]?.argv.includes("--best-effort"), false);

    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.backup, join(dir, "backups", backupName));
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
    assert.equal((await readdir(join(dir, "backups"))).filter((name) => !name.endsWith(".json")).length, 1);
    // 第二次写盘之后备份仍是批次开始前的那份：回退把两次改动一起撤掉
    assert.notEqual(await afterMarkerOf(file), null, "假写盘应当留下标记");
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 2);
    assert.equal(Buffer.compare(original, await readFile(file)), 0);
  });

  test("整批回退：文件逐字节还原、清单清空、界面收到通知", async () => {
    const { run } = fakeRunner();
    const office = service(run);
    const notices: string[] = [];
    const withNotify = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async () => join(dir, "backups"),
      run,
      now: () => 1,
      notify: (path) => notices.push(path),
      guard: (path, input) => guardXlsxWrite(path, input),
    });
    await withNotify.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.notEqual(await afterMarkerOf(file), null, "假写盘应当留下标记");
    const reverted = await withNotify.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 1);
    assert.equal(Buffer.compare(original, await readFile(file)), 0);
    assert.equal((await withNotify.changesOf("s1", file)).items.length, 0);
    assert.deepEqual(notices, [file, file]);
    // 没有改动可退
    assert.equal((await office.revert("s1", file)).ok, false);
  });

  test("重启后清单从备份旁的 .json 认领，回退仍然可用（备份与清单一起删）", async () => {
    const { run } = fakeRunner();
    const first = service(run);
    await first.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    const backups = await readdir(join(dir, "backups"));
    assert.equal(backups.filter((name) => name.endsWith(".json")).length, 1);

    // 新进程（内存里的清单没了）：从盘上认领
    const second = service(run);
    const changes = await second.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.items[0]?.path, "/Sheet1/B2");
    assert.equal(changes.backup, join(dir, "backups", (backups.find((name) => name.endsWith(".json")) as string).slice(0, -5)));

    const reverted = await second.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(Buffer.compare(original, await readFile(file)), 0);
    assert.deepEqual(await readdir(join(dir, "backups")), []);
  });

  test("写批次原子失败：不回 ok、不记清单、盘上文件一个字节没动（备份也不留）", async () => {
    const { run } = fakeRunner({ failWrite: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    assert.ok(!outcome.ok);
    assert.match(outcome.error, /nothing was written/i);
    assert.equal(Buffer.compare(original, await readFile(file)), 0);
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 0);
    assert.equal(changes.backup, null);
    assert.equal(changes.startedAt, null, "失败的尝试不该留下一个空批次");
    // 备份在建了之后才发现整批失败：删掉，不留没人认领的孤儿
    assert.deepEqual(await readdir(join(dir, "backups")), []);
  });

  /**
   * 回归：一次被拒的 edit_office 之后再成功改同一份文件，改动必须仍然可回退。
   * 失败的那次已经把自己的备份删了，批次也就没有存在的理由；下一次编辑要重新备份。
   */
  test("被拒一次后重试成功：重新备份、canRevert 为真，回退逐字节还原", async () => {
    const { run } = fakeRunner({ failWrites: 1 });
    const office = service(run);
    const rejected = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(rejected.ok, false);
    // 写前检查在备份之前就拒了：备份目录可能根本没建
    assert.deepEqual(existsSync(join(dir, "backups")) ? await readdir(join(dir, "backups")) : [], []);

    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true, "成功改动之后回退按钮必须是亮的");
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal((await readdir(join(dir, "backups"))).filter((name) => !name.endsWith(".json")).length, 1);
    assert.notEqual(changes.backup, null);
    assert.equal(Buffer.compare(original, await readFile(String(changes.backup))), 0);

    assert.notEqual(await afterMarkerOf(file), null, "假写盘应当留下标记");
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 1);
    assert.equal(Buffer.compare(original, await readFile(file)), 0);
    assert.deepEqual(await readdir(join(dir, "backups")), []);
  });

  test("写批次超时：回 ok:false 并说明备份位置，不把超时当成功", async () => {
    const { run } = fakeRunner({ timeoutWrite: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    assert.ok(!outcome.ok);
    assert.match(outcome.error, /timed out/);
    // 空备份已经删掉：提示不能再说「备份还在 at —」
    assert.doesNotMatch(outcome.error, /at —/);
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
        const names = await readdir(join(dir, "backups"));
        seen.backup = names.find((name) => !name.endsWith(".json")) ?? null;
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
    assert.equal(Buffer.compare(original, await readFile(join(dir, "backups", String(seen.backup)))), 0);
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.items[0]?.author, "user");
    assert.equal(changes.items[0]?.path, "/Sheet1/B2");
    // 回退仍然回到这次网格保存之前
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(Buffer.compare(original, await readFile(file)), 0);
  });

  test("网格保存失败（冲突 / 越界）：不记清单，空备份也删掉", async () => {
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
    assert.deepEqual(await readdir(join(dir, "backups")), []);
  });

  test("同一份文件的两次编辑排队（不会交叉写）", async () => {
    const { run } = fakeRunner();
    const office = service(run);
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
      guard: (path, input) => guardXlsxWrite(path, input),
    });
    await Promise.all([
      queued.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]),
      queued.edit("s1", file, [{ op: "set", path: "/Sheet1/B3", props: { value: 2 } }]),
    ]);
    assert.deepEqual(order, ["start", "end", "start", "end"]);
    assert.equal((await queued.changesOf("s1", file)).items.length, 2);
  });
});

describe("写前检查：保护表 / 共享公式 / 危险公式（备份之前拒绝）", () => {
  test("保护表：code protected-sheet，不 spawn 写批次、不建备份，文件逐字节不变", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Sheet1");
    sheet.getCell("A1").value = "keep";
    await sheet.protect("pw", { selectLockedCells: true });
    await workbook.xlsx.writeFile(file);
    const before = await readFile(file);

    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/A1", props: { value: "x" } }]);
    assert.equal(outcome.ok, false);
    assert.ok(!outcome.ok);
    assert.equal(outcome.code, "protected-sheet");
    assert.match(outcome.error, /protected/i);
    assert.equal(calls.filter((call) => call.argv[0] === "batch").length, 0, "被拒时不该跑 officecli 写批次");
    assert.equal(existsSync(join(dir, "backups")), false, "保护表要在创建备份之前拒绝");
    assert.equal(Buffer.compare(before, await readFile(file)), 0);
  });

  test("共享公式组长 / 成员：单格 set 都拒绝（code shared-formula），成员也算", async () => {
    const before = await readFile(file);
    for (const [path, expected] of [
      ["/Sheet1/D2", /head/i],
      ["/Sheet1/D3", /member/i],
      ["/Sheet1/$D$3", /member/i],
    ] as const) {
      const { run, calls } = fakeRunner();
      const office = service(run);
      const outcome = await office.edit("s1", file, [{ op: "set", path, props: { value: 9 } }]);
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok);
      assert.equal(outcome.code, "shared-formula");
      assert.match(outcome.error, expected);
      assert.equal(calls.filter((call) => call.argv[0] === "batch").length, 0);
      assert.equal(Buffer.compare(before, await readFile(file)), 0);
    }
  });

  test("危险公式：props.formula 过闸（value 里的字符串是字面量，不当公式）", async () => {
    const before = await readFile(file);
    const cases: Record<string, string>[] = [
      { formula: '=WEBSERVICE("https://example.com")' },
      { formula: "=HYPERLINK(\"https://example.com\",\"x\")" },
      { formula: '=IF(C2>0,_xlfn.FILTERXML("<a/>","//a"),0)' },
    ];
    for (const props of cases) {
      const { run, calls } = fakeRunner();
      const office = service(run);
      const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props }]);
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok);
      assert.equal(outcome.code, "unsafe-formula");
      assert.match(outcome.error, /(WEBSERVICE|HYPERLINK|FILTERXML)/);
      assert.equal(calls.filter((call) => call.argv[0] === "batch").length, 0);
      assert.equal(Buffer.compare(before, await readFile(file)), 0);
    }

    // 同样内容放在 value 里就是文本：不拦，并带 type=string（真机验过 =1+1 不会落成公式）
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [
      { op: "set", path: "/Sheet1/B2", props: { value: '=WEBSERVICE("https://example.com")' } },
    ]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    const batch = calls.filter((call) => call.argv[0] === "batch" && !call.argv.includes("--best-effort"));
    const items = JSON.parse(batch[0]?.stdin ?? "[]") as { command: string; props?: Record<string, string> }[];
    assert.deepEqual(
      items.filter((item) => item.command === "set").map((item) => item.props),
      [{ value: '=WEBSERVICE("https://example.com")', type: "string" }],
    );
  });

  test("字面量字符串：=1+1 / +1 / 00123 都带 type=string 交给 OfficeCLI（不转成 formula）", async () => {
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [
      { op: "set", path: "/Sheet1/B2", props: { value: "=1+1" } },
      { op: "set", path: "/Sheet1/B3", props: { value: "+1" } },
      { op: "set", path: "/Sheet1/B4", props: { value: "00123" } },
      { op: "set", path: "/Sheet1/B5", props: { value: 42 } },
      { op: "set", path: "/Sheet1/B6", props: { formula: "SUM(1,1)" } },
      { op: "set", path: "/Sheet1/B7", props: { value: "12", type: "number" } },
      { op: "set", path: "/Sheet1/B8", props: { value: "=2+2" } },
      // value + formula 同时给：公式赢，value 不落盘（也不进清单的「改后」）
      { op: "set", path: "/Sheet1/B9", props: { value: "x", formula: "SUM(2,2)" } },
    ]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    const batch = calls.filter((call) => call.argv[0] === "batch" && !call.argv.includes("--best-effort"));
    assert.equal(batch.length, 1);
    const items = JSON.parse(batch[0]?.stdin ?? "[]") as { command: string; path?: string; props?: Record<string, string> }[];
    const writes = items.filter((item) => item.command === "set");
    assert.deepEqual(writes.map((item) => item.props), [
      { value: "=1+1", type: "string" },
      { value: "+1", type: "string" },
      { value: "00123", type: "string" },
      // 数字不补 type=string：调用方想要数字就传 JSON 数字
      { value: "42" },
      { formula: "SUM(1,1)" },
      // 字符串值无条件压成 type=string（显式 type=number 也不行：真机上它会变公式）
      { value: "12", type: "string" },
      // 普通单元格同样要按字面量写
      { value: "=2+2", type: "string" },
      // 公式赢，value 被丢掉
      { formula: "SUM(2,2)" },
    ]);
    // 只有显式给 formula 的那两条带 formula；字符串值一律没有 formula
    assert.deepEqual(
      writes.map((item) => item.props !== undefined && "formula" in item.props),
      [false, false, false, false, true, false, false, true],
    );
  });

  test("props.text：和 value 一样按字面量写；text 覆盖 value；formula 赢并删掉 value/text", async () => {
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [
      { op: "set", path: "/Sheet1/B2", props: { text: "=1+1" } },
      { op: "set", path: "/Sheet1/B3", props: { text: "+1", value: "ignored" } },
      { op: "set", path: "/Sheet1/B4", props: { text: '=WEBSERVICE("https://x")' } },
      { op: "set", path: "/Sheet1/B5", props: { formula: "1+1", text: '=WEBSERVICE("https://y")' } },
      { op: "add", path: "/Sheet1", type: "cell", props: { ref: "B6", text: "-1" } },
      { op: "set", path: "/Sheet1/B7", props: { text: "@x" } },
      { op: "set", path: "/Sheet1/B8", props: { text: "00123" } },
    ]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    const batch = calls.filter((call) => call.argv[0] === "batch" && !call.argv.includes("--best-effort"));
    assert.equal(batch.length, 1);
    const items = JSON.parse(batch[0]?.stdin ?? "[]") as {
      command: string;
      path?: string;
      props?: Record<string, string>;
    }[];
    const writes = items.filter((item) => item.command === "set");
    assert.deepEqual(
      writes.map((item) => [item.path, item.props]),
      [
        ["/Sheet1/B2", { value: "=1+1", type: "string" }],
        // text 覆盖 value，并统一成 value + type=string
        ["/Sheet1/B3", { value: "+1", type: "string" }],
        // 危险字符串在 text 里也是字面量，不当公式拦
        ["/Sheet1/B4", { value: '=WEBSERVICE("https://x")', type: "string" }],
        // formula 赢：text 被删掉
        ["/Sheet1/B5", { formula: "1+1" }],
        // add cell 的 text 同样走 set + type=string
        ["/Sheet1/B6", { value: "-1", type: "string" }],
        ["/Sheet1/B7", { value: "@x", type: "string" }],
        ["/Sheet1/B8", { value: "00123", type: "string" }],
      ],
    );
    // 没有任何一条把 text 留在 props 里（否则 OfficeCLI 又会拿它当公式）
    assert.equal(writes.some((item) => item.props !== undefined && "text" in item.props), false);

    // 危险公式 + 安全 text：公式赢，guard 仍拒
    const before = await readFile(file);
    const refused = await office.edit("s1", file, [
      { op: "set", path: "/Sheet1/B2", props: { formula: '=WEBSERVICE("https://x")', text: "safe" } },
    ]);
    assert.equal(refused.ok, false);
    assert.ok(!refused.ok);
    assert.equal(refused.code, "unsafe-formula");
    assert.equal(Buffer.compare(before, await readFile(file)), 0);
  });

  test("props 键大小写：归一成小写；Text/VALUE 字面量；FORMULA/Formula/arrayformula 拒绝；重复键拒整批", async () => {
    // 1) 正常路径：大小写归一、text 仍是字面量、安全 arrayformula 放行、formula+arrayformula 只留 arrayformula
    const { run, calls } = fakeRunner();
    const office = service(run);
    const outcome = await office.edit("s1", file, [
      { op: "set", path: "/Sheet1/B2", props: { Text: "=1+1" } },
      { op: "set", path: "/Sheet1/B3", props: { VALUE: "+1" } },
      { op: "set", path: "/Sheet1/B4", props: { ArrayFormula: "SUM(A1:A2*B1:B2)" } },
      { op: "set", path: "/Sheet1/B5", props: { formula: "1+1", arrayformula: "SUM(C1:C2)" } },
      { op: "set", path: "/Sheet1/B6", props: { Text: "=9", Formula: "2+2" } },
      { op: "add", path: "/Sheet1", type: "cell", props: { REF: "B7", Text: "=2+2" } },
    ]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    const batch = calls.filter((call) => call.argv[0] === "batch" && !call.argv.includes("--best-effort"));
    assert.equal(batch.length, 1);
    const items = JSON.parse(batch[0]?.stdin ?? "[]") as {
      command: string;
      path?: string;
      props?: Record<string, string>;
    }[];
    const writes = items.filter((item) => item.command === "set");
    assert.deepEqual(
      writes.map((item) => [item.path, item.props]),
      [
        // Text → value + type=string（OfficeCLI 大小写不敏感，这里先归一）
        ["/Sheet1/B2", { value: "=1+1", type: "string" }],
        ["/Sheet1/B3", { value: "+1", type: "string" }],
        // 安全数组公式放行，键已归一小写
        ["/Sheet1/B4", { arrayformula: "SUM(A1:A2*B1:B2)" }],
        // formula + arrayformula 并存：arrayformula 胜出，被压过的 formula 删掉
        ["/Sheet1/B5", { arrayformula: "SUM(C1:C2)" }],
        // formula 赢：Text / Formula 归一后删掉 text
        ["/Sheet1/B6", { formula: "2+2" }],
        // add cell 的 REF / Text 同样归一，走 set + type=string
        ["/Sheet1/B7", { value: "=2+2", type: "string" }],
      ],
    );

    // 2) 危险公式的各种大小写 / arrayformula：全部拒绝，不 spawn 写批次
    const before = await readFile(file);
    const blocked: Record<string, string>[] = [
      { FORMULA: '=WEBSERVICE("https://x")' },
      { Formula: '=IMAGE("https://x")' },
      { ArrayFormula: '=WEBSERVICE("https://x")' },
      { arrayformula: '=WEBSERVICE("https://x")' },
      { formula: "1+1", arrayformula: '=WEBSERVICE("https://x")' },
      { ArrayFormula: '=IMAGE("https://x")', formula: "1+1" },
    ];
    for (const props of blocked) {
      const { run: blockedRun, calls: blockedCalls } = fakeRunner();
      const blockedOffice = service(blockedRun);
      const refused = await blockedOffice.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props }]);
      assert.equal(refused.ok, false, `应拒绝：${JSON.stringify(props)}`);
      assert.ok(!refused.ok);
      assert.equal(refused.code, "unsafe-formula");
      assert.equal(blockedCalls.filter((call) => call.argv[0] === "batch").length, 0);
      assert.equal(Buffer.compare(before, await readFile(file)), 0);
    }

    // 3) 同一个键多种大小写（value 与 VALUE）：整批拒绝，不留给 OfficeCLI 决定赢家
    {
      const backupsBefore = await readdir(join(dir, "backups"));
      const { run: dupRun, calls: dupCalls } = fakeRunner();
      const dupOffice = service(dupRun);
      const dup = await dupOffice.edit("s1", file, [
        { op: "set", path: "/Sheet1/B2", props: { value: "a", VALUE: "b" } as never },
      ]);
      assert.equal(dup.ok, false);
      assert.ok(!dup.ok);
      assert.match(dup.error, /duplicate keys/i);
      assert.equal(dupCalls.filter((call) => call.argv[0] === "batch").length, 0);
      assert.equal(Buffer.compare(before, await readFile(file)), 0);
      assert.deepEqual(await readdir(join(dir, "backups")), backupsBefore, "重复键要在创建备份之前拒绝");
    }
  });

  test("add cell：ref 必需；字符串字面量 / 共享公式 / 危险公式都按同一道闸", async () => {
    const before = await readFile(file);

    // 没 ref：落点不可知 → 本地就拒，不 spawn 写批次
    {
      const { run, calls } = fakeRunner();
      const outcome = await service(run).edit("s1", file, [
        { op: "add", path: "/Sheet1", type: "cell", props: { value: "x" } },
      ]);
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok);
      assert.match(outcome.error, /props\.ref/);
      assert.equal(calls.filter((call) => call.argv[0] === "batch").length, 0);
      assert.equal(Buffer.compare(before, await readFile(file)), 0);
    }

    // 字符串值 + 绝对引用：补 type=string，ref 原样交给 OfficeCLI
    {
      const { run, calls } = fakeRunner();
      const outcome = await service(run).edit("s1", file, [
        { op: "add", path: "/Sheet1", type: "cell", props: { ref: "B2", value: "=1+1" } },
      ]);
      assert.ok(outcome.ok && outcome.kind === "edit");
      const batch = calls.filter((call) => call.argv[0] === "batch" && !call.argv.includes("--best-effort"));
      const items = JSON.parse(batch[0]?.stdin ?? "[]") as { command: string; path?: string; props?: Record<string, string> }[];
      // add cell 统一成 set（真机上 add 的 value 会把 +1 写成 1）；ref 进 path，不进 props
      assert.equal(items[0]?.command, "set");
      assert.equal(items[0]?.path, "/Sheet1/B2");
      assert.deepEqual(items[0]?.props, { value: "=1+1", type: "string" });
    }

    // 目标落在共享公式成员上 → 拒绝
    {
      const { run } = fakeRunner();
      const outcome = await service(run).edit("s1", file, [
        { op: "add", path: "/Sheet1", type: "cell", props: { ref: "D3", value: 9 } },
      ]);
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok);
      assert.equal(outcome.code, "shared-formula");
    }

    // add cell 里的公式也过危险函数闸
    {
      const { run } = fakeRunner();
      const outcome = await service(run).edit("s1", file, [
        { op: "add", path: "/Sheet1", type: "cell", props: { ref: "B2", formula: 'WEBSERVICE("https://x")' } },
      ]);
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok);
      assert.equal(outcome.code, "unsafe-formula");
    }
  });

  test("OfficeCLI 锁失败（report / envelope / stderr 三种形态）→ code file-locked，不带 errno，文件不变", async () => {
    for (const lockWrite of ["report", "envelope", "stderr"] as const) {
      const before = await readFile(file);
      const { run } = fakeRunner({ lockWrite });
      const office = service(run);
      const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 9 } }]);
      assert.equal(outcome.ok, false, lockWrite);
      assert.ok(!outcome.ok);
      assert.equal(outcome.code, "file-locked", lockWrite);
      assert.doesNotMatch(outcome.error, /EBUSY|EPERM|EACCES/);
      assert.equal(Buffer.compare(before, await readFile(file)), 0, "锁失败时一个字节都不写");
      assert.deepEqual(await readdir(join(dir, "backups")), [], "空备份要删掉，不留孤儿");
    }
  });

  test(
    "真实独占锁（FileShare.None）：guard 读阶段回 file-locked，不建备份、文件不变",
    { skip: process.platform === "win32" ? false : "FileShare.None 是 Windows 语义" },
    async () => {
      const before = await readFile(file);
      const { run, calls } = fakeRunner();
      const office = service(run);
      const release = await holdExclusive(file, dir);
      let outcome: OfficeAgentOutcome | null = null;
      try {
        outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 9 } }]);
      } finally {
        release();
      }
      await waitReadable(file);
      assert.ok(outcome !== null);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.equal(outcome.code, "file-locked");
        assert.doesNotMatch(outcome.error, /EBUSY|EPERM|EACCES/);
      }
      assert.equal(calls.filter((call) => call.argv[0] === "batch").length, 0);
      assert.equal(Buffer.compare(before, await readFile(file)), 0);
      assert.equal(existsSync(join(dir, "backups")), false, "独占锁要在创建备份之前拒绝");
    },
  );
});
