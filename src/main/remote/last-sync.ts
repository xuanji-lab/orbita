/**
 * 每台互联电脑上一次同步到的侧栏名单，存在本机：连不上时、重启后侧栏照样列得出来。
 * 看过哪些留言不靠它（RemoteService 每次按本机记的看过重新盖）。读回来时主机名换成 remote.json 里现在的名字（键是 id）。
 * 内容没变时至多一分钟写一次，只为让重启后「上次同步于多久前」不至于旧太多。读到坏的就删掉、当没有。
 * 快照类型里可有可无的字段：读回来认得就留、形状不对只丢那一个字段（老文件没有它们照样读）
 */
import { createHash } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseLinkedSubInfo } from "../../shared/linked-sub.ts";
import { parseRemoteAgentInfo } from "../../shared/remote-agent.ts";
import { isNoteAnchor, type RemoteNote, type RemoteWorkspaceNotes } from "../../shared/remote-notes.ts";
import type { RemoteAuthor, RemoteSessionSummary, RemoteWorkspace } from "../../shared/remote-sessions.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { parseHelperAttached } from "./source.ts";
import { parseShownPaths } from "./shown-paths.ts";

/** 文件格式版本：改了存的东西就加一，旧的一律当坏的删掉 */
const VERSION = 1;

const REFRESH_MS = 60_000;

export interface LastSync {
  syncedAt: number;
  workspaces: RemoteWorkspace[];
}

