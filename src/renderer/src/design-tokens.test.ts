/**
 * 设计 token 契约的静态扫描（AGENTS.md「禁裸 hex / 未定义 CSS 变量」）。
 *
 * 三条检查（第三条见文件下方「字号检查」）：
 *  1. **每个 `var(--x)` 引用都得有声明**——声明来自 `design-system/tokens/*.css`、
 *     渲染层 `.css`，以及渲染层 TS/TSX 在运行时写的自定义属性（对象字面量 `"--x": …` 或
 *     `el.style.setProperty("--x", …)`）。少了任何一处，token 就是静默回落到继承值，
 *     `--font-size-label` 就是这么死的（McpPanel.tsx / SkillsPanel.tsx 两处）。
 *  2. **渲染层代码里不许出现裸 hex 颜色**——颜色只能从 token 来，`tokens/*.css` 之外一律
 *     报错。唯一的文件级豁免见下面 `HEX_FILE_EXEMPTIONS`。
 *
 * 两个检查各自独立扫描，互不借用对方的豁免——hex 检查的文件豁免不代表那个文件的
 * token 引用也不用声明。
 *
 * 路径解析走 `import.meta.url`，不依赖 cwd（照 `shell/menu-position.test.ts` 的先例）。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// HERE = <repo>/src/renderer/src —— 上三层到仓库根
const REPO_ROOT = join(HERE, "..", "..", "..");
const RENDERER_SRC = join(REPO_ROOT, "src/renderer/src");
const TOKENS_DIR = join(REPO_ROOT, "design-system/tokens");

// 本文件自己的绝对路径：声明/引用扫描都要把自己排除在外（字符串里写满了 token 名与
// 正则片段，混进去只会污染结果）。
const SELF_PATH = fileURLToPath(import.meta.url);

/** 递归收集某目录下指定扩展名的文件（同步、无第三方依赖）。 */
function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walk(full, exts));
    } else if (exts.includes(extname(name))) {
      out.push(full);
    }
  }
  return out;
}

/** 非递归收集某目录下指定扩展名的文件（`tokens/*.css` 是平铺目录，不需要递归）。 */
function listFiles(dir: string, exts: readonly string[]): string[] {
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((full) => statSync(full).isFile() && exts.includes(extname(full)));
}

/**
 * 剥掉块注释，但用等量的「非换行字符 → 空」替换而不是整段删除，行号保持不变。
 * css 和 ts/tsx 都有 `/* … *‍/` 块注释，共用这一步。
 */
function stripBlockComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ""));
}

/**
 * 剥掉 `//` 行注释（只对 ts/tsx 调用）。不能见 `//` 就切——字符串字面量里的 `://`
 * （`"https://example.com"`）不是注释：只在 `//` 前一个字符不是 `:` 时才算注释起点。
 * 这是启发式，不是完整的 JS 词法分析，但覆盖了本仓实际出现的写法。
 */
function stripLineComments(text: string): string {
  return text.replace(/(^|[^:])\/\/[^\n]*/gm, "$1");
}

function readClean(path: string, isTs: boolean): string {
  let text = readFileSync(path, "utf8");
  text = stripBlockComments(text);
  if (isTs) text = stripLineComments(text);
  return text;
}

/**
 * 仓库相对路径，**统一用正斜杠**（本仓的路径书写约定，git 也是这个形状）。
 *
 * 为什么必须归一：`HEX_FILE_EXEMPTIONS` 里的键是手写的路径字面量，而 `relative()`
 * 在 Windows 上返回反斜杠——不归一的话豁免名单在 Windows 上**静默失效**，被豁免的
 * highlight.ts 会被当成裸 hex 报错。这是「同一份名单两平台同一把钥匙」，
 * 不是用来掩盖分隔符差异（真正的路径比较都走 realpath / join）。
 */
