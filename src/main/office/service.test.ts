/**
 * OfficeService 的账：批改 → 备份 → 改动清单 → 整批回退，全用假 runner 走（不依赖
 * 本机装没装 OfficeCLI）。真二进制的行为由真机验收盖，这里钉的是我们自己的纪律：
 *   - 这一批的第一次编辑才备份，同批后续编辑不覆盖它；
 *   - 读旧值与写分开（读失败不影响写，写失败整批不落盘、清单不记）；
 *   - 回退是整份文件还原，回退后清单清空、界面收到通知。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OfficeRunResult } from "./cli.ts";
import type { OfficeRunner } from "./cli.ts";
import { officeChangesFromCellEdits } from "../../shared/office.ts";
import { OfficeService } from "./service.ts";
import { OfficeRenderCache } from "./render-cache.ts";

let dir = "";
let bin = "";
let file = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-office-svc-"));
  bin = join(dir, "officecli.exe");
  await writeFile(bin, "");
  file = join(dir, "book.xlsx");
  await writeFile(file, "ORIGINAL");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Call {
  argv: readonly string[];
  stdin: string | undefined;
}

/** 假 officecli：--version / view html / batch（读与写都按 stdin 的 JSON 答）。`failWrites` = 先失败几次写批次（之后成功） */
function fakeRunner(options: { failWrite?: boolean; failWrites?: number; timeoutWrite?: boolean; versionOk?: boolean } = {}): {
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
      if (options.failWrite === true || writeFailuresLeft > 0) {
        if (writeFailuresLeft > 0) writeFailuresLeft -= 1;
        return done(1, JSON.stringify({
          success: false,
          data: { results: items.map((item, index) => ({ index, success: false, error: "Element not found", code: "not_found" })) },
        }));
      }
      await writeFile(file, `AFTER:${JSON.stringify(items)}`);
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

function service(run: OfficeRunner, configured?: string): OfficeService {
  return new OfficeService({
    configuredPath: async () => configured,
    candidatesFor: () => [{ path: bin, source: "settings" }],
    backupDir: async () => join(dir, "backups"),
    run,
    now: () => 1_700_000_000_000,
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
    assert.equal(await readFile(join(dir, "backups", backupName), "utf8"), "ORIGINAL");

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
    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 2);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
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
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await readdir(join(dir, "backups")), []);
  });

  test("写批次原子失败：不回 ok、不记清单、盘上文件一个字节没动（备份也不留）", async () => {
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
    const rejected = await office.edit("s1", file, [{ op: "set", path: "/nope/B2", props: { value: 99 } }]);
    assert.equal(rejected.ok, false);
    assert.deepEqual(await readdir(join(dir, "backups")), []);

    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.ok(outcome.ok && outcome.kind === "edit");
    assert.equal(outcome.canRevert, true, "成功改动之后回退按钮必须是亮的");
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal((await readdir(join(dir, "backups"))).filter((name) => !name.endsWith(".json")).length, 1);
    assert.notEqual(changes.backup, null);
    assert.equal(await readFile(String(changes.backup), "utf8"), "ORIGINAL");

    assert.match(await readFile(file, "utf8"), /^AFTER:/);
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.restored, 1);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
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
    assert.equal(await readFile(join(dir, "backups", String(seen.backup)), "utf8"), "ORIGINAL");
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1);
    assert.equal(changes.items[0]?.author, "user");
    assert.equal(changes.items[0]?.path, "/Sheet1/B2");
    // 回退仍然回到这次网格保存之前
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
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
    });
    await Promise.all([
      queued.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]),
      queued.edit("s1", file, [{ op: "set", path: "/Sheet1/B3", props: { value: 2 } }]),
    ]);
    assert.deepEqual(order, ["start", "end", "start", "end"]);
    assert.equal((await queued.changesOf("s1", file)).items.length, 2);
  });
});

