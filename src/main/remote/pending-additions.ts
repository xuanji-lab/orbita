/**
 * 还没加完的互联电脑（2026-12-24，契约在 shared/remote-setup.ts 的 CloudPendingAddition）：本机 <配置目录>/remote-pending.json。
 *
 * 添加要等别人把公钥加上，可能等一天：找到互联电脑之后记下这一条，重启 Orbita 也在，设置 › 互联里是一行「还没加完」。
 * 起好名字（addNamed）才写进 remote.json，同时忘掉这一条；不加了也忘掉它。
 * - 同一个地址只留一条（端口 22 与不写算同一个，同 sameSshAddress）：再存一次就是更新，位置不变；
 * - 文件不在 = 空；坏了（不是 JSON、形状不对）也当空，不因为它挡住设置页——里面只有地址与名字，丢了重新贴一次邀请就是；
 *   形状不对的那几条单独丢掉，其余照用；
 * - 写：同目录临时文件写完 fsync 再 rename（原子写），按文件一条写入链串行。
 * fixture 开着时用另一个文件（ipc.ts 传路径），合成的地址不混进真的名单。
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { isCloudPendingAddition, sameSshAddress, type CloudPendingAddition } from "../../shared/remote-setup.ts";

/** 至多记这么多条（再多就丢最早的）：防一个失控的调用方把文件写大 */
const PENDING_MAX = 50;

export class PendingAdditionsStore {
  private readonly path: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  async list(): Promise<CloudPendingAddition[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch {
      return [];
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return [];
    }
    const items: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "pending") : null;
    return (Array.isArray(items) ? items : []).filter(isCloudPendingAddition).map(copy);
  }

  /** 记下 / 更新一条（同一个地址只留一条，位置不变）；回整份 */
  save(addition: CloudPendingAddition): Promise<CloudPendingAddition[]> {
    return this.mutate((list) => {
      const at = list.findIndex((item) => sameSshAddress(item.ssh, addition.ssh));
      if (at >= 0) return list.map((item, index) => (index === at ? copy(addition) : item));
      return [...list, copy(addition)].slice(-PENDING_MAX);
    });
  }

  /** 忘掉这个地址的那一条（没有就什么都不变）；回整份 */
  forget(ssh: string): Promise<CloudPendingAddition[]> {
    return this.mutate((list) => list.filter((item) => !sameSshAddress(item.ssh, ssh)));
  }

  private mutate(change: (list: CloudPendingAddition[]) => CloudPendingAddition[]): Promise<CloudPendingAddition[]> {
    const task = this.chain.then(async () => {
      const next = change(await this.list());
      await this.write(next);
      return next;
    });
    this.chain = task.catch(() => undefined);
    return task;
  }

  private async write(list: CloudPendingAddition[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ pending: list }, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, this.path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
}

/** 只留契约里的四个键（调用方多塞的东西不落盘） */
function copy(item: CloudPendingAddition): CloudPendingAddition {
  return { ssh: item.ssh, name: item.name, fingerprints: [...item.fingerprints], verified: item.verified };
}