function relPath(path: string): string {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

/**
 * 三个正则都只声明了一个捕获组，匹配到就一定有 group 1——但 TS 的
 * `RegExpMatchArray` 类型不知道这点，各处都得从 `string | undefined` 收窄。
 * 集中在这一个函数里做，调用点不再重复判断。
 */
function group1(m: RegExpMatchArray): string {
  const value = m[1];
  if (value === undefined) {
    throw new Error("正则声明了捕获组但没有捕获到内容，不应该发生");
  }
  return value;
}

// ---------------------------------------------------------------------------
// 声明集：token 名 → 声明处（只用来在失败信息里给上下文，非必需）
// ---------------------------------------------------------------------------

const DECL_CSS_RE = /--([a-zA-Z0-9-]+)\s*:/g;
const DECL_TS_OBJKEY_RE = /["']--([a-zA-Z0-9-]+)["']\s*:/g;
const DECL_TS_SETPROP_RE = /\.style\.setProperty\(\s*["']--([a-zA-Z0-9-]+)["']/g;

const declared = new Set<string>();

const tokenCssFiles = listFiles(TOKENS_DIR, [".css"]);
const rendererCssFiles = walk(RENDERER_SRC, [".css"]);
const rendererTsFiles = walk(RENDERER_SRC, [".ts", ".tsx"]).filter((f) => f !== SELF_PATH);

for (const file of [...tokenCssFiles, ...rendererCssFiles]) {
  const text = readClean(file, false);
  for (const m of text.matchAll(DECL_CSS_RE)) declared.add(group1(m));
}
for (const file of rendererTsFiles) {
  const text = readClean(file, true);
  for (const m of text.matchAll(DECL_TS_OBJKEY_RE)) declared.add(group1(m));
  for (const m of text.matchAll(DECL_TS_SETPROP_RE)) declared.add(group1(m));
}

// ---------------------------------------------------------------------------
// 引用集：var(--x) 用到的每一处
// ---------------------------------------------------------------------------

/**
 * 白名单前缀——只有这一条：`--shiki-*` 是 shiki 高亮在运行时直接写进 span 的 inline
 * style（`highlight.ts` 顶部注释：「每个 span 同时写入浅色内联色与 `--shiki-dark` 变量」），
 * 不会出现在任何 .css/.tsx 源码里，天然扫不到声明。再加条目必须写清它在哪声明。
 */
const REF_WHITELIST_PREFIXES = ["shiki-"] as const;

const REF_RE = /var\(\s*--([a-zA-Z0-9-]+)/g;

function isWhitelisted(name: string): boolean {
  return REF_WHITELIST_PREFIXES.some((p) => name.startsWith(p));
}

interface Usage {
  name: string;
  loc: string;
}

function scanRefs(files: string[], isTs: boolean): Usage[] {
  const usages: Usage[] = [];
  for (const file of files) {
    const text = readClean(file, isTs);
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(REF_RE)) {
        usages.push({ name: group1(m), loc: `${relPath(file)}:${i + 1}` });
      }
    });
  }
  return usages;
}

const allRefs = [
  ...scanRefs(tokenCssFiles, false),
  ...scanRefs(rendererCssFiles, false),
  ...scanRefs(rendererTsFiles, true),
];

// ---------------------------------------------------------------------------
// hex 检查：src/renderer/src 下 .ts/.tsx/.css 里的裸 hex 颜色
// ---------------------------------------------------------------------------

/**
 * 只抓「3/4/6/8 位十六进制」这个形状，且后面不能再跟十六进制字符（避免把 7 位这种
 * 不合法长度的前缀吃进去）。天然排除 `#root`、`#app` 这类选择器/DOM id——字母表以外
 * 的字符（r、o、t…）第一个就不是十六进制数字，正则从 `#` 起步直接失配；也天然排除
 * URL 片段一类的东西（本仓目前没有会撞到这个模式的 URL）。
 */
const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b(?![0-9a-fA-F])/g;

/**
 * hex 检查的文件级豁免（按仓库相对路径）——加条目必须写清理由，不能是“先放行再说”。
 *
 * - `features/chat/highlight.ts`：shiki 的 TextMate 主题数据（`GITHUB_DARK.tokenColors`）。
 *   shiki 只接受字面量颜色字符串，自己转成 inline style/CSS 变量（如上面的 `--shiki-dark`），
 *   一个 CSS 自定义属性放不进 TextMate 的 `settings.foreground`——这不是「偷懒没接
 *   token」，是这层数据格式本身只吃十六进制。上游 `shiki/themes/github-dark.mjs` 整份
 *   也全是十六进制，这条本地补丁与被补的主题同格式。
 *   （2026-09-23 裁决：豁免这一个文件，不改颜色值、不新造 token；token 检查不豁免它。）
 */
const HEX_FILE_EXEMPTIONS = new Set<string>(["src/renderer/src/features/chat/highlight.ts"]);

interface HexHit {
  value: string;
  loc: string;
}

function scanHex(files: string[]): HexHit[] {
  const hits: HexHit[] = [];
  for (const file of files) {
    const rel = relPath(file);
    if (HEX_FILE_EXEMPTIONS.has(rel)) continue;
    const text = readClean(file, extname(file) !== ".css");
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(HEX_RE)) {
        hits.push({ value: m[0], loc: `${rel}:${i + 1}` });
      }
    });
  }
  return hits;
}

