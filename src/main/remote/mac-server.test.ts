/**
 * Mac 当互联电脑的三件事，全在这台（Linux）上用假的东西扮：
 * - python3 要真跑得起来：临时 PATH 上放各种假 python3（提示安装后报错、什么都不打、卡住、能用），走生产同一条探测命令；
 * - claude 在 Homebrew 的目录里也找得到（底座把 /opt/homebrew/、/usr/local/ 换到 sysroot 下），Linux 原来的先后不变；
 * - 登录：没有凭据文件是「看不出」不是「过期」，macOS 与 Linux 一样判；看不出不挡发话。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { HELPER_SOURCE } from "./helper.ts";
import { CloudSetupService } from "./setup-service.ts";
import { startTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";

const run = promisify(execFile);
const ME = { identityId: testPersonId("a") };

function setupOn(rig: TestRig): CloudSetupService {
  return new CloudSetupService({ configPath: join(rig.root, "config", "remote.json"), exec: rig.exec, requestSidebarSync: () => undefined });
}

async function script(path: string, body: string): Promise<string> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(path, 0o755);
  return path;
}

async function probeOf(rig: TestRig): Promise<Extract<Awaited<ReturnType<CloudSetupService["probe"]>>, { reachable: true }>> {
  const probe = await setupOn(rig).probe({ draft: { name: "x", ssh: "local", claudeConfigDir: null } });
  assert.ok(probe.reachable, JSON.stringify(probe));
  return probe;
}

/** macOS 没装命令行工具时 /usr/bin/python3 的样子：往 stderr 打一句提示安装，退出码非 0 */
const XCODE_STUB = 'echo "xcode-select: note: No developer tools were found, requesting install." >&2\nexit 1';

describe("python3 真跑一下才算有", () => {
  test("空壳（提示安装后报错）：算没有；uname 说 Darwin 时系统是 macos，否则 unknown", async () => {
    const rig = await makeTestRig();
    try {
      await script(join(rig.fakeBin, "python3"), XCODE_STUB);
      const linux = await probeOf(rig);
      assert.equal(linux.python3, false);
      assert.equal(linux.os, "unknown");
      await script(join(rig.fakeBin, "uname"), 'echo "Darwin"');
      const mac = await probeOf(rig);
      assert.equal(mac.python3, false);
      assert.equal(mac.os, "macos");
      assert.deepEqual([mac.me, mac.people, mac.loginDirs, mac.loginDir], [null, [], [], null]);
    } finally {
      await rig.cleanup();
    }
  });

  test("退出码是 0 但没打出记号、打出记号但退出码非 0：都算没有", async () => {
    const rig = await makeTestRig();
    try {
      await script(join(rig.fakeBin, "python3"), "exit 0");
      assert.equal((await probeOf(rig)).python3, false);
      await script(join(rig.fakeBin, "python3"), 'echo orbita-py3-ok\nexit 1');
      assert.equal((await probeOf(rig)).python3, false);
    } finally {
      await rig.cleanup();
    }
  });

  test("卡住（等安装对话框）：限时内放弃、算没有，整次探测不拖到 ssh 的超时", async () => {
    const rig = await makeTestRig();
    try {
      await script(join(rig.fakeBin, "python3"), "exec sleep 60");
      const started = Date.now();
      const probe = await probeOf(rig);
      const took = Date.now() - started;
      assert.equal(probe.python3, false);
      assert.ok(took >= 4000 && took < 12_000, `took ${String(took)}ms`);
    } finally {
      await rig.cleanup();
    }
  });

  test("能跑的 python3：算有，助手接着读系统与登录目录", async () => {
    const rig = await makeTestRig();
    try {
      const probe = await probeOf(rig);
      assert.equal(probe.python3, true);
      assert.equal(probe.os, process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : probe.os);
    } finally {
      await rig.cleanup();
    }
  });
});

