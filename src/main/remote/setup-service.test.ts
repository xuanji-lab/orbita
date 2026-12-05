import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteChatService } from "./chat-service.ts";
import { loadRemoteConfig, parseRemoteConfig, saveRemoteConfig } from "./config.ts";
import { CloudSetupService } from "./setup-service.ts";
import { cloudUnreachableOf, offlineReasonOf } from "./ssh-exec.ts";
import { makeTestRig, type TestRig } from "./test-rig.ts";

const SECRET = "sk-ant-oat01-THIS-MUST-NEVER-LEAVE-THE-CLOUD";

async function credentials(dir: string, oauth: Record<string, unknown>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }), "utf8");
}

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
    hostname: "test-mac",
  });
  return { rig, configPath, syncs: () => syncs, setup };
}

describe("云电脑配置的增删改（原子写 remote.json）", () => {
  test("add / update / remove / setMeName：写进文件、读回一致、每次都触发侧栏同步；手写的 claudePath 编辑时保留", async () => {
    const { rig, configPath, syncs, setup } = await makeRig();
    try {
      assert.deepEqual(await setup.get(), { computers: [], meName: null }); // 没有文件 = 空
      const added = await setup.add({ name: "gpubox", ssh: "dev@100.64.0.10", claudeConfigDir: null });
      assert.equal(added.computers.length, 1);
      const id = added.computers[0]?.id ?? "";
      assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);
      assert.equal(syncs(), 1);
      assert.equal((await stat(configPath)).mode & 0o777, 0o600);
      // 手写一个 claudePath（契约里没有），编辑后要还在
      const raw = JSON.parse(await readFile(configPath, "utf8")) as { hosts: Record<string, unknown>[] };
      if (raw.hosts[0] !== undefined) raw.hosts[0]["claudePath"] = "/opt/claude";
      await writeFile(configPath, JSON.stringify(raw), "utf8");
      await setup.update({ id, name: "云电脑", ssh: "100.64.0.10", claudeConfigDir: "/home/dev/.claude" });
      const config = await loadRemoteConfig(configPath);
      assert.deepEqual(config?.hosts[0], { id, name: "云电脑", ssh: "100.64.0.10", claudeConfigDir: "/home/dev/.claude", claudePath: "/opt/claude" });
      await assert.rejects(setup.add({ name: "云电脑", ssh: "x", claudeConfigDir: null }), /already exists/);
      const named = await setup.setMeName("Alex");
      assert.equal(named.meName, "Alex");
      assert.equal((await setup.setMeName(null)).meName, null);
      const removed = await setup.remove(id);
      assert.deepEqual(removed.computers, []);
      assert.equal(syncs(), 5);
      // 没留临时文件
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
        saveRemoteConfig(configPath, { hosts: [{ id: "x", name: "x", ssh: "bad host", claudeConfigDir: null, claudePath: null }], meName: null }),
        /would not parse back/,
      );
    } finally {
      await rig.cleanup();
    }
  });
});