describe("design-tokens —— var(--x) 引用都要有声明", () => {
  test("没有死 token：每个引用到的自定义属性都能在 css 声明或 ts/tsx 运行时写入里找到", () => {
    const missing = new Map<string, string[]>();
    for (const usage of allRefs) {
      if (isWhitelisted(usage.name)) continue;
      if (declared.has(usage.name)) continue;
      const locs = missing.get(usage.name) ?? [];
      locs.push(usage.loc);
      missing.set(usage.name, locs);
    }
    if (missing.size > 0) {
      const lines: string[] = [];
      for (const [name, locs] of missing) {
        lines.push(`--${name}`);
        for (const loc of locs) lines.push(`  ${loc}`);
      }
      assert.fail(`以下 token 有引用但找不到声明：\n${lines.join("\n")}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 反向检查：设计系统声明的 token 都得有人用
// ---------------------------------------------------------------------------

/**
 * `design-system/tokens/*.css` 里声明了、却没有任何地方引用的 token 是**假陈述**：
 * 它告诉读的人「这里有这么一个语义」，而渲染层从没按它画过（2026-10-29 清出 26 个——
 * `--surface-*` / `--text-*` / `--action-*` 一整组别名、只剩名字的 `--toolbar-inset`、
 * 没人用的 `--shadow-drawer` 等）。消费者纪律（AGENTS.md）落到 token 上就是这一条。
 *
 * 引用算：任何 `var(--x)`（tokens 自己、渲染层 css、ts/tsx），以及 ts/tsx 里以字符串出现的
 * `"--x"`（`getPropertyValue` / `setProperty` / style 对象键）。
 *
 * 豁免（加条目必须写清理由）：
 */
const UNUSED_TOKEN_EXEMPTIONS = new Map<string, string>([
  ["list-item-default", "行高刻度 32 / 36 / 48 的中间一档，刻度完整比按现用量裁剪更好读"],
  ["glass-alpha", "玻璃阶梯的那个 alpha 数本身；--glass-bg 用字面量写出同一个值，readme *Transparency* 引它"],
  ["color-text-on-dark", "readme *Caveats* 指定的契约：永远压在深色地上的字（遮罩 / toast）用它"],
  ["color-info-fg", "实底状态面自带前景色的契约（与 danger-fg / accent-fg 成组），readme *Colour* 引它"],
]);

const TS_STRING_TOKEN_RE = /["'`]--([a-zA-Z0-9-]+)["'`]/g;

describe("design-tokens —— 设计系统声明的 token 都有引用", () => {
  test("tokens/*.css 里没有声明了却没人用的 token", () => {
    const referenced = new Set<string>(allRefs.map((u) => u.name));
    for (const file of rendererTsFiles) {
      for (const m of readClean(file, true).matchAll(TS_STRING_TOKEN_RE)) referenced.add(group1(m));
    }
    const unused: string[] = [];
    for (const file of tokenCssFiles) {
      const lines = readClean(file, false).split("\n");
      lines.forEach((line, i) => {
        for (const m of line.matchAll(DECL_CSS_RE)) {
          const name = group1(m);
          if (referenced.has(name) || UNUSED_TOKEN_EXEMPTIONS.has(name)) continue;
          unused.push(`  --${name}  ${relPath(file)}:${i + 1}`);
        }
      });
    }
    assert.deepEqual(unused, [], `以下 token 声明了但没有任何引用（删掉，或在豁免表写清理由）：\n${unused.join("\n")}`);
  });
});

// ---------------------------------------------------------------------------
// 字号检查：渲染层只按角色取档，不写像素
// ---------------------------------------------------------------------------

/**
 * 字号是「一个基准、五档角色」（`tokens/typography.css`）：组件只能写 `var(--font-size-*)`，
 * 或相对父级的 `em` / `%` / `inherit`——它们跟着父级的角色走，改基准时一起变。
 * 裸 `px` / `rem` / 数字字面量会把那一处钉死在某个像素上：基准改了它不动，
 * 而且一处一个数就是「字乱」的来源（2026-10 试用反馈：字号与字距看着不舒服）。
 * 品牌字（slogan / wordmark）与代码字号如需例外，在 tokens 里声明成 token，不在这里开豁免。
 */
const CSS_FONT_SIZE_RE = /(?<![-\w])font-size\s*:\s*([^;}\n]+)/g;
const TS_FONT_SIZE_RE = /\bfontSize\s*:\s*([^,}\n]+)/g;
const FONT_SIZE_OK_CSS = /^(var\(--font-size-[a-z-]+\)|[\d.]+em|[\d.]+%|inherit)$/;
/**
 * 按值豁免（加条目必须写清理由）：
 * - pdf.js 文字层：透明文字要和 canvas 上的字形逐像素重合才能选中 / 复制，字号是 PDF 的几何、
 *   不是界面排版（同 ZCode 对代码 / Diff / 终端内容的例外）。
 */
const FONT_SIZE_VALUE_EXEMPTIONS = new Set<string>([
  "calc(var(--text-scale-factor) * var(--font-height))",
]);
// TS 的值可能是表达式（三元、变量）：只抓确定是裸值的两种——数字字面量、px/rem 字符串
const FONT_SIZE_BAD_TS = /(^|[?:]\s*)\d|["'`]\s*[\d.]+\s*(px|rem)/;

function scanFontSizes(): string[] {
  const hits: string[] = [];
  for (const file of [...rendererCssFiles, ...rendererTsFiles]) {
    const isCss = extname(file) === ".css";
    const lines = readClean(file, !isCss).split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(isCss ? CSS_FONT_SIZE_RE : TS_FONT_SIZE_RE)) {
        const value = group1(m).trim().replace(/\s*!important$/, "");
        if (FONT_SIZE_VALUE_EXEMPTIONS.has(value)) continue;
        const bad = isCss ? !FONT_SIZE_OK_CSS.test(value) : FONT_SIZE_BAD_TS.test(value);
        if (bad) hits.push(`  ${relPath(file)}:${i + 1}: ${value}`);
      }
    });
  }
  return hits;
}

/**
 * 行高同理：只许 `var(--line-height-*)`（含代码 / 终端 / 品牌这些声明过的例外）、
 * `0` / `1`（图标与单行对齐的几何写法）、`normal` / `inherit`。裸的 `18px` / `1.55` 一类
 * 会把一处钉死，也是「字乱」的另一半。
 */
const CSS_LINE_HEIGHT_RE = /(?<![-\w])line-height\s*:\s*([^;}\n]+)/g;
// 只认对象属性位置（前面是 `{` / `,` / 行首）：`cond ? lineHeight : 22` 这类三元不是样式
const TS_LINE_HEIGHT_RE = /(?:^|[{,])\s*lineHeight\s*:\s*([^,}\n]+)/g;
const LINE_HEIGHT_OK = /^(["'`]?var\(--line-height-[a-z-]+\)["'`]?|["'`]?(0|1|normal|inherit)["'`]?)$/;
/**
 * 按「文件: 值」豁免（加条目必须写清理由）——两处都是几何，不是排版：
 * - styles.css 14px：右栏铃铛未读角标，行高 = 胶囊高度，把数字竖向居中；
 * - focus.css 32px：专注滚轮的选中档数字，行高 = 滚轮行高，把数字竖向居中在选中带里。
 */
const LINE_HEIGHT_EXEMPTIONS = new Set<string>([
  "src/renderer/src/styles.css: 14px",
  "src/renderer/src/shell/focus/focus.css: 32px",
]);

function scanLineHeights(): string[] {
  const hits: string[] = [];
  for (const file of [...rendererCssFiles, ...rendererTsFiles]) {
    const isCss = extname(file) === ".css";
    const rel = relPath(file);
    const lines = readClean(file, !isCss).split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(isCss ? CSS_LINE_HEIGHT_RE : TS_LINE_HEIGHT_RE)) {
        const value = group1(m).trim().replace(/\s*!important$/, "");
        if (LINE_HEIGHT_EXEMPTIONS.has(`${rel}: ${value}`)) continue;
        // TS 里只管字面量；表达式 / 变量（类型标注里的 `lineHeight: number` 也在内）放过
        if (!isCss && !/^["'`\d]/.test(value)) continue;
        if (!LINE_HEIGHT_OK.test(value)) hits.push(`  ${rel}:${i + 1}: ${value}`);
      }
    });
  }
  return hits;
}

describe("design-tokens —— 字号只按角色取档", () => {
  test("src/renderer/src 下没有裸行高（px 或自造的无单位数）", () => {
    const hits = scanLineHeights();
    if (hits.length > 0) {
      assert.fail(`发现裸行高（改用 var(--line-height-tight|ui|reading)，代码类用 -code / -code-block）：\n${hits.join("\n")}`);
    }
  });

  test("src/renderer/src 下没有裸 px / rem / 数字字号", () => {
    const hits = scanFontSizes();
    if (hits.length > 0) {
      assert.fail(`发现裸字号（改用 var(--font-size-xs|sm|base|lg|xl)）：\n${hits.join("\n")}`);
    }
  });

  test("旧的按像素命名的字号 / 行高 token 不再声明——合并进来的旧代码会在「死 token」检查里踩响", () => {
    const retired = [
      "font-size-micro", "font-size-caption", "font-size-control", "font-size-body",
      "font-size-chat", "font-size-input", "font-size-title", "font-size-heading",
      "line-height-caption", "line-height-body", "line-height-chat", "line-height-bubble",
    ];
    assert.deepEqual(retired.filter((name) => declared.has(name)), []);
  });
});

// 少一个 `}` 时，它后面的规则全变成它的嵌套子规则而不生效。开发态每个 css 文件各插一个 <style>，只吞掉本文件剩下的部分；
// 打包后所有 css 拼成一个文件，会一路吞到底（2026-12 settings-view.css 的 `.cu-hint` 少一个括号，打包版里它后面
// 一千四百多条规则全部失效，开发态几乎看不出来）。所以按文件数括号，不等就红。
describe("css —— 每个文件的花括号都要配平", () => {
  test("设计系统 token 与 src/renderer/src 下的 css：`{` 与 `}` 一样多，且中途不出现多余的 `}`", () => {
    const bad: string[] = [];
    for (const file of [...tokenCssFiles, ...rendererCssFiles]) {
      // 去掉注释与引号里的内容（content: "{" 这类）再数
      const text = readClean(file, false).replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
      let depth = 0;
      let line = 1;
      let firstExtraClose = 0;
      for (const ch of text) {
        if (ch === "\n") line++;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth < 0 && firstExtraClose === 0) firstExtraClose = line;
        }
      }
      if (firstExtraClose !== 0) bad.push(`  ${relPath(file)}: 多了一个 \`}\`（第 ${firstExtraClose} 行）`);
      else if (depth !== 0) bad.push(`  ${relPath(file)}: 少 ${depth} 个 \`}\``);
    }
    assert.deepEqual(bad, [], `css 花括号不配平：\n${bad.join("\n")}`);
  });
});