describe("claude：Homebrew 的目录里也找，排在 Linux 原来的找法之后", () => {
  const brew = (rig: TestRig): string => join(rig.sysroot, "opt", "homebrew", "bin", "claude");
  const local = (rig: TestRig): string => join(rig.sysroot, "usr", "local", "bin", "claude");

  test("只有 Homebrew 的目录里有：探测找得到（助手那一支与没有 python3 时的 shell 那一支都是）", async () => {
    for (const where of [brew, local]) {
      const rig = await makeTestRig();
      try {
        const path = await script(where(rig), "exit 0");
        assert.equal((await probeOf(rig)).claudePath, path);
        await script(join(rig.fakeBin, "python3"), XCODE_STUB);
        const bare = await probeOf(rig);
        assert.equal(bare.python3, false);
        assert.equal(bare.claudePath, path);
      } finally {
        await rig.cleanup();
      }
    }
  });

  test("探测的先后：~/.local/bin → ~/.claude/local → PATH → /opt/homebrew/bin → /usr/local/bin（两支一样）", async () => {
    const rig = await makeTestRig();
    try {
      const order = [
        join(rig.home, ".local", "bin", "claude"),
        join(rig.home, ".claude", "local", "claude"),
        join(rig.fakeBin, "claude"),
        brew(rig),
        local(rig),
      ];
      for (const path of order) await script(path, "exit 0");
      const seen: [string | null, string | null][] = [];
      for (const path of order) {
        await rm(join(rig.fakeBin, "python3"), { force: true });
        const helper = (await probeOf(rig)).claudePath;
        await script(join(rig.fakeBin, "python3"), XCODE_STUB);
        const shell = (await probeOf(rig)).claudePath;
        seen.push([helper, shell]);
        await rm(path);
      }
      assert.deepEqual(
        seen,
        order.map((path) => [path, path]),
      );
    } finally {
      await rig.cleanup();
    }
  });

  /** 起一轮（不给 claudePath，让助手自己找），等假 claude 记下自己是谁、看到的 PATH */
  async function runOnce(rig: TestRig, sid: string): Promise<{ who: string; path: string }> {
    const record = join(rig.home, "which-claude.txt");
    await rm(record, { force: true });
    const workDir = await realpath(join(rig.root, "proj"));
    const started = await startTurn(rig.exec, "local", { dir: workDir, sessionId: sid, prompt: "hi", ...ME });
    assert.ok(started.started);
    await waitFor(async () => (await readFile(record, "utf8").catch(() => "")).includes("PATH="), 8000, "假 claude 跑起来");
    const lines = (await readFile(record, "utf8")).trim().split("\n");
    return { who: lines[0] ?? "", path: (lines[1] ?? "").slice("PATH=".length) };
  }

  async function fakeClaude(path: string, label: string): Promise<void> {
    await script(
      path,
      [
        `printf '%s\\nPATH=%s\\n' "${label}" "$PATH" > "$HOME/which-claude.txt"`,
        "cat > /dev/null",
        `echo '{"type":"result","subtype":"success"}'`,
      ].join("\n"),
    );
  }

  test("起回合：只有 Homebrew 的 claude 也能跑，它看到的 PATH 补上了 Homebrew 的目录（node 在那里）", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await nameOnRig(rig, ME.identityId, "Alex");
      await addRemoteWorkspace(rig.exec, "local", { dir: await realpath(workDir), name: "w", ...ME });
      await fakeClaude(brew(rig), "brew");
      const got = await runOnce(rig, "aaaaaaaa-1111-4111-8111-000000000001");
      assert.equal(got.who, "brew");
      const parts = got.path.split(":");
      assert.ok(parts.includes(join(rig.sysroot, "opt", "homebrew", "bin")), got.path);
      // 原来 PATH 上的照旧排在前面；不存在的目录不补
      assert.equal(parts[0], rig.fakeBin);
      assert.ok(!parts.includes(join(rig.sysroot, "usr", "local", "bin")), got.path);
    } finally {
      await rig.cleanup();
    }
  });

  test("起回合的先后：~/.local/bin → PATH → ~/.claude/local → /opt/homebrew/bin → /usr/local/bin（Linux 原来的两样在前、不变）", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await nameOnRig(rig, ME.identityId, "Alex");
      await addRemoteWorkspace(rig.exec, "local", { dir: await realpath(workDir), name: "w", ...ME });
      const order: [string, string][] = [
        [join(rig.home, ".local", "bin", "claude"), "local-bin"],
        [join(rig.fakeBin, "claude"), "path"],
        [join(rig.home, ".claude", "local", "claude"), "claude-local"],
        [brew(rig), "brew"],
        [local(rig), "usr-local"],
      ];
      for (const [path, label] of order) await fakeClaude(path, label);
      const seen: string[] = [];
      let n = 0;
      for (const [path] of order) {
        n += 1;
        seen.push((await runOnce(rig, `aaaaaaaa-1111-4111-8111-00000000001${String(n)}`)).who);
        await rm(path);
      }
      assert.deepEqual(
        seen,
        order.map(([, label]) => label),
      );
    } finally {
      await rig.cleanup();
    }
  });

  test("在却不可执行的 claude 不算：探测（助手与 shell 两支）与起回合都跳过它、用下一个", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await nameOnRig(rig, ME.identityId, "Alex");
      await addRemoteWorkspace(rig.exec, "local", { dir: await realpath(workDir), name: "w", ...ME });
      const notExecutable = join(rig.home, ".local", "bin", "claude");
      await fakeClaude(notExecutable, "local-bin");
      await chmod(notExecutable, 0o644);
      const claudeLocal = join(rig.home, ".claude", "local", "claude");
      await fakeClaude(claudeLocal, "claude-local");
      await fakeClaude(join(rig.fakeBin, "claude"), "path");
      assert.equal((await probeOf(rig)).claudePath, claudeLocal);
      assert.equal((await runOnce(rig, "aaaaaaaa-1111-4111-8111-000000000021")).who, "path");
      await script(join(rig.fakeBin, "python3"), XCODE_STUB);
      const bare = await probeOf(rig);
      assert.equal(bare.python3, false);
      assert.equal(bare.claudePath, claudeLocal);
    } finally {
      await rig.cleanup();
    }
  });
});

