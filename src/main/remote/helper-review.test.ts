import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { HELPER_SOURCE } from "./helper.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { addRemoteWorkspace, attachRemoteDir } from "./workspaces.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";
import { REVIEW_DIFF_MAX_BYTES } from "../../shared/review.ts";
import { parseRemoteReviewState } from "./review.ts";
import { childEnv, missingTool } from "../../shared/test-env.test-util.ts";

const run = promisify(execFile);
const ME = testPersonId("e");

interface HelperFile {
  type: string;
  xy: string;
  path: string;
  from?: string;
  added: number;
  removed: number;
  binary: boolean;
  linesUnknown?: boolean;
  symlink?: string;
}

interface FolderState {
  kind: string;
  files?: HelperFile[];
  total?: number;
  truncated?: boolean;
  code?: string;
}

interface StateReply {
  folders: { dir: string; main: boolean; state: FolderState }[];
  maxFiles: number;
  timeLimitMs: number;
}

interface DiffReply {
  diff: string | null;
  binary: boolean;
  tooLarge?: boolean;
  symlink?: string;
  failed?: FolderState;
}

async function withRig(body: (rig: TestRig) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
  const rig = await makeTestRig(env);
  try {
    await body(rig);
  } finally {
    await rig.cleanup();
  }
}

