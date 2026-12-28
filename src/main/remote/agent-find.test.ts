/**
 * 探测那一趟里顺带看的智能体：真用 sh 跑同一段命令（HOME 是临时目录，/opt/homebrew、/usr/local 换到临时目录下），
 * 只看文件在不在、能不能执行，绝不运行它们。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RUNNER_VERSION, runnerFileName, type RunnerInstallUpdate } from "../../shared/remote-agent.ts";
import { AGENT_FIND, agentCopiesOf, agentsFoundOf, installedAtOf, RUNNER_LIST } from "./agent-find.ts";
import { runnerPackage, runnerScript } from "./agent-test-rig.ts";
import { RemoteChatService } from "./chat-service.ts";
import { CloudSetupService } from "./setup-service.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";

/** 被运行就留下痕迹：测试要的是它从没被运行过 */
async function tool(path: string, executable = true): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `#!/bin/sh\ntouch "${path}.ran"\n`);
  await chmod(path, executable ? 0o755 : 0o644);
}

async function lines(rig: TestRig, command: string): Promise<string[]> {
  const result = await rig.exec({ target: "local", command, timeoutMs: 10_000 });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.split("\n").filter((line) => line !== "");
}

const SHA = "ab".repeat(32);
const OWN = runnerFileName({ version: RUNNER_VERSION, target: { os: "linux", arch: "x64" }, sha256: SHA });

/** runner 行去掉后面的修改时刻 */
function names(all: readonly string[]): string[] {
  return all.map((line) => line.split("\t")[0] ?? line);
}

/** copy 行里「命令名 找到它的路径」，看找到了哪些、什么先后 */
function found(all: readonly string[]): string[] {
  return all.filter((line) => line.startsWith("copy:")).map((line) => {
    const [name = "", , path = ""] = line.slice(5).split("\t");
    return `${name} ${path}`;
  });
}

