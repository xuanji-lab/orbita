/**
 * 一条共享会话的本机日志这一轮给不出可信的答案（在 unreadableLogs 里：0 字节而那边的副本有内容、目录、读不了……）：
 * 这一轮里关于它的任何东西都不发到互联电脑上——不传副本、不换代、不写产出清单、不去掉清单里的项、不做「修好了」的清理。
 * 每一种开始一轮的方式（启动时对账、立即同步、定时对账、它自己的 meta / 记录变了、心跳到点重试）都走三轮。
 * 本机这一侧按 index.ts 接（SessionStore、StatusDigestStore、localOutputsDeps、MirrorService）；互联电脑是内存里的一份，
 * 按真助手的规矩回 mirror-* 命令，不起 sh / python3：Windows 上也跑。定时器由测试拨，钟由测试拨，不靠睡。
 */
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadRemoteConfig, serializeRemoteConfig } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { blankLogOf, localOutputs, localOutputsDeps } from "./mirror-files.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { helperRequestOf } from "./test-rig.ts";
import { NO_FIFO, READ_FLAGS, makeFifo, releaseFifo, watchOpens, within } from "../fifo.test-util.ts";
import { StatusDigestStore } from "../session/status-digest.ts";
import { SessionStore } from "../session/store.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import { childSessions, type SessionMeta, type SessionRecord } from "../../shared/session.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

type MirrorDeps = ConstructorParameters<typeof MirrorService>[0];
type MirrorTuning = NonNullable<MirrorDeps["tuning"]>;

const ME = "ab".repeat(16);
const LINK_ID = "lk-0000000000000001";
const CLOUD_WS = "ws-0123456789ab";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "33333333-3333-4333-8333-333333333333";
const KID = "44444444-4444-4444-8444-444444444444";
const KID2 = "55555555-5555-4555-8555-555555555555";
const UNRELATED = "99999999-9999-4999-8999-999999999999";

const HEARTBEAT_MS = 999_000;
const RETRY_MS = 60_000;
const RECONCILE_MS = 600_000;
const TUNING: Partial<MirrorTuning> = { debounceMs: 7, maxDelayMs: 70, heartbeatMs: HEARTBEAT_MS, backoffMs: [11, 13, RETRY_MS], reconcileMs: RECONCILE_MS };

// ───────────────────────── 互联电脑（内存里，按 helper.ts 的 mirror_apply / mirror-files-set 的规矩） ─────────────────────────

interface CloudSession {
  meta: Record<string, unknown>;
  log: Buffer;
  part: Buffer | null;
}

interface Sent {
  cmd: string;
  args: Record<string, unknown>;
  body: string;
}

class FakeCloud {
  readonly sessions = new Map<string, CloudSession>();
  readonly files = new Map<string, unknown[]>();
  readonly blobs = new Map<string, Map<string, Buffer>>();
  readonly requests: Sent[] = [];
  private generation = 1000;
  /** 每次 mirror-push 收到、落盘之前（同步）：测试在那一刻插一件事 */
  onPush: ((items: readonly Record<string, unknown>[]) => void) | undefined;