describe("design-tokens —— 渲染层不许有裸 hex 颜色", () => {
  test("src/renderer/src 下 ts/tsx/css 没有未豁免的 hex 颜色字面量", () => {
    const hits = scanHex([...rendererCssFiles, ...rendererTsFiles]);
    if (hits.length > 0) {
      const lines = hits.map((h) => `  ${h.loc}: ${h.value}`);
      assert.fail(`发现裸 hex 颜色（不在 HEX_FILE_EXEMPTIONS 里）：\n${lines.join("\n")}`);
    }
  });
});

// 设计系统 readme「Iconography」：型号头像是唯一的位图例外，每个文件都要在 NOTICE 里登记来源
// （「No entry, no file」）。只看文件名是否出现在 NOTICE 的条目行里，不校验来源文字本身。
describe("型号头像：每个文件都在 model-avatars/NOTICE 里登记", () => {
  test("目录里的 png / svg 全部有条目", () => {
    const dir = join(REPO_ROOT, "design-system/assets/model-avatars");
    const notice = readFileSync(join(dir, "NOTICE"), "utf8");
    const listed = new Set(
      notice
        .split("\n")
        .filter((line) => /^[a-z0-9.-]+\.(png|svg)/.test(line))
        .flatMap((line) => (line.split(" — ")[0] ?? "").split(" / ").map((name) => name.trim())),
    );
    const files = readdirSync(dir).filter((name) => [".png", ".svg"].includes(extname(name)));
    assert.ok(files.length > 0, "没找到头像文件");
    const missing = files.filter((name) => !listed.has(name));
    assert.deepEqual(missing, [], `这些头像没有在 NOTICE 里登记：${missing.join(", ")}`);
  });
});

