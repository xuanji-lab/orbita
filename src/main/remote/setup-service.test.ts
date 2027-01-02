import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fsp, { chmod, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { RETRY_DELAYS_MS } from "../atomic-write.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteChatService } from "./chat-service.ts";
import { loadRemoteConfig, parseRemoteConfig, saveRemoteConfig } from "./config.ts";
import { CloudSetupService } from "./setup-service.ts";
import { syncRemote } from "./source.ts";
import { cloudUnreachableOf, offlineReasonOf, type SshExecRequest, type SshExecResult } from "./ssh-exec.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";
import { NO_NOTES } from "./notes.ts";
import { NO_PERMISSION_BITS } from "../../shared/test-env.test-util.ts";

const SECRET = "sk-ant-oat01-THIS-MUST-NEVER-LEAVE-THE-CLOUD";

async function credentials(dir: string, oauth: Record<string, unknown>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }), "utf8");
}

const dropped: string[] = [];
const workspacesDropped: string[] = [];

interface Rig {
  rig: TestRig;
  configPath: string;
  syncs: () => number;
  setup: CloudSetupService;
}

async function makeRig(): Promise<Rig> {
  const rig = await makeTestRig();
  const configPath = join(rig.root, "config", "remote.json");
  let syncs = 0;
  const setup = new CloudSetupService({
    configPath,
    exec: rig.exec,
    requestSidebarSync: () => {
      syncs += 1;
    },
    onComputerRemoved: (id) => dropped.push(id),
    onWorkspaceRemoved: (id, dir) => workspacesDropped.push(`${id} ${dir}`),
  });
  return { rig, configPath, syncs: () => syncs, setup };
}

/** 发话 / 登记要名字 */
async function addNamed(rig: Rig, name = "本地"): Promise<string> {
  const settings = await rig.setup.add({ name, ssh: "local", claudeConfigDir: null });
  const id = settings.computers.find((computer) => computer.name === name)?.id ?? "";
  const named = await rig.setup.setName({ computerId: id, name: "Alex" });
  assert.ok(named.ok, JSON.stringify(named));
  return id;
}

describe("互联电脑配置的增删改（原子写 remote.json）", () => {
  test("add / update / remove：写进文件、读回一致、每次都触发侧栏同步；手写的 claudePath 编辑时保留", async () => {
    const { rig, configPath, syncs, setup } = await makeRig();
    try {
      assert.deepEqual(await setup.get(), { computers: [] });
      const added = await setup.add({ name: "gpubox", ssh: "dev@100.64.0.10", claudeConfigDir: null });
      assert.equal(added.computers.length, 1);
      const id = added.computers[0]?.id ?? "";
      assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(syncs(), 1);
      if (NO_PERMISSION_BITS === false) assert.equal((await stat(configPath)).mode & 0o777, 0o600);
      // 手写一个 claudePath（契约里没有），编辑后要还在
      const raw = JSON.parse(await readFile(configPath, "utf8")) as { hosts: Record<string, unknown>[] };
      if (raw.hosts[0] !== undefined) raw.hosts[0]["claudePath"] = "/opt/claude";
      await writeFile(configPath, JSON.stringify(raw), "utf8");
      await setup.update({ id, name: "云电脑", ssh: "100.64.0.10", claudeConfigDir: "/home/dev/.claude" });
      const config = await loadRemoteConfig(configPath);
      // 改了名：旧名字记进足迹（改名前开着的会话据此跟过来）
      assert.deepEqual(config?.hosts[0], { id, name: "云电脑", ssh: "100.64.0.10", claudeConfigDir: "/home/dev/.claude", claudePath: "/opt/claude", me: null, formerNames: ["gpubox"] });
      await assert.rejects(setup.add({ name: "云电脑", ssh: "x", claudeConfigDir: null }), /already exists/);
      // 这台上有一条共享关联：移除互联电脑只丢本机的关联记录（并通知上传侧停手），互联电脑上的副本不动
      const withLink = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      withLink["links"] = [
        {
          linkId: "lk-0123456789abcdef",
          localWorkspaceId: "0a0a0a0a-0000-4000-8000-000000000001",
          computerId: id,
          cloudWorkspaceId: "ws-0123456789ab",
          cloudWorkspaceName: "game",
          ownerId: "aa".repeat(16),
          linkedAt: 1,
        },
      ];
      await writeFile(configPath, JSON.stringify(withLink), "utf8");
      assert.equal((await loadRemoteConfig(configPath))?.links.length, 1);
      const removed = await setup.remove(id);
      assert.deepEqual(removed.computers, []);
      assert.deepEqual((await loadRemoteConfig(configPath))?.links, []);
      assert.deepEqual(dropped, [id]);
      assert.equal(syncs(), 3);
      assert.deepEqual((await readdir(join(rig.root, "config"))).filter((name) => name.endsWith(".tmp")), []);
    } finally {
      await rig.cleanup();
    }
  });

  test("并发两次 add 不互相覆盖（写串行）", async () => {
    const { rig, setup } = await makeRig();
    try {
      await Promise.all([
        setup.add({ name: "a", ssh: "a", claudeConfigDir: null }),
        setup.add({ name: "b", ssh: "b", claudeConfigDir: null }),
      ]);
      assert.deepEqual((await setup.get()).computers.map((computer) => computer.name).sort(), ["a", "b"]);
    } finally {
      await rig.cleanup();
    }
  });

  test("remote.json 解析与设置页用同一条 ssh 目标校验（isSshTarget）", () => {
    const warn = (): void => undefined;
    const parse = (ssh: string): number => parseRemoteConfig({ hosts: [{ id: "x", name: "x", ssh }] }, warn).hosts.length;
    assert.equal(parse("dev@100.64.0.10"), 1);
    assert.equal(parse("-oProxyCommand=x"), 0);
    assert.equal(parse("a@b@c"), 0);
    assert.equal(parse("host;rm"), 0);
  });

  test("saveRemoteConfig 拒绝写一条读回来会被丢掉的主机", async () => {
    const { rig, configPath } = await makeRig();
    try {
      await assert.rejects(
        saveRemoteConfig(configPath, { hosts: [{ id: "x", name: "x", ssh: "bad host", claudeConfigDir: null, claudePath: null, me: null }], links: [] }),
        /would not parse back/,
      );
    } finally {
      await rig.cleanup();
    }
  });
});

describe("连不上的细分原因码（设置页）与侧栏原因码互不串", () => {
  test("no-key / host-key / host-key-changed / not-found / refused / timeout / unknown", () => {
    const of = (stderr: string, timedOut = false): string => cloudUnreachableOf({ stderr, timedOut, spawnError: null });
    assert.equal(of("dev@100.64.0.10: Permission denied (publickey)."), "no-key");
    assert.equal(of("Host key verification failed."), "host-key");
    assert.equal(of("No ED25519 host key is known for gpubox and you have requested strict checking.\nHost key verification failed."), "host-key");
    // 变了：哪怕后面也跟着 Host key verification failed，也不能当成第一次连（第一次连会给一键确认）
    assert.equal(of("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed."), "host-key-changed");
    assert.equal(of("Host key for gpubox has changed and you have requested strict checking.\nHost key verification failed."), "host-key-changed");
    assert.equal(of("ssh: Could not resolve hostname trx5O: nodename nor servname provided, or not known"), "not-found");
    assert.equal(of("ssh: connect to host x port 22: Connection refused"), "refused");
    assert.equal(of("ssh: connect to host x port 22: Operation timed out"), "timeout");
    assert.equal(of("", true), "timeout");
    assert.equal(of("kex_exchange_identification: read: Connection reset by peer"), "unknown");
    // 侧栏那套不变：密钥问题仍是 auth，解析不了仍是 unknown
    assert.equal(offlineReasonOf({ stderr: "Permission denied (publickey).", timedOut: false, spawnError: null }), "auth");
    assert.equal(offlineReasonOf({ stderr: "Host key verification failed.", timedOut: false, spawnError: null }), "auth");
    assert.equal(offlineReasonOf({ stderr: "Could not resolve hostname x", timedOut: false, spawnError: null }), "unknown");
  });
});

