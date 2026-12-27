/**
 * 探测那一趟里顺带看的智能体：真用 sh 跑同一段命令（HOME 是临时目录，/opt/homebrew、/usr/local 换到临时目录下），
 * 只看文件在不在、能不能执行，绝不运行它们。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RUNNER_VERSION, runnerFileName, type RunnerInstallUpdate } from "../../shared/remote-agent.ts";
import { AGENT_FIND, agentsFoundOf, RUNNER_LIST } from "./agent-find.ts";
import { runnerPackage, runnerScript } from "./agent-test-rig.ts";
import { RemoteChatService } from "./chat-service.ts";
import { CloudSetupService } from "./setup-service.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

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

describe("团队账号下的三家命令行智能体", () => {
  test("什么都没装：一行都不回", async () => {
    const rig = await makeTestRig();
    try {
      assert.deepEqual(await lines(rig, AGENT_FIND), []);
    } finally {
      await rig.cleanup();
    }
  });

  test("各自的安装脚本装到的地方：~/.local/bin/codex、~/.kimi-code/bin/kimi、~/.local/bin/agy", async () => {
    const rig = await makeTestRig();
    try {
      await tool(join(rig.home, ".local", "bin", "codex"));
      await tool(join(rig.home, ".kimi-code", "bin", "kimi"));
      await tool(join(rig.home, ".local", "bin", "agy"));
      const codex = join(rig.home, ".local", "bin", "codex");
      const kimi = join(rig.home, ".kimi-code", "bin", "kimi");
      const agy = join(rig.home, ".local", "bin", "agy");
      assert.deepEqual(await lines(rig, AGENT_FIND), [`tool:codex:${codex}`, `tool:kimi:${kimi}`, `tool:agy:${agy}`]);
      const found = agentsFoundOf(await lines(rig, AGENT_FIND), null);
      assert.deepEqual(found.tools, ["codex", "kimi", "antigravity"]);
      assert.deepEqual(found.paths, { codex, kimi, antigravity: agy });
      for (const path of [".local/bin/codex", ".kimi-code/bin/kimi", ".local/bin/agy"]) assert.equal(existsSync(join(rig.home, `${path}.ran`)), false, `${path} 被运行了`);
    } finally {
      await rig.cleanup();
    }
  });

  test("npm 装的：~/.npmrc 里的 prefix（~/ 开头、带引号）与环境变量里的前缀都认", async () => {
    const rig = await makeTestRig();
    try {
      await writeFile(join(rig.home, ".npmrc"), 'registry=https://registry.example\nprefix = "~/.npm-global"\n');
      await tool(join(rig.home, ".npm-global", "bin", "codex"));
      assert.deepEqual(await lines(rig, AGENT_FIND), [`tool:codex:${join(rig.home, ".npm-global", "bin", "codex")}`]);
      await writeFile(join(rig.home, ".npmrc"), "prefix=${HOME}/.npm-other\n");
      await tool(join(rig.home, ".npm-other", "bin", "kimi"));
      assert.deepEqual(await lines(rig, AGENT_FIND), [`tool:kimi:${join(rig.home, ".npm-other", "bin", "kimi")}`]);
    } finally {
      await rig.cleanup();
    }
    const env = await makeTestRig({ NPM_CONFIG_PREFIX: "/nonexistent-orbita-prefix" });
    try {
      await tool(join(env.home, ".npm-global", "bin", "agy"));
      await writeFile(join(env.home, ".npmrc"), "prefix=~/.npm-global\n");
      assert.deepEqual(await lines(env, AGENT_FIND), [], "环境变量里的前缀优先于 ~/.npmrc");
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
        (await lines(rig, AGENT_FIND)).map((line) => line.split(":").slice(0, 2).join(":")),
        ["tool:kimi", "tool:agy"],
      );
      assert.equal(agentsFoundOf(await lines(rig, AGENT_FIND), null).paths?.antigravity, join(rig.fakeBin, "agy"));
    } finally {
      await rig.cleanup();
    }
  });
});

describe("agentsFoundOf：行里的路径", () => {
  test("只有名字的行（旧的说法）照样算在，只是不知道路径；不是绝对路径的不收", () => {
    const found = agentsFoundOf(["tool:codex", "tool:kimi:relative/kimi", "tool:agy:/opt/a:b/agy", "tool:agy:/second"], null);
    assert.deepEqual(found.tools, ["codex", "kimi", "antigravity"]);
    assert.deepEqual(found.paths, { antigravity: "/opt/a:b/agy" });
    assert.equal(agentsFoundOf(["tool:codex"], null).paths, undefined);
  });
});

describe("执行器放没放过", () => {
  test("只列可执行的执行器文件：传了一半的、锁、别的文件都不列；目录不在也照样回话", async () => {
    const rig = await makeTestRig();
    try {
      assert.deepEqual(await lines(rig, RUNNER_LIST), []);
      const dir = join(rig.home, ".orbita-shared", "runner");
      await tool(join(dir, OWN));
      await writeFile(join(dir, `${OWN}.gz.part`), "x");
      await writeFile(join(dir, `${OWN}.lock`), "");
      await tool(join(dir, "notes.txt"));
      assert.deepEqual(await lines(rig, RUNNER_LIST), [`runner:${OWN}`]);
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

describe("探测把它们带回来，不多一趟 ssh", () => {
  test("同一趟预检里就有：装了 Codex、放过这一份执行器", async () => {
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
      assert.deepEqual(probe.agents, { tools: ["codex"], runner: true, paths: { codex: join(rig.home, ".local", "bin", "codex") } });
      const carrying = commands.filter((command) => command.includes("tool:") || command.includes("runner:"));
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
          stdout: request.command.includes("printf 'home:") ? `home:/home/dev\npy3:no\ntool:agy\nrunner:${OWN}\n` : "",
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
    assert.deepEqual(probe.agents, { tools: ["antigravity"], runner: true });
  });
});

describe("设置页「装 Orbita」：不等发话现在就放", () => {
  test("走发话时那一条：进度推出去到 ready，放好之后探测就说放过了", async () => {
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
      assert.deepEqual(await lines(rig, RUNNER_LIST), [`runner:${own}`]);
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
