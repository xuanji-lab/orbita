/**
 * 第四轮验收矩阵的场景底座：按 index.ts 的接法拼出本机这一侧（SessionStore + StatusDigestStore + 产出的 localOutputs + MirrorService），
 * 互联电脑是 test-rig 的临时 HOME 加真的助手（本地 sh 扮 ssh）。断言只看人看得到的（关联的视图、互联电脑那侧的盘、发出去的请求）。
 * 只给测试用，不进任何打包入口。
 */
import { after } from "node:test";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdir, readdir, readFile, readlink, writeFile, type FileHandle } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import type * as Fs from "node:fs";
import { join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { parseMirrorFilesIndex, type MirrorFilesIndex } from "../../shared/cloud-mirror.ts";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta, SessionRecord } from "../../shared/session.ts";
import { digestOutputs, type StatusDigestState } from "../../shared/status-digest.ts";
import { keepTakenBack } from "../comments/carry.ts";
import { LocalCommentStore } from "../comments/local-store.ts";
import { StatusDigestStore, type OutputDigest } from "../session/status-digest.ts";
import { SessionStore } from "../session/store.ts";
import { loadRemoteConfig } from "./config.ts";
import { createInterconnectSwitch, gateExecutor, type InterconnectSwitchControl } from "./interconnect-switch.ts";
import { MirrorService } from "./mirror.ts";
import { RemoteService } from "./service.ts";
import { blankLogOf, localOutputs, localOutputsDeps, outputIdOf } from "./mirror-files.ts";
import { mirrorLine } from "./mirror-transform.ts";
import type { SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { helperRequestOf, makeTestRig, readMirrorCopy, waitFor, type TestRig } from "./test-rig.ts";

type MirrorDeps = ConstructorParameters<typeof MirrorService>[0];
type MirrorTuning = NonNullable<MirrorDeps["tuning"]>;

export const ME = "aa".repeat(16);
export const CLOUD_WS = "ws-0123456789ab";
export const CLOUD_WS_OTHER = "ws-0fedcba98765";
export const HOST = "cloud-1";
export const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
export const WS_PRIVATE = "0b0b0b0b-0000-4000-8000-000000000002";
export const WS_THIRD = "0c0c0c0c-0000-4000-8000-000000000003";
export const S1 = "11111111-1111-4111-8111-111111111111";
export const S2 = "22222222-2222-4222-8222-222222222222";
export const S3 = "33333333-3333-4333-8333-333333333333";
export const S4 = "44444444-4444-4444-8444-444444444444";

const TRACE = process.env["ORBITA_SCENARIO_TRACE"] === "1";

function traceArgs(sent: SentRequest): string {
  const { cmd, args } = sent;
  if (cmd === "mirror-file-put") return ` ${String(args["sessionId"]).slice(0, 4)} sha=${String(args["sha256"]).slice(0, 8)} size=${String(args["size"])} at=${String(args["offset"])}`;
  if (cmd === "mirror-files-set") {
    const files = Array.isArray(args["files"]) ? (args["files"] as { name?: unknown; sha256?: unknown }[]) : [];
    return ` ${String(args["sessionId"]).slice(0, 4)} [${files.map((file) => `${String(file.name)}:${String(file.sha256).slice(0, 8)}`).join(" ")}]`;
  }
  return "";
}

function traceDigest(digest: OutputDigest | undefined): string {
  if (digest === null || digest === undefined || digest === "unknown" || digest === "blank") return String(digest);
  return `r${String(digest.meta.records)}[${digestOutputs(digest).map((output) => output.path.split("/").pop() ?? "").join(",")}]`;
}

/**
 * 等真的助手做完一件事（上传、收回、一轮跑完）的唯一一处预算。时间几乎全花在一次次起 python 上：机器闲时一次几十毫秒，
 * 24 份并跑（负载一百多）时一次 0.6–3 s，头一次同步要连着五六次；这里按后者留足，测试里不另写数字
 */
export const HELPER_WAIT_MS = 180_000;

/** 读一份东西；只有它不在（ENOENT / ENOTDIR）才回 fallback，别的读不出来照抛：「读不出来」不能当成「没了」 */
export async function orAbsent<T>(read: Promise<T>, fallback: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return fallback;
    throw error;
  }
}

