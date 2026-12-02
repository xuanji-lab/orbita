/**
 * 新内核（pi-durable）的主进程侧：开轮命令能不能交给 kernel、会话「住在新内核」的标记、删会话时连带删库。
 * **纯模块**（不 import electron，fork 由 index.ts 注入），`node --test` 直接测。
 *
 * 对话主循环（根会话、子会话、自动化开的轮）都由 kernel 进程跑（第一次交给它时在 meta 上记 DurableMark）；
 * 子会话与父同库（一棵树一库，root = 父）。本子编辑类操作（回退 / 撤销 / 分支的源 / 挪工作区）：住在新内核里的会话
 * 交给新内核，其余（还没在新内核里跑过的旧会话）由 agent 进程编辑 pi 本子——它下次发消息时按编辑后的本子迁。
 */
import { access, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DurableMark, SessionMeta } from "../../shared/session.ts";
import { durableBookRef, isDurableBookRef, isStrayDurableBookRef, KERNEL_LIBRARY_NAME, kernelLibraryName, migrationFailureKind, type KernelTurnResult } from "../../shared/kernel.ts";
import type { KernelChild, KernelLane, KernelRoute } from "./host-core.ts";

/** 迁移失败：只读 */
function migrationFailedMessage(reason: string): string {
  return `Moving this conversation into the durable kernel failed (${reason}). It is read-only; the original file is untouched.`;
}

/**
 * 这条会话是不是「本子本身迁不了」而只读：只认 migrationFailureKind 认得出的三类（换多少次都一样）。
 * 以前的版本把一次性的失败（库打不开、原件找不到）也记成 failed，那些不算——下一句照常再试，落定时标记被清掉（markSettled）。
 */
function unmigratable(meta: SessionMeta | null): string | null {
  const failed = meta?.durable?.failed;
  return failed !== undefined && migrationFailureKind(failed) !== null ? failed : null;
}

/**
 * 这一轮能不能开：本子迁不了的只读（返回拒绝原因）；其余（根会话、子会话、全新的会话）都交给新内核（null）。
 */
export function turnRefusal(meta: SessionMeta | null): string | null {
  const failed = unmigratable(meta);
  return failed === null ? null : migrationFailedMessage(failed);
}

/**
 * 本子编辑交给谁：住在新内核里的会话 → kernel（迁移失败过的只读，拒绝）；还没在新内核里跑过的旧会话
 * → agent 进程编辑 pi 本子（它下次发消息时按编辑后的本子迁，见 KernelPool 的指纹重迁）。
 */
export function editRouteFor(meta: SessionMeta | null, sessionId: string): KernelRoute | { refuse: string } {
  if (meta?.durable === undefined) return { to: "legacy" };
  const failed = unmigratable(meta);
  if (failed !== null) return { refuse: migrationFailedMessage(failed) };
  return { to: "kernel", root: libraryRoot(meta, sessionId) };
}

/** 这条会话所在的树根（决定库）：子会话与父同库 */
export function libraryRoot(meta: SessionMeta | null, sessionId: string): string {
  return meta?.parentId ?? sessionId;
}

/** 开轮交给新内核时的标记：第一次接手记 since（会话从此住在新内核里，本子编辑交给 kernel）；已有就原样 */
export function markAdopted(current: DurableMark | undefined, now: number): DurableMark {
  return current ?? { since: now };
}

/**
 * 一轮落定：本子迁不了就记原因（会话回落只读）；别的结局里若还挂着以前记下的失败（旧版本把一次性的失败也记了），
 * 清掉——这一轮已经走到了迁移之后，或者只是又一次一次性的失败。没有可清的就原样返回（不写盘）。
 */
export function markSettled(current: DurableMark | undefined, result: KernelTurnResult, now: number): DurableMark {
  const mark = current ?? { since: now };
  if (!result.ok && result.migrationFailed === true) return { ...mark, failed: result.reason };
  if (mark.failed === undefined) return mark;
  const { failed: _cleared, ...rest } = mark;
  return rest;
}

/** 主进程给 KernelHost 的依赖：会话 meta 的读与改、kernel 进程的拉起、孤儿善后 */
export interface KernelHostDeps {
  readMeta: (sessionId: string) => Promise<SessionMeta | null>;
  /** 改 meta 的本子引用（把旧版改坏的 durable 引用改回规范写法） */
  setPiSessionFile: (sessionId: string, piSessionFile: string) => Promise<void>;
  updateDurable: (sessionId: string, change: (current: DurableMark | undefined) => DurableMark | undefined) => Promise<void>;
  fork: () => KernelChild;
  reap: () => void;
  now?: () => number;
  /** 闲置回收的时长（缺席 = KERNEL_IDLE_RECYCLE_MS） */
  idleRecycleMs?: number;
}

/**
 * kernel 进程闲置多久回收：剧本要求碰过大会话后闲置 5 分钟常驻 ≤ 300 MB，进程的高水位不还给系统（V8 与分配器），
 * 只有结束进程才归零；2 分钟留了「刚答完又追问一句」的热身，又远在 5 分钟之内。
 */
