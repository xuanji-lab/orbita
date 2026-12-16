/**
 * 模板构建的 guest 拷贝清单与摘要守卫（2026-12-13 真机事故后补，2026-12-15 加摘要/版本）。
 *
 * 事故：start-desktop.sh 用 `. "$SCRIPT_DIR/x-display.sh"` 取 X 锁清理函数，但
 * build-template.mjs 里写死的拷贝清单没带上 x-display.sh，烤出来的模板一启动就
 * `orbita_clear_stale_x: not found`，stop→ensure 恢复全挂。
 *
 * 现在规则只有一份（`scripts/microsandbox/guest-payload.mjs`），构建与发布校验都从那里取；
 * 这里钉住：
 *   1. 必需 guest 文件真在 guest/ 里，且都在「构建会拷贝的那一组」；
 *   2. start/stop 脚本 source 的每个文件，也都在那一组里；
 *   3. build-template.mjs 用共享规则（遍历 guest/ + 摘要 + 桥版本），不写死清单；
 *   4. 真文件算出来的摘要合格式，桥版本能读、是 semver 形状。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareBridgeVersions,
  hashGuestFiles,
  listGuestFiles,
  parseBridgeVersion,
  REQUIRED_GUEST_FILES,
} from "./microsandbox/guest-payload.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUEST_DIR = path.join(HERE, "microsandbox", "guest");
const BUILD = path.join(HERE, "microsandbox", "build-template.mjs");
const PAYLOAD = path.join(HERE, "microsandbox", "guest-payload.mjs");

/** 脚本里 `. "$SCRIPT_DIR/<file>"` 的 source 目标 */
function sourcedFiles(script) {
  const text = readFileSync(path.join(GUEST_DIR, script), "utf8");
  return [...text.matchAll(/^\.\s+"\$SCRIPT_DIR\/([A-Za-z0-9._-]+)"/gm)].map((match) => match[1]);
}

describe("模板构建拷贝 guest/ 的清单", () => {
  it("必需 guest 文件都在 guest/ 里，且都会被拷贝", () => {
    const copied = listGuestFiles(GUEST_DIR);
    for (const name of REQUIRED_GUEST_FILES) {
      assert.ok(copied.includes(name), `必需文件 ${name} 不在构建拷贝组里（模板会不可用）`);
    }
    // 事故文件本身必须在这组里
    assert.ok(copied.includes("x-display.sh"));
  });

  it("start / stop 脚本 source 的文件都会被拷贝", () => {
    const copied = listGuestFiles(GUEST_DIR);
    const sources = new Set();
    for (const script of ["start-desktop.sh", "stop-desktop.sh"]) {
      for (const file of sourcedFiles(script)) sources.add(file);
    }
    assert.ok(sources.size > 0, "start/stop 现在没有 source 任何文件：守卫就失效了，先确认脚本");
    for (const file of sources) {
      assert.ok(copied.includes(file), `${file} 被 start/stop source，但构建不会拷贝它（会复现 2026-12-13 的事故）`);
    }
  });

  it("guest/ 里的每个 .sh / .py 都在拷贝组里（含以后新增的）", () => {
    const copied = listGuestFiles(GUEST_DIR);
    for (const name of copied) assert.match(name, /\.(sh|py)$/);
    assert.deepEqual(copied, [...copied].sort());
  });

  it("build-template.mjs 用共享规则：遍历 guest/、算摘要、记桥版本，不写死清单", () => {
    const build = readFileSync(BUILD, "utf8");
    assert.match(build, /from "\.\/guest-payload\.mjs"/, "构建脚本应当从 guest-payload.mjs 取规则");
    assert.match(build, /listGuestFiles\(guestDir\)/, "构建脚本应当遍历 guest/ 目录");
    assert.match(build, /hashGuestFiles\(guestDir, guestFiles\)/, "构建脚本应当算 guest 文件摘要");
    assert.match(build, /parseBridgeVersion\(/, "构建脚本应当从 bridge.py 读 BRIDGE_VERSION");
    assert.match(build, /guest: guestPayload/, "manifest 应当写入 guest 段（桥版本 + 文件摘要）");
    assert.match(build, /REQUIRED_GUEST_FILES/, "缺必需文件时构建应当直接失败");
    // 旧的写死清单不能再回来
    assert.doesNotMatch(
      build,
      /\["bridge\.py",\s*"start-desktop\.sh",\s*"stop-desktop\.sh"\]/,
      "又出现了写死的 guest 拷贝清单：新增文件会被静默漏掉",
    );

    const payload = readFileSync(PAYLOAD, "utf8");
    assert.match(payload, /readdirSync\(guestDir/, "共享规则应当遍历 guest/ 目录");
    assert.match(payload, /\\\.\(sh\|py\)\$/, "拷贝规则应当覆盖 .sh 与 .py");
  });
});

describe("guest 摘要与桥版本", () => {
  it("每个 guest 文件的摘要都是 sha256:<64hex>，且与独立计算一致", async () => {
    const files = listGuestFiles(GUEST_DIR);
    const digests = await hashGuestFiles(GUEST_DIR, files);
    assert.deepEqual(Object.keys(digests).sort(), files);
    for (const name of files) {
      const expected = `sha256:${createHash("sha256").update(readFileSync(path.join(GUEST_DIR, name))).digest("hex")}`;
      assert.equal(digests[name], expected, `${name} 的摘要与独立计算不一致`);
      assert.match(digests[name], /^sha256:[0-9a-f]{64}$/);
    }
  });

  it("bridge.py 的 BRIDGE_VERSION 可读、是 semver 形状，且 /health 有 display_probe/503", () => {
    const source = readFileSync(path.join(GUEST_DIR, "bridge.py"), "utf8");
    const version = parseBridgeVersion(source);
    assert.match(version ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "读不到 BRIDGE_VERSION（旧模板会被发布校验拦）");
    assert.match(source, /\bdisplay_probe\b/, "bridge.py 应当有 display_probe：X 死时 /health 回 503");
    assert.match(source, /503/, "bridge.py 应当在 display 探针失败时回 503");
    assert.equal(compareBridgeVersions(version, version), 0);
  });
});
