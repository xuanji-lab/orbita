/**
 * LatexRunner 的回归网 —— 并发记账、超时、取消、产物定位与陈旧日志。
 *
 * 不起真 latexmk：`,orbita/latex.json` 的 recipe 让 `LatexRunner` 去 spawn **node**
 * （`recipe[0]` 是可执行文件这条语义的顺手用法），脚本按测试需要挂死、写文件或
 * 立刻退出。真编译的正确性由 parse-log 的真实日志夹具与人工验收盖住；这里盖的是
 * 「谁在跑、跑完读哪份文件、判成什么」——恰恰是评审 M3/M2/S5 说没测的那几件。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LatexProbe } from "./probe.ts";
import { cleanArgv, cleanResult, latexConfirmationToken, LatexRunner, readLogFile, tailLines } from "./run.ts";
import {
  latexMaxConcurrent,
  LATEX_IDLE_TIMEOUT_MS,
  LATEX_TOTAL_TIMEOUT_MS,
  type LatexCommand,
  type LatexCompileRequest,
  type LatexResult,
  type LatexRunOutcome,
} from "../../shared/latex.ts";

const roots: string[] = [];
const nodeExe = process.execPath;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "orbita-latex-run-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, "utf8");
  }
  return root;
}

function texProject(recipe: string[]): string {
  return project({
    "main.tex": "\\documentclass{article}\\begin{document}hi\\end{document}",
    ".orbita/latex.json": JSON.stringify({ recipe }),
  });
}

function probe(available = true): LatexProbe {
  return {
    probe: async () => ({
      ok: available,
      latexmk: available ? "latexmk" : null,
      version: available ? "Latexmk … Version 0.0 (fake)" : null,
      engines: available ? ["pdf" as const] : [],
      source: available ? ("path" as const) : null,
      message: available ? "" : "latexmk was not found.",
      searched: available ? ["/usr/bin"] : ["/usr/bin", "/opt/texlive"],
    }),
    refresh: () => undefined,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** 固定往回拨的时间戳：mtime 与「本轮开始时刻」的比较不能靠碰运气（见「失败时磁盘上的旧 PDF」） */
const ago = (ms: number): Date => new Date(Date.now() - ms);

/** 给等结果的用例加一个硬截止，坏了要报错而不是把测试挂死 */
async function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** 挂死的 node 进程：不写任何日志，测总时长闸与取消用，不烧 CPU */
const HANG = ["-e", "setTimeout(() => undefined, 60000)"];

/** 有 main.tex 但不带 recipe 的项目 */
function plainProject(): string {
  return project({ "main.tex": "\\documentclass{article}\\begin{document}hi\\end{document}" });
}

/**
 * 在项目里装一个假编译器（`recipe[0]` = node，脚本收项目目录作 argv[2]）。
 * 超时判据只看日志文件，所以这里的脚本要能精确控制 .log 的写入节奏。
 */
function fakeCompiler(dir: string, lines: string[]): void {
  const script = join(dir, "fake-compiler.mjs");
  writeFileSync(script, lines.join("\n"), "utf8");
  mkdirSync(join(dir, ".orbita"), { recursive: true });
  writeFileSync(
    join(dir, ".orbita", "latex.json"),
    JSON.stringify({ recipe: [nodeExe, script, "%DIR%"] }),
    "utf8",
  );
}

/** 断言 outcome 成功并取 result（失败时把 error 抛出来，别让断言变成 undefined 爆炸） */
function resultOf(outcome: LatexRunOutcome): LatexResult {
  assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
  return outcome.result;
}

/**
 * 自定义配方的两段式编译的第一段：未确认时必须被拦下，并回**完整命令 + 它的指纹**
 * （`confirmationToken`）。界面确认条拿到的就是这两样，测试照同一条路走。
 */
async function confirmationFor(
  runner: LatexRunner,
  request: LatexCompileRequest,
): Promise<{ token: string; command: LatexCommand }> {
  const first = await runner.compile(request);
  assert.equal(first.ok, false, "自定义配方未经确认不能开始编译");
  assert.equal(first.ok ? null : first.blocked, "recipe-confirmation-required");
  const command = first.ok ? undefined : first.command;
  const token = first.ok ? undefined : first.confirmationToken;
  assert.ok(command !== undefined, "拦截时必须回完整命令供界面确认");
  assert.ok(token !== undefined, "拦截时必须回确认指纹");
  assert.ok(command.executable.length > 0);
  assert.equal(command.cwd, resolve(request.dir ?? ""));
  assert.ok(command.args.length > 0, "自定义配方的 argv 不能是空的");
  return { token, command };
}

/**
 * 两段式编译的第二段：带着**用户看过的那条命令的指纹**重试——与文件面板确认条
 * 同一个入口。测试里用 node 当假编译器的项目都走这里，不能绕过确认。
 */
async function compileConfirmed(runner: LatexRunner, request: LatexCompileRequest): Promise<LatexRunOutcome> {
  const { token } = await confirmationFor(runner, request);
  return runner.compile({ ...request, confirmationToken: token });
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("LatexRunner —— 拒绝路径", () => {
  test("latexmk 没装：not-installed，不 spawn 任何东西", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    const outcome = await new LatexRunner(probe(false)).compile({ dir });
    const result = resultOf(outcome);
    assert.equal(result.status, "not-installed");
    assert.equal(result.pdf, null);
    assert.equal(result.pdfFresh, false);
  });

  test("没有 .tex：no-main-file，带候选说明", async () => {
    const dir = project({ "README.md": "not a paper" });
    const result = resultOf(await new LatexRunner(probe()).compile({ dir }));
    assert.equal(result.status, "no-main-file");
    assert.match(result.errors[0]?.message ?? "", /No \.tex file/);
  });
});

