/**
 * 「整个工作区」在组件里的几处接线：仓库没有 DOM 测试环境，这几条少一行时 typecheck 不报错，
 * 表现只是「点了没反应 / 不再自己刷新 / 开关出现在不该出现的会话里」，所以读源码守调用点
 * （同 panel-open-callsite.test.ts 的做法）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string): string => readSource(join(here, name));

function functionBody(source: string, name: string): string | null {
  const start = source.indexOf(`const ${name} = (`);
  if (start < 0) return null;
  const open = source.indexOf("{", source.indexOf("=>", start));
  if (open < 0) return null;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  return null;
}

describe("整个工作区：组件接线", () => {
  it("任何会话一轮跑完（phase 回 idle）就重取列表", () => {
    const hook = read("useWorkspaceFiles.ts");
    assert.match(
      hook,
      /api\.agent\.onEvent\(\(event\)\s*=>\s*\{\s*if\s*\(event\.type === "phase" && event\.phase === "idle"\)\s*load\(\);/,
      "useWorkspaceFiles 不再在一轮结束时刷新：agent 刚写的文件要等手动刷新才看得到",
    );
  });

  it("取数走 fs:workspace-files，带上「再显示」累加后的条数", () => {
    const hook = read("useWorkspaceFiles.ts");
    assert.match(hook, /api\.files\.workspaceFiles\(\{ workspaceId: params\.workspaceId, limit: params\.limit \}\)/);
    assert.match(hook, /setLimit\(\(value\) => value \+ WORKSPACE_FILES_PAGE\)/, "「再显示」不再多要一页");
  });

  it("点文件 = 树里点文件同一个 openFile，root 与路径都来自列表那一行", () => {
    const body = functionBody(read("FilesPanel.tsx"), "openRecent");
    assert.ok(body !== null, "FilesPanel.tsx 里找不到 openRecent");
    assert.match(body, /openFile\(\{[^}]*path: file\.root[^}]*\}, file\.path\)/, "列表的点击没有走 openFile（预览就和树不一样了）");
  });

  it("点会话名 = 打开那条会话；行与出处是两个按钮", () => {
    const panel = read("FilesPanel.tsx");
    assert.match(panel, /onOpenSession=\{\(id\) => void session\.openSession\(id\)\}/);
    const list = read("WorkspaceFileList.tsx");
    assert.match(list, /props\.onOpenSession\(file\.source\.sessionId\)/);
    assert.match(list, /onClick=\{\(\) => props\.onOpen\(file\)\}/);
    assert.match(list, /onClick=\{props\.state\.showMore\}/, "「再显示」按钮没接上");
  });

  it("范围开关只在属于工作区的会话里出现（聊天里不出）；列表只在「整个工作区」生效时取数", () => {
    const panel = read("FilesPanel.tsx");
    assert.match(panel, /\{scopeAvailable\(workspaceId\) && workspaceControlsShown\(props\.chat === true\) && \(\s*<div className="files-scope">/);
    assert.match(panel, /const wholeWorkspace = workspaceControlsShown\(props\.chat === true\) && effectiveScope\(scope, workspaceId\) === "workspace";/);
    assert.match(panel, /useWorkspaceFiles\(workspaceId, wholeWorkspace\)/);
  });

  it("面板头的刷新键在「整个工作区」时也重取列表", () => {
    assert.match(read("FilesPanel.tsx"), /tree\.refresh\(\);\s*if \(wholeWorkspace\) recent\.refresh\(\);/);
  });
});
