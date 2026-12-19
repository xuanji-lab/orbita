/**
 * 运维面契约的纯函数（P0-5 版本比较）：桥版本与最低版本的判定。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bridgeVersionAtLeast, compareBridgeVersions } from "./computer-use-ops.ts";

describe("compareBridgeVersions", () => {
  test("逐段比较，缺段按 0", () => {
    assert.equal(compareBridgeVersions("0.19.0", "0.19.0"), 0);
    assert.equal(compareBridgeVersions("0.19.1", "0.19.0"), 1);
    assert.equal(compareBridgeVersions("0.18.9", "0.19.0"), -1);
    assert.equal(compareBridgeVersions("1", "0.19.0"), 1);
    assert.equal(compareBridgeVersions("0.19", "0.19.0"), 0);
  });

  test("带后缀 / 非数字段按 0（不把 0.19.0-beta 判成负数）", () => {
    assert.equal(compareBridgeVersions("0.19.0-beta", "0.19.0"), 0);
  });
});

describe("bridgeVersionAtLeast", () => {
  test("低于最低版本：false", () => {
    assert.equal(bridgeVersionAtLeast("0.18.0", "0.19.0"), false);
  });
  test("等于 / 高于：true", () => {
    assert.equal(bridgeVersionAtLeast("0.19.0", "0.19.0"), true);
    assert.equal(bridgeVersionAtLeast("0.20.0", "0.19.0"), true);
  });
});
