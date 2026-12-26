import { describe, test } from "node:test";
import { strictEqual } from "node:assert/strict";
import { isMeSetNameArgs } from "./me-profile.ts";
import { PERSON_NAME_MAX } from "./remote-setup.ts";
import { parseSettings } from "./settings.ts";

describe("settings.myName", () => {
  test("合法的名字去掉首尾空白存下", () => {
    strictEqual(parseSettings({ theme: "system", myName: "  小林 " }).myName, "小林");
  });

  test("与每台互联电脑上的名字同一条规则：空、看不见、太长、控制字符都丢掉", () => {
    for (const bad of ["", "   ", "​", "a".repeat(PERSON_NAME_MAX + 1), "a\u0007b", "a‮b", 42, null]) {
      strictEqual(parseSettings({ theme: "system", myName: bad }).myName, undefined, JSON.stringify(bad));
    }
    strictEqual(parseSettings({ theme: "system", myName: "a".repeat(PERSON_NAME_MAX) }).myName, "a".repeat(PERSON_NAME_MAX));
  });
});

describe("isMeSetNameArgs", () => {
  test("只认带合法名字的对象", () => {
    strictEqual(isMeSetNameArgs({ name: "Alex Lin" }), true);
    strictEqual(isMeSetNameArgs({ name: " " }), false);
    strictEqual(isMeSetNameArgs({ name: "a".repeat(PERSON_NAME_MAX + 1) }), false);
    strictEqual(isMeSetNameArgs("Alex Lin"), false);
    strictEqual(isMeSetNameArgs(null), false);
  });
});
