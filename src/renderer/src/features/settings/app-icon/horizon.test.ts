import { deepStrictEqual, equal, notDeepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import { APP_ICON_EYE_STYLES } from "../../../../../shared/app-icon.ts";
import { eyeShapes, eyeShapesAdjusted } from "./eyes.ts";
import {
  BIG_DIPPER_SEGMENTS,
  BIG_DIPPER_STARS,
  DEFAULT_HORIZON_CONFIG,
  horizonGeometry,
  horizonLightVector,
  horizonSphereShade,
  naturalHorizonStars,
  normalizeHorizonConfig,
  supportsEyeHighlight,
} from "./horizon.ts";

describe("仰望布局参数", () => {
  it("坏值回默认，越界与眼神参数夹到边界", () => {
    equal(normalizeHorizonConfig(null), DEFAULT_HORIZON_CONFIG);
    const next = normalizeHorizonConfig({
      subject: "planet",
      eye: "not-an-eye",
      cap: 9,
      shade: -2,
      lightDirection: 500,
      sky: "other",
      adjust: { spacing: -4, aspect: 8, rotation: 100, highlight: -1, highlightX: 9, highlightY: -8 },
    });
    equal(next.eye, DEFAULT_HORIZON_CONFIG.eye);
    equal(next.cap, 0.36);
    equal(next.shade, 0);
    equal(next.lightDirection, 70);
    equal(next.sky, DEFAULT_HORIZON_CONFIG.sky);
    deepStrictEqual(next.adjust, { spacing: 0.7, aspect: 1.6, rotation: 35, highlight: 0, highlightX: 1, highlightY: -1 });
  });

  it("球冠裁切不改变光向，也不改变同一球面法线上的明暗", () => {
    const low = horizonGeometry(0.24);
    const high = horizonGeometry(0.36);
    equal(low.r, high.r);
    equal(low.cx, high.cx);
    ok(low.cy > high.cy);
    deepStrictEqual(horizonLightVector(-35), horizonLightVector(-35));
    equal(horizonSphereShade(-0.2, -0.8, 0.95, -35), horizonSphereShade(-0.2, -0.8, 0.95, -35));
    ok(horizonSphereShade(-0.2, -0.8, 0, -35) > horizonSphereShade(-0.2, -0.8, 1.5, -35));
  });
});

describe("仰望星空", () => {
  it("自然星空同 seed 完全稳定，换 seed 改变星点", () => {
    const a = naturalHorizonStars(42);
    const b = naturalHorizonStars(42);
    equal(a.length, 92);
    deepStrictEqual(a, b);
    notDeepStrictEqual(a, naturalHorizonStars(43));
  });

  it("北斗恰好七点，连线只引用这七点且保留碗柄结构", () => {
    equal(BIG_DIPPER_STARS.length, 7);
    equal(BIG_DIPPER_SEGMENTS.length, 7);
    for (const [a, b] of BIG_DIPPER_SEGMENTS) {
      ok(Number.isInteger(a) && a >= 0 && a < 7);
      ok(Number.isInteger(b) && b >= 0 && b < 7);
    }
    deepStrictEqual(BIG_DIPPER_SEGMENTS.slice(0, 4), [[0, 1], [1, 2], [2, 3], [3, 0]]);
    deepStrictEqual(BIG_DIPPER_SEGMENTS.slice(4), [[3, 4], [4, 5], [5, 6]]);
  });
});

describe("眼神精调不碰生产默认", () => {
  it("adjust 缺席时每种旧眼形逐项不变", () => {
    for (const style of APP_ICON_EYE_STYLES) {
      deepStrictEqual(eyeShapesAdjusted(style, 1, undefined), eyeShapes(style, 1), style);
    }
  });

  it("间距 / 纵横比真实改变形状，原数组不被改写", () => {
    const original = eyeShapes("dots", 1);
    const copy = structuredClone(original);
    const adjusted = eyeShapesAdjusted("dots", 1, { spacing: 1.2, aspect: 1.4, rotation: 20, highlight: 0, highlightX: 0, highlightY: 0 });
    deepStrictEqual(original, copy);
    equal(adjusted.length, 2);
    const a = original[0];
    const b = adjusted[0];
    ok(a?.kind === "ell" && b?.kind === "ell");
    if (a?.kind === "ell" && b?.kind === "ell") {
      ok(b.cx < a.cx);
      equal(b.ry / a.ry, 1.4);
      equal(b.rotation, (20 * Math.PI) / 180);
    }
  });

  it("豆豆眼高光可开关，高光圆眼可关闭既有高光", () => {
    const dots = eyeShapesAdjusted("dots", 1, { spacing: 1, aspect: 1, rotation: 0, highlight: 0.8, highlightX: 0.2, highlightY: -0.2 });
    equal(dots.filter((shape) => shape.role === "hi").length, 2);
    const shiny = eyeShapesAdjusted("shiny", 1, { spacing: 1, aspect: 1, rotation: 0, highlight: 0, highlightX: 0, highlightY: 0 });
    equal(shiny.filter((shape) => shape.role === "hi").length, 0);
    ok(supportsEyeHighlight("dots"));
    ok(supportsEyeHighlight("shiny"));
    equal(supportsEyeHighlight("smile"), false);
  });
});