/** 渲染测试用假 officecli：view 把文件内容原样拼进 HTML，便于断言有没有拿到新内容 */
function contentRunner(options: {
  viewFailures?: number;
  viewTimeout?: boolean;
  viewDelayMs?: number;
  version?: string;
} = {}): {
  run: OfficeRunner;
  calls: Call[];
  stats: { active: number; maxActive: number; views: number };
} {
  const calls: Call[] = [];
  const stats = { active: 0, maxActive: 0, views: 0 };
  let viewFailuresLeft = options.viewFailures ?? 0;
  const run: OfficeRunner = async (_bin, argv, opts): Promise<OfficeRunResult> => {
    calls.push({ argv, stdin: opts.stdin });
    const done = (code: number, stdout: string): OfficeRunResult => ({
      code,
      stdout,
      stderr: code === 0 ? "" : "failed",
      elapsedMs: 7,
      timedOut: false,
    });
    if (argv[0] === "--version") return done(0, `${options.version ?? "1.0.158"}\n`);
    if (argv[0] === "view") {
      stats.views += 1;
      stats.active += 1;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      try {
        if (options.viewDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.viewDelayMs));
        if (options.viewTimeout === true) {
          return { code: null, stdout: "", stderr: "", elapsedMs: 15_000, timedOut: true };
        }
        if (viewFailuresLeft > 0) {
          viewFailuresLeft -= 1;
          return done(1, "");
        }
        const text = await readFile(String(argv[1]), "utf8");
        return done(0, `<!DOCTYPE html><html><body><div data-path="/Sheet1/A1">${text}</div></body></html>`);
      } finally {
        stats.active -= 1;
      }
    }
    if (argv[0] === "get") return done(0, `/Sheet1\n/Sheet1/B2 (cell) "42"\n`);
    if (argv[0] === "batch") {
      const items = JSON.parse(opts.stdin ?? "[]") as { command: string; path?: string; parent?: string; type?: string }[];
      if (items.every((item) => item.command === "get")) {
        return done(
          0,
          JSON.stringify({
            success: true,
            data: {
              results: items.map((item, index) => ({ index, success: true, output: { results: [{ path: item.path, text: "42" }] } })),
            },
          }),
        );
      }
      await writeFile(String(argv[1]), `AFTER:${JSON.stringify(items)}`);
      return done(
        0,
        JSON.stringify({
          success: true,
          data: {
            results: items.map((item, index) => ({
              index,
              success: true,
              output: item.command === "add" ? "Added" : `Updated ${item.path}: value=99`,
            })),
          },
        }),
      );
    }
    return done(2, "");
  };
  return { run, calls, stats };
}

function serviceWith(
  runner: OfficeRunner,
  options: { configuredPath?: () => Promise<string | undefined>; renderCache?: OfficeRenderCache } = {},
): OfficeService {
  return new OfficeService({
    configuredPath: options.configuredPath ?? (async () => undefined),
    candidatesFor: () => [{ path: bin, source: "settings" }],
    backupDir: async () => join(dir, "backups"),
    run: runner,
    now: () => 1_700_000_000_000,
    ...(options.renderCache === undefined ? {} : { renderCache: options.renderCache }),
  });
}

