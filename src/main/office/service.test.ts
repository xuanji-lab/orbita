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
import type { OfficeRunResult } from "./cli.ts";
import type { OfficeRunner } from "./cli.ts";
import { officeChangesFromCellEdits } from "../../shared/office.ts";
import { OfficeService } from "./service.ts";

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
        // 真 runOfficeCli 的超时只可能发生在进程已经起来之后
        return { code: null, stdout: "", stderr: "", elapsedMs: 15_000, timedOut: true, spawned: true };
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

  test("写批次超时（已 spawn）：不当成功，保留备份与清单并说明可回退", async () => {
    const { run } = fakeRunner({ timeoutWrite: true });
    const office = service(run);
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /timed out/);
    assert.match(outcome.error, /may have been modified/);
    assert.match(outcome.error, /revert the whole batch/);
    // 与取消同一条规则：超时也可能已 rename，备份与落盘清单都要留着
    const names = await readdir(join(dir, "backups"));
    assert.equal(names.length, 2, `超时后备份与清单都应保留，实际：${names.join(", ")}`);
    const changes = await office.changesOf("s1", file);
    assert.notEqual(changes.backup, null);
    assert.equal(changes.interrupted, true);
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

describe("取消（宿主停止这一轮）", () => {
  /**
   * 写批次时触发取消，并按真 runOfficeCli 被杀时的形状回 cancelled。
   * `spawned` 是安全分界：false = 确定没起来（文件没动），true = 可能已写（结果不确定）。
   */
  function cancellingRunner(
    controller: AbortController,
    options: { spawned: boolean; writeBeforeAbort?: string },
  ): OfficeRunner {
    const base = fakeRunner().run;
    return async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        if (options.writeBeforeAbort !== undefined) await writeFile(file, options.writeBeforeAbort);
        controller.abort();
        return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: options.spawned };
      }
      return base(b, argv, opts);
    };
  }

  test("确定没 spawn 的取消：回 ok:false，空备份与清单都不留（无孤儿）", async () => {
    const controller = new AbortController();
    const office = service(cancellingRunner(controller, { spawned: false }));
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /cancelled before it could write/);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL", "没 spawn 就不该改盘");
    assert.deepEqual(await readdir(join(dir, "backups")), [], "确定没写：空备份要删掉");
    assert.equal((await office.changesOf("s1", file)).items.length, 0);
  });

  test("已 spawn 后取消：文件已改、备份保留、清单落盘可 adopt、可回退", async () => {
    const controller = new AbortController();
    const office = service(cancellingRunner(controller, { spawned: true, writeBeforeAbort: "AFTER-CANCEL" }));
    const outcome = await office.edit(
      "s1",
      file,
      [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }],
      controller.signal,
    );
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /may have been modified/);
    assert.equal(await readFile(file, "utf8"), "AFTER-CANCEL", "测试前提：fake OfficeCLI 已经落盘");

    // 备份 + 落盘清单都在（items 可以是空，但备份必须留）
    const names = await readdir(join(dir, "backups"));
    assert.equal(names.length, 2, `备份与清单都应保留，实际：${names.join(", ")}`);
    assert.equal(names.some((name) => name.endsWith(".json")), true, "清单要落盘，重启后才认领得到");

    const live = await office.changesOf("s1", file);
    assert.notEqual(live.backup, null, "内存里这一批仍可回退");
    assert.equal(live.interrupted, true, "UI 要知道这是「写盘途中被中断」而不是没有改动");

    // 模拟重启：新的 service 内存里没有这一批，只能从备份旁边的清单 adopt
    const restarted = service(cancellingRunner(controller, { spawned: false }));
    const adopted = await restarted.changesOf("s1", file);
    assert.notEqual(adopted.backup, null, "重启后要认领到这份备份");
    assert.equal(adopted.interrupted, true);
    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL", "回退把整批撤回到编辑之前");
    assert.deepEqual(await readdir(join(dir, "backups")), [], "回退后备份与清单一起删");
  });

  test("已 spawn 后取消、同批前面已有成功改动：备份与已有清单都保留，回退仍可用", async () => {
    const controller = new AbortController();
    let writes = 0;
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        writes += 1;
        if (writes === 1) return base(b, argv, opts);
        controller.abort();
        return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: true };
      }
      return base(b, argv, opts);
    };
    const office = service(run);
    const first = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.equal(first.ok, true);
    const second = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/C3", props: { value: 2 } }], controller.signal);
    assert.equal(second.ok, false);
    if (second.ok) return;
    assert.match(second.error, /cancelled/);

    const changes = await office.changesOf("s1", file);
    assert.equal(changes.items.length, 1, "先成功的那条改动还在清单里");
    assert.notEqual(changes.backup, null, "它的备份不能被取消路径删掉");
    const reverted = await office.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("排队期间就被取消：不 spawn、不做备份", async () => {
    const { run, calls } = fakeRunner();
    const office = service(run);
    const controller = new AbortController();
    controller.abort();
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }], controller.signal);
    assert.equal(outcome.ok, false);
    assert.deepEqual(calls, [], "已取消的请求不该再起一个 OfficeCLI 进程");
    assert.deepEqual(await readdir(join(dir, "backups")).catch(() => []), []);
  });
});