describe("连不上的细分原因码（设置页）与侧栏原因码互不串", () => {
  test("no-key / host-key / not-found / refused / timeout / unknown", () => {
    const of = (stderr: string, timedOut = false): string => cloudUnreachableOf({ stderr, timedOut, spawnError: null });
    assert.equal(of("dev@100.64.0.10: Permission denied (publickey)."), "no-key");
    assert.equal(of("Host key verification failed."), "host-key");
    assert.equal(of("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@"), "host-key");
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
  test("身份、家目录、claude 路径（只看可执行，不运行）、登录目录候选与自动选择；令牌绝不回传", async () => {
    const { rig, setup } = await makeRig();
    try {
      const home = rig.home;
      // claude：一个一旦被运行就留下痕迹的假程序
      await mkdir(join(home, ".local", "bin"), { recursive: true });
      const claude = join(home, ".local", "bin", "claude");
      await writeFile(claude, `#!/bin/sh\ntouch "${join(rig.root, "CLAUDE-WAS-RUN")}"\n`, "utf8");
      await chmod(claude, 0o755);
      // 系统级登录：被清空过的（今天的事故现场）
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
      assert.equal(draft.identity.verified, false);
      const profileB = join(home, ".config", "orca", "claude-profiles", "bbb", "home");
      assert.deepEqual(draft.loginDirs.map((entry) => [entry.dir, entry.usable]), [
        [profileB, true],
        [join(home, ".config", "orca", "claude-profiles", "aaa", "home"), false],
        [join(home, ".claude"), false],
      ]);
      assert.equal(draft.loginDirs.at(-1)?.expiresAt, null); // 清空过的文件 expiresAt 是 0：当「看不出」
      assert.equal(draft.loginDir?.dir, profileB);
      await assert.rejects(stat(join(rig.root, "CLAUDE-WAS-RUN")), "探测运行了 claude");
    } finally {
      await rig.cleanup();
    }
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

describe("自动登录目录与发话", () => {
  async function chatRig(rig: Rig, loginOk: boolean): Promise<{ chat: RemoteChatService; workDir: string; host: string }> {
    const workDir = join(rig.rig.root, "proj");
    await mkdir(workDir, { recursive: true });
    const settings = await rig.setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
    const id = settings.computers[0]?.id ?? "";
    assert.ok((await rig.setup.addWorkspace({ computerId: id, dir: workDir, name: "ddpm" })).ok);
    if (loginOk) await credentials(join(rig.rig.home, ".config", "orca", "claude-profiles", "p", "home"), { refreshToken: SECRET });
    else await credentials(join(rig.rig.home, ".claude"), { accessToken: "", refreshToken: "" });
    // 假 claude：只记下 CLAUDE_CONFIG_DIR
    await mkdir(join(rig.rig.home, ".local", "bin"), { recursive: true });
    const claude = join(rig.rig.home, ".local", "bin", "claude");
    await writeFile(claude, `#!/bin/sh\ncat > /dev/null\necho "$CLAUDE_CONFIG_DIR" > "${join(rig.rig.root, "config-dir.txt")}"\n`, "utf8");
    await chmod(claude, 0o755);
    const snapshot: RemoteSnapshot = {
      me: "claimed:x",
      workspaces: [{ host: "本地", dir: workDir, name: "ddpm", connection: { status: "online", syncedAt: 1 }, sessions: [] }],
    };
    const chat = new RemoteChatService({
      exec: rig.rig.exec,
      loadConfig: () => loadRemoteConfig(rig.configPath),
      getSnapshot: () => snapshot,
      requestSidebarSync: () => undefined,
      resolveLoginDir: (host) => rig.setup.resolveLoginDir(host),
      hostname: "test-mac",
    });
    return { chat, workDir, host: "本地" };
  }

  test("一个可用的登录都没有：发话直接失败（no-login），不起回合", async () => {
    const rig = await makeRig();
    try {
      const { chat, workDir, host } = await chatRig(rig, false);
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
      const { chat, workDir, host } = await chatRig(rig, true);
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

  test("自动选到云电脑默认的 ~/.claude 时不设 CLAUDE_CONFIG_DIR", async () => {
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

describe("共享工作区：列目录 / 登记 / 移除", () => {
  test("列目录起点是家目录、带已登记标记；没权限 / 不存在分开报；登记重复 duplicate、目录不在 missing；按目录移除", async () => {
    const { rig, setup, syncs } = await makeRig();
    try {
      const settings = await setup.add({ name: "本地", ssh: "local", claudeConfigDir: null });
      const id = settings.computers[0]?.id ?? "";
      await mkdir(join(rig.home, "proj-a"), { recursive: true });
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
      assert.deepEqual(await setup.removeWorkspace({ host: "本地", dir: join(rig.home, "proj-a") }), { ok: true });
      assert.equal(syncs(), syncsBefore + 1);
      const again = await setup.removeWorkspace({ host: "本地", dir: join(rig.home, "proj-a") });
      assert.ok(!again.ok && again.failure === "not-found");
      // 目录本身还在
      assert.ok((await stat(join(rig.home, "proj-a"))).isDirectory());
      const noHost = await setup.removeWorkspace({ host: "不存在", dir: "/x" });
      assert.ok(!noHost.ok && noHost.failure === "not-found");
    } finally {
      await rig.cleanup();
    }
  });
});
