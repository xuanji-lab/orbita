/**
 * docx 的**写权租约**：同一份文档在同一时刻只有一个窗口能写。
 *
 * 为什么需要（2026-12-21）：docx 的权威副本在 renderer 的编辑器内存里，保存是「整份字节
 * 写回 + 打开时的 hash 判冲突」。两个窗口同时开着同一份文档时，两边都会觉得自己是
 * 编辑者：任一边先存，另一边再存就撞 conflict，用户改了半天的字被拦在门外；更糟的是
 * 两人互相覆盖的中间态（先存 A、再存 B）让 A 的改动无声消失。写权必须收成一份。
 *
 * 三条纪律：
 *   1. **按文件身份认，不按路径字符串**：`realpath`（解析软链接与 Windows 盘符 / 大小写）
 *      + `dev:ino`（NTFS / ext4 上硬链接共享同一个 inode）。同一份文件的别名路径、大小写
 *      变体、硬链接都落到同一个 key。拿不到 inode 的文件系统退回 realpath 小写。
 *   2. **租约带令牌（leaseId）**：renderer 卸载时拿它来还，主进程只认「同一条 + 同一个
 *      webContents」。React StrictMode 的重复挂载 / 乱序卸载因此不会误删后一条租约，
 *      还权是幂等的（还两次、还一条已被替换的，都只是 no-op）。
 *   3. **窗口侧的生命周期由主进程兜底**：导航（整页刷新）、渲染进程没了、webContents
 *      销毁都收掉它名下的全部租约——renderer 崩溃时来不及还，不能让那份文件永远写不了。
 *   4. **保存换 inode 要重绑**（2026-12-21 二轮）：保存走「临时文件 + rename」，落盘后
 *      磁盘上那份是新 inode；租约还挂旧身份的话，第二个窗口拿新 inode 来 open 会
 *      认为没人持有、拿到 writable 并发保存。保存成功后按新 stat 身份重绑同一条租约
 *      （`rebind`），agent 的编辑查找再用路径兜底（`findByIdentity`）。
 *   5. **同一窗口的 open 按到达次序串行**（`SerialQueue`）：并发 / StrictMode 的两次
 *      open 若反序处理，旧那次会给出租约里**最新的**令牌，而它的结果已经被 renderer
 *      丢掉——活令牌没人认、还留着一个过期的。串行化让最后一次 open 拿到最后的令牌。
 *
 * 纯模块：不 import electron；`watch` 只要一个最小的事件面（真 webContents 与测试里的
 * 假对象都满足），`node --test` 直接可测。
 */
import { realpath, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";

/** 一份文档的文件身份：`key` 用来认「是不是同一份」，`path` 是 realpath 之后的正规路径 */
export interface DocxIdentity {
  key: string;
  path: string;
}

/** 租约持有者：哪个窗口（webContents）+ 它打开文档时所在的会话 / 工作区 */
export interface DocxLeaseOwner {
  webContentsId: number;
  sessionId: string | null;
  workspaceId: string | null;
}

export interface DocxLease {
  /** 文件身份（见 `docxIdentity`） */
  key: string;
  /** realpath 之后的文档路径（给日志与提示用） */
  path: string;
  /** 还权令牌：open 时发给 renderer，保存 / 还权都带着它 */
  leaseId: string;
  owner: DocxLeaseOwner;
}

/** `acquire` 的结果：`granted:false` 时 `lease` 是当前持有者，界面据此说「另一个窗口在编辑」 */
export interface DocxLeaseGrant {
  granted: boolean;
  lease: DocxLease;
}

/** 主进程要盯的最小 WebContents 面（不引 electron 的类型，测试给假对象） */
export interface DocxLeaseContents {
  readonly id: number;
  once(event: "destroyed", listener: () => void): unknown;
  on(event: "render-process-gone", listener: () => void): unknown;
  on(event: "did-start-navigation", listener: (...args: unknown[]) => void): unknown;
}

/** 路径身份的兜底（拿不到 inode 的文件系统 / 测试直接喂字符串）：Windows 上不分大小写 */
export function docxPathKey(real: string): string {
  const normalized = real.replace(/\\/g, "/");
  return `path:${process.platform === "win32" ? normalized.toLowerCase() : normalized}`;
}

/**
 * 一份文档的身份。文件不在磁盘上（打开那一刻已被删 / 改名）回 null——调用方按
 * `invalid(missing)` / `conflict(missing)` 处理，不拿一个假 key 去登记租约。
 *
 * `dev:ino` 用 BigInt 读：NTFS 的文件索引是 64 位，number 会丢精度，两份不同的文件
 * 可能撞成同一个 key（真发生过同类事故的机制，见 `docs/ubiquitous-language.md` 的教训）。
 * 劣质文件系统（FAT32 等）报 `ino === 0n`，退回 realpath。
 */
export async function docxIdentity(path: string): Promise<DocxIdentity | null> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return null;
  }
  try {
    const info = await stat(real, { bigint: true });
    if (info.ino !== 0n) return { key: `ino:${info.dev.toString(16)}:${info.ino.toString(16)}`, path: real };
  } catch {
    return null;
  }
  return { key: docxPathKey(real), path: real };
}