describe("LatexRunner —— 信任闸（危险参数 / 自定义配方确认）", () => {
  test("自定义配方未确认：不 spawn、不建产物目录，回完整命令", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    // 假编译器一跑就留 marker：用来证明「拒绝发生在 spawn 之前」
    fakeCompiler(dir, [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'writeFileSync(join(process.argv[2], ".spawned"), "");',
    ]);

    const outcome = await new LatexRunner(probe()).compile({ dir });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? null : outcome.blocked, "recipe-confirmation-required");
    assert.equal(outcome.ok ? undefined : outcome.command?.executable, nodeExe);
    assert.deepEqual(outcome.ok ? undefined : outcome.command?.args, [join(dir, "fake-compiler.mjs"), resolve(dir)]);
    assert.equal(outcome.ok ? undefined : outcome.command?.cwd, resolve(dir));
    assert.equal(outcome.ok ? undefined : outcome.command?.source, "config");
    assert.match(outcome.ok ? "" : (outcome.confirmationToken ?? ""), /^[0-9a-f]{64}$/, "拦截时必须回指纹供界面确认");
    assert.equal(existsSync(join(dir, ".spawned")), false, "未确认的自定义配方不能被 spawn");
    assert.equal(existsSync(join(dir, "build")), false, "被拦下时建目录也不算「什么都没发生」");
  });

  test("用户确认后自定义配方可执行（P0-4：确认路径不是死路）", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    fakeCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'writeFileSync(join(dir, ".spawned"), "");',
      'mkdirSync(join(dir, "build"), { recursive: true });',
      'writeFileSync(join(dir, "build", "main.log"), "Output written on build/main.pdf (2 pages, 9 bytes).\\n");',
      'writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 fake\\n");',
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok");
    assert.equal(result.command?.source, "config");
    assert.equal(existsSync(join(dir, ".spawned")), true, "确认之后应当真的跑了");
    assert.equal(result.pages, 2);
  });

  test("config.args 的 -shell-escape：spawn 前拒绝，带回逐项事实", async () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ args: ["-shell-escape"] }),
    });

    const outcome = await new LatexRunner(probe()).compile({ dir });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? null : outcome.blocked, "unsafe-args");
    assert.deepEqual(outcome.ok ? undefined : outcome.unsafeArgs, [
      { source: "config-args", token: "-shell-escape", rule: "shell-escape" },
    ]);
    assert.match(outcome.ok ? "" : outcome.error, /shell-escape/);
    assert.equal(existsSync(join(dir, "build")), false);
  });

  test("magic options 的 -outdir 同样拒绝（不能覆盖 outDir）", async () => {
    const dir = project({
      "main.tex": "% !TEX options = -outdir=../elsewhere\n\\documentclass{article}",
    });

    const outcome = await new LatexRunner(probe()).compile({ dir });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? null : outcome.blocked, "unsafe-args");
    const rejected = outcome.ok ? [] : (outcome.unsafeArgs ?? []);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0]?.source, "magic-options");
    assert.equal(rejected[0]?.token, "-outdir=../elsewhere");
    assert.equal(rejected[0]?.rule, "output-dir");
  });

  test("确认配方也绕不过危险参数：参数闸先于配方闸", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    fakeCompiler(dir, ["process.exit(0);"]);
    // 在同一份配置里再塞一个危险参数（args 与自定义 recipe 同时存在）
    const configPath = join(dir, ".orbita", "latex.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    writeFileSync(configPath, JSON.stringify({ ...config, args: ["-e", "print 1"] }), "utf8");

    // 危险参数闸先于配方闸：token 对不对都轮不到它，任何指纹都该被 unsafe-args 拦下
    const outcome = await new LatexRunner(probe()).compile({ dir, confirmationToken: "any-token" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? null : outcome.blocked, "unsafe-args");
    assert.equal(outcome.ok ? undefined : outcome.unsafeArgs?.[0]?.rule, "perl-eval");
  });

  test("TOCTOU：确认了 A 之后配置被改成 B，旧指纹失效——不 spawn，回 B 的命令与新指纹", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    // A：留下 .spawned-a；B：留下 .spawned-b。两个 marker 一起证明谁真跑过
    fakeCompiler(dir, [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'writeFileSync(join(process.argv[2], ".spawned-a"), "");',
    ]);
    const runner = new LatexRunner(probe());
    const confirmed = await confirmationFor(runner, { dir });

    // 用户看到 A、还没点确认：仓库里的 .orbita/latex.json 被改成 B
    const scriptB = join(dir, "fake-compiler-b.mjs");
    writeFileSync(
      scriptB,
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'writeFileSync(join(process.argv[2], ".spawned-b"), "");',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, scriptB, "%DIR%"] }),
      "utf8",
    );

    // 点确认：回传的是 A 的指纹，主进程重新解析看到 B → 再次拦下，绝不 spawn
    const second = await runner.compile({ dir, confirmationToken: confirmed.token });
    assert.equal(second.ok, false, "确认 A 不等于授权 B");
    assert.equal(second.ok ? null : second.blocked, "recipe-confirmation-required");
    assert.equal(second.ok ? undefined : second.command?.args[0], scriptB, "回的是这一次真正会跑的命令 B");
    assert.notEqual(second.ok ? undefined : second.confirmationToken, confirmed.token, "B 的指纹必须与 A 不同");
    assert.match(second.ok ? "" : second.error, /changed since it was confirmed/i);
    assert.equal(existsSync(join(dir, ".spawned-a")), false, "A 不能被跑起来");
    assert.equal(existsSync(join(dir, ".spawned-b")), false, "B 也不能在没确认前被跑起来");

    // 用户看了新命令、重新确认 B：这一次指纹对上了，B 正常运行
    const tokenB = second.ok ? undefined : second.confirmationToken;
    assert.ok(tokenB !== undefined);
    const third = await runner.compile({ dir, confirmationToken: tokenB });
    assert.equal(third.ok, true, third.ok ? "" : third.error);
    assert.equal(existsSync(join(dir, ".spawned-b")), true, "确认 B 之后跑的就是 B");
    assert.equal(existsSync(join(dir, ".spawned-a")), false, "跑 B 的时候不能顺手把 A 跑了");
  });

  test("指纹只绑 executable + args + cwd：同一命令稳定，任一改变都会变", () => {
    const base = { executable: "node", args: ["build.mjs", "paper dir"], cwd: "/repo/paper" };
    assert.equal(latexConfirmationToken(base), latexConfirmationToken({ ...base }));
    assert.notEqual(latexConfirmationToken(base), latexConfirmationToken({ ...base, executable: "bash" }));
    assert.notEqual(latexConfirmationToken(base), latexConfirmationToken({ ...base, args: ["build.mjs"] }));
    assert.notEqual(latexConfirmationToken(base), latexConfirmationToken({ ...base, cwd: "/repo/other" }));
    // 参数里的分隔符不能被拼成同一个串：["a b"] 与 ["a", "b"] 不是同一条命令
    assert.notEqual(
      latexConfirmationToken({ ...base, args: ["a b"] }),
      latexConfirmationToken({ ...base, args: ["a", "b"] }),
    );
  });
});

