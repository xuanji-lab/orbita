import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  REMOTE_FILE_DOWNLOAD_MAX_BYTES,
  REMOTE_FILE_PREVIEW_MAX_BYTES,
  REMOTE_TREE_BATCH,
  REMOTE_TREE_LIST_MAX,
  type RemoteTreeEntry,
} from "../../../../shared/remote-files.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  blockText,
  childPath,
  crumbsOf,
  displayName,
  downloadable,
  dropGone,
  fileFailureText,
  folderFailureText,
  folderKey,
  listCap,
  mergePage,
  needsReread,
  nextBatch,
  previewPlan,
  REMOTE_TREE_POLL_MS,
  REMOTE_TREE_REFRESH_MAX,
  refreshLimit,
  refreshTargets,
  rootOfPath,
  rowUse,
  turnEnded,
  type FolderState,
} from "./remote-tree-view.ts";

function entry(name: string, extra: Partial<RemoteTreeEntry> = {}): RemoteTreeEntry {
  return { name, kind: "file", size: 10, modifiedAt: 1000, nameOk: true, ...extra };
}

function names(count: number, from = 0): RemoteTreeEntry[] {
  return Array.from({ length: count }, (_, index) => entry(`run_${String(from + index).padStart(4, "0")}.json`));
}

describe("常量", () => {
  test("预览 20 MiB、下载 1 GiB、一批 200、最多列 2000、20 秒看一次、一次最多重读 40 个", () => {
    assert.equal(REMOTE_FILE_PREVIEW_MAX_BYTES, 20 * 1024 * 1024);
    assert.equal(REMOTE_FILE_DOWNLOAD_MAX_BYTES, 1024 * 1024 * 1024);
    assert.equal(REMOTE_TREE_BATCH, 200);
    assert.equal(REMOTE_TREE_LIST_MAX, 2000);
    assert.equal(REMOTE_TREE_POLL_MS, 20_000);
    assert.equal(REMOTE_TREE_REFRESH_MAX, 40);
  });
});

describe("previewPlan", () => {
  test("上限那一字节还能看，多一字节就说太大；压缩包 / 权重不取", () => {
    assert.equal(previewPlan("a.md", REMOTE_FILE_PREVIEW_MAX_BYTES), "preview");
    assert.equal(previewPlan("a.md", REMOTE_FILE_PREVIEW_MAX_BYTES + 1), "too-large");
    assert.equal(previewPlan("samples.npz", 10), "no-preview");
    assert.equal(previewPlan("model.PT", 10), "no-preview");
    assert.equal(previewPlan("data.tar.gz", 10), "no-preview");
    assert.equal(previewPlan("report.pdf", 10), "preview");
    assert.equal(previewPlan("summary.xlsx", 10), "preview");
    assert.equal(previewPlan("bin", 10), "preview");
    assert.equal(previewPlan("samples.npz", REMOTE_FILE_PREVIEW_MAX_BYTES + 1), "too-large");
  });
});

describe("rowUse / downloadable", () => {
  test("名字读不出来的、跑出根的链接、特殊文件：打不开也不能下载；文件夹进得去", () => {
    assert.deepEqual(rowUse({ kind: "file", nameOk: false }), { kind: "blocked", reason: "name" });
    assert.deepEqual(rowUse({ kind: "directory", nameOk: false }), { kind: "blocked", reason: "name" });
    assert.deepEqual(rowUse({ kind: "symlink", nameOk: true }), { kind: "blocked", reason: "link" });
    assert.deepEqual(rowUse({ kind: "other", nameOk: true }), { kind: "blocked", reason: "special" });
    assert.deepEqual(rowUse({ kind: "directory", nameOk: true }), { kind: "folder" });
    assert.deepEqual(rowUse({ kind: "file", nameOk: true }), { kind: "file" });
    assert.equal(downloadable(entry("a")), true);
    assert.equal(downloadable(entry("a", { size: REMOTE_FILE_DOWNLOAD_MAX_BYTES })), true);
    assert.equal(downloadable(entry("a", { size: REMOTE_FILE_DOWNLOAD_MAX_BYTES + 1 })), false);
    assert.equal(downloadable(entry("a", { size: undefined })), false);
    assert.equal(downloadable(entry("a", { nameOk: false })), false);
    assert.equal(downloadable(entry("d", { kind: "directory" })), false);
  });
});