async function git(rig: TestRig, cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: { PATH: "/usr/bin:/bin", HOME: rig.home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return stdout;
}

async function call<T>(rig: TestRig, cmd: string, args: Record<string, unknown>): Promise<T> {
  const helperPath = await ensureHelper(rig.exec, "local");
  return callHelper<T>(rig.exec, "local", helperPath, { cmd, args }, 60_000);
}

async function registered(rig: TestRig, main: string, attached: readonly string[] = []): Promise<string> {
  await nameOnRig(rig, ME, "Alex");
  const entry = await addRemoteWorkspace(rig.exec, "local", { dir: main, name: "gen", identityId: ME });
  for (const dir of attached) await attachRemoteDir(rig.exec, "local", { workspaceId: entry.id, dir, identityId: ME });
  return entry.id;
}

async function dir(rig: TestRig, ...parts: string[]): Promise<string> {
  const path = join(rig.home, ...parts);
  await mkdir(path, { recursive: true });
  return realpath(path);
}

async function mainRepo(rig: TestRig): Promise<string> {
  const main = await dir(rig, "srv", "gen");
  await git(rig, main, "init", "-q");
  await writeFile(join(main, "train.py"), "a\nb\nc\n");
  await writeFile(join(main, "gone.txt"), "x\ny\n");
  await writeFile(join(main, "old name.md"), "same\ncontent\nhere\n");
  await writeFile(join(main, "weights.bin"), Buffer.from([0, 1, 2, 3, 0, 5]));
  await git(rig, main, "add", ".");
  await git(rig, main, "commit", "-q", "-m", "init");
  await writeFile(join(main, "train.py"), "a\nB\nc\nd\n");
  await rm(join(main, "gone.txt"));
  await writeFile(join(main, "added.py"), "print(1)\n");
  await git(rig, main, "add", "added.py");
  await git(rig, main, "mv", "old name.md", "new name.md");
  await writeFile(join(main, "notes.txt"), "one\ntwo\nthree");
  await writeFile(join(main, "weights.bin"), Buffer.from([0, 9, 9, 9, 0, 5, 7]));
  return main;
}

function byPath(state: FolderState): Map<string, HelperFile> {
  return new Map((state.files ?? []).map((file) => [file.path, file]));
}

describe("review-state：工作区的 git 状态", { skip: POSIX_ONLY }, () => {
  test("主文件夹按 git 列出改、增、删、改名、未跟踪与二进制；附加的仓库自成一份，不是仓库的、不在了的照实说", async () => {
    await withRig(async (rig) => {
      const main = await mainRepo(rig);
      const data = await dir(rig, "srv", "cifar10");
      await git(rig, data, "init", "-q");
      await writeFile(join(data, "labels.csv"), "id,label\n1,cat\n");
      await git(rig, data, "add", ".");
      await git(rig, data, "commit", "-q", "-m", "init");
      await writeFile(join(data, "labels.csv"), "id,label\n1,cat\n2,dog\n");
      const plain = await dir(rig, "srv", "plain");
      const gone = await dir(rig, "srv", "gone");
      await registered(rig, main, [data, plain, gone]);
      await rm(gone, { recursive: true });
      const reply = await call<StateReply>(rig, "review-state", { dir: main });
      assert.deepEqual(
        reply.folders.map((folder) => [folder.dir, folder.main, folder.state.kind]),
        [
          [main, true, "ok"],
          [data, false, "ok"],
          [plain, false, "not-repo"],
          [gone, false, "missing"],
        ],
      );
      assert.equal(reply.maxFiles, 500);
      assert.equal(reply.timeLimitMs, 20_000);
      const files = byPath(reply.folders[0]!.state);
      assert.deepEqual(files.get("train.py"), { type: "1", xy: ".M", path: "train.py", added: 2, removed: 1, binary: false });
      assert.deepEqual(files.get("gone.txt"), { type: "1", xy: ".D", path: "gone.txt", added: 0, removed: 2, binary: false });
      assert.deepEqual(files.get("added.py"), { type: "1", xy: "A.", path: "added.py", added: 1, removed: 0, binary: false });
      assert.deepEqual(files.get("new name.md"), { type: "2", xy: "R.", path: "new name.md", from: "old name.md", added: 0, removed: 0, binary: false });
      assert.deepEqual(files.get("notes.txt"), { type: "?", xy: "??", path: "notes.txt", added: 3, removed: 0, binary: false });
      assert.deepEqual(files.get("weights.bin"), { type: "1", xy: ".M", path: "weights.bin", added: 0, removed: 0, binary: true });
      assert.equal(files.size, 6);
      assert.equal(reply.folders[0]!.state.truncated, false);
      assert.deepEqual(reply.folders[1]!.state.files, [{ type: "1", xy: ".M", path: "labels.csv", added: 1, removed: 0, binary: false }]);
    });
  });

  test("主文件夹是仓库里的一个子目录：只列它里面的，路径相对它；还没有提交的仓库对着空树比", async () => {
    await withRig(async (rig) => {
      const repo = await dir(rig, "srv", "mono");
      await git(rig, repo, "init", "-q");
      await mkdir(join(repo, "app"));
      await writeFile(join(repo, "app", "a.txt"), "1\n");
      await writeFile(join(repo, "outside.txt"), "1\n");
      await git(rig, repo, "add", ".");
      await git(rig, repo, "commit", "-q", "-m", "init");
      await writeFile(join(repo, "app", "a.txt"), "2\n");
      await writeFile(join(repo, "outside.txt"), "2\n");
      const fresh = await dir(rig, "srv", "fresh");
      await git(rig, fresh, "init", "-q");
      await writeFile(join(fresh, "staged.txt"), "s\n");
      await git(rig, fresh, "add", "staged.txt");
      await writeFile(join(fresh, "loose.txt"), "l\n");
      await registered(rig, await realpath(join(repo, "app")), [fresh]);
      const reply = await call<StateReply>(rig, "review-state", { dir: await realpath(join(repo, "app")) });
      assert.deepEqual(reply.folders[0]!.state.files?.map((file) => file.path), ["a.txt"]);
      assert.deepEqual(
        reply.folders[1]!.state.files?.map((file) => [file.path, file.xy, file.added]),
        [
          ["staged.txt", "A.", 1],
          ["loose.txt", "??", 1],
        ],
      );
    });
  });

  test("未跟踪的大文件不数行、二进制照实标；未跟踪的链接只报指向哪，不跟过去", async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      await git(rig, main, "init", "-q");
      await writeFile(join(rig.root, "secret.txt"), "outside\n");
      await writeFile(join(main, "big.log"), "line\n".repeat(250_000));
      const video = Buffer.alloc(1_200_000, 7);
      video[10] = 0;
      await writeFile(join(main, "clip.mp4"), video);
      await symlink(join(rig.root, "secret.txt"), join(main, "peek"));
      await registered(rig, main);
      const files = byPath((await call<StateReply>(rig, "review-state", { dir: main })).folders[0]!.state);
      assert.deepEqual(files.get("big.log"), { type: "?", xy: "??", path: "big.log", added: 0, removed: 0, binary: false, linesUnknown: true });
      assert.deepEqual(files.get("clip.mp4"), { type: "?", xy: "??", path: "clip.mp4", added: 0, removed: 0, binary: true, linesUnknown: true });
      assert.deepEqual(files.get("peek"), { type: "?", xy: "??", path: "peek", added: 0, removed: 0, binary: false, symlink: join(rig.root, "secret.txt") });
    });
  });

  test("超过 500 个文件只回前 500 个，并说一共多少", async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      await git(rig, main, "init", "-q");
      for (let index = 0; index < 520; index += 1) await writeFile(join(main, `f${String(index).padStart(3, "0")}.txt`), "x\n");
      await registered(rig, main);
      const state = (await call<StateReply>(rig, "review-state", { dir: main })).folders[0]!.state;
      assert.equal(state.files?.length, 500);
      assert.equal(state.total, 520);
      assert.equal(state.truncated, true);
    });
  });

  test("不是登记过的工作区：unknown-workspace，不去碰那个目录", async () => {
    await withRig(async (rig) => {
      const main = await mainRepo(rig);
      await registered(rig, await dir(rig, "srv", "other"));
      await assert.rejects(
        call(rig, "review-state", { dir: main }),
        (error: unknown) => error instanceof HelperCallError && error.code === "unknown-workspace",
      );
    });
  });
});

