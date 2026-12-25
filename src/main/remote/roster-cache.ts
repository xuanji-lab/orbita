/**
 * 以互联电脑上的名册为准，这里只是它的一份旧照片：设置 › 互联 在连不上时照样列成员。
 * 内容没变时至多一分钟写一次（只为刷新「上次看到」的时刻）。path = null 时只在内存里（测试）。
 */
import { readFile } from "node:fs/promises";
import { parseCloudLines } from "../../shared/remote-line.ts";
import {
  ROSTER_MAX,
  isPersonId,
  isPersonName,
  parseCloudLineReport,
  parseCloudOs,
  parseCloudRoute,
  type CloudMember,
  type CloudOs,
  type CloudRoster,
  type CloudRoute,
} from "../../shared/remote-setup.ts";
import { writeJsonAtomic } from "../atomic-write.ts";

/** 文件格式版本：改了存的东西就加一，旧的一律当没有 */
const VERSION = 1;

const REFRESH_MS = 60_000;

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/** 一个人：过了 ssh 边界或读自磁盘，都再校验一遍；坏的回 null */
function parseMember(raw: unknown): CloudMember | null {
  if (!isRecord(raw)) return null;
  const id: unknown = Reflect.get(raw, "id");
  const name: unknown = Reflect.get(raw, "name");
  if (!isPersonId(id) || !isPersonName(name)) return null;
  return {
    id,
    name,
    // 老助手不回这几项：当没有标记、没记过钥匙（新客户端总是上传自己的助手，实际上碰不到）
    manager: Reflect.get(raw, "manager") === true,
    mayInvite: Reflect.get(raw, "mayInvite") === true,
    hasKey: Reflect.get(raw, "hasKey") === true,
    ...lineOf(Reflect.get(raw, "line")),
  };
}

function lineOf(raw: unknown): Pick<CloudMember, "line"> {
  const line = parseCloudLineReport(raw);
  return line === null ? {} : { line };
}

export function parseMembers(raw: unknown): CloudMember[] {
  const out: CloudMember[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(raw) ? raw.slice(0, ROSTER_MAX) : []) {
    const member = parseMember(item);
    if (member === null || seen.has(member.id)) continue;
    seen.add(member.id);
    out.push(member);
  }
  return out;
}

function parseRoster(raw: unknown): CloudRoster | null {
  if (!isRecord(raw)) return null;
  const seenAt: unknown = Reflect.get(raw, "seenAt");
  if (typeof seenAt !== "number" || !Number.isFinite(seenAt) || seenAt <= 0) return null;
  const roster: CloudRoster = { people: parseMembers(Reflect.get(raw, "people")), seenAt, os: parseCloudOs(Reflect.get(raw, "os")) };
  if (!("route" in raw)) return roster;
  const route: unknown = Reflect.get(raw, "route");
  const lines = parseCloudLines(Reflect.get(raw, "lines"));
  return { ...roster, route: route === null ? null : parseCloudRoute(route), ...(lines === null ? {} : { lines }) };
}

function withFirst(lines: readonly CloudRoute[], route: CloudRoute): CloudRoute[] {
  return parseCloudLines([route, ...lines.slice(1)]) ?? [route];
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class RosterStore {
  private readonly path: string | null;
  private loaded: Promise<Map<string, CloudRoster>> | null = null;
  private written: { content: string; at: number } | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(options: { path: string | null }) {
    this.path = options.path;
  }

  private load(): Promise<Map<string, CloudRoster>> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<Map<string, CloudRoster>> {
    const map = new Map<string, CloudRoster>();
    if (this.path === null) return map;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.path, "utf8"));
    } catch (error) {
      if (!isNotFound(error)) console.warn(`[remote] 本机记着的名册读不出来，当没有：${error instanceof Error ? error.message : String(error)}`);
      return map;
    }
    const hosts: unknown = isRecord(raw) && Reflect.get(raw, "v") === VERSION ? Reflect.get(raw, "hosts") : null;
    if (!isRecord(hosts)) return map;
    for (const [id, entry] of Object.entries(hosts)) {
      const roster = parseRoster(entry);
      if (roster !== null) map.set(id, roster);
    }
    return map;
  }

  async all(): Promise<ReadonlyMap<string, CloudRoster>> {
    return this.load();
  }

  /**
   * os、route 与 lines 只有探测带：不给 = 沿用上次记着的。route 为 null = 还没定；lines 为 null = 那边的助手只认一条
   */
  async seen(hostId: string, people: readonly CloudMember[], at: number, os?: CloudOs, route?: CloudRoute | null, lines?: CloudRoute[] | null): Promise<void> {
    const map = await this.load();
    const before = map.get(hostId);
    const kept = route === undefined ? before?.route : route;
    const keptLines = lines === undefined ? before?.lines : (lines ?? undefined);
    map.set(hostId, {
      people: [...people],
      seenAt: at,
      os: os ?? before?.os ?? "unknown",
      ...(kept === undefined ? {} : { route: kept }),
      ...(keptLines === undefined ? {} : { lines: [...keptLines] }),
    });
    await this.save(map, at);
  }

  /** 还没记过这台的名册就不记 */
  async routeChanged(hostId: string, route: CloudRoute, at: number): Promise<void> {
    const map = await this.load();
    const before = map.get(hostId);
    if (before === undefined) return;
    map.set(hostId, { ...before, route, ...(before.lines === undefined ? {} : { lines: withFirst(before.lines, route) }) });
    await this.save(map, at);
  }

  /** 还没记过这台的名册就不记 */
  async linesChanged(hostId: string, lines: readonly CloudRoute[], at: number): Promise<void> {
    const map = await this.load();
    const before = map.get(hostId);
    if (before === undefined) return;
    map.set(hostId, { ...before, route: lines[0] ?? null, lines: [...lines] });
    await this.save(map, at);
  }

  async remove(hostId: string, at: number): Promise<void> {
    const map = await this.load();
    if (!map.delete(hostId)) return;
    await this.save(map, at);
  }

  private save(map: Map<string, CloudRoster>, at: number): Promise<void> {
    const path = this.path;
    if (path === null) return Promise.resolve();
    const hosts = Object.fromEntries(map);
    const content = JSON.stringify(Object.fromEntries([...map].map(([id, roster]) => [id, { ...roster, seenAt: 0 }])));
    if (this.written !== null && this.written.content === content && at - this.written.at < REFRESH_MS) return this.writing;
    this.written = { content, at };
    this.writing = this.writing
      .then(() => writeJsonAtomic(path, { v: VERSION, hosts }))
      .catch((error: unknown) => console.warn(`[remote] 本机记着的名册写不进去：${error instanceof Error ? error.message : String(error)}`));
    return this.writing;
  }
}
