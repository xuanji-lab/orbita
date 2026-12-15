import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import { APP_ICON_EYE_STYLES } from "../../../../../shared/app-icon.ts";
import { contrastInk, eyePalette, eyeShapes, STAMPS32 } from "./eyes.ts";
import { DARK_INK, GLOW_AMBER, GLOW_WARM, LIGHT_INK, PURE_WHITE, STAR_GOLD, hexToRgb, rgbToHex } from "./graphics.ts";

describe("眼睛颜色按星球亮度自动选", () => {
  it("浅星（眼睛一带亮度 > 0.56）配深眼，深星配浅眼", () => {
    equal(eyePalette(0.9, "dots", null).ink, DARK_INK);
    equal(eyePalette(0.57, "capsule", null).ink, DARK_INK);
    equal(eyePalette(0.56, "capsule", null).ink, LIGHT_INK);
    equal(eyePalette(0.1, "smile", null).ink, LIGHT_INK);
  });

  it("深星上的星星眼换暖金；浅星上仍是深色", () => {
    equal(eyePalette(0.2, "star", null).ink, STAR_GOLD);
    equal(eyePalette(0.9, "star", null).ink, DARK_INK);
  });

  it("发光眼：浅星琥珀芯 + 深色描边、不画光晕；深星暖白芯", () => {
    const light = eyePalette(0.8, "glow", null);
    equal(light.glow, GLOW_AMBER);
    ok(light.outline);
    const dark = eyePalette(0.3, "glow", null);
    equal(dark.glow, GLOW_WARM);
    ok(!dark.outline);
  });

  it("高光圆眼 / 单只大眼：中等亮度以上就用深墨 + 白高光（高光要看得见），很暗的星才用浅墨", () => {
    deepStrictEqual([eyePalette(0.3, "shiny", null).ink, eyePalette(0.3, "shiny", null).hi], [DARK_INK, PURE_WHITE]);
    equal(eyePalette(0.3, "cyclops", null).ink, DARK_INK);
    equal(eyePalette(0.1, "cyclops", null).ink, LIGHT_INK);
  });

  it("自定义颜色压过自动：主色 / 芯 / 光晕都用它，高光取反差", () => {
    const gold = hexToRgb(rgbToHex([255, 214, 102]));
    ok(gold !== null);
    const pal = eyePalette(0.9, "shiny", gold);
    deepStrictEqual([pal.ink, pal.glow, pal.halo, pal.hi], [gold, gold, gold, DARK_INK]);
    equal(eyePalette(0.9, "shiny", DARK_INK).hi, PURE_WHITE);
  });

  it("描边反差色：深主色描浅，浅主色描深", () => {
    equal(contrastInk(DARK_INK), LIGHT_INK);
    equal(contrastInk(LIGHT_INK), DARK_INK);
  });
});

describe("眼睛形状", () => {
  it("无眼没有形状；其余九种都有，且都有 32 px 点阵", () => {
    deepStrictEqual(eyeShapes("none", 1), []);
    for (const style of APP_ICON_EYE_STYLES) {
      if (style === "none") continue;
      ok(eyeShapes(style, 1).length > 0, style);
      ok(STAMPS32[style].length > 0, style);
    }
  });

  it("大小倍数等比放大", () => {
    const [small] = eyeShapes("dots", 1);
    const [big] = eyeShapes("dots", 1.5);
    ok(small?.kind === "ell" && big?.kind === "ell");
    if (small?.kind === "ell" && big?.kind === "ell") equal(Math.round((big.rx / small.rx) * 100) / 100, 1.5);
  });
});

describe("颜色换算", () => {
  it("hex ↔ RGB 来回一致，不合格的 hex 回 null", () => {
    const hex = rgbToHex([255, 214, 102]);
    equal(hex, `#${"ffd666"}`);
    deepStrictEqual(hexToRgb(hex.toUpperCase()), [255, 214, 102]);
    equal(hexToRgb(hex.slice(1)), null);
  });
});
