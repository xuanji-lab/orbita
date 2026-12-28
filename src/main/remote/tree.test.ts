/**
 * 共享工作区文件树的主进程一侧：助手回的东西当不可信数据校验，失败归类；名单之外的根不去问互联电脑；
 * 再经真的助手（test-rig：本地 shell 扮 ssh）列一次、读一次。
 */
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { RemoteTreePlace } from "../../shared/remote-files.ts";
import { loadRemoteConfig } from "./config.ts";
import { HelperCallError, HelperTransportError } from "./helper-client.ts";
import { FileReadError, parseFileChunk, parseTreeEntry, parseTreeList, placeAllowed, RemoteTreeService, treeFailureOf, fileFailureOf } from "./tree.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";

function snapshotOf(dir: string, attached: string[] | undefined): RemoteSnapshot {
  return {
    workspaces: [
      {
        id: "ws-0123456789ab",
        host: "gpubox",
        dir,
        name: "gen",
        me: "aa".repeat(16),
        connection: { status: "online", syncedAt: 1 },
        sessions: [],
        notes: { open: [], done: [], doneTotal: 0 },
        ...(attached === undefined ? {} : { attached: attached.map((d) => ({ dir: d, addedBy: null, addedAt: 0 })) }),
      },
    ],
  } as unknown as RemoteSnapshot;
}

describe("parseTreeEntry", () => {
  test("时刻按钟差换到本机；文件带大小，文件夹不带", () => {
    assert.deepEqual(parseTreeEntry({ name: "a.md", kind: "file", size: 3, mtime: 10_000, nameOk: true }, 4_000), { name: "a.md", kind: "file", size: 3, modifiedAt: 6_000, nameOk: true });
    assert.deepEqual(parseTreeEntry({ name: "src", kind: "directory", size: 9, mtime: 5, nameOk: true }, 0), { name: "src", kind: "directory", modifiedAt: 5, nameOk: true });
  });
  test("拼不成路径的名字、不认识的类型、文件没有大小的都丢掉", () => {
    for (const name of ["", ".", "..", "a/b", "a\u0000b", "x".repeat(1025)]) assert.equal(parseTreeEntry({ name, kind: "file", size: 1, mtime: 1 }, 0), null);
    assert.equal(parseTreeEntry({ name: "a", kind: "device", mtime: 1 }, 0), null);
    assert.equal(parseTreeEntry({ name: "a", kind: "file", mtime: 1 }, 0), null);
    assert.equal(parseTreeEntry({ name: "a", kind: "file", size: -1, mtime: 1 }, 0), null);
    assert.equal(parseTreeEntry(null, 0), null);
  });
  test("名字不是 UTF-8 的标记照留；软链只认指到文件 / 文件夹的那两种", () => {
    assert.equal(parseTreeEntry({ name: "bad-�", kind: "file", size: 1, mtime: 1, nameOk: false }, 0)?.nameOk, false);
    assert.equal(parseTreeEntry({ name: "l", kind: "file", size: 1, mtime: 1, link: true }, 0)?.link, true);
    assert.equal(parseTreeEntry({ name: "l", kind: "symlink", mtime: 1, link: true }, 0)?.link, undefined);
    assert.equal(parseTreeEntry({ name: "two\nlines", kind: "file", size: 1, mtime: 1 }, 0)?.name, "two\nlines");
  });
});

