import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudSetupService } from "./setup-service.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { sshFingerprint } from "./host-key.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";
import { childEnv } from "../../shared/test-env.test-util.ts";

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function edKey(): string {
  const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(der.subarray(der.length - 32))]).toString("base64")}`;
}

async function withService(run: (rig: TestRig, setup: CloudSetupService, id: string) => Promise<void>): Promise<void> {
  const rig = await makeTestRig();
  try {
    const setup = new CloudSetupService({ configPath: join(rig.root, "config", "remote.json"), exec: rig.exec, requestSidebarSync: () => undefined });
    const added = await setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null });
    await run(rig, setup, added.computers[0]?.id ?? "");
  } finally {
    await rig.cleanup();
  }
}

describe("邀请同事：把公钥追加到 authorized_keys（真助手）", () => {
  test("没有 ~/.ssh：建 700 的目录与 600 的文件，写进去的恰好是那一行", { skip: POSIX_ONLY }, async () => {
    await withService(async (rig, setup, id) => {
      const key = `${edKey()} sam@laptop`;
      assert.deepEqual(await setup.authorizeKey({ computerId: id, key }), { ok: true, added: true });
      const ssh = join(rig.home, ".ssh");
      assert.equal((await stat(ssh)).mode & 0o777, 0o700);
      assert.equal((await stat(join(ssh, "authorized_keys"))).mode & 0o777, 0o600);
      assert.equal(await readFile(join(ssh, "authorized_keys"), "utf8"), `${key}\n`);
    });
  });

  test("已有的行一字不改、不重排；末尾没换行先补一个；已有的 ~/.ssh 与文件权限不动", { skip: POSIX_ONLY }, async () => {
    await withService(async (rig, setup, id) => {
      const ssh = join(rig.home, ".ssh");
      await mkdir(ssh, { mode: 0o755 });
      execFileSync("chmod", ["755", ssh]);
      const existing = `# team keys\nno-pty,from="10.0.0.0/8" ${edKey()} jordan@box\n${edKey()}`;
      await writeFile(join(ssh, "authorized_keys"), existing, { mode: 0o644 });
      execFileSync("chmod", ["644", join(ssh, "authorized_keys")]);
      const key = edKey();
      assert.deepEqual(await setup.authorizeKey({ computerId: id, key }), { ok: true, added: true });
      assert.equal(await readFile(join(ssh, "authorized_keys"), "utf8"), `${existing}\n${key}\n`);
      assert.equal((await stat(ssh)).mode & 0o777, 0o755);
      assert.equal((await stat(join(ssh, "authorized_keys"))).mode & 0o777, 0o644);
    });
  });

  test("已经有这把钥（别的注释、前面带选项）：什么都不写，回 added=false；被 # 注释掉的不算已有", { skip: POSIX_ONLY }, async () => {
    await withService(async (rig, setup, id) => {
      const ssh = join(rig.home, ".ssh");
      await mkdir(ssh, { mode: 0o700 });
      const plain = edKey();
      const withOptions = edKey();
      const commented = edKey();
      const existing = `${plain} old-label\nrestrict ${withOptions}\n# ${commented}\n`;
      await writeFile(join(ssh, "authorized_keys"), existing, { mode: 0o600 });
      assert.deepEqual(await setup.authorizeKey({ computerId: id, key: `${plain} sam@laptop` }), { ok: true, added: false });
      assert.deepEqual(await setup.authorizeKey({ computerId: id, key: withOptions }), { ok: true, added: false });
      assert.equal(await readFile(join(ssh, "authorized_keys"), "utf8"), existing);
      assert.deepEqual(await setup.authorizeKey({ computerId: id, key: commented }), { ok: true, added: true });
      assert.equal(await readFile(join(ssh, "authorized_keys"), "utf8"), `${existing}${commented}\n`);
    });
  });

  test("主进程先拒（不连互联电脑）：选项前缀、私钥、多行、控制字符、非规范空白", async () => {
    await withService(async (rig, setup, id) => {
      const key = edKey();
      const before = rig.calls();
      for (const bad of [`no-pty ${key}`, "-----BEGIN OPENSSH PRIVATE KEY-----", `${key}\n${edKey()}`, `${key} a\u0007b`, `${key}  two-spaces`, ` ${key}`]) {
        const result = await setup.authorizeKey({ computerId: id, key: bad });
        assert.equal(result.ok ? "ok" : result.failure, "invalid", JSON.stringify(bad));
      }
      assert.equal(rig.calls(), before);
    });
  });

  test("助手自己也拒（绕过客户端直接调用）：选项前缀、私钥、多行、控制字符、坏本体、类型与本体不一致", { skip: POSIX_ONLY }, async () => {
    await withService(async (rig) => {
      const helper = join(rig.root, "helper.py");
      await writeFile(helper, HELPER_SOURCE, "utf8");
      const key = edKey();
      const body = key.split(" ")[1] ?? "";
      for (const bad of [
        `no-pty ${key}`,
        `command="id" ${key}`,
        `-----BEGIN OPENSSH PRIVATE KEY----- ${key}`,
        `${key}\n${edKey()}`,
        `${key} a\u001bb`,
        `${key} it's`,
        `ssh-rsa ${body}`,
        `ssh-ed25519 ${body.slice(0, -4)}`,
        `ssh-dss ${body}`,
        `${key} `,
        42,
      ]) {
        const run = spawnSync("python3", [helper, "--stdin"], { env: { PATH: "/usr/bin:/bin", HOME: rig.home }, input: `${JSON.stringify({ cmd: "authorize-key", args: { key: bad } })}\n`, encoding: "utf8" });
        const reply = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { ok: boolean; error?: { code: string } };
        assert.equal(reply.ok, false, JSON.stringify(bad));
        assert.equal(reply.error?.code, "invalid", JSON.stringify(bad));
      }
      await assert.rejects(stat(join(rig.home, ".ssh", "authorized_keys")));
    });
  });

  test("助手的控制字符关：注释后面跟换行 / 回车、注释里夹 C1 字符，都拒，一个字节不写；去掉这些字符的同一行照常写进去", { skip: POSIX_ONLY }, async () => {
    // 注释的正则用的是 match + $，$ 会在末尾那个 \n 之前匹配上，所以末尾换行只靠控制字符那一关拦
    await withService(async (rig) => {
      const helper = join(rig.root, "helper.py");
      await writeFile(helper, HELPER_SOURCE, "utf8");
      const authorize = (key: string): { ok: boolean; result?: { added: boolean }; error?: { code: string } } => {
        const run = spawnSync("python3", [helper, "--stdin"], { env: { PATH: "/usr/bin:/bin", HOME: rig.home }, input: `${JSON.stringify({ cmd: "authorize-key", args: { key } })}\n`, encoding: "utf8" });
        return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { ok: boolean; result?: { added: boolean }; error?: { code: string } };
      };
      const key = edKey();
      for (const bad of [`${key} sam@laptop\n`, `${key} sam@laptop\r`, `${key} sam\u0085laptop`, `${key} sam@laptop\u0085`, `${key}\n`]) {
        const reply = authorize(bad);
        assert.equal(reply.ok, false, JSON.stringify(bad));
        assert.equal(reply.error?.code, "invalid", JSON.stringify(bad));
      }
      await assert.rejects(stat(join(rig.home, ".ssh", "authorized_keys")));
      const good = authorize(`${key} sam@laptop`);
      assert.equal(good.ok, true);
      assert.equal(await readFile(join(rig.home, ".ssh", "authorized_keys"), "utf8"), `${key} sam@laptop\n`);
    });
  });

  test("没有这台互联电脑：not-found；连不上：offline", async () => {
    await withService(async (_rig, setup) => {
      const missing = await setup.authorizeKey({ computerId: "nope", key: edKey() });
      assert.equal(missing.ok ? "ok" : missing.failure, "not-found");
    });
    const offDir = await mkdtemp(join(tmpdir(), "orbita-invite-off-"));
    const offline = new CloudSetupService({
      configPath: join(offDir, "remote.json"),
      exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Operation timed out", timedOut: false, spawnError: null }),
      requestSidebarSync: () => undefined,
    });
    const added = await offline.add({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null });
    const result = await offline.authorizeKey({ computerId: added.computers[0]?.id ?? "", key: edKey() });
    assert.equal(result.ok ? "ok" : result.failure, "offline");
    assert.deepEqual(await offline.hostFingerprints(added.computers[0]?.id ?? ""), []);
    await rm(offDir, { recursive: true, force: true });
  });
});