  readonly exec: SshExecutor = async (request) => {
    const payload = helperRequestOf(request);
    if (payload === null) return { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null };
    const stdin = request.stdin ?? "";
    const body = stdin.slice(stdin.indexOf("\n") + 1);
    this.requests.push({ cmd: payload.cmd, args: payload.args, body });
    try {
      const data = this.handle(payload.cmd, payload.args, body);
      return { code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null };
    } catch (error) {
      const code = error instanceof CloudError ? error.code : "internal";
      return { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code, message: String(error) } })}\n`, stderr: "", timedOut: false, spawnError: null };
    }
  };

  /** 这条副本在互联电脑上的全部：meta、日志、产出清单、每个 blob 的字节 */
  snapshot(id: string): string {
    const session = this.sessions.get(id);
    const blobs = [...(this.blobs.get(id) ?? new Map<string, Buffer>())].map(([sha, bytes]) => [sha, bytes.toString("base64")]).sort();
    return JSON.stringify({ meta: session?.meta ?? null, log: session?.log.toString("base64") ?? null, files: this.files.get(id) ?? null, blobs });
  }

  names(id: string): string[] {
    return (this.files.get(id) ?? []).map((entry) => String(Reflect.get(entry as object, "name"))).sort();
  }

  /** 从 since 起发过的请求里，参数或正文里提到 id 的那几条 */
  mentioning(id: string, since: number): string[] {
    return this.requests.slice(since).filter((sent) => JSON.stringify(sent.args).includes(id) || sent.body.includes(id)).map((sent) => sent.cmd);
  }

  private handle(cmd: string, args: Record<string, unknown>, body: string): unknown {
    if (cmd === "mirror-state") {
      return {
        link: { linkId: LINK_ID, cloudWorkspaceId: CLOUD_WS, ownerId: ME, client: { name: "orbita", version: "0.0.0-test" }, createdAt: 1, aliveAt: 1, running: [] },
        targetMissing: false,
        sessions: [...this.sessions.values()].map((session) => session.meta),
        files: Object.fromEntries([...this.files].filter(([id]) => this.sessions.has(id))),
        now: 1,
      };
    }
    if (cmd === "mirror-push") return { results: this.push(args, Buffer.from(body, "utf8")), now: 1 };
    if (cmd === "mirror-file-put") return this.filePut(args, body);
    if (cmd === "mirror-files-set") return this.filesSet(args);
    if (cmd === "comment-restore") return { restored: 0 };
    if (cmd === "comment-collect") return { notes: [], referred: [] };
    if (cmd === "mirror-remove") {
      const ids = Array.isArray(args["sessionIds"]) ? (args["sessionIds"] as string[]) : [];
      for (const id of ids) {
        this.sessions.delete(id);
        this.files.delete(id);
        this.blobs.delete(id);
      }
      return { removed: ids, linkMissing: false, parked: [] };
    }
    throw new CloudError("unknown-command", cmd);
  }

  private push(args: Record<string, unknown>, data: Buffer): unknown[] {
    const items = Array.isArray(args["items"]) ? (args["items"] as Record<string, unknown>[]) : [];
    this.onPush?.(items);
    let at = 0;
    return items.map((item) => {
      const length = Number(item["length"]);
      const chunk = data.subarray(at, at + length);
      at += length;
      return this.apply(item, chunk);
    });
  }

  private apply(item: Record<string, unknown>, chunk: Buffer): unknown {
    const id = String(item["sessionId"]);
    const expect = item["expect"] as { generation: number; bytes?: number; partBytes?: number };
    const session = this.sessions.get(id);
    const generation = session === undefined ? 0 : Number(session.meta["generation"]);
    const committed = session?.log.length ?? 0;
    const partBytes = session?.part?.length ?? 0;
    const conflict = { sessionId: id, ok: false, code: "conflict", meta: session?.meta ?? null, partBytes };
    if (expect.generation !== generation) return conflict;
    const op = item["op"];
    if ((op === "append" || op === "meta") && expect.bytes !== committed) return conflict;
    if (op === "append") {
      const meta = this.meta(item, session === undefined ? (this.generation += 1) : generation, committed + chunk.length);
      this.sessions.set(id, { meta, log: Buffer.concat([session?.log ?? Buffer.alloc(0), chunk]), part: session?.part ?? null });
      return { sessionId: id, ok: true, meta };
    }
    if (session === undefined) return conflict;
    if (op === "meta") {
      session.meta = { ...this.marks(session.meta, item), title: item["title"] };
      return { sessionId: id, ok: true, meta: session.meta };
    }
    if (op === "stage") {
      const offset = expect.partBytes ?? 0;
      if (offset > partBytes) return conflict;
      session.part = Buffer.concat([(session.part ?? Buffer.alloc(0)).subarray(0, offset), chunk]);
      return { sessionId: id, ok: true, meta: session.meta, partBytes: session.part.length };
    }
    if (session.part === null || session.part.length !== expect.partBytes) return conflict;
    const meta = this.meta(item, generation + 1, session.part.length);
    this.sessions.set(id, { meta, log: session.part, part: null });
    return { sessionId: id, ok: true, meta, partBytes: 0 };
  }

  private meta(item: Record<string, unknown>, generation: number, bytes: number): Record<string, unknown> {
    const source = item["source"] as { bytes: number; anchor: string };
    return this.marks({ sessionId: item["sessionId"], format: { name: "orbita-jsonl", version: 1 }, title: item["title"], createdAt: item["createdAt"], generation, bytes, source, changedAt: 1, syncedAt: 1 }, item);
  }

  private marks(meta: Record<string, unknown>, item: Record<string, unknown>): Record<string, unknown> {
    const { archived: _archived, kind: _kind, referred: _referred, ...rest } = meta;
    return { ...rest, ...(item["archived"] === true ? { archived: true } : {}), ...(item["kind"] === "chat" ? { kind: "chat" } : {}), ...(item["referred"] === true ? { referred: true } : {}) };
  }

  private filePut(args: Record<string, unknown>, body: string): unknown {
    const id = String(args["sessionId"]);
    if (!this.sessions.has(id)) throw new CloudError("no-copy", id);
    const chunk = Buffer.from(body, "base64");
    const blobs = this.blobs.get(id) ?? new Map<string, Buffer>();
    this.blobs.set(id, blobs);
    const sha = String(args["sha256"]);
    const part = `${sha}.part`;
    const offset = Number(args["offset"]);
    const joined = Buffer.concat([(blobs.get(part) ?? Buffer.alloc(0)).subarray(0, offset), chunk]);
    if (joined.length < Number(args["size"])) {
      blobs.set(part, joined);
      return { done: false, partBytes: joined.length };
    }
    blobs.delete(part);
    assert.equal(createHash("sha256").update(joined).digest("hex"), sha);
    blobs.set(sha, joined);
    return { done: true, partBytes: joined.length };
  }

  private filesSet(args: Record<string, unknown>): unknown {
    const id = String(args["sessionId"]);
    if (!this.sessions.has(id)) throw new CloudError("no-copy", id);
    const entries = Array.isArray(args["files"]) ? (args["files"] as Record<string, unknown>[]) : [];
    if (entries.length === 0) {
      this.files.delete(id);
      this.blobs.delete(id);
      return { files: [] };
    }
    const blobs = this.blobs.get(id) ?? new Map<string, Buffer>();
    for (const entry of entries) if (entry["sha256"] !== null && !blobs.has(String(entry["sha256"]))) throw new CloudError("missing-blob", String(entry["id"]));
    const keep = new Set(entries.map((entry) => String(entry["sha256"])));
    for (const sha of [...blobs.keys()]) if (!keep.has(sha)) blobs.delete(sha);
    this.files.set(id, entries);
    return { files: entries };
  }
}

class CloudError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ───────────────────────── 本机这一侧（接法同 index.ts） ─────────────────────────

interface Timer {
  run: () => void;
  ms: number;
  live: boolean;
}

let root = "";
let sessionsDir = "";
let work = "";
let configPath = "";
let cloud: FakeCloud;
let clock = 1_000_000;
let timers: Timer[] = [];
let views: CloudLinkView[] = [];
let store: SessionStore;
let digests: StatusDigestStore;
let mirror: MirrorService;
/** 算产出之前先跑它（在闸之后、读摘要之前）：把「闸看过之后日志才变」摆在确定的一刻 */
let beforeOutputs: ((owner: SessionMeta) => Promise<void>) | null = null;
/** 上传副本那一侧问过「一条记录都没有吗」、拿到回答之后跑它：把「问过之后日志才变」摆在确定的一刻 */
let afterBlankCheck: ((id: string) => Promise<void>) | null = null;

function meta(id: string, workspaceId: string | null, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `会话 ${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd: work,
    providerId: "zai",
    modelId: "glm-5.3",
    thinkingLevel: "medium",
    createdAt: 1000,
    updatedAt: 1000,
    workspaceId,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

let counter = 0;
function said(text: string): SessionRecord {
  counter += 1;
  return { id: `u${String(counter)}`, role: "user", content: [{ type: "text", text }], timestamp: 2000 + counter } as unknown as SessionRecord;
}

/** 一轮写了 path、回答里点了它的名：状态摘要（与上传的产出）把它算作这条会话的产出 */
function wrote(path: string): SessionRecord[] {
  counter += 2;
  return [
    { id: `a${String(counter)}`, role: "assistant", status: "complete", content: [{ type: "text", text: `写好了 ${path}` }], timestamp: 2000 + counter },
    { id: `f${String(counter)}`, role: "file-turn", timestamp: 2000 + counter, changes: [{ path, before: { kind: "absent" }, after: { kind: "absent" }, added: 1, removed: 0 }] },
  ] as unknown as SessionRecord[];
}

async function output(id: string, name: string, text: string): Promise<void> {
  const path = join(work, name);
  await writeFile(path, text);
  for (const record of wrote(path)) await store.record(id, record);
}

const live = (): Timer[] => timers.filter((timer) => timer.live);

/** 一轮跑完 = 它之后排了下一个定时器（afterRun 一定会排）；排着的不是心跳就拨它，直到只剩心跳 */
async function settle(what: string): Promise<void> {
  for (let fired = 0; ; fired += 1) {
    const until = Date.now() + 20_000;
    while (live().length === 0) {
      if (Date.now() > until) assert.fail(`${what}: a run never finished`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const next = live().at(-1);
    assert.ok(next !== undefined);
    if (next.ms === HEARTBEAT_MS) return;
    assert.ok(fired < 40, `${what}: still scheduling runs after ${String(fired)} (${String(next.ms)} ms)`);
    next.live = false;
    next.run();
  }
}

function heartbeat(): void {
  const beat = live().find((timer) => timer.ms === HEARTBEAT_MS);
  assert.ok(beat !== undefined, "a heartbeat is scheduled");
  beat.live = false;
  beat.run();
}

/** 应用（重新）启动：新的 SessionStore、StatusDigestStore、上传服务，同 index.ts 的接法 */
async function boot(tuning: Partial<MirrorTuning> = TUNING): Promise<void> {
  let current: MirrorService | null = null;
  const own = new StatusDigestStore(sessionsDir, { persistDelayMs: 1 });
  const sessions = new SessionStore(sessionsDir, undefined, undefined, {
    onRecordAppended: (id) => {
      own.touch(id);
      current?.onRecordAppended(id);
    },
    onLogReplaced: (id) => {
      own.invalidate(id);
      current?.onLogReplaced(id);
    },
    onLogSeeded: (id, records, logBytes) => {
      own.seed(id, records, logBytes);
      current?.onLogSeeded(id);
    },
    onRemoved: (id) => {
      void own.remove(id);
      current?.onRemoved(id);
    },
    onMetaWritten: (id) => current?.onMetaWritten(id),
  });
  timers = [];
  current = new MirrorService({
    configPath,
    sessions,
    writer: sessions,
    hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_PRIVATE,
    clientVersion: "0.0.0-test",
    exec: cloud.exec,
    onChange: (next) => (views = next),
    now: () => clock,
    timers: {
      set: (run, ms) => {
        const timer = { run, ms, live: true };
        timers.push(timer);
        return timer;
      },
      clear: (handle) => {
        (handle as Timer).live = false;
      },
    },
    outputs: async (owner) => {
      await beforeOutputs?.(owner);
      return localOutputs(
        localOutputsDeps(
          own,
          async (id) => childSessions(await sessions.list(), id),
          async () => [work],
          async () => (await sessions.unreadableMetas()).size > 0,
        ),
        owner,
      );
    },
    logBlank: async (id) => {
      const blank = await blankLogOf(own)(id);
      await afterBlankCheck?.(id);
      return blank;
    },
    tuning,
  });
  store = sessions;
  digests = own;
  mirror = current;
  await mirror.start();
  await settle("boot");
}

async function shutdown(): Promise<void> {
  await mirror.stop();
  await digests.flush();
}

async function writeConfig(transformRev: number | undefined): Promise<void> {
  await writeFile(
    configPath,
    serializeRemoteConfig({
      hosts: [{ id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } }],
      links: [{ linkId: LINK_ID, localWorkspaceId: WS_SHARED, computerId: "cloud-a", cloudWorkspaceId: CLOUD_WS, cloudWorkspaceName: "game", ownerId: ME, linkedAt: 1, pendingUnlink: false, ...(transformRev === undefined ? {} : { transformRev }) }],
    }),
  );
}

beforeEach(async () => {
  mock.method(console, "warn", () => undefined);
  root = await realpath(await mkdtemp(join(tmpdir(), "orbita-log-gate-")));
  sessionsDir = join(root, "sessions");
  work = join(root, "work");
  configPath = join(root, "remote.json");
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(work, { recursive: true });
  await writeConfig(3);
  cloud = new FakeCloud();
  clock = 1_000_000;
  views = [];
  beforeOutputs = null;
  afterBlankCheck = null;
  await boot();
});

afterEach(async () => {
  await shutdown();
  await rm(root, { recursive: true, force: true });
  mock.restoreAll();
});

const view = (): CloudLinkView | undefined => views.find((entry) => entry.linkId === LINK_ID);
const logOf = (id: string): string => join(sessionsDir, `${id}.jsonl`);

async function inSync(id: string): Promise<boolean> {
  const local = await readFile(logOf(id)).catch(() => null);
  const copy = cloud.sessions.get(id);
  return local !== null && copy !== undefined && Reflect.get(copy.meta["source"] as object, "bytes") === local.length;
}

/** S1 有产出 report.md，S2 是同一工作区里好好的一条；两条都传上去了 */
async function shared(): Promise<void> {
  await store.ensureSession(meta(S1, WS_SHARED));
  await store.record(S1, said("把实验整理成报告"));
  await output(S1, "report.md", "# 报告\n");
  await store.ensureSession(meta(S2, WS_SHARED));
  await store.record(S2, said("二"));
  await mirror.syncNow({ localWorkspaceId: WS_SHARED });
  await settle("shared");
  assert.ok((await inSync(S1)) && (await inSync(S2)), "both copies uploaded");
  assert.deepEqual(cloud.names(S1), ["report.md"], "the output is on the linked computer");
  await digests.flush();
}

/**
 * 守卫：这一轮里没有一条请求提到这条会话（参数与正文），互联电脑上它的 meta、日志、产出清单、blob 一个字节不变；
 * 关联照常 synced、不算待同步、那一行点名它。往这一轮里加一样会给这条会话发东西、却不先问 logUntrusted 的，这里就红
 */
async function untouched(id: string, before: string, since: number, what: string): Promise<void> {
  assert.deepEqual(cloud.mentioning(id, since), [], `${what}: nothing about ${id} was sent`);
  assert.equal(cloud.snapshot(id), before, `${what}: its copy, outputs index and blobs on the linked computer are byte for byte as they were`);
  assert.equal(view()?.state, "synced", `${what}: the link is synced (${JSON.stringify(view())})`);
  assert.equal(view()?.pendingSessions, 0, `${what}: not counted as pending`);
  assert.deepEqual(view()?.unreadableLogs, [id], `${what}: the line names it`);
}

const triggers: readonly (readonly [string, (round: number) => Promise<void>])[] = [
  [
    "启动时对账（重启）",
    async () => {
      await shutdown();
      await boot();
    },
  ],
  ["立即同步", async () => mirror.syncNow({ localWorkspaceId: WS_SHARED })],
  [
    "十分钟一次的对账（心跳那一轮到了对账的点）",
    async () => {
      clock += RECONCILE_MS;
      heartbeat();
    },
  ],
  ["它自己的 meta 变了（置顶）", async (round) => store.setPinned(S1, round % 2 === 1)],
  ["它自己的记录变了（追加回调，日志由别处截空）", async () => mirror.onRecordAppended(S1)],
  [
    "心跳到了再试的点",
    async () => {
      clock += RETRY_MS;
      heartbeat();
    },
  ],
];

describe("守卫：本机日志被截成 0 字节、那边的副本与产出都有内容——这条会话这一轮什么都不发，三轮都是；修好之后普通的一轮补上", () => {
  for (const [how, trigger] of triggers) for (const digestKnows of [true, false]) {
    const knows = digestKnows ? "摘要记得它有过内容" : "摘要不知道它有过内容（status.json 丢了、这一进程也没读过它：同重启后 status.json 坏了）";
    test(`${how} · ${knows}：第一、二、三轮不发它的产出清单、不换代、不动那边的一个字节，那一行点名它；内容回来后下一次普通的一轮传上副本与新的产出`, async () => {
      await shared();
      const content = await readFile(logOf(S1));
      const before = cloud.snapshot(S1);
      await writeFile(logOf(S1), "");
      if (!digestKnows) digests.invalidate(S1);
      if (how === "心跳到了再试的点") {
        const since = cloud.requests.length;
        mirror.onRecordAppended(S1);
        await settle("noticed");
        await untouched(S1, before, since, "noticed");
      }
      for (const round of [1, 2, 3]) {
        const since = cloud.requests.length;
        await trigger(round);
        await settle(`round ${String(round)}`);
        await untouched(S1, before, since, `round ${String(round)}`);
        assert.ok(await inSync(S2), `round ${String(round)}: the other session is in sync`);
      }
      const late = join(work, "late.md");
      await writeFile(late, "后来的");
      await writeFile(logOf(S1), Buffer.concat([content, Buffer.from(wrote(late).map((record) => `${JSON.stringify(record)}\n`).join(""))]));
      clock += RETRY_MS;
      heartbeat();
      await settle("after the repair");
      assert.ok(await inSync(S1), "the copy caught up");
      assert.deepEqual(cloud.names(S1), ["late.md", "report.md"], "the outputs caught up, the old one kept");
      assert.equal(view()?.unreadableLogs, undefined, "no longer named");
    });
  }

  test("老实的新会话（日志 0 字节、那边什么都没有）：照今天的样子——不点名、不发、不算待同步；说了第一句就传", async () => {
    await shared();
    await store.ensureSession(meta(S3, WS_SHARED));
    await writeFile(logOf(S3), "");
    for (const round of [1, 2]) {
      const since = cloud.requests.length;
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await settle(`round ${String(round)}`);
      assert.deepEqual(cloud.mentioning(S3, since), [], `round ${String(round)}: nothing sent for it`);
      assert.equal(view()?.unreadableLogs, undefined, `round ${String(round)}: not named`);
      assert.equal(view()?.state, "synced");
      assert.equal(view()?.pendingSessions, 0);
    }
    await store.record(S3, said("第一句"));
    await settle("first line");
    assert.ok(await inSync(S3));
  });
});

describe("这一轮 plan 没轮到它（待传的多过一轮推得完的）：产出清单之前照样先看它的日志此刻可不可信", () => {
  const breakings: readonly (readonly [string, () => Promise<void>])[] = [
    ["日志被截成 0 字节", async () => writeFile(logOf(S1), "")],
    [
      "日志的位置上成了目录",
      async () => {
        await rm(logOf(S1));
        await mkdir(logOf(S1));
      },
    ],
  ];
  for (const [how, breakIt] of breakings) test(`${how}、摘要不知道它有过内容（没有 status.json）、它排在一轮推不完的后面：第一、二、三轮没有一条请求提到它，那边一个字节不变，那一行点名它；修好后普通的一轮补上`, async () => {
    await shutdown();
    await boot({ ...TUNING, maxPushesPerRun: 1, pushBytes: 300 });
    await shared();
    const content = await readFile(logOf(S1));
    const before = cloud.snapshot(S1);
    await breakIt();
    digests.invalidate(S1);
    const watched = watchOpens(logOf(S1));
    for (const round of [1, 2, 3]) {
      const since = cloud.requests.length;
      await store.record(S2, said(`这一句够长，一轮推不完：${"长".repeat(200)}`));
      mirror.onRecordAppended(S1);
      await settle(`round ${String(round)}`);
      const planned = cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-push");
      assert.ok(planned.length > 0 && planned.every((sent) => !JSON.stringify(sent.args).includes(S1)), `round ${String(round)}: S2 was pushed, S1 was never in a push`);
      await untouched(S1, before, since, `round ${String(round)}`);
      assert.ok(await inSync(S2), `round ${String(round)}: the other session is in sync`);
      assert.equal(await watched.open(), 0, `round ${String(round)}: every handle on its log closed`);
    }
    watched.restore();
    assert.ok(watched.handles.length > 0, "its log was opened (and every handle closed)");
    await rm(logOf(S1), { recursive: true });
    const late = join(work, "late.md");
    await writeFile(late, "后来的");
    await writeFile(logOf(S1), Buffer.concat([content, Buffer.from(wrote(late).map((record) => `${JSON.stringify(record)}\n`).join(""))]));
    clock += RETRY_MS;
    heartbeat();
    await settle("after the repair");
    assert.ok(await inSync(S1), "the copy caught up");
    assert.deepEqual(cloud.names(S1), ["late.md", "report.md"], "the outputs caught up, the old one kept");
    assert.equal(view()?.unreadableLogs, undefined, "no longer named");
  });
});

describe("没有证据说产出没了，那边清单里记着的就一项不少：日志 0 字节 / 不在、过去的长度不知道", () => {
  /** S1 有 own.md；子会话 KID 有 kid.md、KID2 有 kid2.md；都传上去了，摘要落了盘 */
  async function family(): Promise<void> {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, said("父"));
    await output(S1, "own.md", "own");
    await store.ensureSession(meta(KID, WS_SHARED, { parentId: S1, title: "子一" }));
    await store.record(KID, said("子"));
    await output(KID, "kid.md", "kid");
    await store.ensureSession(meta(KID2, WS_SHARED, { parentId: S1, title: "子二" }));
    await store.record(KID2, said("子二"));
    await output(KID2, "kid2.md", "kid2");
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("shared");
    assert.deepEqual(cloud.names(S1), ["kid.md", "kid2.md", "own.md"]);
    await digests.flush();
  }
  const statusOf = (id: string): string => join(sessionsDir, `${id}.status.json`);
  const statuses: readonly (readonly [string, (id: string) => Promise<void>])[] = [
    ["status.json 不在", async (id) => rm(statusOf(id), { force: true })],
    ["status.json 坏了（不是 JSON）", async (id) => writeFile(statusOf(id), "{not json")],
    ["status.json 记着的偏移是 0", async (id) => writeFile(statusOf(id), JSON.stringify({ ...(JSON.parse(await readFile(statusOf(id), "utf8")) as object), logOffset: 0 }))],
    ["status.json 记着它有过内容", async () => undefined],
  ];
  const HALF_LINE = "日志换成了没写完的半行";
  const breaks: readonly (readonly [string, (id: string) => Promise<void>])[] = [
    ["日志被截成 0 字节", async (id) => writeFile(logOf(id), "")],
    ["日志换成了一个换行", async (id) => writeFile(logOf(id), "\n")],
    ["日志换成了几个空格加换行", async (id) => writeFile(logOf(id), "   \n")],
    ["日志换成了一行坏 JSON", async (id) => writeFile(logOf(id), "{bad json}\n")],
    [HALF_LINE, async (id) => writeFile(logOf(id), '{"id":')],
    ["日志不在了（meta 还在）", async (id) => rm(logOf(id))],
  ];
  /** 这几种说不上「一条都没有」之外的事：只配 status.json 不在 */
  const onlyWithoutStatus = new Set(["日志不在了（meta 还在）", HALF_LINE]);
  /** 从 since 起（含重启那一轮）与父会话的 meta 变了、立即同步各一轮：每一轮都不写清单、不传产出，那边一个字节不变（副本没换代） */
  async function rounds(before: string, what: string, since: number): Promise<void> {
    const triggers: readonly (readonly [string, () => Promise<void>])[] = [
      ["重启（启动时对账）", async () => undefined],
      ["父会话的 meta 变了", async () => store.setPinned(S1, true)],
      ["立即同步", async () => mirror.syncNow({ localWorkspaceId: WS_SHARED })],
      ["再立即同步一次", async () => mirror.syncNow({ localWorkspaceId: WS_SHARED })],
    ];
    let from = since;
    for (const [how, trigger] of triggers) {
      await trigger();
      await settle(`${what} · ${how}`);
      const sent = cloud.requests.slice(from).map((request) => request.cmd).filter((cmd) => cmd === "mirror-files-set" || cmd === "mirror-file-put");
      assert.deepEqual(sent, [], `${what} · ${how}: no outputs index written, no output uploaded`);
      assert.equal(cloud.snapshot(S1), before, `${what} · ${how}: the parent's copy, index and blobs are byte for byte as they were`);
      from = cloud.requests.length;
    }
  }
  /** 日志放回来、子会话又写了一份：不点、不重启，心跳到了再试的点那一轮就传上去 */
  async function repaired(id: string, content: Buffer, name: string): Promise<void> {
    await writeFile(logOf(id), content);
    const path = join(work, name);
    await writeFile(path, name);
    await writeFile(logOf(id), Buffer.concat([content, Buffer.from(wrote(path).map((record) => `${JSON.stringify(record)}\n`).join(""))]));
    clock += RETRY_MS;
    heartbeat();
    await settle("after the repair");
    assert.ok(cloud.names(S1).includes(name), `the new output is uploaded by the heartbeat's retry (${cloud.names(S1).join(",")})`);
  }

  for (const [broken, breakLog] of breaks) for (const [status, spoil] of statuses) {
    if (onlyWithoutStatus.has(broken) && status !== "status.json 不在") continue;
    test(`子会话 · ${broken} · ${status} · 重启之后：父会话的清单里记在它名下的一项不少，另一个子会话的照旧；再来一次一样；日志回来后心跳那一轮照常传`, async () => {
      await family();
      const content = await readFile(logOf(KID));
      const before = cloud.snapshot(S1);
      await shutdown();
      await spoil(KID);
      await breakLog(KID);
      const since = cloud.requests.length;
      await boot();
      await rounds(before, `${broken} · ${status}`, since);
      await repaired(KID, content, "kid-later.md");
      assert.deepEqual(cloud.names(S1), ["kid-later.md", "kid.md", "kid2.md", "own.md"]);
    });
  }

  for (const [broken, breakLog] of breaks) for (const [status, spoil] of statuses) {
    if (onlyWithoutStatus.has(broken) && status !== "status.json 不在") continue;
    if (broken === "日志不在了（meta 还在）") continue;
    test(`父会话 · ${broken} · ${status} · 重启之后：副本不被换掉、清单一项不少，由闸点名；日志回来后心跳那一轮对上，新的产出照传`, async () => {
      await family();
      const content = await readFile(logOf(S1));
      const before = cloud.snapshot(S1);
      await shutdown();
      await spoil(S1);
      await breakLog(S1);
      const since = cloud.requests.length;
      await boot();
      await rounds(before, `父会话 · ${broken} · ${status}`, since);
      assert.deepEqual(view()?.unreadableLogs, [S1], "the gate names it");
      await writeFile(logOf(S1), content);
      clock += RETRY_MS;
      heartbeat();
      await settle("after the repair");
      assert.equal(view()?.unreadableLogs, undefined, "no longer named once the log is back");
      assert.equal(cloud.snapshot(S1), before, "the log that came back is the one over there");
      await output(S1, "own-later.md", "later");
      await settle("a new output");
      assert.deepEqual(cloud.names(S1), ["kid.md", "kid2.md", "own-later.md", "own.md"]);
    });
  }

  test("父会话 · 日志换成了一个换行：被闸挡下的那一轮，打开过它的句柄都关上", async () => {
    await family();
    await writeFile(logOf(S1), "\n");
    const watched = watchOpens(logOf(S1));
    try {
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await settle("blank parent");
      assert.deepEqual(view()?.unreadableLogs, [S1]);
      assert.ok(watched.handles.length >= 1, "the log was opened");
      assert.equal(await watched.open(), 0);
    } finally {
      watched.restore();
    }
  });

  for (const [what, replacement] of [
    ["截成一个换行", (size: number) => "\n".repeat(Math.max(1, Math.floor(size / 2)))],
    ["换成同样长、更长的空行", (size: number) => "\n".repeat(size + 64)],
  ] as const) test(`父会话 · 日志换了一份（换代），换代前问过「一条记录都没有吗」之后、提交之前，日志在原处被${what}：不提交，副本、清单一个字节不变；日志回来后照常`, async () => {
    await family();
    const original = await readFile(logOf(S1));
    const before = cloud.snapshot(S1);
    const rewritten = Buffer.from(original.toString("utf8").replace("父", "母"), "utf8");
    let replaced = false;
    afterBlankCheck = async (id) => {
      if (id !== S1 || replaced) return;
      replaced = true;
      writeFileSync(logOf(S1), replacement(rewritten.length));
    };
    writeFileSync(logOf(S1), rewritten);
    const since = cloud.requests.length;
    await store.setPinned(S1, true);
    await settle("replaced after the check");
    afterBlankCheck = null;
    assert.ok(replaced, "the log was replaced right after the check before the regeneration");
    const ops = cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-push").flatMap((sent) => (sent.args["items"] as { op: string; sessionId: string }[]).filter((item) => item.sessionId === S1).map((item) => item.op));
    assert.ok(ops.includes("stage"), `the regeneration started (${ops.join(",")})`);
    assert.equal(ops.includes("commit"), false, "and was never committed");
    assert.deepEqual(cloud.requests.slice(since).map((sent) => sent.cmd).filter((cmd) => cmd === "mirror-files-set" || cmd === "mirror-file-put"), []);
    assert.equal(cloud.snapshot(S1), before, "the parent's copy, index and blobs are byte for byte as they were");
    assert.deepEqual(view()?.unreadableLogs, [S1]);
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("next round");
    assert.equal(cloud.snapshot(S1), before);
    writeFileSync(logOf(S1), original);
    clock += RETRY_MS;
    heartbeat();
    await settle("after the repair");
    assert.equal(view()?.unreadableLogs, undefined);
    await output(S1, "own-later.md", "later");
    await settle("a new output");
    assert.deepEqual(cloud.names(S1), ["kid.md", "kid2.md", "own-later.md", "own.md"]);
  });

  test("父会话 · 换代途中（已经 stage 了一截、还没提交），日志在原处被换成更长的空行：不提交，副本、清单一个字节不变；日志回来后照常", async () => {
    await shutdown();
    await boot({ ...TUNING, pushBytes: 64 });
    await family();
    const before = cloud.snapshot(S1);
    const original = await readFile(logOf(S1));
    const rewritten = Buffer.from(original.toString("utf8").replace("父", "母"), "utf8");
    assert.notEqual(rewritten.toString("utf8"), original.toString("utf8"));
    let replaced = false;
    cloud.onPush = (items) => {
      if (replaced || !items.some((item) => item["sessionId"] === S1 && item["op"] === "stage")) return;
      replaced = true;
      writeFileSync(logOf(S1), "\n".repeat(rewritten.length + 64));
    };
    writeFileSync(logOf(S1), rewritten);
    const since = cloud.requests.length;
    await store.setPinned(S1, true);
    await settle("rewritten while staging");
    cloud.onPush = undefined;
    assert.ok(replaced, "the log was replaced after the first stage");
    const ops = cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-push").flatMap((sent) => (sent.args["items"] as { op: string; sessionId: string }[]).filter((item) => item.sessionId === S1).map((item) => item.op));
    assert.ok(ops.filter((op) => op === "stage").length >= 2, `several stages (${ops.join(",")})`);
    assert.equal(ops.includes("commit"), false, "never committed");
    assert.deepEqual(cloud.requests.slice(since).map((sent) => sent.cmd).filter((cmd) => cmd === "mirror-files-set" || cmd === "mirror-file-put"), []);
    assert.equal(cloud.snapshot(S1), before, "the parent's copy, index and blobs are byte for byte as they were");
    assert.deepEqual(view()?.unreadableLogs, [S1]);
    writeFileSync(logOf(S1), original);
    clock += RETRY_MS;
    heartbeat();
    await settle("after the repair");
    assert.equal(view()?.unreadableLogs, undefined);
    const contentOf = (snapshot: string): unknown => {
      const { log, files, blobs } = JSON.parse(snapshot) as { log: string; files: unknown; blobs: unknown };
      return { log, files, blobs };
    };
    assert.deepEqual(contentOf(cloud.snapshot(S1)), contentOf(before), "the interrupted regeneration is redone from the log that came back: same bytes over there");
  });

  test("子会话 · 日志被截成 0 字节 · status.json 不在 · 重启之后，另一个子会话写了新的：新的照传，记在它名下的一项不少、留着的次序不变", async () => {
    await family();
    const order = (): string[] => ((cloud.files.get(S1) ?? []) as { name: string }[]).map((entry) => entry.name);
    const was = order();
    const content = await readFile(logOf(KID));
    await shutdown();
    await rm(statusOf(KID));
    await writeFile(logOf(KID), "");
    await boot();
    await output(KID2, "kid2-new.md", "kid2 new");
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("the other child wrote");
    assert.deepEqual(cloud.names(S1), ["kid.md", "kid2-new.md", "kid2.md", "own.md"]);
    assert.deepEqual(order().filter((name) => name !== "kid2-new.md"), was, "the entries that stayed keep their order");
    await repaired(KID, content, "kid-later.md");
  });

  test("父会话 · 重启后（status.json 不在）第一轮：闸看过之后、算产出之前它的日志被截成 0 字节，摘要不知道它的过去：不发空清单，那边一个字节不变；下一轮由闸点名；日志回来后照常", async () => {
    await family();
    const content = await readFile(logOf(S1));
    const before = cloud.snapshot(S1);
    await shutdown();
    await rm(statusOf(S1));
    beforeOutputs = async (owner) => {
      if (owner.id !== S1 || beforeOutputs === null) return;
      beforeOutputs = null;
      await writeFile(logOf(S1), "");
    };
    const since = cloud.requests.length;
    await boot();
    assert.equal(beforeOutputs, null, "the log was truncated between the gate and the outputs");
    assert.deepEqual(cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-files-set").map((sent) => JSON.stringify(sent.args["files"])), [], "no outputs index written");
    assert.equal(JSON.stringify(cloud.files.get(S1)), JSON.stringify(JSON.parse(before).files), "the index is as it was");
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("next round");
    assert.deepEqual(view()?.unreadableLogs, [S1], "the gate names it now");
    assert.deepEqual(cloud.names(S1), ["kid.md", "kid2.md", "own.md"]);
    await writeFile(logOf(S1), content);
    clock += RETRY_MS;
    heartbeat();
    await settle("after the repair");
    assert.equal(view()?.unreadableLogs, undefined);
    assert.deepEqual(cloud.names(S1), ["kid.md", "kid2.md", "own.md"]);
  });

  test("老实的新子会话（日志 0 字节、那边清单里没有它名下的）：什么都不多发，父会话删掉的产出照常从清单里去掉，不算读不出来", async () => {
    await family();
    const KID3 = "66666666-6666-4666-8666-666666666666";
    await store.ensureSession(meta(KID3, WS_SHARED, { parentId: S1, title: "子三" }));
    await writeFile(logOf(KID3), "");
    await rm(join(work, "own.md"));
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("own.md removed");
    assert.deepEqual(cloud.names(S1), ["kid.md", "kid2.md"], "the parent's removed output is dropped");
    const warned = (): number => (console.warn as unknown as ReturnType<typeof mock.fn>).mock.calls.filter((call) => String(call.arguments[0]).includes("产出")).length;
    const before = warned();
    const since = cloud.requests.length;
    clock += RETRY_MS;
    heartbeat();
    await settle("a heartbeat later");
    assert.deepEqual(cloud.requests.slice(since).map((sent) => sent.cmd).filter((cmd) => cmd.startsWith("mirror-file")), [], "nothing retried for it");
    assert.equal(warned(), before, "not reported as outputs that could not be read");
    assert.equal(warned(), 0);
  });
});

describe("子会话的日志被截成 0 字节（子会话没有自己的副本，从不进 unreadableLogs）：父会话的产出清单里记在它名下的一项不少", () => {
  const rounds: readonly (readonly [string, () => Promise<void>])[] = [
    ["父会话自己的 meta 变了", async () => store.setPinned(S1, true)],
    ["重启（摘要重新从盘上认）", async () => (await shutdown(), await boot())],
    ["立即同步", async () => mirror.syncNow({ localWorkspaceId: WS_SHARED })],
  ];
  test(`${rounds.map(([how]) => how).join("、")}：一次 mirror-files-set 都不发，kid.md 与它的 blob 还在；子会话的日志回来后照常`, async () => {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, said("父"));
    await output(S1, "own.md", "own");
    await store.ensureSession(meta(KID, WS_SHARED, { parentId: S1 }));
    await store.record(KID, said("子"));
    await output(KID, "kid.md", "kid");
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("shared");
    assert.deepEqual(cloud.names(S1), ["kid.md", "own.md"]);
    assert.equal(cloud.sessions.has(KID), false, "a child has no copy of its own: its outputs ride on the parent's index");
    await digests.flush();
    const content = await readFile(logOf(KID));
    const before = cloud.snapshot(S1);
    await writeFile(logOf(KID), "");
    for (const [how, round] of rounds) {
      const since = cloud.requests.length;
      await round();
      await settle(how);
      assert.deepEqual(cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-files-set").map((sent) => sent.args["sessionId"]), [], `${how}: no outputs index written`);
      assert.equal(cloud.snapshot(S1), before, `${how}: the parent's copy, index and blobs are unchanged`);
    }
    await writeFile(logOf(KID), content);
    await store.setPinned(S1, false);
    await settle("after the repair");
    assert.deepEqual(cloud.names(S1), ["kid.md", "own.md"]);
  });
});

describe("同一轮里读这份日志的另外两处：被截成 0 字节时也不拿它当答案", () => {
  test("升级清扫（看旧副本里有没有读别的会话的行）：日志是 0 字节 = 没扫成，不记 transformRev；第二轮照样；内容回来后扫完才记", async () => {
    await shared();
    await shutdown();
    await writeConfig(undefined);
    const content = await readFile(logOf(S1));
    const before = cloud.snapshot(S1);
    await writeFile(logOf(S1), "");
    const since = cloud.requests.length;
    const watched = watchOpens(logOf(S1));
    try {
      await boot();
      for (const round of [1, 2]) {
        await mirror.syncNow({ localWorkspaceId: WS_SHARED });
        await settle(`round ${String(round)}`);
        assert.equal((await loadRemoteConfig(configPath))?.links[0]?.transformRev, undefined, `round ${String(round)}: not recorded as swept`);
        await untouched(S1, before, since, `round ${String(round)}`);
        assert.ok(watched.handles.length > 0, `round ${String(round)}: the log was opened`);
        assert.equal(await watched.open(), 0, `round ${String(round)}: every handle on the emptied log closed`);
      }
    } finally {
      watched.restore();
    }
    await writeFile(logOf(S1), content);
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("after the repair");
    assert.equal((await loadRemoteConfig(configPath))?.links[0]?.transformRev, 3, "recorded once it was really scanned");
    assert.equal(view()?.unreadableLogs, undefined);
  });

  test("换代暂存到一半，暂存着的那一份被原地截成 0 字节：已读的那一截不提交成新的一代；下一轮照样不换；内容回来后整份换上", async () => {
    await shutdown();
    await boot({ ...TUNING, pushBytes: 400 });
    await shared();
    const before = cloud.snapshot(S1);
    const records = (await readFile(logOf(S1), "utf8")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as SessionRecord);
    let replaced: Buffer | null = null;
    cloud.onPush = (items) => {
      if (replaced !== null || !items.some((item) => item["sessionId"] === S1 && item["op"] === "stage")) return;
      replaced = readFileSync(logOf(S1));
      writeFileSync(logOf(S1), "");
    };
    const since = cloud.requests.length;
    await store.commitImportUpdate(S1, [...records, said("导入更新带来的一句")], { recentQueries: [], stats: null, updatedAt: 3000 });
    await settle("staging");
    assert.ok(replaced !== null, "truncated while staging");
    const commits = (): number => cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-push" && JSON.stringify(sent.args["items"]).includes('"op":"commit"')).length;
    for (const round of [1, 2]) {
      if (round === 2) {
        await mirror.syncNow({ localWorkspaceId: WS_SHARED });
        await settle("round 2");
      }
      assert.equal(commits(), 0, `round ${String(round)}: no new generation committed`);
      assert.equal(cloud.snapshot(S1), before, `round ${String(round)}: the copy on the linked computer is as it was`);
      assert.deepEqual(view()?.unreadableLogs, [S1], `round ${String(round)}: named`);
      assert.equal(view()?.state, "synced");
    }
    cloud.onPush = undefined;
    await writeFile(logOf(S1), replaced);
    clock += RETRY_MS;
    heartbeat();
    await settle("after the repair");
    assert.ok(await inSync(S1), "the whole replaced log is the new generation");
    assert.equal(view()?.unreadableLogs, undefined);
  });
});

describe("「修好了」的清理只靠修好本身：修好或移走那份读不出来的 meta 之后，心跳那一轮（没有别的改动）就清", () => {
  test("扣下的产出（filesHeld）：子会话删了、有一份无关的 meta 读不出来 → 它名下的 kid.md 留着；修好那份 meta、只拨心跳 → kid.md 清掉", async () => {
    await store.ensureSession(meta(UNRELATED, WS_PRIVATE));
    await store.record(UNRELATED, said("与共享无关"));
    const good = await readFile(join(sessionsDir, `${UNRELATED}.meta.json`), "utf8");
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, said("父"));
    await output(S1, "own.md", "own");
    await store.ensureSession(meta(KID, WS_SHARED, { parentId: S1 }));
    await store.record(KID, said("子"));
    await output(KID, "kid.md", "kid");
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("shared");
    assert.deepEqual(cloud.names(S1), ["kid.md", "own.md"]);
    await shutdown();
    await writeFile(join(sessionsDir, `${UNRELATED}.meta.json`), "{坏了");
    await boot();
    await store.remove(KID);
    await store.setPinned(S1, true);
    await settle("child removed");
    assert.deepEqual(cloud.names(S1), ["kid.md", "own.md"], "held while a meta can't be read");
    assert.deepEqual(view()?.heldBy, [UNRELATED]);
    await writeFile(join(sessionsDir, `${UNRELATED}.meta.json`), good);
    const since = cloud.requests.length;
    heartbeat();
    await settle("heartbeat after the repair");
    assert.deepEqual(cloud.names(S1), ["own.md"], "cleaned in the heartbeat round, nothing else changed");
    assert.ok(cloud.requests.slice(since).some((sent) => sent.cmd === "mirror-files-set"));
    assert.equal(view()?.heldBy, undefined);
  });

  test("扣下的收回（heldBy）：引用者自己的 meta 读不出来 → 经引用传的那份留着；移走它（连日志）、只拨心跳 → 两份都收回", async () => {
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, said("写的这条"));
    await store.ensureSession(meta(S2, WS_PRIVATE));
    await store.record(S2, said("被引用的"));
    await mirror.openOnSend(S1, [S2]);
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("shared");
    assert.deepEqual([...cloud.sessions.keys()].sort(), [S1, S2]);
    await shutdown();
    await writeFile(join(sessionsDir, `${S1}.meta.json`), "{坏了");
    await boot();
    for (const round of [1, 2]) {
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await settle(`held ${String(round)}`);
      assert.deepEqual([...cloud.sessions.keys()].sort(), [S1, S2], `round ${String(round)}: kept`);
      assert.deepEqual(view()?.heldBy, [S1]);
    }
    await rm(join(sessionsDir, `${S1}.meta.json`));
    await rm(logOf(S1));
    await assert.rejects(stat(logOf(S1)));
    heartbeat();
    await settle("heartbeat after it was moved away");
    assert.deepEqual([...cloud.sessions.keys()], [], "both taken back in the heartbeat round");
    assert.equal(view()?.heldBy, undefined);
  });
});

