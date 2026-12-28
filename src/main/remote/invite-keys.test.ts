import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeInviteCode, encodeInviteCode } from "../../shared/invite-code.ts";
import { freshInviteSecret, inviteKeyPair, InviteKeyStore, inviteSeed } from "./invite-keys.ts";
import { runLocal } from "./local-run.ts";

const roots: string[] = [];

async function root(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-invite-keys-"));
  roots.push(dir);
  return dir;
}

after(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true });
});

const SECRET = Uint8Array.from({ length: 16 }, (_v, i) => i + 1);
const CODE = encodeInviteCode({ secret: SECRET, expiresAt: Date.UTC(2026, 11, 26) });

describe("临时钥匙：由码里的秘密推出来", () => {
  it("同一个秘密两头算出同一把；换一个字节就是另一把", () => {
    const a = inviteKeyPair(SECRET);
    assert.equal(inviteKeyPair(SECRET).publicLine, a.publicLine);
    const other = Uint8Array.from(SECRET);
    other[0] = 99;
    assert.notEqual(inviteKeyPair(other).publicLine, a.publicLine);
    assert.match(a.publicLine, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}=?$/);
  });

  it("固定的答案：秘密 01..10 → 这颗种子、这把公钥（种子 = SHA-256(\"orbita-invite-v1\\0\" ‖ 秘密)）。两个版本的 Orbita 对同一个码必须指同一把钥", () => {
    assert.equal(Buffer.from(inviteSeed(SECRET)).toString("hex"), "d82367eb4233c7adf9b18eb34d9f2ed42e21f810f9aaee4945df2bfd822eedb4");
    assert.equal(inviteKeyPair(SECRET).publicLine, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDyFuuWovoEfon6pGMdenBgRHBwR/mGybuQS76vTMTSU");
  });

  it("私钥文件是 OpenSSH 认得的格式：ssh-keygen -y 读出来的公钥就是那一把", async () => {
    const dir = await root();
    const file = join(dir, "k");
    await writeFile(file, inviteKeyPair(SECRET).privateFile, { mode: 0o600 });
    const derived = await runLocal("ssh-keygen", ["-y", "-f", file], 15_000);
    assert.equal(derived.code, 0, derived.stderr);
    assert.equal(derived.stdout.trim().split(" ").slice(0, 2).join(" "), inviteKeyPair(SECRET).publicLine);
  });

  it("邀请方现生成的：码解回来的秘密推出的公钥 = 交给助手的那一把", () => {
    const fresh = freshInviteSecret();
    const decoded = decodeInviteCode(fresh.codeFor(Date.now() + 86_400_000));
    assert.ok(decoded !== null);
    assert.equal(inviteKeyPair(decoded.secret).publicLine, fresh.publicLine);
  });
});

describe("被邀请方存着的临时私钥文件", () => {
  it("存在应用目录下：目录 0700、文件 0600，内容是这把钥的私钥；回到期时刻", async () => {
    const dir = join(await root(), "remote-invites");
    const store = new InviteKeyStore(dir);
    const held = await store.hold("dev@box", CODE);
    assert.deepEqual(held, { ok: true, expiresAt: Date.UTC(2026, 11, 26) });
    const path = await store.pathIfHeld("dev@box");
    assert.ok(path !== null && path.startsWith(dir));
    if (process.platform !== "win32") assert.equal((await stat(dir)).mode & 0o777, 0o700);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.match(await readFile(path, "utf8"), /^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
    const derived = await runLocal("ssh-keygen", ["-y", "-f", path], 15_000);
    assert.equal(derived.stdout.trim().split(" ").slice(0, 2).join(" "), inviteKeyPair(SECRET).publicLine);
    assert.equal((await readdir(dir)).length, 1, "no temporary file left behind");
  });

  it("端口 22 与不写是同一个文件；不合格的码不写任何东西", async () => {
    const dir = join(await root(), "remote-invites");
    const store = new InviteKeyStore(dir);
    await store.hold("dev@box:22", CODE);
    assert.ok((await store.pathIfHeld("dev@box")) !== null);
    const bad = await store.hold("dev@other", CODE.slice(0, -3));
    assert.equal(bad.ok, false);
    assert.equal(await store.pathIfHeld("dev@other"), null);
  });

  it("drop 删掉；prune 只留还有记录指着的", async () => {
    const dir = join(await root(), "remote-invites");
    const store = new InviteKeyStore(dir);
    await store.hold("dev@a", CODE);
    await store.hold("dev@b", CODE);
    await store.hold("dev@c", CODE);
    await writeFile(join(dir, "half.key.abc.tmp"), "x");
    await store.drop("dev@a");
    assert.equal(await store.pathIfHeld("dev@a"), null);
    await store.prune(["dev@b"]);
    assert.ok((await store.pathIfHeld("dev@b")) !== null);
    assert.equal(await store.pathIfHeld("dev@c"), null);
    assert.equal((await readdir(dir)).length, 1);
  });

  it("报错里不带秘密、不带私钥", async () => {
    const dir = await root();
    await writeFile(join(dir, "not-a-dir"), "");
    const store = new InviteKeyStore(join(dir, "not-a-dir", "remote-invites"));
    const held = await store.hold("dev@box", CODE);
    assert.equal(held.ok, false);
    const text = JSON.stringify(held);
    assert.equal(text.includes(CODE), false);
    assert.equal(text.includes("PRIVATE KEY"), false);
  });
});