// ---------------------------------------------------------------------------
// 放线：间距走刻度、z 轴走层
// ---------------------------------------------------------------------------

/**
 * 间距（padding / margin / gap 一族）只取 `--space-*`：4px 刻度 + 2 / 6 / 10 三个半档
 * （`tokens/spacing.css`）。2026-10-29 机械迁移了 374 处等值裸 px，像素一处没变。
 *
 * - **刻度上的值不许裸写**：`8px` 就写 `var(--space-2)`，直接报错。
 * - **刻度外的值（3 / 5 / 7 / 9 / 11px…）按文件数着、只许减不许加**：它们是「没站齐」的
 *   来源，但改一个就动一处像素，要逐处对着截图收——不能在迁移里顺手改。修掉几处就把
 *   下表对应的数改小（改小也会让本测试失败，提醒你把账记上）；新文件不许出现。
 * - `0` / `1px` 不算：1px 是发丝补偿（让出边框那一像素）。
 * - 只查 css；ts/tsx 里 inline style 的间距暂不在这条检查里。
 */
const SPACE_DECL_RE =
  /(?<![-\w])((?:padding|margin|scroll-padding|scroll-margin)(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|gap|row-gap|column-gap)\s*:\s*([^;{}\n]*)/g;
const SPACE_PX_RE = /(?<![\w.-])-?(\d+(?:\.\d+)?)px\b/g;
const ON_SCALE_PX = new Set(["2", "4", "6", "8", "10", "12", "16", "20", "24", "32"]);
const OFF_SCALE_SPACING_BUDGET = new Map<string, number>([
  ["src/renderer/src/browser-toolbar/browser-toolbar.css", 1],
  ["src/renderer/src/features/context/context-panel.css", 2], // #375 合入时带来，未收
  ["src/renderer/src/features/memory/memory.css", 1], // #374 合入时带来，未收
  ["src/renderer/src/features/plugins/plugins.css", 6], // 插件页与面板（#416–#418），体验合并包里记账，合 main 时随这几个 PR 收
  ["src/renderer/src/features/settings/card-wall.css", 2], // 从 providers-view.css 搬出的卡片墙（#416），原值照搬
  ["src/renderer/src/features/review/excerpts-tab.css", 3],
  ["src/renderer/src/features/settings/info-tip.css", 1],
  ["src/renderer/src/features/settings/migration-view.css", 9],
  ["src/renderer/src/features/settings/price-chart.css", 7],
  ["src/renderer/src/features/settings/providers-view.css", 6],
  ["src/renderer/src/features/settings/settings-view.css", 5],
  ["src/renderer/src/features/settings/update-view.css", 1],
  ["src/renderer/src/shell/focus/focus.css", 8],
  ["src/renderer/src/shell/toolbar.css", 2],
  ["src/renderer/src/shell/usage.css", 7],
  ["src/renderer/src/styles.css", 31], // 能力面板删掉旧的 skill 行 tooltip（9px 11px / 3px）；MCP 卡片视图随能力面板删除（−4）；辅助对话旧标签行 .drawer-tab* 随页头上移胶囊删除（−2）
]);

describe("design-tokens —— 间距走刻度", () => {
  const onScale: string[] = [];
  const offScale = new Map<string, number>();
  for (const file of rendererCssFiles) {
    const rel = relPath(file);
    const lines = readClean(file, false).split("\n");
    lines.forEach((line, i) => {
      for (const decl of line.matchAll(SPACE_DECL_RE)) {
        for (const px of (decl[2] ?? "").matchAll(SPACE_PX_RE)) {
          const n = group1(px);
          if (n === "0" || n === "1") continue;
          if (ON_SCALE_PX.has(n)) onScale.push(`  ${rel}:${i + 1}: ${decl[0].trim()}`);
          else offScale.set(rel, (offScale.get(rel) ?? 0) + 1);
        }
      }
    });
  }

  test("刻度上的间距不裸写 px（用 var(--space-*)）", () => {
    assert.deepEqual(onScale, [], `以下间距写了刻度上的裸 px：\n${onScale.join("\n")}`);
  });

  test("刻度外的间距只减不增（按文件记账）", () => {
    const drift: string[] = [];
    for (const rel of new Set([...offScale.keys(), ...OFF_SCALE_SPACING_BUDGET.keys()])) {
      const now = offScale.get(rel) ?? 0;
      const budget = OFF_SCALE_SPACING_BUDGET.get(rel) ?? 0;
      if (now > budget) drift.push(`  ${rel}: ${now} 处，账上只有 ${budget}——新写的间距请取刻度`);
      if (now < budget) drift.push(`  ${rel}: 已降到 ${now} 处（账上 ${budget}），把 OFF_SCALE_SPACING_BUDGET 改小`);
    }
    assert.deepEqual(drift, [], `刻度外间距的账对不上：\n${drift.join("\n")}`);
  });
});

/**
 * z 轴只有四个全局层（`tokens/spacing.css` 的 `--z-*`）：10 及以上的 z-index 必须取层 token，
 * 组件内部的叠放（1–9）就地写整数。css 与 tsx 的 `zIndex` 都查。
 */
const CSS_Z_RE = /(?<![-\w])z-index\s*:\s*(-?\d+)/g;
const TS_Z_RE = /\bzIndex\s*:\s*(-?\d+)/g;

describe("design-tokens —— z 轴走层", () => {
  test("10 及以上的 z-index 取 --z-* 层，不写整数", () => {
    const hits: string[] = [];
    const scan = (files: string[], re: RegExp, isTs: boolean) => {
      for (const file of files) {
        const lines = readClean(file, isTs).split("\n");
        lines.forEach((line, i) => {
          for (const m of line.matchAll(re)) {
            if (Math.abs(Number(group1(m))) >= 10) hits.push(`  ${relPath(file)}:${i + 1}: ${m[0]}`);
          }
        });
      }
    };
    scan(rendererCssFiles, CSS_Z_RE, false);
    scan(rendererTsFiles, TS_Z_RE, true);
    assert.deepEqual(hits, [], `以下 z-index 自造了层级数字：\n${hits.join("\n")}`);
  });
});

describe("design-tokens —— 等宽字体栈带中文回退", () => {
  const css = readFileSync(join(TOKENS_DIR, "typography.css"), "utf8");
  const stack = /--font-family-mono:\s*([^;]+);/.exec(css)?.[1] ?? "";
  const families = stack.split(",").map((each) => each.trim().replace(/^"|"$/g, ""));

  test("拉丁等宽在前、CJK 回退在后、泛 monospace 殿后（Windows 汉字不再落到宋体）", () => {
    for (const latin of ["ui-monospace", "Menlo", "Consolas"]) assert.ok(families.includes(latin), `缺 ${latin}`);
    for (const cjk of ["PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei"]) assert.ok(families.includes(cjk), `缺 ${cjk}`);
    const firstCjk = Math.min(...["PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei"].map((each) => families.indexOf(each)));
    assert.ok(families.indexOf("Consolas") < firstCjk && families.indexOf("Menlo") < firstCjk, "CJK 回退必须在拉丁等宽之后");
    assert.equal(families.at(-1), "monospace");
  });
});

/**
 * 下划线只给内容里的超链接（设计系统 *Hover means clickable*）：动作画成控件，不画成带下划线的字。
 * 渲染层 css 里声明下划线的规则，选择器必须逐条登记在下表，登记即说明它画的是内容（Markdown 正文、
 * 文档、表格、PDF 里的东西）而不是界面上的动作；表里的条目在 css 里找不到了也报错，免得表烂掉。
 */
const UNDERLINE_ALLOWED: readonly { file: string; selector: string; reason: string }[] = [
  { file: "src/renderer/src/styles.css", selector: ".chat-md a:hover", reason: "对话 Markdown 正文里的超链接" },
  { file: "src/renderer/src/features/doc-panel/doc-panel.css", selector: ".dp-editor .cm-link", reason: "文档编辑器：正文里的 Markdown 链接" },
  { file: "src/renderer/src/features/doc-panel/doc-panel.css", selector: ".chat-md a.ofm-wikilink", reason: "对话 Markdown 正文里的双链" },
  { file: "src/renderer/src/features/doc-panel/doc-panel.css", selector: ".dp-editor .cm-wikilink", reason: "文档编辑器：正文里的双链" },
  { file: "src/renderer/src/features/doc-panel/slide.css", selector: ".dp-slide-link", reason: "幻灯片预览：页面正文里的 Markdown 链接" },
  { file: "src/renderer/src/styles.css", selector: ".docx-review-new", reason: "Word 审阅：文档里插入的字，按修订记录的画法" },
  { file: "src/renderer/src/styles.css", selector: '.xlsx-table td[data-formula="true"] .xlsx-cell-text', reason: "表格：格子里的值来自公式（虚线底），画在表格内容上" },
  { file: "src/renderer/src/styles.css", selector: '.pdf-find-mark[data-tone="green"]', reason: "PDF 对比：新版里加上的字（删掉的字是删除线）" },
];

const UNDERLINE_DECL_RE = /(?<![-\w])text-decoration(?:-line)?\s*:\s*[^;{}]*\bunderline\b/;

function underlineRules(): { file: string; selector: string; line: number }[] {
  const out: { file: string; selector: string; line: number }[] = [];
  for (const file of rendererCssFiles) {
    const text = readClean(file, false);
    for (const rule of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!UNDERLINE_DECL_RE.test(rule[2] ?? "")) continue;
      const head = rule[1] ?? "";
      const line = text.slice(0, (rule.index ?? 0) + head.length - head.trimStart().length).split("\n").length;
      for (const selector of head.split(",").map((each) => each.replace(/\s+/g, " ").trim())) {
        if (selector !== "") out.push({ file: relPath(file), selector, line });
      }
    }
  }
  return out;
}