describe("守卫：不用助手的几条源码守门在 Windows 上也跑", () => {
  test("heldBy 与 filesHeld 只有 hold 一处加，hold 加之前先重读读不出来的那几份", async () => {
    const source = (await readFile(new URL("./mirror.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    const adds = [...source.matchAll(/\.(?:filesHeld\.add|heldBy\.set)\(/g)].length;
    assert.equal(adds, 2, "filesHeld.add 与 heldBy.set 各只出现一次");
    const body = source.slice(source.indexOf("private async hold("), source.indexOf("private refusePaused("));
    assert.ok(body.includes("rt.filesHeld.add(") && body.includes("rt.heldBy.set("), "两样都在 hold 里加");
    assert.ok(body.indexOf("await this.refreshUnreadable()") < body.indexOf("rt.filesHeld.add("), "加之前先重读");
    assert.ok(!/(?<![\w.])filesHeld\s*=|heldBy\s*=\s*new/.test(source.replace("heldBy: new Map()", "").replace("filesHeld: new Set()", "")), "没有别处整个换掉");
  });

  test("mirror.ts / mirror-files.ts 里每一处把助手回的产出清单交给 parseMirrorFilesIndex 都先认条目数组", async () => {
    for (const name of ["./mirror.ts", "./mirror-files.ts"]) {
      const source = (await readFile(new URL(name, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
      const calls = [...source.matchAll(/parseMirrorFilesIndex\(([^\n]*)\);/g)].map((match) => match[1] ?? "");
      assert.ok(calls.length >= 1, name);
      for (const argument of calls) assert.ok(/Array\.isArray\(|\{ v: 1, files: /.test(argument), `${name}：${argument}`);
    }
  });
});

describe("好好的一条：这一轮打开过它日志的句柄（上传副本、产出之前那一问、摘要）都关上", () => {
  test("说了一句、传上去：它的日志一个句柄都不留", async () => {
    await shared();
    const watched = watchOpens(logOf(S2));
    try {
      await output(S2, "two.md", "二");
      await settle("uploaded");
      assert.ok(await inSync(S2));
      assert.deepEqual(cloud.names(S2), ["two.md"]);
      assert.ok(watched.handles.length >= 2, `opened by the upload and by the question before the outputs (${String(watched.handles.length)})`);
      assert.equal(await watched.open(), 0, "every handle closed");
    } finally {
      watched.restore();
    }
  });
});

describe("读不出来的那份 meta 的原样字节（看它提没提到谁）：经 openRegularFile，FIFO 前不等", () => {
  type Peek = { mayMention(id: string, target: string): Promise<boolean> };
  const metaOf = (id: string): string => join(sessionsDir, `${id}.meta.json`);

  test("那份 meta 的位置上是 FIFO（真的 mkfifo）：两秒内回「说不准，算提到」", { skip: NO_FIFO }, async () => {
    makeFifo(metaOf(S3));
    try {
      assert.equal(await within(2000, "reading a FIFO meta", (mirror as unknown as Peek).mayMention(S3, S1)), true);
    } finally {
      await releaseFifo(metaOf(S3));
      await rm(metaOf(S3), { force: true });
    }
  });

  test("（注入的 open，各平台都跑）读那份 meta：经 openRegularFile 打开、带「不等」、关上；提到了是 true、没提到是 false", async () => {
    await writeFile(metaOf(S3), `{"broken": "${S1}"`);
    const watched = watchOpens(metaOf(S3));
    try {
      assert.equal(await (mirror as unknown as Peek).mayMention(S3, S1), true);
      assert.equal(await (mirror as unknown as Peek).mayMention(S3, S2), false);
      assert.deepEqual(watched.flags, [READ_FLAGS, READ_FLAGS]);
      assert.equal(await watched.open(), 0);
    } finally {
      watched.restore();
      await rm(metaOf(S3), { force: true });
    }
  });
});

describe("本机的 meta 与日志各成了一条断了的软链：那里有东西、只是读不到，不算这条会话删了", () => {
  const dangle = async (path: string): Promise<void> => {
    await rm(path, { force: true });
    await symlink(join(root, "unmounted", basename(path)), path);
  };
  const triggers: readonly (readonly [string, () => Promise<void>])[] = [
    ["重启（启动时对账）", async () => (await shutdown(), await boot())],
    ["立即同步", async () => mirror.syncNow({ localWorkspaceId: WS_SHARED })],
    ["定时对账", async () => ((clock += RECONCILE_MS), heartbeat())],
  ];
  test("三轮都不发 mirror-remove，副本、清单、blob 一个字节不变；真删了的那一条照常删", { skip: NO_SYMLINKS }, async () => {
    await shared();
    const before = cloud.snapshot(S1);
    await shutdown();
    await dangle(join(sessionsDir, `${S1}.meta.json`));
    await dangle(logOf(S1));
    await rm(join(sessionsDir, `${S2}.meta.json`));
    await rm(logOf(S2));
    await rm(join(sessionsDir, `${S2}.status.json`), { force: true });
    const since = cloud.requests.length;
    await boot();
    for (const [how, trigger] of triggers) {
      await trigger();
      await settle(how);
      assert.deepEqual(cloud.mentioning(S1, since).filter((cmd) => cmd === "mirror-remove"), [], `${how}: no mirror-remove for the dangling one`);
      assert.equal(cloud.snapshot(S1), before, `${how}: its copy, index and blobs are byte for byte as they were`);
    }
    assert.equal(cloud.sessions.has(S2), false, "the session deleted for real is removed over there");
  });
});

describe("一条完整的记录都没有、那边的副本也是空的会话：要换代时照常换，不算读不出来", () => {
  /** S3 的日志只有一个换行：传上去的副本是空的（一个字节都没有），只记着本机读过的那一个字节 */
  async function blankCopy(): Promise<void> {
    await store.ensureSession(meta(S3, WS_SHARED));
    await writeFile(logOf(S3), "\n");
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("the blank session shared");
    const copy = cloud.sessions.get(S3);
    assert.ok(copy !== undefined, "a copy exists over there");
    assert.equal(copy.log.length, 0, "the copy holds no byte");
    assert.equal((copy.meta["source"] as { bytes: number }).bytes, 1, "it records the one local byte it covered");
  }
  /** 换代提交了、不点名、到点也不再试 */
  async function regenerated(since: number, what: string): Promise<void> {
    const ops = cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-push").flatMap((sent) => (sent.args["items"] as { op: string; sessionId: string }[]).filter((item) => item.sessionId === S3).map((item) => item.op));
    assert.ok(ops.includes("commit"), `${what}: the regeneration is committed (${ops.join(",")})`);
    assert.equal(view()?.unreadableLogs, undefined, `${what}: not named as unreadable`);
    const after = cloud.requests.length;
    clock += RETRY_MS;
    heartbeat();
    await settle(`${what} · a retry later`);
    assert.deepEqual(cloud.mentioning(S3, after).filter((cmd) => cmd === "mirror-push"), [], `${what}: nothing is retried for it`);
    assert.equal(view()?.unreadableLogs, undefined);
  }

  test("日志中段那一条记录在原处被换成了等长的坏行（首尾没变，锚点对得上），又要换代：换代开始之前就不换，一截都不 stage，由闸点名", async () => {
    const junk = (bytes: number): string => `${"#".repeat(bytes - 1)}\n`;
    const record = `${JSON.stringify(said("中间那一条"))}\n`;
    const head = junk(6000);
    const tail = junk(6000);
    await store.ensureSession(meta(S3, WS_SHARED));
    await writeFile(logOf(S3), head + record + tail);
    await mirror.syncNow({ localWorkspaceId: WS_SHARED });
    await settle("shared");
    const before = cloud.snapshot(S3);
    assert.ok((cloud.sessions.get(S3)?.log.length ?? 0) > 0, "the copy holds the one record");
    writeFileSync(logOf(S3), head + junk(Buffer.byteLength(record)) + tail);
    const since = cloud.requests.length;
    mirror.onLogReplaced(S3);
    await settle("regeneration asked");
    const ops = cloud.requests.slice(since).filter((sent) => sent.cmd === "mirror-push").flatMap((sent) => (sent.args["items"] as { op: string; sessionId: string }[]).filter((item) => item.sessionId === S3).map((item) => item.op));
    assert.deepEqual(ops, [], "nothing of it is staged or committed");
    assert.equal(cloud.snapshot(S3), before, "its copy is byte for byte as it was");
    assert.deepEqual(view()?.unreadableLogs, [S3]);
  });

  test("日志被整份换过（onLogReplaced，换上的还是一个换行）：换代提交，不点名、不重试", async () => {
    await blankCopy();
    const since = cloud.requests.length;
    mirror.onLogReplaced(S3);
    await settle("log replaced");
    await regenerated(since, "log replaced");
  });

});