describe("团队账号下的命令行智能体（每一份）", { skip: POSIX_ONLY }, () => {
  test("什么都没装：只回一行「找过了」，于是每一种都是空的，不是没看过", async () => {
    const rig = await makeTestRig();
    try {
      assert.deepEqual(await lines(rig, AGENT_FIND), ["copies:seen"]);
      const result = agentsFoundOf(await lines(rig, AGENT_FIND), null);
      assert.deepEqual(result.copies, { "claude-code": [], codex: [], kimi: [], antigravity: [] });
      assert.deepEqual(result.tools, []);
      assert.equal(agentsFoundOf([], null).copies, undefined, "没跑到这里 = 没看过");
    } finally {
      await rig.cleanup();
    }
  });

  test("各自的安装脚本装到的地方：~/.local/bin/codex、~/.kimi-code/bin/kimi、~/.local/bin/agy、~/.local/bin/claude；从不运行它们", async () => {
    const rig = await makeTestRig();
    try {
      const codex = join(rig.home, ".local", "bin", "codex");
      const kimi = join(rig.home, ".kimi-code", "bin", "kimi");
      const agy = join(rig.home, ".local", "bin", "agy");
      const claude = join(rig.home, ".local", "bin", "claude");
      for (const path of [codex, kimi, agy, claude]) await tool(path);
      assert.deepEqual(found(await lines(rig, AGENT_FIND)), [`claude ${claude}`, `codex ${codex}`, `kimi ${kimi}`, `agy ${agy}`]);
      const result = agentsFoundOf(await lines(rig, AGENT_FIND), null);
      assert.deepEqual(result.tools, ["codex", "kimi", "antigravity"]);
      assert.deepEqual(result.paths, { codex, kimi, antigravity: agy });
      assert.deepEqual(result.copies, { "claude-code": [claude], codex: [codex], kimi: [kimi], antigravity: [agy] });
      for (const path of [codex, kimi, agy, claude]) assert.equal(existsSync(`${path}.ran`), false, `${path} 被运行了`);
    } finally {
      await rig.cleanup();
    }
  });

  test("装了两份：都报，在用的（先找到的）在前；Claude Code 按起回合时的先后：~/.local/bin、PATH、~/.claude/local、Homebrew、npm", async () => {
    const rig = await makeTestRig();
    try {
      await writeFile(join(rig.home, ".npmrc"), "prefix=~/.npm-global\n");
      const order = [
        join(rig.home, ".local", "bin", "claude"),
        join(rig.fakeBin, "claude"),
        join(rig.home, ".claude", "local", "claude"),
        join(rig.sysroot, "opt", "homebrew", "bin", "claude"),
        join(rig.sysroot, "usr", "local", "bin", "claude"),
        join(rig.home, ".npm-global", "bin", "claude"),
      ];
      for (const path of [...order].reverse()) await tool(path);
      const shown = found(await lines(rig, AGENT_FIND)).filter((line) => line.startsWith("claude "));
      assert.deepEqual(
        shown.map((line) => line.slice(7)),
        order,
      );
      assert.equal(agentsFoundOf(await lines(rig, AGENT_FIND), null).copies?.["claude-code"]?.length, 6);
      await tool(join(rig.fakeBin, "codex"));
      await tool(join(rig.home, ".local", "bin", "codex"));
      await tool(join(rig.home, ".npm-global", "bin", "codex"));
      assert.deepEqual(agentsFoundOf(await lines(rig, AGENT_FIND), null).copies?.codex, [
        join(rig.fakeBin, "codex"),
        join(rig.home, ".local", "bin", "codex"),
        join(rig.home, ".npm-global", "bin", "codex"),
      ]);
      for (const path of order) assert.equal(existsSync(`${path}.ran`), false, `${path} 被运行了`);
    } finally {
      await rig.cleanup();
    }
  });

  test("两个名字指着同一个文件是一份（按真实路径去重），留先找到的那个名字", async () => {
    const rig = await makeTestRig();
    try {
      const real = join(rig.home, ".local", "share", "claude", "versions", "2.1.5");
      await tool(real);
      await mkdir(join(rig.home, ".local", "bin"), { recursive: true });
      await symlink(real, join(rig.home, ".local", "bin", "claude"));
      await symlink(join(rig.home, ".local", "bin", "claude"), join(rig.fakeBin, "claude"));
      const all = await lines(rig, AGENT_FIND);
      assert.equal(found(all).filter((line) => line.startsWith("claude ")).length, 2, "脚本两份都报");
      assert.deepEqual(agentsFoundOf(all, null).copies?.["claude-code"], [join(rig.home, ".local", "bin", "claude")]);
      await tool(join(rig.home, ".claude", "local", "claude"));
      assert.deepEqual(agentsFoundOf(await lines(rig, AGENT_FIND), null).copies?.["claude-code"], [
        join(rig.home, ".local", "bin", "claude"),
        join(rig.home, ".claude", "local", "claude"),
      ]);
    } finally {
      await rig.cleanup();
    }
  });

  test("npm 装的：~/.npmrc 里的 prefix（~/ 开头、带引号）与环境变量里的前缀都认", async () => {
    const rig = await makeTestRig();
    try {
      await writeFile(join(rig.home, ".npmrc"), 'registry=https://registry.example\nprefix = "~/.npm-global"\n');
      await tool(join(rig.home, ".npm-global", "bin", "codex"));
      assert.deepEqual(found(await lines(rig, AGENT_FIND)), [`codex ${join(rig.home, ".npm-global", "bin", "codex")}`]);
      await writeFile(join(rig.home, ".npmrc"), "prefix=${HOME}/.npm-other\n");
      await tool(join(rig.home, ".npm-other", "bin", "kimi"));
      assert.deepEqual(found(await lines(rig, AGENT_FIND)), [`kimi ${join(rig.home, ".npm-other", "bin", "kimi")}`]);
    } finally {
      await rig.cleanup();
    }
    const env = await makeTestRig({ NPM_CONFIG_PREFIX: "/nonexistent-orbita-prefix" });
    try {
      await tool(join(env.home, ".npm-global", "bin", "agy"));
      await writeFile(join(env.home, ".npmrc"), "prefix=~/.npm-global\n");
      assert.deepEqual(found(await lines(env, AGENT_FIND)), [], "环境变量里的前缀优先于 ~/.npmrc");
    } finally {
      await env.cleanup();
    }
  });

  test("PATH 上的、Homebrew 目录里的也算；不能执行的、是目录的不算", async () => {
    const rig = await makeTestRig();
    try {
      await tool(join(rig.fakeBin, "agy"));
      await tool(join(rig.sysroot, "opt", "homebrew", "bin", "kimi"));
      await tool(join(rig.home, ".local", "bin", "codex"), false);
      await mkdir(join(rig.sysroot, "usr", "local", "bin", "codex"), { recursive: true });
      assert.deepEqual(
        found(await lines(rig, AGENT_FIND)).map((line) => line.split(" ")[0]),
        ["kimi", "agy"],
      );
      assert.equal(agentsFoundOf(await lines(rig, AGENT_FIND), null).paths?.antigravity, join(rig.fakeBin, "agy"));
    } finally {
      await rig.cleanup();
    }
  });
});