/**
 * 保存前的写权判定。`null` = 放行；否则是拒绝原因（两种都回结构化 read-only、一个字节不写）：
 * - `not-owner`：令牌不在 / 不是这个窗口的；
 * - `other-document`：令牌是这个窗口的，但它绑在另一份文档上（同一窗口开着两个标签）。
 */
export function docxSaveDenial(
  leases: Pick<DocxLeaseRegistry, "canWrite" | "get">,
  input: { leaseId: string; webContentsId: number; path: string },
): "not-owner" | "other-document" | null {
  if (!leases.canWrite(input.leaseId, input.webContentsId)) return "not-owner";
  const lease = leases.get(input.leaseId);
  if (lease === undefined) return "not-owner";
  // 按正规路径比（大小写 / 分隔符同一口径），不重新 stat：目标文件在外部被换掉时
  // 仍然走 saveDocxFile 的 hash 冲突，而不是被误判成「不是所有者」
  return docxPathKey(lease.path) === docxPathKey(input.path) ? null : "other-document";
}

/**
 * 写权租约表。持有关系只存内存（应用进程退出就没了——没有要跨会话保留的理由）。
 */export class DocxLeaseRegistry {
  private readonly byKey = new Map<string, DocxLease>();
  private readonly byLeaseId = new Map<string, DocxLease>();
  private readonly watched = new Set<number>();

  /**
   * 申请写权。同一个窗口重复申请（重载 / 重挂载 / StrictMode）总是放行，并换发新令牌——
   * 旧令牌的还权随后到来就是 no-op，不会把新租约收掉。
   */
  acquire(input: { key: string; path: string; owner: DocxLeaseOwner }): DocxLeaseGrant {
    const existing = this.byKey.get(input.key);
    if (existing !== undefined && existing.owner.webContentsId !== input.owner.webContentsId) {
      return { granted: false, lease: existing };
    }
    if (existing !== undefined) this.byLeaseId.delete(existing.leaseId);
    const lease: DocxLease = {
      key: input.key,
      path: input.path,
      leaseId: `docx-lease-${randomUUID()}`,
      owner: { ...input.owner },
    };
    this.byKey.set(lease.key, lease);
    this.byLeaseId.set(lease.leaseId, lease);
    return { granted: true, lease };
  }

  /** 按令牌还权；只有租约还在、且是这个窗口的才真的收掉。幂等。 */
  release(leaseId: string, webContentsId: number): boolean {
    const lease = this.byLeaseId.get(leaseId);
    if (lease === undefined || lease.owner.webContentsId !== webContentsId) return false;
    this.byLeaseId.delete(lease.leaseId);
    if (this.byKey.get(lease.key) === lease) this.byKey.delete(lease.key);
    return true;
  }

  /** 收掉某个窗口名下的全部租约（导航 / 渲染进程崩溃 / 窗口销毁）。返回收掉几条。 */
  releaseByOwner(webContentsId: number): number {
    let released = 0;
    for (const lease of [...this.byLeaseId.values()]) {
      if (lease.owner.webContentsId !== webContentsId) continue;
      this.byLeaseId.delete(lease.leaseId);
      if (this.byKey.get(lease.key) === lease) this.byKey.delete(lease.key);
      released += 1;
    }
    return released;
  }

  /** 按文件身份找当前持有者（agent 的 edit_docx 用它决定把请求送进哪个窗口） */
  find(key: string): DocxLease | undefined {
    return this.byKey.get(key);
  }

  /**
   * 按身份找，身份对不上时退回正规路径。两个理由：
   * - 保存刚刚换过 inode、`rebind` 还没跑的那个微窗口；
   * - 文件在外部被换掉（新的 inode）——路径上的那份租约仍是它的写者，改不动会由
   *   anchor / hash 判失败，不该被当成「没打开」。
   */
  findByIdentity(identity: DocxIdentity): DocxLease | undefined {
    const byKey = this.byKey.get(identity.key);
    if (byKey !== undefined) return byKey;
    const pathKey = docxPathKey(identity.path);
    for (const lease of this.byLeaseId.values()) {
      if (docxPathKey(lease.path) === pathKey) return lease;
    }
    return undefined;
  }

  /**
   * 把一条租约重绑到新的文件身份（保存换 inode 后调用）。令牌与持有者不变——renderer
   * 手里的令牌继续有效。新身份如果与另一条（陈旧）租约相撞，陈旧那条让位：
   * 磁盘上现在只有这一份文件，写者只能是一个。
   */
  rebind(leaseId: string, identity: DocxIdentity): DocxLease | undefined {
    const lease = this.byLeaseId.get(leaseId);
    if (lease === undefined) return undefined;
    if (this.byKey.get(lease.key) === lease) this.byKey.delete(lease.key);
    const clash = this.byKey.get(identity.key);
    if (clash !== undefined && clash !== lease) this.byLeaseId.delete(clash.leaseId);
    lease.key = identity.key;
    lease.path = identity.path;
    this.byKey.set(lease.key, lease);
    return lease;
  }

  /** 按令牌取租约（保存时用它把令牌绑到目标路径，防止拿另一份文档的令牌写这一份） */
  get(leaseId: string): DocxLease | undefined {
    return this.byLeaseId.get(leaseId);
  }

  /** 这个窗口拿着这条令牌时才有写权（保存走这条；令牌不对 = 只读） */
  canWrite(leaseId: string, webContentsId: number): boolean {
    const lease = this.byLeaseId.get(leaseId);
    return lease !== undefined && lease.owner.webContentsId === webContentsId;
  }

  /**
   * 盯住一个窗口的生命周期。同一个 webContents 只挂一次；销毁后再挂会重新登记
   * （它的 id 在 Electron 里不复用，重新登记只影响测试里的假对象）。
   */
  watch(contents: DocxLeaseContents): void {
    if (this.watched.has(contents.id)) return;
    this.watched.add(contents.id);
    const drop = (): void => {
      this.releaseByOwner(contents.id);
    };
    contents.on("render-process-gone", drop);
    contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      // 整页导航 / 刷新才会换掉 renderer 里的那份文档；页内锚点导航不碰它
      if (isMainFrame === true && isInPlace === false) drop();
    });
    contents.once("destroyed", () => {
      drop();
      this.watched.delete(contents.id);
    });
  }
}

/**
 * 按 key 串行化异步任务（`docx:open` 用）：同一窗口对同一份文档的并发打开按**入队次序**
 * 执行，后到的那次一定在最后决定写权。键由调用方给（ipc 用 webContents id + 正规化路径）。
 * 任务抛错不打断队列；队尾结算后清掉键，避免表随路径无限长。
 */
export class SerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}
