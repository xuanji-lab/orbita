/**
 * 「在文件树里点一个文件」这组动作的守卫：**建/复用标签 + 切到它，两件都得在**，
 * 而且切换只能走同一道闸门（docx 落盘 → .tex 脏改动 → 才改 activePath）。
 *
 * 为什么是读源码而不是渲染组件：这条链在组件里是两次状态写入（`setTabs(openTab(...))`
 * 与切换），少一半时 **typecheck 没有任何报错**，表现只是「行变选中、面板里不出现标签」
 * ——2026-11 的集成分支就是这样把 `setTabs(openTab(...))` 丢在合并冲突里的
 * （`openFile` 只剩 `switchTo`，`.cap-tab` 恒为 0，LaTeX 工作台进不去）。仓库没有
 * DOM 测试环境，而这类「成对调用被吃掉一行」的回归只能靠调用点守卫来拦。
 *
 * 闸门的**时序**（失败不 prepare、不切；flush 未回不切）由同目录
 * `switch-gate.test.ts` 用真 Promise 测；这里只守「调用点还在、没绕开闸门」。
 *
 * 守的是两条入口（面板里只有这两处会从「一条路径」开出新标签）：
 * - `openFile`：文件树 / 附件行 / 左栏双击（focusFileOpen 也走它）
 * - `openSentImage`：会话里的附图行
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PANEL = join(dirname(fileURLToPath(import.meta.url)), "FilesPanel.tsx");

/** 从 `start` 起找 `=>` 后的第一个 `{`，再按花括号配平取到函数体结束 */
function balancedBody(source: string, start: number): string | null {
  const arrow = source.indexOf("=>", start);
  if (arrow < 0) return null;
  const open = source.indexOf("{", arrow);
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

/** 取出 `const <name> = (` 起的那个函数体（跳过字符串里的括号足够用了：这里只找调用） */
function functionBody(source: string, name: string): string | null {
  const start = source.indexOf(`const ${name} = (`);
  if (start < 0) return null;
  return balancedBody(source, start);
}

/** 取出 `const <name> = useCallback(` 起的那个函数体 */
function callbackBody(source: string, name: string): string | null {
  const start = source.indexOf(`const ${name} = useCallback(`);
  if (start < 0) return null;
  return balancedBody(source, start);
}

describe("文件树点击：建标签与切标签必须成对，且只走闸门", () => {
  it("openFile：往 tabs 里 openTab，切过去交给 activatePath", () => {
    const body = functionBody(readFileSync(PANEL, "utf8"), "openFile");
    assert.ok(body !== null, "FilesPanel.tsx 里找不到 openFile（函数被改名时这条守卫要跟着改）");
    assert.match(body, /openTab\(/, "openFile 丢了 setTabs(openTab(...))：点文件只会变选中，不会开出标签");
    assert.match(body, /activatePath\(path,/, "openFile 丢了 activatePath(path, ...)：闸门会被跳过");
    // F1 的形态：prepare 里自己调 switchTo，闸门函数随后无条件 setActivePath，
    // .tex 的异步 flush 还没回来标签就切走了（CodeMirror 卸载，字消失）。
    assert.doesNotMatch(body, /switchTo\(/, "openFile 又在 prepare 里调 switchTo：.tex 的异步 flush 会被绕过（F1）");
    assert.doesNotMatch(body, /\bsetActivePath\(/, "openFile 又绕回裸 setActivePath：闸门会被跳过");
  });

  it("openSentImage：同样两件都在（附图行的第二条入口）", () => {
    const body = functionBody(readFileSync(PANEL, "utf8"), "openSentImage");
    assert.ok(body !== null, "FilesPanel.tsx 里找不到 openSentImage");
    assert.match(body, /openTab\(/, "openSentImage 丢了 setTabs(openTab(...))");
    assert.match(body, /activatePath\(ref,/, "openSentImage 丢了 activatePath(ref, ...)");
    assert.doesNotMatch(body, /\bsetActivePath\(/, "openSentImage 又绕回裸 setActivePath：闸门会被跳过");
  });
});

describe("Word 文档的切换入口：统一过同一个闸门", () => {
  /**
   * 文件树、新建文档、文档内跳转三条入口都必须先等当前 docx 落盘、再等 .tex 脏改动，
   * `activatePath` 才会改 `activePath`；任何一条退回去直接 `setActivePath`，用户没保存
   * 的字就会在组件卸载时无声消失。
   */
  it("三条入口都走受闸门的 activatePath", () => {
    const source = readFileSync(PANEL, "utf8");
    for (const name of ["openFile", "createDocument", "openTarget"]) {
      const body = functionBody(source, name) ?? "";
      assert.notEqual(body, "", `FilesPanel.tsx 里找不到 ${name}（改名时这条守卫要跟着改）`);
      assert.match(body, /activatePath\(/, `${name} 丢了 activatePath 闸门：切换前不再等落盘`);
      assert.doesNotMatch(body, /\bsetActivePath\(/, `${name} 又绕回裸 setActivePath：闸门会被跳过`);
      assert.doesNotMatch(body, /switchTo\(/, `${name} 又在 prepare 里调 switchTo：两道闸只过一道（F1）`);
    }
  });

  it("activatePath 与 switchTo 都汇到同一个 runGate（不各写一套闸）", () => {
    const source = readFileSync(PANEL, "utf8");
    for (const [name, body] of [
      ["switchTo", callbackBody(source, "switchTo")],
      ["activatePath", functionBody(source, "activatePath")],
    ] as const) {
      assert.ok(body !== null && body !== "", `找不到 ${name}（改名时这条守卫要跟着改）`);
      assert.match(body, /runGate\(/, `${name} 没走 runGate：两道闸的先后与成败会各写一份`);
    }
    const gateBody = callbackBody(source, "runGate") ?? "";
    assert.match(gateBody, /runSwitchGate\(/, "runGate 丢了 runSwitchGate（时序测试在 switch-gate.test.ts）");
    assert.match(gateBody, /flushDocx:/, "runGate 没把 docx 落盘闸递进去");
    assert.match(gateBody, /tex:\s*\{/, "runGate 没把 .tex 脏改动闸递进去");
  });

  it("标签点击 / Enter 走 switchTo（受闸门的入口）", () => {
    const source = readFileSync(PANEL, "utf8");
    const hits = source.match(/switchTo\(tab\.path\)/g) ?? [];
    assert.ok(hits.length >= 2, `标签的点击与 Enter 都应走 switchTo(tab.path)，实际 ${hits.length} 处`);
  });
});
