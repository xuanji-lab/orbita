import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DRAFT_HANDOFF_KEY, readDraftHandoff, writeDraftHandoff, type DraftState } from "./draft-handoff.ts";
import type { HandoffStorage } from "../../shell/view-handoff.ts";

const memory = (): HandoffStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) };
};

const pasted = (id: string, text: string) => ({ id, seq: 1, text, lines: 2, range: { start: 3, end: 3 + text.length } });

describe("composer 草稿交接（切液态玻璃重开窗口）", () => {
  test("长文与粘贴块逐字接回，包含展开区间", () => {
    const storage = memory();
    const longText = `开头\n${"很长的一段输入。".repeat(500)}\n结尾`;
    const draft: DraftState = { text: longText, pasted: [pasted("p1", "第二段原文")] };
    writeDraftHandoff(storage, new Map([["s1", draft]]));
    assert.deepEqual(readDraftHandoff(storage).get("s1"), draft);
  });

  test("主槽与抽屉槽互写不盖掉对方；同一个键以最后写的为准", () => {
    const storage = memory();
    writeDraftHandoff(storage, new Map([["main", { text: "主槽的新草稿", pasted: [] }]]));
    writeDraftHandoff(storage, new Map([["drawer", { text: "抽屉的新草稿", pasted: [] }]]));
    assert.deepEqual([...readDraftHandoff(storage).keys()].sort(), ["drawer", "main"]);

    writeDraftHandoff(storage, new Map([["main", { text: "主槽又改了", pasted: [] }]]));
    const restored = readDraftHandoff(storage);
    assert.equal(restored.get("main")?.text, "主槽又改了");
    assert.equal(restored.get("drawer")?.text, "抽屉的新草稿");
  });

  test("清空后的空字符串也交接，不会被旧草稿复活", () => {
    const storage = memory();
    writeDraftHandoff(storage, new Map([["s1", { text: "旧草稿", pasted: [] }]]));
    writeDraftHandoff(storage, new Map([["s1", { text: "", pasted: [] }]]));
    assert.equal(readDraftHandoff(storage).get("s1")?.text, "");
  });

  test("坏 JSON、非对象、坏草稿条目都不抛，合法条目仍能接", () => {
    const storage = memory();
    assert.equal(readDraftHandoff(storage).size, 0);
    storage.map.set(DRAFT_HANDOFF_KEY, "{");
    assert.equal(readDraftHandoff(storage).size, 0);
    storage.map.set(DRAFT_HANDOFF_KEY, JSON.stringify({ good: { text: "能接", pasted: [] }, bad: { text: 3, pasted: [] } }));
    assert.deepEqual([...readDraftHandoff(storage).keys()], ["good"]);
  });

  test("存储抛错：读回空 map，写静默跳过", () => {
    const broken: HandoffStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    assert.equal(readDraftHandoff(broken).size, 0);
    assert.doesNotThrow(() => writeDraftHandoff(broken, new Map([["s", { text: "x", pasted: [] }]])));
  });
});
