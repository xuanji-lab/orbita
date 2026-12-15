/**
 * 定值向量（鸿蒙端）：照搬桌面 `src/main/mobile/crypto.test.ts` 的 `VECTORS`，逐条搬成 ArkTS 常量，
 * 并提供一个跑完全部的运行器给「探针」页用。
 *
 * 为什么要有这一份：两端的密码学实现完全不同（桌面 `node:crypto`、安卓 `@noble/*`、鸿蒙
 * `@kit.CryptoArchitectureKit`），只有**逐字节**对得上才算实现对了。输入全部是确定性的：
 * X25519 用 RFC 7748 §6.1 的密钥对，HKDF 用 RFC 5869 Test Case 1，HMAC 用 RFC 4231 Test Case 2，
 * 其余是桌面测试里那组固定字节。
 *
 * 运行器的输出是给人看的：每条 `名称 pass/fail（期望 vs 实际）`，失败能看出是哪一条、哪一步。
 * scrypt 一条要几百毫秒（真参数 N=2^17），跑一轮约 1 秒。
 */
import { fromBase64, fromHex, fromUtf8, toBase64, toHex, utf8 } from './Bytes';
import {
  acceptKdf,
  boxPublicOf,
  channelKey,
  derivePinKey,
  frameIv,
  helloKey,
  hkdfSha256,
  hmacSha256,
  hostProofOf,
  openFrame,
  openPairingBox,
  pairMessage,
  pairProofOf,
  sealFrame,
  sharedSecret,
  verifyHostProof
} from './Crypto';
import { PhoneChannel } from './Channel';
import { HostFrame, SessionSummary, pairProveOf, pairStartOf, parseHostFrame, parseSealedPayload, sessionsOf, tailLoadOf } from './Wire';

// ————————————————————————————————————————————————————————————————
// 定值向量（与桌面 crypto.test.ts 的 VECTORS 逐项一致）
// ————————————————————————————————————————————————————————————————

/** RFC 7748 §6.1 的 a：电脑的私钥 */
export const HOST_PRIVATE: string = '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a';
/** RFC 7748 §6.1 的 A：电脑的公钥 */
export const HOST_PUBLIC: string = '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a';
/** RFC 7748 §6.1 的 b：手机的私钥 */
export const DEVICE_PRIVATE: string = '5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb';
/** RFC 7748 §6.1 的 B：手机的公钥 */
export const DEVICE_PUBLIC: string = 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f';
/** 配对码 */
export const CODE: string = '246813';
/** 16 字节盐：0x11 起 */
export const SALT: string = '1112131415161718191a1b1c1d1e1f20';
/** 12 字节 IV：0x22 起 */
export const IV: string = '22232425262728292a2b2c2d';
/** 种子 S：0x00 起的 32 字节 */
export const SEED: string = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
/** 配对码 → keyPin（scrypt N=2^17 r=8 p=1） */
export const KEY_PIN: string = '2e8a15079d813694a0512abe491acacab70c13f911fa6480b66f1f771ba698bf';
/** 被配对码包起来的种子：32 字节密文 ‖ 16 字节 tag */
export const BOX: string = 'ece9b0909141525deefc72b7a7d8fb0f3a707ca0e0a19470b4f0d5a7041bf79702234f736d0618c33e9dd3c436214551';
export const OFFER_ID: string = '0123456789abcdef0123456789abcdef';
export const DEVICE_ID: string = 'fedcba9876543210fedcba9876543210';
export const DEVICE_NAME: string = 'wafo 的 Pixel';
/** 配对消息 M */
export const MESSAGE: string = '6f72626974612d706169722d76313031323334353637383961626364656630313233343536373839616263646566' +
  '1112131415161718191a1b1c1d1e1f20' +
  '22232425262728292a2b2c2d' +
  'ece9b0909141525deefc72b7a7d8fb0f3a707ca0e0a19470b4f0d5a7041bf79702234f736d0618c33e9dd3c436214551' +
  '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a' +
  'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f' +
  '7761666f20e79a8420506978656c';
