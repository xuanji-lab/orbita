/**
 * 添加要等别人把公钥加上，可能等一天：记下这一条，重启也在；起好名字（addNamed）才写进 remote.json。
 * 带邀请码的那一条只记到期时刻，临时钥匙本身在 InviteKeyStore 的文件里。
 * 同一个地址只留一条（端口 22 与不写算同一个，同 sameSshAddress）。坏了也当空，不挡住设置页：里面只有地址与名字，
 * 丢了重新贴一次邀请就是。
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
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

  /** 同一个地址只留一条，位置不变 */
  save(addition: CloudPendingAddition): Promise<CloudPendingAddition[]> {
    return this.mutate((list) => {
      const at = list.findIndex((item) => sameSshAddress(item.ssh, addition.ssh));
      if (at >= 0) return list.map((item, index) => (index === at ? copy(addition) : item));
      return [...list, copy(addition)].slice(-PENDING_MAX);
    });
  }

  /** 临时钥匙用掉了、作废了：这一条留着（还要起名），只是不再带邀请码 */
  clearInvite(ssh: string): Promise<CloudPendingAddition[]> {
    return this.mutate((list) => list.map((item) => (sameSshAddress(item.ssh, ssh) && item.invite !== undefined ? copy({ ...item, invite: undefined }) : item)));
  }

  /** 文件还没有时写进这几条；已经有了（哪怕是空的）不动 */
  async seedIfAbsent(list: readonly CloudPendingAddition[]): Promise<void> {
    try {
      await stat(this.path);
      return;
    } catch {
      await this.mutate(() => list.map(copy));
    }
  }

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

/** 只留契约里的键（调用方多塞的东西不落盘） */
function copy(item: CloudPendingAddition): CloudPendingAddition {
  return {
    ssh: item.ssh,
    name: item.name,
    fingerprints: [...item.fingerprints],
    verified: item.verified,
    ...(item.invite === undefined ? {} : { invite: { expiresAt: item.invite.expiresAt } }),
    ...(item.invitationLines === undefined ? {} : { invitationLines: item.invitationLines.map((line) => ({ kind: line.kind, ssh: line.ssh })) }),
  };
}
