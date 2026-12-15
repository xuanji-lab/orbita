/**
 * 配对与信道的原语（鸿蒙端）——用 `@kit.CryptoArchitectureKit`（系统密码学）实现 `MOBILE_CRYPTO` 那一套：
 * X25519、HKDF-SHA256、HMAC-SHA256、scrypt、AES-256-GCM。
 *
 * 对拍对象是桌面侧 `src/main/mobile/crypto.ts`（`node:crypto`）与安卓端
 * `mobile/src/crypto/primitives.ts`（`@noble/*`）；定值向量见 `Vectors.ets`（照搬桌面
 * `src/main/mobile/crypto.test.ts` 的 VECTORS）。硬规矩照抄两端：
 * - GCM 的 tag 只认 16 字节、IV 只认 12 字节；长度在解密之前自己判。
 * - 认证没过就没有原文：解不开一律回 null，不吐半截明文。
 * - 对端公钥是低阶点 / 共享秘密全零：当成「认不出」（回 null），不给出共享秘密。
 * - 比对证明用常数时间。
 * - 系统密码学全是异步的：**取号与密封的顺序由 `Channel.ets` 的出站队列保证**，本文件只做纯运算。
 *
 * 与安卓端的差异（都是平台带来的）：
 * 1. X25519 没有「从原始 32 字节私钥直接构造」的入口：这里按标准把原始密钥包成 PKCS#8 / SPKI
 *    DER（各 16 / 12 字节前缀）再 `convertKey`，取回时从 DER 末尾切 32 字节。两端口径一致是因为
 *    DER 里存的就是那 32 字节，没有二次编码。
 * 2. GCM 的 tag 不另行返回：加密时把 `GcmParamsSpec.authTag` 传进去，`doFinal` 之后系统把算出的
 *    tag 写回这个字段（OpenHarmony 的既有用法），这里读回并拼在密文后面。
 * 3. HKDF 的「盐空」按 RFC 5869 传 32 个零字节：空盐与 HashLen 个零字节在 HMAC 里补块后等价，
 *    但系统 API 对空数组的接受度不明，显式补齐更稳。
 */
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import {
  beBytes,
  concatBytes,
  fromBase64,
  fromUtf8,
  isAllZero,
  secretEqual,
  utf8
} from './Bytes';

// ————————————————————————————————————————————————————————————————
// 常量（MOBILE_CRYPTO 的鸿蒙端快照）
// ————————————————————————————————————————————————————————————————

/** 公钥 / 私钥的长度（X25519 原始形） */
export const KEY_BYTES: number = 32;
/** 一次性种子 S 的字节数 */
export const SEED_BYTES: number = 32;
/** 盐（配对提议） */
export const SALT_BYTES: number = 16;
/** 新鲜数：`host.hello` 的 nonce 与手机的 pn */
export const NONCE_BYTES: number = 32;
/** AES-256-GCM 的 tag 长度（只认 16） */
export const TAG_BYTES: number = 16;
/** AES-256-GCM 的 IV 长度（只认 12） */
export const IV_BYTES: number = 12;
/** scrypt 参数：只接受这一组 */
export const KDF_N: number = 131072;
export const KDF_R: number = 8;
export const KDF_P: number = 1;
/** scrypt 的内存上限（官方公式 p*128*r + 32*r*(n+2)*4 = 134217728，留一点余量） */
export const SCRYPT_MAX_MEMORY: number = 134220800;

/** 配对证明：`Kp = HKDF(S, 盐空, "orbita-pair-proof")` */
export const PAIR_PROOF_INFO: string = 'orbita-pair-proof';
/** 配对确认：`Kc = HKDF(S, 盐空, "orbita-pair-confirm")` */
export const PAIR_CONFIRM_INFO: string = 'orbita-pair-confirm';
/** 配对时双方算的消息前缀 */
export const PAIR_PROOF_LABEL: string = 'orbita-pair-v1';
/** 握手密钥信息串 */
export const HELLO_INFO: string = 'orbita-hello-v1';
/** 信道密钥信息串 */
export const CHANNEL_INFO: string = 'orbita-channel-v1';
/** 加密帧 IV 的方向前缀（4 字节 ASCII） */
export const IV_DEVICE_TO_HOST: string = 'D2H>';
export const IV_HOST_TO_DEVICE: string = 'H2D>';

