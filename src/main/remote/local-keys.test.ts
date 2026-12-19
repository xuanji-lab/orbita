import { deepStrictEqual } from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { readLocalPublicKeys } from "./local-keys.ts";

/** 一行 ed25519 公钥（本进程现生成；不碰真实 ~/.ssh） */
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

  it("软链不跟：指向 ~/.ssh 外面的公钥、指向私钥的，都当没有", async () => {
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
    await symlink(real, join(home, ".ssh"));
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