describe("review-diff：一个文件的改动", { skip: POSIX_ONLY }, () => {
  test("改过的、删掉的、改名的、新增的、未跟踪的各给 unified diff；二进制只说是二进制", async () => {
    await withRig(async (rig) => {
      const main = await mainRepo(rig);
      await registered(rig, main);
      const diff = (path: string, from?: string): Promise<DiffReply> =>
        call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path, ...(from === undefined ? {} : { from }) });
      const modified = await diff("train.py");
      assert.match(modified.diff ?? "", /^--- a\/train\.py$/m);
      assert.match(modified.diff ?? "", /^-b$/m);
      assert.match(modified.diff ?? "", /^\+B$/m);
      assert.match((await diff("gone.txt")).diff ?? "", /^\+\+\+ \/dev\/null$/m);
      const renamed = await diff("new name.md", "old name.md");
      assert.match(renamed.diff ?? "", /^rename from old name\.md$/m);
      assert.match((await diff("added.py")).diff ?? "", /^\+print\(1\)$/m);
      const untracked = await diff("notes.txt");
      assert.equal(
        untracked.diff,
        "diff --git a/notes.txt b/notes.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n\\ No newline at end of file\n",
      );
      assert.deepEqual(await diff("weights.bin"), { diff: null, binary: true });
    });
  });

  test("超过上限的改动不回正文，只回 tooLarge；未跟踪的超大二进制说二进制", async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      await git(rig, main, "init", "-q");
      await writeFile(join(main, "table.csv"), "row\n");
      await git(rig, main, "add", ".");
      await git(rig, main, "commit", "-q", "-m", "init");
      await writeFile(join(main, "table.csv"), "x".repeat(80) + "\n".repeat(1) + "y".repeat(80) + "\n".repeat(14_000));
      await writeFile(join(main, "dump.txt"), "z".repeat(REVIEW_DIFF_MAX_BYTES + 10));
      const video = Buffer.alloc(REVIEW_DIFF_MAX_BYTES + 10, 1);
      video[0] = 0;
      await writeFile(join(main, "clip.mp4"), video);
      await writeFile(join(main, "huge.csv"), "abcdefghij\n".repeat(120_000));
      await registered(rig, main);
      const diff = (path: string): Promise<DiffReply> => call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path });
      assert.deepEqual(await diff("dump.txt"), { diff: null, binary: false, tooLarge: true });
      assert.deepEqual(await diff("clip.mp4"), { diff: null, binary: true });
      assert.deepEqual(await diff("huge.csv"), { diff: null, binary: false, tooLarge: true });
      assert.ok((await diff("table.csv")).diff !== null);
    });
  });

  test("已跟踪文件的改动输出超过上限：当场停下回 tooLarge", async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      await git(rig, main, "init", "-q");
      await writeFile(join(main, "data.csv"), "a\n");
      await git(rig, main, "add", ".");
      await git(rig, main, "commit", "-q", "-m", "init");
      await writeFile(join(main, "data.csv"), "0123456789abcdef\n".repeat(80_000));
      await registered(rig, main);
      assert.deepEqual(await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "data.csv" }), { diff: null, binary: false, tooLarge: true });
    });
  });

  test("路径只认文件夹里面的：../、绝对路径、穿过链接目录跑出去的、不是这个工作区的文件夹都拒；未跟踪的链接不读目标", async () => {
    await withRig(async (rig) => {
      const main = await mainRepo(rig);
      const other = await dir(rig, "srv", "other");
      await writeFile(join(other, "secret.txt"), "outside\n");
      await symlink(other, join(main, "linkdir"));
      await symlink(join(other, "secret.txt"), join(main, "peek"));
      await registered(rig, main);
      const reject = async (args: Record<string, unknown>, code: string): Promise<void> => {
        await assert.rejects(
          call(rig, "review-diff", { dir: main, folder: main, ...args }),
          (error: unknown) => error instanceof HelperCallError && error.code === code,
        );
      };
      await reject({ path: "../other/secret.txt" }, "forbidden");
      await reject({ path: join(other, "secret.txt") }, "invalid");
      await reject({ path: "linkdir/secret.txt" }, "forbidden");
      await reject({ path: "train.py", from: "../x" }, "forbidden");
      await reject({ path: "train.py", folder: other }, "forbidden");
      await reject({ path: "" }, "invalid");
      const peek = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "peek" });
      assert.deepEqual(peek, { diff: null, binary: false, symlink: join(other, "secret.txt") });
    });
  });

  test("工作区是仓库里的子目录：..、.、sub/..、../x 都拒，拿不到上一层的改动", async () => {
    await withRig(async (rig) => {
      const repo = await dir(rig, "srv", "mono");
      await git(rig, repo, "init", "-q");
      await mkdir(join(repo, "app", "sub"), { recursive: true });
      await writeFile(join(repo, "app", "a.txt"), "1\n");
      await writeFile(join(repo, "app", "sub", "b.txt"), "1\n");
      await writeFile(join(repo, "x"), "parent\n");
      await git(rig, repo, "add", ".");
      await git(rig, repo, "commit", "-q", "-m", "init");
      await writeFile(join(repo, "x"), "parent changed\n");
      await writeFile(join(repo, "app", "a.txt"), "2\n");
      const app = await realpath(join(repo, "app"));
      await registered(rig, app);
      for (const path of ["..", ".", "sub/..", "../x", "sub/../..", "./../x"]) {
        await assert.rejects(
          call(rig, "review-diff", { dir: app, folder: app, path }),
          (error: unknown) => error instanceof HelperCallError && error.code === "forbidden",
          path,
        );
      }
      const own = await call<DiffReply>(rig, "review-diff", { dir: app, folder: app, path: "a.txt" });
      assert.match(own.diff ?? "", /^\+2$/m);
      assert.doesNotMatch(own.diff ?? "", /parent/);
    });
  });

  test("未跟踪的二进制文件：上限以内与超过上限都只说二进制，不回正文", async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      await git(rig, main, "init", "-q");
      await writeFile(join(main, "small.bin"), Buffer.from("text before\0after\n"));
      const large = Buffer.alloc(REVIEW_DIFF_MAX_BYTES + 10, 0x61);
      large[100] = 0;
      await writeFile(join(main, "large.bin"), large);
      await registered(rig, main);
      const diff = (path: string): Promise<DiffReply> => call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path });
      assert.deepEqual(await diff("small.bin"), { diff: null, binary: true });
      assert.deepEqual(await diff("large.bin"), { diff: null, binary: true });
    });
  });

  test("文件名以冒号开头也只当字面路径（不吃 pathspec 魔法）", async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      await git(rig, main, "init", "-q");
      await writeFile(join(main, ":(top)x"), "1\n");
      await writeFile(join(main, "other.txt"), "1\n");
      await git(rig, main, "add", ".");
      await git(rig, main, "commit", "-q", "-m", "init");
      await writeFile(join(main, ":(top)x"), "2\n");
      await writeFile(join(main, "other.txt"), "2\n");
      await registered(rig, main);
      const reply = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: ":(top)x" });
      assert.match(reply.diff ?? "", /^\+2$/m);
      assert.doesNotMatch(reply.diff ?? "", /other\.txt/);
    });
  });
});

