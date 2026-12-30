import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "./source-text.test-util.ts";
import { childEnv, homeVariables, noPosixShell, testHome, toolPath } from "./test-env.test-util.ts";

const NO_PYTHON3 = spawnSync("python3", ["-I", "-c", "pass"], { stdio: "ignore", timeout: 20_000 }).status === 0 ? false : "这台机器上没有能跑的 python3";

describe("childEnv：子进程的家目录", () => {
  test("Windows 上 HOME、USERPROFILE、HOMEDRIVE + HOMEPATH 都指到同一个临时家目录", () => {
    const home = "C:\\Users\\runner\\AppData\\Local\\Temp\\orbita-test-home-a1";
    assert.deepEqual(homeVariables(home, "win32"), {
      HOME: home,
      USERPROFILE: home,
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\runner\\AppData\\Local\\Temp\\orbita-test-home-a1",
    });
    const env = childEnv({}, "win32");
    for (const key of ["HOME", "USERPROFILE"]) assert.equal(env[key], testHome(), key);
    assert.equal(`${env["HOMEDRIVE"] ?? ""}${env["HOMEPATH"] ?? ""}`, testHome());
  });

  test("Windows 上原有的大小写不同的同名变量不留下第二份", () => {
    const saved = process.env["UserProfile"];
    process.env["UserProfile"] = "C:\\Users\\someone";
    try {
      const keys = Object.keys(childEnv({}, "win32")).filter((key) => key.toUpperCase() === "USERPROFILE");
      assert.deepEqual(keys, ["USERPROFILE"]);
    } finally {
      if (saved === undefined) delete process.env["UserProfile"];
      else process.env["UserProfile"] = saved;
    }
  });

  test("POSIX 上只换 HOME，别的照这个进程的", () => {
    assert.deepEqual(homeVariables("/var/tmp/h", "linux"), { HOME: "/var/tmp/h" });
    assert.deepEqual(homeVariables("/var/tmp/h", "darwin"), { HOME: "/var/tmp/h" });
    const env = childEnv({}, "linux");
    assert.equal(env["HOME"], testHome());
    assert.equal(env["USERPROFILE"], process.env["USERPROFILE"]);
    assert.equal(env["HOMEPATH"], process.env["HOMEPATH"]);
  });

  test("真起一个 Node 子进程：它的 os.homedir() 就是临时家目录", () => {
    const run = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], { env: childEnv(), encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, testHome());
  });

  test("真起一个 python3：expanduser('~') 就是临时家目录", { skip: NO_PYTHON3 }, () => {
    const run = spawnSync("python3", ["-I", "-c", "import os, sys; sys.stdout.write(os.path.expanduser('~'))"], { env: childEnv(), encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, testHome());
  });
});

function withPath<T>(path: string, run: () => T): T {
  const saved = process.env["PATH"];
  process.env["PATH"] = path;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env["PATH"];
    else process.env["PATH"] = saved;
  }
}

describe("toolPath：找不到、起不来、路径用不了都是 null，从不抛", () => {
  test("PATH 上没有 sh（Windows 上就是）：null，不是抛 TypeError", () => {
    const empty = mkdtempSync(join(tmpdir(), "orbita-no-sh-"));
    try {
      assert.equal(
        withPath(empty, () => toolPath("bash")),
        null,
      );
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("sh 报出一个这个进程用不了的路径（Windows 上 Git 的 sh 报 /usr/bin/bash）：null", { skip: noPosixShell() }, () => {
    const dir = mkdtempSync(join(tmpdir(), "orbita-fake-sh-"));
    try {
      const sh = toolPath("sh");
      assert.ok(sh !== null);
      writeFileSync(join(dir, "sh"), `#!${sh}\nprintf '%s\\n' /no-such-dir-for-orbita/bin/bash\n`);
      chmodSync(join(dir, "sh"), 0o755);
      assert.equal(
        withPath(dir, () => toolPath("bash")),
        null,
      );
      writeFileSync(join(dir, "sh"), `#!${sh}\nprintf '%s\\n' bash\n`);
      assert.equal(
        withPath(dir, () => toolPath("bash")),
        null,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("找得到时是这个进程照着能起的绝对路径", { skip: noPosixShell() }, () => {
    const bash = toolPath("bash");
    assert.ok(bash !== null);
    assert.equal(spawnSync(bash, ["-c", "exit 3"], { env: childEnv() }).status, 3);
    assert.equal(toolPath("orbita-no-such-tool"), null);
  });
});

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const INHERITS_REAL_ENV = /env:\s*process\.env\b|\.\.\.process\.env\b|Object\.assign\(\s*\{\}\s*,\s*process\.env\b/;

function testFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(path, out);
    else if (/\.test\.(?:ts|mjs)$|\.test-util\.ts$|(?:^|[-.])test-rig\.ts$|bench[^/]*\.(?:ts|mjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("守门：测试起子进程不带跑测试的人自己的环境", () => {
  test("认得出的写法", () => {
    for (const line of ["spawn(cmd, [], { env: process.env })", "const env = { ...process.env, HOME: home };", "Object.assign({}, process.env, { HOME: h })"]) assert.match(line, INHERITS_REAL_ENV, line);
    for (const line of ["spawn(cmd, [], { env: childEnv() })", "const env = { PATH: process.env.PATH ?? \"\", HOME: home };"]) assert.doesNotMatch(line, INHERITS_REAL_ENV, line);
  });

  test("仓里的测试文件要么用 childEnv()，要么只给自己列出的几个变量；没有一处把 process.env 整份交给子进程", () => {
    const found: string[] = [];
    for (const root of ["src", "scripts", "guest-bridge"]) {
      for (const file of testFiles(join(REPO, root))) {
        if (file.endsWith("test-env.test-util.ts") || file.endsWith("test-env.test.ts")) continue;
        for (const line of readSource(file).split("\n")) if (INHERITS_REAL_ENV.test(line)) found.push(`${relative(REPO, file)}: ${line.trim()}`);
      }
    }
    assert.deepEqual(found, []);
  });
});
