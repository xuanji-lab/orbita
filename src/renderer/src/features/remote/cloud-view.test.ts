import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudProbe } from "@shared/remote-setup";
import { copyIdCommand, healthOf, loginStateOf, needsName, shortDate } from "./cloud-view.ts";

const base: Extract<CloudProbe, { reachable: true }> = {
  reachable: true,
  me: { id: "a".repeat(32), name: "Alex Lin" },
  people: [{ id: "a".repeat(32), name: "Alex Lin" }],
  home: "/home/a",
  claudePath: "/home/a/.local/bin/claude",
  python3: true,
  loginDirs: [{ dir: "/home/a/.claude", usable: true, expiresAt: 100 }],
  loginDir: { dir: "/home/a/.claude", usable: true, expiresAt: 100 },
};

describe("云电脑卡的状态", () => {
  it("一切正常 = ok；连不上 = offline", () => {
    strictEqual(healthOf(base), "ok");
    strictEqual(healthOf({ reachable: false, reason: "timeout", detail: "" }), "offline");
  });
  it("登录过期 / 没装 claude / 没有 python3 = attention", () => {
    const expired = { ...base, loginDirs: [{ dir: "/x", usable: false, expiresAt: 5 }, { dir: "/y", usable: false, expiresAt: 9 }], loginDir: null };
    strictEqual(healthOf(expired), "attention");
    deepStrictEqual(loginStateOf(expired), { kind: "expired", latest: { dir: "/y", usable: false, expiresAt: 9 } });
    strictEqual(healthOf({ ...base, claudePath: null }), "attention");
    strictEqual(healthOf({ ...base, python3: false }), "attention");
    strictEqual(loginStateOf({ ...base, loginDirs: [], loginDir: null }).kind, "none");
  });
  it("在这台电脑上还没起名 = 要起名、卡片 attention；连不上 / 没有 python3 时不催（问不到名册）", () => {
    strictEqual(needsName(base), false);
    strictEqual(needsName({ ...base, me: null }), true);
    strictEqual(healthOf({ ...base, me: null }), "attention");
    strictEqual(needsName({ ...base, me: null, python3: false }), false);
    strictEqual(needsName({ reachable: false, reason: "timeout", detail: "" }), false);
    strictEqual(needsName(undefined), false);
  });
  it("免密命令与日期写法", () => {
    strictEqual(copyIdCommand("dev@gpubox"), "ssh-copy-id dev@gpubox");
    const now = new Date(2026, 11, 5).getTime();
    strictEqual(shortDate(new Date(2026, 11, 26).getTime(), now), "12-26");
    strictEqual(shortDate(new Date(2027, 0, 3).getTime(), now), "2027-01-03");
  });
});
