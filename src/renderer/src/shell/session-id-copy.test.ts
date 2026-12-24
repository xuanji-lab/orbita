import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { en } from "../messages-en.ts";
import { zh } from "../messages-zh.ts";
import { copySessionIdItem } from "./session-id-copy.ts";

describe("会话行菜单的「复制会话 id」", () => {
  it("复制的是整串 id，不是前几位", () => {
    const copied: string[] = [];
    const id = "7d1e0c4a-1111-4222-8333-444455556666";
    copySessionIdItem(id, false, zh, (value) => copied.push(value)).onSelect?.();
    deepStrictEqual(copied, [id]);
  });
  it("中英文案；复制后换成对勾与「已复制」，菜单不关", () => {
    const item = copySessionIdItem("x", false, zh, () => undefined);
    strictEqual(item.label, "复制会话 id");
    strictEqual(item.icon, "copy");
    strictEqual(item.keepOpen, true);
    strictEqual(copySessionIdItem("x", false, en, () => undefined).label, "Copy session id");
    const done = copySessionIdItem("x", true, zh, () => undefined);
    strictEqual(done.label, "已复制会话 id");
    strictEqual(done.icon, "check");
    strictEqual(copySessionIdItem("x", true, en, () => undefined).label, "Copied session id");
  });
});
