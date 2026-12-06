/**
 * 配对凭据的存取（鸿蒙端）：整份 JSON 存在 **Asset Store（`@kit.AssetStoreKit`）** 里。
 *
 * 为什么是 Asset 而不是 `@kit.ArkData` 的 preferences：
 * - 这份 JSON 里最要紧的是设备长期私钥（`devicePrivate`，32 字节）。Asset 的 `SECRET` 由系统密钥库
 *   （TEE / HUKS）保管，解密钥匙不出安全环境；preferences 是应用私有目录里的明文文件，靠
 *   `safeStorage` 之类的另一层才谈得上保密，鸿蒙这边没有现成等价物。
 * - 整份 JSON 现在只有 300 字节上下（地址 40 + 端口 + 两个 base64 公钥/私钥 44×2 + 电脑名 ≤80 +
 *   时间戳），离 Asset 对 `SECRET` 的上限（1024 字节）还很远，所以**不拆两份**：私钥与非机密元数据
 *   放同一个 `SECRET` 里，少一个「两份对不上」的状态。（拆开存要多一个「元数据在、私钥没了」的分支，
 *   而这条分支的处理只能是「当没配过」——那还不如整份不拆。）
 * - Asset 不依赖 `UIAbilityContext`（系统服务，按应用身份取），所以这一层不需要页面传 context。
 *
 * 读取口径照安卓端 `credentials-store.ts`：**形状不对、解不开、找不到，一律当没配过**（返回 null），
 * 不让界面进到「有一半凭据」的中间态。`load()` 用 `RETURN_TYPE: ALL` 一次把 `SECRET` 取回来。
 *
 * 写入口径：`save()` 先删同名再插（`asset.add` 同名会回 `DUPLICATED`），失败返回 false 让调用方
 * 决定（本轮 Controller 只记日志，不因此中断配对——这一次会话仍可用，只是下次启动要重新配对）。
 */
import { asset } from '@kit.AssetStoreKit';
import { fromBase64, fromUtf8, utf8 } from '../protocol/Bytes';
import { Credentials } from '../protocol/Pair';

/** 这台手机只配一台电脑（第一刀），所以只有一条别名 */
const ALIAS: string = 'orbita.pairing.v1';
/** Asset 对 `SECRET` 的上限；超过就是有人往里塞了不该塞的东西 */
const SECRET_MAX_BYTES: number = 1024;
/** 设备 id 的形状（契约：32 个小写十六进制字符） */
const DEVICE_ID_SHAPE: RegExp = /^[0-9a-f]{32}$/;
/** 公钥 / 私钥都是 32 字节的 X25519 原始字节，写成 base64 是 44 个字符 */
const KEY_BYTES: number = 32;

/** 别名的字节（Asset 的 ALIAS / SECRET 都是字节） */
function aliasBytes(): Uint8Array {
  return utf8(ALIAS);
}

/**
 * JSON 里拿到的对象字段表。JSON.parse 的结果没有静态类型，`as` 到这里之后仍逐个字段 `typeof` 判：
 * `as` 只决定编译器怎么看，运行时的字节还是盘上（或旧版本）说了算。
 */
interface RawCredential {
  address?: Object;
  port?: Object;
  deviceId?: Object;
  devicePrivate?: Object;
  hostPublic?: Object;
  hostName?: Object;
  pairedAt?: Object;
}

function objectOf(value: Object | null | undefined): RawCredential | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as RawCredential;
}

function stringOf(value: Object | null | undefined): string | null {
  return typeof value === 'string' ? value as string : null;
}

function intOf(value: Object | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value as number) ? value as number : null;
}

/** 32 字节的规范 base64；解出来长度不对就不认 */
function keyOf(value: Object | null | undefined): string | null {
  const text = stringOf(value);
  if (text === null) {
    return null;
  }
  const decoded = fromBase64(text);
  if (decoded === null || decoded.length !== KEY_BYTES) {
    return null;
  }
  return text;
}

/**
 * 一份凭据文本 → `Credentials`；形状不对回 null。地址非空、端口 1–65535、设备 id 是 32 位十六进制、
 * 两把钥匙都是 32 字节、电脑名可以是空串（电脑没自报名字时）、配对时刻是非负整数。
 */
export function parseCredentials(text: string): Credentials | null {
  let parsed: Object;
  try {
    parsed = JSON.parse(text) as Object;
  } catch (cause) {
    return null;
  }
  const fields = objectOf(parsed);
  if (fields === null) {
    return null;
  }
  const address = stringOf(fields.address);
  const port = intOf(fields.port);
  const deviceId = stringOf(fields.deviceId);
  const devicePrivate = keyOf(fields.devicePrivate);
  const hostPublic = keyOf(fields.hostPublic);
  const hostName = stringOf(fields.hostName);
  const pairedAt = intOf(fields.pairedAt);
  if (address === null || address === '' || port === null || port < 1 || port > 65535) {
    return null;
  }
  if (deviceId === null || !DEVICE_ID_SHAPE.test(deviceId)) {
    return null;
  }
  if (devicePrivate === null || hostPublic === null || hostName === null) {
    return null;
  }
  if (pairedAt === null || pairedAt < 0) {
    return null;
  }
  return { address, port, deviceId, devicePrivate, hostPublic, hostName, pairedAt };
}

export class CredentialStore {
  /** 读一份凭据；没有、读不出来、形状不对都是 null（= 当没配过） */
  async load(): Promise<Credentials | null> {
    let rows: asset.AssetMap[] = [];
    try {
      const query = new Map<asset.Tag, asset.Value>();
      query.set(asset.Tag.ALIAS, aliasBytes());
      query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
      rows = await asset.query(query);
    } catch (cause) {
      // 系统密钥库不可用（旧版本 / 受限环境）：按「没配过」处理，界面会回到配对页
      return null;
    }
    if (rows.length !== 1) {
      return null;
    }
    const secret = rows[0].get(asset.Tag.SECRET);
    if (!(secret instanceof Uint8Array)) {
      return null;
    }
    const text = fromUtf8(secret as Uint8Array);
    if (text === null) {
      return null;
    }
    return parseCredentials(text);
  }

  /** 存一份凭据；false = 没存住（系统密钥库不可用，或内容超了上限） */
  async save(credentials: Credentials): Promise<boolean> {
    const bytes = utf8(JSON.stringify(credentials));
    if (bytes.length > SECRET_MAX_BYTES) {
      return false;
    }
    // 同名先删再插：asset.add 遇到重复别名会回 DUPLICATED
    await this.clear();
    const attributes = new Map<asset.Tag, asset.Value>();
    attributes.set(asset.Tag.ALIAS, aliasBytes());
    attributes.set(asset.Tag.SECRET, bytes);
    // 首次解锁后就能读：app 冷启动时不需要用户先解锁一次屏幕（与其 | DEVICE_UNLOCKED 相比少一道坎）
    attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
    try {
      await asset.add(attributes);
      return true;
    } catch (cause) {
      return false;
    }
  }

  /** 清掉凭据；本来就没有也算成功 */
  async clear(): Promise<void> {
    const query = new Map<asset.Tag, asset.Value>();
    query.set(asset.Tag.ALIAS, aliasBytes());
    try {
      await asset.remove(query);
    } catch (cause) {
      // NOT_FOUND：本来就没有
    }
  }
}