describe("css —— 下划线只给内容里的超链接", () => {
  const found = underlineRules();
  const allowed = (file: string, selector: string): boolean =>
    UNDERLINE_ALLOWED.some((entry) => entry.file === file && entry.selector === selector);

  test("渲染层 css 的下划线都画在登记过的内容上（动作是按钮，不是带下划线的字）", () => {
    const bad = found.filter((rule) => !allowed(rule.file, rule.selector)).map((rule) => `  ${rule.file}:${rule.line}: ${rule.selector}`);
    assert.deepEqual(bad, [], `以下规则给界面元素画了下划线——动作改成按钮（.quiet-control / .notice-exit / .btn-accent），内容里的链接才登记进 UNDERLINE_ALLOWED：\n${bad.join("\n")}`);
  });

  for (const entry of UNDERLINE_ALLOWED) {
    test(`登记的下划线仍在：${entry.reason}（${entry.selector}）`, () => {
      assert.ok(
        found.some((rule) => rule.file === entry.file && rule.selector === entry.selector),
        `${entry.file} 里已经没有给 ${entry.selector} 画下划线的规则，把它从 UNDERLINE_ALLOWED 里删掉`,
      );
    });
  }
});

const TS_UNDERLINE_RE = /\btextDecoration(?:Line)?\s*:\s*["'`]([^"'`]*\bunderline\b[^"'`]*)["'`]/g;

