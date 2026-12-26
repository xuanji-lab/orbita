/**
 * 邀请码里的秘密 → 临时钥匙（ed25519）。种子 = SHA-256(域名 ‖ 秘密)：码只要带 16 字节，种子照样是 32 字节、两头算出来一样。
 *
 * 邀请方只要公钥那一半（交给互联电脑上的助手），私钥从不落盘。被邀请方要拿它连 ssh，只能是一个文件：
 * 存在应用自己的数据目录下（不是 ~/.ssh），目录 0700、文件 0600，先写临时名再改名；按地址一个文件，用完、作废、不加了就删。
 * 私钥、秘密都不进日志与报错：这里抛出去的话只说出了什么事，不带内容。
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { decodeInviteCode, encodeInviteCode, INVITE_SECRET_BYTES } from "../../shared/invite-code.ts";
import { parseSshAddress, type CloudInviteHoldResult } from "../../shared/remote-setup.ts";

const SEED_DOMAIN = "orbita-invite-v1\0";

/** RFC 8410 的 PKCS#8 外壳，后面接 32 字节种子 */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface InviteKeyPair {
  /** "ssh-ed25519 <本体>"，不带注释 */
  publicLine: string;
  /** OpenSSH 格式的私钥文件内容 */
  privateFile: string;
}

function sshString(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

export function inviteSeed(secret: Uint8Array): Buffer {
  if (secret.length !== INVITE_SECRET_BYTES) throw new Error("invite secret has the wrong length");
  return createHash("sha256").update(SEED_DOMAIN).update(secret).digest();
}

export function inviteKeyPair(secret: Uint8Array): InviteKeyPair {
  const seed = inviteSeed(secret);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicRaw = spki.subarray(spki.length - 32);
  const type = Buffer.from("ssh-ed25519");
  const publicBlob = Buffer.concat([sshString(type), sshString(publicRaw)]);
  const check = randomBytes(4).readUInt32BE(0);
  let secretPart = Buffer.concat([u32(check), u32(check), sshString(type), sshString(publicRaw), sshString(Buffer.concat([seed, publicRaw])), sshString(Buffer.from("orbita-invite"))]);
  const padding: number[] = [];
  for (let n = 1; (secretPart.length + padding.length) % 8 !== 0; n += 1) padding.push(n);
  secretPart = Buffer.concat([secretPart, Buffer.from(padding)]);
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    sshString(Buffer.from("none")),
    sshString(Buffer.from("none")),
    sshString(Buffer.alloc(0)),
    u32(1),
    sshString(publicBlob),
    sshString(secretPart),
  ]).toString("base64");
  const wrapped = body.match(/.{1,70}/g)?.join("\n") ?? "";
  return {
    publicLine: `ssh-ed25519 ${publicBlob.toString("base64")}`,
    privateFile: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrapped}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
}

/** 邀请方：现生成一份秘密，回公钥与码的编法（码要等助手回了到期时刻才编得出来） */
export function freshInviteSecret(): { publicLine: string; codeFor: (expiresAt: number, team?: string) => string } {
  const secret = new Uint8Array(randomBytes(INVITE_SECRET_BYTES));
  const { publicLine } = inviteKeyPair(secret);
  return { publicLine, codeFor: (expiresAt, team) => encodeInviteCode({ secret, expiresAt, ...(team === undefined ? {} : { team }) }) };
}

/** 端口 22 与不写算同一个，同 sameSshAddress */
function addressKey(ssh: string): string | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  const { user, host, port } = parsed.address;
  return createHash("sha256").update(`${user ?? ""}@${host}:${String(port ?? 22)}`).digest("hex").slice(0, 32);
}

const KEY_FILE = /^[0-9a-f]{32}\.key$/;
const TEAM_KEY_FILE = "team-invite.key";
const TEAM_META_FILE = "team-invite.json";