describe("LatexRunner —— 超时（日志静默与总时长两道闸）", () => {
  test("日志持续增长就不算卡住：时钟只在日志增长时前进，结果与宿主负载无关", async () => {
    const dir = plainProject();
    // 编译器只挂着等 .stop；日志由测试进程写、时间由注入时钟推。
    // 两者在同一个同步回合里完成，看门狗无论何时 tick 都只能看到“刚有增长”，
    // 永远不会累计出静默——不再依赖墙钟余量，也不受子进程调度延迟影响。
    fakeCompiler(dir, [
      'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'mkdirSync(join(dir, "build"), { recursive: true });',
      'const stop = join(dir, ".stop");',
      "while (!existsSync(stop)) await new Promise((done) => setTimeout(done, 10));",
      'writeFileSync(join(dir, "build", "main.log"), "Output written on build/main.pdf (2 pages, 9 bytes).\\n");',
      'writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 fake\\n");',
    ]);
    let clock = 0;
    const runner = new LatexRunner(probe(), {
      idleTimeoutMs: 5_000,
      totalTimeoutMs: 600_000,
      pollIntervalMs: 10,
      now: () => clock,
    });
    const { token } = await confirmationFor(runner, { dir });
    const pending = runner.compile({ dir, confirmationToken: token });
    await sleep(100);
    mkdirSync(join(dir, "build"), { recursive: true });
    const log = join(dir, "build", "main.log");
    // 20 次增长、每次逻辑时间 +4 秒（< 5 秒静默阀），累计推过 80 秒：
    // 若看门狗不认增长，第一次静默判断就会在第 2 步之后杀掉它
    for (let i = 0; i < 20; i += 1) {
      appendFileSync(log, `[${String(i)}] 建字体缓存…\n`);
      clock += 4_000;
      await sleep(5);
    }
    writeFileSync(join(dir, ".stop"), "");
    const result = resultOf(await withDeadline(pending, 20_000, "编译没有在 20 秒内结束"));
    assert.equal(result.status, "ok");
    assert.equal(result.timeoutKind, null);
    assert.equal(result.pages, 2);
  });

  test("日志静默到点：杀进程树，status timeout + timeoutKind idle；文案不断言死循环", async () => {
    const dir = plainProject();
    // 只写一行日志就挂住：之后一直没有新输出，就是死循环的样子
    fakeCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'mkdirSync(join(dir, "build"), { recursive: true });',
      'writeFileSync(join(dir, "build", "main.log"), "starting…\\n");',
      "setTimeout(() => undefined, 60000);",
    ]);
    const runner = new LatexRunner(probe(), { idleTimeoutMs: 400, totalTimeoutMs: 30_000, pollIntervalMs: 50 });
    const started = Date.now();
    const result = resultOf(await compileConfirmed(runner, { dir }));
    const elapsed = Date.now() - started;
    assert.equal(result.status, "timeout");
    assert.equal(result.timeoutKind, "idle");
    assert.ok(elapsed >= 400, `只等了 ${elapsed}ms，静默超时没生效`);
    assert.ok(elapsed < 10_000, `等了 ${elapsed}ms，静默超时没有尽快生效`);
    // 日志按 4 KiB 块落盘，合法但耗时的编译也会长时间不动，所以不能断言“卡住”。
    // message 给模型（英文）；界面用 timeout 事实按语言拼（messages 的 timeout*）。
    assert.equal(result.errors[0]?.code, "timeout");
    assert.equal(result.errors[0]?.timeout?.kind, "idle");
    assert.ok((result.errors[0]?.timeout?.silentMs ?? 0) >= 400);
    assert.match(result.errors[0]?.message ?? "", /no new log output for \d+\.\d s/);
    assert.match(result.errors[0]?.message ?? "", /long computation/);
    assert.doesNotMatch(result.errors[0]?.message ?? "", /Compilation is stuck/);
    // 挂死的进程被杀了：runner 手里不再有子进程（cancelAll 是幂等的空转）
    runner.cancelAll();
  });

  test("日志一份都没生成：不算静默，交给总时长闸（区分 timeoutKind total）", async () => {
    const dir = texProject([nodeExe, ...HANG]);
    const runner = new LatexRunner(probe(), { idleTimeoutMs: 200, totalTimeoutMs: 700, pollIntervalMs: 50 });
    const started = Date.now();
    const result = resultOf(await compileConfirmed(runner, { dir }));
    const elapsed = Date.now() - started;
    assert.equal(result.status, "timeout");
    assert.equal(result.timeoutKind, "total", "没有日志时不能按静默判卡住");
    assert.ok(elapsed >= 700, `只等了 ${elapsed}ms，总时长闸没生效`);
    assert.equal(result.errors[0]?.timeout?.kind, "total");
    assert.equal(result.errors[0]?.timeout?.sawLog, false);
    assert.match(result.errors[0]?.message ?? "", /total time limit/);
    // 日志一份都没生成（自定义 recipe 不写 .log）：文案要说清“没有可用的日志输出”
    assert.match(result.errors[0]?.message ?? "", /no usable log output/);
  });

  test("日志被轮换（删除）不等于卡住：静默不累计，只在总时长到点被杀", async () => {
    const dir = plainProject();
    // 编译器只挂着；日志与时间都由测试驱动，不靠“删日志耗时 300ms”去和静默阀赛跑
    fakeCompiler(dir, ["setTimeout(() => undefined, 60000);"]);
    let clock = 0;
    const runner = new LatexRunner(probe(), {
      idleTimeoutMs: 5_000,
      totalTimeoutMs: 120_000,
      pollIntervalMs: 10,
      now: () => clock,
    });
    let settled = false;
    const { token } = await confirmationFor(runner, { dir });
    const pending = runner.compile({ dir, confirmationToken: token });
    void pending.then(() => {
      settled = true;
    });
    await sleep(100);
    mkdirSync(join(dir, "build"), { recursive: true });
    const log = join(dir, "build", "main.log");
    writeFileSync(log, "round one\n");
    clock += 2_000; // 先让看门狗看到一次增长
    await sleep(50);
    rmSync(log, { force: true }); // 轮换：日志消失
    clock = 20_000; // 逻辑上已超过 idle，但一份日志都不存在
    await sleep(100);
    assert.equal(settled, false, "日志被删不能当成静默杀掉");
    // 继续推逻辑时间直到总时长闸到点：无论 spawn 落在哪个逻辑时刻，都能超过总时长
    for (let i = 0; i < 50 && !settled; i += 1) {
      clock += 200_000;
      await sleep(20);
    }
    const result = resultOf(await withDeadline(pending, 20_000, "总时长闸没有在 20 秒内杀掉进程"));
    assert.equal(result.status, "timeout");
    assert.equal(result.timeoutKind, "total", "日志消失不等于进程卡住，只能由总时长闸收尾");
    // 见过日志（后来被轮换）：不能反过来说“没有可用的日志输出”
    assert.equal(result.errors[0]?.timeout?.sawLog, true);
    assert.doesNotMatch(result.errors[0]?.message ?? "", /no usable log output/);
  });

  test("取消：cancelAll 杀掉在编的进程，回 cancelled 而不是挂着", async () => {
    const dir = texProject([nodeExe, ...HANG]);
    const runner = new LatexRunner(probe(), { idleTimeoutMs: 30_000, totalTimeoutMs: 30_000 });
    const { token } = await confirmationFor(runner, { dir });
    const pending = runner.compile({ dir, confirmationToken: token });
    await sleep(300);
    runner.cancelAll();
    const result = resultOf(await pending);
    assert.equal(result.status, "cancelled");
    assert.equal(result.timeoutKind, null);
  });
});

