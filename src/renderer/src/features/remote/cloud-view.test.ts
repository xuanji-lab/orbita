import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudProbe } from "@shared/remote-setup";
import { healthOf, loginStateOf, needsName, shortDate } from "./cloud-view.ts";

const base: Extract<CloudProbe, { reachable: true }> = {
  reachable: true,
  me: { id: "a".repeat(32), name: "Alex Lin" },
  people: [{ id: "a".repeat(32), name: "Alex Lin" }],
  home: "/home/a",
  claudePath: "/home/a/.local/bin/claude",
  python3: true,
  loginDirs: [{ dir: "/home/a/.claude", state: "usable", expiresAt: 100 }],
  loginDir: { dir: "/home/a/.claude", state: "usable", expiresAt: 100 },
};

describe("云电脑卡的状态", () => {
  it("一切正常 = ok；连不上 = offline", () => {
    strictEqual(healthOf(base), "ok");
    strictEqual(healthOf({ reachable: false, reason: "timeout", detail: "" }), "offline");
  });
  it("登录过期 / 没装 claude / 没有 python3 = attention", () => {
    const expired: typeof base = {
      ...base,
      loginDirs: [
        { dir: "/x", state: "expired", expiresAt: 5 },
        { dir: "/y", state: "expired", expiresAt: 9 },
      ],
      loginDir: null,
    };
    strictEqual(healthOf(expired), "attention");
    deepStrictEqual(loginStateOf(expired), { kind: "expired", latest: { dir: "/y", state: "expired", expiresAt: 9 } });
    // 手动指定了一个过期的目录
    const pinned: typeof base = { ...base, loginDirs: [{ dir: "/x", state: "expired", expiresAt: 5 }], loginDir: { dir: "/x", state: "expired", expiresAt: 5 } };
    strictEqual(loginStateOf(pinned).kind, "expired");
    strictEqual(healthOf({ ...base, claudePath: null }), "attention");
    strictEqual(healthOf({ ...base, python3: false }), "attention");
  });
  it("看不出登录（没有凭据文件：钥匙串 / API key）= unknown，中性，卡片不报 attention", () => {
    const keychain: typeof base = { ...base, loginDirs: [{ dir: "/home/a/.claude", state: "unknown", expiresAt: null }], loginDir: { dir: "/home/a/.claude", state: "unknown", expiresAt: null } };
    deepStrictEqual(loginStateOf(keychain), { kind: "unknown", dir: { dir: "/home/a/.claude", state: "unknown", expiresAt: null } });
    strictEqual(healthOf(keychain), "ok");
    // 一个候选都没有：也是看不出，不是「没登录」
    deepStrictEqual(loginStateOf({ ...base, loginDirs: [], loginDir: null }), { kind: "unknown", dir: null });
    strictEqual(healthOf({ ...base, loginDirs: [], loginDir: null }), "ok");
  });
  it("在这台电脑上还没起名 = 要起名、卡片 attention；连不上 / 没有 python3 时不催（问不到名册）", () => {
    strictEqual(needsName(base), false);
    strictEqual(needsName({ ...base, me: null }), true);
    strictEqual(healthOf({ ...base, me: null }), "attention");
    strictEqual(needsName({ ...base, me: null, python3: false }), false);
    strictEqual(needsName({ reachable: false, reason: "timeout", detail: "" }), false);
    strictEqual(needsName(undefined), false);
  });
  it("日期写法", () => {
    const now = new Date(2026, 11, 5).getTime();
    strictEqual(shortDate(new Date(2026, 11, 26).getTime(), now), "12-26");
    strictEqual(shortDate(new Date(2027, 0, 3).getTime(), now), "2027-01-03");
  });
});