export class InviteKeyStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private fileOf(ssh: string): string | null {
    const key = addressKey(ssh);
    return key === null ? null : join(this.dir, `${key}.key`);
  }

  /** 同一个地址再贴一份就换成新的 */
  async hold(ssh: string, codeText: string): Promise<CloudInviteHoldResult> {
    const decoded = decodeInviteCode(codeText);
    if (decoded === null) return { ok: false, failure: "invalid", detail: "the invite code is incomplete or mistyped" };
    const path = this.fileOf(ssh);
    if (path === null) return { ok: false, failure: "invalid", detail: "not an ssh address" };
    const { privateFile } = inviteKeyPair(decoded.secret);
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await chmod(this.dir, 0o700);
      const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(privateFile, "utf8");
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await rename(temp, path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      if (decoded.team !== undefined) await this.holdForTeam(privateFile, decoded.expiresAt);
    } catch (error) {
      return { ok: false, failure: "failed", detail: `could not store the invitation key: ${errorCode(error)}` };
    }
    return { ok: true, expiresAt: decoded.expiresAt };
  }

  /**
   * 团队的码：同一把临时钥还要用在团队的其他电脑上（加入时那台登记完就删了按地址存的那份），另存一份到加入流程走完。
   * 一次只有一份：再贴一份团队的码就换掉
   */
  private async holdForTeam(privateFile: string, expiresAt: number): Promise<void> {
    const path = join(this.dir, TEAM_KEY_FILE);
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(privateFile, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
    const metaTemp = `${join(this.dir, TEAM_META_FILE)}.${randomBytes(6).toString("hex")}.tmp`;
    const meta = await open(metaTemp, "wx", 0o600);
    try {
      await meta.writeFile(JSON.stringify({ expiresAt }), "utf8");
    } finally {
      await meta.close();
    }
    await rename(metaTemp, join(this.dir, TEAM_META_FILE));
  }

  /** 过期了当没有 */
  async teamKey(now: number): Promise<{ path: string; expiresAt: number } | null> {
    try {
      const meta: unknown = JSON.parse(await readFile(join(this.dir, TEAM_META_FILE), "utf8"));
      const expiresAt = typeof meta === "object" && meta !== null ? Reflect.get(meta, "expiresAt") : null;
      const path = join(this.dir, TEAM_KEY_FILE);
      if (typeof expiresAt !== "number" || expiresAt <= now || !(await stat(path)).isFile()) return null;
      return { path, expiresAt };
    } catch {
      return null;
    }
  }

  async dropTeamKey(): Promise<void> {
    await rm(join(this.dir, TEAM_KEY_FILE), { force: true });
    await rm(join(this.dir, TEAM_META_FILE), { force: true });
  }

  async pathIfHeld(ssh: string): Promise<string | null> {
    const path = this.fileOf(ssh);
    if (path === null) return null;
    try {
      return (await stat(path)).isFile() ? path : null;
    } catch {
      return null;
    }
  }

  /** 原来没有就什么都不做 */
  async move(from: string, to: string): Promise<void> {
    const source = this.fileOf(from);
    const target = this.fileOf(to);
    if (source === null || target === null || source === target) return;
    try {
      await rename(source, target);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }

  async drop(ssh: string): Promise<void> {
    const path = this.fileOf(ssh);
    if (path !== null) await rm(path, { force: true });
  }

  /** 不在 keep 里的地址的文件都删（记录被旧版改掉、或者写到一半的临时文件） */
  async prune(keep: readonly string[]): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    if ((await this.teamKey(Date.now())) === null) await this.dropTeamKey();
    const wanted = new Set(keep.map((ssh) => this.fileOf(ssh)).filter((path): path is string => path !== null));
    for (const name of names) {
      const path = join(this.dir, name);
      if ((KEY_FILE.test(name) && !wanted.has(path)) || name.endsWith(".tmp")) await rm(path, { force: true });
    }
  }
}

function errorCode(error: unknown): string {
  const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" ? code : "unknown error";
}
