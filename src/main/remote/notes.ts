/**
 * 发 / 改：主进程按快照先拒（noteActionAllowed），拒了就不调助手；助手在锁里按同一条规矩再拒一次。
 * 看过只记在本机、不记在互联电脑上，按「互联电脑 id / 我在那台上的身份 id」分。
 *
 * 留言不进模型：这里没有任何东西把它交给 agent 或放进会话的上下文 / 记忆。
 */
import { readFile } from "node:fs/promises";
import {
  commentBlockOf,
  commentThreads,
  isNoteAnchor,
  noteActionAllowed,
  noteTextProblem,
  isNoteId,
  threadMayMark,
  type NoteAnchor,
  type RemoteCommentPostArgs,
  type RemoteCommentPostFailure,
  type RemoteCommentPostResult,
  type RemoteThreadMarkArgs,
  type RemoteThreadMarkFailure,
  type RemoteThreadMarkResult,
  type RemoteNote,
  type RemoteNotePerson,
  type RemoteNotePostArgs,
  type RemoteNotePostResult,
  type RemoteNoteUpdateArgs,
  type RemoteNoteUpdateResult,
  type RemoteWorkspaceNotes,
} from "../../shared/remote-notes.ts";
import { isPersonId } from "../../shared/remote-setup.ts";
import { isCloudWorkspaceId, isLinkId } from "../../shared/cloud-mirror.ts";
import { isUuid, type RemoteAuthor, type RemoteSnapshot, type RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { LocalComment } from "../../shared/local-comments.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { findRemoteHost, sameHostIn, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import { createSystemSshExecutor, type SshExecutor } from "./ssh-exec.ts";

/** 互联电脑的钟；人只有 id */
interface HelperNote {
  id: string;
  ws: string;
  from: string;
  to: string;
  text: string;
  about: string | null;
  at: number;
  state: "open" | "done";
  doneBy: string | null;
  doneAt: number | null;
  anchor?: NoteAnchor;
  thread?: string;
  re?: string;
  link?: string;
}

export interface HostNotes {
  /** 助手给的留言文件指纹；空串 = 没有可沿用的（下次 list 不带，助手必回全量） */
  sig: string;
  items: HelperNote[];
  truncated: boolean;
}

const EMPTY_HOST_NOTES: HostNotes = { sig: "", items: [], truncated: false };

function isMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseHelperNote(raw: unknown): HelperNote | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id: unknown = Reflect.get(raw, "id");
  const ws: unknown = Reflect.get(raw, "ws");
  const from: unknown = Reflect.get(raw, "from");
  const to: unknown = Reflect.get(raw, "to");
  const text: unknown = Reflect.get(raw, "text");
  const about: unknown = Reflect.get(raw, "about");
  const at: unknown = Reflect.get(raw, "at");
  const state: unknown = Reflect.get(raw, "state");
  const doneBy: unknown = Reflect.get(raw, "doneBy");
  const doneAt: unknown = Reflect.get(raw, "doneAt");
  if (!isNoteId(id) || !isCloudWorkspaceId(ws) || !isPersonId(from) || (to !== "everyone" && !isPersonId(to))) return null;
  if (typeof text !== "string" || noteTextProblem(text) !== null || text !== text.trim()) return null;
  if ((about !== null && !isUuid(about)) || !isMs(at) || (state !== "open" && state !== "done")) return null;
  const done = state === "done" && isPersonId(doneBy) && isMs(doneAt);
  const anchor: unknown = Reflect.get(raw, "anchor");
  const anchored = isNoteAnchor(anchor) && about !== null && to !== "everyone";
  const thread: unknown = Reflect.get(raw, "thread");
  const re: unknown = Reflect.get(raw, "re");
  const link: unknown = Reflect.get(raw, "link");
  // 回复没了锚就归不进串里；镜像上的评论没了关联就会被当成互联电脑上同 id 会话的：都当这条不在
  if ((thread !== undefined && (!isNoteId(thread) || !anchored)) || (link !== undefined && (!isLinkId(link) || about === null))) return null;
  return {
    id,
    ws,
    from,
    to,
    text,
    about,
    at,
    state: done ? "done" : "open",
    doneBy: done ? doneBy : null,
    doneAt: done ? doneAt : null,
    ...(anchored ? { anchor: { turn: anchor.turn, role: anchor.role, text: anchor.text, before: anchor.before, after: anchor.after } } : {}),
    ...(thread === undefined ? {} : { thread }),
    ...(thread !== undefined && isNoteId(re) ? { re } : {}),
    ...(link === undefined ? {} : { link }),
  };
}

