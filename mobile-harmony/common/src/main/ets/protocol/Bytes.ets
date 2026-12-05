/**
 * 字节小工具（鸿蒙端）：UTF-8、标准 base64（规范形）、拼接、大端整数、常数时间比对。
 *
 * 与安卓端 `mobile/src/crypto/bytes.ts` 逐行对齐；base64 自己写而不靠平台 API，因为电脑侧
 * `src/shared/mobile-wire.ts` 只认**规范形**（带填充、末位没有冗余位、没有空白）——同一个密文
 * 只有一种写法。解码后重新编码要一字不差，否则算「不是这个形状」。
 *
 * UTF-8 用平台 `util.TextEncoder` / `util.TextDecoder`（fatal 模式：坏字节抛错、不吞成替换字符）。
 * 解码器 ignoreBOM = true：不解码时吞掉开头的 BOM，字节进什么、字符串就是什么。
 */
import { util } from '@kit.ArkTS';

const ALPHABET: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const ENCODER: util.TextEncoder = util.TextEncoder.create('utf-8');
const DECODER: util.TextDecoder = util.TextDecoder.create('utf-8', { fatal: true, ignoreBOM: true });

/** 字符串 → UTF-8 字节 */
export function utf8(text: string): Uint8Array {
  return ENCODER.encodeInto(text);
}

/** 严格解 UTF-8：坏字节回 null（不吞成替换字符） */
export function fromUtf8(bytes: Uint8Array): string | null {
  try {
    return DECODER.decodeToString(bytes);
  } catch (e) {
    return null;
  }
}

/** 按顺序拼接若干段字节 */
export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) {
    total += parts[i].length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    out.set(parts[i], offset);
    offset += parts[i].length;
  }
  return out;
}

/** 标准 base64（带填充，RFC 4648 §4） */
export function toBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63) +
      ALPHABET.charAt((n >> 6) & 63) + ALPHABET.charAt(n & 63);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63) + '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63) +
      ALPHABET.charAt((n >> 6) & 63) + '=';
  }
  return out;
}

/** base64 字符的 6 位值；不是字母表里的字符回 -1 */
function base64Value(code: number): number {
  if (code >= 0x41 && code <= 0x5a) {
    return code - 0x41;
  }
  if (code >= 0x61 && code <= 0x7a) {
    return code - 0x61 + 26;
  }
  if (code >= 0x30 && code <= 0x39) {
    return code - 0x30 + 52;
  }
  if (code === 0x2b) {
    return 62;
  }
  if (code === 0x2f) {
    return 63;
  }
  return -1;
}

const BASE64_SHAPE: RegExp = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * 规范形 base64 → 字节；写法不对（长度不是 4 的倍数、有字母表外字符、末位冗余位不为 0）回 null。
 */
export function fromBase64(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || !BASE64_SHAPE.test(text)) {
    return null;
  }
  let pad = 0;
  if (text.endsWith('==')) {
    pad = 2;
  } else if (text.endsWith('=')) {
    pad = 1;
  }
  const bodyLength = text.length - pad;
  for (let i = 0; i < bodyLength; i += 1) {
    if (text.charCodeAt(i) === 0x3d) {
      return null;
    }
  }
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let n = 0;
    for (let j = 0; j < 4; j += 1) {
      const code = text.charCodeAt(i + j);
      if (code === 0x3d) {
        n = n << 6;
      } else {
        const value = base64Value(code);
        if (value < 0) {
          return null;
        }
        n = (n << 6) | value;
      }
    }
    if (o < out.length) {
      out[o] = (n >> 16) & 0xff;
      o += 1;
    }
    if (o < out.length) {
      out[o] = (n >> 8) & 0xff;
      o += 1;
    }
    if (o < out.length) {
      out[o] = n & 0xff;
      o += 1;
    }
  }
  // 规范形：重新编码必须一字不差。末位冗余位不为 0 的写法（比如 QR== 与 QQ== 都解出同一个字节）
  // 在这里被拒——两端只认一种写法。
  return toBase64(out) === text ? out : null;
}

/** 小写十六进制 */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const part = bytes[i].toString(16);
    out += part.length === 1 ? '0' + part : part;
  }
  return out;
}

const HEX_SHAPE: RegExp = /^[0-9a-fA-F]*$/;

/** 十六进制 → 字节；写法不对抛出 */
export function fromHex(text: string): Uint8Array {
  if (text.length % 2 !== 0 || !HEX_SHAPE.test(text)) {
    throw new Error('bad hex');
  }
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(text.substring(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** 定长大端整数（只用于 8 字节的帧序号与 4 字节的协议字段） */
export function beBytes(value: number, length: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`value out of range: ${String(value)}`);
  }
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  if (rest !== 0) {
    throw new Error(`value does not fit in ${length} bytes: ${String(value)}`);
  }
  return out;
}

/** 常数时间比对：长度不同直接算不等（不提前退出逐字节比较） */
export function secretEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** 全是 0 字节？（X25519 的共享秘密全零 = 低阶点，不当成协商成功） */
export function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i];
  }
  return acc === 0;
}

/**
 * 字符串里的「字符数」与「有没有坏字符」。电脑侧 `mobile-wire.ts` 的口径：
 * - 控制字符（除多行文本允许 \n \r \t）拒；
 * - 孤立的代理项拒（JSON.parse 会放它进来，编码成 UTF-8 时变成乱码）；
 * - 长度按码点算（一个 emoji 算一个字符）。
 */
export function hasControlChars(text: string, multiline: boolean): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      continue;
    }
    if (multiline && (code === 0x0a || code === 0x0d || code === 0x09)) {
      continue;
    }
    return true;
  }
  return false;
}

/** 有孤立的代理项？（成对的高低位代理是合法的 emoji） */
export function hasUnpairedSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** 码点数（一个 emoji = 1） */
export function countChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}
