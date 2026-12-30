import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readSourceAsync } from "../../shared/source-text.test-util.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SELF = "src/main/remote/test-wait-loops.test.ts";

/**
 * 测试生成的脚本（假 claude、暂停器）里「等某个文件出现」的循环：测试收尾时还没走到循环的那一个看不到放行文件，
 * 临时目录一删就永远等下去（全量跑时留下的孤儿进程就是这样来的）。每一个都得在目录没了时也退
 */
const WAITS: readonly { kind: string; loop: RegExp; exit: RegExp }[] = [
  { kind: "sh", loop: /\b(while\s+\[\s*!\s*-[efs]\s|while\s+!\s*(test|\[)\s|until\s+\[\s*-[efs]\s|until\s+test\s)/, exit: /\[\s*-d\s|test\s+-d\s/ },
  { kind: "python", loop: /\bwhile\s+not\s+os\.path\.(exists|isfile)\(/, exit: /os\.path\.isdir\(/ },
  { kind: "js", loop: /\bwhile\s*\(\s*!\s*(?:fs\.)?existsSync\(/, exit: /\bwhile\s*\(\s*!\s*(?:fs\.)?existsSync\([^)]*\)\s*&&\s*(?:fs\.)?existsSync\(/ },
];

async function testSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") out.push(...(await testSources(path)));
    } else if (/\.test(-util)?\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

const repoPath = (path: string): string => relative(REPO, path).split(sep).join("/");

function waitsWithoutDirExit(text: string): string[] {
  const out: string[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    for (const wait of WAITS) {
      if (wait.loop.test(line) && !wait.exit.test(line)) out.push(`${String(index + 1)} (${wait.kind}): ${line.trim()}`);
    }
  }
  return out;
}

describe("测试里生成的脚本：等文件的循环在临时目录没了时也退", () => {
  test("整棵 src 的测试源码：没有一个等文件的循环缺「目录没了就退」", async () => {
    const strays: string[] = [];
    for (const path of await testSources(join(REPO, "src"))) {
      if (repoPath(path) === SELF) continue;
      for (const hit of waitsWithoutDirExit(await readSourceAsync(path))) strays.push(`${repoPath(path)}:${hit}`);
    }
    assert.deepEqual(strays, [], "加上 `&& [ -d \"$HOME\" ]`（sh）、`and os.path.isdir(dir)`（python）或 `&& existsSync(dir)`（js）");
  });

  test("自检：认得出缺退出的循环，认得出带退出的（sh、python、js 三种一行写完的等法）", () => {
    const dollar = "$";
    assert.equal(waitsWithoutDirExit(`'while [ ! -f "${dollar}HOME/release" ]; do sleep 0.05; done',`).length, 1);
    assert.equal(waitsWithoutDirExit(`until [ -e "${dollar}HOME/go" ]; do sleep 1; done`).length, 1);
    assert.equal(waitsWithoutDirExit("    while not os.path.exists(go) and time.time() < deadline:").length, 1);
    assert.deepEqual(waitsWithoutDirExit(`'while [ ! -f "${dollar}HOME/release" ] && [ -d "${dollar}HOME" ]; do sleep 0.05; done',`), []);
    assert.deepEqual(waitsWithoutDirExit("    while not os.path.exists(go) and os.path.isdir(os.path.dirname(go)) and time.time() < deadline:"), []);
    assert.deepEqual(waitsWithoutDirExit('while [ "$#" -gt 1 ]; do'), [], "an argument loop is not a wait");
    assert.equal(waitsWithoutDirExit('"while (!existsSync(stop)) await new Promise((done) => setTimeout(done, 10));",').length, 1);
    assert.equal(waitsWithoutDirExit("  while (!fs.existsSync(go)) {").length, 1);
    assert.deepEqual(waitsWithoutDirExit('"while (!existsSync(stop) && existsSync(dir)) await new Promise((done) => setTimeout(done, 10));",'), []);
  });

  test("看不到的（只认一行写完的上面三种）：条件拆到下一行的；fs.watch、setInterval、递归 setTimeout、statSync / access 轮询；`while true` 里再 break 的 sh；js 里第二个 existsSync 问的是不是目录；PowerShell 与 cmd 脚本；src 以外的测试", () => {
    assert.deepEqual(waitsWithoutDirExit(["while (", "  !existsSync(stop)", ") await sleep(10);"].join("\n")), []);
    assert.deepEqual(waitsWithoutDirExit("const timer = setInterval(() => { if (existsSync(go)) done(); }, 10);"), []);
    assert.deepEqual(waitsWithoutDirExit('while true; do [ -f "$HOME/go" ] && break; sleep 1; done'), []);
    assert.deepEqual(waitsWithoutDirExit("while (-not (Test-Path $go)) { Start-Sleep -Milliseconds 50 }"), []);
    assert.deepEqual(waitsWithoutDirExit("while (!existsSync(stop) && existsSync(lockFile)) await sleep(10);"), [], "any second existsSync passes as the directory check");
  });
});
