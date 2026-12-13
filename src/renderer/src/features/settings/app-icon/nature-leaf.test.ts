import { deepStrictEqual, equal, notDeepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_HORIZON_CONFIG,
  effectiveTargetX,
  horizonCapOf,
  horizonGeometry,
  horizonSubjectChange,
  normalizeHorizonConfig,
} from "./horizon.ts";
import {
  natureLeafContains,
  natureLeafOutline,
  natureLeafShadeAt,
  natureLeafVeins,
  natureSpiralArcs,
  natureSpiralFocus,
  arcLeafContains,
  arcLeafOutline,
  arcLeafVeins,
  natureArcFocus,
  type NatureLeafParams,
} from "./nature-leaf.ts";

const base: NatureLeafParams = { layout: "whole", angle: 25, width: 1, teeth: 2, veins: 2, shade: 0.85, cap: 0.33, mode: "front" };

describe("natureLeaf 叶形与透光", () => {
  it("叶尖与叶基收拢，长椭圆轮廓随叶宽 / 大齿真实变化", () => {
    const outline = natureLeafOutline(base);
    equal(outline.left.length, outline.right.length);
    const tip = outline.left[outline.left.length - 1];
    const root = outline.left[0];
    ok(tip !== undefined && root !== undefined);
    if (tip && root) {
      equal(natureLeafContains(tip[0], tip[1], base), false);
      equal(natureLeafContains(root[0], root[1], base), false);
    }
    const centerY = 0.85 - 1.7 * 0.5;
    equal(natureLeafContains(0, centerY, base), true);
    notDeepStrictEqual(natureLeafOutline(base), natureLeafOutline({ ...base, width: 1.25 }));
    notDeepStrictEqual(natureLeafOutline(base), natureLeafOutline({ ...base, teeth: 3 }));
  });

  it("front 透光写真的 alpha 随位置变化，back 干净矢量为实色", () => {
    const front = natureLeafShadeAt(0, 0, base);
    const back = natureLeafShadeAt(0, 0, { ...base, mode: "back" });
    ok(front.alpha < 1);
    equal(back.alpha, 1);
    notDeepStrictEqual(front, back);
  });

  it("叶脉分支按模式启停，最多 1 主脉＋2 二级分支", () => {
    equal(natureLeafVeins(base).branches.length, 1);
    equal(natureLeafVeins({ ...base, mode: "back" }).branches.length, 0);
    equal(natureLeafVeins({ ...base, mode: "branches" }).branches.length, 2);
    equal(natureLeafVeins({ ...base, veins: 0 }).branches.length, 0);
  });
});

describe("叶片＋spiral 组合", () => {
  it("旋臂焦点跟叶尖，曲线非闭合，星点稀疏且无中心亮核", () => {
    const near = natureSpiralFocus([0.5, 0.7]);
    const far = natureSpiralFocus([0.7, 0.4]);
    notDeepStrictEqual(near, far);
    const arcs = natureSpiralArcs({ scale: 1, density: 0.7 });
    equal(arcs.paths.length, 2);
    for (const path of arcs.paths) {
      notDeepStrictEqual(path[0], path[path.length - 1]);
    }
    equal(arcs.points.length, 15);
    equal(natureSpiralArcs({ scale: 1, density: 0 }).points.length, 8);
    equal(natureSpiralArcs({ scale: 1, density: 2 }).points.length, 28);
  });

  it("subject 三档与叶片参数归一化，切回白球保留原实验眼", () => {
    const leaf = normalizeHorizonConfig({ ...DEFAULT_HORIZON_CONFIG, subject: "leafSpiral", leafAngle: 99, leafWidth: -1, leafTeeth: 9, leafVeins: -2, spiralScale: 8, spiralDensity: -1 });
    equal(leaf.subject, "leafSpiral");
    equal(leaf.leafAngle, 40);
    equal(leaf.leafWidth, 0.75);
    equal(leaf.leafTeeth, 3);
    equal(leaf.leafVeins, 0);
    equal(leaf.spiralScale, 1.35);
    equal(leaf.spiralDensity, 0);
    equal(leaf.eye, DEFAULT_HORIZON_CONFIG.eye);
    equal(normalizeHorizonConfig({ ...leaf, cap: 0.5 }).cap, 0.45);
    const planet = normalizeHorizonConfig({ ...leaf, subject: "planet", eye: "crescentGaze", cap: 0.5 });
    equal(planet.subject, "planet");
    equal(planet.eye, "crescentGaze");
    equal(planet.cap, 0.36);
    equal(effectiveTargetX({ ...leaf, sky: "natural", targetX: 0.16 }), 0);
  });
});