describe("render cache / in-flight / concurrency", () => {
  test("缓存命中：同文件未变时第二次 render 不 spawn view", async () => {
    const { run, stats } = contentRunner();
    const office = serviceWith(run);
    const first = await office.render(file);
    assert.ok(first.kind === "html");
    assert.match(first.html, /ORIGINAL/);
    assert.equal(stats.views, 1);
    const second = await office.render(file);
    assert.ok(second.kind === "html");
    assert.match(second.html, /ORIGINAL/);
    assert.equal(stats.views, 1, "缓存命中不该再起子进程");
  });

  test("键含 realpath+mtime+size+版本：外部改写后不返回旧 HTML", async () => {
    const { run, stats } = contentRunner();
    const office = serviceWith(run);
    await office.render(file);
    assert.equal(stats.views, 1);

    // 等长改写 + 抬 mtime：只变 mtime/size 也要 miss
    await writeFile(file, "REPLACED");
    const future = new Date(Date.now() + 5_000);
    await utimes(file, future, future);
    const afterEdit = await office.render(file);
    assert.ok(afterEdit.kind === "html");
    assert.match(afterEdit.html, /REPLACED/);
    assert.doesNotMatch(afterEdit.html, /ORIGINAL/);
    assert.equal(stats.views, 2);

    // 只变 size（mtime 不动）也要 miss
    await writeFile(file, "REPLACED-LONGER");
    await utimes(file, future, future);
    const afterSize = await office.render(file);
    assert.ok(afterSize.kind === "html");
    assert.match(afterSize.html, /REPLACED-LONGER/);
    assert.equal(stats.views, 3);
  });

  test("OfficeCLI 版本变化使缓存失效；invalidate() 清空缓存", async () => {
    const { run, stats } = contentRunner();
    let version = "1.0.158";
    let configured: string | undefined;
    const dynamic: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "--version") {
        return { code: 0, stdout: `${version}\n`, stderr: "", elapsedMs: 1, timedOut: false };
      }
      return run(b, argv, opts);
    };
    const office = serviceWith(dynamic, { configuredPath: async () => configured });
    await office.render(file);
    assert.equal(stats.views, 1);
    // 切到另一个显式路径 → current() 重新验活拿到新版本号 → 键变化
    version = "1.0.159";
    configured = join(dir, "officecli2.exe");
    await writeFile(configured, "");
    await office.render(file);
    assert.equal(stats.views, 2, "版本变了必须 miss");
    await office.render(file);
    assert.equal(stats.views, 2, "新版本号下命中缓存");
    office.invalidate();
    await office.render(file);
    assert.equal(stats.views, 3, "invalidate() 清掉渲染缓存");
  });

  test("编辑 / 回退 / 网格保存后不返回旧 HTML", async () => {
    const { run, stats } = contentRunner();
    const office = serviceWith(run);
    const initial = await office.render(file);
    assert.ok(initial.kind === "html");
    assert.match(initial.html, /ORIGINAL/);
    assert.equal(stats.views, 1);

    const edited = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(edited.ok, true);
    const afterEdit = await office.render(file);
    assert.ok(afterEdit.kind === "html");
    assert.match(afterEdit.html, /AFTER:/);
    assert.doesNotMatch(afterEdit.html, /ORIGINAL/);
    assert.equal(stats.views, 2);

    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    const afterRevert = await office.render(file);
    assert.ok(afterRevert.kind === "html");
    assert.match(afterRevert.html, /ORIGINAL/);
    assert.equal(stats.views, 3);

    const saved = await office.saveGridEdits(
      "s1",
      file,
      async () => {
        await writeFile(file, "GRID-SAVED");
        return { kind: "ok", cells: 1, size: 10, modifiedAt: 99 };
      },
      officeChangesFromCellEdits([{ sheet: "Sheet1", row: 2, col: 2, value: 7, before: "42" }], 1_700_000_000_000),
    );
    assert.equal(saved.kind, "ok");
    const afterGrid = await office.render(file);
    assert.ok(afterGrid.kind === "html");
    assert.match(afterGrid.html, /GRID-SAVED/);
    assert.equal(stats.views, 4);
  });

  test("同文件并发 render 合并成一次 in-flight", async () => {
    const { run, stats } = contentRunner({ viewDelayMs: 30 });
    const office = serviceWith(run);
    const results = await Promise.all([office.render(file), office.render(file), office.render(file), office.render(file)]);
    assert.equal(stats.views, 1, "同键在途只该 spawn 一次");
    assert.equal(stats.maxActive, 1);
    for (const result of results) {
      assert.ok(result.kind === "html");
      assert.match(result.html, /ORIGINAL/);
    }
  });

  test("全局并发 ≤2：不同文件同时渲染也排队", async () => {
    const { run, stats } = contentRunner({ viewDelayMs: 25 });
    const office = serviceWith(run);
    const files = await Promise.all(
      Array.from({ length: 5 }, async (_value, index) => {
        const path = join(dir, `book-${String(index)}.xlsx`);
        await writeFile(path, `BOOK-${String(index)}`);
        return path;
      }),
    );
    const results = await Promise.all(files.map((path) => office.render(path)));
    assert.equal(stats.views, 5);
    assert.ok(stats.maxActive <= 2, `同时在跑 ${String(stats.maxActive)} 个渲染，超过上限 2`);
    assert.equal(stats.maxActive, 2, "有 5 个不同文件时应该吃满 2 个并发位");
    results.forEach((result, index) => {
      assert.ok(result.kind === "html");
      assert.match(result.html, new RegExp(`BOOK-${String(index)}`));
    });
  });

  test("失败 / 超时不缓存：下一次重试会重新 spawn，仍按原因降级", async () => {
    const failing = contentRunner({ viewFailures: 1 });
    const office = serviceWith(failing.run);
    const first = await office.render(file);
    assert.equal(first.kind, "unavailable");
    assert.ok(first.kind === "unavailable" && first.failure.code === "render-failed");
    const second = await office.render(file);
    assert.ok(second.kind === "html");
    assert.equal(failing.stats.views, 2, "失败不进缓存，第二次必须重跑");

    const timingOut = contentRunner({ viewTimeout: true });
    const officeTimeout = serviceWith(timingOut.run);
    const timeout1 = await officeTimeout.render(file);
    assert.ok(timeout1.kind === "unavailable" && timeout1.failure.code === "render-timeout");
    const timeout2 = await officeTimeout.render(file);
    assert.ok(timeout2.kind === "unavailable" && timeout2.failure.code === "render-timeout");
    assert.equal(timingOut.stats.views, 2, "超时（被杀）不缓存");
  });

  test("缓存有界：注入小预算后 LRU 淘汰，旧文件会重新 spawn", async () => {
    const { run, stats } = contentRunner();
    const office = serviceWith(run, { renderCache: new OfficeRenderCache({ maxEntries: 1 }) });
    const other = join(dir, "other.xlsx");
    await writeFile(other, "OTHER");
    await office.render(file);
    assert.equal(stats.views, 1);
    await office.render(other);
    assert.equal(stats.views, 2);
    await office.render(file);
    assert.equal(stats.views, 3, "预算 1 条时第一份已被淘汰");
    await office.render(file);
    assert.equal(stats.views, 3, "刚渲染的那份仍在缓存里");
  });

  test("50 轮并发编辑按入队顺序执行（失效不抢到 queue 之前）", async () => {
    const base = contentRunner();
    const order: number[] = [];
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        const items = JSON.parse(opts.stdin) as { props?: { value?: number } }[];
        order.push(Number(items[0]?.props?.value));
      }
      return base.run(b, argv, opts);
    };
    const office = serviceWith(run);
    const edits = Array.from({ length: 50 }, (_value, index) =>
      office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: index } }]),
    );
    const outcomes = await Promise.all(edits);
    assert.equal(outcomes.every((outcome) => outcome.ok), true);
    assert.deepEqual(
      order,
      Array.from({ length: 50 }, (_value, index) => index),
      "同文件的编辑必须按提交顺序入队执行",
    );
    assert.match(await readFile(file, "utf8"), /"value":"49"/);
    assert.equal((await office.changesOf("s1", file)).items.length, 50);
  });

  test("50 轮并发网格保存同样按入队顺序执行", async () => {
    const { run } = contentRunner();
    const office = serviceWith(run);
    const order: number[] = [];
    const saves = Array.from({ length: 50 }, (_value, index) =>
      office.saveGridEdits(
        "s1",
        file,
        async () => {
          order.push(index);
          await writeFile(file, `GRID-${String(index)}`);
          return { kind: "ok", cells: 1, size: 10, modifiedAt: index };
        },
        [],
      ),
    );
    const results = await Promise.all(saves);
    assert.equal(results.every((result) => result.kind === "ok"), true);
    assert.deepEqual(
      order,
      Array.from({ length: 50 }, (_value, index) => index),
      "网格保存必须按提交顺序入队执行",
    );
    assert.equal(await readFile(file, "utf8"), "GRID-49");
  });

  test("同 tick / 等长外部改写：stat 三件套不变也必 miss（内容 sha256）", async () => {
    const { run, stats } = contentRunner();
    const office = serviceWith(run);
    const stamp = new Date(1_700_000_000_000);
    await writeFile(file, "CONTENT1");
    await utimes(file, stamp, stamp);
    const before = await stat(file, { bigint: true });
    const first = await office.render(file);
    assert.ok(first.kind === "html");
    assert.match(first.html, /CONTENT1/);
    assert.equal(stats.views, 1);

    // 等长改写 + 同一个 mtime（模拟同一 OS tick 内的外部保存）
    await writeFile(file, "CONTENT2");
    await utimes(file, stamp, stamp);
    const after = await stat(file, { bigint: true });
    assert.equal(after.mtimeNs.toString(), before.mtimeNs.toString());
    assert.equal(after.size.toString(), before.size.toString());

    const second = await office.render(file);
    assert.ok(second.kind === "html");
    assert.match(second.html, /CONTENT2/);
    assert.doesNotMatch(second.html, /CONTENT1/);
    assert.equal(stats.views, 2, "stat 没变但内容变了，仍然必须重新渲染");
  });

  test("渲染期间外部改动：不返回旧 HTML，按新指纹重跑一次", async () => {
    let releaseFirst: () => void = () => undefined;
    let notifyStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let views = 0;
    const run: OfficeRunner = async (_bin, argv): Promise<OfficeRunResult> => {
      const done = (code: number, stdout: string): OfficeRunResult => ({
        code,
        stdout,
        stderr: code === 0 ? "" : "failed",
        elapsedMs: 5,
        timedOut: false,
      });
      if (argv[0] === "--version") return done(0, "1.0.158\n");
      if (argv[0] === "view") {
        views += 1;
        if (views === 1) {
          notifyStarted();
          await gate;
          return done(0, '<!DOCTYPE html><html><body><div data-path="/Sheet1/A1">ORIGINAL</div></body></html>');
        }
        const text = await readFile(file, "utf8");
        return done(0, `<!DOCTYPE html><html><body><div data-path="/Sheet1/A1">${text}</div></body></html>`);
      }
      return done(2, "");
    };
    const office = serviceWith(run);
    const pending = office.render(file);
    await started;
    await writeFile(file, "CHANGED-DURING-RENDER");
    releaseFirst();
    const result = await pending;
    assert.ok(result.kind === "html");
    assert.match(result.html, /CHANGED-DURING-RENDER/);
    assert.doesNotMatch(result.html, /ORIGINAL/);
    assert.equal(views, 2, "渲染期间变了就重跑一次");
    const again = await office.render(file);
    assert.ok(again.kind === "html");
    assert.match(again.html, /CHANGED-DURING-RENDER/);
    assert.equal(views, 2, "重跑结果应当已进缓存");
  });
});