/**
 * unchanged 且指纹对得上手上那份才沿用；对不上就当空的、指纹清掉，下次 list 必回全量。
 * 过了 ssh 与进程边界，再校验一遍
 */
export function parseHelperNotes(raw: unknown, previous: HostNotes | undefined): HostNotes {
  if (typeof raw !== "object" || raw === null) return EMPTY_HOST_NOTES;
  const sig: unknown = Reflect.get(raw, "sig");
  if (typeof sig !== "string" || sig.length > 128) return EMPTY_HOST_NOTES;
  if (Reflect.get(raw, "unchanged") === true) return previous !== undefined && previous.sig === sig ? previous : EMPTY_HOST_NOTES;
  const rawItems: unknown = Reflect.get(raw, "items");
  const items: HelperNote[] = [];
  for (const entry of Array.isArray(rawItems) ? rawItems : []) {
    const note = parseHelperNote(entry);
    if (note !== null) items.push(note);
  }
  return { sig, items, truncated: Reflect.get(raw, "truncated") === true };
}

export function parseParkedNotes(raw: unknown): HostNotes {
  const items: HelperNote[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const note = parseHelperNote(entry);
    if (note !== null && note.link !== undefined && note.anchor !== undefined) items.push(note);
  }
  return { sig: "", items, truncated: false };
}

/** 按助手给的顺序（按名字排好的） */
export function parseHelperPeople(raw: unknown): RemoteAuthor[] {
  const people: RemoteAuthor[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry !== "object" || entry === null) continue;
    const id: unknown = Reflect.get(entry, "id");
    const name: unknown = Reflect.get(entry, "name");
    if (isPersonId(id) && typeof name === "string" && name !== "") people.push({ id, name });
  }
  return people;
}

/**
 * skew = 互联电脑钟 − 本机钟。former = 被移除的人：他们写过的、收过的留言照样署名，但不进收件人名单（people）。
 * seen 一律 false，由 RemoteService 按本机记的看过盖上（withSeen）
 */
export function workspaceNotes(
  host: HostNotes,
  workspaceId: string,
  people: readonly RemoteAuthor[],
  skew: number,
  former: readonly RemoteAuthor[] = [],
): RemoteWorkspaceNotes {
  const names = new Map([...former, ...people].map((person) => [person.id, person.name]));
  const person = (id: string): RemoteNotePerson => ({ id, name: names.get(id) ?? null });
  const items: RemoteNote[] = host.items
    .filter((note) => note.ws === workspaceId)
    .map((note) => ({
      id: note.id,
      from: person(note.from),
      to: note.to === "everyone" ? "everyone" : person(note.to),
      text: note.text,
      at: note.at - skew,
      about: note.about,
      state: note.state,
      doneBy: note.doneBy === null ? null : person(note.doneBy),
      doneAt: note.doneAt === null ? null : note.doneAt - skew,
      seen: false,
      ...(note.anchor === undefined ? {} : { anchor: note.anchor }),
      ...(note.thread === undefined ? {} : { thread: note.thread }),
      ...(note.re === undefined ? {} : { re: note.re }),
      ...(note.link === undefined ? {} : { link: note.link }),
    }));
  return { items, truncated: host.truncated, people: people.map((p) => ({ id: p.id, name: p.name })) };
}

export const NO_NOTES: RemoteWorkspaceNotes = { items: [], truncated: false, people: [] };

