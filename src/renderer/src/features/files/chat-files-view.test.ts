import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FileRoot } from "../../../../shared/files.ts";
import { docRootFor, treeRootsFor, workspaceControlsShown } from "./chat-files-view.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const root = (kind: FileRoot["kind"], path: string): FileRoot => ({ kind, label: path, path, exists: true });

describe("聊天的文件面板只摆聊天自己的文件夹", () => {
  const all = [root("session", "/ud/workbenches/c1"), root("workspace", "/home/u/Orbita/Home"), root("attached", "/home/u/papers"), root("workspace", "/home/u/proj")];

  it("聊天：只留会话根；工作区、挂上的目录、预览根都不进树", () => {
    assert.deepEqual(treeRootsFor(all, true).map((each) => each.path), ["/ud/workbenches/c1"]);
  });

  it("新聊天还没 id：主进程回的是 Home 那一套，聊天里一个不剩", () => {
    assert.deepEqual(treeRootsFor([root("workspace", "/home/u/Orbita/Home"), root("attached", "/home/u/papers")], true), []);
  });

  it("对照：智能体任务的树原样", () => {
    assert.deepEqual(treeRootsFor(all, false), all);
  });

  it("工作区级控件（挂目录的「+」、这条 / 整个工作区切换）聊天里不给，任务里照旧", () => {
    assert.equal(workspaceControlsShown(true), false);
    assert.equal(workspaceControlsShown(false), true);
  });

  it("面板头新建文档 / 演示：聊天落在自己的文件夹（还没建也算，主进程会建），新聊天没有文件夹就没有落点；任务落在工作区根", () => {
    const fresh = { ...root("session", "/ud/workbenches/c1"), exists: false };
    assert.equal(docRootFor([fresh, root("workspace", "/home/u/Orbita/Home")], true)?.path, "/ud/workbenches/c1");
    assert.equal(docRootFor(treeRootsFor([root("workspace", "/home/u/Orbita/Home")], true), true), undefined);
    assert.equal(docRootFor(all, false)?.path, "/home/u/Orbita/Home");
  });

  it("接线：树按 chat 过滤，面板把 chat 交给树，「+」与范围切换挂在同一个判定上", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const tree = readSource(join(here, "useFileTree.ts"));
    assert.equal(tree.match(/splitRoots\(\s*await api\.files\.roots\(\{ sessionId, workspaceId, .*? \}\),\s*chat,\s*\)/g)?.length, 2, "loadRoots 与 refresh 两处都按 chat 拆根");
    assert.match(tree, /visible: treeRootsFor\(/);
    const panel = readSource(join(here, "FilesPanel.tsx"));
    assert.match(panel, /useFileTree\(sessionId, workspaceId, session\.workspaces, focusWorkspaceId, props\.chat === true\)/);
    assert.match(panel, /\{workspaceControlsShown\(props\.chat === true\) && \(\s*<PanelIconButton title=\{t\.files\.attach\}/);
    assert.match(panel, /scopeAvailable\(workspaceId\) && workspaceControlsShown\(props\.chat === true\)/);
    assert.match(panel, /const wholeWorkspace = workspaceControlsShown\(props\.chat === true\) && /);
    assert.match(panel, /const createDocument = \(kind: DocKind\): void => \{\s*const root = docRootFor\(tree\.roots, props\.chat === true\);/);
    assert.match(panel, /\{docsSlidesOn && \(props\.chat !== true \|\| docRootFor\(tree\.roots, true\) !== undefined\) && \(/);
  });
});
