/**
 * 人的头像图（契约见 shared/remote-pictures.ts）：本机这一份、传到各台互联电脑、取同事的图并存在本机。
 *
 * 落盘（都在 <configDir> 下，原子写）：
 * - remote-picture.bin：我的图（渲染进程裁好、缩好的字节）；没有这个文件 = 没设图；
 * - remote-pictures.json：从各台互联电脑取到的同事的图（按 remote.json 的 host.id 分），连不上的互联电脑照样画上次的。
 *
 * 跟着侧栏同步走（source.ts 的 syncHost，每台互联电脑 list 之后调 syncHost）：
 * - list 回的名册每条带图的版本号（字节 sha256 的前 16 位）。我那一条与本机的不一样就传（picture-set）或删（picture-remove）——
 *   连不上的这次不传，下次连上自然再比一次；新加入、起名的那台起名之后的第一次同步就传上去；
 * - 同事那几条：版本号与本机存着的不一样才 picture-get 取字节，取回来的再按 isPersonPictureBytes 查一遍才存。
 *   本机存的按「list 里看到的版本号」记，不按字节现算：互联电脑上版本号与文件一时对不上，也不会每 5 秒取一次；
 * - 助手明确拒了的（不是连不上）记下，同一个版本号不再试，换了图或重启再试。
 */
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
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

/** list 名册里的一个人与他的图的版本号（没有图是 null；老助手不回这个键，也是 null） */
interface PictureMark {
  id: string;
  picture: string | null;
}

function parsePictureMarks(raw: unknown): PictureMark[] {
  const out: PictureMark[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry !== "object" || entry === null) continue;
    const id: unknown = Reflect.get(entry, "id");
    const picture: unknown = Reflect.get(entry, "picture");
    if (!isPersonId(id)) continue;
    out.push({ id, picture: typeof picture === "string" && MARK_RE.test(picture) ? picture : null });
  }
  return out;
}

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
  /** 图变了：推给所有窗口 */
  onChange?: (pictures: PersonPictures) => void;
  /** 我的图换了 / 去掉了：立刻同步一次（把它传到各台互联电脑） */
  requestSync?: () => void;
}

export class PersonPictureStore {
  private readonly deps: PersonPictureStoreDeps;
  private loading: Promise<void> | null = null;
  private mine: { bytes: Buffer; mark: string } | null = null;
  private readonly hosts = new Map<string, HostCache>();
  /** host.id → 助手拒过的那一次（我的版本号，或 "none" = 去掉） */
  private readonly refused = new Map<string, string>();
  private writes: Promise<void> = Promise.resolve();

  constructor(deps: PersonPictureStoreDeps) {
    this.deps = deps;
  }

  private get minePath(): string {
    return join(this.deps.dir, "remote-picture.bin");
  }

  private get cachePath(): string {
    return join(this.deps.dir, "remote-pictures.json");
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      const mine = await readFile(this.minePath).catch(() => null);
      if (mine !== null && isPersonPictureBytes(mine)) this.mine = { bytes: mine, mark: pictureMark(mine) };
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
    this.mine = { bytes: copy, mark: pictureMark(copy) };
    return this.mineChanged();
  }

  async clearMine(): Promise<PersonPictureResult> {
    await this.load();
    await rm(this.minePath, { force: true });
    this.mine = null;
    return this.mineChanged();
  }

  private mineChanged(): PersonPictureResult {
    this.refused.clear();
    const pictures = this.snapshot();
    this.deps.onChange?.(pictures);
    this.deps.requestSync?.();
    return { ok: true, pictures };
  }

  /** 一台互联电脑从配置里移除了：它的图不再画 */
  async dropHost(hostId: string): Promise<void> {
    await this.load();
    this.refused.delete(hostId);
    if (this.hosts.delete(hostId)) await this.changed();
  }

  /**
   * 一台互联电脑同步上了（list 之后）：我的图与它记着的对齐，同事的图按版本号取新的。
   * 出了错不往外抛：侧栏同步不因为图失败，下一次同步再来
   */
  async syncHost(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, rawPeople: unknown): Promise<void> {
    await this.load();
    const marks = parsePictureMarks(rawPeople);
    try {
      await this.pushMine(exec, host, helperPath, marks);
    } catch (error) {
      console.warn(`[remote] ${host.name}：传头像没成：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await this.fetchOthers(exec, host, helperPath, marks);
    } catch (error) {
      console.warn(`[remote] ${host.name}：取同事的头像没成：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async pushMine(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, marks: readonly PictureMark[]): Promise<void> {
    if (host.me === null) return;
    const meId = host.me.id;
    const there = marks.find((mark) => mark.id === meId);
    if (there === undefined) return;
    const want = this.mine?.mark ?? null;
    if (there.picture === want) {
      this.refused.delete(host.id);
      return;
    }
    const attempt = want ?? "none";
    if (this.refused.get(host.id) === attempt) return;
    const mine = this.mine;
    try {
      if (mine === null) await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "picture-remove", args: { identityId: meId } });
      else await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "picture-set", args: { identityId: meId, data: mine.bytes.toString("base64") } });
    } catch (error) {
      if (error instanceof HelperCallError) this.refused.set(host.id, attempt);
      throw error;
    }
  }

  private async fetchOthers(exec: SshExecutor, host: RemoteHostConfig, helperPath: string, marks: readonly PictureMark[]): Promise<void> {
    const meId = host.me?.id ?? null;
    const cache = this.hosts.get(host.id) ?? { name: host.name, people: new Map<string, Cached>() };
    let dirty = !this.hosts.has(host.id) || cache.name !== host.name;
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