describe("写超时（与取消同一条数据安全规则）", () => {
  /** 写批次先落盘再超时（fake OfficeCLI 已经 rename 完但没来得及回执，真实会发生） */
  function writeThenTimeoutRunner(spawned: boolean, content: string): OfficeRunner {
    const base = fakeRunner().run;
    return async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        await writeFile(file, content);
        return { code: null, stdout: "", stderr: "", elapsedMs: 60_000, timedOut: true, spawned };
      }
      return base(b, argv, opts);
    };
  }

  test("写盘后超时：文件已改、备份与清单都在、重启 adopt 后能整批回退", async () => {
    const office = service(writeThenTimeoutRunner(true, "AFTER-TIMEOUT"));
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /timed out/);
    assert.match(outcome.error, /may have been modified/);
    assert.equal(await readFile(file, "utf8"), "AFTER-TIMEOUT", "测试前提：fake OfficeCLI 已经落盘");

    const names = await readdir(join(dir, "backups"));
    assert.equal(names.length, 2, `备份 + .json 都要留，实际：${names.join(", ")}`);
    assert.equal(names.some((name) => name.endsWith(".json")), true);

    const live = await office.changesOf("s1", file);
    assert.equal(live.interrupted, true);
    assert.notEqual(live.backup, null);

    // 模拟重启：新 service 只能从磁盘认领这一批
    const restarted = service(fakeRunner().run);
    const adopted = await restarted.changesOf("s1", file);
    assert.notEqual(adopted.backup, null);
    assert.equal(adopted.interrupted, true);
    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
    assert.deepEqual(await readdir(join(dir, "backups")), []);
  });

  test("超时但进程没起来（spawned:false）：文件确定没动，空备份仍删掉", async () => {
    const office = service(writeThenTimeoutRunner(false, "ORIGINAL"));
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 99 } }]);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /nothing was written/);
    assert.deepEqual(await readdir(join(dir, "backups")), []);
    assert.equal((await office.changesOf("s1", file)).items.length, 0);
  });
});

describe("OfficeCLI 同目录暂存清理（F2）", () => {
  const TEMP_HEX = "a".repeat(32);

  test("取消后：本次新出现的 .<stem>.batch-<uuid>. <ext> 被清掉，运行前就有的残留不碰", async () => {
    const controller = new AbortController();
    const freshTemp = join(dir, `.book.batch-${TEMP_HEX}.xlsx`);
    const preexisting = join(dir, `.book.batch-${"b".repeat(32)}.xlsx`);
    await writeFile(preexisting, "left by an earlier crash");
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        await writeFile(freshTemp, "half-written");
        await writeFile(file, "AFTER-CANCEL");
        controller.abort();
        return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: true };
      }
      return base(b, argv, opts);
    };
    const office = service(run);
    await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }], controller.signal);
    assert.equal(existsSync(freshTemp), false, "本次被杀的进程留下的暂存必须清掉");
    assert.equal(existsSync(preexisting), true, "不是本次新出现的文件（可能是别人的 / 上次残留）不能删");
  });

  test("超时后：同样清掉本次新出现的暂存", async () => {
    const freshTemp = join(dir, `.book.batch-${"c".repeat(32)}.xlsx`);
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        await writeFile(freshTemp, "half-written");
        return { code: null, stdout: "", stderr: "", elapsedMs: 60_000, timedOut: true, spawned: true };
      }
      return base(b, argv, opts);
    };
    const office = service(run);
    await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.equal(existsSync(freshTemp), false);
  });
});

