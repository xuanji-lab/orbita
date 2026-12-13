/**
 * 模板构建的 guest 拷贝清单守卫（2026-12-13 真机事故后补）。
 *
 * 事故：start-desktop.sh 用 `. "$SCRIPT_DIR/x-display.sh"` 取 X 锁清理函数，但
 * build-template.mjs 里写死的拷贝清单没带上 x-display.sh，烤出来的模板一启动就
 * `orbita_clear_stale_x: not found`，stop→ensure 恢复全挂。
 *
 * 这里不重复实现构建，只钉两件事：
 *   1. start/stop 脚本 source 的每个文件，都在「构建会拷贝的那一组」里；
 *   2. build-template.mjs 必须遍历 guest/ 目录（而不是再写死一份清单），
 *      这样以后新增文件不会再被漏掉。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUEST_DIR = path.join(HERE, "microsandbox", "guest");
const BUILD = path.join(HERE, "microsandbox", "build-template.mjs");

/** 与 build-template.mjs 相同的规则：guest/ 下的常规 .sh / .py 文件 */
function filesCopiedByBuild() {
  return readdirSync(GUEST_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(sh|py)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** 脚本里 `. "$SCRIPT_DIR/<file>"` 的 source 目标 */
function sourcedFiles(script) {
  const text = readFileSync(path.join(GUEST_DIR, script), "utf8");
  return [...text.matchAll(/^\.\s+"\$SCRIPT_DIR\/([A-Za-z0-9._-]+)"/gm)].map((match) => match[1]);
}

describe("模板构建拷贝 guest/ 的清单", () => {
  it("start / stop 脚本 source 的文件都会被拷贝", () => {
    const copied = filesCopiedByBuild();
    const sources = new Set();
    for (const script of ["start-desktop.sh", "stop-desktop.sh"]) {
      for (const file of sourcedFiles(script)) sources.add(file);
    }
    assert.ok(sources.size > 0, "start/stop 现在没有 source 任何文件：守卫就失效了，先确认脚本");
    for (const file of sources) {
      assert.ok(copied.includes(file), `${file} 被 start/stop source，但构建不会拷贝它（会复现 2026-12-13 的事故）`);
    }
    // 事故文件本身必须在这组里
    assert.ok(copied.includes("x-display.sh"));
  });

  it("build-template.mjs 遍历 guest/，不再写死清单", () => {
    const build = readFileSync(BUILD, "utf8");
    assert.match(build, /readdirSync\(guestDir/, "构建脚本应当遍历 guest/ 目录");
    assert.match(build, /\.\(\?.*\|\s*py|\\\.\(sh\|py\)/, "拷贝规则应当覆盖 .sh 与 .py");
    // 旧的写死清单不能再回来
    assert.doesNotMatch(
      build,
      /\["bridge\.py",\s*"start-desktop\.sh",\s*"stop-desktop\.sh"\]/,
      "又出现了写死的 guest 拷贝清单：新增文件会被静默漏掉",
    );
  });

  it("guest/ 里的每个 .sh 都在拷贝组里（含以后新增的）", () => {
    const copied = filesCopiedByBuild();
    for (const entry of readdirSync(GUEST_DIR, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".sh")) {
        assert.ok(copied.includes(entry.name), `${entry.name} 不会被构建拷贝`);
      }
    }
  });
});