const EMPTY: Uint8Array = new Uint8Array(0);
const HKDF_ALG: string = 'HKDF|SHA256|EXTRACT_AND_EXPAND';
/** 备用算法名：个别版本只认不带派生模式的写法（两个都试，成功即用） */
const HKDF_ALG_ALT: string = 'HKDF|SHA256';
const AES_GCM: string = 'AES256|GCM|NoPadding';

/** X25519 私钥的 PKCS#8 DER 前缀（`30 2e 02 01 00 30 05 06 03 2b 65 6e 04 22 04 20`） */
const PKCS8_PREFIX: Uint8Array = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20
]);
/** X25519 公钥的 SPKI DER 前缀（`30 2a 30 05 06 03 2b 65 6e 03 21 00`） */
const SPKI_PREFIX: Uint8Array = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00
]);

export interface BoxKeyPair {
  privateRaw: Uint8Array;
  publicRaw: Uint8Array;
}

export interface KdfParams {
  name: string;
  N: number;
  r: number;
  p: number;
}

/** 加密帧的方向 */
export type Direction = 'deviceToHost' | 'hostToDevice';

// ————————————————————————————————————————————————————————————————
// X25519（原始 32 字节 ⇄ 系统密钥对象）
// ————————————————————————————————————————————————————————————————

/** DER 的末尾 `size` 字节就是原始密钥（长度正好等于原始长度时直接用它） */
function rawTail(encoded: Uint8Array, size: number): Uint8Array | null {
  if (encoded.length < size) {
    return null;
  }
  return encoded.slice(encoded.length - size);
}

async function priKeyOf(privateRaw: Uint8Array): Promise<cryptoFramework.PriKey | null> {
  if (privateRaw.length !== KEY_BYTES) {
    return null;
  }
  try {
    const generator = cryptoFramework.createAsyKeyGenerator('X25519');
    const pair = await generator.convertKey(null, { data: concatBytes([PKCS8_PREFIX, privateRaw]) });
    return pair.priKey;
  } catch (e) {
    console.error('hkdf alt2 failed: ' + JSON.stringify(e));
    return null;
  }
}

async function pubKeyOf(publicRaw: Uint8Array): Promise<cryptoFramework.PubKey | null> {
  if (publicRaw.length !== KEY_BYTES) {
    return null;
  }
  try {
    const generator = cryptoFramework.createAsyKeyGenerator('X25519');
    const pair = await generator.convertKey({ data: concatBytes([SPKI_PREFIX, publicRaw]) }, null);
    return pair.pubKey;
  } catch (e) {
    return null;
  }
}

/** 生成一对加密密钥（安全随机数；不从配对种子派生） */
export async function generateBoxKeyPair(): Promise<BoxKeyPair | null> {
  try {
    const generator = cryptoFramework.createAsyKeyGenerator('X25519');
    const pair = await generator.generateKeyPair();
    const privateRaw = rawTail(pair.priKey.getEncoded().data, KEY_BYTES);
    const publicRaw = rawTail(pair.pubKey.getEncoded().data, KEY_BYTES);
    if (privateRaw === null || publicRaw === null) {
      return null;
    }
    return { privateRaw, publicRaw };
  } catch (e) {
    return null;
  }
}

/**
 * 从原始 32 字节私钥推出公钥。先问系统要（`PriKey.getPubKey`）；拿不到就退回定义式
 * `X25519(priv, 9)`——基点是 32 字节里只有最低位为 9 的那个点，用一次密钥协商就能算出来。
 */
export async function boxPublicOf(privateRaw: Uint8Array): Promise<Uint8Array | null> {
  const pri = await priKeyOf(privateRaw);
  if (pri === null) {
    return null;
  }
  try {
    const pub = await pri.getPubKey();
    const encoded = pub.getEncoded().data;
    const raw = rawTail(encoded, KEY_BYTES);
    if (raw !== null) {
      return raw;
    }
  } catch (e) {
    // 落到下面的定义式
  }
  const base = new Uint8Array(KEY_BYTES);
  base[0] = 9;
  const basePub = await pubKeyOf(base);
  if (basePub === null) {
    return null;
  }
  try {
    const agreement = cryptoFramework.createKeyAgreement('X25519');
    const shared = await agreement.generateSecret(pri, basePub);
    return shared.data.length === KEY_BYTES ? shared.data : null;
  } catch (e) {
    return null;
  }
}

