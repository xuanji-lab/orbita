/** 同步读：第一条 ssh 起来之前就要知道往哪连 */
import { readFileSync } from "node:fs";
import { isCloudComputerId, isSshTarget, type CloudUnreachable } from "../../shared/remote-setup.ts";
import type { LineSwitch, LineSwitchBy } from "../../shared/remote-line.ts";
import { writeJsonAtomic } from "../atomic-write.ts";
import { hostKeyLine } from "./line-pins.ts";

const VERSION = 1;

const DETAIL_MAX = 300;

export interface LineRefusal {
  address: string;
  at: number;
  detail: string;
}

export interface LineState {
  /** 与 remote.json 的 ssh 对不上（人改了地址）时这一条作废 */
  home: string;
  /** null = 用 home */
  inUse: string | null;
  by: LineSwitchBy | null;
  previous: string | null;
  lastSwitch: LineSwitch | null;
  hostKeys: string[];
  refused: LineRefusal[];
}

export function emptyLineState(home: string): LineState {
  return { home, inUse: null, by: null, previous: null, lastSwitch: null, hostKeys: [], refused: [] };
}

const BYS: readonly LineSwitchBy[] = ["best", "person", "failover", "back"];
const REASONS: readonly CloudUnreachable[] = ["no-key", "host-key", "host-key-changed", "not-found", "timeout", "refused", "unknown"];

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.slice(0, DETAIL_MAX) : "";
}

function parseBy(value: unknown): LineSwitchBy | null {
  return BYS.find((by) => by === value) ?? null;
}

function parseSwitch(raw: unknown): LineSwitch | null {
  if (typeof raw !== "object" || raw === null) return null;
  const from: unknown = Reflect.get(raw, "from");
  const to: unknown = Reflect.get(raw, "to");
  const at: unknown = Reflect.get(raw, "at");
  const by = parseBy(Reflect.get(raw, "by"));
  if (!isSshTarget(from) || !isSshTarget(to) || !isTime(at) || by === null) return null;
  const rawCause: unknown = Reflect.get(raw, "cause");
  const reason: unknown = typeof rawCause === "object" && rawCause !== null ? Reflect.get(rawCause, "reason") : null;
  const known = REASONS.find((each) => each === reason);
  const cause = known === undefined || typeof rawCause !== "object" || rawCause === null ? null : { reason: known, detail: text(Reflect.get(rawCause, "detail")) };
  return { from, to, at, by, cause };
}

function parseState(raw: unknown): LineState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const home: unknown = Reflect.get(raw, "home");
  if (!isSshTarget(home)) return null;
  const inUse: unknown = Reflect.get(raw, "inUse");
  const previous: unknown = Reflect.get(raw, "previous");
  const keys: unknown = Reflect.get(raw, "hostKeys");
  const refused: unknown = Reflect.get(raw, "refused");
  const hostKeys = [...new Set((Array.isArray(keys) ? keys : []).map(hostKeyLine).filter((key): key is string => key !== null))].slice(0, 16);
  return {
    home,
    inUse: isSshTarget(inUse) ? inUse : null,
    by: parseBy(Reflect.get(raw, "by")),
    previous: isSshTarget(previous) ? previous : null,
    lastSwitch: parseSwitch(Reflect.get(raw, "lastSwitch")),
    hostKeys,
    refused: (Array.isArray(refused) ? refused : []).flatMap((item: unknown): LineRefusal[] => {
      if (typeof item !== "object" || item === null) return [];
      const address: unknown = Reflect.get(item, "address");
      const at: unknown = Reflect.get(item, "at");
      return isSshTarget(address) && isTime(at) ? [{ address, at, detail: text(Reflect.get(item, "detail")) }] : [];
    }),
  };
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class LineStore {
  private readonly path: string | null;
  private readonly states = new Map<string, LineState>();
  private writing: Promise<void> = Promise.resolve();
  private loaded = false;

  /** null = 只在内存里。文件第一次用到时才读：互联关着启动不碰它 */
  constructor(options: { path: string | null }) {
    this.path = options.path;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (this.path === null) return;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      if (!isNotFound(error)) console.warn(`[remote] 本机选的线路读不出来，当没选过：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const computers: unknown = typeof raw === "object" && raw !== null && Reflect.get(raw, "v") === VERSION ? Reflect.get(raw, "computers") : null;
    if (typeof computers !== "object" || computers === null) return;
    for (const [id, entry] of Object.entries(computers)) {
      const state = parseState(entry);
      if (isCloudComputerId(id) && state !== null) this.states.set(id, state);
    }
  }

  get(computerId: string): LineState | null {
    this.load();
    const state = this.states.get(computerId);
    return state === undefined ? null : { ...state, hostKeys: [...state.hostKeys], refused: [...state.refused] };
  }

  all(): ReadonlyMap<string, LineState> {
    this.load();
    return this.states;
  }

  update(computerId: string, home: string, change: (state: LineState) => LineState): Promise<LineState> {
    this.load();
    const before = this.states.get(computerId);
    const base = before !== undefined && before.home === home ? before : emptyLineState(home);
    const next = change({ ...base, hostKeys: [...base.hostKeys], refused: [...base.refused] });
    this.states.set(computerId, next);
    return this.save().then(() => next);
  }

  remove(computerId: string): Promise<void> {
    this.load();
    if (!this.states.delete(computerId)) return Promise.resolve();
    return this.save();
  }

  private save(): Promise<void> {
    const path = this.path;
    if (path === null) return Promise.resolve();
    const content = { v: VERSION, computers: Object.fromEntries(this.states) };
    this.writing = this.writing
      .then(() => writeJsonAtomic(path, content))
      .catch((error: unknown) => console.warn(`[remote] 本机选的线路写不进去：${error instanceof Error ? error.message : String(error)}`));
    return this.writing;
  }
}
