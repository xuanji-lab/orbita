/**
 * Windows Sandbox CLI 适配层的单测。
 *
 * 全程不真起 `wsb.exe`（宿主上可能没有 / 真起会开一只沙箱）：命令执行是注入的假 run，
 * 这里验的是「探测怎么判、argv 怎么拼、失败怎么翻译、list 怎么解析」。
 *
 * argv 按本机真实 `wsb.exe` 0.8.114.0 的帮助文本校准（fixture 见 REAL_HELP）：
 *   wsb list
 *   wsb StopSandbox --id <id> [--raw]
 *   wsb ConnectToSandbox --id <id> [--raw]
 *   wsb ShareFolder --id <id> -f/--host-path <path> [-s/--sandbox-path <path>] [-w/--allow-write] [--raw]
 *   wsb Execute --id <id> -c/--command <command> [-d/--working-directory <dir>] -r/--run-as <ExistingLogin|System> [--raw]
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseWsbHelp,
  parseWsbList,
  WsbCli,
  WsbCliError,
  type WsbCliRun,
  type WsbCommandResult,
} from "./wsb-cli.ts";

/** 本机 `wsb.exe --help` 的真实形态（0.8.114.0） */
const REAL_HELP = [
  "Windows Sandbox CLI 0.8.114.0",
  "Usage: wsb <command> [options]",
  "Commands:",
  "  list",
  "  StopSandbox --id <id> [--raw]",
  "  ConnectToSandbox --id <id> [--raw]",
  "  ShareFolder --id <id> -f/--host-path <path> [-s/--sandbox-path <path>] [-w/--allow-write] [--raw]",
  "  Execute --id <id> -c/--command <command> [-d/--working-directory <dir>] -r/--run-as <ExistingLogin|System> [--raw]",
].join("\n");

const UUID = "ff7de999-51f2-45ce-8815-da0de2f61e0c";

function ok(stdout = "", stderr = ""): WsbCommandResult {
  return { stdout, stderr, exitCode: 0, timedOut: false };
}

function fakeRun(
  answers: Array<WsbCommandResult | ((args: string[]) => WsbCommandResult)>,
): { run: WsbCliRun; calls: string[][] } {
  const calls: string[][] = [];
  const run: WsbCliRun = async (args) => {
    calls.push([...args]);
    const next = answers.shift();
    if (next === undefined) return ok();
    return typeof next === "function" ? next(args) : next;
  };
  return { run, calls };
}

describe("parseWsbHelp", () => {
  it("真实 help（0.8.114.0）：五个文档写法的子命令与版本号都认", () => {
    const parsed = parseWsbHelp(REAL_HELP);
    assert.equal(parsed.version, "0.8.114.0");
    assert.deepEqual(parsed.commands, ["list", "stop", "connect", "share", "exec"]);
  });

  it("只有部分命令 / 旧版小写写法：按出现的子集认，listen 不算 list", () => {
    assert.deepEqual(parseWsbHelp("Commands: list stop listen").commands, ["list", "stop"]);
    assert.deepEqual(parseWsbHelp("wsb connect share execute").commands, ["connect", "share", "exec"]);
  });

  it("旧版 / 无关输出：认不出命令，版本为空", () => {
    const parsed = parseWsbHelp("Windows Sandbox launcher\nUsage: WindowsSandbox.exe <file.wsb>");
    assert.deepEqual(parsed.commands, []);
    assert.equal(parsed.version, "");
  });
});

describe("parseWsbList", () => {
  it("真实输出：每行一个裸 UUID（大小写都认），说明 / 表头行不编成 id", () => {
    const rows = parseWsbList(
      ["ID", "Windows Sandbox instances:", "", UUID, "FF7DE999-51F2-45CE-8815-DA0DE2F61E0C"].join("\r\n"),
    );
    assert.deepEqual(rows.map((row) => row.id), [UUID, "FF7DE999-51F2-45CE-8815-DA0DE2F61E0C"]);
  });

  it("空输出 = 没有实例；坏 JSON / 乱文本不编 id", () => {
    assert.deepEqual(parseWsbList(""), []);
    assert.deepEqual(parseWsbList("[not json"), []);
    assert.deepEqual(parseWsbList("no sandboxes are running"), []);
  });

  it("JSON 形态（未来版本）：字符串 / 带 id 的对象 / 大驼峰字段都认", () => {
    const rows = parseWsbList(
      JSON.stringify([UUID, { id: "b2", name: "B", state: "running" }, { Id: "c3" }, { name: "d4" }, 42]),
    );
    assert.deepEqual(rows.map((row) => row.id), [UUID, "b2", "c3", "d4"]);
    assert.equal(rows[1]?.name, "B");
    assert.equal(rows[1]?.state, "running");
  });
});

