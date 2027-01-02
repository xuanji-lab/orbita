/**
 * 同事的图：版本号与本机存着的不一样才取字节，取回来再按 isPersonPictureBytes 查一遍才存。本机按「list 里看到的版本号」
 * 记，不按字节现算：互联电脑上版本号与文件一时对不上，也不会每 5 秒取一次。
 * 助手明确拒了的（不是连不上）记下，同一个版本号不再试，换了图或重启再试。
 */
import { createHash } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isPersonId } from "../../shared/remote-setup.ts";
import { isPersonPictureBytes, type PersonPictureResult, type PersonPictures } from "../../shared/remote-pictures.ts";
import { writeBytesAtomic, writeJsonAtomic } from "../atomic-write.ts";
import type { RemoteHostConfig } from "./config.ts";
import { callHelper, HelperCallError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";

const VERSION = 1;
const MARK_RE = /^[0-9a-f]{16}$/;
/** 助手 picture-get 一次至多要这么多人（helper.ts 的 MAX_PICTURE_IDS） */
const GET_BATCH = 64;

function pictureMark(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/**
 * list 名册里的一个人与他的图的版本号（没有图是 null；老助手不回这个键，也是 null）。
 * at：有图时是那张图设的时候；没有图时是有人按了「去掉」的时候，没有这条记录（老客户端去掉的、老助手、文件丢了）是 null。老助手都不回
 */
interface PictureMark {
  id: string;
  picture: string | null;
  at: number | null;
}

function parsePictureMarks(raw: unknown): PictureMark[] {
  const out: PictureMark[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry !== "object" || entry === null) continue;
    const id: unknown = Reflect.get(entry, "id");
    const picture: unknown = Reflect.get(entry, "picture");
    if (!isPersonId(id)) continue;
    const mark = typeof picture === "string" && MARK_RE.test(picture) ? picture : null;
    const at: unknown = Reflect.get(entry, mark !== null ? "pictureAt" : "pictureRemovedAt");
    out.push({ id, picture: mark, at: Number.isSafeInteger(at) && (at as number) >= 0 ? (at as number) : null });
  }
  return out;
}

/** 本机这一份：一张图；我按过「去掉」；或者这台装好以后从来没有过图（empty）。at = 设图 / 去掉的时候，不知道是 null */
export type MineSide = { kind: "picture"; mark: string; at: number | null } | { kind: "removed"; at: number | null } | { kind: "empty" };

/** 互联电脑上我的那张（mark null = 没有；这时 at 不是 null 才是有人按了「去掉」） */
export interface ThereSide {
  mark: string | null;
  at: number | null;
}

/** agree = 两边一样；push = 把本机这一份传上去；adopt = 拿那边的当本机的 */
export type MineStep = "agree" | "push" | "adopt";

/**
 * base 是上一次和这台互联电脑对上的那一份（undefined = 从没对上过）。
 * 从没有过图的这一台不会去删那边的图：拿那边的。上次对上之后只有一边变了，听变了的那边；
 * 两边都变了、或从没对上过，两边的时间都知道时后设的那张算数，不知道就传本机的。
 * 那边没有图却没有「去掉」的记录：不是谁按的，传本机的回去；有记录也要比本机这一份晚才跟着去掉。
 */
export function mineStepOf(local: MineSide, there: ThereSide, base: string | null | undefined): MineStep {
  const localMark = local.kind === "picture" ? local.mark : null;
  if (there.mark === localMark) return "agree";
  if (there.mark === null) {
    const removedAt = there.at;
    if (removedAt === null || there.mark === base) return "push";
    const localAt = local.kind === "empty" ? null : local.at;
    if (localAt !== null) return removedAt > localAt ? "adopt" : "push";
    return base !== undefined && localMark === base ? "adopt" : "push";
  }
  if (local.kind === "empty") return "adopt";
  if (base !== undefined) {
    if (there.mark === base) return "push";
    if (localMark === base) return "adopt";
  }
  if (there.at !== null && local.at !== null && there.at > local.at) return "adopt";
  return "push";
}

const STATE_VERSION = 1;

interface Cached {
  mark: string;
  /** null = 名册记着版本号、但助手没给出过得了检查的字节（不再为同一个版本号去取） */
  bytes: Buffer | null;
}

interface HostCache {
  name: string;
  people: Map<string, Cached>;
}

interface PersonPictureStoreDeps {
  dir: string;
  onChange?: (pictures: PersonPictures) => void;
  /** 我的图换了 / 去掉了：立刻同步一次（把它传到各台互联电脑） */
  requestSync?: () => void;
  now?: () => number;
}

interface MineState {
  at: number | null;
  removed: boolean;
  /** host.id → 上次和那台对上的那一份（null = 两边都没有图） */
  synced: Map<string, string | null>;
}

export class PersonPictureStore {
  private readonly deps: PersonPictureStoreDeps;
  private loading: Promise<void> | null = null;
  private mine: { bytes: Buffer; mark: string } | null = null;
  /** 本机那个文件在、却读不出或不是图：这一次运行里不拿它当「没有图」，既不传也不拿别处的盖它 */
  private unreadable: string | null = null;
  private readonly hosts = new Map<string, HostCache>();
  /** host.id → 助手拒过的那一次（我的版本号，或 "none" = 去掉） */
  private readonly refused = new Map<string, string>();
  /** host.id → 想拿来当本机这一份、助手却没给出字节的那个版本号（老助手、文件坏了）：同一个版本号不再取 */
  private readonly missed = new Map<string, string>();
  private state: MineState = { at: null, removed: false, synced: new Map() };
  /** 本机这一份每变一次加一：从互联电脑取图的那一会儿人自己换了图，取回来的不再覆盖 */
  private generation = 0;
  private mineTurn: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();
  private stateWrites: Promise<void> = Promise.resolve();

  constructor(deps: PersonPictureStoreDeps) {
    this.deps = deps;
  }

  private get minePath(): string {
    return join(this.deps.dir, "remote-picture.bin");
  }

  private get cachePath(): string {
    return join(this.deps.dir, "remote-pictures.json");
  }

  private get statePath(): string {
    return join(this.deps.dir, "remote-picture-state.json");
  }

  /** 换成互联电脑上那张之前，本机原来那张留在这里 */
  private get previousPath(): string {
    return join(this.deps.dir, "remote-picture.previous.bin");
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async loadState(): Promise<void> {
    const raw: unknown = await readFile(this.statePath, "utf8")
      .then((text) => JSON.parse(text) as unknown)
      .catch(() => null);
    const valid = typeof raw === "object" && raw !== null && Reflect.get(raw, "version") === STATE_VERSION;
    const synced = new Map<string, string | null>();
    const rawSynced: unknown = valid ? Reflect.get(raw, "synced") : null;
    if (typeof rawSynced === "object" && rawSynced !== null) {
      for (const [hostId, mark] of Object.entries(rawSynced)) {
        if (mark === null || (typeof mark === "string" && MARK_RE.test(mark))) synced.set(hostId, mark);
      }
    }
    const count = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null);
    const rawMine: unknown = valid ? Reflect.get(raw, "mine") : null;
    const rawRemoved: unknown = valid ? Reflect.get(raw, "removed") : null;
    if (this.mine === null && this.unreadable === null && typeof rawMine === "object" && rawMine !== null) {
      console.warn(`[remote] 记录里我设过图（${String(Reflect.get(rawMine, "mark"))}），${this.minePath} 却不在了；互联电脑上有就拿回来`);
    }
    if (this.mine !== null) {
      const recorded = typeof rawMine === "object" && rawMine !== null && Reflect.get(rawMine, "mark") === this.mine.mark;
      const at = recorded ? count(Reflect.get(rawMine, "at")) : await stat(this.minePath).then((info) => Math.floor(info.mtimeMs), () => null);
      this.state = { at, removed: false, synced };
      return;
    }
    if (typeof rawRemoved === "object" && rawRemoved !== null) {
      this.state = { at: count(Reflect.get(rawRemoved, "at")), removed: true, synced };
      return;
    }
    this.state = { at: null, removed: false, synced };
  }

  private saveState(): Promise<void> {
    const value = {
      version: STATE_VERSION,
      mine: this.mine === null ? null : { mark: this.mine.mark, at: this.state.at },
      removed: this.mine === null && this.state.removed ? { at: this.state.at } : null,
      synced: Object.fromEntries(this.state.synced),
    };
    this.stateWrites = this.stateWrites.then(() => writeJsonAtomic(this.statePath, value)).catch((error: unknown) => {
      console.warn(`[remote] 我的图的记录写不进去：${error instanceof Error ? error.message : String(error)}`);
    });
    return this.stateWrites;
  }

  private localSide(): MineSide {
    if (this.mine !== null) return { kind: "picture", mark: this.mine.mark, at: this.state.at };
    return this.state.removed ? { kind: "removed", at: this.state.at } : { kind: "empty" };
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      const mine = await readFile(this.minePath).catch((error: unknown) => {
        const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : null;
        if (code !== "ENOENT") this.unreadable = error instanceof Error ? error.message : String(error);
        return null;
      });
      const size = mine?.length ?? 0;
      if (mine !== null && isPersonPictureBytes(mine)) this.mine = { bytes: mine, mark: pictureMark(mine) };
      else if (mine !== null) this.unreadable = `${size} bytes, not a picture within the limits`;
      if (this.unreadable !== null) console.warn(`[remote] 我的图 ${this.minePath} 读不出：${this.unreadable}；这次运行不传、不换它`);
      await this.loadState();
      const raw: unknown = await readFile(this.cachePath, "utf8")
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => null);
      if (typeof raw !== "object" || raw === null || Reflect.get(raw, "version") !== VERSION) return;
      const hosts: unknown = Reflect.get(raw, "hosts");
      if (typeof hosts !== "object" || hosts === null) return;
      for (const [hostId, value] of Object.entries(hosts)) {
        const name: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "name") : null;
        const people: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "people") : null;
        if (typeof name !== "string" || name === "" || typeof people !== "object" || people === null) continue;
        const cache: HostCache = { name, people: new Map() };
        for (const [personId, entry] of Object.entries(people)) {
          const mark: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "mark") : null;
          const data: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "data") : null;
          if (!isPersonId(personId) || typeof mark !== "string" || !MARK_RE.test(mark)) continue;
          const bytes = typeof data === "string" ? Buffer.from(data, "base64") : null;
          cache.people.set(personId, { mark, bytes: bytes !== null && isPersonPictureBytes(bytes) ? bytes : null });
        }
        this.hosts.set(hostId, cache);
      }
    })();
    return this.loading;
  }

  async view(): Promise<PersonPictures> {
    await this.load();
    return this.snapshot();
  }

  private snapshot(): PersonPictures {
    const people: PersonPictures["people"] = [];
    for (const cache of this.hosts.values()) {
      for (const [personId, entry] of cache.people) {
        if (entry.bytes !== null) people.push({ host: cache.name, personId, bytes: entry.bytes });
      }
    }
    return { mine: this.mine?.bytes ?? null, people };
  }

  async setMine(bytes: Uint8Array): Promise<PersonPictureResult> {
    if (!isPersonPictureBytes(bytes)) return { ok: false, failure: "invalid", detail: "picture must be PNG, JPEG or WebP and at most the size limit" };
    await this.load();
    const copy = Buffer.from(bytes);
    await writeBytesAtomic(this.minePath, copy);
    this.unreadable = null;
    this.mine = { bytes: copy, mark: pictureMark(copy) };
    this.state.at = this.now();
    this.state.removed = false;
    return this.mineChanged();
  }

  async clearMine(): Promise<PersonPictureResult> {
    await this.load();
    await rm(this.minePath, { force: true });
    console.warn("[remote] 我的图：按了「去掉」，本机删了，互联电脑上的同步时去掉");
    this.unreadable = null;
    this.mine = null;
    this.state.at = this.now();
    this.state.removed = true;
    return this.mineChanged();
  }

  private async mineChanged(): Promise<PersonPictureResult> {
    this.generation += 1;
    this.refused.clear();
    this.missed.clear();
    await this.saveState();
    const pictures = this.snapshot();
    this.deps.onChange?.(pictures);
    this.deps.requestSync?.();
    return { ok: true, pictures };
  }

  async dropHost(hostId: string): Promise<void> {
    await this.load();
    this.refused.delete(hostId);
    this.missed.delete(hostId);
    if (this.state.synced.delete(hostId)) await this.saveState();
    if (this.hosts.delete(hostId)) await this.changed();
  }

  /**
   * 出了错不往外抛：侧栏同步不因为图失败，下一次同步再来。
   * live = 互联此刻还开着：同步的半路关了，这一轮取回来的一样都不落盘（记录、缓存、本机的图），开回来下一轮再对
   */
  async syncHost(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, rawPeople: unknown, live: () => boolean = () => true): Promise<void> {
    if (!live()) return;
    await this.load();
    const marks = parsePictureMarks(rawPeople);
    try {
      await this.inMineTurn(() => this.reconcileMine(exec, host, helperPath, marks, live));
    } catch (error) {
      console.warn(`[remote] ${host.name}：传头像没成：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await this.fetchOthers(exec, host, helperPath, marks, live);
    } catch (error) {
      console.warn(`[remote] ${host.name}：取同事的头像没成：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 几台互联电脑同时同步：一台一台地对，拿了第一台上的图，下一台看到的就是本机有图 */
  private inMineTurn(task: () => Promise<void>): Promise<void> {
    const next = this.mineTurn.then(task);
    this.mineTurn = next.catch(() => undefined);
    return next;
  }

  private async syncedTo(hostId: string, mark: string | null, live: () => boolean): Promise<void> {
    if (this.state.synced.has(hostId) && this.state.synced.get(hostId) === mark) return;
    if (!live()) return;
    this.state.synced.set(hostId, mark);
    await this.saveState();
  }

  private async reconcileMine(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, marks: readonly PictureMark[], live: () => boolean): Promise<void> {
    if (host.me === null || this.unreadable !== null) return;
    const meId = host.me.id;
    const there = marks.find((mark) => mark.id === meId);
    if (there === undefined) return;
    const local = this.localSide();
    const step = mineStepOf(local, { mark: there.picture, at: there.at }, this.state.synced.get(host.id));
    if (step === "agree") {
      this.refused.delete(host.id);
      await this.syncedTo(host.id, there.picture, live);
      return;
    }
    if (step === "adopt") {
      await this.adoptMine(exec, host, helperPath, there, live);
      return;
    }
    const mine = this.mine;
    const want = mine?.mark ?? null;
    const attempt = want ?? "none";
    if (this.refused.get(host.id) === attempt) return;
    if (mine === null) console.warn(`[remote] ${host.name}：去掉我在那台上的图（本机记着按过「去掉」）`);
    try {
      if (mine === null) {
        const args = { identityId: meId, ...(this.state.at === null ? {} : { at: this.state.at }) };
        await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "picture-remove", args });
      }
      else {
        const args = { identityId: meId, data: mine.bytes.toString("base64"), ...(this.state.at === null ? {} : { at: this.state.at }) };
        await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "picture-set", args });
      }
    } catch (error) {
      if (error instanceof HelperCallError) this.refused.set(host.id, attempt);
      throw error;
    }
    await this.syncedTo(host.id, want, live);
  }

  /** 拿互联电脑上那一份当本机的；本机原来有图就先留一份在 previousPath，不悄悄丢掉 */
  private async adoptMine(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, there: PictureMark, live: () => boolean): Promise<void> {
    const generation = this.generation;
    let bytes: Buffer | null = null;
    if (there.picture !== null) {
      if (this.missed.get(host.id) === there.picture) return;
      const data = await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "picture-get", args: { ids: [there.id] } });
      const raw: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "pictures") : null;
      for (const entry of Array.isArray(raw) ? raw : []) {
        if (typeof entry !== "object" || entry === null || Reflect.get(entry, "id") !== there.id) continue;
        const encoded: unknown = Reflect.get(entry, "data");
        const got = typeof encoded === "string" ? Buffer.from(encoded, "base64") : null;
        if (got !== null && isPersonPictureBytes(got) && pictureMark(got) === there.picture) bytes = got;
      }
      if (bytes === null) {
        this.missed.set(host.id, there.picture);
        return;
      }
    }
    if (generation !== this.generation || !live()) return;
    if (this.mine !== null) await writeBytesAtomic(this.previousPath, this.mine.bytes);
    // 留底之后、换本机的图之前再问一次；换了图，记录（saveState）跟着写，两样不分开
    if (generation !== this.generation || !live()) return;
    if (bytes === null) {
      console.warn(`[remote] ${host.name}：另一台上按了「去掉」，本机的图也去掉${this.mine === null ? "" : "（原来那张留在 remote-picture.previous.bin）"}`);
      await rm(this.minePath, { force: true });
      this.mine = null;
      this.state.removed = true;
    } else {
      await writeBytesAtomic(this.minePath, bytes);
      this.mine = { bytes, mark: pictureMark(bytes) };
      this.state.removed = false;
    }
    this.state.at = there.at ?? this.now();
    this.state.synced.set(host.id, there.picture);
    this.generation += 1;
    this.refused.clear();
    this.missed.clear();
    await this.saveState();
    if (!live()) return;
    this.deps.onChange?.(this.snapshot());
    this.deps.requestSync?.();
  }

  private async fetchOthers(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, marks: readonly PictureMark[], live: () => boolean): Promise<void> {
    const meId = host.me?.id ?? null;
    const known = this.hosts.get(host.id);
    const cache: HostCache = { name: known?.name ?? host.name, people: new Map(known?.people ?? []) };
    let dirty = known === undefined || cache.name !== host.name;
    cache.name = host.name;
    const wanted = new Map<string, string>();
    for (const mark of marks) {
      if (mark.id === meId || mark.picture === null) continue;
      wanted.set(mark.id, mark.picture);
    }
    for (const personId of [...cache.people.keys()]) {
      if (!wanted.has(personId)) {
        cache.people.delete(personId);
        dirty = true;
      }
    }
    const stale = [...wanted].filter(([personId, mark]) => cache.people.get(personId)?.mark !== mark).map(([personId]) => personId);
    for (let at = 0; at < stale.length; at += GET_BATCH) {
      const ids = stale.slice(at, at + GET_BATCH);
      const data = await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "picture-get", args: { ids } });
      const got = new Map<string, Buffer>();
      const raw: unknown = typeof data === "object" && data !== null ? Reflect.get(data, "pictures") : null;
      for (const entry of Array.isArray(raw) ? raw : []) {
        if (typeof entry !== "object" || entry === null) continue;
        const id: unknown = Reflect.get(entry, "id");
        const encoded: unknown = Reflect.get(entry, "data");
        if (typeof id !== "string" || !ids.includes(id) || typeof encoded !== "string") continue;
        const bytes = Buffer.from(encoded, "base64");
        if (isPersonPictureBytes(bytes)) got.set(id, bytes);
      }
      for (const id of ids) {
        const mark = wanted.get(id);
        if (mark !== undefined) cache.people.set(id, { mark, bytes: got.get(id) ?? null });
      }
      dirty = true;
    }
    if (!live()) return;
    this.hosts.set(host.id, cache);
    if (dirty) await this.changed();
  }

  private async changed(): Promise<void> {
    this.deps.onChange?.(this.snapshot());
    const hosts: Record<string, { name: string; people: Record<string, { mark: string; data: string | null }> }> = {};
    for (const [hostId, cache] of this.hosts) {
      const people: Record<string, { mark: string; data: string | null }> = {};
      for (const [personId, entry] of cache.people) people[personId] = { mark: entry.mark, data: entry.bytes?.toString("base64") ?? null };
      hosts[hostId] = { name: cache.name, people };
    }
    const value = { version: VERSION, hosts };
    this.writes = this.writes.then(() => writeJsonAtomic(this.cachePath, value)).catch((error: unknown) => {
      console.warn(`[remote] 头像缓存写不进去：${error instanceof Error ? error.message : String(error)}`);
    });
    await this.writes;
  }
}
