/**
 * 助手写自己的文件时，那条路径上是一条软链（指到不存在处、或指到一份在的文件）：拒并点名，不经它在别处建出、截掉或追加（同 open_record 的规矩）。
 * HOME 恒为 TMPDIR 下新建的临时目录。
 */
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { RUNNER_VERSION } from "../../shared/remote-agent.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

const ME = "aa".repeat(16);
const SID = "77777777-7777-4777-8777-777777777777";
const KEY = "0123456789abcdef";
const RUNNER = "orbita-runner-v1-linux-x64-0123456789abcdef";

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

let root = "";
let home = "";
let helperPath = "";
const roots: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), "orbita-creates-"));
  roots.push(root);
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  await mkdir(join(home, ".orbita-shared"), { recursive: true });
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
  await writeFile(join(home, ".orbita-shared", "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex", createdAt: 1, updatedAt: 1 }] }));
});

after(async () => {
  for (const each of roots) await rm(each, { recursive: true, force: true });
});

function run(cmd: string, args: Record<string, unknown>, body: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, "--stdin"], { env: { PATH: "/usr/bin:/bin", HOME: home } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "") as Reply);
      } catch {
        reject(new Error(`helper printed no JSON: ${stdout}`));
      }
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n${body}`);
  });
}

const there = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

describe("新建时那条路径是悬空软链：拒并点名，两次都不经它往别处写；挪开后照常", { skip: POSIX_ONLY || NO_SYMLINKS }, () => {
  const cases = [
    {
      what: "ref-put 的 .part",
      dir: () => join(home, ".orbita-shared", "refs", SID),
      file: `${KEY}.txt.part`,
      shown: `~/.orbita-shared/refs/${SID}/${KEY}.txt.part`,
      call: () => run("ref-put", { identityId: ME, sessionId: SID, key: KEY, offset: 0, last: false }, "abc"),
    },
    {
      what: "runner-put 的 .gz.part",
      dir: () => join(home, ".orbita-shared", "runner"),
      file: `${RUNNER}.gz.part`,
      shown: `~/.orbita-shared/runner/${RUNNER}.gz.part`,
      call: () => run("runner-put", { name: RUNNER, offset: 0, total: 3 }, Buffer.from("abc").toString("base64")),
    },
  ];
  for (const each of cases) {
    test(each.what, async () => {
      await mkdir(each.dir(), { recursive: true });
      const elsewhere = join(home, "elsewhere", "planted");
      await symlink(elsewhere, join(each.dir(), each.file));
      for (const round of [1, 2]) {
        const reply = await each.call();
        assert.equal(reply.ok, false, JSON.stringify(reply));
        assert.equal(reply.error?.code, "unreadable-file", JSON.stringify(reply));
        assert.equal(reply.error?.message, `${each.shown} exists but could not be read; it was left as it is`, `call ${String(round)}`);
        assert.equal(await there(elsewhere), false, `call ${String(round)}: nothing written through the link`);
        await mkdir(join(home, "elsewhere"), { recursive: true });
      }
      await rm(join(each.dir(), each.file));
      const reply = await each.call();
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(await there(elsewhere), false);
    });
  }
});

describe("那条路径是指到一份在的文件的软链：拒并点名，两次都不截掉、不追加那份文件；挪开后照常", { skip: POSIX_ONLY || NO_SYMLINKS }, () => {
  const cases = [
    {
      what: "ref-put 的 .part（从头写会截掉）",
      dir: () => join(home, ".orbita-shared", "refs", SID),
      file: `${KEY}.txt.part`,
      shown: `~/.orbita-shared/refs/${SID}/${KEY}.txt.part`,
      call: () => run("ref-put", { identityId: ME, sessionId: SID, key: KEY, offset: 0, last: false }, "abc"),
    },
    {
      what: "runner-put 的 .gz.part（现有长度按那份文件算，接着写会追加）",
      dir: () => join(home, ".orbita-shared", "runner"),
      file: `${RUNNER}.gz.part`,
      shown: `~/.orbita-shared/runner/${RUNNER}.gz.part`,
      call: () => run("runner-put", { name: RUNNER, offset: Buffer.byteLength("someone else's file\n"), total: 100 }, Buffer.from("abc").toString("base64")),
    },
  ];
  for (const each of cases) {
    test(each.what, async () => {
      await mkdir(each.dir(), { recursive: true });
      const target = join(home, "elsewhere", "kept.txt");
      await mkdir(join(home, "elsewhere"), { recursive: true });
      await writeFile(target, "someone else's file\n");
      await symlink(target, join(each.dir(), each.file));
      for (const round of [1, 2]) {
        const reply = await each.call();
        assert.equal(reply.error?.code, "unreadable-file", JSON.stringify(reply));
        assert.equal(reply.error?.message, `${each.shown} exists but could not be read; it was left as it is`, `call ${String(round)}`);
        assert.equal(await readFile(target, "utf8"), "someone else's file\n", `call ${String(round)}: the file behind the link is untouched`);
      }
      await rm(join(each.dir(), each.file));
      assert.equal((await each.call()).ok, true);
      assert.equal(await readFile(target, "utf8"), "someone else's file\n");
    });
  }
});

describe("装执行器：解包用的 runner/<名字>.tmp 是软链时拒并点名，两次都不经它往别处写、不截掉别的文件；挪开后照常装上", { skip: POSIX_ONLY || NO_SYMLINKS }, () => {
  const script = Buffer.from("#!/bin/sh\necho runner\n");
  const digest = createHash("sha256").update(script).digest("hex");
  const name = `orbita-runner-v${String(RUNNER_VERSION)}-linux-x64-${digest.slice(0, 16)}`;
  const gz = gzipSync(script);
  const commit = { name, sha256: digest, gzSha256: createHash("sha256").update(gz).digest("hex"), total: gz.length };
  const runnerDir = (): string => join(home, ".orbita-shared", "runner");

  for (const [what, existing] of [
    ["指到不存在处", false],
    ["指到一份在的文件", true],
  ] as const) {
    test(what, async () => {
      assert.equal((await run("runner-put", { name, offset: 0, total: gz.length }, gz.toString("base64"))).ok, true);
      const target = join(home, "elsewhere", "target");
      await mkdir(join(home, "elsewhere"), { recursive: true });
      if (existing) await writeFile(target, "someone else's file\n");
      await symlink(target, join(runnerDir(), `${name}.tmp`));
      for (const round of [1, 2]) {
        const reply = await run("runner-commit", commit, "");
        assert.equal(reply.error?.code, "unreadable-file", JSON.stringify(reply));
        assert.equal(reply.error?.message, `~/.orbita-shared/runner/${name}.tmp exists but could not be read; it was left as it is`, `call ${String(round)}`);
        assert.equal(await there(join(runnerDir(), name)), false, `call ${String(round)}: nothing installed`);
        assert.equal(existing ? await readFile(target, "utf8") : await there(target), existing ? "someone else's file\n" : false, `call ${String(round)}: nothing written through the link`);
        assert.ok(await there(join(runnerDir(), `${name}.gz.part`)), "the upload is kept for the next try");
      }
      await rm(join(runnerDir(), `${name}.tmp`));
      const installed = await run("runner-commit", commit, "");
      assert.equal(installed.data?.["installed"], true, JSON.stringify(installed));
      assert.deepEqual(await readFile(join(runnerDir(), name)), script);
      assert.equal(((await stat(join(runnerDir(), name))).mode & 0o777).toString(8), "700");
      assert.deepEqual((await readdir(runnerDir())).filter((each) => each.endsWith(".tmp")), []);
    });
  }
});