describe("WsbCli", () => {
  it("非 Windows：可用性 false + 原因，不执行任何命令", async () => {
    const probe = fakeRun([]);
    const cli = new WsbCli({ run: probe.run, platform: "darwin" });
    const info = await cli.probe();
    assert.equal(info.available, false);
    assert.match(info.reason ?? "", /只在 Windows/);
    assert.deepEqual(probe.calls, []);
  });

  it("wsb.exe 起不来（ENOENT）：available=false，原因带 spawnError", async () => {
    const probe = fakeRun([{ stdout: "", stderr: "", exitCode: null, timedOut: false, spawnError: "找不到 wsb.exe" }]);
    const cli = new WsbCli({ run: probe.run, platform: "win32" });
    const info = await cli.probe();
    assert.equal(info.available, false);
    assert.match(info.reason ?? "", /找不到 wsb\.exe/);
  });

  it("探测成功：能力按 help 里的命令集合走，list 的 argv 只有 list", async () => {
    const probe = fakeRun([ok(REAL_HELP), ok(`${UUID}\n`)]);
    const cli = new WsbCli({ run: probe.run, platform: "win32" });
    const info = await cli.probe();
    assert.equal(info.available, true);
    assert.deepEqual(info.commands, ["list", "stop", "connect", "share", "exec"]);
    const rows = await cli.list();
    assert.deepEqual(rows.map((row) => row.id), [UUID]);
    assert.deepEqual(probe.calls, [["--help"], ["list"]]);
  });

  it("argv 按真实文档：StopSandbox / ConnectToSandbox / ShareFolder / Execute", async () => {
    const probe = fakeRun([ok(REAL_HELP)]);
    const cli = new WsbCli({ run: probe.run, platform: "win32" });
    await cli.probe();
    await cli.stop(UUID);
    await cli.connect(UUID);
    // 只读共享：不带 --sandbox-path / --allow-write
    await cli.share(UUID, "C:\\Users\\a b\\share");
    // 带目标路径 + 可写
    await cli.share(UUID, "C:\\Users\\a b\\share", { sandboxPath: "C:\\in-sandbox", allowWrite: true });
    // 命令是字符串，run-as 必填，工作目录可选
    await cli.exec(UUID, "cmd.exe /c echo hi there", "ExistingLogin");
    await cli.exec(UUID, "whoami", "System", { workingDirectory: "C:\\work" });

    assert.deepEqual(probe.calls.slice(1), [
      ["StopSandbox", "--id", UUID],
      ["ConnectToSandbox", "--id", UUID],
      ["ShareFolder", "--id", UUID, "--host-path", "C:\\Users\\a b\\share"],
      [
        "ShareFolder",
        "--id",
        UUID,
        "--host-path",
        "C:\\Users\\a b\\share",
        "--sandbox-path",
        "C:\\in-sandbox",
        "--allow-write",
      ],
      ["Execute", "--id", UUID, "--command", "cmd.exe /c echo hi there", "--run-as", "ExistingLogin"],
      [
        "Execute",
        "--id",
        UUID,
        "--command",
        "whoami",
        "--run-as",
        "System",
        "--working-directory",
        "C:\\work",
      ],
    ]);
  });

  it("空 id / 空命令 / 非法 run-as 直接拒（不发出任何命令）", async () => {
    const probe = fakeRun([]);
    const cli = new WsbCli({ run: probe.run, platform: "win32" });
    await assert.rejects(cli.stop("  "), (cause: unknown) => cause instanceof WsbCliError);
    await assert.rejects(cli.connect(""), (cause: unknown) => cause instanceof WsbCliError);
    await assert.rejects(cli.share("  ", "C:\\x"), (cause: unknown) => cause instanceof WsbCliError);
    await assert.rejects(cli.share(UUID, "  "), (cause: unknown) => cause instanceof WsbCliError);
    await assert.rejects(cli.exec("", "whoami", "System"), (cause: unknown) => cause instanceof WsbCliError);
    await assert.rejects(cli.exec(UUID, " ", "System"), (cause: unknown) => cause instanceof WsbCliError);
    await assert.rejects(
      cli.exec(UUID, "whoami", "Root" as unknown as "System"),
      (cause: unknown) => cause instanceof WsbCliError,
    );
    assert.deepEqual(probe.calls, []);
  });

  it("失败翻译：超时 / 非零退出 / 起不来 三种分开说，都带命令与下一步线索", async () => {
    const probe = fakeRun([ok(REAL_HELP)]);
    const cli = new WsbCli({ run: probe.run, platform: "win32", timeoutMs: 1234 });
    await cli.probe();

    const timed = fakeRun([{ stdout: "", stderr: "", exitCode: null, timedOut: true }]);
    const cliTimed = new WsbCli({ run: timed.run, platform: "win32", timeoutMs: 1234 });
    await assert.rejects(cliTimed.list(), (cause: unknown) => {
      assert.ok(cause instanceof WsbCliError);
      assert.equal(cause.timedOut, true);
      assert.match(cause.message, /超时.*1234ms/);
      return true;
    });

    const nonZero = fakeRun([
      { stdout: "", stderr: "error 0x80070005 access denied\nmore", exitCode: 5, timedOut: false },
    ]);
    const cliNonZero = new WsbCli({ run: nonZero.run, platform: "win32" });
    await assert.rejects(cliNonZero.stop(UUID), (cause: unknown) => {
      assert.ok(cause instanceof WsbCliError);
      assert.equal(cause.exitCode, 5);
      assert.match(cause.message, /wsb StopSandbox --id/);
      assert.match(cause.message, /退出码 5；error 0x80070005 access denied/);
      return true;
    });

    const spawn = fakeRun([{ stdout: "", stderr: "", exitCode: null, timedOut: false, spawnError: "EACCES" }]);
    const cliSpawn = new WsbCli({ run: spawn.run, platform: "win32" });
    await assert.rejects(cliSpawn.list(), (cause: unknown) => {
      assert.ok(cause instanceof WsbCliError);
      assert.match(cause.message, /无法执行.*EACCES/);
      return true;
    });
  });
});
