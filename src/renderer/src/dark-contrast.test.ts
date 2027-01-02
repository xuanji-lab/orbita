/**
 * 暗色两档的对比度守卫。
 *
 * 起因（2026-09-27）：用户点名黑色档里「回答结束后的折叠统计小字」看不清——
 * tertiary #6e6e6e 压在井 #141414 上只有 ~3.5:1，还落在 11px 的 xs 字号上。
 * 这类「调主题值时顺手把对比度调塌」的回归光靠眼睛兜不住，用 WCAG 对比度
 * 公式把底线钉进测试：井上的 tertiary ≥ 4.5（小字可读）、secondary ≥ 7、
 * 正文 ≥ 10，且三档文字的明度次序不许被调平。
 *
 * 只读 tokens/colors.css 的暗色两块（graphite / black）；色值解析认 `#rrggbb`，
 * 遇 rgba / color-mix 的 token 直接跳过（暗档文字色全是实色 hex）。
 * **底取两个面：井（--color-bg-panel）与壳（--color-bg-app）。** 左栏标签、空态提示坐在壳上
 * （2026-09-30 实测：壳上只有 secondary），所以 secondary 两面都要过 7：玄的壳 #2b2b2b 变亮时
 * 它从 7.08 掉到 5.82，就是这条底线抓出来的，二级跟着抬到 #b8b8b8（壳上 7.14）。
 * 壳上暂时没有 tertiary，所以不按壳去查三级（玄的壳亮，真上壳只有 3.59，过不了 4.5；
 * 黛那边是 7.63）；往玄的左栏放三级微字前，先看这一面。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "../../shared/source-text.test-util.ts";

const TOKENS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "design-system",
  "tokens",
);

function themeBlock(theme: string): Map<string, string> {
  const css = readSource(join(TOKENS, "colors.css"));
  // 选择器是成对的（:root[data-theme] 与 [data-theme-preview] 共用一个块），
  // [^{]* 跨过逗号与第二个选择器再开块。浅色档没有 data-theme，是 `:root,\n[data-theme-preview="light"]`
  const match = css.match(
    theme === "light"
      ? /:root,\s*\[data-theme-preview="light"\][^{]*\{([\s\S]*?)\n\}/
      : new RegExp(`:root\\[data-theme="${theme}"\\][^{]*\\{([\\s\\S]*?)\\}`),
  );
  assert.ok(match !== null, `colors.css 里找不到 ${theme} 的 token 块`);
  const body = match[1] ?? "";
  const vars = new Map<string, string>();
  for (const m of body.matchAll(/(--[a-z-]+):\s*([^;]+);/g)) {
    const name = m[1];
    const value = m[2];
    if (name === undefined || value === undefined) continue;
    vars.set(name, value.trim());
  }
  return vars;
}

/** sRGB 相对亮度（WCAG）；入参 #rrggbb */
function luminance(hex: string): number {
  const lin = (i: number): number => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
}

function contrast(fg: string, bg: string): number {
  const hi = Math.max(luminance(fg), luminance(bg));
  const lo = Math.min(luminance(fg), luminance(bg));
  return (hi + 0.05) / (lo + 0.05);
}

const REQUIRED = [
  { token: "--color-text-tertiary", floor: 4.5, why: "xs 小字（折叠统计行）的底线" },
  { token: "--color-text-secondary", floor: 7, why: "副标与状态词要稳读" },
  { token: "--color-text-primary", floor: 10, why: "正文对比即阅读舒适" },
] as const;