const TS_UNDERLINE_ALLOWED: readonly { file: string; value: string; reason: string }[] = [
  { file: "src/renderer/src/features/files/latex-editor.ts", value: "underline wavy var(--color-danger)", reason: "LaTeX 编辑器：正文里编译错误的波浪线" },
  { file: "src/renderer/src/features/files/latex-editor.ts", value: "underline wavy var(--color-warning)", reason: "LaTeX 编辑器：正文里编译警告的波浪线" },
];

describe("tsx —— 组件的内联样式也不画下划线", () => {
  const found = rendererTsFiles
    .filter((file) => !file.includes(".test."))
    .flatMap((file) => [...readClean(file, true).matchAll(TS_UNDERLINE_RE)].map((m) => ({ file: relPath(file), value: m[1] ?? "" })));

  test("渲染层组件的内联下划线都画在登记过的内容上（动作是按钮）", () => {
    const bad = found
      .filter((hit) => !TS_UNDERLINE_ALLOWED.some((entry) => entry.file === hit.file && entry.value === hit.value))
      .map((hit) => `  ${hit.file}: ${hit.value}`);
    assert.deepEqual(bad, [], `以下组件给界面元素画了下划线：\n${bad.join("\n")}`);
  });

  for (const entry of TS_UNDERLINE_ALLOWED) {
    test(`登记的内联下划线仍在：${entry.reason}`, () => {
      assert.ok(found.some((hit) => hit.file === entry.file && hit.value === entry.value), `${entry.file} 里已经没有 ${entry.value}，把它从 TS_UNDERLINE_ALLOWED 里删掉`);
    });
  }
});

type CssRule = { file: string; selectors: string[]; decls: Map<string, string> };

function cssRules(): CssRule[] {
  const out: CssRule[] = [];
  for (const file of rendererCssFiles) {
    const text = readClean(file, false);
    for (const rule of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const head = (rule[1] ?? "").trim();
      if (head.startsWith("@")) continue;
      const decls = new Map<string, string>();
      for (const part of (rule[2] ?? "").split(";")) {
        const colon = part.indexOf(":");
        if (colon <= 0) continue;
        decls.set(part.slice(0, colon).trim(), part.slice(colon + 1).replace(/\s+/g, " ").trim());
      }
      const selectors = head.split(",").map((each) => each.replace(/\s+/g, " ").trim()).filter((each) => each !== "");
      out.push({ file: relPath(file), selectors, decls });
    }
  }
  return out;
}

/** 选择器拆成复合选择器（按后代 / 子 / 兄弟组合符切，括号里的不切） */
function compounds(selector: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of selector) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (depth === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      if (current !== "") out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current !== "") out.push(current);
  return out;
}

function hasClass(compound: string, cls: string): boolean {
  return new RegExp(`\\.${cls}(?![\\w-])`).test(compound.replace(/:(?:not|has|is|where)\([^)]*\)/g, ""));
}

describe("css —— 出口按钮（.notice-exit）是真按钮", () => {
  const rules = cssRules();
  const only = (selector: string): Map<string, string> => {
    const hit = rules.filter((rule) => rule.file === "src/renderer/src/styles.css" && rule.selectors.length === 1 && rule.selectors[0] === selector);
    assert.equal(hit.length, 1, `styles.css 里应当恰好有一条 ${selector}`);
    return hit[0]?.decls ?? new Map();
  };

  test("最小一档控件高、sm 正文字重、主墨、分段控件那圈发丝，不下划线、不靠字重", () => {
    const decls = only(".notice-exit");
    assert.equal(decls.get("height"), "var(--control-height-xs)");
    assert.equal(decls.get("font-size"), "var(--font-size-sm)");
    assert.equal(decls.get("color"), "var(--color-text-primary)");
    assert.equal(decls.get("box-shadow"), "inset 0 0 0 1px var(--color-border-subtle)");
    assert.equal(decls.get("font-weight"), "var(--weight-regular)", "字重同周围的 sm 正文：一页至多四种字样，出口靠框与墨认出");
    assert.ok(!/underline/.test(decls.get("text-decoration") ?? ""), "出口不画下划线");
  });

  test("上下负外边距把 24 高收进 sm 的行盒：有没有出口，提示行一样高", () => {
    assert.equal(only(".notice-exit").get("margin-block"), "calc((var(--font-size-sm) * var(--line-height-ui) - var(--control-height-xs)) / 2)");
  });

  test("悬停铺常规 hover 底", () => {
    assert.equal(only(".notice-exit:hover").get("background"), "var(--option-hover-bg)");
  });

  test("互联「在等对方」那行的出口取句子的次级墨，禁用时仍走禁用的淡墨", () => {
    const hit = rules.filter((rule) => rule.file === "src/renderer/src/features/remote/join.css" && rule.selectors.includes(".join-waiting > .notice-exit:not(:disabled)"));
    assert.equal(hit.length, 1, "join.css 里应当有一条 .join-waiting > .notice-exit:not(:disabled)");
    assert.equal(hit[0]?.decls.get("color"), "inherit");
    const careless = rules
      .filter((rule) => rule.selectors.some((selector) => selector.startsWith(".join-waiting") && hasClass(compounds(selector).at(-1) ?? "", "notice-exit") && !selector.includes(":not(:disabled)")))
      .filter((rule) => rule.decls.has("color"));
    assert.deepEqual(careless.map((rule) => rule.selectors.join(", ")), [], "改出口墨色的规则盖住了禁用态");
  });

  test("没有哪处把出口的字重改掉", () => {
    const bad = rules
      .filter((rule) => rule.selectors.some((selector) => hasClass(compounds(selector).at(-1) ?? "", "notice-exit")))
      .filter((rule) => rule.decls.has("font-weight") && rule.decls.get("font-weight") !== "var(--weight-regular)")
      .map((rule) => `${rule.file}: ${rule.selectors.join(", ")}`);
    assert.deepEqual(bad, []);
  });
});

