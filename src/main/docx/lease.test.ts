/**
 * docx 写权租约的账：单一写者、令牌幂等、窗口生命周期、文件身份（realpath / 大小写 /
 * 硬链接）。`lease.ts` 是纯模块，这里不需要 electron。
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { link, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DocxLeaseRegistry,
  SerialQueue,
  docxIdentity,
  docxSaveDenial,
  type DocxLeaseContents,
  type DocxLeaseOwner,
} from "./lease.ts";

const owner = (webContentsId: number, sessionId = "s1", workspaceId: string | null = "w1"): DocxLeaseOwner => ({
  webContentsId,
  sessionId,
  workspaceId,
});

/** 假的 webContents：只记监听器，测试里手动触发事件 */
class FakeContents implements DocxLeaseContents {
  readonly id: number;
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(id: number) {
    this.id = id;
  }

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  once(event: "destroyed", listener: () => void): unknown {
    return this.on(event, listener);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}

describe("DocxLeaseRegistry", () => {
  it("先到的窗口拿到写权，后来的窗口拿不到（返回当前持有者）", () => {
    const leases = new DocxLeaseRegistry();
    const first = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1) });
    assert.equal(first.granted, true);
    assert.equal(first.lease.owner.webContentsId, 1);
    const second = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(2) });
    assert.equal(second.granted, false);
    assert.equal(second.lease.leaseId, first.lease.leaseId);
    assert.equal(leases.canWrite(first.lease.leaseId, 1), true);
    assert.equal(leases.canWrite(first.lease.leaseId, 2), false);
  });

  it("同一个窗口重复申请：总是放行，换发新令牌，旧令牌作废", () => {
    const leases = new DocxLeaseRegistry();
    const first = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1) });
    const again = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1, "s2", null) });
    assert.equal(again.granted, true);
    assert.notEqual(again.lease.leaseId, first.lease.leaseId);
    // 会话 / 工作区跟着这一次 open 走（agent 的 edit_docx 按它判归属）
    assert.equal(again.lease.owner.sessionId, "s2");
    assert.equal(again.lease.owner.workspaceId, null);
    // 旧令牌迟到的还权是 no-op
    assert.equal(leases.release(first.lease.leaseId, 1), false);
    assert.equal(leases.find("k")?.leaseId, again.lease.leaseId);
  });

  it("还权幂等：只认令牌 + 同一个窗口", () => {
    const leases = new DocxLeaseRegistry();
    const { lease } = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1) });
    assert.equal(leases.release(lease.leaseId, 2), false);
    assert.equal(leases.find("k")?.leaseId, lease.leaseId);
    assert.equal(leases.release(lease.leaseId, 1), true);
    assert.equal(leases.find("k"), undefined);
    assert.equal(leases.release(lease.leaseId, 1), false);
  });

  it("保存判定：非持有者 / 拿另一份文档的令牌都不放行", () => {
    const leases = new DocxLeaseRegistry();
    const pathA = process.platform === "win32" ? "C:/ws/a.docx" : "/ws/a.docx";
    const pathB = process.platform === "win32" ? "C:/ws/b.docx" : "/ws/b.docx";
    // Windows 上大小写 / 分隔符写法不同也认同一份
    const pathAVariant = process.platform === "win32" ? "c:\\WS\\a.docx" : pathA;
    const a = leases.acquire({ key: "a", path: pathA, owner: owner(1) });
    const b = leases.acquire({ key: "b", path: pathB, owner: owner(1) });
    assert.equal(docxSaveDenial(leases, { leaseId: a.lease.leaseId, webContentsId: 1, path: pathAVariant }), null);
    assert.equal(docxSaveDenial(leases, { leaseId: a.lease.leaseId, webContentsId: 1, path: pathB }), "other-document");
    assert.equal(docxSaveDenial(leases, { leaseId: a.lease.leaseId, webContentsId: 2, path: pathA }), "not-owner");
    assert.equal(docxSaveDenial(leases, { leaseId: "forged", webContentsId: 1, path: pathA }), "not-owner");
    // 同一个窗口的第二份文档：自己的令牌写自己那份是放行的
    assert.equal(docxSaveDenial(leases, { leaseId: b.lease.leaseId, webContentsId: 1, path: pathB }), null);
  });

  it("20 轮并发 open（串行化）：最后一次 open 拿到当前令牌，旧令牌还权不误删", async () => {
    const queue = new SerialQueue();
    for (let round = 0; round < 20; round += 1) {
      const leases = new DocxLeaseRegistry();
      const tokens: string[] = [];
      const tasks = [0, 1].map((index) =>
        queue.run("open-key", async () => {
          // 旧请求故意慢、新请求快：串行化按入队次序，慢的也在前面
          await new Promise((resolve) => setTimeout(resolve, index === 0 ? 4 : 0));
          const grant = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1) });
          tokens.push(grant.lease.leaseId);
        }),
      );
      await Promise.all(tasks);
      assert.equal(tokens.length, 2);
      // tokens[0] = 旧 effect 那一次（结果会被 renderer 丢掉），tokens[1] = 活的那一次
      assert.equal(leases.canWrite(tokens[0] as string, 1), false);
      assert.equal(leases.canWrite(tokens[1] as string, 1), true);
      assert.equal(leases.release(tokens[0] as string, 1), false);
      assert.equal(leases.canWrite(tokens[1] as string, 1), true);
      assert.equal(leases.release(tokens[1] as string, 1), true);
    }
  });

  it("按窗口收租约：只收这个窗口名下的，别的窗口不受影响", () => {
    const leases = new DocxLeaseRegistry();
    leases.acquire({ key: "a", path: "/ws/a.docx", owner: owner(1) });
    leases.acquire({ key: "b", path: "/ws/b.docx", owner: owner(1) });
    leases.acquire({ key: "c", path: "/ws/c.docx", owner: owner(2) });
    assert.equal(leases.releaseByOwner(1), 2);
    assert.equal(leases.find("a"), undefined);
    assert.equal(leases.find("b"), undefined);
    assert.equal(leases.find("c")?.owner.webContentsId, 2);
    assert.equal(leases.releaseByOwner(1), 0);
  });

  it("导航（整页刷新）释放；页内导航不释放；渲染进程崩溃释放；销毁释放且可重新盯", () => {
    const leases = new DocxLeaseRegistry();
    const contents = new FakeContents(7);
    leases.watch(contents);
    leases.watch(contents);
    assert.equal(contents.listeners.get("did-start-navigation")?.length, 1);

    leases.acquire({ key: "a", path: "/ws/a.docx", owner: owner(7) });
    contents.emit("did-start-navigation", {}, "http://localhost/", true, false);
    assert.equal(leases.find("a")?.leaseId !== undefined, true);

    leases.acquire({ key: "a", path: "/ws/a.docx", owner: owner(7) });
    contents.emit("did-start-navigation", {}, "http://localhost/", false, true);
    assert.equal(leases.find("a"), undefined);

    leases.acquire({ key: "b", path: "/ws/b.docx", owner: owner(7) });
    contents.emit("render-process-gone");
    assert.equal(leases.find("b"), undefined);

    leases.acquire({ key: "c", path: "/ws/c.docx", owner: owner(7) });
    contents.emit("destroyed");
    assert.equal(leases.find("c"), undefined);
    // 销毁后重新登记：同一个假对象可以再盯一次（真 webContents 的 id 不复用）
    leases.watch(contents);
    assert.equal(contents.listeners.get("did-start-navigation")?.length, 2);
  });
});

