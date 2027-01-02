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

function comparisonsWith(tmp: string): RegExp[] {
  return [
    new RegExp(String.raw`\b(?:startsWith|endsWith|includes|indexOf|lastIndexOf)\(\s*${tmp}\s*\)`),
    new RegExp(String.raw`\b(?:startsWith|includes)\(\s*(?:path\.)?(?:join|resolve)\(\s*${tmp}`),
    new RegExp(String.raw`(?:===|!==)\s*${tmp}|${tmp}\s*(?:===|!==)`),
    new RegExp(String.raw`\.(?:equal|strictEqual|deepEqual|deepStrictEqual|notEqual)\([^;]*,\s*${tmp}\s*[,)]`),
    new RegExp(String.raw`\brelative\(\s*${tmp}`),
  ];
}

const RAW_TMP_COMPARISONS = comparisonsWith(TMP);
/** `const tmp = tmpdir();` 这样先存进一个名字的：同一个文件里拿这个名字去比也算 */
const RAW_TMP_NAME = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${TMP}\s*;`, "g");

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
  const named = [...source.matchAll(RAW_TMP_NAME)].flatMap((match) => comparisonsWith(String.raw`(?<![\w$.])${(match[1] ?? "").replace(/\$/g, "\\$")}(?![\w$])`));
  const patterns = [...RAW_TMP_COMPARISONS, ...named];
  return source.split("\n").filter((line) => patterns.some((pattern) => pattern.test(line)));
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

  test("先存进一个名字的 tmpdir()：同一个文件里拿这个名字去比也算；解过软链再存的、别的名字不算", () => {
    const tmp = ["tmp", "dir()"].join("");
    const compare = "assert.ok(rig.home.startsWith(base));";
    assert.deepEqual(rawTmpComparisons([`const base = ${tmp};`, compare].join("\n")), [compare]);
    assert.deepEqual(rawTmpComparisons([`const $tmp = os.${tmp};`, "const rel = relative($tmp, home);"].join("\n")), ["const rel = relative($tmp, home);"]);
    assert.deepEqual(rawTmpComparisons([`const base = realpathSync(${tmp});`, compare].join("\n")), []);
    assert.deepEqual(rawTmpComparisons([`const base = ${tmp};`, "assert.ok(rig.home.startsWith(database));", "assert.ok(rig.home.startsWith(x.base));"].join("\n")), []);
  });

  test("看不到的：存进对象字段或经函数参数传过去的 tmpdir()、跨文件的名字、存了之后再改过的名字、比较拆在多行里的、环境变量 TMPDIR 直接拿来比的", () => {
    const tmp = ["tmp", "dir()"].join("");
    assert.deepEqual(rawTmpComparisons([`const dirs = { base: ${tmp} };`, "assert.ok(rig.home.startsWith(dirs.base));"].join("\n")), []);
    assert.deepEqual(rawTmpComparisons(["assert.ok(", "  rig.home.startsWith(", `    ${tmp},`, "  ),", ");"].join("\n")), []);
    assert.deepEqual(rawTmpComparisons('assert.ok(rig.home.startsWith(process.env["TMPDIR"] ?? ""));'), []);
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