/**
 * 悬停只给点了会有反应的东西（设计系统 *Hover means clickable*）。下表的行本身不可点：
 * 行上不许有悬停态（带 :has(…) 的复合选择器是「只在行里有可点主体时」，不算），
 * 行里的动作键静止时就看得见（不 opacity: 0 / display: none / visibility: hidden / pointer-events: none）。
 */
const NOT_CLICKABLE_ROWS: readonly { row: string; actions?: string; reason: string }[] = [
  { row: "ctx-row", reason: "上下文面板的一条：读过的东西，只看不点" },
  { row: "bell-card-row", actions: "bell-card-actions", reason: "铃铛清单的一行：只有行尾的打开 / 辅助对话能点" },
  { row: "xlsx-pending-item", actions: "xlsx-pending-remove", reason: "表格待写入的一条：只有撤回键能点" },
  { row: "pv-mitem", actions: "pv-acts", reason: "服务商的型号行：只有测试 / 移除能点" },
  { row: "board-result", actions: "board-open", reason: "看板：卡面不可点，只有右上角的打开键" },
  { row: "embed-block", actions: "embed-actions", reason: "对话里的内嵌网页：块本身不可点，只有角上的键" },
  { row: "latex-problem", reason: "LaTeX 问题行：没有可跳转的位置时整行不可点" },
];

const HIDDEN_AT_REST: readonly [string, RegExp][] = [
  ["opacity", /^0(\.0+)?$/],
  ["display", /^none$/],
  ["visibility", /^hidden$/],
  ["pointer-events", /^none$/],
];

/** 只有在行里有可点主体（或这一行没有）时才成立的规则：这几条在，不可点的那一种行才是「键常驻、无悬停」 */
const AT_REST_RULES: readonly { selector: string; prop: string; value: string; reason: string }[] = [
  { selector: ".material-quote-row:not(:has(.material-quote-jump)) .material-quote-actions", prop: "opacity", value: "1", reason: "引用卡：跳不回原文的那条，移除键常驻" },
  { selector: ".panel-group-head:has(> span.panel-group-toggle) > .panel-group-acts", prop: "opacity", value: "1", reason: "右栏组头：收不起来的组，行尾动作常驻" },
  { selector: ".excerpts-row:has(> .excerpts-text:disabled) .excerpts-acts", prop: "opacity", value: "1", reason: "摘录：原会话已删的那条，删除键常驻" },
  { selector: ".node-header:not(:has(> .fold-header-btn)) .node-act", prop: "display", value: "inline-flex", reason: "侧栏节标题：收不起来的节，「+」常驻" },
];

describe("css —— 悬停只给点了会有反应的东西", () => {
  const rules = cssRules();

  for (const entry of NOT_CLICKABLE_ROWS) {
    test(`不可点的行没有悬停态：${entry.reason}（.${entry.row}）`, () => {
      const bad = rules.flatMap((rule) =>
        rule.selectors
          .filter((selector) => compounds(selector).some((each) => hasClass(each, entry.row) && each.includes(":hover") && !each.includes(":has(")))
          .map((selector) => `${rule.file}: ${selector}`),
      );
      assert.deepEqual(bad, []);
    });
    const actions = entry.actions;
    if (actions === undefined) continue;
    test(`不可点的行里，动作键静止时就看得见：${entry.reason}（.${actions}）`, () => {
      const bad = rules.flatMap((rule) =>
        rule.selectors
          .filter((selector) => hasClass(compounds(selector).at(-1) ?? "", actions) && !/:(hover|focus)/.test(selector))
          .flatMap((selector) =>
            HIDDEN_AT_REST.filter(([prop, value]) => value.test(rule.decls.get(prop) ?? "")).map(([prop]) => `${rule.file}: ${selector} { ${prop} }`),
          ),
      );
      assert.deepEqual(bad, []);
    });
  }

  for (const entry of AT_REST_RULES) {
    test(`${entry.reason}`, () => {
      const hit = rules.some((rule) => rule.selectors.includes(entry.selector) && rule.decls.get(entry.prop) === entry.value);
      assert.ok(hit, `找不到 ${entry.selector} { ${entry.prop}: ${entry.value} }`);
    });
  }
});