describe("探测（测试连接）", () => {
  test("身份、家目录、claude 路径（只看可执行，不运行）、登录目录候选与自动选择；令牌绝不回传", { skip: POSIX_ONLY }, async () => {
    const { rig, setup } = await makeRig();
    try {
      const home = rig.home;
      // claude：一个一旦被运行就留下痕迹的假程序
      await mkdir(join(home, ".local", "bin"), { recursive: true });
      const claude = join(home, ".local", "bin", "claude");
      await writeFile(claude, `#!/bin/sh\ntouch "${join(rig.root, "CLAUDE-WAS-RUN")}"\n`, "utf8");
      await chmod(claude, 0o755);
      // 系统级登录：被清空过的
      await credentials(join(home, ".claude"), { accessToken: "", refreshToken: "", expiresAt: 0 });
      // Orca 的两个 profile：一个只有过期的访问令牌，一个有刷新令牌
      await credentials(join(home, ".config", "orca", "claude-profiles", "aaa", "home"), { accessToken: SECRET, expiresAt: Date.now() - 1000 });
      await credentials(join(home, ".config", "orca", "claude-profiles", "bbb", "home"), { accessToken: SECRET, refreshToken: SECRET, expiresAt: Date.now() - 1000 });
      const draft = await setup.probe({ draft: { name: "x", ssh: "local", claudeConfigDir: null } });
      assert.ok(draft.reachable);
      assert.ok(!JSON.stringify(draft).includes(SECRET), "令牌内容出现在探测结果里");
      assert.equal(draft.home, home);
      assert.equal(draft.claudePath, claude);
      assert.equal(draft.python3, true);
      // 系统由助手在「互联电脑」（这里就是跑测试的这台）上自己判断
      assert.equal(draft.os, process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : draft.os);
      assert.equal(draft.me, null); // 草稿（还没保存）不带身份：没起名
      assert.deepEqual(draft.people, []);
      const profileB = join(home, ".config", "orca", "claude-profiles", "bbb", "home");
      // usable → unknown（清空过的 ~/.claude：令牌空了，看不出）→ expired（只有过期的访问令牌）
      assert.deepEqual(draft.loginDirs.map((entry) => [entry.dir, entry.state]), [
        [profileB, "usable"],
        [join(home, ".claude"), "unknown"],
        [join(home, ".config", "orca", "claude-profiles", "aaa", "home"), "expired"],
      ]);
      assert.equal(draft.loginDirs[1]?.expiresAt, null); // 清空过的文件 expiresAt 是 0：当「看不出」
      assert.equal(draft.loginDir?.dir, profileB);
      await assert.rejects(stat(join(rig.root, "CLAUDE-WAS-RUN")), "探测运行了 claude");
    } finally {
      await rig.cleanup();
    }
  });

  test("会话保留天数：读 Orbita 用的那个登录目录的 settings.json（只读）；缺省 = default，读不懂 = unknown", { skip: POSIX_ONLY }, async () => {
    const { rig, setup } = await makeRig();
    try {
      const home = rig.home;
      const claudeDir = join(home, ".claude");
      await mkdir(claudeDir, { recursive: true });
      const settings = join(claudeDir, "settings.json");
      const probeDays = async (claudeConfigDir: string | null = null): Promise<unknown> => {
        const probe = await setup.probe({ draft: { name: "x", ssh: "local", claudeConfigDir } });
        assert.ok(probe.reachable);
        return probe.retention === undefined ? undefined : [probe.retention.dir, probe.retention.days];
      };
      // 自动、没有可用登录：回落到 ~/.claude
      assert.deepEqual(await probeDays(), [claudeDir, "default"]); // 文件不在
      const cases: [string, unknown][] = [
        ["{}", "default"],
        [JSON.stringify({ theme: "dark" }), "default"],
        [JSON.stringify({ cleanupPeriodDays: 90, theme: "dark" }), 90],
        [JSON.stringify({ cleanupPeriodDays: 3650 }), 3650],
        ["{not json", "unknown"],
        ["", "unknown"],
        ["[]", "unknown"],
        ["30", "unknown"],
        [JSON.stringify({ cleanupPeriodDays: 0 }), "unknown"],
        [JSON.stringify({ cleanupPeriodDays: -5 }), "unknown"],
        [JSON.stringify({ cleanupPeriodDays: 1.5 }), "unknown"],
        [JSON.stringify({ cleanupPeriodDays: "30" }), "unknown"],
        [JSON.stringify({ cleanupPeriodDays: true }), "unknown"],
        [JSON.stringify({ cleanupPeriodDays: null }), "unknown"],
      ];
      for (const [content, expected] of cases) {
        await writeFile(settings, content, "utf8");
        assert.deepEqual(await probeDays(), [claudeDir, expected], content);
      }
      // 读不了（权限）与「settings.json 是个目录」：unknown
      await writeFile(settings, JSON.stringify({ cleanupPeriodDays: 90 }), "utf8");
      await chmod(settings, 0o000);
      if (process.getuid?.() !== 0) assert.deepEqual(await probeDays(), [claudeDir, "unknown"]);
      await chmod(settings, 0o600);
      const custom = join(rig.root, "custom-login");
      await mkdir(custom, { recursive: true });
      await writeFile(join(custom, "settings.json"), JSON.stringify({ cleanupPeriodDays: 7 }), "utf8");
      assert.deepEqual(await probeDays(custom), [custom, 7]);
      const profile = join(home, ".config", "orca", "claude-profiles", "p1", "home");
      await credentials(profile, { accessToken: SECRET, refreshToken: SECRET, expiresAt: Date.now() - 1000 });
      assert.deepEqual(await probeDays(), [profile, "default"]);
      await mkdir(join(profile, "settings.json"));
      assert.deepEqual(await probeDays(), [profile, "unknown"]);
      // 只读：探测没改任何一个 settings.json
      assert.equal(await readFile(settings, "utf8"), JSON.stringify({ cleanupPeriodDays: 90 }));
    } finally {
      await rig.cleanup();
    }
  });

  test("登录三态（真助手）：没文件 / 读不懂 / 没有 claudeAiOauth = unknown，访问令牌过期且无刷新令牌 = expired；自动选 usable → unknown，expired 不选", { skip: POSIX_ONLY }, async () => {
    const { rig, setup } = await makeRig();
    try {
      const home = rig.home;
      const profile = (name: string): string => join(home, ".config", "orca", "claude-profiles", name, "home");
      const probeDirs = async (): Promise<{ dirs: [string, string, number | null][]; chosen: string | null }> => {
        const probe = await setup.probe({ draft: { name: "x", ssh: "local", claudeConfigDir: null } });
        assert.ok(probe.reachable);
        assert.ok(!JSON.stringify(probe).includes(SECRET), "令牌内容出现在探测结果里");
        return { dirs: probe.loginDirs.map((entry) => [entry.dir, entry.state, entry.expiresAt]), chosen: probe.loginDir?.dir ?? null };
      };
      assert.deepEqual(await probeDirs(), { dirs: [], chosen: null });
      // ~/.claude 在、没有凭据文件（macOS 钥匙串 / API key 的样子）：unknown，自动选它
      await mkdir(join(home, ".claude"), { recursive: true });
      assert.deepEqual(await probeDirs(), { dirs: [[join(home, ".claude"), "unknown", null]], chosen: join(home, ".claude") });
      // 过期的 profile 不抢在 unknown 前面
      const past = Date.now() - 60_000;
      await credentials(profile("a-expired"), { accessToken: SECRET, expiresAt: past });
      // 读不懂的、顶层没有 claudeAiOauth 的、只有访问令牌却没写到期的：都看不出
      await mkdir(profile("b-garbled"), { recursive: true });
      await writeFile(join(profile("b-garbled"), ".credentials.json"), "{not json", "utf8");
      await mkdir(profile("c-other"), { recursive: true });
      await writeFile(join(profile("c-other"), ".credentials.json"), JSON.stringify({ somethingElse: { accessToken: SECRET } }), "utf8");
      await credentials(profile("d-nodate"), { accessToken: SECRET });
      const got = await probeDirs();
      assert.deepEqual(got.dirs, [
        [join(home, ".claude"), "unknown", null], // unknown 里 ~/.claude 在前（不设 CLAUDE_CONFIG_DIR 的 claude 用它）
        [profile("b-garbled"), "unknown", null],
        [profile("c-other"), "unknown", null],
        [profile("d-nodate"), "unknown", null],
        [profile("a-expired"), "expired", past],
      ]);
      assert.equal(got.chosen, join(home, ".claude"));
      await credentials(profile("e-good"), { accessToken: SECRET, expiresAt: Date.now() + 3_600_000 });
      const withGood = await probeDirs();
      assert.equal(withGood.dirs[0]?.[0], profile("e-good"));
      assert.equal(withGood.dirs[0]?.[1], "usable");
      assert.equal(withGood.chosen, profile("e-good"));
    } finally {
      await rig.cleanup();
    }
  });

  test("旧版助手（两态 usable）的回答照样解析：usable=false 带到期时刻 = expired，不带 = unknown（可选）", async () => {
    const dirs = [
      { dir: "/home/dev/.config/orca/claude-profiles/p/home", usable: false, expiresAt: 1_000 },
      { dir: "/home/dev/.claude", usable: false, expiresAt: null },
    ];
    const setup = new CloudSetupService({
      configPath: "/nonexistent/remote.json",
      exec: (request: SshExecRequest): Promise<SshExecResult> => {
        if (request.command.startsWith("python3 ")) {
          const reply = { ok: true, data: { home: "/home/dev", claudePath: null, python3: true, people: [], me: null, loginDirs: dirs } };
          return Promise.resolve({ code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: "", timedOut: false, spawnError: null });
        }
        const stdout = request.command.includes("printf 'home:") ? "home:/home/dev\npy3:yes\n" : "";
        return Promise.resolve({ code: 0, stdout, stderr: "", timedOut: false, spawnError: null });
      },
      requestSidebarSync: () => undefined,
    });
    const probe = await setup.probe({ draft: { name: "x", ssh: "x", claudeConfigDir: null } });
    assert.ok(probe.reachable, JSON.stringify(probe));
    assert.deepEqual(
      probe.loginDirs.map((entry) => [entry.dir, entry.state]),
      [
        ["/home/dev/.config/orca/claude-profiles/p/home", "expired"],
        ["/home/dev/.claude", "unknown"],
      ],
    );
    assert.equal(probe.loginDir?.dir, "/home/dev/.claude");
    // 旧助手不回系统：unknown
    assert.equal(probe.os, "unknown");
    // 旧格式里的 usable=true 照旧可用
    dirs.splice(0, dirs.length, { dir: "/home/dev/.claude", usable: true, expiresAt: null });
    const fresh = await setup.probe({ draft: { name: "x", ssh: "x", claudeConfigDir: null } });
    assert.ok(fresh.reachable);
    assert.equal(fresh.loginDir?.state, "usable");
  });

  test("旧版助手不回保留天数：探测照样成功，没有 retention", async () => {
    const answers = [
      { code: 0, stdout: "home:/home/dev\npy3:yes\n", stderr: "", timedOut: false, spawnError: null },
    ];
    let calls = 0;
    const setup = new CloudSetupService({
      configPath: "/nonexistent/remote.json",
      exec: (request: SshExecRequest): Promise<SshExecResult> => {
        calls += 1;
        const fixed = answers[0];
        if (calls === 1 && fixed !== undefined) return Promise.resolve(fixed);
        // 助手：已就位（版本对得上）与 probe 的回答都走这里；probe 回旧格式（loginDirs 里没有 retention）
        if (request.command.startsWith("python3 ")) {
          const reply = { ok: true, data: { home: "/home/dev", claudePath: null, python3: true, people: [], me: null, loginDirs: [{ dir: "/home/dev/.claude", usable: true, expiresAt: null }] } };
          return Promise.resolve({ code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: "", timedOut: false, spawnError: null });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null });
      },
      requestSidebarSync: () => undefined,
    });
    const probe = await setup.probe({ draft: { name: "x", ssh: "x", claudeConfigDir: null } });
    assert.ok(probe.reachable, JSON.stringify(probe));
    assert.equal(probe.retention, undefined);
    assert.equal(probe.loginDir?.dir, "/home/dev/.claude");
  });

  test("连不上：回细分原因码与原话", async () => {
    const setup = new CloudSetupService({
      configPath: "/nonexistent/remote.json",
      exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "dev@x: Permission denied (publickey).", timedOut: false, spawnError: null }),
      requestSidebarSync: () => undefined,
    });
    const probe = await setup.probe({ draft: { name: "x", ssh: "x", claudeConfigDir: null } });
    assert.deepEqual(probe, { reachable: false, reason: "no-key", detail: "dev@x: Permission denied (publickey)." });
  });
});

