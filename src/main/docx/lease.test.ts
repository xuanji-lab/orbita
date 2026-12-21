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

const owner = (
  webContentsId: number,
  sessionId: string | null = "s1",
  workspaceId: string | null = "w1",
): DocxLeaseOwner => ({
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

  it("同一个 owner 重复申请（StrictMode / 重载）：放行，换发新令牌，旧令牌作废", () => {
    const leases = new DocxLeaseRegistry();
    const first = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1) });
    const again = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1) });
    assert.equal(again.granted, true);
    assert.notEqual(again.lease.leaseId, first.lease.leaseId);
    // 旧令牌迟到的还权是 no-op
    assert.equal(leases.release(first.lease.leaseId, 1), false);
    assert.equal(leases.find("k")?.leaseId, again.lease.leaseId);
    assert.equal(leases.canWrite(again.lease.leaseId, 1), true);
  });

  it("同一窗口里另一个会话 / 工作区的标签不是同一 owner：只读、不换令牌、先开者不受影响", () => {
    const leases = new DocxLeaseRegistry();
    const first = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1, "s1", "w1") });

    // 同窗口、同会话、不同工作区
    const otherWorkspace = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1, "s1", "w2") });
    assert.equal(otherWorkspace.granted, false);
    assert.equal(otherWorkspace.lease.leaseId, first.lease.leaseId);

    // 同窗口、不同会话
    const otherSession = leases.acquire({ key: "k", path: "/ws/paper.docx", owner: owner(1, "s2", "w1") });
    assert.equal(otherSession.granted, false);
    assert.equal(otherSession.lease.owner.sessionId, "s1");
    assert.equal(otherSession.lease.leaseId, first.lease.leaseId);

    // 第一标签（原 owner）仍然是唯一写者，令牌没被轮换
    assert.equal(leases.find("k")?.leaseId, first.lease.leaseId);
    assert.equal(leases.canWrite(first.lease.leaseId, 1), true);
    assert.equal(leases.release(first.lease.leaseId, 1), true);
  });

  it("updateOwner：只有令牌持有者窗口 + 同一份文档能更新会话 / 工作区元数据", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-docx-update-"));
    const paper = join(dir, "paper.docx");
    const other = join(dir, "other.docx");
    await writeFile(paper, "PK");
    await writeFile(other, "PK");
    try {
      const idPaper = await docxIdentity(paper);
      const idOther = await docxIdentity(other);
      assert.ok(idPaper !== null && idOther !== null);
      const leases = new DocxLeaseRegistry();
      const first = leases.acquire({ key: idPaper.key, path: idPaper.path, owner: owner(1, null, null) });

      // 别的窗口拿着这条令牌：改不了
      assert.equal(
        leases.updateOwner({ leaseId: first.lease.leaseId, webContentsId: 2, identity: idPaper, owner: owner(2, "s2", "w2") }),
        undefined,
      );
      // 同一个窗口但文档对不上：改不了
      assert.equal(
        leases.updateOwner({ leaseId: first.lease.leaseId, webContentsId: 1, identity: idOther, owner: owner(1, "s2", "w2") }),
        undefined,
      );
      // 令牌不存在：改不了
      assert.equal(
        leases.updateOwner({ leaseId: "forged", webContentsId: 1, identity: idPaper, owner: owner(1, "s2", "w2") }),
        undefined,
      );
      assert.equal(leases.find(idPaper.key)?.owner.sessionId, null);

      // 持有者 + 同一份文档：更新成功（新任务从 null 拿到正式 sessionId / 切工作区）
      const updated = leases.updateOwner({
        leaseId: first.lease.leaseId,
        webContentsId: 1,
        identity: idPaper,
        owner: owner(1, "s-real", "w-real"),
      });
      assert.equal(updated?.leaseId, first.lease.leaseId);
      assert.equal(updated?.owner.sessionId, "s-real");
      assert.equal(updated?.owner.workspaceId, "w-real");
      // 保存授权仍是令牌 + 窗口（会话 / 工作区变了照样能写）
      assert.equal(leases.canWrite(first.lease.leaseId, 1), true);
      // 另一会话的标签仍然拿不到写权（owner 元数据现在是 s-real）
      const otherTab = leases.acquire({ key: idPaper.key, path: idPaper.path, owner: owner(1, "s-other", "w-real") });
      assert.equal(otherTab.granted, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("acquire 的 reuseLeaseId：活跃标签重读盘续租并轮换令牌；没令牌 / 别的窗口 / 别的文档都接管不了", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-docx-reuse-"));
    const paper = join(dir, "paper.docx");
    const other = join(dir, "other.docx");
    await writeFile(paper, "PK");
    await writeFile(other, "PK");
    try {
      const idPaper = await docxIdentity(paper);
      const idOther = await docxIdentity(other);
      assert.ok(idPaper !== null && idOther !== null);
      const leases = new DocxLeaseRegistry();
      const first = leases.acquire({ key: idPaper.key, path: idPaper.path, owner: owner(1, "s1", "w1") });

      // 同一窗口的另一会话标签：不带令牌 → 只读
      const noToken = leases.acquire({ key: idPaper.key, path: idPaper.path, owner: owner(1, "s2", "w1") });
      assert.equal(noToken.granted, false);
      // 拿着第一标签的令牌来续租、但窗口不同 → 不能接管
      const stolen = leases.acquire({
        key: idPaper.key,
        path: idPaper.path,
        owner: owner(2, "s1", "w1"),
        reuseLeaseId: first.lease.leaseId,
      });
      assert.equal(stolen.granted, false);
      assert.equal(stolen.lease.leaseId, first.lease.leaseId);
      // 同窗口拿着令牌但 open 的是另一份文档 → 不续租，按普通申请走
      const anotherDoc = leases.acquire({ key: idOther.key, path: idOther.path, owner: owner(1, "s1", "w1") });
      assert.equal(anotherDoc.granted, true);

      // 活跃标签重读盘：带自己的令牌 + 新会话 / 工作区 → 续租、轮换令牌、更新 owner
      const reused = leases.acquire({
        key: idPaper.key,
        path: idPaper.path,
        owner: owner(1, "s-new", "w-new"),
        reuseLeaseId: first.lease.leaseId,
      });
      assert.equal(reused.granted, true);
      assert.notEqual(reused.lease.leaseId, first.lease.leaseId);
      assert.equal(reused.lease.owner.sessionId, "s-new");
      assert.equal(reused.lease.owner.workspaceId, "w-new");
      // 旧令牌作废：旧令牌还权是 no-op，活令牌仍归该窗口
      assert.equal(leases.release(first.lease.leaseId, 1), false);
      assert.equal(leases.canWrite(reused.lease.leaseId, 1), true);
      // 另一会话标签仍然只读
      const otherTab = leases.acquire({ key: idPaper.key, path: idPaper.path, owner: owner(1, "s-other", "w-new") });
      assert.equal(otherTab.granted, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
    // 保存授权不比会话 / 工作区：元数据变了令牌 + 窗口 + 文档仍放行（owner 元数据由 updateOwner 维护）
    const updated = leases.updateOwner({
      leaseId: a.lease.leaseId,
      webContentsId: 1,
      identity: { key: "a", path: pathA },
      owner: { webContentsId: 1, sessionId: "s-new", workspaceId: "w-new" },
    });
    assert.ok(updated !== undefined);
    assert.equal(docxSaveDenial(leases, { leaseId: a.lease.leaseId, webContentsId: 1, path: pathA }), null);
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