/**
 * X25519 共享秘密（原始 32 字节，直接进 HKDF）。长度不对、构造不出密钥、协商抛错、算出全零：
 * 一律回 null（调用方当成「认不出」）。
 */
export async function sharedSecret(privateRaw: Uint8Array, peerPublicRaw: Uint8Array): Promise<Uint8Array | null> {
  if (privateRaw.length !== KEY_BYTES || peerPublicRaw.length !== KEY_BYTES) {
    return null;
  }
  const pri = await priKeyOf(privateRaw);
  const pub = await pubKeyOf(peerPublicRaw);
  if (pri === null || pub === null) {
    return null;
  }
  try {
    const agreement = cryptoFramework.createKeyAgreement('X25519');
    const shared = await agreement.generateSecret(pri, pub);
    const bytes = shared.data;
    if (bytes.length !== KEY_BYTES || isAllZero(bytes)) {
      return null;
    }
    return bytes;
  } catch (e) {
    return null;
  }
}

// ————————————————————————————————————————————————————————————————
// HKDF / HMAC / 随机数
// ————————————————————————————————————————————————————————————————

/** RFC 5869 的「盐空」= HashLen（32）个零字节 */
function hkdfSalt(salt: Uint8Array): Uint8Array {
  return salt.length === 0 ? new Uint8Array(32) : salt;
}

async function hkdfWith(algName: string, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array | null> {
  const kdf = cryptoFramework.createKdf(algName);
  const spec: cryptoFramework.HKDFSpec = {
    algName: 'HKDF',
    key: ikm,
    salt: hkdfSalt(salt),
    info: info,
    keySize: length
  };
  const secret = await kdf.generateSecret(spec);
  return secret.data;
}

/** HKDF-SHA256。盐传长度为 0 的数组即「盐空」（内部补成 32 个零字节） */
export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number = 32): Promise<Uint8Array | null> {
  try {
    return await hkdfWith(HKDF_ALG, ikm, salt, info, length);
  } catch (e) {
    console.error('hkdf alt1 failed: ' + JSON.stringify(e));
  }
  try {
    return await hkdfWith(HKDF_ALG_ALT, ikm, salt, info, length);
  } catch (e) {
    return null;
  }
}

/** HMAC 的对称密钥对象：先问 HMAC 生成器，再退回 AES256（都只吃字节，密钥长度不变） */
async function hmacKeyOf(key: Uint8Array): Promise<cryptoFramework.SymKey | null> {
  try {
    return await cryptoFramework.createSymKeyGenerator('HMAC').convertKey({ data: key });
  } catch (e) {
    // 落到下面的 AES256
  }
  try {
    return await cryptoFramework.createSymKeyGenerator('AES256').convertKey({ data: key });
  } catch (e) {
    return null;
  }
}

/** HMAC-SHA256：分段喂与一次喂结果一样（定值向量里两条都验） */
export async function hmacSha256(key: Uint8Array, parts: Uint8Array[]): Promise<Uint8Array | null> {
  const symKey = await hmacKeyOf(key);
  if (symKey === null) {
    return null;
  }
  try {
    const mac = cryptoFramework.createMac('SHA256');
    await mac.init(symKey);
    for (let i = 0; i < parts.length; i += 1) {
      await mac.update({ data: parts[i] });
    }
    const out = await mac.doFinal();
    return out.data;
  } catch (e) {
    return null;
  }
}

/** 安全随机数 */
export async function secureRandom(length: number): Promise<Uint8Array | null> {
  try {
    const random = cryptoFramework.createRandom();
    const out = await random.generateRandom(length);
    return out.data.length === length ? out.data : null;
  } catch (e) {
    return null;
  }
}

// ————————————————————————————————————————————————————————————————
// AES-256-GCM
// ————————————————————————————————————————————————————————————————

async function aesKeyOf(key: Uint8Array): Promise<cryptoFramework.SymKey | null> {
  if (key.length !== 32) {
    return null;
  }
  try {
    const generator = cryptoFramework.createSymKeyGenerator('AES256');
    return await generator.convertKey({ data: key });
  } catch (e) {
    return null;
  }
}