function fileOf(hostId: string): string {
  return `${createHash("sha256").update(hostId).digest("hex").slice(0, 32)}.json`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function str(raw: object, key: string): string | null {
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "string" ? value : null;
}

function time(raw: object, key: string): number | null {
  const value: unknown = Reflect.get(raw, key);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseAuthor(raw: unknown): RemoteAuthor | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const id = str(raw, "id");
  const name = str(raw, "name");
  return id === null || name === null ? undefined : { id, name };
}

const STATES: readonly string[] = ["running", "waiting", "failed", "idle"];

function parseSession(raw: unknown, host: string): RemoteSessionSummary | null {
  if (!isRecord(raw)) return null;
  const dir = str(raw, "dir");
  const id = str(raw, "id");
  const title = str(raw, "title");
  const state = str(raw, "state");
  const lastActiveAt = time(raw, "lastActiveAt");
  const author = parseAuthor(Reflect.get(raw, "author"));
  if (dir === null || id === null || title === null || state === null || !STATES.includes(state) || lastActiveAt === null || author === undefined) return null;
  const agent = parseRemoteAgentInfo(Reflect.get(raw, "agent"));
  const sub = parseLinkedSubInfo(Reflect.get(raw, "sub"));
  const session: RemoteSessionSummary = {
    host,
    dir,
    id,
    title,
    author,
    state: state as RemoteSessionSummary["state"],
    lastActiveAt,
    ...(Reflect.get(raw, "byAgent") === true ? { byAgent: true as const } : {}),
    ...(agent === null ? {} : { agent }),
    ...(sub === null ? {} : { sub }),
  };
  const origin: unknown = Reflect.get(raw, "origin");
  if (origin === undefined) return session;
  if (!isRecord(origin) || Reflect.get(origin, "kind") !== "mirror") return null;
  const linkId = str(origin, "linkId");
  const syncedAt = time(origin, "syncedAt");
  const ownerOnline: unknown = Reflect.get(origin, "ownerOnline");
  const readable: unknown = Reflect.get(origin, "readable");
  if (linkId === null || syncedAt === null || typeof ownerOnline !== "boolean" || typeof readable !== "boolean") return null;
  const archived = Reflect.get(origin, "archived") === true;
  const chat = Reflect.get(origin, "chat") === true;
  const referred = Reflect.get(origin, "referred") === true;
  return {
    ...session,
    origin: {
      kind: "mirror",
      linkId,
      syncedAt,
      ownerOnline,
      readable,
      ...(archived ? { archived: true as const } : {}),
      ...(chat ? { chat: true as const } : {}),
      ...(referred ? { referred: true as const } : {}),
    },
  };
}

function parsePerson(raw: unknown): { id: string; name: string | null } | null {
  if (!isRecord(raw)) return null;
  const id = str(raw, "id");
  const name: unknown = Reflect.get(raw, "name");
  return id === null || (name !== null && typeof name !== "string") ? null : { id, name };
}

function parseNote(raw: unknown): RemoteNote | null {
  if (!isRecord(raw)) return null;
  const id = str(raw, "id");
  const from = parsePerson(Reflect.get(raw, "from"));
  const rawTo: unknown = Reflect.get(raw, "to");
  const to = rawTo === "everyone" ? "everyone" : parsePerson(rawTo);
  const text = str(raw, "text");
  const at = time(raw, "at");
  const about: unknown = Reflect.get(raw, "about");
  const state = str(raw, "state");
  const rawDoneBy: unknown = Reflect.get(raw, "doneBy");
  const doneBy = rawDoneBy === null ? null : parsePerson(rawDoneBy);
  const rawDoneAt: unknown = Reflect.get(raw, "doneAt");
  const doneAt = rawDoneAt === null ? null : time(raw, "doneAt");
  if (id === null || from === null || to === null || text === null || at === null || (about !== null && typeof about !== "string")) return null;
  if ((state !== "open" && state !== "done") || (rawDoneBy !== null && doneBy === null) || (rawDoneAt !== null && doneAt === null)) return null;
  const anchor: unknown = Reflect.get(raw, "anchor");
  const thread = str(raw, "thread");
  const re = str(raw, "re");
  const link = str(raw, "link");
  return {
    id,
    from,
    to,
    text,
    at,
    about,
    state,
    doneBy,
    doneAt,
    seen: Reflect.get(raw, "seen") === true,
    ...(isNoteAnchor(anchor) ? { anchor: { turn: anchor.turn, role: anchor.role, text: anchor.text, before: anchor.before, after: anchor.after } } : {}),
    ...(thread === null ? {} : { thread }),
    ...(re === null ? {} : { re }),
    ...(link === null ? {} : { link }),
  };
}

function parseNotes(raw: unknown): RemoteWorkspaceNotes | null {
  if (!isRecord(raw)) return null;
  const rawItems: unknown = Reflect.get(raw, "items");
  const rawPeople: unknown = Reflect.get(raw, "people");
  if (!Array.isArray(rawItems) || !Array.isArray(rawPeople)) return null;
  const items: RemoteNote[] = [];
  for (const entry of rawItems) {
    const note = parseNote(entry);
    if (note === null) return null;
    items.push(note);
  }
  const people: { id: string; name: string }[] = [];
  for (const entry of rawPeople) {
    const person = parseAuthor(entry);
    if (person === null || person === undefined) return null;
    people.push(person);
  }
  return { items, truncated: Reflect.get(raw, "truncated") === true, people };
}

/** 形状不对回 null（整份当坏的） */
function parseWorkspace(raw: unknown, host: string, syncedAt: number): RemoteWorkspace | null {
  if (!isRecord(raw)) return null;
  const id = str(raw, "id");
  const dir = str(raw, "dir");
  const name = str(raw, "name");
  const me: unknown = Reflect.get(raw, "me");
  const rawSessions: unknown = Reflect.get(raw, "sessions");
  const notes = parseNotes(Reflect.get(raw, "notes"));
  const attached = parseHelperAttached(Reflect.get(raw, "attached"));
  const records = parseShownPaths(Reflect.get(raw, "recordsUnreadable"));
  if (id === null || dir === null || name === null || (me !== null && typeof me !== "string") || !Array.isArray(rawSessions) || notes === null) return null;
  const sessions: RemoteSessionSummary[] = [];
  for (const entry of rawSessions) {
    const session = parseSession(entry, host);
    if (session === null || session.dir !== dir) return null;
    sessions.push(session);
  }
  return {
    id,
    host,
    dir,
    name,
    ...(Reflect.get(raw, "missing") === true ? { missing: true as const } : {}),
    me,
    connection: { status: "online", syncedAt },
    sessions,
    notes,
    ...(attached === null ? {} : { attached }),
    ...(Reflect.get(raw, "sessionEdits") === true ? { sessionEdits: true as const } : {}),
    ...(Reflect.get(raw, "sessionRefs") === true ? { sessionRefs: true as const } : {}),
    ...(records === null ? {} : { recordsUnreadable: records }),
  };
}

/** 比较「内容变没变」用：去掉每次同步都在变的同步时刻 */
function contentOf(workspaces: readonly RemoteWorkspace[]): string {
  return JSON.stringify(workspaces.map((workspace) => ({ ...workspace, connection: null })));
}

export class LastSyncStore {
  private readonly dir: string;
  private readonly written = new Map<string, { content: string; at: number }>();
  /** 同一台的写排队；删也排在后面 */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(options: { dir: string }) {
    this.dir = options.dir;
  }

  /** live：坏了的那份删之前问一下，关着就只是不读它 */
  async load(hostId: string, hostName: string, live: () => boolean = () => true): Promise<LastSync | null> {
    const file = fileOf(hostId);
    await this.writing.get(file);
    const path = join(this.dir, file);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (!isNotFound(error)) console.warn(`[remote] last-sync read failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const parsed = parse(text, hostId, hostName);
    if (parsed === null && live()) {
      console.warn(`[remote] 本机存的「上次同步」坏了，删掉：${file}`);
      await unlink(path).catch(() => undefined);
    }
    return parsed;
  }

  /** 写在后台排队，不挡同步 */
  save(hostId: string, syncedAt: number, workspaces: readonly RemoteWorkspace[]): Promise<void> {
    const content = contentOf(workspaces);
    const last = this.written.get(hostId);
    if (last !== undefined && last.content === content && syncedAt - last.at < REFRESH_MS) return Promise.resolve();
    this.written.set(hostId, { content, at: syncedAt });
    const text = JSON.stringify({ v: VERSION, hostId, syncedAt, workspaces });
    return this.queue(fileOf(hostId), () => writeTextAtomic(join(this.dir, fileOf(hostId)), text));
  }

  removeHost(hostId: string): Promise<void> {
    this.written.delete(hostId);
    return this.queue(fileOf(hostId), () => unlink(join(this.dir, fileOf(hostId))).catch(() => undefined));
  }

  async removeWorkspace(hostId: string, dir: string): Promise<void> {
    // 存回去的主机名无所谓：读的时候总换成 remote.json 里现在的
    const stored = await this.load(hostId, "");
    if (stored === null || !stored.workspaces.some((workspace) => workspace.dir === dir)) return;
    const rest = stored.workspaces.filter((workspace) => workspace.dir !== dir);
    this.written.delete(hostId);
    if (rest.length === 0) {
      await this.removeHost(hostId);
      return;
    }
    const text = JSON.stringify({ v: VERSION, hostId, syncedAt: stored.syncedAt, workspaces: rest });
    await this.queue(fileOf(hostId), () => writeTextAtomic(join(this.dir, fileOf(hostId)), text));
  }

  /** 顺手删掉写到一半留下的临时文件 */
  /** live：每删一份之前问一下，关了就停 */
  async retain(hostIds: readonly string[], live: () => boolean = () => true): Promise<void> {
    const keep = new Set(hostIds.map(fileOf));
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    for (const name of names) {
      if (keep.has(name) || this.writing.has(name) || !(name.endsWith(".json") || name.endsWith(".tmp"))) continue;
      if (!live()) return;
      await unlink(join(this.dir, name)).catch(() => undefined);
    }
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writing.values()]);
  }

  private queue(file: string, step: () => Promise<void>): Promise<void> {
    const previous = this.writing.get(file) ?? Promise.resolve();
    const task = previous.then(step).catch((error: unknown) => {
      console.warn(`[remote] last-sync write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.writing.set(file, task);
    void task.finally(() => {
      if (this.writing.get(file) === task) this.writing.delete(file);
    });
    return task;
  }
}

function parse(text: string, hostId: string, hostName: string): LastSync | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || Reflect.get(raw, "v") !== VERSION || Reflect.get(raw, "hostId") !== hostId) return null;
  const syncedAt = time(raw, "syncedAt");
  const rawWorkspaces: unknown = Reflect.get(raw, "workspaces");
  if (syncedAt === null || syncedAt === 0 || !Array.isArray(rawWorkspaces)) return null;
  const workspaces: RemoteWorkspace[] = [];
  for (const entry of rawWorkspaces) {
    const workspace = parseWorkspace(entry, hostName, syncedAt);
    if (workspace === null) return null;
    workspaces.push(workspace);
  }
  return { syncedAt, workspaces };
}
