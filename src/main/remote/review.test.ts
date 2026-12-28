import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { REVIEW_DIFF_MAX_LINES } from "../../shared/review.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { parseRemoteReviewDiff, parseRemoteReviewState, remoteReviewKindOf, RemoteReviewService } from "./review.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId } from "./test-rig.ts";

const run = promisify(execFile);

describe("remoteReviewKindOf：porcelain v2 的一行对最近一次提交而言是什么", () => {
  test("改、增、删、改名、未跟踪、冲突", () => {
    assert.equal(remoteReviewKindOf("1", ".M", undefined), "modified");
    assert.equal(remoteReviewKindOf("1", "MM", undefined), "modified");
    assert.equal(remoteReviewKindOf("1", "T.", undefined), "modified");
    assert.equal(remoteReviewKindOf("1", "A.", undefined), "added");
    assert.equal(remoteReviewKindOf("1", "AM", undefined), "added");
    assert.equal(remoteReviewKindOf("1", ".D", undefined), "deleted");
    assert.equal(remoteReviewKindOf("1", "D.", undefined), "deleted");
    assert.equal(remoteReviewKindOf("1", "MD", undefined), "deleted");
    assert.equal(remoteReviewKindOf("2", "R.", "old.md"), "renamed");
    assert.equal(remoteReviewKindOf("2", "RM", "old.md"), "renamed");
    assert.equal(remoteReviewKindOf("?", "??", undefined), "untracked");
    assert.equal(remoteReviewKindOf("u", "UU", undefined), "modified");
  });

  test("对提交而言没变的不列；改名后又删掉的算原路径被删；原路径不在这个文件夹里的改名、复制算新增", () => {
    assert.equal(remoteReviewKindOf("1", "AD", undefined), null);
    assert.equal(remoteReviewKindOf("2", "RD", "old.md"), "deleted");
    assert.equal(remoteReviewKindOf("2", "CD", "base.md"), null);
    assert.equal(remoteReviewKindOf("2", "R.", undefined), "added");
    assert.equal(remoteReviewKindOf("2", "C.", "base.md"), "added");
  });
});

const file = (over: Record<string, unknown>): Record<string, unknown> => ({ type: "1", xy: ".M", path: "a.txt", added: 1, removed: 2, binary: false, ...over });

describe("parseRemoteReviewState：助手的回执当不可信数据", () => {
  test("主文件夹只认第一项；每种状态原样归类；行数、二进制、链接、行数未知照实带上", () => {
    const folders = parseRemoteReviewState({
      folders: [
        {
          dir: "/srv/gen",
          main: true,
          state: {
            kind: "ok",
            total: 4,
            truncated: false,
            files: [
              file({}),
              file({ type: "2", xy: "R.", path: "new.md", from: "old.md", added: 0, removed: 0 }),
              file({ type: "?", xy: "??", path: "clip.mp4", added: 9, binary: true, linesUnknown: true }),
              file({ type: "?", xy: "??", path: "peek", added: 0, removed: 0, symlink: "/etc/passwd" }),
              file({ type: "2", xy: "RD", path: "moved.md", from: "was.md", added: 0, removed: 3 }),
            ],
          },
        },
        { dir: "/srv/data", main: true, state: { kind: "not-repo" } },
        { dir: "/srv/slow", main: false, state: { kind: "timeout" } },
        { dir: "/srv/odd", main: false, state: { kind: "error", code: "unsafe", message: "dubious ownership" } },
        { dir: "/srv/weird", main: false, state: { kind: "error", code: "rm -rf", message: 42 } },
      ],
    });
    assert.deepEqual(folders, [
      {
        dir: "/srv/gen",
        main: true,
        state: {
          kind: "ok",
          total: 5,
          truncated: false,
          entries: [
            { path: "a.txt", kind: "modified", added: 1, removed: 2, binary: false },
            { path: "new.md", kind: "renamed", from: "old.md", added: 0, removed: 0, binary: false },
            { path: "clip.mp4", kind: "untracked", added: 0, removed: 0, binary: true, lineCountUnknown: true },
            { path: "peek", kind: "untracked", added: 0, removed: 0, binary: false, symlink: "/etc/passwd" },
            { path: "was.md", kind: "deleted", added: 0, removed: 3, binary: false },
          ],
        },
      },
      { dir: "/srv/data", main: false, state: { kind: "not-repo" } },
      { dir: "/srv/slow", main: false, state: { kind: "timeout" } },
      { dir: "/srv/odd", main: false, state: { kind: "error", code: "unsafe", message: "dubious ownership" } },
      { dir: "/srv/weird", main: false, state: { kind: "error", code: "failed", message: "" } },
    ]);
  });

  test("跑出文件夹的路径、绝对路径、重复的、形状不对的条目丢掉；超过 500 条截住并标 truncated", () => {
    const many = Array.from({ length: 520 }, (_, index) => file({ path: `f${String(index)}.txt` }));
    const folders = parseRemoteReviewState({
      folders: [
        {
          dir: "/srv/gen",
          state: {
            kind: "ok",
            files: [file({ path: "../escape" }), file({ path: "/etc/passwd" }), file({ path: "a/../../x" }), file({ added: -1 }), file({ xy: "M" }), file({ from: "../x", type: "2", xy: "R." }), ...many, file({ path: "f0.txt" })],
          },
        },
      ],
    });
    const state = folders?.[0]?.state;
    assert.equal(state?.kind, "ok");
    if (state?.kind !== "ok") return;
    assert.equal(state.entries.length, 500);
    assert.equal(state.entries[0]?.path, "f0.txt");
    assert.equal(state.truncated, true);
    assert.equal(state.total, 520);
  });

  test("同一路径出现两次：只列一行，总数也只算一次", () => {
    const folders = parseRemoteReviewState({ folders: [{ dir: "/srv/gen", state: { kind: "ok", files: [file({ path: "a.txt" }), file({ path: "a.txt", added: 9 }), file({ path: "b.txt" })] } }] });
    const state = folders?.[0]?.state;
    assert.deepEqual(state?.kind === "ok" ? { paths: state.entries.map((entry) => entry.path), added: state.entries[0]?.added, total: state.total, truncated: state.truncated } : null, {
      paths: ["a.txt", "b.txt"],
      added: 1,
      total: 2,
      truncated: false,
    });
  });

  test("没有 folders、第一项不是绝对路径、状态不认识：整份不要", () => {
    assert.equal(parseRemoteReviewState(null), null);
    assert.equal(parseRemoteReviewState({ folders: [] }), null);
    assert.equal(parseRemoteReviewState({ folders: [{ dir: "srv", state: { kind: "ok", files: [] } }] }), null);
    assert.equal(parseRemoteReviewState({ folders: [{ dir: "/srv", state: { kind: "maybe" } }] }), null);
  });
});

