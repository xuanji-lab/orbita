import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  APP_ICON_EYE_SIZE,
  APP_ICON_OUTER_SIZES,
  APP_ICON_OUTERS,
  APP_ICON_SIZE_MIN,
  DEFAULT_APP_ICON_DESIGN,
  appIconChannels,
  appIconSurfaceKey,
  clampPlanetSize,
  isAppIconEyeColor,
  parseAppIconDesign,
  planetSizeOf,
} from "./app-icon.ts";

describe("星球大小按外圈夹", () => {
  it("三种外圈的默认值都落在自己的区间里，且上限依次放宽（环 < 冕 < 无）", () => {
    for (const outer of APP_ICON_OUTERS) {
      const spec = APP_ICON_OUTER_SIZES[outer];
      ok(spec.default >= APP_ICON_SIZE_MIN && spec.default <= spec.max, outer);
    }
    ok(APP_ICON_OUTER_SIZES.ring.max < APP_ICON_OUTER_SIZES.corona.max);
    ok(APP_ICON_OUTER_SIZES.corona.max < APP_ICON_OUTER_SIZES.none.max);
    deepStrictEqual(
      APP_ICON_OUTERS.map((outer) => APP_ICON_OUTER_SIZES[outer].default),
      [0.47, 0.6, 0.75],
    );
    equal(APP_ICON_OUTER_SIZES.none.max, 0.85);
  });

  it("超上限夹到该外圈上限（星环不许变游泳圈），低于下限夹到 0.35，区间内原样", () => {
    equal(clampPlanetSize("ring", 0.8), APP_ICON_OUTER_SIZES.ring.max);
    equal(clampPlanetSize("corona", 0.8), APP_ICON_OUTER_SIZES.corona.max);
    equal(clampPlanetSize("none", 0.9), 0.85);
    equal(clampPlanetSize("none", 0.8), 0.8);
    equal(clampPlanetSize("ring", 0.1), APP_ICON_SIZE_MIN);
    equal(clampPlanetSize("ring", 0.5), 0.5);
  });

  it("非有限数回该外圈的默认值", () => {
    equal(clampPlanetSize("corona", Number.NaN), 0.6);
    equal(clampPlanetSize("none", Number.POSITIVE_INFINITY), 0.75);
  });

  it("planetSizeOf：按外圈分别记住；没拖过的外圈用默认；记住的值也夹", () => {
    const sizes = { ring: 0.4, none: 0.82 };
    equal(planetSizeOf({ outer: "ring", sizes }), 0.4);
    equal(planetSizeOf({ outer: "none", sizes }), 0.82);
    equal(planetSizeOf({ outer: "corona", sizes }), 0.6);
    equal(planetSizeOf({ outer: "ring", sizes: { ring: 0.7 } }), APP_ICON_OUTER_SIZES.ring.max);
  });
});

describe("parseAppIconDesign", () => {
  it("完整合法的设计稿原样留下（三种星球来源）", () => {
    for (const planet of [
      { kind: "builtin", id: "gas" },
      { kind: "agent", workspaceId: "ws-1" },
      { kind: "upload", mode: "texture" },
    ] as const) {
      const design = { planet, outer: "corona", sizes: { corona: 0.55, none: 0.8 }, eye: "glow", eyeColor: "#ffcc33", eyeSize: 1.2 };
      deepStrictEqual(parseAppIconDesign(design), design);
    }
  });

  it("不是对象（含 #498 分支留下的字符串款式 id）= 没应用过", () => {
    for (const raw of ["basic-ink", "stone-feicui", 3, null, undefined, [DEFAULT_APP_ICON_DESIGN]]) {
      equal(parseAppIconDesign(raw), undefined);
    }
  });

  it("逐项宽容：坏掉的一项回默认，不让整枚图标作废", () => {
    const parsed = parseAppIconDesign({
      planet: { kind: "builtin", id: "pluto" },
      outer: "halo",
      sizes: { ring: 0.9, corona: "big", moon: 0.5, none: 0.1 },
      eye: "laser",
      eyeColor: "red",
      eyeSize: 9,
    });
    deepStrictEqual(parsed, {
      planet: DEFAULT_APP_ICON_DESIGN.planet,
      outer: "ring",
      sizes: { ring: APP_ICON_OUTER_SIZES.ring.max, none: APP_ICON_SIZE_MIN },
      eye: "star",
      eyeColor: "auto",
      eyeSize: APP_ICON_EYE_SIZE.max,
    });
  });

  it("空对象 = 默认设计稿；空白 workspaceId、不认识的上传模式回默认星球", () => {
    deepStrictEqual(parseAppIconDesign({}), DEFAULT_APP_ICON_DESIGN);
    deepStrictEqual(parseAppIconDesign({ planet: { kind: "agent", workspaceId: "  " } })?.planet, DEFAULT_APP_ICON_DESIGN.planet);
    deepStrictEqual(parseAppIconDesign({ planet: { kind: "upload", mode: "cube" } })?.planet, DEFAULT_APP_ICON_DESIGN.planet);
  });

  it("眼睛颜色只认 auto 与 #rrggbb", () => {
    ok(isAppIconEyeColor("auto"));
    ok(isAppIconEyeColor("#A1b2C3"));
    for (const bad of ["#abc", "rgb(0,0,0)", "#1234567", "", 0xffffff]) ok(!isAppIconEyeColor(bad), String(bad));
  });
});

describe("地表指纹", () => {
  it("同一张图同一个指纹；换一张（哪怕只差一个字）就变；格式能过 parse", () => {
    const a = "data:image/png;base64,AAAA";
    equal(appIconSurfaceKey(a), appIconSurfaceKey(`${a}`));
    ok(appIconSurfaceKey(a) !== appIconSurfaceKey("data:image/png;base64,AAAB"));
    const key = appIconSurfaceKey(a);
    deepStrictEqual(parseAppIconDesign({ planet: { kind: "agent", workspaceId: "w", surfaceKey: key } })?.planet, { kind: "agent", workspaceId: "w", surfaceKey: key });
  });

  it("不合格式的指纹丢掉（当作还没按地表应用过），星球来源本身留下", () => {
    deepStrictEqual(parseAppIconDesign({ planet: { kind: "agent", workspaceId: "w", surfaceKey: "x".repeat(500) } })?.planet, { kind: "agent", workspaceId: "w" });
  });
});

describe("通道", () => {
  it("四条通道都在 app-icon: 名字空间下，互不重复", () => {
    const values = Object.values(appIconChannels);
    equal(new Set(values).size, values.length);
    for (const value of values) ok(value.startsWith("app-icon:"), value);
  });
});
