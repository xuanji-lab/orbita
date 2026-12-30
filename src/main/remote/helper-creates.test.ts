/**
 * 助手新建一份文件时，那条路径上是一条指到不存在处的软链：拒并点名，不经它在别处建出一份（同 open_record 的规矩）。
 * HOME 恒为 TMPDIR 下新建的临时目录。
 */
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