describe("暗色两档的对比度底线（井 = --color-bg-panel）", () => {
  for (const theme of ["graphite", "black"] as const) {
    it(`${theme}：壳上的 secondary ≥ 7（左栏标签与空态提示坐在 --color-bg-app 上）`, () => {
      const vars = themeBlock(theme);
      const shell = vars.get("--color-bg-app");
      assert.ok(shell !== undefined && /^#[0-9a-f]{6}$/i.test(shell), `${theme} 的壳底必须是实色 hex`);
      const value = vars.get("--color-text-secondary");
      assert.ok(value !== undefined && /^#[0-9a-f]{6}$/i.test(value), `${theme} 的 --color-text-secondary 必须是实色 hex`);
      const ratio = contrast(value, shell);
      assert.ok(
        ratio >= 7,
        `${theme}：壳上的 secondary ${value} 压壳 ${shell} 只有 ${ratio.toFixed(2)}:1，低于 7（左栏的标签与空态提示就在这个面上）`,
      );
    });
    it(`${theme}：${REQUIRED.map((r) => `${r.token.slice("--color-text-".length)} ≥ ${r.floor}`).join("、")}`, () => {
      const vars = themeBlock(theme);
      const well = vars.get("--color-bg-panel");
      assert.ok(well !== undefined && /^#[0-9a-f]{6}$/i.test(well), `${theme} 的井底必须是实色 hex`);
      for (const { token, floor, why } of REQUIRED) {
        const value = vars.get(token);
        assert.ok(value !== undefined && /^#[0-9a-f]{6}$/i.test(value), `${theme} 的 ${token} 必须是实色 hex`);
        const ratio = contrast(value, well);
        assert.ok(
          ratio >= floor,
          `${theme}：${token} ${value} 压井 ${well} 只有 ${ratio.toFixed(2)}:1，低于 ${floor}（${why}）`,
        );
      }
    });

    it(`${theme}：三档文字的明度次序不被调平（primary > secondary > tertiary）`, () => {
      const vars = themeBlock(theme);
      const pick = (token: string): number => {
        const value = vars.get(token);
        assert.ok(value !== undefined);
        return luminance(value);
      };
      assert.ok(
        pick("--color-text-primary") > pick("--color-text-secondary") &&
          pick("--color-text-secondary") > pick("--color-text-tertiary"),
        `${theme} 的文字档位次序被调平了`,
      );
    });
  }
});

/**
 * 三级墨在它会落的每一种地上都过 4.5（2026-11-07 方向 N，三档含浅色）。
 *
 * 起因：旧三级墨在浅色白井上只有 3.20、在壳上 2.95，玄在卡面上 3.83，而它承载的恰恰是「等你」
 * 「改了几个文件」「时间」「说明」这类关键信息；上面那组测试只查了暗档的井与壳，浅色与卡面 /
 * muted 这两种地漏了。「地」= 井、壳、muted（成块的中性底：用户消息、行内代码、控件静止底）、
 * 聊天卡面（--color-chat-card-bg）。
 */
describe("三级墨在井 / 壳 / muted / 卡面上都 ≥ 4.5（浅 / 黛 / 玄）", () => {
  const GROUNDS = ["--color-bg-panel", "--color-bg-app", "--color-bg-muted", "--color-chat-card-bg"] as const;
  for (const theme of ["light", "graphite", "black"] as const) {
    it(`${theme}：--color-text-tertiary 在四种地上都 ≥ 4.5`, () => {
      const vars = themeBlock(theme);
      const ink = vars.get("--color-text-tertiary");
      assert.ok(ink !== undefined && /^#[0-9a-f]{6}$/i.test(ink), `${theme} 的三级墨必须是实色 hex`);
      for (const ground of GROUNDS) {
        const bg = vars.get(ground);
        assert.ok(bg !== undefined && /^#[0-9a-f]{6}$/i.test(bg), `${theme} 的 ${ground} 必须是实色 hex`);
        const ratio = contrast(ink, bg);
        assert.ok(ratio >= 4.5, `${theme}：三级墨 ${ink} 压 ${ground} ${bg} 只有 ${ratio.toFixed(2)}:1，低于 4.5`);
      }
    });
    it(`${theme}：secondary 在壳上 ≥ 7、primary 在井上 ≥ 10（浅色补上暗档已有的两条）`, () => {
      const vars = themeBlock(theme);
      const secondary = vars.get("--color-text-secondary");
      const primary = vars.get("--color-text-primary");
      const shell = vars.get("--color-bg-app");
      const well = vars.get("--color-bg-panel");
      assert.ok(secondary !== undefined && primary !== undefined && shell !== undefined && well !== undefined);
      assert.ok(contrast(secondary, shell) >= 7, `${theme}：壳上的 secondary ${secondary} 低于 7`);
      assert.ok(contrast(primary, well) >= 10, `${theme}：井上的 primary ${primary} 低于 10`);
    });
  }
});
