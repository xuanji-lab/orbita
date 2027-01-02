import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { visibleTexts } from "../shared/ui-text-scan.test-util.ts";
import { readSource } from "../shared/source-text.test-util.ts";

/**
 * 主进程写进界面的文字：汉字与全角标点必须为零。
 *
 * 为什么只扫**显式清单**，不扫 `src/main/**`：
 * 主进程里绝大多数中文字符串是开发者日志（`console.*`）、内部 `Error` 与测试数据，
 * 它们永远到不了屏幕上。整目录扫描会把守卫淹掉，下一个遇到红色的人只会把它删掉。
 * 所以清单只收「这里的字符串会由 renderer 原样渲染」的模块，每个都写清是哪一处 UI 在读。
 *
 * 加新模块的条件：主进程产出的字符串由 renderer 直接显示（`detail` / `message` /
 * `error` 这类字段），且没经过 messages 表。修法只有两种，都在本仓有先例：
 *   1. 主进程只回**事实 / 原因码**，renderer 用 messages 拼句子——见
 *      `src/shared/import.ts` 的 skip reason（renderer 侧 `messages.*.skipReasons`）与
 *      `src/renderer/src/features/settings/latex-settings-rows.ts`（主进程只回路径 / 版本）。
 *   2. 只给模型看的文本（agent 工具结果）写英文——它不渲染成产品文案。
 * 两种都改不掉的，不要加白名单：说明这个模块不该进来，或者先把文案搬到 messages。
 *
 * 扫描按 AST（与 renderer 守卫共用 `shared/ui-text-scan.test-util.ts`）：注释不在树里，
 * `console.*` 的参数按开发日志跳过，字符串 / 模板串的静态段 / JSX 文本才是扫描对象。
 * 清单是名字不是通配——2026-12-02 验收给过一个反例（`main/session/move.ts` 的中文
 * throw 经 Sidebar 原样显示）；发现新的出口就把它加进来，不要指望整目录扫描。
 *
 * **与静态网的分工**（`ui-text-net.test.ts`）：
 * - 这张清单管**已知会渲染的模块**：逐文件、能指到具体 UI 入口，红了就知道该找谁；
 * - 静态网管**还没进清单的新模块**：按语法位置在 `src/main/**` 全域扫抛错 / error 字段 /
 *   IPC 回调里的中文，兜住「刚写的模块开始往界面喷句子」；
 * - **新模块默认落进静态网**；确认它有 UI 出口之后，再把它加进这张清单做精确检查。
 *   反过来不成立：进了清单不等于可以绕过 failMessage（句子的拼装永远在 renderer）。
 */
const HERE = dirname(fileURLToPath(import.meta.url)); // <repo>/src/main
const REPO_ROOT = join(HERE, "..", "..");

const MODULES: { file: string; why: string }[] = [
  {
    file: "src/main/office/cli.ts",
    why: "OfficeCLI 探测 / 渲染失败的一句人话 → xlsx / pptx 底部提示条（OfficeStatus.failure / OfficeRenderResult.failure）",
  },
  {
    file: "src/main/office/ipc.ts",
    why: "同一条提示条（格式不支持、渲染结果过大）与改动面板的回退错误（office:revert）",
  },
  {
    file: "src/main/office/service.ts",
    why: "改动面板的回退错误（文件被另一个程序占用）",
  },
  {
    file: "src/main/latex/run.ts",
    why: "合成的编译诊断（超时）原样进问题抽屉（LatexResult.diagnostics → LatexProblems）",
  },
  {
    file: "src/main/latex/probe.ts",
    why: "latexmk 探测失败的那句话进设置页的 latexmk 行（LatexProbeResult.message）",
  },
  {
    file: "src/main/session/move.ts",
    why: "会话迁移失败的原因码（SessionMoveResult.failure）由 Sidebar 的 moveBatch / 对话里的工作区芯片拼成提示",
  },
];

/** 仓库相对路径，统一正斜杠（Windows 下 `relative()` 给反斜杠） */
function relPath(path: string): string {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

describe("主进程写进界面的文字走 messages / 只回事实（英文界面不露中文）", () => {
  test("显式清单里的主进程模块没有写死的汉字或全角标点", () => {
    const offenders: string[] = [];
    for (const { file } of MODULES) {
      const path = join(REPO_ROOT, file);
      for (const hit of visibleTexts(path, readSource(path))) {
        offenders.push(`${relPath(path)}:${hit.line}: ${hit.text}`);
      }
    }
    deepStrictEqual(offenders, []);
  });

  test("哨兵自检：字符串 / 模板串 / JSX 文本被抓到，console.* 与注释不误报", () => {
    const sample = [
      'const a = "中文";',
      "const b = `前${a}后`;",
      'console.warn("日志里的中文不算");',
      "// 注释里的中文不算",
      "/* 块注释 */",
      'const ok = "plain";',
    ].join("\n");
    deepStrictEqual(
      visibleTexts("sample.ts", sample).map((hit) => hit.text),
      ["中文", "前", "后"],
    );
  });
});
