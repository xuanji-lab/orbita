/**
 * 守门：测试里拿一条路径跟临时目录比，比的必须是 realpathSync(tmpdir())。
 * makeTestRig() 与助手给的都是真实路径，macOS 上 os.tmpdir() 是 /var/folders/…，真实路径是 /private/var/folders/…，
 * 拿没解过软链的 tmpdir() 去比，那一格在 macOS 上第一行就挂。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "../../shared/source-text.test-util.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const TMP = String.raw`(?:os\.)?tmpdir\(\)`;
const RAW_TMP_COMPARISONS: readonly RegExp[] = [
  new RegExp(String.raw`\b(?:startsWith|endsWith|includes|indexOf|lastIndexOf)\(\s*${TMP}\s*\)`),
  new RegExp(String.raw`\b(?:startsWith|includes)\(\s*(?:path\.)?(?:join|resolve)\(\s*${TMP}`),
  new RegExp(String.raw`(?:===|!==)\s*${TMP}|${TMP}\s*(?:===|!==)`),
  new RegExp(String.raw`\.(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual)\([^;]*,\s*${TMP}\s*[,)]`),
  new RegExp(String.raw`\brelative\(\s*${TMP}`),
];

function testFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(path, out);
    else if (/\.test\.(?:ts|mjs)$|\.test-util\.ts$|(?:^|[-.])test-rig\.ts$|bench[^/]*\.(?:ts|mjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

function rawTmpComparisons(source: string): string[] {
  return source.split("\n").filter((line) => RAW_TMP_COMPARISONS.some((pattern) => pattern.test(line)));
}

describe("测试里的临时目录比较", () => {
  test("守门认得出的写法：没解软链的 tmpdir() 拿去 startsWith / includes / === / equal / relative 都算", () => {
    const tmp = ["tmp", "dir()"].join("");
    for (const line of [
      `assert.ok(rig.home.startsWith(${tmp}))`,
      `if (path.includes(os.${tmp})) return;`,
      `ok(p.startsWith(join(${tmp}, "orbita-")))`,
      `assert.equal(dirname(made), ${tmp});`,
      `const inside = ${tmp} === parent;`,
      `const rel = relative(${tmp}, home);`,
    ]) {
      assert.deepEqual(rawTmpComparisons(line), [line], line);
    }
    for (const line of [
      `assert.ok(rig.home.startsWith(realpathSync(${tmp})))`,
      `const root = await mkdtemp(join(${tmp}, "orbita-"));`,
      `assert.equal(dirname(made), realpathSync(${tmp}));`,
    ]) {
      assert.deepEqual(rawTmpComparisons(line), [], line);
    }
  });

  test("仓里没有一个测试文件拿没解软链的 tmpdir() 去比路径（要比就用 realpathSync(tmpdir())）", () => {
    const found: string[] = [];
    for (const root of ["src", "scripts", "guest-bridge"]) {
      for (const file of testFiles(join(REPO, root))) {
        for (const line of rawTmpComparisons(readSource(file))) found.push(`${relative(REPO, file)}: ${line.trim()}`);
      }
    }
    assert.deepEqual(found, []);
  });
});