describe("docxIdentity", () => {
  let dir = "";
  let paper = "";

  before(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "orbita-docx-lease-")));
    paper = join(dir, "paper.docx");
    await writeFile(paper, "PK fake");
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("同一路径的两次身份一致；不存在回 null", async () => {
    const first = await docxIdentity(paper);
    const second = await docxIdentity(paper);
    assert.ok(first !== null);
    assert.equal(first.path, paper);
    assert.equal(first.key, second?.key);
    assert.equal(await docxIdentity(join(dir, "nope.docx")), null);
  });

  it("大小写 / 分隔符变体落到同一个身份（Windows）", async () => {
    const base = await docxIdentity(paper);
    if (process.platform !== "win32") {
      assert.ok(base !== null);
      return;
    }
    const upper = await docxIdentity(paper.replace(/paper\.docx$/, "PAPER.DOCX"));
    assert.ok(base !== null && upper !== null);
    assert.equal(base.key, upper.key);
  });

  it("硬链接是同一份文件：不同的名字，同一个身份", async () => {
    const alias = join(dir, "alias.docx");
    try {
      await link(paper, alias);
    } catch {
      // FAT32 / 非 NTFS 卷不支持硬链接：这一条按平台能力跳过，不假装通过
      return;
    }
    const a = await docxIdentity(paper);
    const b = await docxIdentity(alias);
    assert.ok(a !== null && b !== null);
    assert.equal(a.key, b.key);
    assert.notEqual(a.path, b.path);
  });

  it("不同文件身份不同（不会把两份文档认成一份）", async () => {
    const other = join(dir, "other.docx");
    await writeFile(other, "PK fake");
    const a = await docxIdentity(paper);
    const b = await docxIdentity(other);
    assert.ok(a !== null && b !== null);
    assert.notEqual(a.key, b.key);
  });
});