describe("主体切换的有效 cap", () => {
  it("leafSpiral 0.45 切 planet 当次变 0.36，叶片允许再调 0.45，眼神与星空不丢", () => {
    const start = normalizeHorizonConfig({ ...DEFAULT_HORIZON_CONFIG, subject: "leafSpiral", cap: 0.45, eye: "crescentGaze", sky: "dipper" });
    const planet = horizonSubjectChange(start, "planet");
    equal(planet.cap, 0.36);
    equal(planet.eye, "crescentGaze");
    equal(planet.sky, "dipper");
    equal(horizonCapOf(planet), 0.36);
    const leaf = horizonSubjectChange(planet, "natureLeaf");
    equal(leaf.cap, 0.36);
    const expanded = horizonSubjectChange({ ...leaf, cap: 0.45 }, "natureLeaf");
    equal(expanded.cap, 0.45);
    equal(leaf.eye, "crescentGaze");
    equal(leaf.sky, "dipper");
    equal(horizonCapOf(expanded), 0.45);
    equal(horizonGeometry(horizonCapOf(expanded), expanded.subject).cy, 1 + 670 / 824 - 0.45);
    equal(horizonGeometry(horizonCapOf(planet), planet.subject).cy, 1 + 670 / 824 - 0.36);
  });
});

describe("巨大叶面局部弧 leafLayout=arc", () => {
  it("leafLayout 归一化且与 whole 正交，arc 轮廓有长弧与连续中轴", () => {
    const whole = normalizeHorizonConfig({ ...DEFAULT_HORIZON_CONFIG, leafLayout: "whole" });
    equal(whole.leafLayout, "whole");
    equal(normalizeHorizonConfig({ ...whole, leafLayout: "arc" }).leafLayout, "arc");
    equal(normalizeHorizonConfig({ ...whole, leafLayout: "not-a-layout" }).leafLayout, DEFAULT_HORIZON_CONFIG.leafLayout);
    const arc = arcLeafOutline({ ...base, layout: "arc", cap: 0.4 });
    equal(arc.left.length, arc.right.length);
    equal(arc.midrib.length, 97);
    equal(arcLeafContains(0.5, 0.7, { ...base, layout: "arc", cap: 0.4 }), true);
    equal(arcLeafContains(4, 4, { ...base, layout: "arc", cap: 0.4 }), false);
    equal(arcLeafContains(1.4, 0.5, { ...base, layout: "arc", cap: 0.4 }), false);
    equal(arcLeafVeins({ ...base, layout: "arc", mode: "front" }).branches.length, 2);
  });

  it("arc 焦点只由可见中轴决定，whole 叶尖路径不变", () => {
    const arc = natureArcFocus({ ...base, layout: "arc", cap: 0.4 });
    const whole = natureSpiralFocus([0.6, 0.7]);
    notDeepStrictEqual(arc, whole);
    equal(arcLeafVeins({ ...base, layout: "arc", mode: "branches" }).branches.length, 2);
    equal(arcLeafVeins({ ...base, layout: "arc", mode: "back" }).branches.length, 0);
    equal(natureLeafOutline(base).left.length, 97);
  });
});
