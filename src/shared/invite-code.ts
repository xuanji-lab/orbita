/**
 * 邀请码 = 一次性临时钥匙的秘密 + 到期时刻，一行字跟着邀请走。
 *
 * 字节：[版本 1][秘密 16 字节][到期：Unix 秒，4 字节大端][CRC-32，4 字节大端] = 25 字节 = 40 个 Crockford base32 字符。
 * Crockford base32 不分大小写、没有 I L O U（读到 I / L 当 1、O 当 0），也没有 * _ ` 这些会被聊天软件当成格式的字符；
 * CRC-32 让读的一方知道折断的几截拼全了、拼对了（防的是抄错，不是防人：防人靠互联电脑那边一次性、24 小时、可撤回）。
 * 临时钥匙的 ed25519 种子由秘密推出（主进程里算，见 main/remote/invite-keys.ts），所以码里不必放 32 字节的种子。
 *
 * 团队的邀请码是第 2 版：[版本 2][秘密 16][到期 4][团队 id 的前 5 字节][CRC-32 4] = 30 字节 = 48 个字符。
 * 旧版读到 40 个字符就去解，版本不是 1、校验和对不上，说「邀请码不完整，读不出来」，照没有邀请码的办法继续：一句话，不会只进一台。
 */

export const INVITE_CODE_VERSION = 1;
export const TEAM_INVITE_CODE_VERSION = 2;
export const INVITE_SECRET_BYTES = 16;
const INVITE_CODE_BYTES = 1 + INVITE_SECRET_BYTES + 4 + 4;
export const INVITE_CODE_CHARS = (INVITE_CODE_BYTES * 8) / 5;
const TEAM_TAG_BYTES = 5;
const TEAM_INVITE_CODE_BYTES = INVITE_CODE_BYTES + TEAM_TAG_BYTES;
export const TEAM_INVITE_CODE_CHARS = (TEAM_INVITE_CODE_BYTES * 8) / 5;
const GROUP = 5;

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface InviteCode {
  secret: Uint8Array;
  /** epoch ms，整秒 */
  expiresAt: number;
  /** 团队 id（tm-<16 位十六进制>）的前 10 位十六进制；第 1 版的码没有 */
  team?: string;
}

/** 码里带的那一截团队 id */
export function teamInviteTag(teamId: string): string {
  return teamId.slice(3, 3 + TEAM_TAG_BYTES * 2);
}

const CRC_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU32(out: Uint8Array, at: number, value: number): void {
  out[at] = (value >>> 24) & 0xff;
  out[at + 1] = (value >>> 16) & 0xff;
  out[at + 2] = (value >>> 8) & 0xff;
  out[at + 3] = value & 0xff;
}

function readU32(bytes: Uint8Array, at: number): number {
  return (((bytes[at] ?? 0) << 24) | ((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)) >>> 0;
}

function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(buffer >>> (bits - 5)) & 31] ?? "";
      bits -= 5;
    }
  }
  return out;
}

function unbase32(text: string): Uint8Array | null {
  const out = new Uint8Array((text.length * 5) >> 3);
  let buffer = 0;
  let bits = 0;
  let at = 0;
  for (const ch of text) {
    const value = ALPHABET.indexOf(ch);
    if (value < 0) return null;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out[at] = (buffer >>> (bits - 8)) & 0xff;
      at += 1;
      bits -= 8;
    }
  }
  return out;
}

/** 五个一组、连字符隔开：念得出来，聊天软件折行也多半折在连字符上 */
export function encodeInviteCode(code: InviteCode): string {
  if (code.secret.length !== INVITE_SECRET_BYTES) throw new Error("invite secret must be 16 bytes");
  const seconds = Math.floor(code.expiresAt / 1000);
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 0xffffffff) throw new Error("invite expiry out of range");
  if (code.team !== undefined && !new RegExp(`^[0-9a-f]{${String(TEAM_TAG_BYTES * 2)}}$`).test(code.team)) throw new Error("invite team tag must be 10 hex characters");
  const size = code.team === undefined ? INVITE_CODE_BYTES : TEAM_INVITE_CODE_BYTES;
  const bytes = new Uint8Array(size);
  bytes[0] = code.team === undefined ? INVITE_CODE_VERSION : TEAM_INVITE_CODE_VERSION;
  bytes.set(code.secret, 1);
  writeU32(bytes, 1 + INVITE_SECRET_BYTES, seconds);
  if (code.team !== undefined) {
    for (let at = 0; at < TEAM_TAG_BYTES; at += 1) bytes[1 + INVITE_SECRET_BYTES + 4 + at] = parseInt(code.team.slice(at * 2, at * 2 + 2), 16);
  }
  writeU32(bytes, size - 4, crc32(bytes.subarray(0, size - 4)));
  const text = base32(bytes);
  const groups: string[] = [];
  for (let at = 0; at < text.length; at += GROUP) groups.push(text.slice(at, at + GROUP));
  return groups.join("-");
}

/** 去掉空白与各种横线、大写、I/L→1、O→0；不是码的字符留着，解的时候会失败 */
export function normalizeInviteCode(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\s\-‐‑‒–—―_]/g, "")
    .toUpperCase()
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

/** 长度、字母表、版本、校验和有一样不对就是 null */
export function decodeInviteCode(text: string): InviteCode | null {
  const normalized = normalizeInviteCode(text);
  const size = normalized.length === INVITE_CODE_CHARS ? INVITE_CODE_BYTES : normalized.length === TEAM_INVITE_CODE_CHARS ? TEAM_INVITE_CODE_BYTES : 0;
  if (size === 0) return null;
  const bytes = unbase32(normalized);
  if (bytes === null || bytes.length !== size) return null;
  if (bytes[0] !== (size === INVITE_CODE_BYTES ? INVITE_CODE_VERSION : TEAM_INVITE_CODE_VERSION)) return null;
  if (crc32(bytes.subarray(0, size - 4)) !== readU32(bytes, size - 4)) return null;
  const seconds = readU32(bytes, 1 + INVITE_SECRET_BYTES);
  if (seconds === 0) return null;
  const decoded: InviteCode = { secret: bytes.slice(1, 1 + INVITE_SECRET_BYTES), expiresAt: seconds * 1000 };
  if (size === INVITE_CODE_BYTES) return decoded;
  const tag = [...bytes.subarray(1 + INVITE_SECRET_BYTES + 4, size - 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { ...decoded, team: tag };
}