describe("SerialQueue", () => {
  it("同一 key 按入队次序执行；不同 key 互不阻塞；任务抛错不打断队列", async () => {
    const queue = new SerialQueue();
    const order: number[] = [];
    const first = queue.run("a", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(1);
    });
    const second = queue.run("a", async () => {
      order.push(2);
    });
    const other = queue.run("b", async () => {
      order.push(9);
    });
    const failing = queue.run("a", async () => {
      order.push(3);
      throw new Error("boom");
    });
    await Promise.all([first, second, other]);
    await assert.rejects(failing, /boom/);
    // 同一个 key 上 1 → 2 → 3；另一个 key（9）不被它阻塞，先后不定
    assert.deepEqual(order.filter((n) => n !== 9), [1, 2, 3]);
    assert.ok(order.includes(9));
  });
});

describe("保存换 inode（原子 rename）后重绑", () => {
  let dir = "";
  let paper = "";

  before(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "orbita-docx-rebind-")));
    paper = join(dir, "paper.docx");
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("重绑后新身份仍归原 owner：第二窗口只读，按身份能找到写者", async () => {
    await writeFile(paper, "PK v1");
    const before = await docxIdentity(paper);
    assert.ok(before !== null);
    const leases = new DocxLeaseRegistry();
    const grant = leases.acquire({ key: before.key, path: before.path, owner: owner(1) });

    // 模拟 saveDocxFile：临时文件 + rename 覆盖（换 inode）
    const temp = join(dir, "paper.tmp");
    await writeFile(temp, "PK v2");
    await rename(temp, paper);
    const after = await docxIdentity(paper);
    assert.ok(after !== null);
    assert.notEqual(after.key, before.key);

    // 重绑之前：按新身份找不到 key，但按路径仍能找到写者（agent 编辑的兜底）
    assert.equal(leases.find(after.key), undefined);
    assert.equal(leases.findByIdentity(after)?.leaseId, grant.lease.leaseId);

    leases.rebind(grant.lease.leaseId, after);
    assert.equal(leases.find(after.key)?.leaseId, grant.lease.leaseId);
    assert.equal(leases.find(before.key), undefined);
    // 令牌不变：renderer 手里的 leaseId 继续有效
    assert.equal(leases.canWrite(grant.lease.leaseId, 1), true);

    // 第二窗口拿新身份 open：只读
    const second = leases.acquire({ key: after.key, path: after.path, owner: owner(2) });
    assert.equal(second.granted, false);
    assert.equal(second.lease.owner.webContentsId, 1);
  });
});
