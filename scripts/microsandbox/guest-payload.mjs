/**
 * guest 载荷的清单 / 摘要 / 版本规则（**唯一一份**）。
 *
 * 谁在用：
 *   - `build-template.mjs` 构建时算摘要、写进 manifest 的 `guest` 段；
 *   - `verify-components.mjs` 发布前拿仓库 `guest/` 的现状与 manifest 比对。
 * 两边各写一份规则迟早分叉（2026-12-13 就是拷贝清单写死漏了 x-display.sh），所以都从这里取。
 *
 * 为什么必需清单里有 `x-display.sh`：start/stop 脚本 `. "$SCRIPT_DIR/x-display.sh"`，
 * 缺了它模板一启动就 `orbita_clear_stale_x: not found`。
 * 为什么盯 `bridge.py`：`display_probe()` 决定 X 死时 `/health` 回 503；旧桥只回版本号，
 * 宿主会把「X 已死」当就绪（假绿）。
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/** 模板必须携带的 guest 文件（任一缺失 = 模板不可用） */
export const REQUIRED_GUEST_FILES = ["bridge.py", "start-desktop.sh", "stop-desktop.sh", "x-display.sh"];

/** `guest/` 下会被烤进模板的文件：只认常规 `.sh` / `.py`，按名字排序（结果稳定，manifest 可 diff） */
export function listGuestFiles(guestDir) {
  return readdirSync(guestDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(sh|py)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function sha256Of(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** { 文件名: "sha256:…" }（与 manifest 的 `guest.files` 同形） */
export async function hashGuestFiles(guestDir, files = listGuestFiles(guestDir)) {
  const digests = {};
  for (const name of files) {
    digests[name] = sha256Of(await readFile(path.join(guestDir, name)));
  }
  return digests;
}

/** guest/bridge.py 里的 `BRIDGE_VERSION = "…"`（没有就返回 null，构建与校验都按失败处理） */
export function parseBridgeVersion(source) {
  const match = /^BRIDGE_VERSION\s*=\s*"([^"]+)"/m.exec(source);
  return match === null ? null : match[1];
}

/** "0.3.0-p1" → { core:[0,3,0], pre:["p1"] }；不是三段号就返回 null */
function splitVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
  if (match === null) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? [] : match[4].split("."),
  };
}

/** 预发布段按 semver 的口径：无预发布 > 有预发布；整段数字按数值，数字段 < 字母段。
 *  单个标识符内部按自然序（`p2` < `p10`）——本仓的桥版本用 `pN` 递增，纯字典序会把 p10 当成更旧。 */
function naturalCompare(left, right) {
  const split = (value) => value.match(/\d+|\D+/g) ?? [];
  const a = split(left);
  const b = split(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index];
    const y = b[index];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const order = naturalCompare(left[index], right[index]);
    if (order !== 0) return order;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/**
 * 比版本：left < right → -1，相等 → 0，left > right → 1，任一侧不可解析 → null。
 * 只用来判「模板里的桥是否落后于仓库」，不追求 semver 全序。
 */
export function compareBridgeVersions(left, right) {
  const a = splitVersion(left);
  const b = splitVersion(right);
  if (a === null || b === null) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] === b.core[index]) continue;
    return a.core[index] < b.core[index] ? -1 : 1;
  }
  return comparePrerelease(a.pre, b.pre);
}