/** 搭底座时就失败了（还没进 try）的那几个也收：停服务、删临时 HOME */
const openApps = new Set<ScenarioApp>();
after(async () => {
  for (const app of [...openApps]) await app.cleanup();
});

export const FAST: Partial<MirrorTuning> = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 5_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };

const OFFLINE: SshExecResult = { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };

export interface SentRequest {
  cmd: string;
  args: Record<string, unknown>;
}

export interface ScenarioApp {
  rig: TestRig;
  configPath: string;
  sessionsDir: string;
  /** 会话的工作目录，也是产出唯一的根 */
  work: string;
  store: SessionStore;
  digests: StatusDigestStore;
  /** 本机私人评论（生产里那一份）：上传服务删副本之前把副本上的评论收进这里 */
  localComments: LocalCommentStore;
  mirror: MirrorService;
  views: CloudLinkView[];
  /** 每次助手调用，按先后（含 ensureHelper 之外的全部 --stdin 请求） */
  requests: SentRequest[];
  offline: boolean;
  interconnect: InterconnectSwitchControl;
  /** 经总开关的那一个执行器（生产里所有服务共用的那种），测试另起的服务也用它 */
  exec: SshExecutor;
  /** 本机钩子转给摘要与上传服务之前先调（同步）：测试在「日志刚整份换掉」那一刻插一件事 */
  interpose: { logReplaced?: (id: string) => void };
  /** 上传服务的钟比真钟快多少毫秒：拨它让「到点对账」这一类按时刻定的事到点，不真等 */
  clock: { ahead: number };
  /** 应用重启：新的 SessionStore、StatusDigestStore、上传服务（读盘重建），并 start */
  boot: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export function meta(id: string, workspaceId: string | null, cwd: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `会话 ${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd,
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
export function userItem(text: string): TranscriptItem {
  counter += 1;
  return { id: `u${String(counter)}`, role: "user", content: [{ type: "text", text }], timestamp: 2000 + counter };
}

/** 一轮写了 path 并在回答里点了它的名：状态卡（与上传的产出）就把它算作这条会话的产出 */
export function wroteOutput(path: string, answer: string): SessionRecord[] {
  counter += 1;
  const reply = { id: `a${String(counter)}`, role: "assistant", content: [{ type: "text", text: answer }], timestamp: 2000 + counter, status: "complete" };
  counter += 1;
  const turn = { role: "file-turn", id: `f${String(counter)}`, timestamp: 2000 + counter, changes: [{ path, before: { kind: "absent" }, after: { kind: "absent" }, added: 1, removed: 0 }] };
  return [reply as unknown as SessionRecord, turn as unknown as SessionRecord];
}

export async function makeScenarioApp(options: { tuning?: Partial<MirrorTuning> } = {}): Promise<ScenarioApp> {
  const rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(
    join(shared, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        { id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 },
        { id: CLOUD_WS_OTHER, dir: "/srv/notes", name: "notes", createdBy: { id: ME }, createdAt: 1 },
      ],
    }),
  );
  const configPath = join(rig.root, "config", "remote.json");
  await mkdir(join(rig.root, "config"), { recursive: true });
  await writeFile(configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
  const sessionsDir = join(rig.root, "local", "sessions");
  const work = join(rig.root, "work");
  await mkdir(work, { recursive: true });
  const app = { rig, configPath, sessionsDir, work, views: [], requests: [], offline: false, interconnect: createInterconnectSwitch(true), interpose: {}, clock: { ahead: 0 } } as unknown as ScenarioApp;
  const t0 = Date.now();
  const trace: string[] = [];
  const mark = (what: string | (() => string)): void => {
    if (TRACE) trace.push(`${String(Date.now() - t0).padStart(6)} ${typeof what === "string" ? what : what()}`);
  };
  const exec: SshExecutor = async (request) => {
    const sent = helperRequestOf(request);
    if (sent !== null) app.requests.push(sent);
    if (app.offline) return OFFLINE;
    const cmd = sent?.cmd ?? request.command.slice(0, 40);
    mark(() => `> ${cmd}${sent === null ? "" : traceArgs(sent)}`);
    const result = await rig.exec(request);
    mark(() => `< ${cmd} ${String(result.code)}${sent?.cmd.startsWith("mirror-file") === true ? ` ${result.stdout.slice(0, 200)}` : ""}`);
    return result;
  };
  const gated = gateExecutor(app.interconnect, exec);
  app.exec = gated;
  app.boot = async () => {
    let current: MirrorService | null = null;
    const digests = new StatusDigestStore(sessionsDir, { persistDelayMs: 5 });
    const store = new SessionStore(sessionsDir, undefined, undefined, {
      onRecordAppended: (id) => {
        digests.touch(id);
        current?.onRecordAppended(id);
      },
      onLogReplaced: (id) => {
        app.interpose.logReplaced?.(id);
        digests.invalidate(id);
        current?.onLogReplaced(id);
      },
      onLogSeeded: (id, records, logBytes) => {
        digests.seed(id, records, logBytes);
        current?.onLogSeeded(id);
      },
      onRemoved: (id) => {
        void digests.remove(id);
        current?.onRemoved(id);
      },
      onMetaWritten: (id) => current?.onMetaWritten(id),
    });
    const mirror = new MirrorService({
      configPath,
      sessions: store,
      writer: store,
      hasLocalWorkspace: async (id) => [WS_SHARED, WS_PRIVATE, WS_THIRD].includes(id),
      clientVersion: "0.0.0-test",
      exec: gated,
      onChange: (views) => {
        app.views = views;
        mark(`view ${views.map((view) => `${view.linkId.slice(3, 9)}:${view.state}${view.syncedAt === null ? "" : "@"}`).join(" ")}`);
      },
      interconnect: app.interconnect,
      outputs: async (owner) => {
        const deps = localOutputsDeps(
          digests,
          async (id) => {
            const kids = (await store.list()).filter((entry) => entry.parentId === id);
            mark(() => `outputs ${owner.id.slice(0, 4)} kids=${kids.map((kid) => kid.id.slice(0, 4)).join(",")}`);
            return kids;
          },
          async () => [work],
          async () => (await store.unreadableMetas()).size > 0,
        );
        if (!TRACE) return localOutputs(deps, owner);
        const found = await localOutputs(
          {
            ...deps,
            digests: async (ids) => {
              const got = await deps.digests(ids);
              mark(`outputs ${owner.id.slice(0, 4)} digests ${ids.map((id) => `${id.slice(0, 4)}:${traceDigest(got[id])}`).join(" ")}`);
              return got;
            },
          },
          owner,
        );
        mark(`outputs ${owner.id.slice(0, 4)} = ${found.map((output) => ("name" in output ? `${output.name}:${String(output.size)}` : `${output.id.slice(0, 8)}:${output.missing}`)).join(" ") || "(none)"}`);
        return found;
      },
      logBlank: blankLogOf(digests),
      takeBack: (link, notes) => keepTakenBack(app.localComments, notes, link, null),
      now: () => Date.now() + app.clock.ahead,
      tuning: { ...FAST, ...options.tuning },
    });
    current = mirror;
    app.store = store;
    app.digests = digests;
    app.localComments = new LocalCommentStore(join(rig.root, "local", "comments.json"));
    app.mirror = mirror;
    await mirror.start();
  };
  app.cleanup = async () => {
    if (!openApps.delete(app)) return;
    if (TRACE) process.stderr.write(`[scenario-trace] ${trace.join("\n[scenario-trace] ")}\n`);
    try {
      await app.mirror?.stop();
      await app.digests?.flush().catch(() => undefined);
    } finally {
      await rig.cleanup();
    }
  };
  openApps.add(app);
  await app.boot();
  return app;
}

export async function linkWorkspace(app: ScenarioApp, localWorkspaceId: string, cloudWorkspaceId = CLOUD_WS): Promise<string> {
  const result = await app.mirror.link({ localWorkspaceId, computerId: HOST, cloudWorkspaceId });
  if (!result.ok) throw new Error(`link failed: ${JSON.stringify(result)}`);
  const link = (await loadRemoteConfig(app.configPath))?.links.find((entry) => entry.localWorkspaceId === localWorkspaceId);
  if (link === undefined) throw new Error("the link was not recorded");
  return link.linkId;
}

export const copiesDir = (app: ScenarioApp, linkId: string): string => join(app.rig.home, ".orbita-shared", "mirrors", linkId);

export async function cloudCopy(app: ScenarioApp, linkId: string, id: string): Promise<{ text: string; generation: number } | null> {
  return readMirrorCopy(join(copiesDir(app, linkId), "sessions"), id);
}

/** 本地日志逐行过 mirrorLine 的拼接：云端副本应当恰好等于它 */
export async function expectedCopy(app: ScenarioApp, id: string): Promise<string> {
  const raw = await readFile(join(app.sessionsDir, `${id}.jsonl`), "utf8");
  const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
  return complete
    .split("\n")
    .slice(0, -1)
    .map((line) => mirrorLine(line) ?? "")
    .join("");
}

export async function inSync(app: ScenarioApp, linkId: string, id: string): Promise<boolean> {
  const copy = await cloudCopy(app, linkId, id).catch(() => null);
  return copy !== null && copy.text === (await expectedCopy(app, id).catch(() => null));
}

export async function cloudIndex(app: ScenarioApp, linkId: string, id: string): Promise<MirrorFilesIndex | null> {
  const raw = await orAbsent(readFile(join(copiesDir(app, linkId), "files", id, "index.json"), "utf8"), null);
  return raw === null ? null : parseMirrorFilesIndex(JSON.parse(raw));
}

/** 一棵目录：相对路径 → 内容（base64；软链记它指向哪） */
export async function treeOf(root: string, prefix = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await orAbsent(readdir(join(root, prefix), { withFileTypes: true }), [])) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, await treeOf(root, name));
    else if (entry.isSymbolicLink()) out[name] = `link → ${await readlink(join(root, name))}`;
    else out[name] = (await readFile(join(root, name))).toString("base64");
  }
  return out;
}

/** 互联电脑上这条会话的产出：files/<id>/ 下的 index.json 与每一份内容 */
export async function cloudFilesTree(app: ScenarioApp, linkId: string, id: string): Promise<Record<string, string>> {
  return treeOf(join(copiesDir(app, linkId), "files", id));
}

export async function cloudOutputNames(app: ScenarioApp, linkId: string, id: string): Promise<string[]> {
  return ((await cloudIndex(app, linkId, id))?.files ?? []).map((entry) => entry.name).sort();
}

export async function sessionsOnCloud(app: ScenarioApp, linkId: string): Promise<string[]> {
  return (await orAbsent(readdir(join(copiesDir(app, linkId), "sessions")), [] as string[]))
    .filter((name) => name.endsWith(".meta.json"))
    .map((name) => name.slice(0, -".meta.json".length))
    .sort();
}

export function viewOf(app: ScenarioApp, linkId: string): CloudLinkView | undefined {
  return app.views.find((view) => view.linkId === linkId);
}

/** 等这条关联跑完下一轮（syncedAt 变了：一轮跑完、没出错才会记） */
export async function nextRun(app: ScenarioApp, linkId: string, trigger: () => Promise<void>, what: string): Promise<void> {
  const before = viewOf(app, linkId)?.syncedAt ?? null;
  await trigger();
  await waitFor(async () => {
    const now = viewOf(app, linkId)?.syncedAt ?? null;
    return now !== null && now !== before;
  }, HELPER_WAIT_MS, `${what}: one more run finished`);
}

export async function settled(app: ScenarioApp, linkId: string, what: string): Promise<void> {
  await waitFor(async () => viewOf(app, linkId)?.state === "synced", HELPER_WAIT_MS, `${what}: synced`);
}

/** 这几条请求里，给 sessionId 写产出清单、且清单里少了 keepId 的那几次（会把互联电脑上那一项删掉的请求） */
export function filesSetsDropping(requests: readonly SentRequest[], sessionId: string, keepId: string): SentRequest[] {
  return requests.filter((request) => {
    if (request.cmd !== "mirror-files-set" || request.args["sessionId"] !== sessionId) return false;
    const files = request.args["files"];
    return !Array.isArray(files) || !files.some((entry: unknown) => typeof entry === "object" && entry !== null && Reflect.get(entry, "id") === keepId);
  });
}

export function outputId(path: string): string {
  return outputIdOf(path);
}

type Messages = { readonly share: unknown };

interface ShareText {
  shareStateLine: (link: CloudLinkView, now: number, t: Messages) => string;
  shareLocalLines: (link: CloudLinkView, t: Messages) => string[];
}

/** 一条关联在两种语言下界面上的那几行：state = 状态那一行，local = 「留着 / 先不传」那几行 */
export interface RenderedShare {
  state: string;
  local: string[];
}

export async function renderedShare(view: CloudLinkView): Promise<{ en: RenderedShare; zh: RenderedShare }> {
  const text = await rendererModule<ShareText>("shell/share-text.ts");
  const { en } = await rendererModule<{ en: Messages }>("messages-en.ts");
  const { zh } = await rendererModule<{ zh: Messages }>("messages-zh.ts");
  const render = (t: Messages): RenderedShare => ({ state: text.shareStateLine(view, Date.now(), t), local: text.shareLocalLines(view, t) });
  return { en: render(en), zh: render(zh) };
}

/** 设置页与侧栏用的快照（RemoteService，接法同 index.ts）推出来的第一份：读 remote.json 读不出来时它带 configUnreadable */
export async function settingsSnapshot(app: ScenarioApp): Promise<RemoteSnapshot | null> {
  const service = new RemoteService({ configPath: app.configPath, exec: app.exec, intervalMs: 25, heartbeatMs: 60_000, interconnect: app.interconnect });
  const pushed: (RemoteSnapshot | null)[] = [];
  try {
    service.subscribe(pushed, (snapshot) => pushed.push(snapshot));
    await waitFor(async () => pushed.length > 0, HELPER_WAIT_MS, "the settings snapshot is pushed");
    return pushed.at(-1) ?? null;
  } finally {
    service.stop();
  }
}

/** 那几处「还没有……」在 remote.json 读不出来时换成的那一句（中英） */
export async function configUnreadableLines(unreadable: boolean): Promise<{ en: string; zh: string }> {
  const { remoteEmptyLine } = await rendererModule<{ remoteEmptyLine: (unreadable: boolean, empty: string, t: Messages) => string }>("features/remote/config-unreadable.ts");
  const { en } = await rendererModule<{ en: Messages }>("messages-en.ts");
  const { zh } = await rendererModule<{ zh: Messages }>("messages-zh.ts");
  return { en: remoteEmptyLine(unreadable, "", en), zh: remoteEmptyLine(unreadable, "", zh) };
}

/** 界面那一侧的纯函数（渲染进程的源码不在主进程的类型工程里）：按路径在运行时载入，类型由调用方给出 */
export async function rendererModule<T>(path: string): Promise<T> {
  const module: unknown = await import(new URL(`../../renderer/src/${path}`, import.meta.url).href);
  return module as T;
}

// ───────────────────────── 在确切的那一次系统调用上注入错误 ─────────────────────────

const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof FsPromises;
const fsc = createRequire(import.meta.url)("node:fs") as typeof Fs;

type Failure = { at: "open" | "read"; code: string | null };

/**
 * 按路径在 open 或 read 那一步出错（promise 版与回调版都管：上传读日志用 FileHandle，状态摘要用 createReadStream），
 * 并记下这条路径上经 fs/promises 打开、还没关的句柄。code 为 null = 不带 errno 的错
 */
export class FsFaults {
  private readonly failures = new Map<string, Failure>();
  /** 这几条路径上一口气读整份（fs/promises 的 readFile）也照 failures 出错 */
  private readonly wholeReads = new Set<string>();
  private readonly watched = new Set<string>();
  private readonly openHandles = new Map<string, Set<FileHandle>>();
  private readonly fdPaths = new Map<number, string>();
  private readonly realOpen = fsp.open;
  private readonly realReadFile = fsp.readFile;
  private readonly realCbOpen = fsc.open;
  private readonly realCbRead = fsc.read;
  private readonly realCbClose = fsc.close;
  private installed = false;

  failAt(path: string, at: "open" | "read", code: string | null): void {
    this.failures.set(path, { at, code });
    this.install();
  }

  /** 打开 path 就报 code（打开再读与 readFile 一口气读整份都是）：别的程序独占着、没权限的那种「在却打不开」 */
  refuseOpen(path: string, code: string): void {
    this.wholeReads.add(path);
    this.failAt(path, "open", code);
  }

  heal(path: string): void {
    this.failures.delete(path);
    this.wholeReads.delete(path);
  }

  /** 记下 path 上打开着的句柄（不改它的行为） */
  watch(path: string): void {
    this.watched.add(path);
    this.install();
  }

  stillOpen(path: string): number {
    return this.openHandles.get(path)?.size ?? 0;
  }

  /** path 上经 fs/promises 打开的句柄都关上了。正当的读者（摘要按计时落盘时读一段指纹）读完自己会关，只看一瞬间会撞上它；漏掉的永远不归零 */
  async allClosed(path: string, what: string): Promise<void> {
    await waitFor(async () => this.stillOpen(path) === 0, HELPER_WAIT_MS, `${what}: every handle on ${path} closed`).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)} (${String(this.stillOpen(path))} still open)`);
    });
  }

  restore(): void {
    if (!this.installed) return;
    fsp.open = this.realOpen;
    fsp.readFile = this.realReadFile;
    fsc.open = this.realCbOpen;
    fsc.read = this.realCbRead;
    fsc.close = this.realCbClose;
    syncBuiltinESMExports();
    this.installed = false;
    this.failures.clear();
    this.wholeReads.clear();
    this.watched.clear();
    this.fdPaths.clear();
  }

  private error(path: string, failure: Failure, syscall: string): Error {
    if (failure.code === null) return new Error(`the disk driver said something odd about ${path}`);
    return Object.assign(new Error(`${failure.code}: injected at ${syscall}, '${path}'`), { code: failure.code, syscall, path });
  }

  private install(): void {
    if (this.installed) return;
    this.installed = true;
    const faults = this;
    const realOpen = this.realOpen;
    fsp.open = (async (...args: Parameters<typeof realOpen>) => {
      const path = String(args[0]);
      const failure = faults.failures.get(path);
      if (failure?.at === "open") throw faults.error(path, failure, "open");
      const handle = await realOpen(...args);
      const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<unknown>;
      Object.defineProperty(handle, "read", {
        value: async (...readArgs: unknown[]) => {
          const now = faults.failures.get(path);
          if (now?.at === "read") throw faults.error(path, now, "read");
          return read(...readArgs);
        },
        configurable: true,
      });
      if (faults.watched.has(path) || failure !== undefined) {
        const set = faults.openHandles.get(path) ?? new Set<FileHandle>();
        faults.openHandles.set(path, set);
        set.add(handle);
        const close = handle.close.bind(handle);
        Object.defineProperty(handle, "close", {
          value: async () => {
            set.delete(handle);
            return close();
          },
          configurable: true,
        });
      }
      return handle;
    }) as typeof realOpen;
    const realReadFile = this.realReadFile;
    fsp.readFile = (async (...args: Parameters<typeof realReadFile>) => {
      const path = String(args[0]);
      const failure = faults.wholeReads.has(path) ? faults.failures.get(path) : undefined;
      if (failure !== undefined) throw faults.error(path, failure, failure.at);
      return realReadFile(...args);
    }) as typeof realReadFile;
    const cbOpen = this.realCbOpen;
    fsc.open = ((path: Fs.PathLike, ...rest: unknown[]) => {
      const failure = faults.failures.get(String(path));
      const callback = rest.at(-1) as (error: NodeJS.ErrnoException | null, fd?: number) => void;
      if (failure?.at === "open") {
        process.nextTick(() => callback(faults.error(String(path), failure, "open")));
        return;
      }
      const passOn = (error: NodeJS.ErrnoException | null, fd?: number): void => {
        if (error === null && fd !== undefined) faults.fdPaths.set(fd, String(path));
        callback(error, fd);
      };
      Reflect.apply(cbOpen, fsc, [path, ...rest.slice(0, -1), passOn]);
    }) as typeof cbOpen;
    const cbRead = this.realCbRead;
    fsc.read = ((fd: number, ...rest: unknown[]) => {
      const path = faults.fdPaths.get(fd);
      const failure = path === undefined ? undefined : faults.failures.get(path);
      if (path !== undefined && failure?.at === "read") {
        const callback = rest.at(-1) as (error: Error) => void;
        process.nextTick(() => callback(faults.error(path, failure, "read")));
        return;
      }
      Reflect.apply(cbRead, fsc, [fd, ...rest]);
    }) as typeof cbRead;
    const cbClose = this.realCbClose;
    fsc.close = ((fd: number, ...rest: unknown[]) => {
      faults.fdPaths.delete(fd);
      Reflect.apply(cbClose, fsc, [fd, ...rest]);
    }) as typeof cbClose;
    syncBuiltinESMExports();
  }
}
