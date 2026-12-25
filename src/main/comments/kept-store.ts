/**
 * 文件：{version: 1, entries: KeptComment[], marked: {串 id: 副本不在期间主人改成的状态}}。
 * 删一条只认正面证据（副本该在、挂着、连得上、快照没截断、却没有它），否则离线或失败时会两边都没了
 */
import { readFile } from "node:fs/promises";
import { referredByLink } from "../../shared/cloud-mirror.ts";
import { parseKeptComment, type KeptComment, type KeptMarkResult, type KeptThreadMarkArgs } from "../../shared/kept-comments.ts";
import type { RemoteNote, RemoteNotePerson, RemoteNoteState } from "../../shared/remote-notes.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { writeTextAtomic } from "../atomic-write.ts";

export interface KeptLink {
  localWorkspaceId: string;
  linkId: string;
  computerId: string;
  host: string;
  cloudWorkspaceId: string;
  /** 我在那台上的身份 id */
  owner: string;
  pendingUnlink: boolean;
}

const KEEP_MAX = 5000;

function threadOf(note: RemoteNote): string {
  return note.thread ?? note.id;
}

function sameTarget(entry: KeptComment, link: Pick<KeptLink, "computerId" | "cloudWorkspaceId">): boolean {
  return entry.computerId === link.computerId && entry.cloudWorkspaceId === link.cloudWorkspaceId;
}

export class KeptCommentStore {
  private readonly path: string;
  private readonly onChange: (sessionId: string) => void;
  private readonly now: () => number;
  private entries: KeptComment[] | null = null;
  private marked = new Map<string, RemoteNoteState>();
  private loading: Promise<KeptComment[]> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private lastText = "";

  constructor(path: string, onChange: (sessionId: string) => void = () => undefined, now: () => number = () => Date.now()) {
    this.path = path;
    this.onChange = onChange;
    this.now = now;
  }