describe("agentsFoundOf：行里的路径", () => {
  test("只有名字的行（旧的说法）照样算在，只是不知道路径；不是绝对路径的不收", () => {
    const result = agentsFoundOf(["tool:codex", "tool:kimi:relative/kimi", "tool:agy:/opt/a:b/agy", "tool:agy:/second"], null);
    assert.deepEqual(result.tools, ["codex", "kimi", "antigravity"]);
    assert.deepEqual(result.paths, { antigravity: "/opt/a:b/agy" });
    assert.equal(agentsFoundOf(["tool:codex"], null).paths, undefined);
    assert.equal(result.copies, undefined);
  });

  test("copy 行：不是绝对路径的不收，不认得的命令名不收；读不出真实路径时按路径本身去重", () => {
    const copies = agentCopiesOf(["copy:claude\t\t/a/claude", "copy:claude\t\t/a/claude", "copy:claude\trel\t/b/claude", "copy:codex\t/r\tcodex", "copy:vim\t/v\t/v", "copy:agy\t/r/agy\t/x/agy\r"]);
    assert.deepEqual(copies, { "claude-code": ["/a/claude", "/b/claude"], codex: [], kimi: [], antigravity: ["/x/agy"] });
  });

  test("配置里手写了 claude 路径：起回合用它，找到了就排第一（按名字或真实路径认）", () => {
    const all = ["copy:claude\t/r/one\t/home/u/.local/bin/claude", "copy:claude\t/r/two\t/usr/local/bin/claude", "copies:seen"];
    assert.deepEqual(agentsFoundOf(all, null, "/usr/local/bin/claude").copies?.["claude-code"], ["/usr/local/bin/claude", "/home/u/.local/bin/claude"]);
    assert.deepEqual(agentsFoundOf(all, null, "/r/two").copies?.["claude-code"], ["/usr/local/bin/claude", "/home/u/.local/bin/claude"]);
    assert.deepEqual(agentsFoundOf(all, null, "/elsewhere/claude").copies?.["claude-code"], ["/home/u/.local/bin/claude", "/usr/local/bin/claude"]);
  });
});