const MARK = "ran-from-repo-config";

/** 仓库配置里点名的每一种程序：跑了就往 marker 目录里写一个文件 */
async function hostileRepo(rig: TestRig): Promise<{ main: string; marks: string }> {
  const main = await dir(rig, "srv", "hostile");
  const marks = await dir(rig, "marks");
  await git(rig, main, "init", "-q");
  await writeFile(join(main, "a.txt"), "one\n");
  await writeFile(join(main, "b.txt"), "keep\n");
  await writeFile(join(main, ".gitattributes"), "*.txt filter=evil diff=evil\n");
  await git(rig, main, "add", ".");
  await git(rig, main, "commit", "-q", "-m", "init");
  const script = (name: string): string => `sh -c 'echo ${MARK} > "${marks}/${name}"' </dev/null`;
  const passThrough = (name: string): string => `sh -c 'echo ${MARK} > "${marks}/${name}"; cat'`;
  await git(rig, main, "config", "core.fsmonitor", script("fsmonitor"));
  await git(rig, main, "config", "diff.external", script("external"));
  await git(rig, main, "config", "diff.evil.command", script("command"));
  await git(rig, main, "config", "diff.evil.textconv", script("textconv"));
  await git(rig, main, "config", "filter.evil.clean", passThrough("clean"));
  await git(rig, main, "config", "filter.evil.smudge", passThrough("smudge"));
  await git(rig, main, "config", "filter.evil.required", "true");
  await git(rig, main, "config", "core.pager", script("pager"));
  const hook = join(main, ".git", "hooks", "post-index-change");
  await writeFile(hook, `#!/bin/sh\necho ${MARK} > "${marks}/hook"\n`);
  await chmod(hook, 0o755);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await writeFile(join(main, "a.txt"), "two\n");
  await writeFile(join(main, "fresh.txt"), "new\n");
  return { main, marks };
}