describe("设置页的探测在慢线路上多等、超时再试；发话前的探测不变", () => {
  const BANNER = "Connection timed out during banner exchange\nConnection to 192.0.2.7 port 22 timed out";
  /** 第 n 次 ssh（从 1 数）回 failing 里给的；其余照一台好好的互联电脑答 */
  function recording(failing: ReadonlyMap<number, SshExecResult>) {
    const requests: SshExecRequest[] = [];
    const exec = (request: SshExecRequest): Promise<SshExecResult> => {
      requests.push(request);
      const fixed = failing.get(requests.length);
      if (fixed !== undefined) return Promise.resolve(fixed);
      if (request.command.startsWith("python3 ")) {
        const reply = { ok: true, data: { home: "/home/dev", claudePath: null, python3: true, people: [], me: null, loginDirs: [] } };
        return Promise.resolve({ code: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: "", timedOut: false, spawnError: null });
      }
      const stdout = request.command.includes("printf 'home:") ? "home:/home/dev\npy3:yes\n" : "";
      return Promise.resolve({ code: 0, stdout, stderr: "", timedOut: false, spawnError: null });
    };
    return { exec, requests };
  }
  const timedOut: SshExecResult = { code: 255, stdout: "", stderr: BANNER, timedOut: false, spawnError: null };
  const host = { id: "slow", name: "slow", ssh: "dev@slow", claudeConfigDir: null, claudePath: null, me: null };

  test("探测：第一次超时，自动再试一次就通了；每条 ssh 都是 15 秒连接", async () => {
    const { exec, requests } = recording(new Map([[1, timedOut]]));
    const setup = new CloudSetupService({ configPath: "/nonexistent/remote.json", exec, requestSidebarSync: () => undefined });
    const probe = await setup.probe({ draft: { name: "x", ssh: "dev@slow", claudeConfigDir: null } });
    assert.ok(probe.reachable, JSON.stringify(probe));
    assert.equal(requests.filter((request) => request.command.includes("printf 'home:")).length, 2);
    assert.ok(requests.every((request) => request.connectTimeoutS === 15));
    assert.equal(requests[0]?.timeoutMs, 27_000);
  });

  test("探测：两次都超时就回 timeout 与 ssh 的原话", async () => {
    const { exec } = recording(new Map([[1, timedOut], [2, timedOut]]));
    const setup = new CloudSetupService({ configPath: "/nonexistent/remote.json", exec, requestSidebarSync: () => undefined });
    const probe = await setup.probe({ draft: { name: "x", ssh: "dev@slow", claudeConfigDir: null } });
    assert.deepEqual(probe, { reachable: false, reason: "timeout", detail: BANNER });
  });

  test("打开页面时自己测的那一次（automatic）：照旧 8 秒连接（不给 connectTimeoutS）、20 秒看门狗、超时不重试", async () => {
    const { exec, requests } = recording(new Map([[1, timedOut]]));
    const setup = new CloudSetupService({ configPath: "/nonexistent/remote.json", exec, requestSidebarSync: () => undefined });
    const probe = await setup.probe({ draft: { name: "x", ssh: "dev@slow", claudeConfigDir: null }, automatic: true });
    assert.deepEqual(probe, { reachable: false, reason: "timeout", detail: BANNER });
    assert.deepEqual(
      requests.map((request) => [request.timeoutMs, request.connectTimeoutS]),
      [[20_000, undefined]],
    );
  });

  test("automatic: false 与不给一样：人手点的，超时再试一次", async () => {
    const { exec, requests } = recording(new Map([[1, timedOut]]));
    const setup = new CloudSetupService({ configPath: "/nonexistent/remote.json", exec, requestSidebarSync: () => undefined });
    const probe = await setup.probe({ draft: { name: "x", ssh: "dev@slow", claudeConfigDir: null }, automatic: false });
    assert.ok(probe.reachable, JSON.stringify(probe));
    assert.ok(requests.every((request) => request.connectTimeoutS === 15));
  });

  test("发话前探登录目录（后台）：8 秒连接（不给 connectTimeoutS）、20 秒看门狗、超时不重试", async () => {
    const { exec, requests } = recording(new Map([[1, timedOut]]));
    const setup = new CloudSetupService({ configPath: "/nonexistent/remote.json", exec, requestSidebarSync: () => undefined });
    const login = await setup.resolveLoginDir(host);
    assert.equal(login.ok ? "ok" : login.failure, "offline");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.connectTimeoutS, undefined);
    assert.equal(requests[0]?.timeoutMs, 20_000);
    // 通了的时候，助手的两条也照旧（15 / 30 秒、不给 connectTimeoutS）
    const ok = recording(new Map());
    const fresh = new CloudSetupService({ configPath: "/nonexistent/remote.json", exec: ok.exec, requestSidebarSync: () => undefined });
    assert.ok((await fresh.resolveLoginDir(host)).ok);
    assert.deepEqual(
      ok.requests.map((request) => [request.timeoutMs, request.connectTimeoutS]),
      [
        [20_000, undefined],
        [15_000, undefined],
        [30_000, undefined],
      ],
    );
  });
});