/** 每份（一台互联电脑上的一个我）最多记多少条看过的 id：互联电脑一次至多回 300 条，留余量 */
const NOTES_SEEN_KEEP = 2000;
/** 最多记多少份（互联电脑 × 身份）；多了丢最久没动的 */
const NOTES_SEEN_KEYS = 64;

export function seenKey(computerId: string, identityId: string): string {
  return `${computerId}/${identityId}`;
}

/**
 * 文件 {version: 1, seen: {<key>: [id…]}}，键的顺序 = 最近写过的在后；
 * 坏了 / 没有 = 全没看过（最坏是多亮几个数，不会丢东西）
 */
export class NotesSeenStore {
  private readonly path: string;
  private data: Map<string, string[]> | null = null;
  private loading: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  load(): Promise<void> {
    this.loading ??= (async () => {
      const data = new Map<string, string[]>();
      try {
        const raw: unknown = JSON.parse(await readFile(this.path, "utf8"));
        const seen: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "seen") : null;
        if (typeof seen === "object" && seen !== null) {
          for (const [key, ids] of Object.entries(seen)) {
            if (Array.isArray(ids)) data.set(key, ids.filter(isNoteId).slice(-NOTES_SEEN_KEEP));
          }
        }
      } catch {
        // 没有 / 坏了：当全没看过
      }
      this.data = data;
    })();
    return this.loading;
  }

  /** 已经 load 过才有答案；没 load 过一律 false */
  has(key: string, noteId: string): boolean {
    return this.data?.get(key)?.includes(noteId) ?? false;
  }

  async mark(key: string, noteIds: readonly string[]): Promise<boolean> {
    await this.load();
    const data = this.data ?? new Map<string, string[]>();
    const current = data.get(key) ?? [];
    const fresh = noteIds.filter((id) => isNoteId(id) && !current.includes(id));
    if (fresh.length === 0) return false;
    data.delete(key);
    data.set(key, [...current, ...new Set(fresh)].slice(-NOTES_SEEN_KEEP));
    while (data.size > NOTES_SEEN_KEYS) {
      const oldest = data.keys().next().value;
      if (oldest === undefined) break;
      data.delete(oldest);
    }
    this.data = data;
    const text = `${JSON.stringify({ version: 1, seen: Object.fromEntries(data) })}\n`;
    const write = this.chain.then(() => writeTextAtomic(this.path, text, { mode: 0o600 }));
    this.chain = write.catch(() => undefined);
    await write;
    return true;
  }
}

/** hostId 按快照里的互联电脑名从配置查（快照只有名字）；没起名的工作区（me 为 null）全算没看过 */
export function withSeen(snapshot: RemoteSnapshot, config: RemoteConfig, store: NotesSeenStore): RemoteSnapshot {
  const ids = new Map(config.hosts.map((host) => [host.name, host.id]));
  return {
    ...snapshot,
    workspaces: snapshot.workspaces.map((workspace) => {
      const hostId = ids.get(workspace.host);
      const me = workspace.me;
      const key = hostId === undefined || me === null ? null : seenKey(hostId, me);
      const items = workspace.notes.items.map((note) => {
        const seen = key !== null && store.has(key, note.id);
        return note.seen === seen ? note : { ...note, seen };
      });
      return { ...workspace, notes: { ...workspace.notes, items } };
    }),
  };
}

export interface RemoteNotesDeps {
  exec?: SshExecutor;
  loadConfig: () => Promise<RemoteConfig | null>;
  getSnapshot: () => RemoteSnapshot | null;
  /** 等它完成再回：界面一回来就看得见 */
  sync: () => Promise<unknown>;
}

type Resolved = { host: RemoteHostConfig; workspace: RemoteWorkspace; me: string } | { failure: "offline" | "no-name" | "missing"; detail: string };

/** 界面按失败码自己拼句子 */
const NOT_ALLOWED = {
  retract: "only the author can retract a note",
  done: "only the author or the recipient can mark this note done",
  reopen: "only the author or the recipient can reopen this note",
} as const;