const KERNEL_IDLE_RECYCLE_MS = 2 * 60 * 1000;

/** 开发 / 验收用：环境变量 ORBITA_KERNEL_IDLE_MS 覆盖回收时长（正整数毫秒；别的值不认） */
export function kernelIdleRecycleMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["ORBITA_KERNEL_IDLE_MS"];
  const value = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : KERNEL_IDLE_RECYCLE_MS;
}

export class KernelHost {
  private readonly dir: string;

  /** dir：库目录（`<userData>/durable`） */
  constructor(dir: string) {
    this.dir = dir;
  }

  /**
   * 删一棵会话树的库文件、WAL 两个旁文件与墓碑（kernel 进程没开着这个库时用；开着时 host 先让它关库再删）。库不在也算成功。
   */
  async drop(library: string): Promise<void> {
    if (!KERNEL_LIBRARY_NAME.test(library)) throw new Error(`invalid library name "${library}"`);
    for (const suffix of ["", "-wal", "-shm", ".purge.json"]) await rm(join(this.dir, `${library}${suffix}`), { force: true });
  }

  /**
   * 退回旧版再升回来：新版里新建的会话被旧版把引用改成了 `<目录>/durable:<id>`（isStrayDurableBookRef），旧版写 meta 时
   * 还丢了 durable 标记。只要这棵树的库还在，就按住在新内核里的会话认回来：meta 的引用改回 `durable:<id>`、补上标记。
   * 返回认回之后的 meta；不用认（或库已经不在）原样返回——库不在时引用照旧当旧本子路径，迁不到就是一次性的失败（不转只读）。
   * `stray` 另给调用方手里那份引用（renderer 发来的命令带的是它自己缓存的 meta）：两者任一是改坏的写法都认。
   */
  private async reclaimStrayRef(deps: KernelHostDeps, meta: SessionMeta | null, sessionId: string, stray: string | undefined, now: number): Promise<SessionMeta | null> {
    const ref = meta?.piSessionFile ?? stray;
    const strayMeta = meta?.piSessionFile != null && isStrayDurableBookRef(meta.piSessionFile, sessionId);
    const strayCommand = stray !== undefined && isStrayDurableBookRef(stray, sessionId);
    if (ref == null || (!strayMeta && !strayCommand)) return meta;
    const root = libraryRoot(meta, sessionId);
    try {
      await access(join(this.dir, kernelLibraryName(root)));
    } catch {
      return meta;
    }
    if (meta === null) return meta;
    if (strayMeta) {
      await deps.setPiSessionFile(sessionId, durableBookRef(sessionId));
      console.warn(`[kernel] ${sessionId} 的本子引用被旧版改成了 ${meta.piSessionFile ?? ""}，库还在，改回 ${durableBookRef(sessionId)}`);
    }
    await deps.updateDurable(sessionId, (current) => markAdopted(current, now));
    return { ...meta, piSessionFile: durableBookRef(sessionId), durable: markAdopted(meta.durable, now) };
  }

  /** 交给 AgentHost 的新内核那条道 */
  lane(deps: KernelHostDeps): KernelLane {
    const now = deps.now ?? Date.now;
    return {
      fork: deps.fork,
      dir: this.dir,
      route: async (command) => {
        const read = await deps.readMeta(command.sessionId);
        const meta = await this.reclaimStrayRef(deps, read, command.sessionId, command.piSessionFile, now());
        const refused = turnRefusal(meta);
        if (refused !== null) throw new Error(refused);
        // 全新的会话还没有 meta：首轮 created 之后由 ipc 建 meta 时带上标记（host.durableMark）
        if (meta !== null) await deps.updateDurable(command.sessionId, (current) => markAdopted(current, now()));
        const root = libraryRoot(meta, command.sessionId);
        // 命令里带的还是改坏的写法（renderer 缓存的是改之前的 meta）而 meta 已是规范引用：这一轮按规范引用开
        const fixed =
          command.piSessionFile !== undefined &&
          isStrayDurableBookRef(command.piSessionFile, command.sessionId) &&
          meta?.piSessionFile != null &&
          isDurableBookRef(meta.piSessionFile);
        return { to: "kernel", root, ...(fixed ? { piSessionFile: durableBookRef(command.sessionId) } : {}) };
      },
      editRoute: async (sessionId) => {
        const decision = editRouteFor(await this.reclaimStrayRef(deps, await deps.readMeta(sessionId), sessionId, undefined, now()), sessionId);
        if ("refuse" in decision) throw new Error(decision.refuse);
        return decision;
      },
      settled: (sessionId, result) => {
        void deps.updateDurable(sessionId, (current) => markSettled(current, result, now())).catch((cause: unknown) => console.error("[kernel] 落定标记没写上", sessionId, cause));
      },
      exited: () => deps.reap(),
      idleRecycleMs: deps.idleRecycleMs ?? KERNEL_IDLE_RECYCLE_MS,
    };
  }
}