describe("parseRemoteReviewDiff：与本机审查面板同一个 ReviewDiff，「太大」同一个判法", () => {
  test("正文、二进制、链接、太大、没改动、失败", () => {
    assert.deepEqual(parseRemoteReviewDiff({ diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n", binary: false }), { diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b", binary: false, restored: false });
    assert.deepEqual(parseRemoteReviewDiff({ diff: null, binary: true }), { diff: null, binary: true, restored: false });
    assert.deepEqual(parseRemoteReviewDiff({ diff: null, binary: false, symlink: "../t" }), { diff: null, binary: false, restored: false, symlink: "../t" });
    assert.equal(parseRemoteReviewDiff({ diff: null, binary: false, tooLarge: true }).tooLarge?.exceeded, "bytes");
    assert.deepEqual(parseRemoteReviewDiff({ diff: null, binary: false }), { diff: null, binary: false, restored: true });
    assert.equal(parseRemoteReviewDiff({ diff: null, binary: false, failed: { kind: "timeout" } }).error?.reason, "failed");
    assert.equal(parseRemoteReviewDiff("nope").error?.reason, "failed");
  });

  test("助手按字节放行、但行数超过本机的上限：一样说太大", () => {
    const diff = `--- a/x\n+++ b/x\n@@ -0,0 +1,${String(REVIEW_DIFF_MAX_LINES + 1)} @@\n${"+1\n".repeat(REVIEW_DIFF_MAX_LINES + 1)}`;
    assert.equal(parseRemoteReviewDiff({ diff, binary: false }).tooLarge?.exceeded, "lines");
    const ok = `--- a/x\n+++ b/x\n@@ -0,0 +1,${String(REVIEW_DIFF_MAX_LINES)} @@\n${"+1\n".repeat(REVIEW_DIFF_MAX_LINES)}`;
    assert.equal(parseRemoteReviewDiff({ diff: ok, binary: false }).tooLarge, undefined);
  });
});

const HOST = { id: "gpubox", name: "gpubox", ssh: "dev@gpubox.example", claudeConfigDir: null, claudePath: null, me: null };

function snapshotOf(dir: string, attached: readonly string[] = []): RemoteSnapshot {
  return {
    workspaces: [
      {
        id: "ws-0123456789ab",
        host: "gpubox",
        dir,
        name: "gen",
        me: null,
        connection: { status: "online", syncedAt: 1 },
        sessions: [],
        notes: { open: [], done: [], doneTotal: 0 },
        attached: attached.map((item) => ({ dir: item, addedBy: null, addedAt: 0 })),
      },
    ],
  } as unknown as RemoteSnapshot;
}

function fakeExec(answer: (cmd: string) => SshExecResult): { exec: SshExecutor; calls: () => string[] } {
  const seen: string[] = [];
  const exec: SshExecutor = async (request: SshExecRequest) => {
    if (request.command.startsWith("test -f")) return { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null };
    const cmd = (JSON.parse((request.stdin ?? "").split("\n")[0] ?? "{}") as { cmd?: string }).cmd ?? "";
    seen.push(cmd);
    return answer(cmd);
  };
  return { exec, calls: () => seen };
}

const config: RemoteConfig = { hosts: [HOST], links: [] };

describe("RemoteReviewService", () => {
  test("老助手不认识这两条命令：说 old-helper，不当成连不上，也不当成没有改动", async () => {
    const helper = fakeExec((cmd) => ({ code: 1, stdout: `{"ok": false, "error": {"code": "unknown-command", "message": "unknown cmd: ${cmd}"}}\n`, stderr: "", timedOut: false, spawnError: null }));
    const service = new RemoteReviewService({ exec: helper.exec, loadConfig: async () => config, getSnapshot: () => snapshotOf("/srv/gen") });
    const listed = await service.list({ host: "gpubox", dir: "/srv/gen" });
    assert.deepEqual(listed.ok ? null : listed.failure, "old-helper");
    const diff = await service.diff({ host: "gpubox", dir: "/srv/gen", folder: "/srv/gen", path: "a.txt" });
    assert.deepEqual(diff.ok ? null : diff.failure, "old-helper");
    assert.deepEqual(helper.calls(), ["review-state", "review-diff"]);
  });

  test("ssh 断了：offline；工作区不在快照里、文件夹不是它的：不去问助手", async () => {
    const helper = fakeExec(() => ({ code: 255, stdout: "", stderr: "Connection refused", timedOut: false, spawnError: null }));
    const service = new RemoteReviewService({ exec: helper.exec, loadConfig: async () => config, getSnapshot: () => snapshotOf("/srv/gen", ["/srv/data"]) });
    const listed = await service.list({ host: "gpubox", dir: "/srv/gen" });
    assert.equal(listed.ok ? null : listed.failure, "offline");
    const missing = await service.list({ host: "gpubox", dir: "/srv/other" });
    assert.equal(missing.ok ? null : missing.failure, "missing");
    const outside = await service.diff({ host: "gpubox", dir: "/srv/gen", folder: "/srv", path: "gen/a.txt" });
    assert.equal(outside.ok ? outside.diff.error?.reason : null, "outside-workspace");
    const nohost = await new RemoteReviewService({ exec: helper.exec, loadConfig: async () => null, getSnapshot: () => snapshotOf("/srv/gen") }).list({ host: "gpubox", dir: "/srv/gen" });
    assert.equal(nohost.ok ? null : nohost.failure, "offline");
    assert.deepEqual(helper.calls(), ["review-state"]);
  });

  test("助手拒了路径（forbidden / invalid）：回执里说在工作区之外 / 请求无效，面板照常", async () => {
    const helper = fakeExec(() => ({ code: 1, stdout: '{"ok": false, "error": {"code": "forbidden", "message": "path is outside the folder"}}\n', stderr: "", timedOut: false, spawnError: null }));
    const service = new RemoteReviewService({ exec: helper.exec, loadConfig: async () => config, getSnapshot: () => snapshotOf("/srv/gen", ["/srv/data"]) });
    const diff = await service.diff({ host: "gpubox", dir: "/srv/gen", folder: "/srv/data", path: "x" });
    assert.equal(diff.ok ? diff.diff.error?.reason : null, "outside-workspace");
  });

  test("一整趟：真助手、真 git，列表与正文都到手", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      const me = testPersonId("c");
      await nameOnRig(rig, me, "Alex");
      const main = join(rig.home, "gen");
      await mkdir(main, { recursive: true });
      const real = await realpath(main);
      const env = { PATH: "/usr/bin:/bin", HOME: rig.home, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]) => run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: real, env });
      await git("init", "-q");
      await writeFile(join(real, "a.txt"), "1\n");
      await git("add", ".");
      await git("commit", "-q", "-m", "init");
      await writeFile(join(real, "a.txt"), "2\n");
      await writeFile(join(real, "b.txt"), "new\n");
      await addRemoteWorkspace(rig.exec, "local", { dir: real, name: "gen", identityId: me });
      const service = new RemoteReviewService({
        exec: rig.exec,
        loadConfig: async () => ({ hosts: [{ ...HOST, ssh: "local" }], links: [] }),
        getSnapshot: () => snapshotOf(real),
      });
      const listed = await service.list({ host: "gpubox", dir: real });
      assert.equal(listed.ok, true, listed.ok ? "" : listed.detail);
      if (!listed.ok) return;
      const state = listed.folders[0]?.state;
      assert.deepEqual(state?.kind === "ok" ? state.entries.map((entry) => [entry.path, entry.kind, entry.added, entry.removed]) : null, [
        ["a.txt", "modified", 1, 1],
        ["b.txt", "untracked", 1, 0],
      ]);
      const diff = await service.diff({ host: "gpubox", dir: real, folder: real, path: "a.txt" });
      assert.match(diff.ok ? (diff.diff.diff ?? "") : "", /^\+2$/m);
    } finally {
      await rig.cleanup();
    }
  });
});