describe("名字与路径", () => {
  test("换行、制表、DEL 画成替换字符；别的照留", () => {
    assert.equal(displayName("two\nlines\t.txt"), "two�lines�.txt");
    assert.equal(displayName("a\u007fb"), "a�b");
    assert.equal(displayName("数据 résumé.md"), "数据 résumé.md");
  });

  test("childPath 与面包屑", () => {
    assert.equal(childPath("/", "etc"), "/etc");
    assert.equal(childPath("/srv/gen", "notes"), "/srv/gen/notes");
    assert.deepEqual(crumbsOf("gen", "/srv/gen", "/srv/gen"), ["gen"]);
    assert.deepEqual(crumbsOf("gen", "/srv/gen", "/srv/gen/notes/a\nb.md"), ["gen", "notes", "a�b.md"]);
    assert.deepEqual(crumbsOf("root", "/", "/etc/hosts"), ["root", "etc", "hosts"]);
    assert.deepEqual(crumbsOf("gen", "/srv/gen", "/srv/gen/notes//a.md"), ["gen", "notes", "a.md"]);
  });
});

describe("分批", () => {
  test("第一批之后接着要下一批，到 total 或 2000 停", () => {
    const first = mergePage(undefined, { ok: true, entries: names(200), offset: 0, total: 500, truncated: false });
    assert.deepEqual(nextBatch(first), { offset: 200, limit: 200 });
    const second = mergePage(first, { ok: true, entries: names(200, 200), offset: 200, total: 500, truncated: false });
    assert.equal(second.entries.length, 400);
    assert.deepEqual(nextBatch(second), { offset: 400, limit: 100 });
    const third = mergePage(second, { ok: true, entries: names(100, 400), offset: 400, total: 500, truncated: false });
    assert.equal(nextBatch(third), null);
    assert.equal(listCap(third), null);
  });

  test("同名的不重复（两批之间有文件挪了位置）；offset 0 整份替换", () => {
    const first = mergePage(undefined, { ok: true, entries: names(3), offset: 0, total: 5, truncated: false });
    const again = mergePage(first, { ok: true, entries: names(3, 2), offset: 3, total: 5, truncated: false });
    assert.equal(again.entries.length, 5);
    const replaced = mergePage(again, { ok: true, entries: names(1), offset: 0, total: 1, truncated: false });
    assert.equal(replaced.entries.length, 1);
  });

  test("失败留着旧的行，记下原因；下一次成功清掉原因", () => {
    const first = mergePage(undefined, { ok: true, entries: names(2), offset: 0, total: 2, truncated: false });
    const failed = mergePage(first, { ok: false, failure: "offline" });
    assert.equal(failed.entries.length, 2);
    assert.equal(failed.failure, "offline");
    assert.equal(mergePage(undefined, { ok: false, failure: "denied" }).entries.length, 0);
    assert.equal(mergePage(failed, { ok: true, entries: [], offset: 0, total: 0, truncated: false }).failure, null);
  });

  test("到了 2000：不再给下一批，说只列了前 2000；互联电脑那头数不完的另说", () => {
    const full: FolderState = { entries: names(REMOTE_TREE_LIST_MAX), total: 9000, truncated: false, failure: null };
    assert.equal(nextBatch(full), null);
    assert.deepEqual(listCap(full), { kind: "capped", shown: REMOTE_TREE_LIST_MAX, total: 9000 });
    const near: FolderState = { entries: names(1900), total: 9000, truncated: false, failure: null };
    assert.deepEqual(nextBatch(near), { offset: 1900, limit: 100 });
    assert.equal(listCap(near), null);
    const scan: FolderState = { entries: names(REMOTE_TREE_LIST_MAX), total: 50_000, truncated: true, failure: null };
    assert.deepEqual(listCap(scan), { kind: "scan", shown: REMOTE_TREE_LIST_MAX });
  });

  test("重读要多少：至少一批，加载过多少就要多少，不超过 2000", () => {
    assert.equal(refreshLimit(0), REMOTE_TREE_BATCH);
    assert.equal(refreshLimit(450), 450);
    assert.equal(refreshLimit(5000), REMOTE_TREE_LIST_MAX);
  });
});

