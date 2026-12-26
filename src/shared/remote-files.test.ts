import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  REMOTE_FILE_CHUNK_BYTES,
  REMOTE_FILE_DOWNLOAD_MAX_BYTES,
  REMOTE_FILE_PREVIEW_MAX_BYTES,
  REMOTE_TREE_BATCH,
  REMOTE_TREE_LIST_MAX,
  REMOTE_TREE_SCAN_MAX,
  isRemoteFilePreviewArgs,
  isRemoteTreeDownloadArgs,
  isRemoteTreeListArgs,
  mayChangeRemoteFiles,
} from "./remote-files.ts";

const place = { host: "gpubox", dir: "/srv/gen", root: "/srv/gen", path: "/srv/gen/a" };

describe("上限", () => {
  test("预览 20 MiB、下载 1 GiB、一块 4 MiB、一批 200、一次至多 2000、一个文件夹至多读 5 万个名字", () => {
    assert.equal(REMOTE_FILE_PREVIEW_MAX_BYTES, 20 * 1024 * 1024);
    assert.equal(REMOTE_FILE_DOWNLOAD_MAX_BYTES, 1024 * 1024 * 1024);
    assert.equal(REMOTE_FILE_CHUNK_BYTES, 4 * 1024 * 1024);
    assert.equal(REMOTE_TREE_BATCH, 200);
    assert.equal(REMOTE_TREE_LIST_MAX, 2000);
    assert.equal(REMOTE_TREE_SCAN_MAX, 50_000);
  });
});

describe("mayChangeRemoteFiles", () => {
  test("只有自己的会话（或新开的）能改", () => {
    assert.equal(mayChangeRemoteFiles({ me: "aa", mirror: false, teammate: false }), true);
  });
  test("队友的会话、副本、还没起名的都不能", () => {
    assert.equal(mayChangeRemoteFiles({ me: "aa", mirror: false, teammate: true }), false);
    assert.equal(mayChangeRemoteFiles({ me: "aa", mirror: true, teammate: false }), false);
    assert.equal(mayChangeRemoteFiles({ me: null, mirror: false, teammate: false }), false);
  });
});

describe("入参校验", () => {
  test("list：绝对路径、批次在 1..2000", () => {
    assert.equal(isRemoteTreeListArgs({ ...place, offset: 0, limit: 200 }), true);
    assert.equal(isRemoteTreeListArgs({ ...place, offset: 0, limit: 2001 }), false);
    assert.equal(isRemoteTreeListArgs({ ...place, offset: -1, limit: 10 }), false);
    assert.equal(isRemoteTreeListArgs({ ...place, path: "a/b", offset: 0, limit: 10 }), false);
    assert.equal(isRemoteTreeListArgs({ ...place, path: "/a\u0000b", offset: 0, limit: 10 }), false);
    assert.equal(isRemoteTreeListArgs({ ...place, offset: 0, limit: 0 }), false);
    assert.equal(isRemoteTreeListArgs({ ...place, host: "h".repeat(201), offset: 0, limit: 10 }), false);
  });
  test("preview：树上的或一条会话写过的", () => {
    assert.equal(isRemoteFilePreviewArgs({ file: { kind: "tree", ...place }, known: null }), true);
    assert.equal(isRemoteFilePreviewArgs({ file: { kind: "tree", ...place }, known: { size: 3, modifiedAt: 5 } }), true);
    assert.equal(isRemoteFilePreviewArgs({ file: { kind: "tree", ...place }, known: { size: -1, modifiedAt: 5 } }), false);
    const ref = { host: "gpubox", dir: "/srv/gen", sessionId: "11111111-1111-4111-8111-111111111111" };
    assert.equal(isRemoteFilePreviewArgs({ file: { kind: "output", ref, outputId: "0123456789abcdef" }, known: null }), true);
    assert.equal(isRemoteFilePreviewArgs({ file: { kind: "output", ref, outputId: "../x" }, known: null }), false);
    assert.equal(isRemoteFilePreviewArgs({ file: { kind: "path", ref, outputId: "0123456789abcdef" }, known: null }), false);
  });
  test("download：要 UUID", () => {
    assert.equal(isRemoteTreeDownloadArgs({ place, downloadId: "11111111-1111-4111-8111-111111111111" }), true);
    assert.equal(isRemoteTreeDownloadArgs({ place, downloadId: "x" }), false);
  });
});