describe("互联电脑自己的主机密钥指纹（邀请消息用，真助手）", () => {
  test("读 ssh_host_*_key.pub，指纹与 ssh-keygen -l 一致；按 ed25519 → ecdsa → rsa 排；不认的文件跳过", { skip: POSIX_ONLY }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-hostkeys-"));
    try {
      const expected: Record<string, string> = {};
      const lines: Record<string, string> = {};
      for (const kind of ["rsa", "ecdsa", "ed25519"] as const) {
        const file = join(dir, `ssh_host_${kind}_key`);
        execFileSync("ssh-keygen", ["-q", "-t", kind, "-N", "", "-C", "root@labbox", "-f", file], { env: childEnv() });
        const [type = "", body = ""] = (await readFile(`${file}.pub`, "utf8")).trim().split(" ");
        lines[type] = `${type} ${body}`;
        expected[type] = execFileSync("ssh-keygen", ["-l", "-E", "sha256", "-f", `${file}.pub`], { encoding: "utf8", env: childEnv() }).split(" ")[1] ?? "";
        assert.equal(sshFingerprint(body), expected[type]);
      }
      await writeFile(join(dir, "ssh_host_bogus_key.pub"), "ssh-ed25519 AAAA not-a-key\n");
      // 生产里读 /etc/ssh：测试把这一个常量换成临时目录，其余字节不变
      const source = HELPER_SOURCE.replace('SSH_HOST_KEY_DIR = "/etc/ssh"', `SSH_HOST_KEY_DIR = ${JSON.stringify(dir)}`);
      assert.notEqual(source, HELPER_SOURCE);
      const helper = join(dir, "helper.py");
      await writeFile(helper, source, "utf8");
      const run = spawnSync("python3", [helper, "--stdin"], { env: { PATH: "/usr/bin:/bin", HOME: dir }, input: `${JSON.stringify({ cmd: "host-keys", args: {} })}\n`, encoding: "utf8" });
      const reply = JSON.parse(run.stdout.trim()) as { ok: boolean; data: { keys: { type: string; fingerprint: string }[] } };
      // key = 公钥本身（不带注释）：本机据此把这台的主机公钥记下来，别的线路出示的必须是其中之一
      assert.deepEqual(reply.data.keys, [
        { type: "ssh-ed25519", fingerprint: expected["ssh-ed25519"], key: lines["ssh-ed25519"] },
        { type: "ecdsa-sha2-nistp256", fingerprint: expected["ecdsa-sha2-nistp256"], key: lines["ecdsa-sha2-nistp256"] },
        { type: "ssh-rsa", fingerprint: expected["ssh-rsa"], key: lines["ssh-rsa"] },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("经已有连接取（服务层）：回的都是 SHA256 指纹的形状", async () => {
    await withService(async (_rig, setup, id) => {
      // 测试台的 HOME 下没有 /etc/ssh 之外的东西：本机 /etc/ssh 有就有，没有就空；只核对形状
      const keys = await setup.hostFingerprints(id);
      for (const key of keys) assert.match(key.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
    });
  });
});
