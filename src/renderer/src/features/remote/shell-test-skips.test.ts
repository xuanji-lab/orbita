/**
 * 守门：remote/ 与 terminal/ 底下真跑 sh / bash 的测试，经 noPosixShell() 跳过；模块一加载就跑的那几行不起 shell。
 * 认得出的：直接 spawnSync / execFileSync / spawn / execFile 起 sh、bash、zsh、dash（字面的名字，或 toolPath(…) 给的），
 * execSync / exec（总经 /bin/sh；正则的 .exec 不算），选项里 shell: true；以及同一个文件里经这些的函数（一层层往上算）。
 * 认不出的：经别的文件里的函数起的、命令名放在变量里的、直接起一个 #!/bin/sh 的替身文件的。
 */
import { deepStrictEqual, ok } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import ts from "typescript";

const FEATURES = fileURLToPath(new URL("../", import.meta.url));
const DIRS = ["remote", "terminal"];
const SPAWNERS = new Set(["spawnSync", "execFileSync", "spawn", "execFile"]);
const THROUGH_SH = new Set(["execSync", "exec"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "/bin/sh", "/bin/bash"]);
const TESTS = new Set(["it", "test"]);
const PROBE = "noPosixShell";

function calleeName(call: ts.CallExpression): string | null {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

function startsShell(call: ts.CallExpression): boolean {
  const name = calleeName(call);
  if (name === null) return false;
  if (THROUGH_SH.has(name)) return ts.isIdentifier(call.expression);
  if (!SPAWNERS.has(name)) return false;
  const first = call.arguments[0];
  if (first !== undefined && ts.isStringLiteralLike(first) && SHELLS.has(first.text)) return true;
  if (first !== undefined && ts.isCallExpression(first) && calleeName(first) === "toolPath") return true;
  return call.arguments.some(
    (arg) => ts.isObjectLiteralExpression(arg) && arg.properties.some((prop) => ts.isPropertyAssignment(prop) && prop.name.getText() === "shell" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword),
  );
}

/** node 里（含嵌套的函数）有没有起 shell 的调用，或调了 spawning 里的函数 */
function spawnsIn(node: ts.Node, spawning: ReadonlySet<string>): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child) && (startsShell(child) || (ts.isIdentifier(child.expression) && spawning.has(child.expression.text)))) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function namedFunctions(source: ts.SourceFile): Map<string, ts.Node> {
  const functions = new Map<string, ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) functions.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      functions.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return functions;
}

function spawningFunctions(source: ts.SourceFile): Set<string> {
  const functions = namedFunctions(source);
  const spawning = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of functions) {
      if (!spawning.has(name) && spawnsIn(body, spawning)) {
        spawning.add(name);
        grew = true;
      }
    }
  }
  return spawning;
}

/** 这个 skip 的值经 noPosixShell()：直接写的，或写在同一个文件里的一个变量里 */
function skipUsesProbe(options: ts.Expression | undefined, consts: ReadonlyMap<string, string>): boolean {
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  const skip = options.properties.find((prop): prop is ts.PropertyAssignment => ts.isPropertyAssignment(prop) && prop.name.getText() === "skip");
  if (skip === undefined) return false;
  const text = skip.initializer.getText();
  if (text.includes(PROBE)) return true;
  return [...consts].some(([name, value]) => new RegExp(`\\b${name}\\b`).test(text) && value.includes(PROBE));
}

function constTexts(source: ts.SourceFile): Map<string, string> {
  const consts = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) consts.set(node.name.text, node.initializer.getText());
    ts.forEachChild(node, visit);
  };
  visit(source);
  return consts;
}

/** 文件里每一处不合规矩的：没跳过的测试、模块加载时就起 shell 的那一行 */
export function unguardedShellTests(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const spawning = spawningFunctions(source);
  const consts = constTexts(source);
  const found: string[] = [];
  const line = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const walk = (node: ts.Node, guarded: boolean, inFunction: boolean): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const isTest = name !== null && ts.isIdentifier(node.expression) && (TESTS.has(name) || name === "describe");
      if (isTest) {
        const options = node.arguments.length >= 3 ? node.arguments[1] : undefined;
        const body = node.arguments[node.arguments.length - 1];
        const here = guarded || skipUsesProbe(options, consts);
        if (TESTS.has(name ?? "") && body !== undefined && !here && spawnsIn(body, spawning)) found.push(`${String(line(node))}: ${node.arguments[0]?.getText().slice(0, 60) ?? ""}`);
        const inner = body !== undefined && (ts.isArrowFunction(body) || ts.isFunctionExpression(body)) ? body.body : body;
        if (inner !== undefined) walk(inner, here, name !== "describe");
        return;
      }
      if (!inFunction && !guarded && (startsShell(node) || (ts.isIdentifier(node.expression) && spawning.has(node.expression.text)))) found.push(`${String(line(node))}: 模块加载时就起 shell`);
    }
    const entersFunction = ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => walk(child, guarded, inFunction || entersFunction));
  };
  walk(source, false, false);
  return found;
}

function testFilesOf(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => join(dir, name));
}

describe("守门：真跑 sh / bash 的测试经 noPosixShell() 跳过", () => {
  it("认得出的写法", () => {
    const bad = [
      `it("a", () => { spawnSync("sh", ["-c", "true"]); });`,
      `function run() { return spawnSync("bash", ["x"]); }\nit("b", () => { run(); });`,
      `function which(n) { return spawnSync("sh", ["-c", n]).stdout.trim(); }\nconst X = which("bash");`,
      `describe("c", { skip: process.platform === "win32" }, () => { it("d", () => { execSync("ls"); }); });`,
      `it("e", () => { spawnSync(toolPath("bash"), ["f"]); });`,
      `const bench = () => ({ run: () => spawnSync("bash", []) });\nit("f", () => { bench().run(); });`,
    ];
    for (const text of bad) ok(unguardedShellTests("x.ts", text).length > 0, text);
    const good = [
      `it("a", { skip: noPosixShell() }, () => { spawnSync("sh", ["-c", "true"]); });`,
      `const SKIP = noPosixShell() || other;\ndescribe("c", { skip: SKIP }, () => { it("d", () => { spawnSync("bash", []); }); });`,
      `const SH = toolPath("sh");\nit("e", () => { spawnSync(process.execPath, []); });`,
    ];
    for (const text of good) deepStrictEqual(unguardedShellTests("x.ts", text), [], text);
  });

  it("remote/ 与 terminal/ 底下的每一个测试文件", () => {
    const found: string[] = [];
    for (const dir of DIRS) {
      for (const file of testFilesOf(join(FEATURES, dir))) {
        for (const each of unguardedShellTests(file, readFileSync(file, "utf8"))) found.push(`${relative(FEATURES, file)}:${each}`);
      }
    }
    deepStrictEqual(found, []);
  });
});
