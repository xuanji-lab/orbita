import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "../../shared/session.ts";
import { editRouteFor, KernelHost, libraryRoot, markAdopted, markSettled, turnRefusal } from "./kernel-host.ts";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe("KernelHost", () => {
  it("drop：删库文件（含 WAL 旁文件），别的树不动；库不在也算成功；库名带路径拒绝", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-kernel-host-"));
    dirs.push(dir);
    for (const name of ["t.sqlite", "t.sqlite-wal", "t.sqlite-shm", "other.sqlite"]) await writeFile(join(dir, name), "x");
    const host = new KernelHost(dir);
    await host.drop("t.sqlite");
    assert.deepEqual(await readdir(dir), ["other.sqlite"]);
    await host.drop("never.sqlite");
    await assert.rejects(host.drop("../x.sqlite"));
  });
});

describe("turnRefusal / markAdopted / markSettled：一轮能不能开、会话的新内核标记", () => {
  const meta = (extra: Partial<SessionMeta> = {}): SessionMeta => ({ id: "s", title: "", titleSource: "derived", cwd: "/", workspaceId: null, providerId: "p", modelId: "m", thinkingLevel: "medium", piSessionFile: "/p.jsonl", pinned: false, archived: false, recentQueries: [], stats: null, createdAt: 1, updatedAt: 1, ...extra });
  it("根会话（含全新的）与子会话 → 能开；迁移失败过 → 拒绝（只读）；本子编辑按住处分流", () => {
    assert.equal(turnRefusal(null), null);
    assert.equal(turnRefusal(meta()), null);
    assert.equal(turnRefusal(meta({ durable: { since: 1 } })), null);
    // 子会话也交给新内核（与父同库，见 libraryRoot）
    assert.equal(turnRefusal(meta({ parentId: "root" })), null);
    assert.equal(libraryRoot(meta({ parentId: "root" }), "c1"), "root");
    assert.equal(libraryRoot(null, "s1"), "s1");
    // 本子编辑：住在新内核里的去 kernel（子会话带父的树根），还没跑过的旧会话 agent 进程改 pi 本子，迁移失败过的拒绝
    assert.deepEqual(editRouteFor(meta(), "s1"), { to: "legacy" });
    assert.deepEqual(editRouteFor(meta({ durable: { since: 1 } }), "s1"), { to: "kernel", root: "s1" });
    assert.deepEqual(editRouteFor(meta({ parentId: "root", durable: { since: 1 } }), "c1"), { to: "kernel", root: "root" });
    const bad = `pi 本子里有认不出的内容：entry e1 is a context_edit`;
    assert.ok("refuse" in editRouteFor(meta({ durable: { since: 1, failed: bad } }), "s1"));
    assert.match(turnRefusal(meta({ durable: { since: 1, failed: bad } })) ?? "", /context_edit/);
    // 以前的版本把一次性的失败也记成 failed（原件找不到、库打不开）：不算只读，照常开轮、照常编辑
    const transient = "迁移失败：ENOENT: no such file or directory, stat '/durable:s1'";
    assert.equal(turnRefusal(meta({ durable: { since: 1, failed: transient } })), null);
    assert.deepEqual(editRouteFor(meta({ durable: { since: 1, failed: transient } }), "s1"), { to: "kernel", root: "s1" });
  });
  it("开轮时第一次接手记 since（已有就原样）；落定只在迁移失败时记原因，别的结局（含退出时被停）不动标记", () => {
    assert.deepEqual(markAdopted(undefined, 5), { since: 5 });
    assert.deepEqual(markAdopted({ since: 1 }, 5), { since: 1 });
    assert.deepEqual(markSettled({ since: 1 }, { ok: true, conversationId: 1, migration: "none", status: "done" }, 9), { since: 1 });
    assert.deepEqual(markSettled(undefined, { ok: true, conversationId: 1, migration: "migrated", status: "done" }, 9), { since: 9 });
    assert.deepEqual(markSettled({ since: 1 }, { ok: false, reason: "坏行", migrationFailed: true }, 9), { since: 1, failed: "坏行" });
    assert.deepEqual(markSettled({ since: 1 }, { ok: false, reason: "网络" }, 9), { since: 1 });
    assert.deepEqual(markSettled({ since: 1 }, { ok: false, reason: "shutdown", interrupted: true }, 9), { since: 1 });
    // 以前记下的失败：这一轮走过了迁移（或又是一次性的失败）就清掉
    assert.deepEqual(markSettled({ since: 1, failed: "迁移失败：ENOENT" }, { ok: true, conversationId: 1, migration: "migrated", status: "done" }, 9), { since: 1 });
    assert.deepEqual(markSettled({ since: 1, failed: "迁移失败：ENOENT" }, { ok: false, reason: "网络" }, 9), { since: 1 });
  });
});