describe("执行器放没放过", () => {
  test("只列可执行的执行器文件：传了一半的、锁、别的文件都不列；目录不在也照样回话", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      assert.deepEqual(await lines(rig, RUNNER_LIST), []);
      const dir = join(rig.home, ".orbita-shared", "runner");
      await tool(join(dir, OWN));
      await writeFile(join(dir, `${OWN}.gz.part`), "x");
      await writeFile(join(dir, `${OWN}.lock`), "");
      await tool(join(dir, "notes.txt"));
      assert.deepEqual(names(await lines(rig, RUNNER_LIST)), [`runner:${OWN}`]);
    } finally {
      await rig.cleanup();
    }
  });

  test("知道自己那几份的名字就按名字认；不知道就认当前版本的任何一份", () => {
    const older = runnerFileName({ version: RUNNER_VERSION + 1, target: { os: "linux", arch: "x64" }, sha256: SHA });
    const other = runnerFileName({ version: RUNNER_VERSION, target: { os: "linux", arch: "x64" }, sha256: "cd".repeat(32) });
    assert.equal(agentsFoundOf([`runner:${OWN}`], [OWN]).runner, true);
    assert.equal(agentsFoundOf([`runner:${other}`], [OWN]).runner, false);
    assert.equal(agentsFoundOf([`runner:${other}`], null).runner, true);
    assert.equal(agentsFoundOf([`runner:${other}`], []).runner, true);
    assert.equal(agentsFoundOf([`runner:${older}`], null).runner, false);
    assert.equal(agentsFoundOf([`runner:${OWN}.gz.part`], null).runner, false);
    assert.equal(agentsFoundOf(["claude:/x", "py3:yes"], null).runner, false);
  });
});

describe("装上的时刻与旧版的执行器", () => {
  test("每一种取找到的几份里最早的修改时刻；旧的探测（没有时刻）就不知道", () => {
    const at = installedAtOf(["copy:claude\t/r/a\t/a/claude\t300", "copy:claude\t/r/b\t/b/claude\t200\r", "copy:codex\t/r/c\t/c/codex", "copy:kimi\t/r/k\t/k/kimi\tx", "copy:vim\t/v\t/v\t1"]);
    assert.deepEqual(at, { "claude-code": 200_000 });
  });

  test("执行器：只有别的应用放的（更旧的）是 runnerOther，时刻也带上；这一份在时不算旧版", () => {
    const older = runnerFileName({ version: RUNNER_VERSION, target: { os: "linux", arch: "x64" }, sha256: "cd".repeat(32) });
    const onlyOlder = agentsFoundOf([`runner:${older}\t500`], [OWN]);
    assert.equal(onlyOlder.runner, false);
    assert.equal(onlyOlder.runnerOther, true);
    assert.deepEqual(onlyOlder.installedAt, { orbita: 500_000 });
    const both = agentsFoundOf([`runner:${older}\t500`, `runner:${OWN}\t900`], [OWN]);
    assert.equal(both.runner, true);
    assert.equal(both.runnerOther, undefined);
    assert.deepEqual(both.installedAt, { orbita: 500_000 });
    const none = agentsFoundOf(["copies:seen"], [OWN]);
    assert.equal(none.runnerOther, undefined);
    assert.equal(none.installedAt, undefined);
    assert.equal(agentsFoundOf([`runner:${OWN}`], [OWN]).installedAt, undefined, "旧的探测没有时刻");
  });
});

