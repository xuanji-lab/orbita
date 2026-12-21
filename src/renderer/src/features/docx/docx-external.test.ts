import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import type { DocxChangedEvent } from "../../../../shared/docx.ts";
import { externalConflictFor, overwriteExpectedHash } from "./docx-external.ts";

const PATH = "C:\\work\\paper.docx";

function event(overrides: Partial<DocxChangedEvent> = {}): DocxChangedEvent {
  return {
    path: PATH,
    kind: "changed",
    hash: "new-hash",
    size: 120,
    modifiedAt: 1_700_000_000_000,
    invalid: null,
    tooLarge: null,
    ...overrides,
  };
}

describe("externalConflictFor", () => {
  test("别的文档的事件不处理", () => {
    strictEqual(externalConflictFor("mine", PATH, event({ path: "C:\\work\\other.docx" })), null);
  });

  test("路径分隔符 / 盘符大小写不同形仍认作同一份", () => {
    deepStrictEqual(
      externalConflictFor("mine", PATH, event({ path: "c:/work/paper.docx" })),
      { kind: "changed", hash: "new-hash" },
    );
  });

  test("hash 就是自己手里这一份：不是冲突，而是「盘上回到了我这一份」", () => {
    // 自己保存的回声，以及 P0-5 的「先换成 60 MB 再换回完全相同的内容」：两种都走这一条。
    // 界面据 restored 只收掉 too-large 并解阻塞，不弹 changed / corrupt。
    deepStrictEqual(externalConflictFor("same", PATH, event({ hash: "same" })), { kind: "restored" });
  });

  test("too-large 之后又恢复成我这一份：restored 带得动「清提示」", () => {
    // watcher 在「太大」期间把基线置空了，所以换回原内容时它会报一条 hash == 手里的
    // 事件（tooLarge / invalid 都是 null）——不能当成没变化丢掉。
    deepStrictEqual(
      externalConflictFor("mine", PATH, event({ hash: "mine", tooLarge: null, invalid: null })),
      { kind: "restored" },
    );
  });

  test("新 hash 不同 → changed", () => {
    deepStrictEqual(externalConflictFor("mine", PATH, event()), { kind: "changed", hash: "new-hash" });
  });

  test("文件被外部删除 → missing（不管 hash）", () => {
    deepStrictEqual(
      externalConflictFor("mine", PATH, event({ kind: "missing", hash: null, size: 0, modifiedAt: 0 })),
      { kind: "missing" },
    );
  });

  test("替换成坏包 → corrupt，带主进程判出的原因", () => {
    deepStrictEqual(
      externalConflictFor("mine", PATH, event({ invalid: "corrupt" })),
      { kind: "corrupt", reason: "corrupt", hash: "new-hash" },
    );
    deepStrictEqual(
      externalConflictFor("mine", PATH, event({ invalid: "password" })),
      { kind: "corrupt", reason: "password", hash: "new-hash" },
    );
  });

  test("换成超过上限的大文件 → too-large（没有 hash，也不能当成没变化）", () => {
    deepStrictEqual(
      externalConflictFor("mine", PATH, event({ hash: null, tooLarge: 60 * 1024 * 1024, size: 60 * 1024 * 1024 })),
      { kind: "too-large", size: 60 * 1024 * 1024 },
    );
    // 就算手里没有 hash（刚打开就撞上）也照样算冲突
    deepStrictEqual(
      externalConflictFor("", PATH, event({ hash: null, tooLarge: 60 * 1024 * 1024 })),
      { kind: "too-large", size: 60 * 1024 * 1024 },
    );
  });
});

/**
 * 「保留我的版本并覆盖」的判定：只有 changed / corrupt 有外部版本的 hash 能当基线，
 * 而且手里要有待存改动；missing / too-large 没有那个 hash，不能凭空造一个。
 */
describe("overwriteExpectedHash", () => {
  test("changed：有脏改动时拿外部 hash 当下一次 expectedHash", () => {
    strictEqual(overwriteExpectedHash({ kind: "changed", hash: "ext-hash" }, true), "ext-hash");
  });

  test("corrupt：同样可以明确覆盖（用户看得到打不开的具体原因）", () => {
    strictEqual(overwriteExpectedHash({ kind: "corrupt", reason: "corrupt", hash: "ext-hash" }, true), "ext-hash");
  });

  test("missing：没有可覆盖的基线，不给覆盖（不承诺重建）", () => {
    strictEqual(overwriteExpectedHash({ kind: "missing" }, true), null);
  });

  test("too-large：没读字节，没有 hash 可当基线", () => {
    strictEqual(overwriteExpectedHash({ kind: "too-large", size: 60 * 1024 * 1024 }, true), null);
  });

  test("手里没有待存改动：没有「我的版本」可保留", () => {
    strictEqual(overwriteExpectedHash({ kind: "changed", hash: "ext-hash" }, false), null);
  });
});