describe("中断批次的生命周期（F1 / F4 / F5）", () => {
  test("F1 中断 edit 之后再遇读阶段取消：backup + json 仍在，adopt 后仍可回退", async () => {
    const first = new AbortController();
    const second = new AbortController();
    let phase: "write" | "read" = "write";
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch") {
        if (phase === "write" && opts.stdin?.includes('"set"') === true) {
          await writeFile(file, "AFTER-INTERRUPT");
          first.abort();
          return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: true };
        }
        if (phase === "read") {
          second.abort();
          return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: true };
        }
      }
      return base(b, argv, opts);
    };
    const office = service(run);
    const interrupted = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }], first.signal);
    assert.equal(interrupted.ok, false);
    assert.equal(await readFile(file, "utf8"), "AFTER-INTERRUPT");

    phase = "read";
    const secondOutcome = await office.edit(
      "s1",
      file,
      [{ op: "set", path: "/Sheet1/C3", props: { value: 2 } }],
      second.signal,
    );
    assert.equal(secondOutcome.ok, false);
    if (secondOutcome.ok) return;
    assert.match(secondOutcome.error, /cancelled before it could write/);

    // 关键：读阶段取消的 discardEmptyBatch 不能把中断批次的备份删掉
    const names = await readdir(join(dir, "backups"));
    assert.equal(names.length, 2, `中断批次的备份与清单必须还在，实际：${names.join(", ")}`);
    assert.equal(names.some((name) => name.endsWith(".json")), true);

    const restarted = service(fakeRunner().run);
    const adopted = await restarted.changesOf("s1", file);
    assert.notEqual(adopted.backup, null);
    assert.equal(adopted.interrupted, true);
    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });

  test("F4 没有工作台时取消：不得声称「备份已保留」，要说清无法回退", async () => {
    const controller = new AbortController();
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        controller.abort();
        return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: true };
      }
      return base(b, argv, opts);
    };
    const office = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async () => null,
      run,
      now: () => 1,
    });
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }], controller.signal);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /no backup was kept/);
    assert.match(outcome.error, /cannot be reverted/);
    assert.doesNotMatch(outcome.error, /A backup of the file .* was kept at/);
  });

  test("F4 没有工作台时超时：同样不声称备份已保留", async () => {
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true) {
        return { code: null, stdout: "", stderr: "", elapsedMs: 60_000, timedOut: true, spawned: true };
      }
      return base(b, argv, opts);
    };
    const office = new OfficeService({
      configuredPath: async () => undefined,
      candidatesFor: () => [{ path: bin, source: "settings" }],
      backupDir: async () => null,
      run,
      now: () => 1,
    });
    const outcome = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }]);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /no backup was kept/);
    assert.doesNotMatch(outcome.error, /A backup of the file .* was kept at/);
  });

  test("F5 中断之后再成功编辑：中断标记清掉（标题回到本轮改动），备份仍是最早那份，回退仍可用", async () => {
    const controller = new AbortController();
    let interruptedOnce = false;
    const base = fakeRunner().run;
    const run: OfficeRunner = async (b, argv, opts) => {
      if (argv[0] === "batch" && opts.stdin?.includes('"set"') === true && !interruptedOnce) {
        interruptedOnce = true;
        await writeFile(file, "AFTER-INTERRUPT");
        controller.abort();
        return { code: null, stdout: "", stderr: "", elapsedMs: 5, timedOut: false, cancelled: true, spawned: true };
      }
      return base(b, argv, opts);
    };
    const office = service(run);
    const interrupted = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/B2", props: { value: 1 } }], controller.signal);
    assert.equal(interrupted.ok, false);
    assert.equal((await office.changesOf("s1", file)).interrupted, true);
    const backupBefore = (await office.changesOf("s1", file)).backup;
    assert.notEqual(backupBefore, null);

    const success = await office.edit("s1", file, [{ op: "set", path: "/Sheet1/C3", props: { value: 2 } }]);
    assert.equal(success.ok, true);
    const changes = await office.changesOf("s1", file);
    assert.equal(changes.interrupted, undefined, "成功落盘后不再显示「被中断」");
    assert.equal(changes.items.length, 1);
    assert.equal(changes.backup, backupBefore, "备份仍是这一批开始前的那份，不重新做");

    // 落盘清单也不带中断标记：重启后 UI 标题同样显示本轮改动
    const restarted = service(fakeRunner().run);
    const adopted = await restarted.changesOf("s1", file);
    assert.equal(adopted.interrupted, undefined);
    assert.equal(adopted.items.length, 1);
    const reverted = await restarted.revert("s1", file);
    assert.equal(reverted.ok, true);
    assert.equal(await readFile(file, "utf8"), "ORIGINAL");
  });
});