/** 手机的证明：HMAC-SHA256(Kp, M) */
export const PROOF: string = '920030ae7aad22bece5be343b268b509be3c557de36c704748fae913399234ca';
/** 电脑的确认：HMAC-SHA256(Kc, M ‖ utf8(deviceId)) */
export const HOST_PROOF: string = '3095a454ba8408ae9350712c685a16e0efa082a703b535353f6c65e358e82e41';
/** RFC 7748 §6.1 的共享秘密 K */
export const DH: string = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
/** 电脑的新鲜数：32 字节，0x33 起 */
export const NONCE: string = '333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152';
/** 手机的新鲜数：32 字节，0x44 起 */
export const PN: string = '4445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60616263';
export const HELLO_KEY: string = 'e418e76918fb0f7dafe466100c9a9a9b5a60c04704881ba00a866bae8340d612';
export const CHANNEL_KEY: string = '829c3f3dc4c0665a27e64661f0c81c0f1603324c593669565b6622543fcd6fd7';
export const HELLO_BODY: string = '{"pn":"REVGR0hJSktMTU5PUFFSU1RVVldYWVpbXF1eX2BhYmM=","name":"wafo 的 Pixel"}';
export const HELLO_FRAME: string = 'Iz2qU7Qiif04EkrMdfUS2hqC55GtE7VBy6Pqt1dYTHS6KQXhnBloA3ZIT8EjnqUzeXsMYU8NrD2IP89jtNgIWAk4uHUNggbJjsVfLPey6tKU3W6XlfS2rWYfUrl/';
/** 握手应答的明文 */
export const HANDSHAKE_BODY: string = '{"id":1,"ok":true,"result":{"host":{"name":"wafo 的 MacBook","protocol":1},"protocol":1}}';
export const HANDSHAKE_REPLY: string = 'n88KCDtTjhxZqwfFKU/7HKVfbAVyl1gZxb/thjmzJQUQmetftu6OQj+4mXyrzGvMasVFwKSuSrckI68oCroEEzBnWBD4X3lV0QoOqtfq0g4Oz7qVyd7/AT/gGg7xEBIM6c/n3/gdro0Svg==';
export const PING_BODY: string = '{"id":1,"method":"ping"}';
export const PING: string = '05+F0Iho5AaqujS4mQU/L3lLHCkJ3QFTzSdqeYfQ85kOPBBDcmDipA==';
export const PONG_BODY: string = '{"id":1,"ok":true,"result":{"now":1700000000000}}';
export const PONG: string = 'iR6oRy0XV2pP1qMpOSjNs6PZKAEaYugYqo4nteSKkkMNGKFT7JVpe2TFEBNxyAy7iBJWuR8C1/30zTUnfPWZbxg=';
export const LIST_BODY: string = '{"id":2,"method":"sessions.list"}';
export const LIST: string = 'gttASOb/oqgqM72SyHXYEmkDI2VUFfeCJcDoEAoqIVuTyYotc7nxW5wcWF7BpvTndQ==';

/** HKDF-SHA256 RFC 5869 Test Case 1 */
const HKDF_IKM: string = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b';
const HKDF_SALT: string = '000102030405060708090a0b0c';
const HKDF_INFO: string = 'f0f1f2f3f4f5f6f7f8f9';
const HKDF_OKM: string = '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf';
/** HMAC-SHA256 RFC 4231 Test Case 2 */
const HMAC_KEY: string = 'Jefe';
const HMAC_DATA: string = 'what do ya want for nothing?';
const HMAC_OK: string = '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';

// ————————————————————————————————————————————————————————————————
// 运行器
// ————————————————————————————————————————————————————————————————

export interface VectorResult {
  name: string;
  pass: boolean;
  expected: string;
  actual: string;
  /** 哪一步（组名 / 失败原因） */
  detail: string;
}

function resultOf(name: string, expected: string, actual: string, detail: string): VectorResult {
  const pass = expected === actual;
  return { name, pass, expected: short(expected), actual: short(actual), detail };
}