export class RemoteNotesService {
  private readonly deps: RemoteNotesDeps & { exec: SshExecutor };

  constructor(deps: RemoteNotesDeps) {
    this.deps = { ...deps, exec: deps.exec ?? createSystemSshExecutor() };
  }

  private async resolve(hostName: string, workspaceId: string): Promise<Resolved> {
    const config = await this.deps.loadConfig();
    const host = findRemoteHost(config ?? null, hostName);
    if (host === undefined) return { failure: "offline", detail: `no linked computer named "${hostName}" in remote.json` };
    const snapshot = this.deps.getSnapshot();
    if (snapshot === null) return { failure: "offline", detail: "no sidebar snapshot yet (never synced)" };
    const workspace = snapshot.workspaces.find((candidate) => sameHostIn(snapshot, candidate.host, hostName) && candidate.id === workspaceId);
    if (workspace === undefined) return { failure: "missing", detail: `${workspaceId} is not a workspace on ${hostName}` };
    if (workspace.me === null || host.me === null || host.me.id !== workspace.me) {
      return { failure: "no-name", detail: `no name chosen on ${hostName} yet` };
    }
    return { host, workspace, me: workspace.me };
  }

  async post(args: RemoteNotePostArgs): Promise<RemoteNotePostResult> {
    const resolved = await this.resolve(args.host, args.workspaceId);
    if ("failure" in resolved) {
      return { ok: false, failure: resolved.failure === "missing" ? "unknown-workspace" : resolved.failure, detail: resolved.detail };
    }
    const { host, workspace, me } = resolved;
    if (args.to === me) return { ok: false, failure: "invalid", detail: "a note cannot be addressed to its author" };
    if (args.to !== "everyone" && !workspace.notes.people.some((person) => person.id === args.to)) {
      return { ok: false, failure: "unknown-recipient", detail: "no such person on this linked computer" };
    }
    const about = args.about === null ? undefined : workspace.sessions.find((session) => session.id === args.about);
    if (about === undefined && args.about !== null) {
      return { ok: false, failure: "invalid", detail: "about must be a session in this shared workspace" };
    }
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper(this.deps.exec, host.ssh, helperPath, {
        cmd: "note-post",
        args: {
          identityId: me,
          workspaceId: workspace.id,
          to: args.to,
          text: args.text.trim(),
          about: args.about,
        },
      });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.message };
      if (error instanceof HelperCallError) {
        const failure = error.code === "no-identity" ? "no-name" : error.code === "unknown-recipient" || error.code === "unknown-workspace" ? error.code : "invalid";
        return { ok: false, failure, detail: error.message };
      }
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    await this.deps.sync();
    return { ok: true };
  }

  async update(args: RemoteNoteUpdateArgs): Promise<RemoteNoteUpdateResult> {
    const resolved = await this.resolve(args.host, args.workspaceId);
    if ("failure" in resolved) {
      return { ok: false, failure: resolved.failure === "missing" ? "not-found" : resolved.failure, detail: resolved.detail };
    }
    const { host, workspace, me } = resolved;
    const note = workspace.notes.items.find((item) => item.id === args.noteId);
    if (note === undefined) return { ok: false, failure: "not-found", detail: "no such note in this shared workspace" };
    if (!noteActionAllowed(note, me, args.action)) return { ok: false, failure: "not-allowed", detail: NOT_ALLOWED[args.action] };
    // 已经是要的状态：什么都不用做（助手那边也是幂等的，省一次往返）
    if ((args.action === "done" && note.state === "done") || (args.action === "reopen" && note.state === "open")) return { ok: true };
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper(this.deps.exec, host.ssh, helperPath, {
        cmd: args.action === "retract" ? "note-retract" : "note-mark",
        args: { identityId: me, noteId: note.id, ...(args.action === "retract" ? {} : { state: args.action === "done" ? "done" : "open" }) },
      });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.message };
      if (error instanceof HelperCallError) {
        const failure =
          error.code === "no-identity" ? "no-name" : error.code === "not-found" || error.code === "not-allowed" ? error.code : "invalid";
        // 不在了（别人刚撤回）：同步一次，界面上那条跟着消失
        if (failure === "not-found") await this.deps.sync();
        return { ok: false, failure, detail: error.message };
      }
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    await this.deps.sync();
    return { ok: true };
  }

  /**
   * 镜像会话：快照里有这条副本（别人的）就按它的署名查；我自己的副本不在快照里，按本机记着的共享关联认。
   * 回复先按快照看那一串：已完成的不调助手；快照里还没有（刚发的串）交给助手判
   */
  async postComment(args: RemoteCommentPostArgs): Promise<RemoteCommentPostResult> {
    const resolved = await this.resolve(args.host, args.workspaceId);
    if ("failure" in resolved) {
      return { ok: false, failure: resolved.failure === "missing" ? "unknown-workspace" : resolved.failure, detail: resolved.detail };
    }
    const { host, workspace, me } = resolved;
    const config = await this.deps.loadConfig();
    const mine =
      args.link !== undefined &&
      (config?.links ?? []).some((link) => link.linkId === args.link && link.computerId === host.id && link.cloudWorkspaceId === workspace.id && !link.pendingUnlink);
    const summary = workspace.sessions.find((session) => session.id === args.about && session.origin?.linkId === args.link);
    if (!mine) {
      if (summary === undefined) return { ok: false, failure: "unaddressable", detail: "no such session in this shared workspace" };
      const blocked = commentBlockOf(workspace, summary);
      if (blocked !== null) return { ok: false, failure: "unaddressable", detail: `cannot comment on this session (${blocked})` };
    }
    if (args.thread !== undefined) {
      const thread = commentThreads(workspace.notes.items, args.about, args.link).find((candidate) => candidate.id === args.thread);
      if (thread?.state === "done") return { ok: false, failure: "thread-done", detail: "this thread is marked done; reopen it to reply" };
    }
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper(this.deps.exec, host.ssh, helperPath, {
        cmd: "comment-post",
        args: {
          identityId: me,
          workspaceId: workspace.id,
          about: args.about,
          text: args.text.trim(),
          ...(args.link === undefined ? {} : { link: args.link }),
          ...(args.anchor === undefined ? {} : { anchor: args.anchor }),
          ...(args.thread === undefined ? {} : { thread: args.thread }),
          ...(args.re === undefined ? {} : { re: args.re }),
        },
      });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.message };
      if (error instanceof HelperCallError) {
        const known: readonly RemoteCommentPostFailure[] = ["unknown-workspace", "unaddressable", "thread-gone", "thread-done"];
        const failure: RemoteCommentPostFailure =
          error.code === "no-identity"
            ? "no-name"
            : error.code === "unknown-command"
              ? "old-helper"
              : (known.find((code) => code === error.code) ?? "invalid");
        if (failure === "thread-gone") await this.deps.sync();
        return { ok: false, failure, detail: error.message };
      }
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    await this.deps.sync();
    return { ok: true };
  }

  async markThread(args: RemoteThreadMarkArgs): Promise<RemoteThreadMarkResult> {
    const resolved = await this.resolve(args.host, args.workspaceId);
    if ("failure" in resolved) {
      return { ok: false, failure: resolved.failure === "missing" ? "not-found" : resolved.failure, detail: resolved.detail };
    }
    const { host, workspace, me } = resolved;
    const entries = workspace.notes.items.filter((note) => note.anchor !== undefined && (note.thread ?? note.id) === args.thread);
    if (entries.length === 0) return { ok: false, failure: "not-found", detail: "no such thread in this shared workspace" };
    if (!threadMayMark({ entries }, me)) {
      return { ok: false, failure: "not-allowed", detail: "only people who wrote in this thread, or the session's owner, can mark it" };
    }
    if (entries.every((note) => note.state === args.state)) return { ok: true };
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper(this.deps.exec, host.ssh, helperPath, { cmd: "thread-mark", args: { identityId: me, thread: args.thread, state: args.state } });
    } catch (error) {
      if (error instanceof HelperTransportError) return { ok: false, failure: "offline", detail: error.message };
      if (error instanceof HelperCallError) {
        const failure: RemoteThreadMarkFailure =
          error.code === "no-identity"
            ? "no-name"
            : error.code === "unknown-command"
              ? "old-helper"
              : error.code === "not-found" || error.code === "not-allowed"
                ? error.code
                : "invalid";
        if (failure === "not-found") await this.deps.sync();
        return { ok: false, failure, detail: error.message };
      }
      return { ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) };
    }
    await this.deps.sync();
    return { ok: true };
  }

  /** 收回本机用：这个本地工作区共享到的关联上、快照里此刻的评论（我是关联的主人） */
  async linkComments(localWorkspaceId: string, sessionIds: ReadonlySet<string> | null): Promise<{ me: string; notes: RemoteNote[] } | null> {
    const config = await this.deps.loadConfig();
    const link = config?.links.find((candidate) => candidate.localWorkspaceId === localWorkspaceId);
    const host = link === undefined ? undefined : config?.hosts.find((candidate) => candidate.id === link.computerId);
    if (link === undefined || host === undefined) return null;
    const snapshot = this.deps.getSnapshot();
    const workspace = snapshot?.workspaces.find((candidate) => sameHostIn(snapshot, candidate.host, host.name) && candidate.id === link.cloudWorkspaceId);
    if (workspace === undefined) return null;
    const notes = workspace.notes.items.filter(
      (note) => note.link === link.linkId && note.about !== null && (sessionIds === null || sessionIds.has(note.about)),
    );
    return { me: link.ownerId, notes };
  }

  /** 共享出去用：本机我开的那几串随副本传上去；连不上、助手拒了都回 false，本机那份留着 */
  async importComments(localWorkspaceId: string, entries: readonly LocalComment[]): Promise<boolean> {
    const config = await this.deps.loadConfig();
    const link = config?.links.find((candidate) => candidate.localWorkspaceId === localWorkspaceId && !candidate.pendingUnlink);
    const host = link === undefined ? undefined : config?.hosts.find((candidate) => candidate.id === link.computerId);
    if (link === undefined || host === undefined) return false;
    // 第一条撤回了的串：最早那条回复顶上当第一条
    const ids = new Set(entries.map((entry) => entry.id));
    const heads = new Map<string, string>();
    for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
      if (entry.thread !== undefined && !ids.has(entry.thread) && !heads.has(entry.thread)) heads.set(entry.thread, entry.id);
    }
    const parentOf = (entry: LocalComment): string | undefined => {
      if (entry.thread === undefined) return undefined;
      const parent = ids.has(entry.thread) ? entry.thread : heads.get(entry.thread);
      return parent === entry.id ? undefined : parent;
    };
    const ordered = [...entries].sort((a, b) => (parentOf(a) === undefined ? 0 : 1) - (parentOf(b) === undefined ? 0 : 1) || a.at - b.at);
    try {
      const helperPath = await ensureHelper(this.deps.exec, host.ssh);
      await callHelper(this.deps.exec, host.ssh, helperPath, {
        cmd: "comment-import",
        args: {
          identityId: link.ownerId,
          linkId: link.linkId,
          entries: ordered.map((entry) => {
            const parent = parentOf(entry);
            return {
              key: entry.id,
              about: entry.sessionId,
              text: entry.text,
              anchor: entry.anchor,
              at: entry.at,
              state: entry.state,
              ...(parent === undefined ? {} : { thread: parent }),
              ...(entry.re === undefined || !ids.has(entry.re) ? {} : { re: entry.re }),
            };
          }),
        },
      });
    } catch {
      return false;
    }
    await this.deps.sync();
    return true;
  }

}