describe("LatexRunner —— 并发（按内存定上限，满了明确拒绝）", () => {
  test("同项目第二次请求被拒；第一次仍按取消收尾", async () => {
    const dir = texProject([nodeExe, ...HANG]);
    const runner = new LatexRunner(probe(), { totalTimeoutMs: 30_000, totalMemoryBytes: 32 * 1024 ** 3 });
    const { token } = await confirmationFor(runner, { dir });
    const first = runner.compile({ dir, confirmationToken: token });
    await sleep(300);
    const second = await runner.compile({ dir, confirmationToken: token });
    assert.equal(second.ok, false);
    assert.equal(second.ok ? null : second.reason, "same-project");
    assert.match(second.ok ? "" : second.error, /already running/i);
    runner.cancelAll();
    assert.equal(resultOf(await first).status, "cancelled");
  });

  test("16 GiB 机器：第二个项目明确拒绝（reason busy + 中文请稍后），不排队", async () => {
    const a = texProject([nodeExe, ...HANG]);
    const b = texProject([nodeExe, ...HANG]);
    const runner = new LatexRunner(probe(), { totalTimeoutMs: 30_000, totalMemoryBytes: 16 * 1024 ** 3 });
    const tokenA = (await confirmationFor(runner, { dir: a })).token;
    const tokenB = (await confirmationFor(runner, { dir: b })).token;
    const first = runner.compile({ dir: a, confirmationToken: tokenA });
    await sleep(300);
    const second = await runner.compile({ dir: b, confirmationToken: tokenB });
    assert.equal(second.ok, false, "低内存机不允许第二个编译开跑");
    assert.equal(second.ok ? null : second.reason, "busy");
    assert.match(second.ok ? "" : second.error, /at most 1 at a time/);
    assert.match(second.ok ? "" : second.error, /do not queue/);
    runner.cancelAll();
    assert.equal(resultOf(await first).status, "cancelled");
  });

  test(">16 GiB 机器：仍然同时跑 2 个，第三个被拒", async () => {
    const a = texProject([nodeExe, ...HANG]);
    const b = texProject([nodeExe, ...HANG]);
    const c = texProject([nodeExe, ...HANG]);
    const runner = new LatexRunner(probe(), { totalTimeoutMs: 30_000, totalMemoryBytes: 32 * 1024 ** 3 });
    const tokenA = (await confirmationFor(runner, { dir: a })).token;
    const tokenB = (await confirmationFor(runner, { dir: b })).token;
    const tokenC = (await confirmationFor(runner, { dir: c })).token;
    const first = runner.compile({ dir: a, confirmationToken: tokenA });
    const second = runner.compile({ dir: b, confirmationToken: tokenB });
    await sleep(400);
    const third = await runner.compile({ dir: c, confirmationToken: tokenC });
    assert.equal(third.ok, false);
    assert.equal(third.ok ? null : third.reason, "busy");
    assert.match(third.ok ? "" : third.error, /at most 2 at a time/);
    runner.cancelAll();
    await Promise.all([first, second]);
  });
});

describe("latexMaxConcurrent —— 内存阀值边界", () => {
  test("16 GiB 是阀值：等于→1，多 1 字节→2；GB 与 GiB 的换算不能搞反", () => {
    const gib = 1024 ** 3;
    assert.equal(latexMaxConcurrent(16 * gib), 1, "标称 16 GB = 16 GiB，必须落进低内存档");
    assert.equal(latexMaxConcurrent(16 * gib + 1), 2);
    // 16 GB 机器 os.totalmem() 的典型报值：固件 / 内核保留掉一点，略小于 16 GiB
    assert.equal(latexMaxConcurrent(15.9 * gib), 1);
    assert.equal(latexMaxConcurrent(24 * gib), 2);
    assert.equal(latexMaxConcurrent(32 * gib), 2);
    // 十进制的 16 GB 当然也落在 ≤16 GiB 里（要是按 16e9 当阀值，16 GiB 机器反而会漏过）
    assert.equal(latexMaxConcurrent(16_000_000_000), 1);
  });

  test("默认值：idle 300 秒（90 秒已被实测证伪）、总时长 10 分钟", () => {
    assert.equal(LATEX_IDLE_TIMEOUT_MS, 300_000);
    assert.equal(LATEX_TOTAL_TIMEOUT_MS, 600_000);
    // 总时长闸必须比静默闸长，否则 idle 永远轮不到
    assert.ok(LATEX_TOTAL_TIMEOUT_MS > LATEX_IDLE_TIMEOUT_MS);
  });
});

describe("LatexRunner —— 产物定位（M2）", () => {
  test("recipe 不带 -outdir：按日志里的 Output written 找到主文件旁的 PDF", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    // 假编译器：在主文件目录里写 PDF 与日志（模拟没有 -outdir 的 recipe）
    writeFileSync(
      join(dir, "fake-compiler.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'writeFileSync(join(dir, "main.pdf"), "%PDF-1.4 fake\\n");',
        'writeFileSync(join(dir, "main.log"), "Output written on main.pdf (2 pages, 9 bytes).\\n");',
      ].join("\n"),
      "utf8",
    );
    const config = { recipe: [nodeExe, join(dir, "fake-compiler.mjs"), "%DIR%"] };
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(join(dir, ".orbita", "latex.json"), JSON.stringify(config), "utf8");

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok");
    assert.equal(result.pages, 2);
    assert.equal(result.pdf, join(resolve(dir), "main.pdf"));
    assert.equal(result.pdfFresh, true);
    assert.equal(result.log?.fresh, true);
    assert.equal(result.logTail, null);
  });
});

/*
 * xelatex 的日志写的是 `.xdv`（它先出 XDV，再由 xdvipdfmx 转 PDF）。把 XDV 当产物
 * 交给调用方，打开的就是一个 .xdv——中文主路径上人人都踩。
 */