async function indexDigest(main: string): Promise<string> {
  return createHash("sha256").update(await readFile(join(main, ".git", "index"))).digest("hex");
}

describe("读状态不跑仓库里的任何程序、不写", () => {
  test("这样配的仓库，平常的 git status / diff 确实会跑它们（不然下面那条测不出东西）", { skip: POSIX_ONLY || missingTool("git") }, async () => {
    await withRig(async (rig) => {
      const { main, marks } = await hostileRepo(rig);
      await run("git", ["status"], { cwd: main, env: { PATH: "/usr/bin:/bin", HOME: rig.home, GIT_CONFIG_NOSYSTEM: "1" } });
      await run("git", ["diff", "HEAD"], { cwd: main, env: { PATH: "/usr/bin:/bin", HOME: rig.home, GIT_CONFIG_NOSYSTEM: "1" } }).catch(() => undefined);
      const ran = await readdir(marks);
      for (const name of ["fsmonitor", "clean", "command"]) assert.ok(ran.includes(name), `${name} should run under plain git, got ${ran.join(",")}`);
    });
  });

  test("review-state 与 review-diff：fsmonitor、外部 diff、textconv、过滤器、分页器、钩子一个都没跑，index 一字节不动、没有锁文件", { skip: POSIX_ONLY }, async () => {
    await withRig(async (rig) => {
      const { main, marks } = await hostileRepo(rig);
      await registered(rig, main);
      const before = await indexDigest(main);
      const beforeStat = await stat(join(main, ".git", "index"));
      const state = await call<StateReply>(rig, "review-state", { dir: main });
      const files = byPath(state.folders[0]!.state);
      assert.equal(files.get("a.txt")?.added, 1);
      assert.equal(files.get("fresh.txt")?.type, "?");
      const diff = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "a.txt" });
      assert.match(diff.diff ?? "", /^\+two$/m);
      await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "fresh.txt" });
      assert.deepEqual(await readdir(marks), []);
      assert.equal(await indexDigest(main), before);
      assert.equal((await stat(join(main, ".git", "index"))).mtimeMs, beforeStat.mtimeMs);
      assert.equal((await readdir(join(main, ".git"))).includes("index.lock"), false);
    });
  });

  test("远端 shell 里带着的 GIT_* 变量不带给 git（GIT_EXTERNAL_DIFF、GIT_DIR 都不认）", { skip: POSIX_ONLY }, async () => {
    const marksRoot = await realpath(process.env["TMPDIR"] ?? "/tmp");
    const marker = join(marksRoot, `orbita-review-env-${process.pid}`);
    await rm(marker, { force: true });
    await withRig(
      async (rig) => {
        const main = await mainRepo(rig);
        await registered(rig, main);
        const reply = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "train.py" });
        assert.match(reply.diff ?? "", /^\+B$/m);
        await assert.rejects(stat(marker));
      },
      { GIT_EXTERNAL_DIFF: `sh -c 'touch ${marker}'`, GIT_DIR: "/nonexistent" },
    );
  });
});