/**
 * 加密：密文 ‖ 16 字节 tag。IV 只认 12 字节。
 * tag 由系统写回 `params.authTag`（OpenHarmony 的 GCM 用法），读回后拼在密文后面。
 */
export async function sealRaw(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array | null> {
  if (iv.length !== IV_BYTES) {
    return null;
  }
  const symKey = await aesKeyOf(key);
  if (symKey === null) {
    return null;
  }
  try {
    const cipher = cryptoFramework.createCipher(AES_GCM);
    const params: cryptoFramework.GcmParamsSpec = {
      algName: 'GcmParamsSpec',
      iv: { data: iv },
      aad: { data: aad },
      authTag: { data: new Uint8Array(TAG_BYTES) }
    };
    await cipher.init(cryptoFramework.CryptoMode.ENCRYPT_MODE, symKey, params);
    const out = await cipher.doFinal({ data: plaintext });
    // 两种平台行为都兼容：有的把 tag 附在 doFinal 的返回里，有的写回 params.authTag
    if (out.data.length === plaintext.length + TAG_BYTES) {
      return out.data;
    }
    const tag = params.authTag.data;
    if (tag.length !== TAG_BYTES) {
      return null;
    }
    return concatBytes([out.data, tag]);
  } catch (e) {
    return null;
  }
}

/** 解密：密文比一个 tag 还短、认证没过、长度不对，一律回 null（不吐半截明文） */
export async function openRaw(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array | null> {
  if (iv.length !== IV_BYTES || sealed.length < TAG_BYTES) {
    return null;
  }
  const body = sealed.slice(0, sealed.length - TAG_BYTES);
  const tag = sealed.slice(sealed.length - TAG_BYTES);
  const symKey = await aesKeyOf(key);
  if (symKey === null) {
    return null;
  }
  try {
    const cipher = cryptoFramework.createCipher(AES_GCM);
    const params: cryptoFramework.GcmParamsSpec = {
      algName: 'GcmParamsSpec',
      iv: { data: iv },
      aad: { data: aad },
      authTag: { data: tag }
    };
    await cipher.init(cryptoFramework.CryptoMode.DECRYPT_MODE, symKey, params);
    const out = await cipher.doFinal({ data: body });
    return out.data;
  } catch (e) {
    return null;
  }
}

/** 加密帧的 IV：4 字节方向前缀 ‖ 8 字节大端 seq（seq 从 1 起） */
export function frameIv(direction: Direction, seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error(`frame sequence out of range: ${String(seq)}`);
  }
  const prefix = utf8(direction === 'deviceToHost' ? IV_DEVICE_TO_HOST : IV_HOST_TO_DEVICE);
  return concatBytes([prefix, beBytes(seq, 8)]);
}

/** 密封一帧：AES-256-GCM(K, IV = 方向 ‖ seq, AAD = utf8(deviceId))，回 密文 ‖ 16 字节 tag */
export async function sealFrame(key: Uint8Array, direction: Direction, seq: number, aad: string, plaintext: string): Promise<Uint8Array | null> {
  return sealRaw(key, frameIv(direction, seq), utf8(aad), utf8(plaintext));
}

/** 开启一帧：解不开、不是合法 UTF-8 一律回 null */
export async function openFrame(key: Uint8Array, direction: Direction, seq: number, aad: string, ct: Uint8Array): Promise<string | null> {
  const plain = await openRaw(key, frameIv(direction, seq), utf8(aad), ct);
  if (plain === null) {
    return null;
  }
  return fromUtf8(plain);
}

// ————————————————————————————————————————————————————————————————
// 配对
// ————————————————————————————————————————————————————————————————

/** 电脑发来的 kdf 参数是不是契约那一组（别的一律不认：参数由对面定就等于让对面降低猜码成本） */
export function acceptKdf(kdf: KdfParams | null): boolean {
  if (kdf === null) {
    return false;
  }
  return kdf.name === 'scrypt' && kdf.N === KDF_N && kdf.r === KDF_R && kdf.p === KDF_P;
}

/** `keyPin = scrypt(utf8(code), salt, N, r, p, 32)`；参数写死，不接受对面调整 */
export async function derivePinKey(code: string, salt: Uint8Array): Promise<Uint8Array | null> {
  try {
    const kdf = cryptoFramework.createKdf('SCRYPT');
    const spec: cryptoFramework.ScryptSpec = {
      algName: 'SCRYPT',
      passphrase: utf8(code),
      salt: salt,
      n: KDF_N,
      r: KDF_R,
      p: KDF_P,
      maxMemory: SCRYPT_MAX_MEMORY,
      keySize: 32
    };
    const secret = await kdf.generateSecret(spec);
    return secret.data.length === 32 ? secret.data : null;
  } catch (e) {
    return null;
  }
}

/** 用 keyPin 解开 `box` 得到种子 S；配对码不对（认证过不了）回 null——此时不要发 `pair.prove` */
export async function openPairingBox(box: Uint8Array, iv: Uint8Array, keyPin: Uint8Array): Promise<Uint8Array | null> {
  if (iv.length !== IV_BYTES || box.length !== SEED_BYTES + TAG_BYTES) {
    return null;
  }
  return openRaw(keyPin, iv, EMPTY, box);
}

export interface PairMessageInput {
  offerId: string;
  salt: Uint8Array;
  iv: Uint8Array;
  box: Uint8Array;
  hostBoxPublic: Uint8Array;
  deviceBoxPublic: Uint8Array;
  deviceName: string;
}

/** 配对时双方算的消息 M：定长字段在前、名字在最后，拼接无歧义 */
export function pairMessage(input: PairMessageInput): Uint8Array {
  return concatBytes([
    utf8(PAIR_PROOF_LABEL),
    utf8(input.offerId),
    input.salt,
    input.iv,
    input.box,
    input.hostBoxPublic,
    input.deviceBoxPublic,
    utf8(input.deviceName)
  ]);
}

/** 手机的证明：`HMAC-SHA256(Kp, M)`，`Kp = HKDF(S, 盐空, "orbita-pair-proof")` */
export async function pairProofOf(seed: Uint8Array, message: Uint8Array): Promise<Uint8Array | null> {
  const key = await hkdfSha256(seed, EMPTY, utf8(PAIR_PROOF_INFO));
  if (key === null) {
    return null;
  }
  return hmacSha256(key, [message]);
}

/** 电脑的确认：`HMAC-SHA256(Kc, M ‖ utf8(deviceId))`，`Kc = HKDF(S, 盐空, "orbita-pair-confirm")` */
export async function hostProofOf(seed: Uint8Array, message: Uint8Array, deviceId: string): Promise<Uint8Array | null> {
  const key = await hkdfSha256(seed, EMPTY, utf8(PAIR_CONFIRM_INFO));
  if (key === null) {
    return null;
  }
  return hmacSha256(key, [message, utf8(deviceId)]);
}

/** 验电脑回的 hostProof（常数时间）。验不过 = 对面不是拿着同一个种子的那台电脑 */
export async function verifyHostProof(hostProofB64: string, seed: Uint8Array, message: Uint8Array, deviceId: string): Promise<boolean> {
  const got = fromBase64(hostProofB64);
  if (got === null || got.length !== 32) {
    return false;
  }
  const expected = await hostProofOf(seed, message, deviceId);
  if (expected === null) {
    return false;
  }
  return secretEqual(got, expected);
}

// ————————————————————————————————————————————————————————————————
// 握手与信道
// ————————————————————————————————————————————————————————————————

/** 握手密钥 `Kh = HKDF(DH, 盐 = nonce, info = "orbita-hello-v1", 32)` */
export async function helloKey(shared: Uint8Array, nonce: Uint8Array): Promise<Uint8Array | null> {
  return hkdfSha256(shared, nonce, utf8(HELLO_INFO));
}

/** 信道密钥 `K = HKDF(DH, 盐 = nonce ‖ pn ‖ utf8(deviceId), info = "orbita-channel-v1", 32)` */
export async function channelKey(shared: Uint8Array, nonce: Uint8Array, pn: Uint8Array, deviceId: string): Promise<Uint8Array | null> {
  return hkdfSha256(shared, concatBytes([nonce, pn, utf8(deviceId)]), utf8(CHANNEL_INFO));
}