describe("LatexRunner —— 只把 .pdf 当产物（xelatex 的 .xdv）", () => {
  test("日志写 Output written on build/main.xdv，且两个文件都在：返回同目录同名的 .pdf", async () => {
    const dir = project({ "main.tex": "\\documentclass{ctexart}" });
    writeFileSync(
      join(dir, "fake-xelatex.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const out = join(dir, "build");',
        "mkdirSync(out, { recursive: true });",
        // 真 xelatex 的顺序：先写 XDV，日志记 XDV，再由 xdvipdfmx 写 PDF
        'writeFileSync(join(out, "main.xdv"), "XDV");',
        'writeFileSync(join(out, "main.pdf"), "%PDF-1.5 fake\\n");',
        'writeFileSync(join(out, "main.log"), "Output written on build/main.xdv (1 page, 516 bytes).\\n");',
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-xelatex.mjs"), "%DIR%"] }),
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok");
    assert.equal(result.pdf, join(resolve(dir), "build", "main.pdf"));
    assert.equal(result.pages, 1);
    assert.equal(result.pdfFresh, true);
  });

  test("只有 .xdv、没有 .pdf：不返回 .xdv（否则调用方拿中间格式当 PDF）", async () => {
    const dir = project({ "main.tex": "\\documentclass{ctexart}" });
    writeFileSync(
      join(dir, "fake-xelatex.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const out = join(dir, "build");',
        "mkdirSync(out, { recursive: true });",
        'writeFileSync(join(out, "main.xdv"), "XDV");',
        'writeFileSync(join(out, "main.log"), "Output written on build/main.xdv (1 page, 516 bytes).\\n");',
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-xelatex.mjs"), "%DIR%"] }),
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.pdf, null);
    assert.equal(result.pdfFresh, false);
    // 回 0 却没有 PDF 是假成功，得说清楚（不能悄悄交个 .xdv 蒙混过关）
    assert.equal(result.status, "compile-error");
    assert.ok(
      result.errors.some((issue) => issue.message.includes("main.xdv") && /not a PDF/.test(issue.message)),
      result.errors.map((issue) => issue.message).join(" | "),
    );
  });

  test("大写 .PDF 也算 PDF", async () => {
    const dir = project({ "main.tex": "\\documentclass{ctexart}" });
    writeFileSync(
      join(dir, "fake-xelatex.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const out = join(dir, "build");',
        "mkdirSync(out, { recursive: true });",
        'writeFileSync(join(out, "main.PDF"), "%PDF-1.5 fake\\n");',
        'writeFileSync(join(out, "main.log"), "Output written on build/main.PDF (1 page, 9 bytes).\\n");',
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-xelatex.mjs"), "%DIR%"] }),
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok");
    assert.ok(result.pdf !== null && result.pdf.endsWith("main.PDF"), `拿到的是 ${String(result.pdf)}`);
  });
});

/*
 * lualatex 的日志写 `Output written on main.pdf`（名字不带 -outdir 前缀）。项目根又有
 * 一份上一轮的 main.pdf 时，“先列到谁就是谁”会把旧文件当产物，本次新写的
 * build/main.pdf 反被丢掉。
 */
describe("LatexRunner —— 日志裸文件名与「本次新写」优先", () => {
  const OLD = (): Date => new Date(Date.now() - 60_000);

  test("根目录旧 main.pdf + build 本次新写：返回 build/main.pdf 且判 ok", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    // 上一轮留在根目录的 PDF：比本次编译开始早一分钟（不能靠“刚好慢一拍”碰巧过）
    writeFileSync(join(dir, "main.pdf"), "%PDF-1.4 old\n", "utf8");
    utimesSync(join(dir, "main.pdf"), OLD(), OLD());
    writeFileSync(
      join(dir, "fake-lualatex.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const out = join(dir, "build");',
        "mkdirSync(out, { recursive: true });",
        // lualatex 的真实写法：产物名就是 main.pdf，不带 outdir 前缀
        'writeFileSync(join(out, "main.log"), "Output written on main.pdf (2 pages, 9 bytes).\\n");',
        'writeFileSync(join(out, "main.pdf"), "%PDF-1.5 new\\n");',
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-lualatex.mjs"), "%DIR%"] }),
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok", result.errors.map((issue) => issue.message).join(" | "));
    assert.equal(result.pdf, join(resolve(dir), "build", "main.pdf"));
    assert.equal(result.pages, 2);
    assert.equal(result.pdfFresh, true);
  });

  test("本次新写的是根目录那份：压过先被列到的 build/ 旧 PDF（新写的优先，不是顺序优先）", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 old\n", "utf8");
    utimesSync(join(dir, "build", "main.pdf"), OLD(), OLD());
    // 不传 -outdir 的 recipe：本次产物落在主文件旁边
    writeFileSync(
      join(dir, "fake-compiler.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'writeFileSync(join(dir, "main.log"), "Output written on main.pdf (1 page, 9 bytes).\\n");',
        'writeFileSync(join(dir, "main.pdf"), "%PDF-1.5 new\\n");',
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-compiler.mjs"), "%DIR%"] }),
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok");
    assert.equal(result.pdf, join(resolve(dir), "main.pdf"));
    assert.equal(result.pdfFresh, true);
  });

  test("dvi-only recipe（回 0 只写出 main.dvi）：不交 DVI，但文案要说清「编出了非 PDF」", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    writeFileSync(
      join(dir, "fake-latex.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'writeFileSync(join(dir, "main.log"), "Output written on main.dvi (1 page, 100 bytes).\\n");',
        'writeFileSync(join(dir, "main.dvi"), "DVI");',
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-latex.mjs"), "%DIR%"] }),
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.pdf, null);
    assert.equal(result.status, "compile-error");
    const messages = result.errors.map((issue) => issue.message).join(" | ");
    assert.match(messages, /main\.dvi/, messages);
    assert.match(messages, /not a PDF/, messages);
  });
});

describe("LatexRunner —— 陈旧日志与陈旧 PDF（M3/M4）", () => {
  test("同一坏文档连编两次：第二次仍拿到 file:line，但 pages 不来自陈旧日志", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    // 假 latexmk：第一次写日志与 PDF 后以 12 退出；第二次什么都不写直接 12
    // （真 latexmk 读 .fdb_latexmk 判定无事可做时就是这样，且**不会重写 .log**）
    writeFileSync(
      join(dir, "fake-compiler.mjs"),
      [
        'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const marker = join(dir, ".ran-once");',
        "if (!existsSync(marker)) {",
        '  writeFileSync(marker, "");',
        '  mkdirSync(join(dir, "build"), { recursive: true });',
        '  writeFileSync(join(dir, "build", "main.log"), "./main.tex:4: Missing $ inserted.\\nOutput written on build/main.pdf (1 page, 21566 bytes).\\n");',
        '  writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 fake\\n");',
        "}",
        "process.exit(12);",
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-compiler.mjs"), "%DIR%"] }),
      "utf8",
    );

    const runner = new LatexRunner(probe());
    const first = resultOf(await compileConfirmed(runner, { dir }));
    assert.equal(first.status, "compile-error");
    assert.equal(first.log?.fresh, true);
    assert.equal(first.errors[0]?.file, "main.tex");
    assert.equal(first.errors[0]?.line, 4);
    assert.equal(first.pages, 1, "本次写出的日志里的页数应当可用");
    assert.equal(first.pdfFresh, true);

    const second = resultOf(await compileConfirmed(runner, { dir }));
    assert.equal(second.status, "compile-error");
    // 关键：诊断信息不能丢——错误照常来自那份没被重写的日志
    assert.equal(second.errors[0]?.file, "main.tex");
    assert.equal(second.errors[0]?.line, 4);
    assert.match(second.errors[0]?.message ?? "", /Missing \$ inserted/);
    // 但页数与产物不是这一次的事实
    assert.equal(second.log?.fresh, false);
    assert.equal(second.pages, null);
    assert.equal(second.pdfFresh, false);
  });

  test("旧日志 7 pages + 本次直接失败：错误照常返回，pages 必须为 null", async () => {
    const dir = texProject([nodeExe, "-e", "process.exit(1)"]);
    // 上一轮成功留下的日志：页数 7、一条错。错误是证据（该给模型），页数不是
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(
      join(dir, "build", "main.log"),
      "./main.tex:2: Something from last time.\nOutput written on build/main.pdf (7 pages, 100 bytes).\n",
      "utf8",
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "compile-error");
    assert.equal(result.log?.fresh, false);
    assert.equal(result.pages, null, "陈旧日志里的 7 页不能当成这一次的");
    assert.ok(result.errors.some((issue) => issue.message.includes("Something from last time")));
    // 陈旧错误之外，本次的退出码也要说清楚（否则模型不知道这一次也失败了）
    assert.ok(result.errors.some((issue) => /exited with code 1/.test(issue.message)));
    assert.equal(result.pdf, null);
    assert.equal(result.pdfFresh, false);
  });

  test("成功但 latexmk 无事可做：status ok、log.fresh false、pages 不从旧日志取", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    // 假 latexmk：第一次写日志与 PDF 后回 0；第二次不写任何东西也回 0（Nothing to do）
    writeFileSync(
      join(dir, "fake-compiler.mjs"),
      [
        'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const marker = join(dir, ".ran-once");',
        "if (!existsSync(marker)) {",
        '  writeFileSync(marker, "");',
        '  mkdirSync(join(dir, "build"), { recursive: true });',
        '  writeFileSync(join(dir, "build", "main.log"), "Output written on build/main.pdf (3 pages, 9 bytes).\\n");',
        '  writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 fake\\n");',
        "}",
        "process.exit(0);",
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(
      join(dir, ".orbita", "latex.json"),
      JSON.stringify({ recipe: [nodeExe, join(dir, "fake-compiler.mjs"), "%DIR%"] }),
      "utf8",
    );

    const runner = new LatexRunner(probe());
    const first = resultOf(await compileConfirmed(runner, { dir }));
    assert.equal(first.status, "ok");
    assert.equal(first.log?.fresh, true);
    assert.equal(first.pages, 3);
    assert.equal(first.pdfFresh, true);

    const second = resultOf(await compileConfirmed(runner, { dir }));
    assert.equal(second.status, "ok", "无事可做仍然是一次成功");
    assert.equal(second.log?.fresh, false);
    assert.equal(second.pages, null, "旧日志里的 3 页不能当成这一次的");
    assert.equal(second.pdfFresh, false);
    assert.ok(second.pdf !== null, "已存在的 PDF 仍然要告诉模型在哪");
  });

  test("失败时磁盘上的旧 PDF：pdf 非 null 但 pdfFresh = false（文案据此说“earlier build”）", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 old\n", "utf8");
    // 旧 PDF 比源文件新：pdfIsCurrent 会把它当成“与源码一致”，但 pdfFresh 必须是 false。
    // **两个时间戳都要显式往回拨**：freshOf 判 `mtime >= runStartedAt`，而这里只写了
    // 文件、没回拨时，写入与 compile 取 runStartedAt 完全可能落在同一毫秒（快机器上
    // 实测 11 跑 5 红）——那就是靠“刚好慢一拍”碰巧过，不是测事实。回拨后
    // pdf（-60s）> main.tex（-120s）> 本轮 runStartedAt，三个关系都是确定的。
    utimesSync(join(dir, "main.tex"), ago(120_000), ago(120_000));
    utimesSync(join(dir, "build", "main.pdf"), ago(60_000), ago(60_000));
    const config = { recipe: [nodeExe, "-e", "process.exit(1)"] };
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    writeFileSync(join(dir, ".orbita", "latex.json"), JSON.stringify(config), "utf8");

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "compile-error");
    assert.equal(result.pdf, join(resolve(dir), "build", "main.pdf"));
    assert.equal(result.pdfFresh, false);
    assert.equal(result.log, null, "没有旧日志，就不该有日志引用");
  });
});

describe("LatexRunner —— 清理辅助文件", () => {
  test("没装 latexmk：如实拒绝，不 spawn", async () => {
    const dir = plainProject();
    const outcome = await new LatexRunner(probe(false)).clean(dir);
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.error, /not found/);
  });

  test("产物目录还不存在：空结果，不白跑一次 latexmk", async () => {
    const dir = plainProject();
    const outcome = await new LatexRunner(probe()).clean(dir);
    assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
    assert.deepEqual(outcome.ok ? outcome.result.removed : ["x"], []);
    assert.deepEqual(outcome.ok ? outcome.result.kept : ["x"], []);
    assert.equal(outcome.ok ? outcome.result.dir : "", join(resolve(dir), "build"));
  });

  test("非 latexmk 配方（手写链）拒绝清理：-c 是 latexmk 的功能", async () => {
    const dir = project({
      "main.tex": "\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "main.tex", recipeId: "manual-xelatex-biber" }],
        activeRoot: "main.tex",
      }),
    });
    const outcome = await new LatexRunner(probe()).clean(dir);
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.error, /does not use latexmk/);
  });

  test("正在编译时清理被拒（同一组 .aux 不能一边写一边删）", async () => {
    const dir = plainProject();
    // 这里要的是「编译还在跑」这个状态本身，所以脚本体必须真挂住。
    // 不能把 HANG（那是 texProject 的 argv 片段：-e + 表达式）当脚本体传进来——
    // 写进 .mjs 的第一行 `-e` 是语法错误，node 立刻退出、锁随之释放，clean 会合理地放行。
    fakeCompiler(dir, ["setTimeout(() => undefined, 60_000);"]);
    const runner = new LatexRunner(probe(), { idleTimeoutMs: 60_000, totalTimeoutMs: 60_000 });
    const { token } = await confirmationFor(runner, { dir });
    const compiling = runner.compile({ dir, confirmationToken: token });
    await sleep(200);
    const outcome = await runner.clean(dir);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? undefined : outcome.reason, "same-project");
    runner.cancelAll();
    await withDeadline(compiling, 20_000, "取消后编译应当收尾");
  });
});

describe("清理的 argv 与差集（纯函数）", () => {
  test("argv 带 -c 与和编译一致的 -outdir", () => {
    assert.deepEqual(cleanArgv("/paper/build", "main.tex"), [
      "-c",
      "-interaction=nonstopmode",
      "-outdir=/paper/build",
      "main.tex",
    ]);
  });

  test("removed 是前后差集，kept 是清理后的磁盘事实（PDF 留在 kept 里）", () => {
    const result = cleanResult("/paper/build", ["main.aux", "main.log", "main.pdf"], ["main.pdf"], 42);
    assert.deepEqual(result.removed, ["main.aux", "main.log"]);
    assert.deepEqual(result.kept, ["main.pdf"]);
    assert.equal(result.durationMs, 42);
  });

  test("本来就没东西可清：removed 空，不是失败", () => {
    assert.deepEqual(cleanResult("/b", ["main.pdf"], ["main.pdf"], 1).removed, []);
  });
});

describe("LatexRunner —— 多产物与 jobname", () => {
  /** 写一个假编译器脚本 + 指向它的 .orbita/latex.json（内容由 lines 决定） */
  function installCompiler(dir: string, lines: string[], config: Record<string, unknown> = {}): void {
    const script = join(dir, "fake-multi.mjs");
    writeFileSync(script, lines.join("\n"), "utf8");
    mkdirSync(join(dir, ".orbita"), { recursive: true });
    const recipe = [nodeExe, script, "%DIR%"];
    // v2 的 recipe 是 per-root 的：有 roots 时放进第一条，没 roots 时走 v1 顶层字段
    const roots = (config["roots"] as Record<string, unknown>[] | undefined) ?? [];
    const withRecipe =
      roots.length === 0
        ? { ...config, recipe }
        : { ...config, roots: roots.map((root, index) => (index === 0 ? { ...root, recipe } : root)) };
    writeFileSync(join(dir, ".orbita", "latex.json"), JSON.stringify(withRecipe), "utf8");
  }

  test("一次构建写出两份：outputs 全收，primary 是 root 的主产物", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    installCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'const out = join(dir, "build");',
      "mkdirSync(out, { recursive: true });",
      'writeFileSync(join(out, "main.pdf"), "%PDF-1.4 main\\n");',
      'writeFileSync(join(out, "appendix.pdf"), "%PDF-1.4 appendix\\n");',
      'writeFileSync(join(out, "main.log"), "Output written on build/main.pdf (3 pages, 111 bytes).\\nOutput written on build/appendix.pdf (2 pages, 22 bytes).\\n");',
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok", result.errors.map((item) => item.message).join(" | "));
    assert.equal(result.root?.path, "main.tex");
    assert.equal(result.main, "main.tex");
    assert.equal(result.outputs.length, 2);
    assert.equal(result.outputsTruncated, false);
    const primary = result.outputs.filter((output) => output.primary);
    assert.equal(primary.length, 1);
    assert.equal(primary[0]?.path, join(resolve(dir), "build", "main.pdf"));
    assert.equal(primary[0]?.pages, 3);
    const appendix = result.outputs.find((output) => output.path.endsWith("appendix.pdf"));
    assert.equal(appendix?.pages, 2);
    assert.equal(appendix?.bytes, 22);
    // 便捷镜像仍指向 primary
    assert.equal(result.pdf, primary[0]?.path);
    assert.equal(result.pdfFresh, true);
  });

  test("jobname：日志与产物都叫 review，产物定位不再假设 <main>.pdf", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    installCompiler(
      dir,
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const dir = process.argv[2];",
        'const out = join(dir, "build");',
        "mkdirSync(out, { recursive: true });",
        'writeFileSync(join(out, "review.pdf"), "%PDF-1.4 review\\n");',
        'writeFileSync(join(out, "review.log"), "Output written on build/review.pdf (2 pages, 9 bytes).\\n");',
      ],
      { version: 2, activeRoot: "main.tex", roots: [{ path: "main.tex", jobname: "review" }] },
    );

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok", result.errors.map((item) => item.message).join(" | "));
    assert.equal(result.root?.jobname, "review");
    assert.equal(result.pdf, join(resolve(dir), "build", "review.pdf"));
    assert.equal(result.pages, 2);
  });

  test("扫描兜底：日志没提到的产物也在 outputs 里（fresh、fromLog 为 null）", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    installCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'const out = join(dir, "build");',
      "mkdirSync(out, { recursive: true });",
      'writeFileSync(join(out, "main.pdf"), "%PDF-1.4 main\\n");',
      'writeFileSync(join(out, "standalone.pdf"), "%PDF-1.4 standalone\\n");',
      'writeFileSync(join(out, "main.log"), "Output written on build/main.pdf (1 page, 9 bytes).\\n");',
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok", result.errors.map((item) => item.message).join(" | "));
    const standalone = result.outputs.find((output) => output.path.endsWith("standalone.pdf"));
    assert.ok(standalone !== undefined);
    assert.equal(standalone.fromLog, null);
    assert.equal(standalone.fresh, true);
    assert.equal(standalone.primary, false);
    assert.equal(result.pdf, join(resolve(dir), "build", "main.pdf"));
  });

  test("产物上限 20：多出来的置 outputsTruncated，primary 仍在列表里", async () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    installCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'const out = join(dir, "build");',
      "mkdirSync(out, { recursive: true });",
      'writeFileSync(join(out, "main.pdf"), "%PDF-1.4 main\\n");',
      'writeFileSync(join(out, "main.log"), "Output written on build/main.pdf (1 page, 9 bytes).\\n");',
      "for (let i = 0; i < 24; i += 1) writeFileSync(join(out, `extra-${String(i)}.pdf`), '%PDF-1.4 x');",
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "ok", result.errors.map((item) => item.message).join(" | "));
    assert.equal(result.outputs.length, 20);
    assert.equal(result.outputsTruncated, true);
    assert.ok(result.outputs.some((output) => output.primary && output.path.endsWith("main.pdf")));
  });
});

