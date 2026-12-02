import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
 * 只扫字符串 / 模板串 / JSX 文本；注释不在 AST 里，`console.*` 的参数按开发日志跳过。
 */
const HERE = dirname(fileURLToPath(import.meta.url)); // <repo>/src/main
const REPO_ROOT = join(HERE, "..", "..");

/** 见 messages.test.ts 的 UNSAFE：汉字 + 全角标点 / 全角 ASCII */
const UNSAFE = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff5e]/;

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
];

/** 仓库相对路径，统一正斜杠（Windows 下 `relative()` 给反斜杠） */
function relPath(path: string): string {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

interface Hit {
  line: number;
  text: string;
}

/** 一段源码里会进界面的文字（字符串 / 模板串的静态部分 / JSX 文本），跳过 import 与 console.* */
function visibleTexts(sourceName: string, code: string): Hit[] {
  const kind = sourceName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(sourceName, code, ts.ScriptTarget.ES2022, true, kind);
  const hits: Hit[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  /** 在 console.log/warn/... 的参数里：开发日志，不是产品文案 */
  const inConsoleCall = (node: ts.Node): boolean => {
    for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
      if (!ts.isCallExpression(current)) continue;
      const callee = current.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "console"
      ) {
        return true;
      }
    }
    return false;
  };
  const check = (node: ts.Node, text: string): void => {
    if (!UNSAFE.test(text)) return;
    if (inConsoleCall(node)) return;
    hits.push({ line: lineOf(node), text: text.trim() });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const parent = node.parent;
      // import / export 的模块名不会渲染
      if (!ts.isImportDeclaration(parent) && !ts.isExportDeclaration(parent) && !ts.isModuleDeclaration(parent)) {
        check(node, node.text);
      }
    } else if (ts.isTemplateExpression(node)) {
      // TemplateHead / Middle / Tail 是文案，`${}` 里的值是数据
      check(node.head, node.head.text);
      for (const span of node.templateSpans) check(span.literal, span.literal.text);
    } else if (ts.isJsxText(node)) {
      check(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

describe("主进程写进界面的文字走 messages / 只回事实（英文界面不露中文）", () => {
  test("显式清单里的主进程模块没有写死的汉字或全角标点", () => {
    const offenders: string[] = [];
    for (const { file } of MODULES) {
      const path = join(REPO_ROOT, file);
      for (const hit of visibleTexts(path, readFileSync(path, "utf8"))) {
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