  private async load(): Promise<KeptComment[]> {
    if (this.entries !== null) return this.entries;
    this.loading ??= (async () => {
      const entries: KeptComment[] = [];
      try {
        const raw: unknown = JSON.parse(await readFile(this.path, "utf8"));
        const list: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "entries") : null;
        const seen = new Set<string>();
        for (const item of Array.isArray(list) ? list : []) {
          const entry = parseKeptComment(item);
          if (entry !== null && !seen.has(entry.note.id)) {
            seen.add(entry.note.id);
            entries.push(entry);
          }
        }
        const marked: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "marked") : null;
        if (typeof marked === "object" && marked !== null) {
          for (const [thread, state] of Object.entries(marked)) {
            if (state === "open" || state === "done") this.marked.set(thread, state);
          }
        }
      } catch {
        // 没有 / 坏了：当空的
      }
      this.entries = entries;
      return entries;
    })();
    return this.loading;
  }

  private async save(next: KeptComment[], changed: Iterable<string>): Promise<void> {
    const trimmed = next.length > KEEP_MAX ? [...next].sort((a, b) => b.note.at - a.note.at).slice(0, KEEP_MAX) : next;
    this.entries = trimmed;
    const ids = new Set(trimmed.map((entry) => threadOf(entry.note)));
    for (const thread of [...this.marked.keys()]) if (!ids.has(thread)) this.marked.delete(thread);
    const text = `${JSON.stringify({ version: 1, entries: trimmed, marked: Object.fromEntries(this.marked) })}\n`;
    const sessions = new Set(changed);
    if (text === this.lastText && sessions.size === 0) return;
    this.lastText = text;
    const write = this.chain.then(() => writeTextAtomic(this.path, text, { mode: 0o600 }));
    this.chain = write.catch(() => undefined);
    await write;
    for (const sessionId of sessions) this.onChange(sessionId);
  }

  async list(sessionId: string): Promise<KeptComment[]> {
    return (await this.load()).filter((entry) => entry.note.about === sessionId).sort((a, b) => a.note.at - b.note.at);
  }

  async observe(input: { snapshot: RemoteSnapshot | null; links: readonly KeptLink[]; metas: readonly SessionMeta[] }): Promise<void> {
    const entries = await this.load();
    const referred = referredByLink(input.metas, input.links);
    const byId = new Map(entries.map((entry) => [entry.note.id, entry]));
    const changed = new Set<string>();
    const live = (entry: KeptComment): boolean =>
      input.links.some(
        (link) => !link.pendingUnlink && sameTarget(entry, link) && entry.linkId === link.linkId && referred.get(link.localWorkspaceId)?.has(entry.note.about ?? "") === true,
      );
    const drop = new Set<string>();
    for (const link of input.links) {
      if (link.pendingUnlink) continue;
      const ids = referred.get(link.localWorkspaceId);
      const workspace = input.snapshot?.workspaces.find((candidate) => candidate.host === link.host && candidate.id === link.cloudWorkspaceId);
      if (ids === undefined || workspace === undefined) continue;
      const listed = new Set<string>();
      for (const note of workspace.notes.items) {
        if (note.link !== link.linkId || note.about === null || note.anchor === undefined || !ids.has(note.about)) continue;
        listed.add(note.id);
        const before = byId.get(note.id);
        const next: KeptComment = {
          computerId: link.computerId,
          cloudWorkspaceId: link.cloudWorkspaceId,
          linkId: link.linkId,
          owner: link.owner,
          attached: true,
          note: { ...note, seen: true },
        };
        if (before !== undefined && !before.attached) this.marked.delete(threadOf(note));
        if (before === undefined || JSON.stringify(before) !== JSON.stringify(next)) {
          byId.set(note.id, next);
          changed.add(note.about);
        }
      }
      if (workspace.connection.status !== "online" || workspace.notes.truncated) continue;
      for (const entry of byId.values()) {
        if (entry.attached && entry.linkId === link.linkId && sameTarget(entry, link) && ids.has(entry.note.about ?? "") && !listed.has(entry.note.id)) {
          drop.add(entry.note.id);
        }
      }
    }
    for (const id of drop) {
      const entry = byId.get(id);
      byId.delete(id);
      if (entry?.note.about != null) changed.add(entry.note.about);
    }
    for (const [id, entry] of byId) {
      if (entry.attached && !live(entry)) {
        byId.set(id, { ...entry, attached: false });
        if (entry.note.about !== null) changed.add(entry.note.about);
      }
    }
    if (changed.size === 0) return;
    await this.save([...byId.values()], changed);
  }

  async parked(link: Pick<KeptLink, "computerId" | "cloudWorkspaceId" | "linkId" | "owner">, notes: readonly RemoteNote[]): Promise<void> {
    if (notes.length === 0) return;
    const entries = await this.load();
    const byId = new Map(entries.map((entry) => [entry.note.id, entry]));
    const changed = new Set<string>();
    for (const note of notes) {
      if (note.about === null || note.anchor === undefined) continue;
      const before = byId.get(note.id);
      const name = (person: RemoteNotePerson, known: RemoteNotePerson | undefined): RemoteNotePerson =>
        person.name !== null || known === undefined || known.id !== person.id ? person : known;
      const keptState = before !== undefined && this.marked.has(threadOf(note)) ? before.note : null;
      const merged: RemoteNote = {
        ...note,
        from: name(note.from, before?.note.from),
        to: note.to === "everyone" || before === undefined || before.note.to === "everyone" ? note.to : name(note.to, before.note.to),
        seen: true,
        link: link.linkId,
        ...(keptState === null ? {} : { state: keptState.state, doneBy: keptState.doneBy, doneAt: keptState.doneAt }),
      };
      byId.set(note.id, { computerId: link.computerId, cloudWorkspaceId: link.cloudWorkspaceId, linkId: link.linkId, owner: link.owner, attached: false, note: merged });
      changed.add(note.about);
    }
    await this.save([...byId.values()], changed);
  }

  /** 挂着的串在互联电脑上改，不在这里 */
  async mark(args: KeptThreadMarkArgs): Promise<KeptMarkResult> {
    const entries = await this.load();
    const members = entries.filter((entry) => entry.note.about === args.sessionId && threadOf(entry.note) === args.thread && !entry.attached);
    if (members.length === 0) return { ok: false, failure: "not-found" };
    const owner = members[0]?.owner ?? "";
    const done = args.state === "done";
    const at = this.now();
    const ids = new Set(members.map((entry) => entry.note.id));
    this.marked.set(args.thread, args.state);
    await this.save(
      entries.map((entry) =>
        ids.has(entry.note.id)
          ? { ...entry, note: { ...entry.note, state: args.state, doneBy: done ? { id: owner, name: null } : null, doneAt: done ? at : null } }
          : entry,
      ),
      [args.sessionId],
    );
    return { ok: true };
  }

  async restoreStates(link: Pick<KeptLink, "computerId" | "cloudWorkspaceId">, sessionIds: readonly string[]): Promise<{ thread: string; state: RemoteNoteState }[]> {
    const entries = await this.load();
    const wanted = new Set(sessionIds);
    const threads = new Set(entries.filter((entry) => sameTarget(entry, link) && wanted.has(entry.note.about ?? "")).map((entry) => threadOf(entry.note)));
    return [...this.marked].filter(([thread]) => threads.has(thread)).map(([thread, state]) => ({ thread, state }));
  }
}