describe("LatexRunner —— 回执 v2（命令 / 步骤 / 日志引用 / .blg）", () => {
  test("command / steps / log / diagnostics 都带着可追的证据", async () => {
    const dir = project({ "main.tex": "\documentclass{article}\begin{document}hi\end{document}" });
    mkdirSync(join(dir, "build"), { recursive: true });
    // 日志与 .blg 事先写好：本次假编译器不重写它们（log.fresh = false 也要如实标）
    writeFileSync(
      join(dir, "build", "main.log"),
      String.raw`./main.tex:4: Undefined control sequence.
l.4 \foo
`,
      "utf8",
    );
    writeFileSync(join(dir, "build", "main.blg"), "Illegal end of database file---line 5 of file refs.bib\n", "utf8");
    fakeCompiler(dir, [
      'console.log("Run number 1 of rule \'pdflatex\'");',
      'console.log("Run number 2 of rule \'bibtex\'");',
      "process.exit(1);",
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));

    // 跑了什么命令：模型要能照着改配方
    assert.ok(result.command !== null);
    assert.equal(result.command.executable, nodeExe);
    assert.equal(result.command.source, "config");
    assert.equal(result.command.cwd, resolve(dir));
    assert.ok(result.command.args.some((arg) => arg === resolve(dir)), "%DIR% 应当已展开成工作目录");

    // 步骤时序：只记事实，不造 per-step 退出码
    assert.deepEqual(
      result.steps.map((step) => [step.rule, step.run]),
      [["pdflatex", 1], ["bibtex", 2]],
    );
    assert.equal(result.steps[0]?.end, "ran");
    assert.equal(result.steps[1]?.end, "last");
    assert.ok((result.steps[1]?.durationMs ?? -1) >= 0);

    // 日志：路径 / 大小 / 行数 / 新旧 / mtime
    assert.ok(result.log !== null);
    assert.equal(result.log.path, join(resolve(dir), "build", "main.log"));
    assert.ok(result.log.bytes > 0);
    assert.ok(result.log.lines >= 2);
    assert.equal(result.log.fresh, false, "本次没有重写日志");
    assert.ok((result.log.modifiedAt ?? 0) > 0);
    assert.equal(result.log.parseTruncated, false);

    // .blg 的诊断带上来源与文件名，和 .log 的合并在一起
    const fromBlg = result.diagnostics.filter((issue) => issue.source === "blg");
    assert.ok(fromBlg.some((issue) => issue.file === "refs.bib" && issue.line === 5));
    assert.ok(result.diagnostics.some((issue) => issue.source === "log" && issue.file === "main.tex"));
    assert.deepEqual(result.omitted, { errors: 0, warnings: 0, layout: 0 });
  });

  test("210 条 Overfull + 1 条 Citation：status 仍是 warning-only，citation 在 diagnostics 里", async () => {
    const dir = project({ "main.tex": "\documentclass{article}\begin{document}hi\end{document}" });
    const lines: string[] = [];
    for (let index = 0; index < 210; index += 1) {
      lines.push(String.raw`Overfull \hbox (1.0pt too wide) in paragraph at lines ${index + 1}--${index + 2}`);
    }
    lines.push("./main.tex:12: LaTeX Warning: Citation `levy2019' on page 1 undefined on input line 12.");
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build", "main.log"), lines.join("\n"), "utf8");
    fakeCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'mkdirSync(join(dir, "build"), { recursive: true });',
      'writeFileSync(join(dir, "build", "main.pdf"), "%PDF-1.4 fake");',
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.status, "warning-only", "引用未定义被 210 条 Overfull 挤掉时状态会错成 ok");
    assert.ok(
      result.diagnostics.some((issue) => issue.code === "citation-undefined"),
      "引用未定义必须留在诊断里",
    );
    assert.equal(result.omitted.layout, 160);
    assert.ok(result.warnings.some((issue) => issue.kind === "warning"));
  });
});