describe("parseTreeList / parseFileChunk", () => {
  test("形状不对回 unreadable；坏条目丢掉、其余照列", () => {
    assert.equal(parseTreeList(null, 0).ok, false);
    assert.equal(parseTreeList({ entries: "x", offset: 0, total: 0 }, 0).ok, false);
    const listed = parseTreeList({ entries: [{ name: "a", kind: "file", size: 1, mtime: 1 }, { name: "../x", kind: "file", size: 1, mtime: 1 }], offset: 0, total: 2, truncated: true, now: 0 }, 0);
    assert.equal(listed.ok && listed.entries.length, 1);
    assert.equal(listed.ok && listed.truncated, true);
  });
  test("一块超过 4 MiB 不收；签名要是字符串", () => {
    assert.throws(() => parseFileChunk({ data: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64"), size: 1, mtime: 1, sig: "s" }), FileReadError);
    assert.throws(() => parseFileChunk({ data: "", size: 1, mtime: 1, sig: 3 }), FileReadError);
    assert.equal(parseFileChunk({ data: "aGk=", size: 2, mtime: 1, sig: "s", now: 9 }).data.toString(), "hi");
  });
});

describe("失败归类", () => {
  test("老助手 → unsupported；权限 → denied；根外 → outside；不在了 → missing；连不上 → offline", () => {
    assert.equal(treeFailureOf(new HelperCallError("unknown-command", "x")).failure, "unsupported");
    assert.equal(treeFailureOf(new HelperCallError("permission", "x")).failure, "denied");
    assert.equal(treeFailureOf(new HelperCallError("forbidden", "x")).failure, "outside");
    assert.equal(treeFailureOf(new HelperCallError("not-found", "x")).failure, "missing");
    assert.equal(treeFailureOf(new HelperCallError("unknown-workspace", "x")).failure, "missing");
    assert.equal(treeFailureOf(new HelperCallError("not-directory", "x")).failure, "not-directory");
    assert.equal(treeFailureOf(new HelperTransportError("timeout", "t")).failure, "offline");
    assert.equal(fileFailureOf(new HelperCallError("not-file", "x")).failure, "not-file");
  });
});

describe("placeAllowed", () => {
  const snapshot = snapshotOf("/srv/gen", ["/data/cifar"]);
  const place = (root: string, path: string): RemoteTreePlace => ({ host: "gpubox", dir: "/srv/gen", root, path });
  test("主文件夹与附加文件夹里的都可以", () => {
    assert.deepEqual(placeAllowed(snapshot, place("/srv/gen", "/srv/gen")), { ok: true });
    assert.deepEqual(placeAllowed(snapshot, place("/data/cifar", "/data/cifar/train/a.bin")), { ok: true });
  });
  test("名单之外的根、根外的路径、..、前缀碰巧相同的兄弟目录都不行", () => {
    assert.equal("failure" in placeAllowed(snapshot, place("/etc", "/etc/passwd")), true);
    assert.equal("failure" in placeAllowed(snapshot, place("/srv/gen", "/srv/genx/a")), true);
    assert.equal("failure" in placeAllowed(snapshot, place("/srv/gen", "/srv/gen/../x")), true);
    assert.equal("failure" in placeAllowed(snapshot, place("/srv/gen", "/data/cifar/a")), true);
  });
  test("改名前打开的文件面板还带着旧名字：快照已换成新名字也认", () => {
    const fresh: RemoteSnapshot = { ...snapshot, workspaces: snapshot.workspaces.map((workspace) => ({ ...workspace, host: "gpu-2" })), renamed: { gpubox: "gpu-2" } };
    assert.deepEqual(placeAllowed(fresh, place("/srv/gen", "/srv/gen/a.py")), { ok: true });
    const unrelated = placeAllowed({ ...fresh, renamed: undefined }, place("/srv/gen", "/srv/gen/a.py"));
    assert.equal("failure" in unrelated && unrelated.failure, "missing");
  });
  test("不认识附加文件夹的老助手 → unsupported；不在名单里的工作区 → missing", () => {
    const old = placeAllowed(snapshotOf("/srv/gen", undefined), place("/srv/gen", "/srv/gen"));
    assert.equal("failure" in old && old.failure, "unsupported");
    const gone = placeAllowed(snapshot, { host: "gpubox", dir: "/srv/other", root: "/srv/other", path: "/srv/other" });
    assert.equal("failure" in gone && gone.failure, "missing");
  });
});

describe("RemoteTreeService（经真的助手）", { skip: POSIX_ONLY }, () => {
  let rig: TestRig;
  beforeEach(async () => {
    rig = await makeTestRig();
  });
  afterEach(async () => {
    await rig.cleanup();
  });

  async function setup(): Promise<{ service: RemoteTreeService; ws: string }> {
    const ws = join(rig.home, "srv", "gen");
    await mkdir(join(ws, "notes"), { recursive: true });
    await writeFile(join(ws, "notes", "a.md"), "# a\n");
    await writeFile(join(ws, "b.txt"), "0123456789");
    const shared = join(rig.home, ".orbita-shared");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: "aa".repeat(16), name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
    await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: "ws-0123456789ab", dir: ws, name: "gen", attached: [] }] }));
    const configPath = join(rig.root, "remote.json");
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: "gpubox", name: "gpubox", ssh: "dev@example.com", me: { id: "aa".repeat(16), name: "Alex Lin" } }] }));
    const service = new RemoteTreeService({ exec: rig.exec, loadConfig: () => loadRemoteConfig(configPath), getSnapshot: () => snapshotOf(ws, []) });
    return { service, ws };
  }

  test("列一次 = 一次助手调用；读一份按块取；名单之外的根一次都不问", async () => {
    const { service, ws } = await setup();
    const listed = await service.list({ host: "gpubox", dir: ws, root: ws, path: ws, offset: 0, limit: 200 });
    assert.equal(listed.ok, true, listed.ok ? "" : listed.detail);
    assert.deepEqual(listed.ok && listed.entries.map((entry) => entry.name), ["notes", "b.txt"]);
    const callsBefore = rig.calls();
    const again = await service.list({ host: "gpubox", dir: ws, root: ws, path: join(ws, "notes"), offset: 0, limit: 200 });
    assert.equal(again.ok && again.entries[0]?.name, "a.md");
    assert.equal(rig.calls() - callsBefore, 1, "助手路径记着，列一个文件夹只跑一次 ssh");
    const chunk = await service.read({ host: "gpubox", dir: ws, root: ws, path: join(ws, "b.txt") }, 2, 3);
    assert.equal(chunk.data.toString(), "234");
    assert.equal(chunk.size, 10);
    const before = rig.calls();
    const refused = await service.list({ host: "gpubox", dir: ws, root: "/etc", path: "/etc", offset: 0, limit: 10 });
    assert.equal(refused.ok === false && refused.failure, "outside");
    assert.equal(rig.calls(), before);
  });
});