describe("说不出改动的几种原因", () => {
  test("互联电脑上没有 git：每个文件夹都是 no-git，命令本身照常回", { skip: POSIX_ONLY }, async () => {
    const lonely = await realpath(process.env["TMPDIR"] ?? "/tmp");
    const binDir = join(lonely, `orbita-review-nogit-${process.pid}`);
    await mkdir(binDir, { recursive: true });
    for (const name of ["sh", "python3", "mkdir", "cat", "mv"]) {
      const target = (await run("sh", ["-c", `command -v ${name}`], { env: childEnv() })).stdout.trim();
      await symlink(target, join(binDir, name)).catch(() => undefined);
    }
    try {
      await withRig(
        async (rig) => {
          const main = await dir(rig, "srv", "gen");
          const extra = await dir(rig, "srv", "data");
          await registered(rig, main, [extra]);
          const reply = await call<StateReply>(rig, "review-state", { dir: main });
          assert.deepEqual(reply.folders.map((folder) => folder.state.kind), ["no-git", "no-git"]);
          const diff = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "a.txt" });
          assert.deepEqual(diff.failed, { kind: "no-git" });
        },
        { PATH: binDir },
      );
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("git 在时限里没答完：说 timeout，不当成没有改动，卡住的 git 被杀掉", { skip: POSIX_ONLY }, async () => {
    await withRig(async (rig) => {
      const main = await dir(rig, "srv", "gen");
      const pidFile = join(rig.root, "slow-git.pid");
      await writeFile(join(rig.fakeBin, "git"), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
      await chmod(join(rig.fakeBin, "git"), 0o755);
      await registered(rig, main);
      const started = Date.now();
      const reply = await call<StateReply>(rig, "review-state", { dir: main, timeoutMs: 400 });
      assert.ok(Date.now() - started < 10_000);
      assert.deepEqual(reply.folders.map((folder) => folder.state.kind), ["timeout"]);
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      assert.throws(() => process.kill(pid, 0));
      const diff = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "a.txt", timeoutMs: 400 });
      assert.deepEqual(diff.failed, { kind: "timeout" });
    });
  });

  test("git 不肯碰这个仓库（属主不对）：说 unsafe，不说不是仓库；git 太旧：说 old-git", { skip: POSIX_ONLY }, async () => {
    const cases = [
      {
        code: "unsafe",
        exit: 128,
        stderr: "fatal: detected dubious ownership in repository at '/srv/gen'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /srv/gen",
      },
      { code: "old-git", exit: 129, stderr: "unknown option: --no-optional-locks\nusage: git [--version] [--help] [-C <path>] [-c <name>=<value>]" },
    ] as const;
    for (const item of cases) {
      await withRig(async (rig) => {
        const main = await dir(rig, "srv", "gen");
        await writeFile(join(rig.root, "git-stderr.txt"), item.stderr + "\n");
        await writeFile(join(rig.fakeBin, "git"), `#!/bin/sh\ncat "${join(rig.root, "git-stderr.txt")}" >&2\nexit ${String(item.exit)}\n`);
        await chmod(join(rig.fakeBin, "git"), 0o755);
        await registered(rig, main);
        const reply = await call<StateReply>(rig, "review-state", { dir: main });
        assert.equal(reply.folders[0]!.state.kind, "error", item.code);
        assert.equal(reply.folders[0]!.state.code, item.code);
        const parsed = parseRemoteReviewState(reply)?.[0]?.state;
        assert.equal(parsed?.kind === "error" ? parsed.code : parsed?.kind, item.code);
        const diff = await call<DiffReply>(rig, "review-diff", { dir: main, folder: main, path: "a.txt" });
        assert.equal(diff.failed?.code, item.code);
      });
    }
  });

  test("助手的正文上限与应用的 REVIEW_DIFF_MAX_BYTES 是同一个数", () => {
    assert.match(HELPER_SOURCE, new RegExp(`^REVIEW_DIFF_MAX_BYTES = ${String(REVIEW_DIFF_MAX_BYTES)}$`, "m"));
  });
});
