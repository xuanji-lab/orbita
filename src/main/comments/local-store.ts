/**
 * 只有我看得到的评论（shared/local-comments.ts）。整份一个 JSON 文件，原子写、串行写；读坏了当空的（最坏是少了几条私人批注，
 * 不会把别的文件带坏）。
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  parseLocalComment,
  type LocalComment,
  type LocalCommentPostArgs,
  type LocalCommentResult,
  type LocalCommentRetractArgs,
  type LocalThreadMarkArgs,
} from "../../shared/local-comments.ts";
import { writeTextAtomic } from "../atomic-write.ts";

/** 每条会话至多这么多条：过了就不收新的（私人批注，不该长到这个数） */
const PER_SESSION_MAX = 2000;

function membersOf(items: readonly LocalComment[], sessionId: string, thread: string): LocalComment[] {
  return items
    .filter((item) => item.sessionId === sessionId && ((item.id === thread && item.thread === undefined) || item.thread === thread))
    .sort((a, b) => a.at - b.at);
}

/** 第一条在就看它，撤回了看最早那条回复 */
function headOf(members: readonly LocalComment[], thread: string): LocalComment | undefined {
  return members.find((item) => item.id === thread && item.thread === undefined) ?? members[0];
}

export class LocalCommentStore {
  private readonly path: string;
  private readonly onChange: (sessionId: string) => void;
  private readonly now: () => number;
  private items: LocalComment[] | null = null;
  private loading: Promise<LocalComment[]> | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(path: string, onChange: (sessionId: string) => void = () => undefined, now: () => number = () => Date.now()) {
    this.path = path;
    this.onChange = onChange;
    this.now = now;
  }

  private async load(): Promise<LocalComment[]> {
    if (this.items !== null) return this.items;
    this.loading ??= (async () => {
      const items: LocalComment[] = [];
      try {
        const raw: unknown = JSON.parse(await readFile(this.path, "utf8"));
        const list: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "items") : null;
        const seen = new Set<string>();
        for (const entry of Array.isArray(list) ? list : []) {
          const comment = parseLocalComment(entry);
          if (comment !== null && !seen.has(comment.id)) {
            seen.add(comment.id);
            items.push(comment);
          }
        }
      } catch {
        // 没有 / 坏了：当空的
      }
      this.items = items;
      return items;
    })();
    return this.loading;
  }

  private async save(next: LocalComment[], changed: Iterable<string>): Promise<void> {
    this.items = next;
    const text = `${JSON.stringify({ version: 1, items: next })}\n`;
    const write = this.chain.then(() => writeTextAtomic(this.path, text, { mode: 0o600 }));
    this.chain = write.catch(() => undefined);
    await write;
    for (const sessionId of new Set(changed)) this.onChange(sessionId);
  }

  async list(sessionId: string): Promise<LocalComment[]> {
    return (await this.load()).filter((item) => item.sessionId === sessionId).sort((a, b) => a.at - b.at);
  }

  async sessionsWithComments(): Promise<Set<string>> {
    return new Set((await this.load()).map((item) => item.sessionId));
  }

  async post(args: LocalCommentPostArgs): Promise<LocalCommentResult> {
    const items = await this.load();
    if (items.filter((item) => item.sessionId === args.sessionId).length >= PER_SESSION_MAX) return { ok: false, failure: "not-allowed" };
    const base = { id: randomBytes(8).toString("hex"), sessionId: args.sessionId, by: null, text: args.text.trim(), at: this.now(), state: "open" as const, doneAt: null };
    if (args.anchor !== undefined) {
      await this.save([...items, { ...base, anchor: args.anchor }], [args.sessionId]);
      return { ok: true };
    }
    const thread = args.thread ?? "";
    const members = membersOf(items, args.sessionId, thread);
    const head = headOf(members, thread);
    if (head === undefined) return { ok: false, failure: "thread-gone" };
    if (head.state === "done") return { ok: false, failure: "thread-done" };
    if (args.re !== undefined && !members.some((item) => item.id === args.re)) return { ok: false, failure: "not-found" };
    const reply: LocalComment = { ...base, anchor: head.anchor, thread, ...(args.re === undefined ? {} : { re: args.re }) };
    await this.save([...items, reply], [args.sessionId]);
    return { ok: true };
  }

  /** 只有我写的能撤回；收回本机时抄下来的别人那几条不能 */
  async retract(args: LocalCommentRetractArgs): Promise<LocalCommentResult> {
    const items = await this.load();
    const target = items.find((item) => item.id === args.id && item.sessionId === args.sessionId);
    if (target === undefined) return { ok: false, failure: "not-found" };
    if (target.by !== null) return { ok: false, failure: "not-allowed" };
    await this.save(
      items.filter((item) => item !== target),
      [args.sessionId],
    );
    return { ok: true };
  }

  async mark(args: LocalThreadMarkArgs): Promise<LocalCommentResult> {
    const items = await this.load();
    const members = new Set(membersOf(items, args.sessionId, args.thread));
    if (members.size === 0) return { ok: false, failure: "not-found" };
    const doneAt = args.state === "done" ? this.now() : null;
    await this.save(
      items.map((item) => (members.has(item) ? { ...item, state: args.state, doneAt } : item)),
      [args.sessionId],
    );
    return { ok: true };
  }

  /**
   * 共享出去时随副本上传的：我开的串里我写的那几条（别人开的串是收回本机时抄下来的，留在本机）。
   * 第一条撤回了的串，最早那条回复当第一条传
   */
  async uploadable(sessionIds: ReadonlySet<string>): Promise<LocalComment[]> {
    const items = (await this.load()).filter((item) => sessionIds.has(item.sessionId));
    const threads = new Map<string, LocalComment[]>();
    for (const item of items) {
      const key = `${item.sessionId}/${item.thread ?? item.id}`;
      threads.set(key, [...(threads.get(key) ?? []), item]);
    }
    const out: LocalComment[] = [];
    for (const members of threads.values()) {
      const sorted = [...members].sort((a, b) => a.at - b.at);
      const thread = sorted[0]?.thread ?? sorted[0]?.id ?? "";
      if (headOf(sorted, thread)?.by !== null) continue;
      out.push(...sorted.filter((item) => item.by === null));
    }
    return out;
  }

  async count(sessionIds: ReadonlySet<string>): Promise<number> {
    return (await this.uploadable(sessionIds)).length;
  }

  async remove(ids: ReadonlySet<string>): Promise<void> {
    const items = await this.load();
    const doomed = items.filter((item) => ids.has(item.id));
    if (doomed.length === 0) return;
    await this.save(
      items.filter((item) => !ids.has(item.id)),
      doomed.map((item) => item.sessionId),
    );
  }

  /** 收回本机时抄下来的：id 已经在的不重复收 */
  async keep(copies: readonly LocalComment[]): Promise<void> {
    if (copies.length === 0) return;
    const items = await this.load();
    const known = new Set(items.map((item) => item.id));
    const fresh = copies.filter((item) => {
      if (known.has(item.id)) return false;
      known.add(item.id);
      return true;
    });
    if (fresh.length === 0) return;
    await this.save(
      [...items, ...fresh],
      fresh.map((item) => item.sessionId),
    );
  }
}