describe("日志读取与尾巴（行对齐 / 体积上限）", () => {
  test("超过上限：只读尾部、丢掉半行、标 parseTruncated", () => {
    const dir = project({});
    const lines = Array.from({ length: 200 }, (_, index) => `line ${index} ${"x".repeat(20)}`);
    const path = join(dir, "big.log");
    writeFileSync(path, lines.join("\n"), "utf8");
    const read = readLogFile(path, 500);
    assert.equal(read.truncated, true);
    assert.equal(read.bytes, Buffer.byteLength(lines.join("\n")));
    assert.ok(read.text.startsWith("line "), `尾部从半行开始了：${read.text.slice(0, 20)}`);
    assert.ok(read.lines > 1 && read.lines < lines.length);
  });

  test("尾巴从行首截，fromLine 能对回原文的那一行", () => {
    const text = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n");
    const tail = tailLines(text, 40);
    assert.ok(tail !== null);
    assert.equal(tail.truncated, true);
    assert.equal(tail.text.split("\n")[0], text.split("\n")[(tail.fromLine ?? 1) - 1]);
    assert.ok(!/^ine /.test(tail.text), "不允许从半行开始");
  });
});

describe("LatexRunner —— 日志诊断的来源步骤", () => {
  test("本次写出日志时，log 诊断的 step 是最后一步引擎", async () => {
    const dir = project({ "main.tex": "\documentclass{article}\begin{document}hi\end{document}" });
    fakeCompiler(dir, [
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "const dir = process.argv[2];",
      'console.log("Run number 1 of rule \'xelatex\'");',
      'mkdirSync(join(dir, "build"), { recursive: true });',
      'writeFileSync(join(dir, "build", "main.log"), ["./main.tex:4: Undefined control sequence.", "l.4 " + String.fromCharCode(92) + "foo"].join(String.fromCharCode(10)));',
      "process.exit(1);",
    ]);

    const result = resultOf(await compileConfirmed(new LatexRunner(probe()), { dir }));
    assert.equal(result.steps.at(-1)?.rule, "xelatex");
    const issue = result.diagnostics.find((entry) => entry.source === "log");
    assert.ok(issue !== undefined);
    assert.equal(issue.step, "xelatex");
  });
});
