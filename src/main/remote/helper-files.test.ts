/**
 * 产出文件经助手的两侧：主人上传副本的产出（mirror-file-put / mirror-files-set / mirror-state / mirror-remove），
 * 读者列与取（files / file-read，副本的与在互联电脑上跑的 Claude Code 会话的）。路径安全：.. 、绝对路径、软链、
 * 超过上限、index 里写坏的东西都出不了该出的那个目录。
 */
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";

let root = "";
let home = "";
let helperPath = "";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-files-helper-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const ID_ME = "aa".repeat(16);
const WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const SID = "11111111-1111-4111-8111-111111111111";
const OTHER_SID = "22222222-2222-4222-8222-222222222222";
const ANCHOR = "0".repeat(64);
const MAX = 20 * 1024 * 1024;
const CHUNK = 4 * 1024 * 1024;

interface Reply {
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
    child.on("close", () => {
      const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
      resolve({ ok: parsed.ok, data: parsed.data ?? {}, error: parsed.error?.code ?? null });
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n${stdin}`);
  });
}

const shared = (): string => join(home, ".orbita-shared");
const filesDir = (sid = SID): string => join(shared(), "mirrors", LINK, "files", sid);
const sha = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

async function setup(): Promise<void> {
  await rm(home, { recursive: true, force: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(join(shared(), "people.json"), JSON.stringify({ people: [{ id: ID_ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(shared(), "workspaces.json"), JSON.stringify({ workspaces: [{ id: WS, dir: join(home, "srv", "game"), name: "game", createdBy: { id: ID_ME }, createdAt: 1 }] }));
  await mkdir(join(home, "srv", "game"), { recursive: true });
}

async function linkAndCopy(sid = SID): Promise<void> {
  const linked = await runHelper("mirror-link", { linkId: LINK, cloudWorkspaceId: WS, identityId: ID_ME, client: { name: "orbita", version: "0.0.0-test" } });
  assert.equal(linked.ok, true);
  const line = '{"kind":"user","text":"hi"}\n';
  const item = { sessionId: sid, op: "append", expect: { generation: 0, bytes: 0 }, length: Buffer.byteLength(line), sha256: sha(line), source: { bytes: 10, anchor: ANCHOR }, title: "做报告", createdAt: 5 };
  const pushed = await runHelper("mirror-push", { linkId: LINK, identityId: ID_ME, running: [], items: [item] }, line);
  assert.equal(pushed.ok, true);
}

/** 主人侧：分块传一份内容，回最后一次的回执 */
async function put(data: Buffer, sid = SID): Promise<Reply> {
  let reply: Reply = { ok: false, data: {}, error: "none" };
  for (let offset = 0; offset < data.length || offset === 0; offset += CHUNK) {
    const chunk = data.subarray(offset, offset + CHUNK);
    reply = await runHelper(
      "mirror-file-put",
      { linkId: LINK, identityId: ID_ME, sessionId: sid, sha256: sha(data), size: data.length, offset, chunkSha256: sha(chunk) },
      chunk.toString("base64"),
    );
    if (!reply.ok || reply.data["done"] === true) break;
    if (data.length === 0) break;
  }
  return reply;
}

function entry(id: string, name: string, data: Buffer | null, size = data?.length ?? 0): Record<string, unknown> {
  return { id, name, kind: name.endsWith(".pdf") ? "pdf" : "doc", size, mtime: 1_700_000_000_000, sha256: data === null ? null : sha(data), by: null };
}

async function setFiles(files: Record<string, unknown>[], sid = SID): Promise<Reply> {
  return runHelper("mirror-files-set", { linkId: LINK, identityId: ID_ME, sessionId: sid, files });
}

const mirrorArgs = (sid = SID): Record<string, unknown> => ({ sessionId: sid, mirror: { linkId: LINK, cloudWorkspaceId: WS } });

describe("主人上传副本的产出（mirror-file-put / mirror-files-set）", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await linkAndCopy();
  });

  test("分块传完、sha256 对上才落成正式的那一份（文件名就是 sha256），index 原子换；mirror-state 回这条副本的 index", async () => {
    const data = Buffer.alloc(CHUNK + 1000, 7);
    const reply = await put(data);
    assert.equal(reply.data["done"], true);
    assert.equal((await readFile(join(filesDir(), sha(data)))).equals(data), true);
    assert.equal((await readdir(filesDir())).some((name) => name.endsWith(".part")), false);
    const set = await setFiles([entry("0123456789abcdef", "a.pdf", data), entry("1123456789abcdef", "huge.mp4", null, MAX + 1)]);
    assert.equal(set.ok, true);
    assert.equal((await stat(join(filesDir(), "index.json"))).mode & 0o777, 0o600);
    const state = await runHelper("mirror-state", { linkId: LINK, identityId: ID_ME });
    const files = (state.data["files"] as Record<string, { id: string; sha256: string | null }[]>)[SID];
    assert.deepEqual(files?.map((file) => [file.id, file.sha256]), [
      ["0123456789abcdef", sha(data)],
      ["1123456789abcdef", null],
    ]);
  });

  test("已在的同一份内容再传 = 立刻 done，不重写；块的摘要不对 → bad-digest；整份摘要不对 → bad-digest 且不留半份", async () => {
    const data = Buffer.from("同一份");
    await put(data);
    const again = await put(data);
    assert.equal(again.data["done"], true);
    const bad = await runHelper(
      "mirror-file-put",
      { linkId: LINK, identityId: ID_ME, sessionId: SID, sha256: sha("x"), size: 3, offset: 0, chunkSha256: sha("yyy") },
      Buffer.from("zzz").toString("base64"),
    );
    assert.equal(bad.error, "bad-digest");
    const wrongWhole = await runHelper(
      "mirror-file-put",
      { linkId: LINK, identityId: ID_ME, sessionId: SID, sha256: sha("别的"), size: 3, offset: 0, chunkSha256: sha("abc") },
      Buffer.from("abc").toString("base64"),
    );
    assert.equal(wrongWhole.error, "bad-digest");
    assert.deepEqual((await readdir(filesDir())).sort(), [sha(data)]);
  });

  test("块的字节与 chunkSha256 对不上就拒，哪怕整份的 sha256 碰巧对得上：什么都不落", async () => {
    const forged = await runHelper(
      "mirror-file-put",
      { linkId: LINK, identityId: ID_ME, sessionId: SID, sha256: sha("zzz"), size: 3, offset: 0, chunkSha256: sha("yyy") },
      Buffer.from("zzz").toString("base64"),
    );
    assert.equal(forged.error, "bad-digest");
    assert.deepEqual(await readdir(filesDir()).catch(() => []), []);
  });

  test("超过上限的不收内容；index 里带 sha256 的必须已经传齐（missing-blob），坏项整份拒", async () => {
    const big = await runHelper("mirror-file-put", { linkId: LINK, identityId: ID_ME, sessionId: SID, sha256: sha("x"), size: MAX + 1, offset: 0, chunkSha256: sha("") }, "");
    assert.equal(big.error, "invalid");
    const missing = await setFiles([entry("0123456789abcdef", "a.pdf", Buffer.from("没传过"))]);
    assert.equal(missing.error, "missing-blob");
    const badName = await setFiles([{ ...entry("0123456789abcdef", "a.pdf", null), id: "../../x" }]);
    assert.equal(badName.error, "invalid");
  });

  test("副本还没传（没有 meta）→ no-copy；别人的关联 → refused / 不认", async () => {
    const early = await put(Buffer.from("a"), OTHER_SID);
    assert.equal(early.error, "no-copy");
    const stranger = await runHelper("mirror-files-set", { linkId: LINK, identityId: "cc".repeat(16), sessionId: SID, files: [] });
    assert.equal(stranger.ok, false);
  });

  test("换 index：没被用到的内容与 .part 一并删；空清单删整个目录；mirror-remove 连产出一起删", async () => {
    const one = Buffer.from("第一版");
    const two = Buffer.from("第二版");
    await put(one);
    await setFiles([entry("0123456789abcdef", "a.md", one)]);
    await writeFile(join(filesDir(), `${sha("半截")}.part`), "半");
    await put(two);
    await setFiles([entry("0123456789abcdef", "a.md", two)]);
    assert.deepEqual((await readdir(filesDir())).sort(), [sha(two), "index.json"].sort());
    await setFiles([]);
    await assert.rejects(stat(filesDir()));
    await put(one);
    await setFiles([entry("0123456789abcdef", "a.md", one)]);
    const removed = await runHelper("mirror-remove", { linkId: LINK, identityId: ID_ME, sessionIds: [SID] });
    assert.equal(removed.ok, true);
    await assert.rejects(stat(filesDir()));
  });
});

describe("读者：副本的产出（files / file-read 带 mirror）", { skip: POSIX_ONLY }, () => {
  beforeEach(async () => {
    await setup();
    await linkAndCopy();
  });

  test("列出 index 里的（名字、类型、大小、主人钟的修改时刻、谁做的），超过上限的 downloadable=false；分块取，回整份 sha256", async () => {
    const data = Buffer.from("# 报告\n".repeat(100));
    await put(data);
    await setFiles([{ ...entry("0123456789abcdef", "report.md", data), by: "子会话" }, entry("1123456789abcdef", "huge.mp4", null, MAX + 5)]);
    const listed = await runHelper("files", mirrorArgs());
    assert.equal(listed.data["clock"], "owner");
    const files = listed.data["files"] as { id: string; name: string; size: number; by: string | null; downloadable: boolean; mtime: number }[];
    assert.deepEqual(files.map((file) => [file.name, file.size, file.by, file.downloadable, file.mtime]), [
      ["report.md", data.length, "子会话", true, 1_700_000_000_000],
      ["huge.mp4", MAX + 5, null, false, 1_700_000_000_000],
    ]);
    const first = await runHelper("file-read", { ...mirrorArgs(), fileId: "0123456789abcdef", offset: 0, length: 10 });
    const rest = await runHelper("file-read", { ...mirrorArgs(), fileId: "0123456789abcdef", offset: 10, length: CHUNK });
    const got = Buffer.concat([Buffer.from(String(first.data["data"]), "base64"), Buffer.from(String(rest.data["data"]), "base64")]);
    assert.equal(got.equals(data), true);
    assert.equal(first.data["sha256"], sha(data));
    const huge = await runHelper("file-read", { ...mirrorArgs(), fileId: "1123456789abcdef", offset: 0, length: 10 });
    assert.equal(huge.error, "too-large");
  });

  test("一次至多一块；fileId 不是 16 位十六进制 → invalid；不在 index 里 → not-found；副本不在 → not-found", async () => {
    assert.equal((await runHelper("file-read", { ...mirrorArgs(), fileId: "0123456789abcdef", offset: 0, length: CHUNK + 1 })).error, "invalid");
    assert.equal((await runHelper("file-read", { ...mirrorArgs(), fileId: "../index.json", offset: 0, length: 1 })).error, "invalid");
    assert.equal((await runHelper("file-read", { ...mirrorArgs(), fileId: "ffffffffffffffff", offset: 0, length: 1 })).error, "not-found");
    assert.equal((await runHelper("files", mirrorArgs(OTHER_SID))).error, "not-found");
  });

  test("index 被人改坏（同一台上谁都能写）：sha256 指向外面、换成软链、大小对不上 → 取不了，也读不到外面的东西", async () => {
    const data = Buffer.from("正经内容");
    await put(data);
    await setFiles([entry("0123456789abcdef", "a.md", data)]);
    const secret = join(home, "secret.txt");
    await writeFile(secret, "私密");
    // 内容换成指向外面的软链
    await rm(join(filesDir(), sha(data)));
    await symlink(secret, join(filesDir(), sha(data)));
    const listed = await runHelper("files", mirrorArgs());
    assert.equal((listed.data["files"] as { downloadable: boolean }[])[0]?.downloadable, false);
    assert.equal((await runHelper("file-read", { ...mirrorArgs(), fileId: "0123456789abcdef", offset: 0, length: 100 })).error, "not-found");
    // index 里的名字带路径、sha256 不是十六进制：项被丢掉
    await writeFile(
      join(filesDir(), "index.json"),
      JSON.stringify({ v: 1, files: [{ ...entry("0123456789abcdef", "a.md", data), sha256: "../../../secret.txt" }, { ...entry("1123456789abcdef", "../../secret.txt", null, 3) }] }),
    );
    const hostile = await runHelper("files", mirrorArgs());
    const names = (hostile.data["files"] as { name: string }[]).map((file) => file.name);
    assert.deepEqual(names, ["....secret.txt"]);
    // index 本身换成软链：当没有
    await rm(join(filesDir(), "index.json"));
    await symlink(secret, join(filesDir(), "index.json"));
    assert.deepEqual((await runHelper("files", mirrorArgs())).data["files"], []);
  });

  test("盘上那份内容的大小与 index 里的对不上（被人截断或追加过）：列成取不了，也不交出去", async () => {
    const data = Buffer.from("完整的一份内容");
    await put(data);
    await setFiles([entry("0123456789abcdef", "a.md", data)]);
    await writeFile(join(filesDir(), sha(data)), Buffer.concat([data, Buffer.from("多出来的")]));
    const listed = await runHelper("files", mirrorArgs());
    assert.equal((listed.data["files"] as { downloadable: boolean }[])[0]?.downloadable, false);
    const read = await runHelper("file-read", { ...mirrorArgs(), fileId: "0123456789abcdef", offset: 0, length: 100 });
    assert.equal(read.ok, false);
    assert.equal(read.data["data"], undefined);
  });

  test("读者从不写：列与取之后目录一个字节不变", async () => {
    const data = Buffer.from("x");
    await put(data);
    await setFiles([entry("0123456789abcdef", "a.md", data)]);
    const before = (await readdir(filesDir())).sort();
    await runHelper("files", mirrorArgs());
    await runHelper("file-read", { ...mirrorArgs(), fileId: "0123456789abcdef", offset: 0, length: 1 });
    assert.deepEqual((await readdir(filesDir())).sort(), before);
  });
});

describe("读者：在互联电脑上跑的 Claude Code 会话写过的文件（files / file-read 带 dir）", { skip: POSIX_ONLY }, () => {
  const ws = (): string => join(home, "srv", "game");
  const fileId = (path: string): string => sha(path).slice(0, 16);

  async function transcript(sid: string, cwd: string, writes: { tool: string; input: Record<string, unknown> }[]): Promise<void> {
    const dir = join(home, ".claude", "projects", "-srv-game");
    await mkdir(dir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "user", cwd, sessionId: sid, message: { role: "user", content: "写报告" } }),
      ...writes.map((write, index) =>
        JSON.stringify({ type: "assistant", cwd, sessionId: sid, message: { role: "assistant", content: [{ type: "tool_use", id: `t${String(index)}`, name: write.tool, input: write.input }] } }),
      ),
    ];
    await writeFile(join(dir, `${sid}.jsonl`), `${lines.join("\n")}\n`);
  }

  beforeEach(setup);

  test("只列写文件工具写过、还在、落在这个工作区里的普通文件；.. / 相对路径 / 外面的 / 软链 / 中间经过软链跑出去的都不列", async () => {
    const outside = join(home, "outside");
    await mkdir(join(ws(), "out"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(ws(), "out", "report.md"), "报告");
    await writeFile(join(ws(), "nb.ipynb"), "{}");
    await writeFile(join(outside, "secret.txt"), "私密");
    await symlink(join(outside, "secret.txt"), join(ws(), "link.txt"));
    await symlink(outside, join(ws(), "escape"));
    await symlink(join(ws(), "out", "report.md"), join(ws(), "alias.md"));
    await symlink(ws(), join(home, "ws-alias"));
    await writeFile(join(ws(), "by-bash.txt"), "Bash 写的，记录里看不出来");
    await transcript(SID, ws(), [
      { tool: "Write", input: { file_path: join(ws(), "out", "report.md"), content: "报告" } },
      { tool: "Edit", input: { file_path: join(ws(), "out", "report.md"), old_string: "a", new_string: "b" } },
      { tool: "NotebookEdit", input: { notebook_path: join(ws(), "nb.ipynb") } },
      { tool: "Write", input: { file_path: `${ws()}/out/../../outside/secret.txt` } },
      { tool: "Write", input: { file_path: "relative.txt" } },
      { tool: "Write", input: { file_path: join(outside, "secret.txt") } },
      { tool: "Write", input: { file_path: join(ws(), "link.txt") } },
      { tool: "Write", input: { file_path: join(ws(), "escape", "secret.txt") } },
      { tool: "Write", input: { file_path: join(ws(), "gone.txt") } },
      { tool: "Write", input: { file_path: join(ws(), "alias.md") } },
      { tool: "Write", input: { file_path: join(ws(), "out") } },
      { tool: "Write", input: { file_path: join(home, "ws-alias", "nb.ipynb") } },
      { tool: "Read", input: { file_path: join(ws(), "by-bash.txt") } },
    ]);
    const listed = await runHelper("files", { sessionId: SID, dir: ws() });
    assert.equal(listed.ok, true, String(listed.error));
    assert.equal(listed.data["clock"], "here");
    const files = listed.data["files"] as { id: string; name: string; size: number; downloadable: boolean }[];
    assert.deepEqual(files.map((file) => file.name), ["report.md", "nb.ipynb"]);
    assert.equal(files[0]?.id, fileId(join(ws(), "out", "report.md")));
    const read = await runHelper("file-read", { sessionId: SID, dir: ws(), fileId: fileId(join(ws(), "out", "report.md")), offset: 0, length: 100 });
    assert.equal(Buffer.from(String(read.data["data"]), "base64").toString("utf8"), "报告");
    assert.equal(read.data["sha256"], null);
    // 不在清单里的路径算出的 id 取不到
    // alias.md：最后一段是软链（指向工作区里的文件也不算）；out：目录；ws-alias/…：字面上在工作区外面（经软链才进去的也不算）
    for (const path of [
      join(outside, "secret.txt"),
      join(ws(), "link.txt"),
      join(ws(), "escape", "secret.txt"),
      join(ws(), "by-bash.txt"),
      join(ws(), "alias.md"),
      join(ws(), "out"),
      join(home, "ws-alias", "nb.ipynb"),
    ]) {
      const refused = await runHelper("file-read", { sessionId: SID, dir: ws(), fileId: fileId(path), offset: 0, length: 100 });
      assert.equal(refused.error, "not-found", path);
    }
  });

  test("超过上限的列出来但 downloadable=false、取不了；工作区没登记 → unknown-workspace（不去找记录）；会话不在这个工作区里 → not-found", async () => {
    await writeFile(join(ws(), "big.bin"), "");
    await truncate(join(ws(), "big.bin"), MAX + 1);
    await transcript(SID, ws(), [{ tool: "Write", input: { file_path: join(ws(), "big.bin") } }]);
    const listed = await runHelper("files", { sessionId: SID, dir: ws() });
    assert.deepEqual((listed.data["files"] as { name: string; downloadable: boolean }[]).map((file) => [file.name, file.downloadable]), [["big.bin", false]]);
    const big = await runHelper("file-read", { sessionId: SID, dir: ws(), fileId: fileId(join(ws(), "big.bin")), offset: 0, length: 10 });
    assert.equal(big.error, "too-large");
    assert.equal((await runHelper("files", { sessionId: SID, dir: join(home, "srv") })).error, "unknown-workspace");
    assert.equal((await runHelper("file-read", { sessionId: SID, dir: join(home, "srv"), fileId: fileId(join(ws(), "big.bin")), offset: 0, length: 10 })).error, "unknown-workspace");
    await transcript(OTHER_SID, join(home, "elsewhere"), [{ tool: "Write", input: { file_path: join(ws(), "big.bin") } }]);
    assert.equal((await runHelper("files", { sessionId: OTHER_SID, dir: ws() })).error, "not-found");
    assert.equal((await runHelper("files", { sessionId: SID, dir: "relative" })).error, "invalid");
  });

  test("取文件从不改它：取之后内容与修改时刻都不变", async () => {
    const path = join(ws(), "keep.md");
    await writeFile(path, "原样");
    const before = await stat(path);
    await transcript(SID, ws(), [{ tool: "Write", input: { file_path: path } }]);
    await runHelper("file-read", { sessionId: SID, dir: ws(), fileId: fileId(path), offset: 0, length: 100 });
    const after = await stat(path);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(await readFile(path, "utf8"), "原样");
  });
});
