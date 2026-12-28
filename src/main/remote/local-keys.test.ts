import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { generateLocalKey, readLocalPublicKeys } from "./local-keys.ts";
import { runLocal, type LocalRunner } from "./local-run.ts";

/** Windows 上没有开发者模式建不了文件软链（EPERM） */
const FILE_LINKS: string | false = process.platform === "win32" ? "Windows 上建文件软链要开发者模式" : false;

/** 本进程现生成；不碰真实 ~/.ssh */
function publicLine(comment: string): string {
  const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const field = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const body = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(der.subarray(der.length - 32))]).toString("base64");
  return `ssh-ed25519 ${body} ${comment}`;
}

describe("本机公钥（假 HOME）", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "orbita-pubkeys-test-"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("没有 ~/.ssh：空", async () => {
    const home = join(root, "empty-home");
    await mkdir(home);
    deepStrictEqual(await readLocalPublicKeys(home), []);
  });

  it("只回 ssh 默认身份的 *.pub，按 ed25519 → ecdsa → rsa 的顺序；私钥、别的文件名、坏内容都不回", async () => {
    const home = join(root, "home-a");
    const ssh = join(home, ".ssh");
    await mkdir(ssh, { recursive: true });
    const ed = publicLine("alex@laptop");
    const rsaish = publicLine("second");
    await writeFile(join(ssh, "id_ed25519.pub"), `${ed}\n`);
    await writeFile(join(ssh, "id_rsa.pub"), rsaish);
    // 私钥文件：文件名不在名单里，永远不读
    await writeFile(join(ssh, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n");
    // 不是默认身份的公钥：ssh 不会自己拿去试，不列
    await writeFile(join(ssh, "work.pub"), publicLine("work"));
    // 默认名字，但内容是私钥 / 乱码：不回
    await writeFile(join(ssh, "id_ecdsa.pub"), "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n");
    await writeFile(join(ssh, "id_ed25519_sk.pub"), "not a key at all");
    deepStrictEqual(await readLocalPublicKeys(home), [
      { file: "id_ed25519.pub", line: ed },
      { file: "id_rsa.pub", line: rsaish },
    ]);
  });

  it("软链不跟：指向 ~/.ssh 外面的公钥、指向私钥的，都当没有", { skip: FILE_LINKS }, async () => {
    const home = join(root, "home-b");
    const ssh = join(home, ".ssh");
    await mkdir(ssh, { recursive: true });
    const outside = join(root, "outside.pub");
    await writeFile(outside, publicLine("outside"));
    await symlink(outside, join(ssh, "id_ed25519.pub"));
    await writeFile(join(ssh, "id_rsa"), "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n");
    await symlink(join(ssh, "id_rsa"), join(ssh, "id_rsa.pub"));
    deepStrictEqual(await readLocalPublicKeys(home), []);
  });

  it("~/.ssh 本身是软链（dotfiles 管理）时照常读里面的普通文件", async () => {
    const home = join(root, "home-c");
    const real = join(root, "dotfiles-ssh");
    await mkdir(home);
    await mkdir(real);
    const ed = publicLine("dotfiles");
    await writeFile(join(real, "id_ed25519.pub"), ed);
    await symlink(real, join(home, ".ssh"), "junction");
    deepStrictEqual(await readLocalPublicKeys(home), [{ file: "id_ed25519.pub", line: ed }]);
  });

  it("目录、超过 16 KB 的文件不读", async () => {
    const home = join(root, "home-d");
    const ssh = join(home, ".ssh");
    await mkdir(join(ssh, "id_ed25519.pub"), { recursive: true });
    await writeFile(join(ssh, "id_rsa.pub"), `${publicLine("big")}${" ".repeat(17 * 1024)}`);
    deepStrictEqual(await readLocalPublicKeys(home), []);
  });

  it("注释里有不安全的字符：回的一行去掉注释", async () => {
    const home = join(root, "home-e");
    const ssh = join(home, ".ssh");
    await mkdir(ssh, { recursive: true });
    const line = publicLine("x'$(reboot)'");
    await writeFile(join(ssh, "id_ed25519.pub"), line);
    deepStrictEqual(await readLocalPublicKeys(home), [{ file: "id_ed25519.pub", line: line.split(" ").slice(0, 2).join(" ") }]);
  });
});

describe("没有密钥时生成一把（真 ssh-keygen，假 HOME）", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "orbita-keygen-test-"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("没有 ~/.ssh：建 700 的 ~/.ssh，生成无口令的 ed25519 到默认位置，私钥 600，回的公钥就是文件里那一行；不留临时目录", async () => {
    const home = join(root, "fresh");
    await mkdir(home);
    const result = await generateLocalKey(home);
    ok(result.ok, JSON.stringify(result));
    const ssh = join(home, ".ssh");
    if (process.platform !== "win32") {
      strictEqual((await stat(ssh)).mode & 0o777, 0o700);
      strictEqual((await stat(join(ssh, "id_ed25519"))).mode & 0o777, 0o600);
    }
    const pub = (await readFile(join(ssh, "id_ed25519.pub"), "utf8")).trim();
    strictEqual(result.key.file, "id_ed25519.pub");
    ok(pub.startsWith(result.key.line.split(" ").slice(0, 2).join(" ")));
    ok(result.key.line.startsWith("ssh-ed25519 "));
    deepStrictEqual(await readdir(ssh), ["id_ed25519", "id_ed25519.pub"]);
    // 无口令：ssh-keygen -y 用空口令能从私钥推出同一把公钥
    const derived = execFileSync("ssh-keygen", ["-y", "-P", "", "-f", join(ssh, "id_ed25519")], { encoding: "utf8" }).trim();
    strictEqual(derived.split(" ").slice(0, 2).join(" "), result.key.line.split(" ").slice(0, 2).join(" "));
  });

  it("已经有 id_ed25519（只有私钥、只有公钥、软链）：一个字节都不动，回 exists，也不调 ssh-keygen", async () => {
    let calls = 0;
    const counting: LocalRunner = (file, args, timeoutMs) => {
      calls += 1;
      return runLocal(file, args, timeoutMs);
    };
    for (const [name, setup] of [
      ["only-private", async (ssh: string) => writeFile(join(ssh, "id_ed25519"), "PRIVATE-ORIGINAL\n", { mode: 0o600 })],
      ["only-public", async (ssh: string) => writeFile(join(ssh, "id_ed25519.pub"), "PUBLIC-ORIGINAL\n")],
      ["symlink", async (ssh: string) => symlink(join(root, "nowhere"), join(ssh, "id_ed25519"))],
    ] as const) {
      if (name === "symlink" && FILE_LINKS !== false) continue;
      const home = join(root, name);
      const ssh = join(home, ".ssh");
      await mkdir(ssh, { recursive: true });
      await setup(ssh);
      const before = await readdir(ssh);
      const result = await generateLocalKey(home, counting);
      deepStrictEqual(result.ok ? "ok" : result.failure, "exists", name);
      deepStrictEqual(await readdir(ssh), before, name);
    }
    strictEqual(calls, 0);
    strictEqual(await readFile(join(root, "only-private", ".ssh", "id_ed25519"), "utf8"), "PRIVATE-ORIGINAL\n");
  });

  it("查过之后、放上之前有人写了 id_ed25519：硬链接撞上已有文件，不覆盖", async () => {
    const home = join(root, "race");
    const ssh = join(home, ".ssh");
    await mkdir(ssh, { recursive: true });
    const racing: LocalRunner = async (file, args, timeoutMs) => {
      const result = await runLocal(file, args, timeoutMs);
      await writeFile(join(ssh, "id_ed25519"), "SOMEONE-ELSE\n", { mode: 0o600 });
      return result;
    };
    const result = await generateLocalKey(home, racing);
    deepStrictEqual(result.ok ? "ok" : result.failure, "exists");
    strictEqual(await readFile(join(ssh, "id_ed25519"), "utf8"), "SOMEONE-ELSE\n");
    deepStrictEqual(await readdir(ssh), ["id_ed25519"]);
  });

  it("已有 ~/.ssh（755、里面有别的密钥）：不改它的权限，别的文件原样", async () => {
    const home = join(root, "other-keys");
    const ssh = join(home, ".ssh");
    await mkdir(ssh, { recursive: true, mode: 0o755 });
    await chmod(ssh, 0o755);
    await writeFile(join(ssh, "id_rsa"), "RSA-PRIVATE\n", { mode: 0o600 });
    const result = await generateLocalKey(home);
    ok(result.ok);
    if (process.platform !== "win32") strictEqual((await stat(ssh)).mode & 0o777, 0o755);
    strictEqual(await readFile(join(ssh, "id_rsa"), "utf8"), "RSA-PRIVATE\n");
  });

  it("ssh-keygen 跑不起来：failed，默认位置什么都没有", async () => {
    const home = join(root, "no-keygen");
    await mkdir(home);
    const missing: LocalRunner = () => Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: "spawn ssh-keygen ENOENT" });
    const result = await generateLocalKey(home, missing);
    deepStrictEqual(result, { ok: false, failure: "failed", detail: "spawn ssh-keygen ENOENT" });
    deepStrictEqual(await readdir(join(home, ".ssh")), []);
  });
});
