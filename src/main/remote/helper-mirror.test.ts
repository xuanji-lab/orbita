import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMirrorLink, parseMirrorSessionMeta } from "../../shared/cloud-mirror.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY, readMirrorCopy } from "./test-rig.ts";

let root = "";
let home = "";
let helperPath = "";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-mirror-helper-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const ID_ME = "aa".repeat(16);
const ID_SAM = "bb".repeat(16);
const WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const SID = "11111111-1111-4111-8111-111111111111";
const ANCHOR = "0".repeat(64);

interface Reply {
  code: number | null;
  ok: boolean;
  data: Record<string, unknown>;
  error: string | null;
}

function runHelper(cmd: string, args: Record<string, unknown>, stdin = ""): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, "--stdin"], { env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: home } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
      resolve({ code, ok: parsed.ok, data: parsed.data ?? {}, error: parsed.error?.code ?? null });
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n${stdin}`);
  });
}

/**
 * 包着真的助手跑：FAIL_CREATE 结尾的路径带 O_CREAT 打开、FAIL_UNLINK 结尾的路径删，都报盘满 / 不让删；
 * PAUSE_AT 结尾的路径第一次打开之前写 PAUSE_DIR/paused，等到 PAUSE_DIR/go 再接着走
 */
const WRAPPER = String.raw`import errno, os, sys, time
helper = sys.argv[1]
create = os.environ.get("FAIL_CREATE", "")
unlink = os.environ.get("FAIL_UNLINK", "")
pause = os.environ.get("PAUSE_AT", "")
pause_dir = os.environ.get("PAUSE_DIR", "")
held = []
real_open = os.open
def fault_open(path, flags, *args, **kwargs):
    if pause and not held and str(path).endswith(pause):
        held.append(1)
        with open(os.path.join(pause_dir, "paused"), "w") as handle:
            handle.write("1")
        deadline = time.time() + 30
        while not os.path.exists(os.path.join(pause_dir, "go")) and os.path.isdir(pause_dir) and time.time() < deadline:
            time.sleep(0.01)
    if create and str(path).endswith(create) and flags & os.O_CREAT:
        raise OSError(errno.ENOSPC, "No space left on device", str(path))
    return real_open(path, flags, *args, **kwargs)
os.open = fault_open
real_unlink = os.unlink
def fault_unlink(path, *args, **kwargs):
    if unlink and str(path).endswith(unlink):
        raise OSError(errno.EPERM, "Operation not permitted", str(path))
    return real_unlink(path, *args, **kwargs)
os.unlink = fault_unlink
sys.argv = [helper] + sys.argv[2:]
with open(helper, "r", encoding="utf-8") as handle:
    source = handle.read()