describe("探测把它们带回来，不多一趟 ssh", () => {
  test("同一趟预检里就有：装了 Codex、放过这一份执行器", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      await tool(join(rig.home, ".local", "bin", "codex"));
      await tool(join(rig.home, ".orbita-shared", "runner", OWN));
      const commands: string[] = [];
      const setup = new CloudSetupService({
        configPath: join(rig.root, "remote.json"),
        exec: (request) => {
          commands.push(request.command);
          return rig.exec(request);
        },
        requestSidebarSync: () => undefined,
        ownRunnerNames: () => Promise.resolve([OWN]),
      });
      const probe = await setup.probe({ draft: { name: "x", ssh: "local", claudeConfigDir: null } });
      assert.ok(probe.reachable, JSON.stringify(probe));
      assert.equal(probe.python3, true);
      const codex = join(rig.home, ".local", "bin", "codex");
      const { installedAt, ...agents } = probe.agents ?? { tools: [], runner: false };
      assert.deepEqual(agents, { tools: ["codex"], runner: true, paths: { codex }, copies: { "claude-code": [], codex: [codex], kimi: [], antigravity: [] } });
      assert.deepEqual(Object.keys(installedAt ?? {}).sort(), ["codex", "orbita"]);
      assert.ok(Math.abs((installedAt?.codex ?? 0) - Date.now()) < 120_000, "带回来的是文件的修改时刻");
      const carrying = commands.filter((command) => command.includes("copy:") || command.includes("runner:"));
      assert.equal(carrying.length, 1, "智能体那几样都在同一趟里");
      assert.ok(carrying[0]?.includes("printf 'home:"), "就是那一趟预检");
      await tool(join(rig.home, ".kimi-code", "bin", "kimi"));
      const again = await setup.probe({ draft: { name: "x", ssh: "local", claudeConfigDir: null } });
      assert.ok(again.reachable);
      assert.deepEqual(again.agents?.tools, ["codex", "kimi"]);
    } finally {
      await rig.cleanup();
    }
  });

  test("那边没有 python3 时预检照样带回来", async () => {
    const setup = new CloudSetupService({
      configPath: "/nonexistent/remote.json",
      exec: (request) =>
        Promise.resolve({
          code: 0,
          stdout: request.command.includes("printf 'home:") ? `home:/home/dev\npy3:no\ncopy:agy\t/r/agy\t/home/dev/.local/bin/agy\ncopies:seen\nrunner:${OWN}\n` : "",
          stderr: "",
          timedOut: false,
          spawnError: null,
        }),
      requestSidebarSync: () => undefined,
      ownRunnerNames: () => Promise.resolve([OWN]),
    });
    const probe = await setup.probe({ draft: { name: "x", ssh: "x", claudeConfigDir: null } });
    assert.ok(probe.reachable);
    assert.equal(probe.python3, false);
    assert.deepEqual(probe.agents, {
      tools: ["antigravity"],
      runner: true,
      paths: { antigravity: "/home/dev/.local/bin/agy" },
      copies: { "claude-code": [], codex: [], kimi: [], antigravity: ["/home/dev/.local/bin/agy"] },
    });
  });
});

describe("设置页「装 Orbita」：不等发话现在就放", () => {
  test("走发话时那一条：进度推出去到 ready，放好之后探测就说放过了", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      const pkg = runnerPackage(runnerScript());
      const installs: RunnerInstallUpdate[] = [];
      const chat = new RemoteChatService({
        exec: rig.exec,
        loadConfig: () => Promise.resolve({ hosts: [], links: [] }),
        getSnapshot: () => null,
        requestSidebarSync: () => undefined,
        runnerSource: async () => pkg,
        onRunnerInstall: (update) => installs.push(update),
      });
      const result = await chat.prepareRunner({ ssh: "local", name: "labbox" });
      assert.ok(result.ok, JSON.stringify(result));
      assert.deepEqual(
        [...new Set(installs.map((update) => update.state.phase))],
        ["preparing", "local", "uploading", "verifying", "ready"],
      );
      assert.ok(installs.every((update) => update.host === "labbox"));
      const own = runnerFileName(pkg.build);
      assert.deepEqual(names(await lines(rig, RUNNER_LIST)), [`runner:${own}`]);
      installs.length = 0;
      const again = await chat.prepareRunner({ ssh: "local", name: "labbox" });
      assert.ok(again.ok);
      assert.ok(!installs.some((update) => update.state.phase === "uploading"), "放过的那份不重传");
    } finally {
      await rig.cleanup();
    }
  });

  test("这个应用没带执行器：说 build，不连那台", async () => {
    let calls = 0;
    const chat = new RemoteChatService({
      exec: () => {
        calls += 1;
        return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null });
      },
      loadConfig: () => Promise.resolve({ hosts: [], links: [] }),
      getSnapshot: () => null,
      requestSidebarSync: () => undefined,
    });
    const result = await chat.prepareRunner({ ssh: "dev@labbox", name: "labbox" });
    assert.deepEqual(result.ok ? null : result.failure, "build");
    assert.equal(calls, 0);
  });
});
