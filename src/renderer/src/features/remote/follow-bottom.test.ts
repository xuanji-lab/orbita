import { ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { followDelta, isUserScroll } from "./follow-bottom.ts";

describe("终端往下长时跟着滚", () => {
  it("放得下不动；底边超出多少滚多少（加上留空）", () => {
    strictEqual(followDelta(700, 900), 0);
    strictEqual(followDelta(884, 900), 0);
    strictEqual(followDelta(1000, 900), 116);
    strictEqual(followDelta(1000, 900, 0), 100);
  });

  it("人自己滚：滚轮、触摸、按住滚动条、翻页键；在输入框里按键、点在别处不算", () => {
    ok(isUserScroll({ type: "wheel" }));
    ok(isUserScroll({ type: "touchmove" }));
    ok(isUserScroll({ type: "mousedown", targetIsScroller: true }));
    ok(!isUserScroll({ type: "mousedown", targetIsScroller: false }));
    ok(isUserScroll({ type: "keydown", key: "PageDown" }));
    ok(!isUserScroll({ type: "keydown", key: "ArrowDown", inField: true }));
    ok(!isUserScroll({ type: "keydown", key: "a" }));
    ok(!isUserScroll({ type: "scroll" }));
  });

  it("只在长高时跟、人滚开就停、减少动效时不平滑；加一台那一行用它", () => {
    const source = readFileSync(new URL("./follow-bottom.ts", import.meta.url), "utf8");
    ok(source.includes("const grew = height !== null && next > height;"));
    ok(source.includes("if (!grew || !following.current) return;"));
    ok(source.includes("if (isUserScroll(shape)) following.current = false;"));
    ok(source.includes('const acts = ["click", "input"] as const;'));
    ok(source.includes("for (const kind of acts) box.addEventListener(kind, again);"));
    ok(source.includes('behavior: reduced ? "auto" : "smooth"'));
    ok(source.includes('window.matchMedia("(prefers-reduced-motion: reduce)").matches'));
    const row = readFileSync(new URL("./JoinCloudComputer.tsx", import.meta.url), "utf8");
    ok(row.includes("useFollowBottom(joinRef);"));
    ok(row.includes("main.focus({ preventScroll: true });"));
    ok(!row.includes("main.focus();"));
    ok(row.includes('<div className="cl-join" data-join-action={action} ref={joinRef}>'));
  });
});