exec(compile(source, helper, "exec"), {"__name__": "__main__", "__file__": helper})
`;

function runWrapped(cmd: string, args: Record<string, unknown>, faults: { FAIL_CREATE?: string; FAIL_UNLINK?: string; PAUSE_AT?: string; PAUSE_DIR?: string }): Promise<Reply & { message: string }> {
  return new Promise((resolve, reject) => {
    const wrapper = join(root, "wrapper.py");
    void writeFile(wrapper, WRAPPER, "utf8").then(() => {
      const child = spawn("python3", [wrapper, helperPath, "--stdin"], { env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: home, ...faults } });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => {
        const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") as { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
        resolve({ code, ok: parsed.ok, data: parsed.data ?? {}, error: parsed.error?.code ?? null, message: parsed.error?.message ?? "" });
      });
      child.stdin.end(`${JSON.stringify({ cmd, args })}\n`);
    }, reject);
  });
}

const shared = (): string => join(home, ".orbita-shared");
const sessionsDir = (): string => join(shared(), "mirrors", LINK, "sessions");

async function setup(): Promise<void> {
  await rm(home, { recursive: true, force: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(join(shared(), "people.json"), JSON.stringify({ people: [{ id: ID_ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(shared(), "workspaces.json"), JSON.stringify({ workspaces: [{ id: WS, dir: "/srv/game", name: "game", createdBy: { id: ID_ME }, createdAt: 1 }] }));
}

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function appendItem(data: string, expect: { generation: number; bytes: number }, sourceBytes: number): Record<string, unknown> {
  return {
    sessionId: SID,
    op: "append",
    expect,
    length: Buffer.byteLength(data),
    sha256: sha(data),
    source: { bytes: sourceBytes, anchor: ANCHOR },
    title: "修登录页",
    createdAt: 5,
  };
}

async function push(items: Record<string, unknown>[], stdin: string, identityId = ID_ME): Promise<Reply> {
  return runHelper("mirror-push", { linkId: LINK, identityId, running: [SID], items }, stdin);
}

async function link(): Promise<Reply> {
  return runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: WS, identityId: ID_ME, client: { name: "orbita", version: "0.0.0-test" } });
}

async function metaOnDisk(): Promise<ReturnType<typeof parseMirrorSessionMeta>> {
  return parseMirrorSessionMeta(JSON.parse(await readFile(join(sessionsDir(), `${SID}.meta.json`), "utf8")));
}

describe("helper mirror-link", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  test("不在名册里 → no-identity，mirrors/ 都不建；目标共享工作区不在名单里 → unknown-workspace", async () => {
    const stranger = await runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: WS, identityId: ID_SAM });
    assert.equal(stranger.error, "no-identity");
    const unknown = await runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: "ws-ffffffffffff", identityId: ID_ME });
    assert.equal(unknown.error, "unknown-workspace");
    await assert.rejects(stat(join(shared(), "mirrors")));
  });

  test("建关联：link.json 0600、形状合法、回共享工作区的名字；同一个人同一个目标再建 = 幂等，换了人 / 目标 = conflict", async () => {
    const first = await link();
    assert.equal(first.ok, true);
    assert.equal(first.data["workspaceName"], "game");
    const path = join(shared(), "mirrors", LINK, "link.json");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(join(shared(), "mirrors", LINK))).mode & 0o777, 0o700);
    const onDisk = parseMirrorLink(JSON.parse(await readFile(path, "utf8")));
    assert.ok(onDisk !== null);
    assert.equal(onDisk.ownerId, ID_ME);
    assert.equal(onDisk.cloudWorkspaceId, WS);
    assert.deepEqual(onDisk.running, []);
    const again = await link();
    assert.equal(again.ok, true);
    assert.equal(again.data["created"], false);
    await writeFile(join(shared(), "people.json"), JSON.stringify({ people: [{ id: ID_ME, name: "Alex Lin" }, { id: ID_SAM, name: "Sam Lee" }] }));
    const other = await runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: WS, identityId: ID_SAM });
    assert.equal(other.error, "conflict");
  });
});

describe("helper mirror-push", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await link();
  });

  test("append：新副本从互联电脑钟起代、提交点 meta 记 bytes 与 source；心跳盖 aliveAt / running", async () => {
    const line = '{"kind":"user","text":"hi"}\n';
    const reply = await push([appendItem(line, { generation: 0, bytes: 0 }, 100)], line);
    assert.equal(reply.ok, true);
    const results = reply.data["results"] as { ok: boolean }[];
    assert.equal(results[0]?.ok, true);
    const meta = await metaOnDisk();
    assert.ok(meta !== null);
    assert.ok(meta.generation > 1_000_000_000_000, "新副本的代号取互联电脑钟的毫秒数");
    assert.equal(meta.bytes, Buffer.byteLength(line));
    assert.deepEqual(meta.source, { bytes: 100, anchor: ANCHOR });
    assert.equal(meta.title, "修登录页");
    assert.equal(await readFile(join(sessionsDir(), `${SID}.g${meta.generation}.jsonl`), "utf8"), line);
    assert.equal((await stat(join(sessionsDir(), `${SID}.meta.json`))).mode & 0o777, 0o600);
    const linkJson = parseMirrorLink(JSON.parse(await readFile(join(shared(), "mirrors", LINK, "link.json"), "utf8")));
    assert.deepEqual(linkJson?.running, [SID]);
  });

  test("回执丢了重推（expect 是旧的）→ conflict + 现在的 meta，盘上一个字节都不多", async () => {
    const line = '{"kind":"user","text":"once"}\n';
    await push([appendItem(line, { generation: 0, bytes: 0 }, 50)], line);
    const before = await metaOnDisk();
    const again = await push([appendItem(line, { generation: 0, bytes: 0 }, 50)], line);
    const result = (again.data["results"] as { ok: boolean; code: string; meta: unknown }[])[0];
    assert.equal(result?.ok, false);
    assert.equal(result?.code, "conflict");
    assert.deepEqual(parseMirrorSessionMeta(result?.meta), before);
    assert.ok(before !== null);
    assert.equal(await readFile(join(sessionsDir(), `${SID}.g${before.generation}.jsonl`), "utf8"), line);
    // 同一代、旧的字节数（第二次推送提交了、回执丢了）同样 conflict
    const stale = await push([appendItem(line, { generation: before.generation, bytes: 0 }, 50)], line);
    assert.equal((stale.data["results"] as { code: string }[])[0]?.code, "conflict");
    assert.equal(await readFile(join(sessionsDir(), `${SID}.g${before.generation}.jsonl`), "utf8"), line);
  });

  test("上次提交前崩溃留下的半截尾巴：下一次 append 先截到 meta.bytes 再写", async () => {
    const one = '{"n":1}\n';
    await push([appendItem(one, { generation: 0, bytes: 0 }, 8)], one);
    const meta = await metaOnDisk();
    assert.ok(meta !== null);
    const log = join(sessionsDir(), `${SID}.g${meta.generation}.jsonl`);
    await writeFile(log, one + '{"n":2,"half', "utf8"); // 数据写了、meta 没换（被杀在提交点之前）
    const two = '{"n":2}\n';
    await push([appendItem(two, { generation: meta.generation, bytes: meta.bytes }, 16)], two);
    assert.equal(await readFile(log, "utf8"), one + two);
  });

  test("摘要对不上 / 总长对不上 → bad-digest，整批什么都不写", async () => {
    const line = '{"n":1}\n';
    const bad = await push([{ ...appendItem(line, { generation: 0, bytes: 0 }, 8), sha256: sha("别的") }], line);
    assert.equal(bad.error, "bad-digest");
    const short = await push([appendItem(line, { generation: 0, bytes: 0 }, 8)], line.slice(0, 3));
    assert.equal(short.error, "bad-digest");
    assert.deepEqual(await readdir(sessionsDir()), []);
  });

  test("换代：stage 分块进 .part，commit 改名成新的一代（+1）并换 meta，旧的一代与暂存都删掉；空日志也能换（先 stage 一个空的）", async () => {
    const line = '{"n":1}\n';
    await push([appendItem(line, { generation: 0, bytes: 0 }, 8)], line);
    const old = await metaOnDisk();
    assert.ok(old !== null);
    const a = '{"v":"a"}\n';
    const b = '{"v":"b"}\n';
    const stage = (data: string, partBytes: number): Record<string, unknown> => ({
      sessionId: SID, op: "stage", expect: { generation: old.generation, partBytes }, length: Buffer.byteLength(data), sha256: sha(data),
    });
    const s1 = await push([stage(a, 0)], a);
    assert.equal((s1.data["results"] as { partBytes: number }[])[0]?.partBytes, a.length);
    assert.deepEqual(await metaOnDisk(), old);
    await push([stage(b, a.length)], b);
    const commit = {
      sessionId: SID, op: "commit", expect: { generation: old.generation, partBytes: a.length + b.length }, length: 0, sha256: sha(""),
      source: { bytes: 20, anchor: "1".repeat(64) }, title: "改过的标题", createdAt: 5,
    };
    const c = await push([commit], "");
    assert.equal((c.data["results"] as { ok: boolean }[])[0]?.ok, true);
    const next = await metaOnDisk();
    assert.equal(next?.generation, old.generation + 1);
    assert.equal(next?.bytes, a.length + b.length);
    assert.deepEqual((await readdir(sessionsDir())).sort(), [`${SID}.g${old.generation + 1}.jsonl`, `${SID}.meta.json`]);
    assert.equal(await readFile(join(sessionsDir(), `${SID}.g${old.generation + 1}.jsonl`), "utf8"), a + b);
    await push([stage("", 0)].map((item) => ({ ...item, expect: { generation: old.generation + 1, partBytes: 0 } })), "");
    await push([{ ...commit, expect: { generation: old.generation + 1, partBytes: 0 } }], "");
    assert.equal((await metaOnDisk())?.bytes, 0);
  });

  test("目标共享工作区从名单里删了 → target-missing，不写；mirror-state 报 targetMissing", async () => {
    await writeFile(join(shared(), "workspaces.json"), JSON.stringify({ workspaces: [] }));
    const line = '{"n":1}\n';
    const reply = await push([appendItem(line, { generation: 0, bytes: 0 }, 8)], line);
    assert.equal(reply.error, "target-missing");
    const state = await runHelper("mirror-state", { linkId: LINK });
    assert.equal(state.data["targetMissing"], true);
    assert.deepEqual(state.data["sessions"], []);
  });
});

describe("读者与换代 / 删除交错（shared/cloud-mirror.ts 的读者规矩）", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await link();
  });

  const OLD = '{"v":"old-1"}\n{"v":"old-2"}\n';
  const NEW = '{"v":"new-1"}\n';

  async function regenerate(text: string): Promise<void> {
    const current = await metaOnDisk();
    assert.ok(current !== null);
    const staged = await push([{ sessionId: SID, op: "stage", expect: { generation: current.generation, partBytes: 0 }, length: Buffer.byteLength(text), sha256: sha(text) }], text);
    assert.equal(staged.ok, true);
    const committed = await push(
      [{ sessionId: SID, op: "commit", expect: { generation: current.generation, partBytes: Buffer.byteLength(text) }, length: 0, sha256: sha(""), source: { bytes: 99, anchor: ANCHOR }, title: "", createdAt: 5 }],
      "",
    );
    assert.equal((committed.data["results"] as { ok: boolean }[])[0]?.ok, true);
  }

  test("读完 meta、还没打开日志时换了代：旧的一代已被删（只按 meta 直读会 ENOENT）；按规矩重读 meta，拿到完整的新一代", async () => {
    await push([appendItem(OLD, { generation: 0, bytes: 0 }, 30)], OLD);
    const before = await metaOnDisk();
    assert.ok(before !== null);
    let switched = false;
    const copy = await readMirrorCopy(sessionsDir(), SID, async (point) => {
      if (point !== "meta-read" || switched) return;
      switched = true;
      await regenerate(NEW);
      // 竞态：拿着旧 meta 直接读那一代的日志
      await assert.rejects(readFile(join(sessionsDir(), `${SID}.g${String(before.generation)}.jsonl`)), { code: "ENOENT" });
    });
    assert.deepEqual(copy, { text: NEW, generation: before.generation + 1 });
  });

  test("日志已经打开之后换了代：句柄上的旧一代读得完整（同一个 inode），不混进新的", async () => {
    await push([appendItem(OLD, { generation: 0, bytes: 0 }, 30)], OLD);
    const before = await metaOnDisk();
    assert.ok(before !== null);
    const copy = await readMirrorCopy(sessionsDir(), SID, async (point) => {
      if (point === "log-open") await regenerate(NEW);
    });
    assert.deepEqual(copy, { text: OLD, generation: before.generation });
    assert.deepEqual(await readMirrorCopy(sessionsDir(), SID), { text: NEW, generation: before.generation + 1 });
  });

  test("读完 meta 之后副本被删：重读 meta 不在 = 副本不在（回「没有」，不报错）；整个关联被删同理", async () => {
    await push([appendItem(OLD, { generation: 0, bytes: 0 }, 30)], OLD);
    const removed = await readMirrorCopy(sessionsDir(), SID, async (point) => {
      if (point === "meta-read") assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] })).ok, true);
    });
    assert.equal(removed, null);
    await push([appendItem(OLD, { generation: 0, bytes: 0 }, 30)], OLD);
    const unlinked = await readMirrorCopy(sessionsDir(), SID, async (point) => {
      if (point === "meta-read") assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ID_ME })).ok, true);
    });
    assert.equal(unlinked, null);
  });
});

describe("helper mirror-remove / mirror-unlink", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await link();
    const line = '{"n":1}\n';
    await push([appendItem(line, { generation: 0, bytes: 0 }, 8)], line);
  });

  test("remove：meta 与各代日志都删；mirror-state 不再列它；别人的 id 删不动", async () => {
    const refused = await runHelper("mirror-remove", { linkId: LINK, identityId: ID_SAM, sessionIds: [SID] });
    assert.equal(refused.error, "refused");
    const removed = await runHelper("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] });
    assert.equal(removed.ok, true);
    assert.deepEqual(await readdir(sessionsDir()), [`${SID}.gone`], "only the mark that this copy was removed stays");
    const state = await runHelper("mirror-state", { linkId: LINK });
    assert.deepEqual(state.data["sessions"], []);
  });

  test("删过的记号写不下：两次都回 failed、点名 .gone、说还没删，副本（meta、日志）与 mirror-state 都照旧；写得下了照常删、只剩记号", async () => {
    const before = (await readdir(sessionsDir())).sort();
    assert.ok(before.includes(`${SID}.meta.json`) && before.length >= 2, JSON.stringify(before));
    for (const round of [1, 2]) {
      const refused = await runWrapped("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] }, { FAIL_CREATE: ".gone" });
      assert.equal(refused.error, "failed", `call ${String(round)}`);
      assert.match(refused.message, new RegExp(`could not write ~/\\.orbita-shared/mirrors/${LINK}/sessions/${SID}\\.gone: No space left on device; the copy is not removed yet`));
      assert.deepEqual((await readdir(sessionsDir())).sort(), before, "nothing on disk changed");
      assert.deepEqual(((await runHelper("mirror-state", { linkId: LINK })).data["sessions"] as { sessionId: string }[]).map((each) => each.sessionId), [SID]);
    }
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] })).ok, true);
    assert.deepEqual(await readdir(sessionsDir()), [`${SID}.gone`]);
  });

  test("meta 删不掉：回 failed 点名 meta，副本照旧，先落下的记号撤掉、不留", async () => {
    const before = (await readdir(sessionsDir())).sort();
    const refused = await runWrapped("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] }, { FAIL_UNLINK: ".meta.json" });
    assert.equal(refused.error, "failed");
    assert.match(refused.message, new RegExp(`could not delete ~/\\.orbita-shared/mirrors/${LINK}/sessions/${SID}\\.meta\\.json`));
    assert.deepEqual((await readdir(sessionsDir())).sort(), before);
  });

  test("看过记号不在、建它之前那里冒出一条指到别处的软链：不经它在别处建文件，回 failed 点名 .gone、副本照旧", async () => {
    const pauseDir = join(root, "pause-gone");
    await rm(pauseDir, { recursive: true, force: true });
    await mkdir(pauseDir);
    const outside = join(home, "outside");
    await mkdir(outside, { recursive: true });
    const before = (await readdir(sessionsDir())).sort();
    const pending = runWrapped("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] }, { PAUSE_AT: `${SID}.gone`, PAUSE_DIR: pauseDir });
    const deadline = Date.now() + 30_000;
    while (!(await stat(join(pauseDir, "paused")).then(() => true, () => false))) {
      if (Date.now() > deadline) assert.fail("mirror-remove never reached the mark");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await symlink(join(outside, "gone"), join(sessionsDir(), `${SID}.gone`));
    await writeFile(join(pauseDir, "go"), "1");
    const refused = await pending;
    assert.equal(refused.error, "failed", JSON.stringify(refused));
    assert.match(refused.message, new RegExp(`${SID}\\.gone: File exists; the copy is not removed yet`));
    assert.deepEqual(await readdir(outside), [], "nothing was created through the link");
    assert.deepEqual((await readdir(sessionsDir())).sort(), [...before, `${SID}.gone`].sort(), "the copy is still there");
  });

  test("上一次删到一半留下的记号（meta 还在）：照常删，记号留着", async () => {
    await writeFile(join(sessionsDir(), `${SID}.gone`), "");
    assert.equal((await runHelper("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] })).ok, true);
    assert.deepEqual(await readdir(sessionsDir()), [`${SID}.gone`]);
  });

  test("unlink：整个关联目录没了、.trash 清空；再 unlink 也算成功；state → not-found；不在名册里也能删自己的", async () => {
    await writeFile(join(shared(), "people.json"), JSON.stringify({ people: [] }));
    const refused = await runHelper("mirror-unlink", { linkId: LINK, identityId: ID_SAM });
    assert.equal(refused.error, "refused");
    const gone = await runHelper("mirror-unlink", { linkId: LINK, identityId: ID_ME });
    assert.equal(gone.ok, true);
    assert.deepEqual(await readdir(join(shared(), "mirrors")), [".trash"]);
    assert.deepEqual(await readdir(join(shared(), "mirrors", ".trash")), []);
    assert.equal((await runHelper("mirror-unlink", { linkId: LINK, identityId: ID_ME })).ok, true);
    assert.equal((await runHelper("mirror-state", { linkId: LINK })).error, "not-found");
  });

  test("harden_permissions 不往 mirrors/ 里走（那里只由助手以 0600 / 0700 创建），mirrors 目录本身照常收紧", async () => {
    await chmod(join(shared(), "mirrors"), 0o755);
    const probe = join(sessionsDir(), `${SID}.meta.json`);
    await chmod(probe, 0o644);
    await runHelper("mirror-state", { linkId: LINK });
    assert.equal((await stat(join(shared(), "mirrors"))).mode & 0o777, 0o700);
    assert.equal((await stat(probe)).mode & 0o777, 0o644);
  });
});

describe("helper：副本 meta 上的归档标记（2026-12-19）", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await link();
  });

  async function rawMeta(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(join(sessionsDir(), `${SID}.meta.json`), "utf8")) as Record<string, unknown>;
  }

  test("append / meta / commit 带 archived 才写这个键，不带就去掉；日志一个字节不动；老形状（没这个键）的条目照收", async () => {
    const line = '{"n":1}\n';
    // 老客户端的条目：没有 archived 键
    assert.equal((await push([appendItem(line, { generation: 0, bytes: 0 }, 8)], line)).ok, true);
    assert.equal("archived" in (await rawMeta()), false);
    assert.equal((await metaOnDisk())?.archived, false);
    const before = await metaOnDisk();
    assert.ok(before !== null);
    const logPath = join(sessionsDir(), `${SID}.g${before.generation}.jsonl`);
    const metaOp = (archived: boolean): Record<string, unknown> => ({
      sessionId: SID,
      op: "meta",
      expect: { generation: before.generation, bytes: before.bytes },
      length: 0,
      sha256: sha(""),
      title: "修登录页",
      createdAt: 5,
      ...(archived ? { archived: true } : {}),
    });
    assert.equal((await push([metaOp(true)], "")).ok, true);
    assert.equal((await rawMeta())["archived"], true);
    assert.equal(await readFile(logPath, "utf8"), line);
    assert.equal((await metaOnDisk())?.generation, before.generation);
    assert.equal((await push([metaOp(false)], "")).ok, true);
    assert.equal("archived" in (await rawMeta()), false);
    assert.equal(await readFile(logPath, "utf8"), line);
    assert.equal((await push([{ ...metaOp(false), archived: "yes" }], "")).ok, true);
    assert.equal("archived" in (await rawMeta()), false);
    const more = '{"n":2}\n';
    assert.equal((await push([{ ...appendItem(more, { generation: before.generation, bytes: before.bytes }, 16), archived: true }], more)).ok, true);
    assert.equal((await metaOnDisk())?.archived, true);
    const current = await metaOnDisk();
    assert.ok(current !== null);
    const all = line + more;
    assert.equal((await push([{ sessionId: SID, op: "stage", expect: { generation: current.generation, partBytes: 0 }, length: Buffer.byteLength(all), sha256: sha(all) }], all)).ok, true);
    const commit = { sessionId: SID, op: "commit", expect: { generation: current.generation, partBytes: Buffer.byteLength(all) }, length: 0, sha256: sha(""), source: { bytes: 16, anchor: ANCHOR }, title: "修登录页", createdAt: 5 };
    assert.equal((await push([commit], "")).ok, true);
    assert.equal((await metaOnDisk())?.archived, false, "commit 不带 = 没归档");
  });

  test("list：每条副本带 archived（老副本没有这个键 = false）；封顶 500 条时没归档的排前面，挤掉的只是最旧的归档副本", async () => {
    const sessions = sessionsDir();
    const uuid = (n: number): string => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const putMeta = async (sid: string, changedAt: number, archived: boolean | null): Promise<void> => {
      const meta = {
        sessionId: sid,
        format: { name: "orbita.session-jsonl", version: 1 },
        title: `t-${sid.slice(0, 8)}`,
        createdAt: 1,
        generation: 1,
        bytes: 0,
        source: { bytes: 0, anchor: ANCHOR },
        changedAt,
        syncedAt: changedAt,
        ...(archived === null ? {} : { archived }),
      };
      await writeFile(join(sessions, `${sid}.meta.json`), JSON.stringify(meta));
    };
    // 510 条归档的（都比没归档的新），3 条没归档的（最旧），1 条老副本（没有 archived 键，同样最旧）
    for (let i = 0; i < 510; i += 1) await putMeta(uuid(i + 1), 10_000 + i, true);
    const live = [uuid(0x9001), uuid(0x9002), uuid(0x9003)];
    for (const [index, sid] of live.entries()) await putMeta(sid, 100 + index, false);
    const legacy = uuid(0x9004);
    await putMeta(legacy, 50, null);
    const reply = await runHelper("list", { identityId: ID_ME });
    assert.equal(reply.ok, true);
    const workspaces = reply.data["workspaces"] as { id: string; mirrors: { id: string; archived: boolean; changedAt: number }[] }[];
    const mirrors = workspaces.find((workspace) => workspace.id === WS)?.mirrors ?? [];
    assert.equal(mirrors.length, 500);
    assert.deepEqual(
      mirrors.slice(0, 4).map((mirror) => [mirror.id, mirror.archived]),
      [
        [live[2], false],
        [live[1], false],
        [live[0], false],
        [legacy, false],
      ],
      "没归档的（含老副本）全在、排在前面，新→旧",
    );
    const archived = mirrors.slice(4);
    assert.ok(archived.every((mirror) => mirror.archived));
    assert.equal(archived.length, 496);
    assert.equal(archived[0]?.changedAt, 10_509, "归档的新→旧");
    assert.equal(archived.at(-1)?.changedAt, 10_014, "挤掉的是最旧的 14 条归档副本");
  });
});

describe("helper：副本 meta 上的聊天标记", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await link();
  });

  async function rawMeta(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(join(sessionsDir(), `${SID}.meta.json`), "utf8")) as Record<string, unknown>;
  }

  async function listed(): Promise<{ id: string; chat: boolean; archived: boolean }[]> {
    const reply = await runHelper("list", { identityId: ID_ME });
    assert.equal(reply.ok, true);
    const workspaces = reply.data["workspaces"] as { id: string; mirrors: { id: string; chat: boolean; archived: boolean }[] }[];
    return workspaces.find((workspace) => workspace.id === WS)?.mirrors ?? [];
  }

  test("append / meta / commit 带 kind = \"chat\" 才写这个键，别的值与不带都去掉；list 据此回 chat；日志不动", async () => {
    const line = '{"n":1}\n';
    assert.equal((await push([{ ...appendItem(line, { generation: 0, bytes: 0 }, 8), kind: "chat" }], line)).ok, true);
    assert.equal((await rawMeta())["kind"], "chat");
    assert.equal((await metaOnDisk())?.chat, true);
    assert.deepEqual((await listed()).map((mirror) => [mirror.id, mirror.chat]), [[SID, true]]);
    const before = await metaOnDisk();
    assert.ok(before !== null);
    const logPath = join(sessionsDir(), `${SID}.g${before.generation}.jsonl`);
    const metaOp = (kind: unknown): Record<string, unknown> => ({
      sessionId: SID,
      op: "meta",
      expect: { generation: before.generation, bytes: before.bytes },
      length: 0,
      sha256: sha(""),
      title: "换个标题",
      createdAt: 5,
      ...(kind === undefined ? {} : { kind }),
    });
    assert.equal((await push([metaOp("chat")], "")).ok, true);
    assert.equal((await rawMeta())["kind"], "chat", "改标题不丢聊天标记");
    assert.equal((await rawMeta())["title"], "换个标题");
    for (const other of [undefined, "agent", true]) {
      assert.equal((await push([metaOp(other)], "")).ok, true);
      assert.equal("kind" in (await rawMeta()), false, `kind=${String(other)} 不算聊天`);
      assert.deepEqual((await listed()).map((mirror) => mirror.chat), [false]);
    }
    assert.equal(await readFile(logPath, "utf8"), line);
    const all = line;
    assert.equal((await push([{ sessionId: SID, op: "stage", expect: { generation: before.generation, partBytes: 0 }, length: Buffer.byteLength(all), sha256: sha(all) }], all)).ok, true);
    const commit = { sessionId: SID, op: "commit", expect: { generation: before.generation, partBytes: Buffer.byteLength(all) }, length: 0, sha256: sha(""), source: { bytes: 8, anchor: ANCHOR }, title: "t", createdAt: 5, kind: "chat" };
    assert.equal((await push([commit], "")).ok, true);
    assert.equal((await metaOnDisk())?.chat, true, "换代之后照样是聊天");
    assert.deepEqual((await listed()).map((mirror) => [mirror.chat, mirror.archived]), [[true, false]]);
  });
  test("referred === true 才写这个键（经引用开给同伴的副本），改标题不丢、不带就去掉；list 据此回 referred", async () => {
    const line = '{"n":1}\n';
    const referredOf = async (): Promise<unknown[]> => {
      const reply = await runHelper("list", { identityId: ID_ME });
      const workspaces = reply.data["workspaces"] as { id: string; mirrors: { referred: unknown }[] }[];
      return (workspaces.find((workspace) => workspace.id === WS)?.mirrors ?? []).map((mirror) => mirror.referred);
    };
    assert.equal((await push([{ ...appendItem(line, { generation: 0, bytes: 0 }, 8), referred: true }], line)).ok, true);
    assert.equal((await rawMeta())["referred"], true);
    assert.equal((await metaOnDisk())?.referred, true);
    assert.deepEqual(await referredOf(), [true]);
    const before = await metaOnDisk();
    assert.ok(before !== null);
    const metaOp = (referred: unknown): Record<string, unknown> => ({
      sessionId: SID,
      op: "meta",
      expect: { generation: before.generation, bytes: before.bytes },
      length: 0,
      sha256: sha(""),
      title: "换个标题",
      createdAt: 5,
      ...(referred === undefined ? {} : { referred }),
    });
    assert.equal((await push([metaOp(true)], "")).ok, true);
    assert.equal((await rawMeta())["referred"], true, "改标题不丢经引用标记");
    for (const other of [undefined, "yes", 1]) {
      assert.equal((await push([metaOp(other)], "")).ok, true);
      assert.equal("referred" in (await rawMeta()), false, `referred=${String(other)} 不算`);
      assert.deepEqual(await referredOf(), [false]);
    }
  });
});
