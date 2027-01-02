/**
 * 共享工作区文件树经助手（tree-list / tree-read）：根只认名单里的主文件夹与附加文件夹，realpath 之后必须还在某个根里；
 * 一个文件夹一次调用、分批稳定；坏名字、套接字、管道、读不了的文件夹都不挡别的。
 */
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { REMOTE_FILE_CHUNK_BYTES, REMOTE_TREE_LIST_MAX, REMOTE_TREE_SCAN_MAX } from "../../shared/remote-files.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { childEnv, NO_NON_UTF8_NAMES } from "../../shared/test-env.test-util.ts";

let root = "";
let home = "";
let helperPath = "";

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-tree-helper-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
});

after(async () => {
  await chmod(join(home, "srv", "gen", "locked"), 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

interface Reply {
  ok: boolean;
  data: Record<string, unknown>;
  error: string | null;
  message: string | null;
}

function runHelper(cmd: string, args: Record<string, unknown>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, "--stdin"], { env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: home } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      const parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") as { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
      resolve({ ok: parsed.ok, data: parsed.data ?? {}, error: parsed.error?.code ?? null, message: parsed.error?.message ?? null });
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n`);
  });
}

const ID_ME = "aa".repeat(16);
const main = (): string => join(home, "srv", "gen");
const attached = (): string => join(home, "data", "cifar10");
const outside = (): string => join(home, "private");
/** 另一个登记过的工作区：它的文件夹不是 gen 的根 */
const neighbour = (): string => join(home, "srv", "games");

interface Entry {
  name: string;
  kind: string;
  size?: number;
  mtime: number;
  nameOk: boolean;
  link?: boolean;
}

const entriesOf = (reply: Reply): Entry[] => reply.data["entries"] as Entry[];
const list = (path: string, extra: Record<string, unknown> = {}, rootDir = main()): Promise<Reply> =>
  runHelper("tree-list", { dir: main(), root: rootDir, path, offset: 0, limit: 200, ...extra });
const read = (path: string, offset: number, length: number, rootDir = main()): Promise<Reply> =>
  runHelper("tree-read", { dir: main(), root: rootDir, path, offset, length });

async function setup(): Promise<void> {
  await chmod(join(main(), "locked"), 0o755).catch(() => undefined);
  await rm(home, { recursive: true, force: true });
  const shared = join(home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ID_ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await mkdir(join(main(), "src", "deep"), { recursive: true });
  await mkdir(join(main(), "Docs"), { recursive: true });
  await mkdir(join(main(), ".cache"), { recursive: true });
  await mkdir(attached(), { recursive: true });
  await mkdir(outside(), { recursive: true });
  await mkdir(neighbour(), { recursive: true });
  await writeFile(join(neighbour(), "seed.txt"), "42");
  await writeFile(join(main(), "README.md"), "# gen\n");
  await writeFile(join(main(), "b.txt"), "0123456789");
  await writeFile(join(main(), ".env"), "X=1\n");
  await writeFile(join(main(), "src", "train.py"), "print(1)\n");
  await writeFile(join(attached(), "labels.csv"), "a,b\n1,2\n");
  await writeFile(join(outside(), "secret.txt"), "nope");
  await utimes(join(main(), "b.txt"), 1_700_000_000, 1_700_000_000);
  await writeFile(
    join(shared, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { id: "ws-0123456789ab", dir: main(), name: "gen", attached: [{ dir: attached(), addedBy: { id: ID_ME }, addedAt: 5 }] },
        { id: "ws-ba9876543210", dir: neighbour(), name: "games", attached: [] },
      ],
    }),
  );
}

describe("tree-list", () => {
  beforeEach(setup);

  test("一次回名字、类型、大小、时刻；点开头的在后、文件夹在前、名字不分大小写", { skip: POSIX_ONLY }, async () => {
    const reply = await list(main());
    assert.equal(reply.ok, true, String(reply.error));
    const entries = entriesOf(reply);
    assert.deepEqual(
      entries.map((entry) => [entry.name, entry.kind]),
      [["Docs", "directory"], ["src", "directory"], ["b.txt", "file"], ["README.md", "file"], [".cache", "directory"], [".env", "file"]],
    );
    const b = entries.find((entry) => entry.name === "b.txt");
    assert.equal(b?.size, 10);
    assert.equal(b?.mtime, 1_700_000_000_000);
    assert.equal(entries.find((entry) => entry.name === "src")?.size, undefined);
    assert.equal(reply.data["total"], 6);
    assert.equal(reply.data["truncated"], false);
  });

  test("分批：offset / limit 切同一份顺序，total 是整个文件夹", { skip: POSIX_ONLY }, async () => {
    for (let i = 0; i < 25; i += 1) await writeFile(join(main(), "src", `f${String(i).padStart(2, "0")}.txt`), "x");
    const first = await list(join(main(), "src"), { offset: 0, limit: 10 });
    const second = await list(join(main(), "src"), { offset: 10, limit: 10 });
    const third = await list(join(main(), "src"), { offset: 20, limit: 10 });
    assert.equal(first.data["total"], 27);
    const names = [...entriesOf(first), ...entriesOf(second), ...entriesOf(third)].map((entry) => entry.name);
    assert.equal(names.length, 27);
    assert.deepEqual(names.slice(0, 2), ["deep", "f00.txt"]);
    assert.equal(new Set(names).size, 27);
    assert.equal((await list(main(), { limit: REMOTE_TREE_LIST_MAX + 1 })).error, "invalid");
    assert.equal((await list(main(), { limit: 0 })).error, "invalid");
  });

  test("附加文件夹是根；名单之外的根、根外的路径、.. 都不给", { skip: POSIX_ONLY }, async () => {
    const reply = await list(attached(), {}, attached());
    assert.deepEqual(entriesOf(reply).map((entry) => entry.name), ["labels.csv"]);
    assert.equal((await list(outside(), {}, outside())).error, "forbidden");
    assert.equal((await list(outside())).error, "forbidden");
    assert.equal((await list(join(main(), "..", "private"))).error, "forbidden");
    assert.equal((await runHelper("tree-list", { dir: outside(), root: outside(), path: outside(), offset: 0, limit: 10 })).error, "unknown-workspace");
  });

  test("别的工作区的文件夹、谁的都不是的文件夹，当根就拒：拒在根这一关", { skip: POSIX_ONLY }, async () => {
    for (const rootDir of [neighbour(), outside()]) {
      const reply = await list(rootDir, {}, rootDir);
      assert.equal(reply.error, "forbidden");
      assert.match(String(reply.message), /root is neither/);
      const file = await read(join(rootDir, rootDir === outside() ? "secret.txt" : "seed.txt"), 0, 10, rootDir);
      assert.match(String(file.message), /root is neither/);
    }
  });

  test("路径用 .. 走出自己的根：走到同一工作区的另一个根、走到 /etc，都拒在「不在根里」这一关", { skip: POSIX_ONLY }, async () => {
    const sideways = await read(join(main(), "..", "..", "data", "cifar10", "labels.csv"), 0, 10);
    assert.equal(sideways.error, "forbidden");
    assert.match(String(sideways.message), /not inside its root/);
    const up = await list(join(main(), "..", "..", "..", "..", "..", "..", "..", "..", "etc"));
    assert.equal(up.error, "forbidden");
    assert.match(String(up.message), /not inside its root/);
  });

  test("一个文件夹超过 5 万个名字：数到 5 万停，truncated、total 5 万", { skip: POSIX_ONLY }, async () => {
    const big = join(main(), "big");
    await mkdir(big);
    execFileSync("python3", ["-c", "import os,sys\nfor i in range(int(sys.argv[2])): open(os.path.join(sys.argv[1], 'f%06d' % i), 'w').close()", big, String(REMOTE_TREE_SCAN_MAX + 1)], { env: childEnv() });
    const reply = await list(big, { limit: 10 });
    assert.equal(reply.data["truncated"], true);
    assert.equal(reply.data["total"], REMOTE_TREE_SCAN_MAX);
    assert.equal(entriesOf(reply).length, 10);
  });

  test("软链：指到根外的列成 symlink、点不进去；指到根里的照它指的那种列", { skip: POSIX_ONLY }, async () => {
    await symlink(outside(), join(main(), "escape"));
    await symlink(join(outside(), "secret.txt"), join(main(), "secret-link.txt"));
    await symlink(join(attached(), "labels.csv"), join(main(), "labels-link.csv"));
    await symlink(join(main(), "nowhere"), join(main(), "broken"));
    const entries = entriesOf(await list(main()));
    const kind = (name: string): Entry | undefined => entries.find((entry) => entry.name === name);
    assert.equal(kind("escape")?.kind, "symlink");
    assert.equal(kind("secret-link.txt")?.kind, "symlink");
    assert.equal(kind("broken")?.kind, "symlink");
    assert.equal(kind("labels-link.csv")?.kind, "file");
    assert.equal(kind("labels-link.csv")?.link, true);
    assert.equal(kind("labels-link.csv")?.size, 8);
    assert.equal((await list(join(main(), "escape"))).error, "forbidden");
    assert.equal((await read(join(main(), "secret-link.txt"), 0, 10)).error, "forbidden");
    const through = await read(join(main(), "labels-link.csv"), 0, 100);
    assert.equal(Buffer.from(String(through.data["data"]), "base64").toString(), "a,b\n1,2\n");
  });

  test("管道列成 other；名字里有换行照列", { skip: POSIX_ONLY }, async () => {
    execFileSync("mkfifo", [join(main(), "pipe")]);
    await writeFile(join(main(), "two\nlines.txt"), "x");
    const entries = entriesOf(await list(main()));
    assert.equal(entries.find((entry) => entry.name === "pipe")?.kind, "other");
    assert.equal(entries.find((entry) => entry.name === "two\nlines.txt")?.nameOk, true);
    assert.equal((await read(join(main(), "pipe"), 0, 10)).error, "not-file");
  });

  test("名字不是 UTF-8 的换成替换符、标 nameOk=false", { skip: POSIX_ONLY || NO_NON_UTF8_NAMES }, async () => {
    await writeFile(Buffer.concat([Buffer.from(main() + "/bad-"), Buffer.from([0xff, 0xfe]), Buffer.from(".txt")]), "x");
    const bad = entriesOf(await list(main())).find((entry) => entry.name.startsWith("bad-"));
    assert.equal(bad?.nameOk, false);
    assert.equal(bad?.name, "bad-��.txt");
  });

  test("读不了的文件夹回 permission；不在了回 not-found；是文件回 not-directory", { skip: POSIX_ONLY || process.getuid?.() === 0 }, async () => {
    await mkdir(join(main(), "locked"));
    await chmod(join(main(), "locked"), 0o000);
    assert.equal((await list(join(main(), "locked"))).error, "permission");
    assert.equal((await list(join(main(), "gone"))).error, "not-found");
    assert.equal((await list(join(main(), "b.txt"))).error, "not-directory");
    // 同一层别的照列
    assert.equal(entriesOf(await list(main())).some((entry) => entry.name === "locked"), true);
  });

  test("一个文件夹至多读的名字数与界面那边的常量一致", () => {
    assert.match(HELPER_SOURCE, new RegExp(`\\nTREE_SCAN_MAX = ${String(REMOTE_TREE_SCAN_MAX)}\\n`));
    assert.match(HELPER_SOURCE, new RegExp(`\\nTREE_LIST_MAX = ${String(REMOTE_TREE_LIST_MAX)}\\n`));
  });
});

describe("tree-read", { skip: POSIX_ONLY }, () => {
  beforeEach(setup);

  test("按块取；length 0 只回大小、时刻与签名", async () => {
    const part = await read(join(main(), "b.txt"), 3, 4);
    assert.equal(Buffer.from(String(part.data["data"]), "base64").toString(), "3456");
    assert.equal(part.data["size"], 10);
    assert.equal(part.data["mtime"], 1_700_000_000_000);
    const facts = await read(join(main(), "b.txt"), 0, 0);
    assert.equal(facts.data["data"], "");
    assert.equal(facts.data["sig"], part.data["sig"]);
    await writeFile(join(main(), "b.txt"), "changed!!!");
    assert.notEqual((await read(join(main(), "b.txt"), 0, 0)).data["sig"], part.data["sig"]);
  });

  test("一块至多 4 MiB；不在了回 not-found；文件夹回 not-file；附加文件夹里的照读", async () => {
    assert.equal((await read(join(main(), "b.txt"), 0, REMOTE_FILE_CHUNK_BYTES + 1)).error, "invalid");
    assert.equal((await read(join(main(), "gone.txt"), 0, 10)).error, "not-found");
    assert.equal((await read(join(main(), "src"), 0, 10)).error, "not-file");
    const labels = await read(join(attached(), "labels.csv"), 0, 100, attached());
    assert.equal(labels.data["size"], 8);
    assert.equal((await read(join(outside(), "secret.txt"), 0, 10)).error, "forbidden");
  });
});