const SECRET = "sk-ant-oat01-NEVER-LEAVES";

/** 把助手当模块载入（不跑 main），在给定的家目录里跑一段代码，回它打印的 JSON */
async function inHelper<T>(home: string, code: string): Promise<T> {
  const path = join(home, "..", "helper-module.py");
  await writeFile(path, HELPER_SOURCE, "utf8");
  const program = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('helper', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "mod.SYSTEM_BIN_DIRS = []",
    code,
  ].join("\n");
  const { stdout } = await run("python3", ["-I", "-c", program, path], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
  return JSON.parse(stdout) as T;
}

describe("登录：文件说了的才算数，没有文件是看不出", () => {
  test("login_dir_state：有效到哪天 / 有刷新令牌 / 明确过期 / 没有文件 / 读不了 / 读不懂；令牌不出函数", async () => {
    const rig = await makeTestRig();
    try {
      const now = 1_800_000_000_000;
      const dir = (name: string): string => join(rig.root, "dirs", name);
      const write = async (name: string, content: string): Promise<void> => {
        await mkdir(dir(name), { recursive: true });
        await writeFile(join(dir(name), ".credentials.json"), content, "utf8");
      };
      await write("valid", JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: now + 3_600_000 } }));
      await write("refresh", JSON.stringify({ claudeAiOauth: { accessToken: SECRET, refreshToken: SECRET, expiresAt: now - 1000 } }));
      await write("expired", JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: now - 1000 } }));
      await mkdir(dir("missing"), { recursive: true });
      await write("unreadable", JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: now - 1000 } }));
      await chmod(join(dir("unreadable"), ".credentials.json"), 0o000);
      await write("garbled", "{not json");
      const names = ["valid", "refresh", "expired", "missing", "unreadable", "garbled"];
      const got = await inHelper<{ dir: string; state: string; expiresAt: number | null }[]>(
        rig.home,
        `print(json.dumps([mod.login_dir_state(d, ${String(now)}) for d in ${JSON.stringify(names.map(dir))}]))`,
      );
      assert.ok(!JSON.stringify(got).includes(SECRET));
      const expected: [string, string, number | null][] = [
        ["valid", "usable", now + 3_600_000],
        ["refresh", "usable", null],
        ["expired", "expired", now - 1000],
        ["missing", "unknown", null],
        ["unreadable", process.getuid?.() === 0 ? "expired" : "unknown", process.getuid?.() === 0 ? now - 1000 : null],
        ["garbled", "unknown", null],
      ];
      assert.deepEqual(
        got.map((entry) => [entry.dir, entry.state, entry.expiresAt]),
        expected.map(([name, state, at]) => [dir(name), state, at]),
      );
    } finally {
      await rig.cleanup();
    }
  });

  test("探测在 macOS 与 Linux 上判得一样：~/.claude 在、没有凭据文件（钥匙串 / API key）= unknown，不是 expired", async () => {
    const rig = await makeTestRig();
    try {
      await mkdir(join(rig.home, ".claude"), { recursive: true });
      for (const [system, os] of [["Darwin", "macos"], ["Linux", "linux"]] as const) {
        const got = await inHelper<{ os: string; loginDirs: { dir: string; state: string }[] }>(
          rig.home,
          `mod.platform.system = lambda: ${JSON.stringify(system)}\nmod.os_release_id = lambda: ""\nprint(json.dumps(mod.cmd_probe({})))`,
        );
        assert.equal(got.os, os);
        assert.deepEqual(
          got.loginDirs.map((entry) => [entry.dir, entry.state]),
          [[join(rig.home, ".claude"), "unknown"]],
          system,
        );
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("看不出不挡发话：发话前定登录目录照样通过（不设 CLAUDE_CONFIG_DIR，用 claude 自己的默认登录）；文件明确说过期才拒", async () => {
    const rig = await makeTestRig();
    try {
      await mkdir(join(rig.home, ".claude"), { recursive: true });
      const setup = setupOn(rig);
      const host = { id: "mac", name: "mac", ssh: "local", claudeConfigDir: null, claudePath: null, me: null };
      assert.deepEqual(await setup.resolveLoginDir(host), { ok: true, claudeConfigDir: null });
      await writeFile(join(rig.home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: Date.now() - 1000 } }), "utf8");
      const fresh = setupOn(rig);
      const refused = await fresh.resolveLoginDir(host);
      assert.equal(refused.ok, false);
    } finally {
      await rig.cleanup();
    }
  });
});
