import { deepStrictEqual, equal } from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_APP_ICON_DESIGN, type AppIconDesign } from "../../../../../shared/app-icon.ts";
import { agentSurfaceKey, followDecision, withSurfaceKey, type AgentSurface } from "./follow.ts";

const OLD: AgentSurface = { src: "data:image/png;base64,OLD", flip: false };
const NEW: AgentSurface = { src: "data:image/png;base64,NEW", flip: false };

function inherited(surfaceKey?: string): AppIconDesign {
  return {
    ...DEFAULT_APP_ICON_DESIGN,
    outer: "corona",
    sizes: { corona: 0.58 },
    eye: "glow",
    eyeColor: `#${"ffd666"}`,
    planet: { kind: "agent", workspaceId: "ws-a", ...(surfaceKey === undefined ? {} : { surfaceKey }) },
  };
}

const surfaces = (map: Record<string, AgentSurface | null>) => (id: string) => map[id];

describe("图标跟着主智能体的星走", () => {
  it("继承模式：主星换了形象 → 重画，带上新地表与新指纹", () => {
    const decision = followDecision(inherited(agentSurfaceKey(OLD)), surfaces({ "ws-a": NEW }));
    deepStrictEqual(decision, { kind: "redraw", workspaceId: "ws-a", surface: NEW, surfaceKey: agentSurfaceKey(NEW) });
  });

  it("继承模式：形象没变 → 不重画", () => {
    equal(followDecision(inherited(agentSurfaceKey(OLD)), surfaces({ "ws-a": OLD })).kind, "none");
  });

  it("继承模式：只是上下翻转了也算换了样子", () => {
    equal(followDecision(inherited(agentSurfaceKey(OLD)), surfaces({ "ws-a": { ...OLD, flip: true } })).kind, "redraw");
  });

  it("继承模式：应用没开时换的（设计稿里还没指纹 / 指纹是旧的）→ 启动读到星系稿后补画", () => {
    equal(followDecision(inherited(), surfaces({ "ws-a": NEW })).kind, "redraw");
  });

  it("继承模式：星系稿还没读到、主星没有地表了 → 不动，保留现有图标", () => {
    equal(followDecision(inherited(agentSurfaceKey(OLD)), surfaces({})).kind, "none");
    equal(followDecision(inherited(agentSurfaceKey(OLD)), surfaces({ "ws-a": null })).kind, "none");
  });

  it("只看自己继承的那个工作区：别的工作区换形象不动", () => {
    equal(followDecision(inherited(agentSurfaceKey(OLD)), surfaces({ "ws-a": OLD, "ws-b": NEW })).kind, "none");
  });

  it("非继承模式（内置星 / 上传图）不受任何主智能体换形象影响；没应用过 DIY 也不动", () => {
    const any = surfaces({ "ws-a": NEW, "ws-b": NEW });
    equal(followDecision({ ...DEFAULT_APP_ICON_DESIGN, planet: { kind: "builtin", id: "gas" } }, any).kind, "none");
    equal(followDecision({ ...DEFAULT_APP_ICON_DESIGN, planet: { kind: "upload", mode: "sphere" } }, any).kind, "none");
    equal(followDecision(undefined, any).kind, "none");
  });

  it("重画后写回：只换指纹，外圈 / 大小 / 眼睛原样；非继承设计稿原样返回", () => {
    const before = inherited(agentSurfaceKey(OLD));
    const after = withSurfaceKey(before, agentSurfaceKey(NEW));
    deepStrictEqual({ ...after, planet: { ...after.planet, surfaceKey: undefined } }, { ...before, planet: { ...before.planet, surfaceKey: undefined } });
    deepStrictEqual(after.planet, { kind: "agent", workspaceId: "ws-a", surfaceKey: agentSurfaceKey(NEW) });
    equal(withSurfaceKey(DEFAULT_APP_ICON_DESIGN, "x"), DEFAULT_APP_ICON_DESIGN);
  });
});