describe("自动登录目录与发话", { skip: POSIX_ONLY }, () => {
  async function chatRig(rig: Rig, login: "ok" | "expired" | "no-file"): Promise<{ chat: RemoteChatService; workDir: string; host: string }> {
    const workDir = join(rig.rig.home, "proj");
    await mkdir(workDir, { recursive: true });
    const id = await addNamed(rig);
    assert.ok((await rig.setup.addWorkspace({ computerId: id, dir: workDir, name: "ddpm" })).ok);
    if (login === "ok") await credentials(join(rig.rig.home, ".config", "orca", "claude-profiles", "p", "home"), { refreshToken: SECRET });
    // 明确过期：只有访问令牌，已过到期时刻
    else if (login === "expired") await credentials(join(rig.rig.home, ".claude"), { accessToken: SECRET, expiresAt: Date.now() - 60_000 });
    // 看不出：~/.claude 在，没有凭据文件（登录在钥匙串 / 环境变量里的样子）
    else await mkdir(join(rig.rig.home, ".claude"), { recursive: true });
    await mkdir(join(rig.rig.home, ".local", "bin"), { recursive: true });
    const claude = join(rig.rig.home, ".local", "bin", "claude");
    await writeFile(claude, `#!/bin/sh\ncat > /dev/null\necho "$CLAUDE_CONFIG_DIR" > "${join(rig.rig.root, "config-dir.txt")}"\n`, "utf8");
    await chmod(claude, 0o755);
    const snapshot: RemoteSnapshot = {
      workspaces: [{ id: "ws-000000000001", host: "本地", dir: workDir, name: "ddpm", me: null, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: NO_NOTES }],
    };
    const chat = new RemoteChatService({
      exec: rig.rig.exec,
      loadConfig: () => loadRemoteConfig(rig.configPath),
      getSnapshot: () => snapshot,
      requestSidebarSync: () => undefined,
      resolveLoginDir: (host) => rig.setup.resolveLoginDir(host),
    });
    return { chat, workDir, host: "本地" };
  }

  test("候选全是明确过期的：发话直接失败（no-login），不起回合", async () => {
    const rig = await makeRig();
    try {
      const { chat, workDir, host } = await chatRig(rig, "expired");
      const sent = await chat.send({ host, dir: workDir, sessionId: "aaaaaaaa-5555-4555-8555-aaaaaaaaaaaa", isNew: true, text: "你好" });
      assert.ok(!sent.started && "failure" in sent && sent.failure === "no-login", JSON.stringify(sent));
      await assert.rejects(stat(join(rig.rig.root, "config-dir.txt")), "不该起回合");
      await assert.rejects(stat(join(rig.rig.home, ".orbita-shared", "ledger.jsonl")), "不该记账");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("自动：用探测选出的登录目录起回合；探测按主机缓存，第二次发话不再探测", async () => {
    const rig = await makeRig();
    try {
      const { chat, workDir, host } = await chatRig(rig, "ok");
      const sid = "bbbbbbbb-5555-4555-8555-bbbbbbbbbbbb";
      const sent = await chat.send({ host, dir: workDir, sessionId: sid, isNew: true, text: "你好" });
      assert.ok(sent.started, JSON.stringify(sent));
      const deadline = Date.now() + 5000;
      let configDir = "";
      while (Date.now() < deadline) {
        configDir = await readFile(join(rig.rig.root, "config-dir.txt"), "utf8").catch(() => "");
        if (configDir !== "") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(configDir.trim(), join(rig.rig.home, ".config", "orca", "claude-profiles", "p", "home"));
      const before = rig.rig.calls();
      const computer = (await loadRemoteConfig(rig.configPath))?.hosts[0];
      assert.ok(computer !== undefined);
      const again = await rig.setup.resolveLoginDir(computer);
      assert.ok(again.ok);
      assert.equal(rig.rig.calls(), before, "第二次没有再探测");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("看不出登录（互联电脑上没有凭据文件）：照样起回合，不设 CLAUDE_CONFIG_DIR", async () => {
    const rig = await makeRig();
    try {
      const { chat, workDir, host } = await chatRig(rig, "no-file");
      const sent = await chat.send({ host, dir: workDir, sessionId: "cccccccc-5555-4555-8555-cccccccccccc", isNew: true, text: "你好" });
      assert.ok(sent.started, JSON.stringify(sent));
      const deadline = Date.now() + 5000;
      let written: string | null = null;
      while (Date.now() < deadline) {
        written = await readFile(join(rig.rig.root, "config-dir.txt"), "utf8").catch(() => null);
        if (written !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(written?.trim(), "", "用的是 claude 的默认登录（没设 CLAUDE_CONFIG_DIR）");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("一个登录目录候选都没有（连 ~/.claude 都不在）：不拒，用 claude 的默认登录", async () => {
    const rig = await makeRig();
    try {
      await rig.setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const computer = (await loadRemoteConfig(rig.configPath))?.hosts[0];
      assert.ok(computer !== undefined);
      assert.deepEqual(await rig.setup.resolveLoginDir(computer), { ok: true, claudeConfigDir: null });
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("自动选到互联电脑默认的 ~/.claude 时不设 CLAUDE_CONFIG_DIR", async () => {
    const rig = await makeRig();
    try {
      await credentials(join(rig.rig.home, ".claude"), { refreshToken: SECRET });
      await rig.setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const computer = (await loadRemoteConfig(rig.configPath))?.hosts[0];
      assert.ok(computer !== undefined);
      assert.deepEqual(await rig.setup.resolveLoginDir(computer), { ok: true, claudeConfigDir: null });
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("共享工作区：列目录 / 登记 / 移除", { skip: POSIX_ONLY }, () => {
  test("列目录起点是家目录、带已登记标记；没权限 / 不存在分开报；登记重复 duplicate、目录不在 missing；按目录移除", async () => {
    const { rig, setup, syncs } = await makeRig();
    try {
      const settings = await setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = settings.computers[0]?.id ?? "";
      await mkdir(join(rig.home, "proj-a"), { recursive: true });
      // 没起名：登记不了（主进程就拦，不发 ssh）
      const nameless = await setup.addWorkspace({ computerId: id, dir: join(rig.home, "proj-a"), name: "A" });
      assert.ok(!nameless.ok && nameless.failure === "no-name");
      assert.ok((await setup.setName({ computerId: id, name: "Alex" })).ok);
      await mkdir(join(rig.home, "proj-b"), { recursive: true });
      await mkdir(join(rig.home, ".hidden"), { recursive: true });
      const added = await setup.addWorkspace({ computerId: id, dir: join(rig.home, "proj-a"), name: "A" });
      assert.deepEqual(added, { ok: true });
      const listing = await setup.listDirs({ computerId: id, path: null });
      assert.ok(listing.ok);
      assert.equal(await realpath(listing.path), await realpath(rig.home));
      // （macOS 上本机进程可能在临时 HOME 里建 Library，只看自己建的）
      assert.deepEqual(listing.dirs.filter((entry) => entry.name.startsWith("proj")), [
        { name: "proj-a", registered: true },
        { name: "proj-b", registered: false },
      ]);
      const locked = join(rig.home, "locked");
      await mkdir(locked);
      await chmod(locked, 0o000);
      const denied = await setup.listDirs({ computerId: id, path: locked });
      await chmod(locked, 0o700);
      assert.ok(!denied.ok && denied.failure === "permission", JSON.stringify(denied));
      const gone = await setup.listDirs({ computerId: id, path: join(rig.home, "nope") });
      assert.ok(!gone.ok && gone.failure === "missing");
      const dup = await setup.addWorkspace({ computerId: id, dir: join(rig.home, "proj-a"), name: "A2" });
      assert.ok(!dup.ok && dup.failure === "duplicate");
      const missing = await setup.addWorkspace({ computerId: id, dir: join(rig.home, "nope"), name: "N" });
      assert.ok(!missing.ok && missing.failure === "missing");
      const syncsBefore = syncs();
      workspacesDropped.length = 0;
      assert.deepEqual(await setup.removeWorkspace({ host: "本地", dir: join(rig.home, "proj-a") }), { ok: true });
      assert.equal(syncs(), syncsBefore + 1);
      assert.deepEqual(workspacesDropped, [`${id} ${join(rig.home, "proj-a")}`], "本机缓存被告知（按互联电脑 id + 目录删它下面的）");
      const again = await setup.removeWorkspace({ host: "本地", dir: join(rig.home, "proj-a") });
      assert.ok(!again.ok && again.failure === "not-found");
      assert.equal(workspacesDropped.length, 1, "没移成的不通知");
      assert.ok((await stat(join(rig.home, "proj-a"))).isDirectory());
      const noHost = await setup.removeWorkspace({ host: "不存在", dir: "/x" });
      assert.ok(!noHost.ok && noHost.failure === "not-found");
    } finally {
      await rig.cleanup();
    }
  });
});

describe("共享工作区：家目录是顶；新建文件夹一步登记", { skip: POSIX_ONLY }, () => {
  test("列目录带回 home；选工作区时家目录外面列不了，附加时照列；登记不了（outside-home）；新建文件夹建好登记，同名已有回 exists", async () => {
    const { rig, setup, syncs } = await makeRig();
    try {
      const settings = await setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = settings.computers[0]?.id ?? "";
      assert.ok((await setup.setName({ computerId: id, name: "Alex" })).ok);
      const top = await setup.listDirs({ computerId: id, path: null, purpose: "workspace" });
      assert.ok(top.ok && top.home === top.path, JSON.stringify(top));
      const outside = join(rig.root, "outside");
      await mkdir(outside, { recursive: true });
      const refusedList = await setup.listDirs({ computerId: id, path: outside, purpose: "workspace" });
      assert.ok(!refusedList.ok && refusedList.failure === "outside-home", JSON.stringify(refusedList));
      const attachList = await setup.listDirs({ computerId: id, path: outside, purpose: "attach" });
      assert.ok(attachList.ok, JSON.stringify(attachList));
      const olderList = await setup.listDirs({ computerId: id, path: outside });
      assert.ok(olderList.ok, "不给 purpose 按附加列");
      const refusedAdd = await setup.addWorkspace({ computerId: id, dir: outside, name: "外面" });
      assert.ok(!refusedAdd.ok && refusedAdd.failure === "outside-home", JSON.stringify(refusedAdd));

      const before = syncs();
      const created = await setup.addWorkspace({ computerId: id, dir: join(rig.home, "新实验"), name: "新实验", create: true });
      assert.deepEqual(created, { ok: true });
      assert.equal(syncs(), before + 1);
      assert.ok((await stat(join(rig.home, "新实验"))).isDirectory());
      const exists = await setup.addWorkspace({ computerId: id, dir: join(rig.home, "新实验"), name: "新实验", create: true });
      assert.ok(!exists.ok && exists.failure === "exists", JSON.stringify(exists));
    } finally {
      await rig.cleanup();
    }
  });
});

/** 按 ssh 目标分给不同的测试台：两台「互联电脑」各有各的 HOME（各有各的名册） */
function routeExec(routes: Record<string, TestRig>): (request: SshExecRequest) => Promise<SshExecResult> {
  return (request) => {
    const rig = routes[request.target];
    if (rig === undefined) return Promise.resolve({ code: 255, stdout: "", stderr: `ssh: Could not resolve hostname ${request.target}`, timedOut: false, spawnError: null });
    return rig.exec(request);
  };
}

describe("交接挑引擎时按名字探那台（probeByName）", { skip: POSIX_ONLY }, () => {
  test("按名字找到那台、探一次，新鲜的结果直接用不再连；没有这台是 null", async () => {
    const rig = await makeRig();
    try {
      await rig.setup.add({ name: "团队电脑", ssh: "local", claudeConfigDir: null });
      const first = await rig.setup.probeByName("团队电脑");
      assert.ok(first?.reachable === true && first.python3, JSON.stringify(first));
      const calls = rig.rig.calls();
      const again = await rig.setup.probeByName("团队电脑");
      assert.deepEqual(again, first);
      assert.equal(rig.rig.calls(), calls);
      assert.equal(await rig.setup.probeByName("不存在"), null);
      assert.equal(rig.rig.calls(), calls);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("我在每台互联电脑上的名字（起名 / 改名 / 认领）", { skip: POSIX_ONLY }, () => {
  test("第一次连上：没有身份；起名后本机记下随机 id 与名字，名册里有我；两台互联电脑各起各的名、id 互不相干", async () => {
    const boxA = await makeTestRig();
    const boxB = await makeTestRig();
    const root = await makeTestRig();
    try {
      const configPath = join(root.root, "remote.json");
      const setup = new CloudSetupService({ configPath, exec: routeExec({ "box-a": boxA, "box-b": boxB }), requestSidebarSync: () => undefined });
      await setup.add({ name: "A", ssh: "box-a", claudeConfigDir: null });
      const settings = await setup.add({ name: "B", ssh: "box-b", claudeConfigDir: null });
      const [a, b] = settings.computers;
      assert.ok(a !== undefined && b !== undefined);
      assert.equal(a.me, null);
      const before = await setup.probe({ id: a.id });
      assert.ok(before.reachable);
      assert.equal(before.me, null);
      const namedA = await setup.setName({ computerId: a.id, name: "  Alex Lin " });
      assert.ok(namedA.ok, JSON.stringify(namedA));
      const meA = namedA.settings.computers.find((c) => c.id === a.id)?.me;
      assert.equal(meA?.name, "Alex Lin");
      assert.match(meA?.id ?? "", /^[0-9a-f]{32}$/); // 随机 id，不由主机名 / IP / 账号推出来
      const namedB = await setup.setName({ computerId: b.id, name: "小林" });
      assert.ok(namedB.ok);
      const meB = namedB.settings.computers.find((c) => c.id === b.id)?.me;
      assert.equal(meB?.name, "小林");
      assert.notEqual(meB?.id, meA?.id);
      const config = await loadRemoteConfig(configPath);
      assert.deepEqual(config?.hosts.map((h) => h.me), [meA, meB]);
      const probeA = await setup.probe({ id: a.id });
      const probeB = await setup.probe({ id: b.id });
      assert.ok(probeA.reachable && probeB.reachable);
      assert.deepEqual(probeA.me, meA);
      assert.deepEqual(probeA.people.map(({ id, name }) => ({ id, name })), [meA]);
      assert.deepEqual(probeB.people.map(({ id, name }) => ({ id, name })), [meB]);
    } finally {
      await boxA.cleanup();
      await boxB.cleanup();
      await root.cleanup();
    }
  });

  test("名字被占：回 taken，本机不记任何身份；改名沿用同一个 id，名册与本机一起换名", async () => {
    const rig = await makeRig();
    try {
      await nameOnRig(rig.rig, testPersonId("b"), "Sam Lee");
      const settings = await rig.setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = settings.computers[0]?.id ?? "";
      const taken = await rig.setup.setName({ computerId: id, name: " SAM LEE" });
      assert.ok(!taken.ok && taken.failure === "taken", JSON.stringify(taken));
      assert.equal((await rig.setup.get()).computers[0]?.me, null);
      const named = await rig.setup.setName({ computerId: id, name: "Alex" });
      assert.ok(named.ok);
      const me = named.settings.computers[0]?.me;
      const renamed = await rig.setup.setName({ computerId: id, name: "Alexander" });
      assert.ok(renamed.ok);
      assert.deepEqual(renamed.settings.computers[0]?.me, { id: me?.id, name: "Alexander" });
      const probe = await rig.setup.probe({ id });
      assert.ok(probe.reachable);
      assert.deepEqual(
        probe.people.map((p) => p.name),
        ["Alexander", "Sam Lee"],
      );
      const clash = await rig.setup.setName({ computerId: id, name: "sam lee" });
      assert.ok(!clash.ok && clash.failure === "taken");
      assert.equal((await rig.setup.get()).computers[0]?.me?.name, "Alexander");
      // 空白全不算：「samlee」「Sam　Lee」也撞；改成自己名字的空格变体可以，本机记下本人写的样子
      for (const variant of ["samlee", "Sam\u3000Lee"]) {
        const spaced = await rig.setup.setName({ computerId: id, name: variant });
        assert.ok(!spaced.ok && spaced.failure === "taken", variant);
      }
      const ownVariant = await rig.setup.setName({ computerId: id, name: "Alex ander" });
      assert.ok(ownVariant.ok, JSON.stringify(ownVariant));
      assert.equal(ownVariant.settings.computers[0]?.me?.name, "Alex ander");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("第二台设备认领「这是我」：用同一个 id，两台设备的会话都归我；认领不存在的 → not-found", async () => {
    const deviceA = await makeRig();
    try {
      const computerA = await addNamed(deviceA);
      const meA = (await deviceA.setup.get()).computers[0]?.me;
      assert.ok(meA !== null && meA !== undefined);
      const workDir = join(deviceA.rig.home, "proj");
      await mkdir(workDir, { recursive: true });
      assert.ok((await deviceA.setup.addWorkspace({ computerId: computerA, dir: workDir, name: "ddpm" })).ok);
      const configB = join(deviceA.rig.root, "device-b", "remote.json");
      const setupB = new CloudSetupService({ configPath: configB, exec: deviceA.rig.exec, requestSidebarSync: () => undefined });
      const computerB = (await setupB.add({ name: "同一台", ssh: "local", claudeConfigDir: null })).computers[0]?.id ?? "";
      const probe = await setupB.probe({ id: computerB });
      assert.ok(probe.reachable);
      assert.equal(probe.me, null);
      assert.deepEqual(probe.people.map(({ id, name }) => ({ id, name })), [meA]);
      const ghost = await setupB.adopt({ computerId: computerB, personId: testPersonId("9") });
      assert.ok(!ghost.ok && ghost.failure === "not-found");
      const adopted = await setupB.adopt({ computerId: computerB, personId: meA.id });
      assert.ok(adopted.ok, JSON.stringify(adopted));
      assert.deepEqual(adopted.settings.computers[0]?.me, meA);
      // 侧栏口径：设备 B 同步出来的「我」就是设备 A 的那个 id（A 开的会话在 B 上归进「我」）
      const configLoaded = await loadRemoteConfig(configB);
      assert.ok(configLoaded !== null);
      const snapshot = await syncRemote(deviceA.rig.exec, { config: configLoaded, now: Date.now(), previous: null });
      assert.equal(snapshot.workspaces[0]?.me, meA.id);
      assert.ok((await setupB.setName({ computerId: computerB, name: "Alex from B" })).ok);
      await deviceA.setup.probe({ id: computerA });
      assert.equal((await deviceA.setup.get()).computers[0]?.me?.name, "Alex from B");
    } finally {
      await deviceA.rig.cleanup();
    }
  });

  test("认领错了人的退路：移除再添加这台互联电脑 → 回到「还没起名」，名册（含被误认领的那位）原样不动；再起自己的名字", async () => {
    const rig = await makeRig();
    try {
      await nameOnRig(rig.rig, testPersonId("b"), "Sam Lee");
      const peopleFile = join(rig.rig.home, ".orbita-shared", "people.json");
      const rosterBefore = await readFile(peopleFile, "utf8");
      const first = (await rig.setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null })).computers[0]?.id ?? "";
      const wrong = await rig.setup.adopt({ computerId: first, personId: testPersonId("b") });
      assert.ok(wrong.ok);
      assert.equal(wrong.settings.computers[0]?.me?.name, "Sam Lee");
      // 退路：移除（只改本机配置），再按同一个 SSH 目标添加回来
      await rig.setup.remove(first);
      const again = (await rig.setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null })).computers[0];
      assert.ok(again !== undefined);
      assert.equal(again.me, null);
      assert.equal((await loadRemoteConfig(rig.configPath))?.hosts[0]?.me, null);
      const probe = await rig.setup.probe({ id: again.id });
      assert.ok(probe.reachable);
      assert.equal(probe.me, null);
      assert.equal(await readFile(peopleFile, "utf8"), rosterBefore);
      const mine = await rig.setup.setName({ computerId: again.id, name: "Alex Lin" });
      assert.ok(mine.ok);
      assert.notEqual(mine.settings.computers[0]?.me?.id, testPersonId("b"));
      const after = await rig.setup.probe({ id: again.id });
      assert.ok(after.reachable);
      assert.deepEqual(
        after.people.map((p) => p.name),
        ["Alex Lin", "Sam Lee"],
      );
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("连不上：起名 / 认领回 offline，本机记着的身份原样不动，get 照常给出", async () => {
    const rig = await makeRig();
    try {
      const id = await addNamed(rig);
      const remembered = (await rig.setup.get()).computers[0]?.me;
      const offline = new CloudSetupService({
        configPath: rig.configPath,
        exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host x port 22: Operation timed out", timedOut: false, spawnError: null }),
        requestSidebarSync: () => undefined,
      });
      const renamed = await offline.setName({ computerId: id, name: "新名字" });
      assert.ok(!renamed.ok && renamed.failure === "offline");
      const adopted = await offline.adopt({ computerId: id, personId: testPersonId("b") });
      assert.ok(!adopted.ok && adopted.failure === "offline");
      const probe = await offline.probe({ id });
      assert.equal(probe.reachable, false);
      assert.deepEqual((await offline.get()).computers[0]?.me, remembered);
      assert.deepEqual((await loadRemoteConfig(rig.configPath))?.hosts[0]?.me, remembered);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

function fakeKey(seed: number): string {
  const field = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(Buffer.alloc(32, seed))]).toString("base64")}`;
}

describe("管理员与成员名单（真助手）", { skip: POSIX_ONLY }, () => {
  test("第一个起名的是管理员；名册记进本机；设上 / 去掉标记，最后一位管理员取消不了", async () => {
    const rig = await makeRig();
    const rosterPath = join(rig.rig.root, "remote-roster.json");
    const setup = new CloudSetupService({ configPath: rig.configPath, exec: rig.rig.exec, requestSidebarSync: () => undefined, rosterPath });
    try {
      const settings = await setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = settings.computers[0]?.id ?? "";
      assert.equal(settings.computers[0]?.roster, null);
      const named = await setup.setName({ computerId: id, name: "Alex" });
      assert.ok(named.ok, JSON.stringify(named));
      const me = named.settings.computers[0]?.me?.id ?? "";
      assert.deepEqual(named.settings.computers[0]?.roster?.people.map((p) => [p.name, p.manager]), [["Alex", true]]);
      const sam = testPersonId("5");
      await nameOnRig(rig.rig, sam, "Sam");
      const probe = await setup.probe({ id });
      assert.ok(probe.reachable);
      assert.deepEqual(probe.people.map((p) => [p.name, p.manager, p.mayInvite]), [["Alex", true, false], ["Sam", false, false]]);
      assert.deepEqual((await setup.get()).computers[0]?.roster?.people.map((p) => p.name), ["Alex", "Sam"]);
      const os = probe.os;
      assert.notEqual(os, "unknown");
      assert.equal((await setup.get()).computers[0]?.roster?.os, os);
      const invite = await setup.setMark({ computerId: id, personId: sam, mark: "invite", value: true });
      assert.ok(invite.ok, JSON.stringify(invite));
      assert.deepEqual(invite.settings.computers[0]?.roster?.people.map((p) => [p.name, p.mayInvite]), [["Alex", false], ["Sam", true]]);
      const promoted = await setup.setMark({ computerId: id, personId: sam, mark: "manager", value: true });
      assert.ok(promoted.ok, JSON.stringify(promoted));
      assert.deepEqual(promoted.people.filter((p) => p.manager).map((p) => p.name), ["Alex", "Sam"]);
      assert.deepEqual(promoted.settings.computers[0]?.roster?.people.filter((p) => p.manager).length, 2);
      const missing = await setup.setMark({ computerId: id, personId: testPersonId("9"), mark: "manager", value: true });
      assert.ok(!missing.ok && missing.failure === "not-found");
      const stepDown = await setup.setMark({ computerId: id, personId: me, mark: "manager", value: false });
      assert.ok(stepDown.ok);
      const stale = await setup.setMark({ computerId: id, personId: sam, mark: "manager", value: false });
      assert.ok(!stale.ok && stale.failure === "not-manager", JSON.stringify(stale));
      const staleRemove = await setup.removePerson({ computerId: id, personId: sam });
      assert.ok(!staleRemove.ok && staleRemove.failure === "not-manager", JSON.stringify(staleRemove));
      const unchanged = await setup.probe({ id });
      assert.ok(unchanged.reachable);
      assert.deepEqual(unchanged.people.map((p) => [p.name, p.manager]), [["Alex", false], ["Sam", true]]);
      const offline = new CloudSetupService({
        configPath: rig.configPath,
        exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host x port 22: Operation timed out", timedOut: false, spawnError: null }),
        requestSidebarSync: () => undefined,
        rosterPath,
      });
      assert.equal((await offline.probe({ id })).reachable, false);
      const cached = (await offline.get()).computers[0]?.roster;
      assert.deepEqual(cached?.people.map((p) => [p.name, p.manager, p.mayInvite]), [["Alex", false, false], ["Sam", true, true]]);
      // 之后设标记读到的名册不带系统：沿用探测记下的，连不上时行首照样画它的图标
      assert.equal(cached?.os, os);
      const unreachable = await offline.setMark({ computerId: id, personId: me, mark: "manager", value: true });
      assert.ok(!unreachable.ok && unreachable.failure === "offline");
      const unreachableRemove = await offline.removePerson({ computerId: id, personId: sam });
      assert.ok(!unreachableRemove.ok && unreachableRemove.failure === "offline");
      await setup.remove(id);
      assert.equal((await new CloudSetupService({ configPath: rig.configPath, exec: rig.rig.exec, requestSidebarSync: () => undefined, rosterPath }).get()).computers.length, 0);
      assert.equal(JSON.parse(await readFile(rosterPath, "utf8")).hosts[id], undefined);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("还没起名：设标记、移除一个人都回 no-name，不连互联电脑；移除自己回 self，不连互联电脑", async () => {
    const rig = await makeRig();
    try {
      const settings = await rig.setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = settings.computers[0]?.id ?? "";
      const before = rig.rig.calls();
      const result = await rig.setup.setMark({ computerId: id, personId: testPersonId("5"), mark: "manager", value: true });
      assert.ok(!result.ok && result.failure === "no-name");
      const removal = await rig.setup.removePerson({ computerId: id, personId: testPersonId("5") });
      assert.ok(!removal.ok && removal.failure === "no-name");
      assert.equal(rig.rig.calls(), before);
      const named = await rig.setup.setName({ computerId: id, name: "Alex" });
      assert.ok(named.ok);
      const afterName = rig.rig.calls();
      const self = await rig.setup.removePerson({ computerId: id, personId: named.settings.computers[0]?.me?.id ?? "" });
      assert.ok(!self.ok && self.failure === "self");
      assert.equal(rig.rig.calls(), afterName);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("起名与探测时报本机公钥，只记 authorized_keys 里有的；移除他删掉他的钥匙；他的 Orbita 下次连上丢掉旧身份、起名换新 id", async () => {
    const rig = await makeRig();
    const mine = fakeKey(1);
    const samKey = fakeKey(2);
    const notAuthorized = fakeKey(3);
    try {
      await mkdir(join(rig.rig.home, ".ssh"), { recursive: true });
      await writeFile(join(rig.rig.home, ".ssh", "authorized_keys"), `${mine} alex@laptop\n${samKey} sam@desk\n`);
      const alex = new CloudSetupService({
        configPath: rig.configPath,
        exec: rig.rig.exec,
        requestSidebarSync: () => undefined,
        localKeys: () => Promise.resolve([`${mine} alex@laptop`, notAuthorized]),
      });
      const added = await alex.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = added.computers[0]?.id ?? "";
      const named = await alex.setName({ computerId: id, name: "Alex" });
      assert.ok(named.ok);
      const roster = JSON.parse(await readFile(join(rig.rig.home, ".orbita-shared", "people.json"), "utf8")) as { people: { keys?: string[] }[] };
      assert.deepEqual(roster.people[0]?.keys, [mine]);
      // Sam 的 Orbita（另一份 remote.json，同一台互联电脑）：起名时没报钥匙（老版本），之后探测时补报
      const samConfig = join(rig.rig.root, "sam-remote.json");
      let samKeys: string[] = [];
      const samSetup = new CloudSetupService({
        configPath: samConfig,
        exec: rig.rig.exec,
        requestSidebarSync: () => undefined,
        localKeys: () => Promise.resolve(samKeys),
      });
      const samAdded = await samSetup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const samHost = samAdded.computers[0]?.id ?? "";
      const samNamed = await samSetup.setName({ computerId: samHost, name: "Sam" });
      assert.ok(samNamed.ok);
      const samId = samNamed.settings.computers[0]?.me?.id ?? "";
      const seen = await alex.probe({ id });
      assert.ok(seen.reachable);
      assert.deepEqual(seen.people.map((p) => [p.name, p.hasKey]), [["Alex", true], ["Sam", false]]);
      samKeys = [samKey];
      await samSetup.probe({ id: samHost });
      const later = await alex.probe({ id });
      assert.ok(later.reachable);
      assert.deepEqual(later.people.map((p) => [p.name, p.hasKey]), [["Alex", true], ["Sam", true]]);
      const removed = await alex.removePerson({ computerId: id, personId: samId });
      assert.ok(removed.ok, JSON.stringify(removed));
      assert.deepEqual(removed.keys, { state: "deleted", count: 1 });
      assert.deepEqual(removed.people.map((p) => p.name), ["Alex"]);
      assert.deepEqual(removed.settings.computers[0]?.roster?.people.map((p) => p.name), ["Alex"]);
      assert.equal(await readFile(join(rig.rig.home, ".ssh", "authorized_keys"), "utf8"), `${mine} alex@laptop\n`);
      // Sam 的 Orbita 下次连上（这里的「互联电脑」不查钥匙，等于重新邀请过了）：本机记着的「我」作废
      const after = await samSetup.probe({ id: samHost });
      assert.ok(after.reachable && after.me === null);
      assert.equal((await samSetup.get()).computers[0]?.me, null);
      const again = await samSetup.setName({ computerId: samHost, name: "Sam" });
      assert.ok(again.ok, JSON.stringify(again));
      const fresh = again.settings.computers[0]?.me?.id ?? "";
      assert.notEqual(fresh, samId);
      assert.equal(fresh.length, 32);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("移除时报本机公钥：他名下那把正是我此刻在用的，不删，照实说没删、他还连得上", async () => {
    const rig = await makeRig();
    const shared = fakeKey(4);
    let reported: string[] = [];
    try {
      await mkdir(join(rig.rig.home, ".ssh"), { recursive: true });
      const before = `${shared} team-laptop\n`;
      await writeFile(join(rig.rig.home, ".ssh", "authorized_keys"), before);
      const alex = new CloudSetupService({
        configPath: rig.configPath,
        exec: rig.rig.exec,
        requestSidebarSync: () => undefined,
        localKeys: () => Promise.resolve(reported),
      });
      const added = await alex.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = added.computers[0]?.id ?? "";
      const named = await alex.setName({ computerId: id, name: "Alex" });
      assert.ok(named.ok);
      const rosterFile = join(rig.rig.home, ".orbita-shared", "people.json");
      const roster = JSON.parse(await readFile(rosterFile, "utf8")) as { people: Record<string, unknown>[] };
      const sam = testPersonId("7");
      roster.people.push({ id: sam, name: "Sam", createdAt: Date.now(), keys: [shared] });
      await writeFile(rosterFile, JSON.stringify(roster));
      reported = [`${shared} alex@laptop`];
      const removed = await alex.removePerson({ computerId: id, personId: sam });
      assert.ok(removed.ok, JSON.stringify(removed));
      assert.deepEqual(removed.keys, { state: "shared", count: 0 });
      assert.deepEqual(removed.people.map((p) => [p.name, p.hasKey]), [["Alex", true]]);
      assert.equal(await readFile(join(rig.rig.home, ".ssh", "authorized_keys"), "utf8"), before);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("本机记着的 id 被移除过、本机还没发觉就起名：助手拒（removed），换一个新 id 重来", async () => {
    const rig = await makeRig();
    try {
      const added = await rig.setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = added.computers[0]?.id ?? "";
      const named = await rig.setup.setName({ computerId: id, name: "Sam" });
      assert.ok(named.ok);
      const old = named.settings.computers[0]?.me?.id ?? "";
      const boss = testPersonId("e");
      await writeFile(
        join(rig.rig.home, ".orbita-shared", "people.json"),
        JSON.stringify({ people: [{ id: boss, name: "Boss", manager: true }] }),
      );
      await writeFile(join(rig.rig.home, ".orbita-shared", "removed.json"), JSON.stringify({ removed: [{ id: old, name: "Sam", removedAt: 1 }] }));
      const renamed = await rig.setup.setName({ computerId: id, name: "Sam L" });
      assert.ok(renamed.ok, JSON.stringify(renamed));
      assert.notEqual(renamed.settings.computers[0]?.me?.id, old);
      assert.deepEqual(renamed.settings.computers[0]?.roster?.people.map((p) => p.name), ["Boss", "Sam L"]);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("起好名字才加上（addNamed，2026-12-24）", { skip: POSIX_ONLY }, () => {
  test("起一个新名字：互联电脑上的名册与本机 remote.json 一起有了，me 记下；之前 remote.json 里什么都没有", async () => {
    const rig = await makeRig();
    try {
      assert.equal(await loadRemoteConfig(rig.configPath), null);
      const probe = await rig.setup.probe({ draft: { name: "gpubox", ssh: "local", claudeConfigDir: null } });
      assert.ok(probe.reachable);
      assert.equal(await loadRemoteConfig(rig.configPath), null);
      const result = await rig.setup.addNamed({ draft: { name: "gpubox", ssh: "local", claudeConfigDir: null }, identity: { name: " 小林 " } });
      assert.ok(result.ok, JSON.stringify(result));
      const [computer] = result.settings.computers;
      assert.equal(computer?.name, "gpubox");
      assert.equal(computer?.me?.name, "小林");
      assert.match(computer?.me?.id ?? "", /^[0-9a-f]{32}$/);
      assert.deepEqual((await loadRemoteConfig(rig.configPath))?.hosts.map((h) => h.me), [computer?.me]);
      const after = await rig.setup.probe({ id: computer?.id ?? "" });
      assert.ok(after.reachable);
      assert.deepEqual(after.me, computer?.me);
      assert.equal(rig.syncs(), 1);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("名字被占：回 taken，remote.json 一个字节都不写；换一个就加上", async () => {
    const rig = await makeRig();
    try {
      await nameOnRig(rig.rig, testPersonId("b"), "Sam Lee");
      const draft = { name: "gpubox", ssh: "local", claudeConfigDir: null };
      const taken = await rig.setup.addNamed({ draft, identity: { name: "sam lee" } });
      assert.ok(!taken.ok && taken.failure === "taken", JSON.stringify(taken));
      assert.equal(await loadRemoteConfig(rig.configPath), null);
      const ok = await rig.setup.addNamed({ draft, identity: { name: "Alex" } });
      assert.ok(ok.ok);
      assert.equal(ok.settings.computers.length, 1);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("「这是我」：认领名册里已有的 id；认领不在的 → not-found，什么都不写", async () => {
    const rig = await makeRig();
    try {
      await nameOnRig(rig.rig, testPersonId("a"), "Alex Lin");
      const draft = { name: "gpubox", ssh: "local", claudeConfigDir: null };
      const ghost = await rig.setup.addNamed({ draft, identity: { personId: testPersonId("9") } });
      assert.ok(!ghost.ok && ghost.failure === "not-found");
      assert.equal(await loadRemoteConfig(rig.configPath), null);
      const adopted = await rig.setup.addNamed({ draft, identity: { personId: testPersonId("a") } });
      assert.ok(adopted.ok, JSON.stringify(adopted));
      assert.deepEqual(adopted.settings.computers[0]?.me, { id: testPersonId("a"), name: "Alex Lin" });
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("「这是我」：助手回来的 me 换了一个人（id 不是认领的那个）：不认，回 not-found，remote.json 什么都不写", async () => {
    const rig = await makeRig();
    try {
      await nameOnRig(rig.rig, testPersonId("a"), "Alex Lin");
      await nameOnRig(rig.rig, testPersonId("b"), "Sam Lee");
      // 扮演答错人的助手：whoami 的回答里把 a 换成 b（名册里真有 b，只是不是问的那个）
      const exec = async (request: SshExecRequest): Promise<SshExecResult> => {
        const result = await rig.rig.exec(request);
        return request.stdin?.includes('"whoami"') === true ? { ...result, stdout: result.stdout.replaceAll(testPersonId("a"), testPersonId("b")).replaceAll("Alex Lin", "Sam Lee") } : result;
      };
      const setup = new CloudSetupService({ configPath: rig.configPath, exec, requestSidebarSync: () => undefined });
      const result = await setup.addNamed({ draft: { name: "gpubox", ssh: "local", claudeConfigDir: null }, identity: { personId: testPersonId("a") } });
      assert.ok(!result.ok && result.failure === "not-found", JSON.stringify(result));
      assert.equal(await loadRemoteConfig(rig.configPath), null);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("起名与「这是我」都报上本机公钥（同 setName / adopt）：助手那一次调用带着 keys，名册里记在我名下", async () => {
    const rig = await makeRig();
    try {
      const mine = fakeKey(5);
      const sent: { cmd: string; keys: unknown }[] = [];
      const exec = (request: SshExecRequest): Promise<SshExecResult> => {
        const payload = /\{"cmd".*\}/.exec(request.stdin ?? "")?.[0];
        if (payload !== undefined) {
          const parsed = JSON.parse(payload) as { cmd: string; args?: { keys?: unknown } };
          sent.push({ cmd: parsed.cmd, keys: parsed.args?.keys });
        }
        return rig.rig.exec(request);
      };
      const make = (configPath: string): CloudSetupService =>
        new CloudSetupService({ configPath, exec, requestSidebarSync: () => undefined, localKeys: () => Promise.resolve([`${mine} alex@laptop`]) });
      const draft = { name: "gpubox", ssh: "local", claudeConfigDir: null };
      const named = await make(rig.configPath).addNamed({ draft, identity: { name: "Alex" } });
      assert.ok(named.ok, JSON.stringify(named));
      assert.deepEqual(sent.filter((call) => call.cmd === "name-set").map((call) => call.keys), [[mine]]);
      const me = named.settings.computers[0]?.me?.id ?? "";
      sent.length = 0;
      const adopted = await make(join(rig.rig.root, "other", "remote.json")).addNamed({ draft, identity: { personId: me } });
      assert.ok(adopted.ok, JSON.stringify(adopted));
      assert.deepEqual(sent.filter((call) => call.cmd === "whoami").map((call) => call.keys), [[mine]]);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("这个地址已经加过了（22 与不写同一个）：不重复加；显示名撞了已有的：加 -2，不丢互联电脑上已经起好的名字", async () => {
    const rig = await makeRig();
    try {
      await rig.setup.add({ name: "gpubox", ssh: "elsewhere", claudeConfigDir: null });
      const dup = await rig.setup.addNamed({ draft: { name: "x", ssh: "elsewhere:22", claudeConfigDir: null }, identity: { name: "Alex" } });
      assert.ok(!dup.ok && dup.failure === "invalid", JSON.stringify(dup));
      const added = await rig.setup.addNamed({ draft: { name: "gpubox", ssh: "local", claudeConfigDir: null }, identity: { name: "Alex" } });
      assert.ok(added.ok, JSON.stringify(added));
      assert.deepEqual(added.settings.computers.map((c) => c.name), ["gpubox", "gpubox-2"]);
    } finally {
      await rig.rig.cleanup();
    }
  });
});

describe("remote.json 读不出来：起名、认领、起名添加在发给互联电脑之前就拒（config-damaged）", { skip: POSIX_ONLY }, () => {
  const SPOILED = '{"hosts": [{"id": "h-1", 写坏';

  /** 每一次经 ssh 发给互联电脑的都记一笔 */
  async function countingRig(): Promise<Rig & { sent: () => number; people: () => Promise<string[]> }> {
    const rig = await makeTestRig();
    const configPath = join(rig.root, "config", "remote.json");
    let sent = 0;
    const setup = new CloudSetupService({
      configPath,
      exec: async (request) => {
        sent += 1;
        return rig.exec(request);
      },
      requestSidebarSync: () => undefined,
    });
    const people = async (): Promise<string[]> => {
      const raw = await readFile(join(rig.home, ".orbita-shared", "people.json"), "utf8").catch(() => '{"people": []}');
      return ((JSON.parse(raw) as { people: { name: string }[] }).people ?? []).map((person) => person.name).sort();
    };
    return { rig, configPath, syncs: () => 0, setup, sent: () => sent, people };
  }

  async function refusedTwice(rig: Awaited<ReturnType<typeof countingRig>>, step: () => Promise<{ ok: boolean; failure?: string }>, what: string): Promise<void> {
    const peopleBefore = await rig.people();
    for (const call of ["第一次", "第二次"]) {
      const before = rig.sent();
      const result = await step();
      assert.equal(result.ok ? null : result.failure, "config-damaged", `${what} ${call}：${JSON.stringify(result)}`);
      assert.equal(rig.sent() - before, 0, `${what} ${call}：一次都没发给互联电脑`);
      assert.equal(await readFile(rig.configPath, "utf8"), SPOILED, `${what} ${call}：remote.json 一个字节没动`);
      assert.deepEqual(await rig.people(), peopleBefore, `${what} ${call}：那边的名册里没有多出人`);
    }
  }

  test("对已加的电脑起名（setName）：坏着两次都拒、名册不多人；修好就起上", async () => {
    const rig = await countingRig();
    try {
      const id = (await rig.setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null })).computers[0]?.id ?? "";
      const good = await readFile(rig.configPath, "utf8");
      await writeFile(rig.configPath, SPOILED);
      await refusedTwice(rig, () => rig.setup.setName({ computerId: id, name: "Alex" }), "setName");
      await writeFile(rig.configPath, good);
      const named = await rig.setup.setName({ computerId: id, name: "Alex" });
      assert.ok(named.ok, JSON.stringify(named));
      assert.deepEqual(await rig.people(), ["Alex"]);
      assert.equal((await loadRemoteConfig(rig.configPath))?.hosts[0]?.me?.name, "Alex");
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("起名添加（addNamed）：坏着两次都拒、什么都没发、那边名册不多人（不先在那边起好名字）；修好就加上、起上", async () => {
    const rig = await countingRig();
    try {
      await rig.setup.add({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null });
      const good = await readFile(rig.configPath, "utf8");
      await writeFile(rig.configPath, SPOILED);
      const draft = { name: "本地", ssh: "local", claudeConfigDir: null };
      const warned = mock.method(console, "warn", () => undefined);
      try {
        await refusedTwice(rig, () => rig.setup.addNamed({ draft, identity: { name: "Alex" } }), "addNamed");
      } finally {
        warned.mock.restore();
      }
      await writeFile(rig.configPath, good);
      const added = await rig.setup.addNamed({ draft, identity: { name: "Alex" } });
      assert.ok(added.ok, JSON.stringify(added));
      assert.deepEqual(await rig.people(), ["Alex"]);
      assert.deepEqual((await loadRemoteConfig(rig.configPath))?.hosts.map((host) => [host.name, host.me?.name ?? null]), [
        ["gpubox", null],
        ["本地", "Alex"],
      ]);
    } finally {
      await rig.rig.cleanup();
    }
  });

  /** 探测要跟着写本机的两种：那边改了我的名字、那边把我移除了 */
  for (const [elsewhere, change, settled] of [
    ["renamed", (rig: TestRig, me: { id: string }) => nameOnRig(rig, me.id, "Alex from B"), (me: unknown) => (me as { name?: string } | null)?.name === "Alex from B"],
    [
      "removed",
      async (rig: TestRig, me: { id: string }) => {
        await writeFile(join(rig.home, ".orbita-shared", "people.json"), JSON.stringify({ people: [{ id: testPersonId("e"), name: "Boss", manager: true }] }));
        await writeFile(join(rig.home, ".orbita-shared", "removed.json"), JSON.stringify({ removed: [{ id: me.id, name: "Alex", removedAt: 1 }] }));
      },
      (me: unknown) => me === null,
    ],
  ] as const) {
    test(`探测发现那边${elsewhere === "renamed" ? "改了我的名字" : "把我移除了"}、本机跟着记的那一刻 remote.json 打不开：探测照常回结果，不抛、没有没接住的拒绝，本机不写；放开后再探测就跟上`, async () => {
      const rig = await countingRig();
      const realReadFile = fsp.readFile;
      let held = false;
      mock.method(fsp, "readFile", (async (path: unknown, ...rest: unknown[]) => {
        if (held && path === rig.configPath) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${rig.configPath}'`), { code: "EBUSY" });
        return (realReadFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
      }) as typeof fsp.readFile);
      syncBuiltinESMExports();
      const warned = mock.method(console, "warn", () => undefined);
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const id = (await rig.setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null })).computers[0]?.id ?? "";
        const named = await rig.setup.setName({ computerId: id, name: "Alex" });
        assert.ok(named.ok, JSON.stringify(named));
        const me = named.settings.computers[0]?.me;
        assert.ok(me !== null && me !== undefined);
        await change(rig.rig, me);
        const before = await readFile(rig.configPath, "utf8");
        const probing = new CloudSetupService({
          configPath: rig.configPath,
          exec: (request) => {
            held = true;
            return rig.rig.exec(request);
          },
          requestSidebarSync: () => undefined,
        });
        const probe = await probing.probe({ id });
        assert.ok(probe.reachable, JSON.stringify(probe));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
        held = false;
        assert.equal(await readFile(rig.configPath, "utf8"), before, "nothing written while the file was held");
        await rig.setup.probe({ id });
        assert.ok(settled((await rig.setup.get()).computers[0]?.me ?? null), JSON.stringify((await rig.setup.get()).computers[0]?.me));
      } finally {
        process.off("unhandledRejection", onUnhandled);
        warned.mock.restore();
        mock.restoreAll();
        syncBuiltinESMExports();
        await rig.rig.cleanup();
      }
    });
  }

  test("名字在那边起好了、本机这一笔一直写不进（每次重试的 rename 都被拒，NTFS 上一直有人读着的样子）：回 invalid 不抛，remote.json 原样；放开后同名回 taken，认领就接上，名册里还是那一个人", async () => {
    const rig = await countingRig();
    const realRename = fsp.rename;
    let blocked = false;
    let refused = 0;
    mock.method(fsp, "rename", async (from: string, to: string) => {
      if (blocked && to === rig.configPath) {
        refused += 1;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      }
      return realRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const id = (await rig.setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null })).computers[0]?.id ?? "";
      const before = await readFile(rig.configPath, "utf8");
      blocked = true;
      const named = await rig.setup.setName({ computerId: id, name: "Alex" });
      assert.equal(named.ok ? null : named.failure, "invalid", JSON.stringify(named));
      assert.equal(refused, RETRY_DELAYS_MS.length + 1, "every bounded retry was tried");
      assert.equal(await readFile(rig.configPath, "utf8"), before, "remote.json is the original");
      assert.deepEqual((await readdir(dirname(rig.configPath))).filter((name) => name.endsWith(".tmp")), [], "no temp file left");
      blocked = false;
      const again = await rig.setup.setName({ computerId: id, name: "Alex" });
      assert.equal(again.ok ? null : again.failure, "taken", "the name is already on that computer");
      const alex = (JSON.parse(await readFile(join(rig.rig.home, ".orbita-shared", "people.json"), "utf8")) as { people: { id: string; name: string }[] }).people.find((person) => person.name === "Alex");
      assert.ok(alex !== undefined);
      const adopted = await rig.setup.adopt({ computerId: id, personId: alex.id });
      assert.ok(adopted.ok, JSON.stringify(adopted));
      assert.equal((await loadRemoteConfig(rig.configPath))?.hosts[0]?.me?.id, alex.id);
      assert.deepEqual(await rig.people(), ["Alex"], "nothing lost, nobody extra");
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      await rig.rig.cleanup();
    }
  });

  test("认领名册里已有的人（adopt）：坏着两次都拒；修好就认领上", async () => {
    const rig = await countingRig();
    try {
      const id = (await rig.setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null })).computers[0]?.id ?? "";
      const personId = testPersonId("c");
      await nameOnRig(rig.rig, personId, "Sam Lee");
      const good = await readFile(rig.configPath, "utf8");
      await writeFile(rig.configPath, SPOILED);
      await refusedTwice(rig, () => rig.setup.adopt({ computerId: id, personId }), "adopt");
      await writeFile(rig.configPath, good);
      const adopted = await rig.setup.adopt({ computerId: id, personId });
      assert.ok(adopted.ok, JSON.stringify(adopted));
      assert.equal((await loadRemoteConfig(rig.configPath))?.hosts[0]?.me?.id, personId);
    } finally {
      await rig.rig.cleanup();
    }
  });

  test("起好名字才加上（addNamed）：坏着两次都回 config-damaged（不抛）、名册不多人；修好就加上", async () => {
    const rig = await countingRig();
    try {
      await mkdir(join(rig.rig.root, "config"), { recursive: true });
      await writeFile(rig.configPath, SPOILED);
      const draft = { name: "gpubox", ssh: "local", claudeConfigDir: null };
      await refusedTwice(rig, () => rig.setup.addNamed({ draft, identity: { name: "Alex" } }), "addNamed");
      await writeFile(rig.configPath, JSON.stringify({ hosts: [] }));
      const added = await rig.setup.addNamed({ draft, identity: { name: "Alex" } });
      assert.ok(added.ok, JSON.stringify(added));
      assert.deepEqual(await rig.people(), ["Alex"]);
    } finally {
      await rig.rig.cleanup();
    }
  });
});