describe("刷新", () => {
  test("根总在；展开着但父文件夹收起的不读；别的根下的、不在根里的不读", () => {
    const expanded = new Set([
      folderKey("/srv/gen", "/srv/gen/notes"),
      folderKey("/srv/gen", "/srv/gen/notes/2026-12"),
      folderKey("/srv/gen", "/srv/gen/results/runs"),
      folderKey("/data/c10", "/data/c10/train"),
      folderKey("/gone", "/gone/x"),
      folderKey("/srv/gen", "/srv/genx/y"),
    ]);
    assert.deepEqual(refreshTargets(["/srv/gen", "/data/c10"], expanded), [
      { root: "/srv/gen", path: "/srv/gen" },
      { root: "/data/c10", path: "/data/c10" },
      { root: "/data/c10", path: "/data/c10/train" },
      { root: "/srv/gen", path: "/srv/gen/notes" },
      { root: "/srv/gen", path: "/srv/gen/notes/2026-12" },
    ]);
  });

  test("展开记录里的根本身不重复读", () => {
    assert.deepEqual(refreshTargets(["/"], new Set([folderKey("/", "/"), folderKey("/", "/etc")])), [
      { root: "/", path: "/" },
      { root: "/", path: "/etc" },
    ]);
  });

  test("根是 / 也算得对；最多 40 个", () => {
    const expanded = new Set(Array.from({ length: 60 }, (_, index) => folderKey("/", `/d${String(index).padStart(2, "0")}`)));
    expanded.add(folderKey("/", "/d00/inner"));
    const targets = refreshTargets(["/"], expanded);
    assert.equal(targets.length, REMOTE_TREE_REFRESH_MAX);
    assert.deepEqual(targets[0], { root: "/", path: "/" });
    assert.deepEqual(targets[2], { root: "/", path: "/d00/inner" });
  });

  test("不在了的文件夹连同下面的展开记录去掉，同名前缀的邻居不受牵连", () => {
    const expanded = new Set([folderKey("/r", "/r/a"), folderKey("/r", "/r/a/b"), folderKey("/r", "/r/ab")]);
    assert.deepEqual([...dropGone(expanded, "/r", "/r/a")], [folderKey("/r", "/r/ab")]);
  });

  test("预览只在大小或修改时刻变了才重取；行没了不重取（预览里说它不在了）", () => {
    assert.equal(needsReread({ size: 10, modifiedAt: 1000 }, entry("a")), false);
    assert.equal(needsReread({ size: 11, modifiedAt: 1000 }, entry("a")), true);
    assert.equal(needsReread({ size: 10, modifiedAt: 2000 }, entry("a")), true);
    assert.equal(needsReread({ size: 10, modifiedAt: 1000 }, undefined), false);
  });

  test("这一轮跑完才算：running 落到别的", () => {
    assert.equal(turnEnded("running", "idle"), true);
    assert.equal(turnEnded("running", "failed"), true);
    assert.equal(turnEnded("running", null), true);
    assert.equal(turnEnded("idle", "running"), false);
    assert.equal(turnEnded("running", "running"), false);
    assert.equal(turnEnded(null, "idle"), false);
  });
});

describe("rootOfPath", () => {
  test("落在最长的那个根里；根外、相对路径、带 .. 的不给", () => {
    const roots = ["/srv/gen", "/srv/gen/data", "/data/c10"];
    assert.equal(rootOfPath("/srv/gen/notes/a.md", roots), "/srv/gen");
    assert.equal(rootOfPath("/srv/gen/data/x.csv", roots), "/srv/gen/data");
    assert.equal(rootOfPath("/srv/gen", roots), "/srv/gen");
    assert.equal(rootOfPath("/srv/genx/a", roots), null);
    assert.equal(rootOfPath("notes/a.md", roots), null);
    assert.equal(rootOfPath("/srv/gen/../etc/passwd", roots), null);
    assert.equal(rootOfPath("/etc/hosts", ["/"]), "/");
  });
});

describe("文案", () => {
  test("每种原因都有一句，机器用它的名字", () => {
    assert.equal(folderFailureText("denied", "gpubox", zh), "gpubox 上的账号读不了这个文件夹。");
    assert.equal(folderFailureText("offline", "gpubox", en), "Can't reach gpubox right now.");
    assert.equal(fileFailureText("missing", "gpubox", zh), "这个文件已经不在了，下次刷新时会从列表里去掉。");
    assert.equal(blockText("special", zh), "这是特殊文件（套接字、设备或管道），打不开。");
    assert.equal(zh.remoteFiles.unsupported("gpubox"), "gpubox 上的 Orbita 助手太旧，看不了这里的文件；会话照常能用。");
  });
});
