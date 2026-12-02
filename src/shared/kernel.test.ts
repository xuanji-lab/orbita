import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isStrayDurableBookRef, KERNEL_LIBRARY_NAME, kernelLibraryName, migrationFailureKind } from "./kernel.ts";

describe("库文件命名", () => {
  it("库名由根会话 id 拼出，且过库名白名单；带路径的不过", () => {
    assert.equal(kernelLibraryName("abc-1"), "abc-1.sqlite");
    assert.ok(KERNEL_LIBRARY_NAME.test(kernelLibraryName("abc-1")));
    assert.equal(KERNEL_LIBRARY_NAME.test("../x.sqlite"), false);
    assert.equal(KERNEL_LIBRARY_NAME.test("a/b.sqlite"), false);
  });
});

describe("migrationFailureKind：旧会话转不成新版格式的原因归类（只有这几类转只读）", () => {
  it("认得 legacy-migrate 的三类原文（含主进程拒绝开轮时包在外面的那句）；一次性的失败不认", () => {
    assert.equal(migrationFailureKind("pi 本子里有认不出的内容：entry e1 is a context_edit (not supported by the migration yet)"), "unknown-content");
    assert.equal(migrationFailureKind("Moving this conversation into the durable kernel failed (pi 本子读不出来：no session header). It is read-only"), "unreadable");
    assert.equal(migrationFailureKind("pi 本子的当前分支不是按文件顺序写的（手改过？），不迁"), "unordered");
    assert.equal(migrationFailureKind("迁移失败：ENOENT: no such file or directory, stat '/durable:s1'"), null);
    assert.equal(migrationFailureKind("新内核的库打不开：SQLITE_BUSY"), null);
    assert.equal(migrationFailureKind("迁移途中原件变了（读到的不是同一份），这次不迁"), null);
  });
});

describe("isStrayDurableBookRef：旧版把 durable:<id> 当相对路径拼出来的写法", () => {
  it("最后一段恰好是这条会话的 durable:<id>：macOS 打包版的 /、开发时的 worktree、Windows 的盘符路径（正反斜杠）都认", () => {
    assert.equal(isStrayDurableBookRef("/durable:s1", "s1"), true);
    assert.equal(isStrayDurableBookRef("/Users/me/repo/orbita/durable:s1", "s1"), true);
    assert.equal(isStrayDurableBookRef("C:\\Users\\me\\AppData\\Local\\Programs\\orbita\\durable:s1", "s1"), true);
    assert.equal(isStrayDurableBookRef("C:/Users/me/durable:s1", "s1"), true);
  });
  it("规范写法、别的会话的、普通旧本子都不算", () => {
    assert.equal(isStrayDurableBookRef("durable:s1", "s1"), false);
    assert.equal(isStrayDurableBookRef("/durable:s2", "s1"), false);
    assert.equal(isStrayDurableBookRef("/Users/me/.pi/sessions/2026_s1.jsonl", "s1"), false);
  });
});