function hexOf(bytes: Uint8Array | null): string {
  return bytes === null ? '(null)' : toHex(bytes);
}

function b64Of(bytes: Uint8Array | null): string {
  return bytes === null ? '(null)' : toBase64(bytes);
}

function short(text: string): string {
  return text.length <= 48 ? text : text.substring(0, 48) + '…';
}

function failOf(name: string, detail: string, error: Object): VectorResult {
  const message = error instanceof Error ? error.message : String(error);
  return { name, pass: false, expected: '(不抛错)', actual: short(message), detail };
}

/** 每组一个 try/catch：一组抛错只记一条 fail，不影响后面的组 */
async function guard(results: VectorResult[], group: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    results.push(failOf(`${group}（抛错）`, group, e as Object));
  }
}


function bytesOf(fill: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  out.fill(fill);
  return out;
}

export async function runVectors(): Promise<VectorResult[]> {
  const results: VectorResult[] = [];
  const hostPublic = fromHex(HOST_PUBLIC);
  const hostPrivate = fromHex(HOST_PRIVATE);
  const devicePublic = fromHex(DEVICE_PUBLIC);
  const devicePrivate = fromHex(DEVICE_PRIVATE);
  const deviceId = DEVICE_ID;
  const nonce = fromHex(NONCE);
  const pn = fromHex(PN);
  const salt = fromHex(SALT);
  const iv = fromHex(IV);
  const box = fromHex(BOX);
  const seed = fromHex(SEED);

  // ———— 字节工具 ————
  await guard(results, '字节工具', async (): Promise<void> => {
    results.push(resultOf('base64 编码', 'ERITFBUWFxgZGhscHR4fIA==', toBase64(salt), 'salt 0x11 起 16 字节'));
    const decodedSalt = fromBase64('ERITFBUWFxgZGhscHR4fIA==');
    results.push(resultOf('base64 解码', SALT, decodedSalt === null ? '(null)' : toHex(decodedSalt), '规范形 salt'));
    const bad = fromBase64('QR==');
    results.push(resultOf('base64 非规范末位拒', '(null)', bad === null ? '(null)' : toHex(bad), 'QR== 与 QQ== 解出同一字节，只认后者'));
    const okQq = fromBase64('QQ==');
    results.push(resultOf('base64 规范形 QQ==', '41', okQq === null ? '(null)' : toHex(okQq), '规范形末位'));
    const badUtf8 = fromUtf8(new Uint8Array([0xff, 0xfe]));
    results.push(resultOf('UTF-8 严格解码', '(null)', badUtf8 === null ? '(null)' : badUtf8, '坏字节不吞成替换字符'));
  });

  // ———— X25519（RFC 7748 §6.1） ————
  await guard(results, 'X25519', async (): Promise<void> => {
    const hostPub = await boxPublicOf(hostPrivate);
    results.push(resultOf('X25519 私钥→公钥（电脑）', HOST_PUBLIC, hexOf(hostPub), 'RFC 7748 §6.1 a→A'));
    const devPub = await boxPublicOf(devicePrivate);
    results.push(resultOf('X25519 私钥→公钥（手机）', DEVICE_PUBLIC, hexOf(devPub), 'RFC 7748 §6.1 b→B'));
    const dh1 = await sharedSecret(devicePrivate, hostPublic);
    results.push(resultOf('X25519 共享秘密（手机算）', DH, hexOf(dh1), 'X25519(b, A)'));
    const dh2 = await sharedSecret(hostPrivate, devicePublic);
    results.push(resultOf('X25519 共享秘密（电脑算）', DH, hexOf(dh2), 'X25519(a, B)'));
    const lowOrder = await sharedSecret(devicePrivate, new Uint8Array(32));
    results.push(resultOf('X25519 低阶点拒', '(null)', lowOrder === null ? '(null)' : toHex(lowOrder), '全零公钥'));
    const shortKey = await sharedSecret(devicePrivate, bytesOf(1, 31));
    results.push(resultOf('X25519 长度不对拒', '(null)', shortKey === null ? '(null)' : toHex(shortKey), '31 字节公钥'));
  });

  // ———— HKDF / HMAC ————
  await guard(results, 'HKDF / HMAC', async (): Promise<void> => {
    const ikm = new Uint8Array(22);
    ikm.fill(0x0b);
    const okm = await hkdfSha256(ikm, fromHex(HKDF_SALT), fromHex(HKDF_INFO), 32);
    results.push(resultOf('HKDF-SHA256 RFC 5869 TC1', HKDF_OKM, hexOf(okm), 'L=32'));
    const mac = await hmacSha256(utf8(HMAC_KEY), [utf8(HMAC_DATA)]);
    results.push(resultOf('HMAC-SHA256 RFC 4231 TC2', HMAC_OK, hexOf(mac), '一次喂'));
    const macSplit = await hmacSha256(utf8(HMAC_KEY), [utf8('what do ya want '), utf8('for nothing?')]);
    results.push(resultOf('HMAC-SHA256 分段喂', HMAC_OK, hexOf(macSplit), 'update 两次'));
  });

  // ———— scrypt（真参数） ————
  await guard(results, 'scrypt', async (): Promise<void> => {
    const keyPin = await derivePinKey(CODE, salt);
    results.push(resultOf('scrypt keyPin', KEY_PIN, hexOf(keyPin), 'N=2^17 r=8 p=1'));
    const opened = keyPin === null ? null : await openPairingBox(box, iv, keyPin);
    results.push(resultOf('配对 box 解出种子', SEED, hexOf(opened), 'AES-256-GCM、无 AAD'));
    const wrong = await derivePinKey('000000', salt);
    const wrongSeed = wrong === null ? null : await openPairingBox(box, iv, wrong);
    results.push(resultOf('配对码不对解不开', '(null)', wrongSeed === null ? '(null)' : toHex(wrongSeed), '认证过不了'));
  });

  // ———— 配对证明 ————
  await guard(results, '配对证明', async (): Promise<void> => {
    const message = pairMessage({
      offerId: OFFER_ID,
      salt,
      iv,
      box,
      hostBoxPublic: hostPublic,
      deviceBoxPublic: devicePublic,
      deviceName: DEVICE_NAME
    });
    results.push(resultOf('配对消息 M', MESSAGE, toHex(message), '定长字段在前、名字在最后'));
    const proof = await pairProofOf(seed, message);
    results.push(resultOf('手机证明 proof', PROOF, hexOf(proof), 'HMAC(Kp, M)'));
    const hostProof = await hostProofOf(seed, message, deviceId);
    results.push(resultOf('电脑确认 hostProof', HOST_PROOF, hexOf(hostProof), 'HMAC(Kc, M‖deviceId)'));
    const verified = await verifyHostProof(toBase64(fromHex(HOST_PROOF)), seed, message, deviceId);
    results.push(resultOf('验 hostProof（对的种子）', 'true', String(verified), '常数时间比对'));
    const wrongSeed = fromHex(SEED);
    wrongSeed[31] = wrongSeed[31] ^ 0x01;
    const rejected = await verifyHostProof(toBase64(fromHex(HOST_PROOF)), wrongSeed, message, deviceId);
    results.push(resultOf('验 hostProof（坏种子）', 'false', String(rejected), '改一位种子'));
  });

  // ———— 握手与信道 ————
  await guard(results, '握手与信道', async (): Promise<void> => {
    const dh = await sharedSecret(devicePrivate, hostPublic);
    const kh = dh === null ? null : await helloKey(dh, nonce);
    results.push(resultOf('握手密钥 Kh', HELLO_KEY, hexOf(kh), 'HKDF(DH, 盐=nonce)'));
    const key = dh === null ? null : await channelKey(dh, nonce, pn, deviceId);
    results.push(resultOf('信道密钥 K', CHANNEL_KEY, hexOf(key), 'HKDF(DH, 盐=nonce‖pn‖deviceId)'));
    const helloBody = `{"pn":"${toBase64(pn)}","name":"${DEVICE_NAME}"}`;
    results.push(resultOf('hello 明文', HELLO_BODY, helloBody, 'pn 与 name 的顺序'));
    if (kh !== null) {
      const helloCt = await sealFrame(kh, 'deviceToHost', 1, deviceId, helloBody);
      results.push(resultOf('hello 帧密文', HELLO_FRAME, b64Of(helloCt), 'Kh、seq=1'));
      const replyCt = await sealFrame(kh, 'hostToDevice', 1, deviceId, HANDSHAKE_BODY);
      results.push(resultOf('握手应答密文', HANDSHAKE_REPLY, b64Of(replyCt), 'Kh、电脑方向 seq=1'));
      const openedHello = helloCt === null ? null : await openFrame(kh, 'deviceToHost', 1, deviceId, helloCt);
      results.push(resultOf('hello 帧解得开', HELLO_BODY, openedHello === null ? '(null)' : openedHello, '反方向'));
    }
    if (key !== null) {
      const ping = await sealFrame(key, 'deviceToHost', 1, deviceId, PING_BODY);
      results.push(resultOf('数据帧 ping（seq 1）', PING, b64Of(ping), 'K、手机方向'));
      const list = await sealFrame(key, 'deviceToHost', 2, deviceId, LIST_BODY);
      results.push(resultOf('数据帧 list（seq 2）', LIST, b64Of(list), 'K、手机方向'));
      const pong = await sealFrame(key, 'hostToDevice', 1, deviceId, PONG_BODY);
      results.push(resultOf('数据帧 pong（电脑方向）', PONG, b64Of(pong), 'K、电脑方向'));
      const opened = pong === null ? null : await openFrame(key, 'hostToDevice', 1, deviceId, pong);
      results.push(resultOf('pong 解得开', PONG_BODY, opened === null ? '(null)' : opened, '反方向'));
    }
  });

  // ———— 解密的硬规矩 ————
  await guard(results, '解密硬规矩', async (): Promise<void> => {
    const dh = await sharedSecret(devicePrivate, hostPublic);
    const key = dh === null ? null : await channelKey(dh, nonce, pn, deviceId);
    if (key === null) {
      results.push(resultOf('解密硬规矩', '(有值)', '(null)', 'K 派生失败'));
      return;
    }
    const sealed = await sealFrame(key, 'deviceToHost', 1, deviceId, '机密');
    if (sealed === null) {
      results.push(resultOf('解密硬规矩', '(有值)', '(null)', '密封失败'));
      return;
    }
    const flipped = sealed.slice(0);
    flipped[0] = flipped[0] ^ 0x01;
    const bad = await openFrame(key, 'deviceToHost', 1, deviceId, flipped);
    results.push(resultOf('改一字节解不开', '(null)', bad === null ? '(null)' : bad, '认证失败'));
    const shortTag = sealed.slice(0, sealed.length - 4);
    const badTag = await openFrame(key, 'deviceToHost', 1, deviceId, shortTag);
    results.push(resultOf('tag 截短解不开', '(null)', badTag === null ? '(null)' : badTag, 'tag 只认 16 字节'));
    const tooShort = await openFrame(key, 'deviceToHost', 1, deviceId, sealed.slice(0, 15));
    results.push(resultOf('密文比 tag 短解不开', '(null)', tooShort === null ? '(null)' : tooShort, '15 字节'));
    const wrongSeq = await openFrame(key, 'deviceToHost', 2, deviceId, sealed);
    results.push(resultOf('seq 不对解不开', '(null)', wrongSeq === null ? '(null)' : wrongSeq, 'seq=1 的帧按 2 开'));
    const wrongDirection = await openFrame(key, 'hostToDevice', 1, deviceId, sealed);
    results.push(resultOf('方向不对解不开', '(null)', wrongDirection === null ? '(null)' : wrongDirection, 'D2H 的帧按 H2D 开'));
    const wrongAad = await openFrame(key, 'deviceToHost', 1, '0'.repeat(32), sealed);
    results.push(resultOf('AAD 不对解不开', '(null)', wrongAad === null ? '(null)' : wrongAad, '换 deviceId'));
    let threw = 'no-throw';
    try {
      frameIv('deviceToHost', 0);
    } catch (e) {
      threw = 'threw';
    }
    results.push(resultOf('seq 0 密封直接抛', 'threw', threw, 'frameIv 的范围检查'));
    const emptySealed = await sealFrame(key, 'hostToDevice', 9, deviceId, '');
    const emptyOpen = emptySealed === null ? null : await openFrame(key, 'hostToDevice', 9, deviceId, emptySealed);
    results.push(resultOf('空明文帧（平台行为）', emptySealed === null ? '(null)' : '', emptyOpen === null ? '(null)' : emptyOpen,
      emptySealed === null ? '平台不接受空明文' : '密文正好一个 tag'));
  });

  // ———— 每条连接一把钥匙 ————
  await guard(results, '每条连接一把钥匙', async (): Promise<void> => {
    const dh = await sharedSecret(devicePrivate, hostPublic);
    if (dh === null) {
      results.push(resultOf('每条连接一把钥匙', '(有值)', '(null)', 'DH 失败'));
      return;
    }
    const nonce2 = bytesOf(0x55, 32);
    const pn2 = bytesOf(0x66, 32);
    const kh1 = await helloKey(dh, nonce);
    const kh2 = await helloKey(dh, nonce2);
    results.push(resultOf('换新鲜数 Kh 就变', 'different', hexOf(kh1) === hexOf(kh2) ? 'same' : 'different', 'nonce vs nonce2'));
    const k1 = await channelKey(dh, nonce, pn, deviceId);
    const k2 = await channelKey(dh, nonce2, pn2, deviceId);
    results.push(resultOf('换新鲜数 K 就变', 'different', hexOf(k1) === hexOf(k2) ? 'same' : 'different', 'nonce‖pn'));
    const oldHello = fromBase64(HELLO_FRAME);
    const replay = kh2 === null || oldHello === null ? null : await openFrame(kh2, 'deviceToHost', 1, deviceId, oldHello);
    results.push(resultOf('旧连接录下的 hello 解不开', '(null)', replay === null ? '(null)' : replay, '重放'));
    const oldPing = fromBase64(PING);
    const replayPing = k2 === null || oldPing === null ? null : await openFrame(k2, 'deviceToHost', 1, deviceId, oldPing);
    results.push(resultOf('旧连接录下的数据帧解不开', '(null)', replayPing === null ? '(null)' : replayPing, '重放'));
    const otherDevice = await channelKey(dh, nonce, pn, '0'.repeat(32));
    results.push(resultOf('deviceId 进盐', 'different', hexOf(otherDevice) === hexOf(k1) ? 'same' : 'different', '换设备 id'));
  });

  // ———— Channel：hello / 握手 / 序列 ————
  await guard(results, 'Channel', async (): Promise<void> => {
    const dh = await sharedSecret(devicePrivate, hostPublic);
    if (dh === null) {
      results.push(resultOf('Channel', '(有值)', '(null)', 'DH 失败'));
      return;
    }
    const channel = new PhoneChannel(deviceId, dh);
    const hello = await channel.hello({
      hostNonce: toBase64(nonce),
      requestId: 1,
      name: DEVICE_NAME,
      pn: pn
    });
    results.push(resultOf('Channel hello 帧', HELLO_FRAME, hello === null ? '(null)' : hello.ct, 'seq=1、id=1'));
    results.push(resultOf('Channel hello 的 n/d', '1/fedcba9876543210fedcba9876543210',
      hello === null ? '(null)' : `${hello.n}/${hello.d}`, 'hello 必须是 1'));
    if (hello === null) {
      return;
    }
    const replyCt = await sealFrame(fromHex(HELLO_KEY), 'hostToDevice', 1, deviceId, HANDSHAKE_BODY);
    const replyText = `{"v":1,"d":"${deviceId}","n":1,"ct":"${replyCt === null ? '' : toBase64(replyCt)}"}`;
    const replyFrame: HostFrame | null = parseHostFrame(replyText);
    const outcome = replyFrame === null ? null : await channel.acceptHandshake(replyFrame);
    results.push(resultOf('Channel 握手应答', 'true/wafo 的 MacBook',
      outcome === null ? '(null)' : `${outcome.ok}/${outcome.host === null ? '(null)' : outcome.host.name}`, '核对 d、n=1、解得开'));
    results.push(resultOf('Channel 握手后 isOpen', 'true', String(channel.isOpen), '派生 K'));
    // 出站：并发三个请求，队列必须按调用顺序发号 1、2、3
    const first = channel.sealOutbound(PING_BODY);
    const second = channel.sealOutbound(LIST_BODY);
    const third = channel.sealOutbound('{"id":3,"method":"stop"}');
    const frames = await Promise.all([first, second, third]);
    const seqs = frames.map((frame): string => frame === null ? 'null' : String(frame.n)).join(',');
    results.push(resultOf('Channel 出站串行队列', '1,2,3', seqs, '并发调用按调用顺序取号'));
    results.push(resultOf('Channel 出站第一帧', PING, frames[0] === null ? '(null)' : frames[0].ct, 'K 与 seq 都对'));
    results.push(resultOf('Channel 出站第二帧', LIST, frames[1] === null ? '(null)' : frames[1].ct, 'K 与 seq 都对'));
    // 入站：seq 必须恰好 +1
    const channelKeyNow = await channelKey(dh, nonce, pn, deviceId);
    if (channelKeyNow !== null) {
      const body2 = '{"id":2,"ok":true,"result":{"now":1}}';
      const ct2 = await sealFrame(channelKeyNow, 'hostToDevice', 2, deviceId, body2);
      const inbound1 = parseHostFrame(`{"v":1,"n":1,"ct":"${PONG}"}`);
      const opened1 = inbound1 === null ? null : await channel.openInbound(inbound1);
      results.push(resultOf('Channel 入站 seq 1', PONG_BODY, opened1 === null ? '(null)' : opened1, '电脑方向 seq=1'));
      const jump = parseHostFrame(`{"v":1,"n":3,"ct":"${PONG}"}`);
      const openedJump = jump === null ? null : await channel.openInbound(jump);
      results.push(resultOf('Channel 入站跳号拒', '(null)', openedJump === null ? '(null)' : openedJump, '1 之后直接 3'));
      const inbound2 = parseHostFrame(`{"v":1,"n":2,"ct":"${ct2 === null ? '' : toBase64(ct2)}"}`);
      const opened2 = inbound2 === null ? null : await channel.openInbound(inbound2);
      results.push(resultOf('Channel 入站 seq 2 可开', body2, opened2 === null ? '(null)' : opened2, '跳号那一帧不推进 recvSeq'));
      const repeat = inbound2;
      const openedRepeat = repeat === null ? null : await channel.openInbound(repeat);
      results.push(resultOf('Channel 入站重号拒', '(null)', openedRepeat === null ? '(null)' : openedRepeat, '2 再收一次'));
      results.push(resultOf('Channel 入站序号', '2', String(channel.receivedSequence), '最后收下的是 2'));
    }
  });

  // ———— Wire（入站校验） ————
  await guard(results, 'Wire', async (): Promise<void> => {
    const helloFrame = parseHostFrame('{"v":1,"type":"host.hello","nonce":"abc"}');
    results.push(resultOf('Wire host.hello', 'hostHello/abc',
      helloFrame === null ? '(null)' : `${helloFrame.kind}/${helloFrame.nonce}`, '明文段第一帧'));
    const badVersion = parseHostFrame('{"v":2,"type":"host.hello","nonce":"abc"}');
    results.push(resultOf('Wire 版本不对', '(null)', badVersion === null ? '(null)' : badVersion.kind, 'v=2'));
    const oversized = 'x'.repeat(384 * 1024 + 1);
    const tooBig = parseHostFrame(oversized);
    results.push(resultOf('Wire 单帧上限 384KB', '(null)', tooBig === null ? '(null)' : tooBig.kind, '线上字节超限'));
    const sealedFrame = parseHostFrame('{"v":1,"n":1,"ct":"AAAA"}');
    results.push(resultOf('Wire 加密帧外壳', 'sealed/1', sealedFrame === null ? '(null)' : `${sealedFrame.kind}/${sealedFrame.n}`, 'n 与 ct'));
    const reply = parseSealedPayload('{"id":7,"ok":true,"result":{"now":5}}');
    results.push(resultOf('Wire 密文应答', 'reply/7/true',
      reply === null ? '(null)' : `${reply.kind}/${reply.id}/${reply.ok}`, 'id 与 ok'));
    const notification = parseSealedPayload('{"event":"tail.changed","params":{"sessionId":"s1","rev":3}}');
    results.push(resultOf('Wire 密文通知', 'notification/tail.changed/s1/3',
      notification === null ? '(null)' : `${notification.kind}/${notification.event}/${notification.sessionId}/${notification.rev}`, 'tail.changed'));
    const shutdown = parseSealedPayload('{"event":"host.shutdown","params":{}}');
    results.push(resultOf('Wire host.shutdown', 'notification/host.shutdown',
      shutdown === null ? '(null)' : `${shutdown.kind}/${shutdown.event}`, '电脑要退出'));
    const mixed = JSON.parse('[{"id":"a","title":"t","workspaceId":null,"workspaceName":null,"state":"idle","lastLine":null,"updatedAt":0,"childrenRunning":0},{"id":"b"}]') as Object[];
    const sessions: SessionSummary[] = sessionsOf(mixed);
    results.push(resultOf('Wire 坏一条只丢一条', '1', String(sessions.length), '两条里第二条缺字段'));
    const tail = tailLoadOf(JSON.parse('{"entries":[{"id":"e1","at":1,"kind":"user","text":"hi","images":2}],"hasMore":false,"rev":4}') as Object);
    results.push(resultOf('Wire tail.load', '1/false/4',
      tail === null ? '(null)' : `${tail.entries.length}/${tail.hasMore}/${tail.rev}`, 'TailEntry 形状'));
    const offerJson = `{"offerId":"${OFFER_ID}","expiresAt":1700000000000,"kdf":{"name":"scrypt","N":131072,"r":8,"p":1},"salt":"${toBase64(salt)}","iv":"${toBase64(iv)}","box":"${BOX}","hostBoxPublic":"${HOST_PUBLIC}"}`;
    const offer = pairStartOf(JSON.parse(offerJson) as Object);
    results.push(resultOf('Wire pair.start 结果', 'true/true',
      offer === null ? '(null)' : `${acceptKdf(offer.kdf)}/${offer.offerId === OFFER_ID}`, '金字段齐'));
    const missingBox = pairStartOf(JSON.parse('{"offerId":"0123456789abcdef0123456789abcdef","expiresAt":1,"kdf":{"name":"scrypt","N":131072,"r":8,"p":1}}') as Object);
    results.push(resultOf('Wire pair.start 缺 box 拒', '(null)', missingBox === null ? '(null)' : missingBox.offerId, '少字段'));
    const proveJson = `{"deviceId":"${DEVICE_ID}","hostProof":"${HOST_PROOF}","host":{"name":"MacBook","protocol":1}}`;
    const prove = pairProveOf(JSON.parse(proveJson) as Object);
    results.push(resultOf('Wire pair.prove 结果', `${DEVICE_ID}/MacBook`,
      prove === null ? '(null)' : `${prove.deviceId}/${prove.host.name}`, '金字段 deviceId/hostProof'));
  });

  const failed = results.filter((r: VectorResult) => !r.pass).length;
  console.error(`vectors done: total=${results.length} failed=${failed}`);
  results.filter((r: VectorResult) => !r.pass).forEach((r: VectorResult) => {
    console.error(`vector FAIL: ${r.name} | exp=${r.expected} | act=${r.actual} | ${r.detail}`);
  });
  return results;
}

