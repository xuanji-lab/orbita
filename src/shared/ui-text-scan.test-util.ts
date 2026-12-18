/**
 * 两条 i18n 守卫共用的扫描器：找出一段源码里**会渲染到屏幕上**的文字。
 *
 * **只被 `src/renderer/src/messages.test.ts` 与 `src/main/ui-text-guard.test.ts` 导入；
 * 不要从应用代码 import**——它依赖 `typescript`（devDependency），不是运行时依赖。
 * 文件名里的 `.test-util` 就是提醒：它不进任何打包入口，`node --test` 的 `*.test.ts`
 * 通配也不会把它当测试文件跑。
 *
 * **为什么按 AST 而不按行**：`const url = "https://x"; const leak = "中文";` 里的 `//`
 * 不是注释的起点。按行剥注释会把后半行一起当成注释吃掉，写死的中文就漏了（2026-12-02
 * 验收用这个反例打穿过旧守卫）。在 AST 里注释根本不在树里，字符串 / 模板串 / JSX 文本
 * 是节点，位置与内容都准确；`${}` 里的表达式是数据，只取模板串的静态文字。
 *
 * 注释不在 AST 里，因此天然不误报；`console.*` 的参数按调用方决定跳不跳：
 * - 主进程守卫跳过（大量日志是开发侧的，不是产品文案）；
 * - renderer 守卫**不跳**（#588 定下的规矩：renderer 的 console 字符串也按产品文案要求）。
 */
import ts from "typescript";

/**
 * 英文界面里不该出现的字符：汉字（U+3400–U+4DBF 扩展 A + U+4E00–U+9FFF）与
 * 全角标点 / 全角 ASCII（U+3000–U+303F、U+FF01–U+FF5E —— `（）「」：，`）。
 * 半角括号接汉字（`(path)`）不在此列：那是英文界面该有的写法，汉字本身会被前一条抓住。
 */
export const UNSAFE_TEXT = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff5e]/;

export interface VisibleTextHit {
  /** 1 基行号（与编辑器 / 报错里的行号一致） */
  line: number;
  /** 这段文字（已 trim） */
  text: string;
  /** 它怎么进界面的：普通字符串 / 模板串的静态段 / JSX 文本 */
  kind: "string" | "template" | "jsx";
}

/** 在 console.log/warn/error/... 的参数里：开发日志，不是产品文案 */
function inConsoleCall(node: ts.Node): boolean {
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
}

/**
 * 扫描一段源码。`sourceName` 只用来决定 TS / TSX 语法（`.tsx` 才解析 JSX）。
 * `skipConsoleCalls` 默认 **true**（主进程口径）；renderer 守卫显式传 false。
 */
export function visibleTexts(
  sourceName: string,
  code: string,
  options: { skipConsoleCalls?: boolean } = {},
): VisibleTextHit[] {
  const skipConsoleCalls = options.skipConsoleCalls ?? true;
  const kind = sourceName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(sourceName, code, ts.ScriptTarget.ES2022, true, kind);
  const hits: VisibleTextHit[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const check = (node: ts.Node, text: string, where: VisibleTextHit["kind"]): void => {
    if (!UNSAFE_TEXT.test(text)) return;
    if (skipConsoleCalls && inConsoleCall(node)) return;
    hits.push({ line: lineOf(node), text: text.trim(), kind: where });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const parent = node.parent;
      // import / export 的模块名不会渲染
      if (!ts.isImportDeclaration(parent) && !ts.isExportDeclaration(parent) && !ts.isModuleDeclaration(parent)) {
        check(node, node.text, "string");
      }
    } else if (ts.isTemplateExpression(node)) {
      // TemplateHead / Middle / Tail 是文案，`${}` 里的值是数据
      check(node.head, node.head.text, "template");
      for (const span of node.templateSpans) check(span.literal, span.literal.text, "template");
    } else if (ts.isJsxText(node)) {
      check(node, node.text, "jsx");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}
