/**
 * PR1-1：microsandbox feature flag 默认关；关闭时后端列表与改动前逐项相同。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMPUTER_USE_DEFAULT_BACKEND,
  COMPUTER_USE_MICROSANDBOX_ENV,
  computerUseBackendChoices,
  isComputerUseBackend,
  microsandboxEnabled,
} from "./computer-use.ts";

describe("microsandbox feature flag", () => {
  it("缺席 / 空串 / 其它值都是关", () => {
    assert.equal(microsandboxEnabled({}), false);
    assert.equal(microsandboxEnabled({ [COMPUTER_USE_MICROSANDBOX_ENV]: "" }), false);
    assert.equal(microsandboxEnabled({ [COMPUTER_USE_MICROSANDBOX_ENV]: "0" }), false);
    assert.equal(microsandboxEnabled({ [COMPUTER_USE_MICROSANDBOX_ENV]: "off" }), false);
  });

  it("1 / true / yes / on 不分大小写都算开", () => {
    for (const value of ["1", "true", "TRUE", "yes", "On", " on "]) {
      assert.equal(microsandboxEnabled({ [COMPUTER_USE_MICROSANDBOX_ENV]: value }), true);
    }
  });

  it("关闭时可选后端与改动前完全一致（wsb / isolation-session，qemu 只在 dev 开时出现）", () => {
    assert.deepEqual(computerUseBackendChoices(false, false), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
    ]);
    assert.deepEqual(computerUseBackendChoices(true, false), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
      { id: "qemu", experimental: true },
    ]);
  });

  it("打开时才追加 microsandbox，且标实验", () => {
    assert.deepEqual(computerUseBackendChoices(false, true), [
      { id: "wsb", experimental: false },
      { id: "isolation-session", experimental: false },
      { id: "microsandbox", experimental: true },
    ]);
  });

  it("microsandbox 是可识别的 backend，但默认后端仍是 wsb", () => {
    assert.equal(isComputerUseBackend("microsandbox"), true);
    assert.equal(COMPUTER_USE_DEFAULT_BACKEND, "wsb");
  });
});
