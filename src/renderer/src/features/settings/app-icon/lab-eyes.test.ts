import { deepStrictEqual, equal, notDeepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_HORIZON_CONFIG,
  effectiveTargetX,
  experimentalParamsOf,
  naturalHorizonStars,
  normalizeHorizonConfig,
} from "./horizon.ts";
import {
  experimentalEyeGeometry,
  experimentalPupilNeedsClip,
  experimentalPupilX,
} from "./lab-eyes.ts";

function config(raw: Record<string, unknown> = {}) {
  return normalizeHorizonConfig({ ...DEFAULT_HORIZON_CONFIG, subject: "planet", ...raw });
}

describe("v4 实验眼配置", () => {
  it("lab-only 眼型与新参数归一化，越界夹取", () => {
    const lid = config({ eye: "lidDot", pupilY: -9, lidArc: 8, lidThickness: -1, lidY: 9, socketOpen: -2, targetX: 4 });
    equal(lid.eye, "lidDot");
    equal(lid.pupilY, -0.35);
    equal(lid.lidArc, 0.32);
    equal(lid.lidThickness, 0.025);
    equal(lid.lidY, 0.65);
    equal(lid.socketOpen, 0.35);
    equal(lid.targetX, 0.16);
    equal(config({ eye: "crescentGaze" }).eye, "crescentGaze");
    equal(config({ pupilY: 9 }).pupilY, 0.15);
  });

  it("pupilY 独立于 cap / eyeY 与 highlightY，只改变相对瞳孔位置", () => {
    const base = config({ eye: "lidDot" });
    const moved = config({ eye: "lidDot", cap: 0.36, adjust: { ...base.adjust, highlightY: 1 } });
    deepStrictEqual(experimentalParamsOf(base), experimentalParamsOf(moved));
    const pupil = config({ eye: "lidDot", pupilY: 0.1 });
    notDeepStrictEqual(experimentalParamsOf(base), experimentalParamsOf(pupil));
    equal(experimentalParamsOf(pupil).pupilY, 0.1);
  });
});

describe("下眼睑托豆", () => {
  it("pupilY 移动瞳孔时，下眼睑坐标与厚度完全不动", () => {
    const params = experimentalParamsOf(config({ eye: "lidDot" }));
    const up = experimentalEyeGeometry("lidDot", { ...params, pupilY: -0.3 });
    const down = experimentalEyeGeometry("lidDot", { ...params, pupilY: 0.1 });
    notDeepStrictEqual(up.pupil, down.pupil);
    deepStrictEqual(up.lid, down.lid);
    equal(up.clip, undefined);
  });
});

describe("下月牙半眼眶", () => {
  it("只有下方局部眼白，极端 pupilY 越界时由 ellipse clip 裁切", () => {
    const params = experimentalParamsOf(config({ eye: "crescentGaze", pupilY: -0.35, socketOpen: 0.35 }));
    const geometry = experimentalEyeGeometry("crescentGaze", params);
    ok(geometry.clip !== undefined);
    ok(geometry.whiteBowl !== undefined);
    ok(geometry.whiteBowl?.every((point) => point[1] >= -0.00001));
    equal(experimentalPupilNeedsClip(geometry), true);
  });
});

describe("上方目标联动", () => {
  it("自然主亮星与 pupilX 同步；北斗与旧眼型归零，禁用状态不留暗效果", () => {
    const natural = config({ eye: "lidDot", sky: "natural", targetX: 0.1 });
    equal(effectiveTargetX(natural), 0.1);
    equal(experimentalParamsOf(natural).pupilX, experimentalPupilX(0.1));
    const stars = naturalHorizonStars(natural.seed, natural.cap, effectiveTargetX(natural));
    equal(stars[0]?.x, 0.6);
    const dipper = config({ eye: "lidDot", sky: "dipper", targetX: 0.1 });
    equal(effectiveTargetX(dipper), 0);
    equal(experimentalParamsOf(dipper).pupilX, 0);
    const old = config({ eye: "dots", sky: "natural", targetX: 0.1 });
    equal(effectiveTargetX(old), 0);
    equal(naturalHorizonStars(old.seed, old.cap, effectiveTargetX(old))[0]?.x, 0.5);
  });
});
