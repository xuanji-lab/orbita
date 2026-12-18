import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FileEntry, FileRoot } from "@shared/files";
import {
  EMPTY_FINDER_HISTORY,
  countFinderVisibleEntries,
  enterFinderDirectory,
  enterFinderRoot,
  finderBack,
  finderForward,
  finderLocationAtDepth,
  finderLocationForFile,
  initialFinderLocation,
  pruneFinderLocation,
  visitFinderLocation,
} from "./finder-view.ts";

const session: FileRoot = { kind: "session", label: "会话", path: "/work/session", exists: true };
const workspace: FileRoot = { kind: "workspace", label: "工作区", path: "/work/project", exists: true };
const roots = [session, workspace];

describe("Finder 目录链", () => {
  it("优先落到第一个在盘上的根；点根只留根本身", () => {
    assert.deepEqual(initialFinderLocation([{ ...session, exists: false }, workspace]), {
      rootPath: workspace.path,
      path: [workspace.path],
    });
    assert.deepEqual(enterFinderRoot(session), { rootPath: session.path, path: [session.path] });
  });

  it("进入另一支会截掉旧的后续列，面包屑只截不回写其他根", () => {
    const root = enterFinderRoot(session);
    const a = enterFinderDirectory(root, 1, "/work/session/a");
    const ab = enterFinderDirectory(a, 2, "/work/session/a/b");
    assert.deepEqual(enterFinderDirectory(ab, 1, "/work/session/other").path, [session.path, "/work/session/other"]);
    assert.deepEqual(finderLocationAtDepth(ab, 0).path, [session.path]);
    assert.deepEqual(enterFinderDirectory(ab, 4, "/bad"), ab);
  });

  it("后退 / 前进覆盖整段目录链，走新支后清空前进", () => {
    const root = enterFinderRoot(session);
    const a = enterFinderDirectory(root, 1, "/work/session/a");
    const b = enterFinderDirectory(root, 1, "/work/session/b");
    const visited = visitFinderLocation(visitFinderLocation(EMPTY_FINDER_HISTORY, root), a);
    const back = finderBack(visited);
    assert.deepEqual(back.current, root);
    assert.deepEqual(finderForward(back).current, a);
    const diverged = visitFinderLocation(back, b);
    assert.deepEqual(diverged.current, b);
    assert.deepEqual(diverged.future, []);
    assert.equal(finderBack(EMPTY_FINDER_HISTORY), EMPTY_FINDER_HISTORY);
  });
});

describe("列视图筛选计数", () => {
  it("当前 25 行命中不因父列 0 命中而消失；链外缓存与未加载目录不计", () => {
    const child = "/work/session/01-资料组";
    const location = { rootPath: session.path, path: [session.path, child, child + "/未加载"] };
    const rootEntries = [
      { name: "01-资料组", kind: "directory" as const, modifiedAt: 0 },
      { name: "02-资料组", kind: "directory" as const, modifiedAt: 0 },
    ];
    const matches = Array.from({ length: 25 }, (_, index) => ({
      name: `第${index + 1}项-研究材料.md`,
      kind: "file" as const,
      size: 1,
      modifiedAt: 0,
    }));
    const dirs = new Map<string, readonly FileEntry[]>([
      [session.path, rootEntries],
      [child, matches],
      ["/work/session/链外缓存", matches],
    ]);
    assert.equal(countFinderVisibleEntries(location, dirs, "研"), 25);
    assert.equal(countFinderVisibleEntries(location, dirs, ""), 27);
    assert.equal(countFinderVisibleEntries(location, dirs, "01-资料组"), 1);
    assert.equal(countFinderVisibleEntries(location, dirs, "没有命中"), 0);
  });
});

describe("外部打开定位与刷新剪枝", () => {
  it("定位到文件父目录，路径段边界不会把 ab 当成 a 里面", () => {
    assert.deepEqual(finderLocationForFile(roots, "/work/session/a/b/readme.md"), {
      rootPath: session.path,
      path: [session.path, "/work/session/a", "/work/session/a/b"],
    });
    assert.equal(finderLocationForFile(roots, "/work/session-other/a.md"), null);
  });

  it("Windows 根与混合分隔符也能生成同一套目录链", () => {
    const win: FileRoot = { kind: "workspace", label: "项目", path: "C:\\work\\project", exists: true };
    assert.deepEqual(finderLocationForFile([win], "C:\\work\\project\\src\\main.ts"), {
      rootPath: win.path,
      path: [win.path, "C:\\work\\project/src"],
    });
  });

  it("已加载父目录里没了所选目录就退一层；未加载不误剪", () => {
    const location = {
      rootPath: session.path,
      path: [session.path, "/work/session/a", "/work/session/a/b"],
    };
    const dirs = new Map([
      [session.path, [{ name: "other", kind: "directory" as const, modifiedAt: 0 }]],
    ]);
    assert.deepEqual(pruneFinderLocation(location, roots, dirs).path, [session.path]);
    assert.equal(pruneFinderLocation(location, roots, new Map()), location);
    assert.deepEqual(pruneFinderLocation(location, [workspace], new Map()), initialFinderLocation([workspace]));
    assert.deepEqual(pruneFinderLocation(location, [{ ...session, exists: false }, workspace], new Map()).path, [session.path]);
  });
});
