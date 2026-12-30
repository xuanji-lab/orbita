/**
 * 本机的 remote.json 不见了、坏了、有读不出来的条目，或停止共享的记录读不出来时：真的上传服务、真的助手（本地 shell 扮 ssh），
 * 断言落在两边的盘上与关联那一行上。规矩：
 * - 一条关联此刻能做什么，每次 start 都按当时的配置与意图重推，已有的运行时同新建的一样（deriveLink）；暂停着的在调助手之前停下；
 * - 「停了」只在互联电脑上确实删了、或读得出的配置里确实没有这条时才说；配置不在 / 坏着的时候意图连同整条关联记在旁边，读得出来时补上再删；
 * - 启动时就坏着：读得出的那几条照样列出来、那一行说本机的设置读不出来，共享这一步回 config-damaged，不回 not-found。
 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { RETRY_DELAYS_MS } from "../atomic-write.ts";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { fileURLToPath } from "node:url";
import { readSource } from "../../shared/source-text.test-util.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { SessionStore } from "../session/store.ts";
import { loadRemoteConfig, readRemoteConfigState } from "./config.ts";
import { MirrorService } from "./mirror.ts";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { HELPER_WAIT_MS, POSIX_ONLY, helperRequestOf, makeTestRig, sleep, waitFor, pathThere, type TestRig } from "./test-rig.ts";

type MirrorTuning = NonNullable<ConstructorParameters<typeof MirrorService>[0]["tuning"]>;

const ME = "aa".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const HOST = "cloud-1";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const WS_OTHER = "0b0b0b0b-0000-4000-8000-000000000002";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const HOST_LINE = { id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } };

const FAST: Partial<MirrorTuning> = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 600_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000 };

let rig: TestRig;
let configPath = "";
let store: SessionStore;
let calls: string[] = [];
let exec: SshExecutor;
const services: MirrorService[] = [];

function meta(id: string, workspaceId: string | null): SessionMeta {
  return {
    id,
    title: `会话 ${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd: "/repo/game",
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
  };
}

let counter = 0;
function userItem(text: string): TranscriptItem {
  counter += 1;
  return { id: `u${String(counter)}`, role: "user", content: [{ type: "text", text }], timestamp: 2000 + counter };
}

function service(onViews: (views: CloudLinkView[]) => void = () => undefined): MirrorService {
  const mirror = new MirrorService({
    configPath,
    sessions: store,
    writer: store,
    hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_OTHER,
    clientVersion: "0.0.0-test",
    exec,
    onChange: onViews,
    tuning: FAST,
  });
  services.push(mirror);
  return mirror;
}

const intentsFile = (): string => join(dirname(configPath), "remote-unlinks.json");
const helperCalls = (since: number): string[] => calls.slice(since).filter((cmd) => cmd.startsWith("mirror-") || cmd.startsWith("comment-"));
const causeOf = (view: CloudLinkView | undefined): string | null => (view?.failure?.reason === "local" ? view.failure.cause : (view?.failure?.reason ?? null));

const sessionsOnCloud = async (linkId: string): Promise<string[]> =>
  (await readdir(join(rig.home, ".orbita-shared", "mirrors", linkId, "sessions")).catch(() => [] as string[]))
    .filter((name) => name.endsWith(".meta.json"))
    .map((name) => name.slice(0, -".meta.json".length))
    .sort();

beforeEach(async () => {
  rig = await makeTestRig();
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
  configPath = join(rig.root, "config", "remote.json");
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ hosts: [HOST_LINE] }));
  calls = [];
  exec = async (request) => {
    const cmd = helperRequestOf(request)?.cmd;
    if (cmd !== undefined) calls.push(cmd);
    return rig.exec(request);
  };
  store = new SessionStore(join(rig.root, "local", "sessions"));
});

afterEach(async () => {
  try {
    for (const mirror of services.splice(0)) await mirror.stop();
  } finally {
    await rig.cleanup();
  }
});

/** S1 在 WS_SHARED 里、S2 在 WS_OTHER 里，两个工作区都共享着、都传上去了 */
async function twoLinks(mirror: MirrorService, views: () => CloudLinkView[]): Promise<{ shared: string; other: string }> {
  await store.ensureSession(meta(S1, WS_SHARED));
  await store.record(S1, userItem("工作区里的"));
  await store.ensureSession(meta(S2, WS_OTHER));
  await store.record(S2, userItem("另一个工作区里的"));
  mirror.onRecordAppended(S1);
  assert.deepEqual(await mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
  assert.deepEqual(await mirror.link({ localWorkspaceId: WS_OTHER, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
  const links = (await loadRemoteConfig(configPath))?.links ?? [];
  const shared = links.find((link) => link.localWorkspaceId === WS_SHARED)?.linkId ?? "";
  const other = links.find((link) => link.localWorkspaceId === WS_OTHER)?.linkId ?? "";
  await waitFor(async () => (await sessionsOnCloud(shared)).includes(S1) && (await sessionsOnCloud(other)).includes(S2), HELPER_WAIT_MS, "both copies uploaded");
  await waitFor(async () => views().length === 2 && views().every((view) => view.state === "synced"), HELPER_WAIT_MS, "both synced");
  return { shared, other };
}

describe("已有的运行时按此刻的配置与意图重推（A-R4-04）", { skip: POSIX_ONLY }, () => {
  test("运行着：remote.json 坏了 → 停止共享的记录也读不出来 → remote.json 修回：旧运行时一次助手都不再调，那一行说暂停；第二轮照旧；「立即同步」确认后接着传", async () => {
    let views: CloudLinkView[] = [];
    const mirror = service((next) => (views = next));
    await mirror.start();
    const { shared } = await twoLinks(mirror, () => views);
    const good = await readFile(configPath, "utf8");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await writeFile(configPath, "{ not json");
      await store.record(S1, userItem("坏着的时候写的"));
      mirror.onRecordAppended(S1);
      await waitFor(async () => views.some((view) => causeOf(view) === "config-damaged"), HELPER_WAIT_MS, "the runtime saw the damaged file");
      await mkdir(intentsFile());
      await sleep(400);
      const since = calls.length;
      await writeFile(configPath, good);
      await waitFor(async () => views.length === 2 && views.every((view) => causeOf(view) === "intents-unreadable"), HELPER_WAIT_MS, "both runtimes paused after the repair");
      await sleep(500);
      await store.record(S1, userItem("暂停着写的"));
      mirror.onRecordAppended(S1);
      await sleep(500);
      assert.deepEqual(helperCalls(since), [], "暂停着：第一轮、第二轮都一次助手都不调");
      assert.equal((await sessionsOnCloud(shared)).length, 1);
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => views.find((view) => view.localWorkspaceId === WS_SHARED)?.state === "synced", HELPER_WAIT_MS, "resumed by the user");
      assert.ok(helperCalls(since).includes("mirror-push"));
    } finally {
      warned.mock.restore();
    }
  });

  test("运行着时 remote.json 被移走、没人按停止共享：什么都不传；放回来 → 不重启，普通重试里接着传", async () => {
    let views: CloudLinkView[] = [];
    const mirror = service((next) => (views = next));
    await mirror.start();
    await twoLinks(mirror, () => views);
    const good = await readFile(configPath, "utf8");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await rm(configPath);
      await store.record(S1, userItem("不见了的时候写的"));
      mirror.onRecordAppended(S1);
      await waitFor(async () => causeOf(views.find((view) => view.localWorkspaceId === WS_SHARED)) === "config-damaged", HELPER_WAIT_MS, "the line says the settings can't be read");
      const since = calls.length;
      await sleep(400);
      assert.deepEqual(helperCalls(since), [], "不见了的期间什么都不传");
      assert.ok(!(await pathThere(configPath)), "不拿空配置建 remote.json");
      await writeFile(configPath, good);
      await waitFor(async () => views.length === 2 && views.every((view) => view.state === "synced" && view.failure === null), HELPER_WAIT_MS, "both links sync again");
      assert.ok(helperCalls(since).includes("mirror-push"), "接着传了");
    } finally {
      warned.mock.restore();
    }
  });

  test("对照：全新启动、同样的状态（停止共享的记录读不出来）：一次助手都不调，那一行说暂停", async () => {
    let views: CloudLinkView[] = [];
    const first = service((next) => (views = next));
    await first.start();
    await twoLinks(first, () => views);
    await first.stop();
    await mkdir(intentsFile());
    const warned = mock.method(console, "warn", () => undefined);
    try {
      let again: CloudLinkView[] = [];
      const second = service((next) => (again = next));
      const since = calls.length;
      await second.start();
      await waitFor(async () => again.length === 2 && again.every((view) => causeOf(view) === "intents-unreadable"), HELPER_WAIT_MS, "paused");
      await sleep(300);
      assert.deepEqual(helperCalls(since), []);
    } finally {
      warned.mock.restore();
    }
  });
});

describe("停止共享只在确知删了、或确知本来没共享时说「停了」（A-R4-05）", { skip: POSIX_ONLY }, () => {
  test("运行着时 remote.json 被移走：停止共享回还没删，不写一份空配置，意图连同关联 id 记在旁边；第二次同样；放回原样后删掉、意图去掉", async () => {
    let views: CloudLinkView[] = [];
    const mirror = service((next) => (views = next));
    await mirror.start();
    const { shared, other } = await twoLinks(mirror, () => views);
    const good = await readFile(configPath, "utf8");
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      await rm(configPath);
      const since = calls.length;
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.ok(!(await pathThere(configPath)), "不拿空配置建 remote.json");
      const recorded = JSON.parse(await readFile(intentsFile(), "utf8")) as { links?: { link: { linkId: string } }[] };
      assert.deepEqual(recorded.links?.map((entry) => entry.link.linkId), [shared], "关联 id 记下了");
      const line = views.find((view) => view.localWorkspaceId === WS_SHARED);
      assert.equal(line?.state, "pending-unlink");
      assert.equal(causeOf(line), "config-damaged", "那一行说本机的设置读不出来，不说删了");
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false }, "第二次：同样");
      await sleep(400);
      assert.deepEqual(helperCalls(since), [], "不见了的期间什么都不传、不删");
      assert.deepEqual(await sessionsOnCloud(shared), [S1]);
      await writeFile(configPath, good);
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "deleted once remote.json is back");
      await waitFor(async () => !(await pathThere(intentsFile())), HELPER_WAIT_MS, "intent dropped");
      await waitFor(async () => JSON.stringify((await loadRemoteConfig(configPath))?.links.map((link) => link.linkId)) === JSON.stringify([other]), HELPER_WAIT_MS, "the link record dropped");
      await waitFor(async () => views.length === 1 && views[0]?.state === "synced", HELPER_WAIT_MS, "the other link syncs again");
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("remote.json 被移走后回来的是一份不含那条关联的（重新加了电脑）：记着的那条照样补回去删掉，不重启", async () => {
    let views: CloudLinkView[] = [];
    const mirror = service((next) => (views = next));
    await mirror.start();
    const { shared } = await twoLinks(mirror, () => views);
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      await rm(configPath);
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      await writeFile(configPath, JSON.stringify({ hosts: [HOST_LINE] }));
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "deleted from the recorded link");
      await waitFor(async () => !(await pathThere(intentsFile())) && (await loadRemoteConfig(configPath))?.links.length === 0, HELPER_WAIT_MS, "intent and link record dropped");
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("停止共享这一笔没写进 remote.json（一时写不进）、记在旁边：这一轮删了副本，意图跟着就去掉，不等下一次 start", async () => {
    let views: CloudLinkView[] = [];
    // 写不进之后排的那次重读由测试放：那之前不会有 start
    const RETRY_MS = 3_600_000;
    const heldRetries: (() => void)[] = [];
    const mirror = new MirrorService({
      configPath,
      sessions: store,
      writer: store,
      hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_OTHER,
      clientVersion: "0.0.0-test",
      exec,
      onChange: (next) => (views = next),
      tuning: { ...FAST, backoffMs: [80, 160, RETRY_MS] },
      timers: {
        set: (run, ms) => (ms === RETRY_MS ? heldRetries.push(run) && { held: run } : setTimeout(run, ms).unref()),
        clear: (handle) => {
          if (!(typeof handle === "object" && handle !== null && "held" in handle)) clearTimeout(handle as ReturnType<typeof setTimeout>);
        },
      },
    });
    services.push(mirror);
    await mirror.start();
    const { shared, other } = await twoLinks(mirror, () => views);
    const warned = mock.method(console, "warn", () => undefined);
    const started = mock.method(mirror, "start");
    const realRename = fsp.rename;
    // 这一笔的每一次重试都被拒（一直有人读着）
    let refuse = RETRY_DELAYS_MS.length + 1;
    mock.method(fsp, "rename", async (from: string, to: string) => {
      if (refuse > 0 && to === configPath) {
        refuse -= 1;
        throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      }
      return realRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
      assert.equal(refuse, 0, "停止共享那一笔确实没写进 remote.json");
      assert.deepEqual(await sessionsOnCloud(shared), []);
      assert.ok(!(await pathThere(intentsFile())), "意图在这一轮就去掉了");
      assert.equal(started.mock.calls.length, 0, "那之前没有 start");
      assert.equal(heldRetries.length, 1, "写不进时排了一次重读");
      heldRetries.shift()?.();
      await started.mock.calls[0]?.result;
      assert.equal(started.mock.calls.length, 1, "放了的那次重读就是一次 start");
      assert.ok(!(await pathThere(intentsFile())));
      assert.deepEqual((await loadRemoteConfig(configPath))?.links.map((link) => link.linkId), [other]);
      assert.deepEqual(await sessionsOnCloud(shared), [], "重读之后也没补回去");
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      warned.mock.restore();
    }
  });

  /** 运行着时 remote.json 被移走、停止共享记进了意图（连同整条关联），然后应用退出：下次启动时就是「不在、记着一条停止共享」 */
  async function missingWithRecordedStop(): Promise<{ shared: string; other: string; good: string }> {
    let views: CloudLinkView[] = [];
    const first = service((next) => (views = next));
    await first.start();
    const links = await twoLinks(first, () => views);
    const good = await readFile(configPath, "utf8");
    await rm(configPath);
    assert.deepEqual(await first.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    await first.stop();
    return { ...links, good };
  }

  test("启动时 remote.json 不在、记着一条停止共享：不传不删，那一行说还没删、设置读不出来，再停一次也回还没删；文件带着那条回来 → 不重启，普通重试里删掉、意图去掉", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      const { shared, other, good } = await missingWithRecordedStop();
      let views: CloudLinkView[] = [];
      const second = service((next) => (views = next));
      const since = calls.length;
      await second.start();
      await waitFor(async () => causeOf(views.find((view) => view.localWorkspaceId === WS_SHARED)) === "config-damaged", HELPER_WAIT_MS, "the line says the settings can't be read");
      assert.equal(views.find((view) => view.localWorkspaceId === WS_SHARED)?.state, "pending-unlink");
      assert.equal(views.find((view) => view.localWorkspaceId === WS_SHARED)?.computerName, "Lab box", "那一行用记着的电脑名，不是 id");
      assert.deepEqual(await second.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false }, "不说删了");
      await sleep(500);
      assert.deepEqual(helperCalls(since), [], "不在的期间什么都不传、不删");
      assert.deepEqual(await sessionsOnCloud(shared), [S1]);
      assert.ok(!(await pathThere(configPath)), "不拿空配置建 remote.json");
      await writeFile(configPath, good);
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "withdrawn once remote.json is back");
      await waitFor(async () => !(await pathThere(intentsFile())), HELPER_WAIT_MS, "intent dropped");
      await waitFor(async () => JSON.stringify((await loadRemoteConfig(configPath))?.links.map((link) => link.linkId)) === JSON.stringify([other]), HELPER_WAIT_MS, "the link record dropped");
      await waitFor(async () => views.length === 1 && views[0]?.localWorkspaceId === WS_OTHER && views[0].state === "synced", HELPER_WAIT_MS, "the other link syncs again");
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("启动时 remote.json 不在、什么都没记着：停止共享不说删了、记下意图、一次都不连，第二次同样；重启后文件带着那条回来 → 那条是等删，只发删、不传", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    const sent: { cmd: string; linkId: unknown }[] = [];
    const realExec = exec;
    exec = async (request) => {
      const parsed = helperRequestOf(request);
      if (parsed !== null) sent.push({ cmd: parsed.cmd, linkId: parsed.args["linkId"] });
      return realExec(request);
    };
    try {
      let views: CloudLinkView[] = [];
      const first = service((next) => (views = next));
      await first.start();
      const { shared } = await twoLinks(first, () => views);
      const good = await readFile(configPath, "utf8");
      await first.stop();
      await rm(configPath);
      const second = service(() => undefined);
      await second.start();
      const since = sent.length;
      for (const call of ["first", "second"]) {
        assert.deepEqual(await second.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false }, `${call}: not known to be deleted`);
        const recorded = JSON.parse(await readFile(intentsFile(), "utf8")) as { items: { localWorkspaceId: string }[] };
        assert.deepEqual(recorded.items.map((item) => item.localWorkspaceId), [WS_SHARED], `${call}: the stop is recorded`);
      }
      assert.deepEqual(sent.slice(since), [], "nothing sent while remote.json is not there");
      assert.ok(!(await pathThere(configPath)), "不拿空配置建 remote.json");
      await second.stop();
      let after: CloudLinkView[] = [];
      const third = service((next) => (after = next));
      await third.start();
      assert.ok(await pathThere(intentsFile()), "the recorded stop survives the restart");
      const back = sent.length;
      await writeFile(configPath, good);
      await third.start();
      assert.equal(after.find((view) => view.localWorkspaceId === WS_SHARED)?.state, "pending-unlink", "the link comes back as stopping, not as an ordinary share");
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "the copy is deleted");
      await waitFor(async () => !(await pathThere(intentsFile())) && (await loadRemoteConfig(configPath))?.links.every((link) => link.linkId !== shared) === true, HELPER_WAIT_MS, "intent and link record dropped");
      const onShared = sent.slice(back).filter((call) => call.linkId === shared).map((call) => call.cmd);
      assert.ok(onShared.includes("mirror-unlink"), JSON.stringify(onShared));
      assert.ok(!onShared.includes("mirror-push"), `nothing uploaded to the stopped link: ${JSON.stringify(onShared)}`);
    } finally {
      exec = realExec;
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("之后再共享同一个工作区：remote.json 不在时记下的那条停止共享，文件回来、里面没有那条就丢掉，不停之后的共享", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const good = await readFile(configPath, "utf8");
      await rm(configPath);
      const early = service(() => undefined);
      await early.start();
      assert.deepEqual(await early.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      await early.stop();
      await writeFile(configPath, good);
      let views: CloudLinkView[] = [];
      const later = service((next) => (views = next));
      await later.start();
      assert.ok(!(await pathThere(intentsFile())), "it stops nothing in the readable file: dropped");
      const { shared } = await twoLinks(later, () => views);
      await later.start();
      assert.equal(views.find((view) => view.localWorkspaceId === WS_SHARED)?.state, "synced", "the share made after the recorded stop is not stopped by it");
      assert.deepEqual(await sessionsOnCloud(shared), [S1]);
      assert.equal((await loadRemoteConfig(configPath))?.links.find((link) => link.linkId === shared)?.pendingUnlink, false);
    } finally {
      warned.mock.restore();
    }
  });

  test("启动时 remote.json 不在、记着的停止共享是旧版写的（没记电脑名）：那一行退回显示电脑 id", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      await missingWithRecordedStop();
      const raw = JSON.parse(await readFile(intentsFile(), "utf8")) as { links: Record<string, unknown>[] };
      assert.equal(raw.links[0]?.["computerName"], "Lab box", "新记的带电脑名");
      for (const entry of raw.links) delete entry["computerName"];
      await writeFile(intentsFile(), JSON.stringify(raw));
      let views: CloudLinkView[] = [];
      const second = service((next) => (views = next));
      await second.start();
      await waitFor(async () => views.find((view) => view.localWorkspaceId === WS_SHARED)?.state === "pending-unlink", HELPER_WAIT_MS, "the held row");
      assert.equal(views.find((view) => view.localWorkspaceId === WS_SHARED)?.computerName, HOST);
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("启动时 remote.json 不在、记着一条停止共享；回来的文件里有那台电脑、没有那条关联 → 照记着的那条补回去删掉，不重启", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      const { shared } = await missingWithRecordedStop();
      let views: CloudLinkView[] = [];
      const second = service((next) => (views = next));
      await second.start();
      await waitFor(async () => causeOf(views.find((view) => view.localWorkspaceId === WS_SHARED)) === "config-damaged", HELPER_WAIT_MS, "held");
      await writeFile(configPath, JSON.stringify({ hosts: [HOST_LINE] }));
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "withdrawn from the recorded link");
      await waitFor(async () => !(await pathThere(intentsFile())) && (await loadRemoteConfig(configPath))?.links.length === 0, HELPER_WAIT_MS, "intent and link record dropped");
      await waitFor(async () => views.length === 0, HELPER_WAIT_MS, "no line left");
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("启动时 remote.json 不在、记着一条停止共享；回来的文件里这个工作区又共享着一次：新的照常传、不被旧的意图停掉，旧副本留着、日志只说一次；新的那次停了之后不重启，旧副本也删掉", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      const { shared, other, good } = await missingWithRecordedStop();
      const raw = JSON.parse(good) as { hosts: unknown[]; links: Record<string, unknown>[] };
      const again = "lk-00000000000000f1";
      const links = raw.links.map((link) => (link["localWorkspaceId"] === WS_SHARED ? { ...link, linkId: again, linkedAt: Date.now() + 1000 } : link));
      await writeFile(configPath, JSON.stringify({ ...raw, links }));
      let views: CloudLinkView[] = [];
      const second = service((next) => (views = next));
      await second.start();
      await waitFor(async () => (await sessionsOnCloud(again)).includes(S1), HELPER_WAIT_MS, "the new share uploads");
      await waitFor(async () => views.find((view) => view.localWorkspaceId === WS_SHARED)?.state === "synced", HELPER_WAIT_MS, "the new share is synced");
      await sleep(1000);
      const line = views.find((view) => view.localWorkspaceId === WS_SHARED);
      assert.equal(line?.state, "synced", "新的不被旧的意图停掉");
      assert.equal(line?.linkId, again);
      assert.deepEqual(await sessionsOnCloud(shared), [S1], "旧副本还在");
      const recorded = JSON.parse(await readFile(intentsFile(), "utf8")) as { links?: { link: { linkId: string } }[] };
      assert.deepEqual(recorded.links?.map((entry) => entry.link.linkId), [shared], "旧的意图留着");
      assert.equal(warned.mock.calls.filter((call) => String(call.arguments[0]).includes(shared) && String(call.arguments[0]).includes("先不补回")).length, 1, "日志只说一次");
      assert.deepEqual(await second.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "the old copy is deleted too");
      await waitFor(async () => !(await pathThere(intentsFile())), HELPER_WAIT_MS, "intent dropped");
      await waitFor(async () => JSON.stringify((await loadRemoteConfig(configPath))?.links.map((link) => link.linkId)) === JSON.stringify([other]), HELPER_WAIT_MS, "only the other link left");
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  test("启动时 remote.json 不在、记着一条停止共享；回来的文件里连那台电脑都没有 → 同移除电脑：副本不动、不说删了，意图留着；那台电脑加回来 → 不重启，普通重试里删掉", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const failed = mock.method(console, "error", () => undefined);
    try {
      const { shared } = await missingWithRecordedStop();
      let views: CloudLinkView[] = [];
      const second = service((next) => (views = next));
      await second.start();
      await waitFor(async () => causeOf(views.find((view) => view.localWorkspaceId === WS_SHARED)) === "config-damaged", HELPER_WAIT_MS, "held");
      const since = calls.length;
      await writeFile(configPath, JSON.stringify({ hosts: [] }));
      await waitFor(async () => views.length === 0, HELPER_WAIT_MS, "the line goes with the computer");
      await sleep(600);
      assert.deepEqual(helperCalls(since), [], "那台电脑不在名单里：不连它");
      assert.deepEqual(await sessionsOnCloud(shared), [S1], "副本不动");
      const recorded = JSON.parse(await readFile(intentsFile(), "utf8")) as { links?: { link: { linkId: string } }[] };
      assert.deepEqual(recorded.links?.map((entry) => entry.link.linkId), [shared], "意图连同关联留着");
      assert.deepEqual(await second.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false }, "再停一次也不说删了");
      await writeFile(configPath, JSON.stringify({ hosts: [HOST_LINE] }));
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "withdrawn once the computer is back");
      await waitFor(async () => !(await pathThere(intentsFile())), HELPER_WAIT_MS, "intent dropped");
    } finally {
      warned.mock.restore();
      failed.mock.restore();
    }
  });

  for (const [what, spoil] of [
    ["ownerId 类型不对", (raw: { links: Record<string, unknown>[] }) => void ((raw.links[0] as Record<string, unknown>)["ownerId"] = 7)],
    ["links 不是数组", (raw: { links: unknown }) => void (raw.links = { broken: true })],
  ] as const) {
    test(`remote.json 是合法 JSON、关联那一项读不出来（${what}）：启动时不传不删、那一行说设置读不出来；停止共享回还没删、原件一个字节不动；第二次同样；修好后删掉`, async () => {
      let views: CloudLinkView[] = [];
      const first = service((next) => (views = next));
      await first.start();
      const { shared } = await twoLinks(first, () => views);
      await first.stop();
      const good = await readFile(configPath, "utf8");
      const raw = JSON.parse(good) as { links: Record<string, unknown>[] };
      const sharedFirst = { ...raw, links: [...raw.links].sort((a) => (a["localWorkspaceId"] === WS_SHARED ? -1 : 1)) };
      spoil(sharedFirst as never);
      const spoiled = JSON.stringify(sharedFirst);
      await writeFile(configPath, spoiled);
      const warned = mock.method(console, "warn", () => undefined);
      try {
        let again: CloudLinkView[] = [];
        const second = service((next) => (again = next));
        const since = calls.length;
        await second.start();
        const state = await readRemoteConfigState(configPath, () => undefined);
        assert.equal(state.state, "damaged");
        assert.deepEqual(await second.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
        assert.deepEqual(await second.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false }, "第二次：同样");
        assert.equal(await readFile(configPath, "utf8"), spoiled, "原件不动");
        await sleep(400);
        assert.deepEqual(helperCalls(since), []);
        assert.ok(again.every((view) => causeOf(view) === "config-damaged"), JSON.stringify(again));
        assert.deepEqual(await sessionsOnCloud(shared), [S1]);
        await writeFile(configPath, good);
        await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "deleted after the repair, no restart");
      } finally {
        warned.mock.restore();
      }
    });
  }

  test("设置里亲手加一台电脑也不写在有坏条目的 remote.json 上：拒写，原件一个字节不动；修好后加得进去，原有的关联都在", async () => {
    let views: CloudLinkView[] = [];
    const mirror = service((next) => (views = next));
    await mirror.start();
    const { shared, other } = await twoLinks(mirror, () => views);
    await mirror.stop();
    const good = await readFile(configPath, "utf8");
    const raw = JSON.parse(good) as { links: Record<string, unknown>[] };
    const broken = raw.links.find((link) => link["localWorkspaceId"] === WS_SHARED);
    if (broken !== undefined) broken["ownerId"] = 7;
    const spoiled = JSON.stringify(raw);
    await writeFile(configPath, spoiled);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const setup = new CloudSetupService({ configPath, exec: rig.exec, requestSidebarSync: () => undefined });
      const refused = await setup.add({ name: "Second box", ssh: "dev@example.org", claudeConfigDir: null });
      assert.equal(refused.configUnreadable, true, "refused with the unreadable flag, not thrown");
      assert.equal(await readFile(configPath, "utf8"), spoiled);
      await writeFile(configPath, good);
      await setup.add({ name: "Second box", ssh: "dev@example.org", claudeConfigDir: null });
      const now = await loadRemoteConfig(configPath);
      assert.deepEqual(now?.links.map((link) => link.linkId).sort(), [shared, other].sort());
      assert.equal(now?.hosts.length, 2);
    } finally {
      warned.mock.restore();
    }
  });
});

describe("启动时 remote.json 就坏着（mac §4.7）", { skip: POSIX_ONLY }, () => {
  test("不是 JSON：共享这一步回 config-damaged（不是 not-found）；日志点名这个文件一次，重试多少次也只一次；修好后不重启就接上", async () => {
    let views: CloudLinkView[] = [];
    const first = service((next) => (views = next));
    await first.start();
    const { shared } = await twoLinks(first, () => views);
    await first.stop();
    const good = await readFile(configPath, "utf8");
    await writeFile(configPath, "{ not json");
    const warned = mock.method(console, "warn", () => undefined);
    try {
      let again: CloudLinkView[] = [];
      const second = service((next) => (again = next));
      const since = calls.length;
      await second.start();
      const result = await second.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
      assert.equal(result.ok ? "ok" : result.failure, "config-damaged");
      await sleep(1100);
      const named = warned.mock.calls.filter((call) => String(call.arguments[0]).startsWith(`[mirror] ${configPath} `));
      assert.equal(named.length, 1, "日志点名一次");
      assert.deepEqual(helperCalls(since), []);
      await writeFile(configPath, good);
      await waitFor(async () => again.length === 2 && again.every((view) => view.state === "synced"), HELPER_WAIT_MS, "picked up again without a restart");
      assert.deepEqual(await sessionsOnCloud(shared), [S1]);
    } finally {
      warned.mock.restore();
    }
  });

  test("一条关联读不出来：读得出的那几条照样列出来，那一行说本机的设置读不出来，一次助手都不调；修好后两条都接上", async () => {
    let views: CloudLinkView[] = [];
    const first = service((next) => (views = next));
    await first.start();
    await twoLinks(first, () => views);
    await first.stop();
    const good = await readFile(configPath, "utf8");
    const raw = JSON.parse(good) as { links: Record<string, unknown>[] };
    const broken = raw.links.find((link) => link["localWorkspaceId"] === WS_SHARED);
    if (broken !== undefined) broken["ownerId"] = 7;
    await writeFile(configPath, JSON.stringify(raw));
    const warned = mock.method(console, "warn", () => undefined);
    try {
      let again: CloudLinkView[] = [];
      const second = service((next) => (again = next));
      const since = calls.length;
      await second.start();
      await waitFor(async () => again.length === 1 && causeOf(again[0]) === "config-damaged", HELPER_WAIT_MS, "the readable link is listed, held");
      assert.equal(again[0]?.localWorkspaceId, WS_OTHER);
      await sleep(300);
      assert.deepEqual(helperCalls(since), []);
      await writeFile(configPath, good);
      await waitFor(async () => again.length === 2 && again.every((view) => view.state === "synced"), HELPER_WAIT_MS, "both back without a restart");
    } finally {
      warned.mock.restore();
    }
  });

});

describe("不用调助手的几种：remote.json 坏着、不在、本来没共享（Windows 上也跑）", () => {
  test("不是 JSON、或有一条读不出来：共享这一步回 config-damaged，一次助手都不调，原件一个字节不动", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const entry = JSON.stringify({ hosts: [HOST_LINE], links: [{ linkId: "lk-0123456789abcdef", localWorkspaceId: WS_OTHER, computerId: HOST, cloudWorkspaceId: CLOUD_WS, cloudWorkspaceName: "game", ownerId: 7, linkedAt: 1, pendingUnlink: false }] });
      for (const spoiled of ["{ not json", entry]) {
        await writeFile(configPath, spoiled);
        const mirror = service();
        await mirror.start();
        const result = await mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS });
        assert.equal(result.ok ? "ok" : result.failure, "config-damaged");
        assert.deepEqual(helperCalls(0), []);
        assert.equal(await readFile(configPath, "utf8"), spoiled);
        await mirror.stop();
      }
    } finally {
      warned.mock.restore();
    }
  });

  test("确实没共享（读得出的配置里没有这条）：停止共享照旧回删了，幂等，什么都不写", async () => {
    const mirror = service();
    await mirror.start();
    const before = await readFile(configPath, "utf8");
    assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
    assert.equal(await readFile(configPath, "utf8"), before);
    assert.ok(!(await pathThere(intentsFile())));
  });

  test("remote.json 不在、也没有记着的停止共享：没开这个功能，不重试、不记日志", async () => {
    await rm(configPath);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const mirror = service();
      await mirror.start();
      await sleep(500);
      assert.equal(warned.mock.calls.length, 0);
      assert.deepEqual(calls, []);
    } finally {
      warned.mock.restore();
    }
  });
});

describe("记着的停止共享与 remote.json 里它指着的那条一起变（同一条链）", { skip: POSIX_ONLY }, () => {
  const OFFLINE: SshExecResult = { code: 255, stdout: "", stderr: "ssh: connect to host example.com port 22: Connection refused", timedOut: false, spawnError: null };
  let offline = false;

  /** 隔一阵重读的那个计时器不自己走：start 只在测试叫的时候跑 */
  const RETRY_MS = 3_600_000;
  function quietService(onViews: (views: CloudLinkView[]) => void): MirrorService {
    const mirror = new MirrorService({
      configPath,
      sessions: store,
      writer: store,
      hasLocalWorkspace: async (id) => id === WS_SHARED || id === WS_OTHER,
      clientVersion: "0.0.0-test",
      exec: async (request) => (offline ? OFFLINE : exec(request)),
      onChange: onViews,
      tuning: { ...FAST, backoffMs: [80, 160, RETRY_MS] },
      timers: {
        set: (run, ms) => (ms === RETRY_MS ? { held: run } : setTimeout(run, ms).unref()),
        clear: (handle) => {
          if (!(typeof handle === "object" && handle !== null && "held" in handle)) clearTimeout(handle as ReturnType<typeof setTimeout>);
        },
      },
    });
    services.push(mirror);
    return mirror;
  }

  const linkIds = async (): Promise<string[]> => ((await loadRemoteConfig(configPath))?.links ?? []).map((link) => link.linkId).sort();

  beforeEach(() => {
    offline = false;
  });

  test("互联电脑上删掉之后、remote.json 里那条刚去掉，意图还没去掉时来了一次 start：它等这一步做完，不把那条补回去", async () => {
    let views: CloudLinkView[] = [];
    const mirror = quietService((next) => (views = next));
    await mirror.start();
    const { shared, other } = await twoLinks(mirror, () => views);
    const warned = mock.method(console, "warn", () => undefined);
    const realRename = fsp.rename;
    const realReadFile = fsp.readFile;
    // 这一笔的每一次重试都被拒（一直有人读着）
    let refuse = RETRY_DELAYS_MS.length + 1;
    let paused: () => void = () => undefined;
    const reachedRemoval = new Promise<void>((resolve) => (paused = resolve));
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let intentReads = 0;
    mock.method(fsp, "rename", async (from: string, to: string) => {
      if (to === configPath && refuse > 0) {
        refuse -= 1;
        throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      }
      if (to === configPath && !readFileSync(from, "utf8").includes(shared)) {
        paused();
        await released;
      }
      return realRename(from, to);
    });
    mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
      if (args[0] === intentsFile()) intentReads += 1;
      return realReadFile(...args);
    });
    syncBuiltinESMExports();
    try {
      const unlinked = mirror.unlink({ localWorkspaceId: WS_SHARED });
      await reachedRemoval;
      assert.equal(await pathThere(intentsFile()), true, "停止共享那一笔没写进 remote.json：意图记在旁边");
      const readsBefore = intentReads;
      const started = mirror.start();
      // 补记意图的那一步若插得进来，它先读意图；读到了就放行，读不到（被这一步挡着）等到期限再放行
      await waitFor(async () => intentReads > readsBefore, 1500, "start reached the intents").catch(() => undefined);
      release();
      assert.deepEqual(await unlinked, { ok: true, deleted: true });
      await started;
      assert.deepEqual(await sessionsOnCloud(shared), []);
      assert.deepEqual(await linkIds(), [other], "remote.json 里没有补回去的那条");
      assert.equal(await pathThere(intentsFile()), false, "意图也去掉了");
      await mirror.start();
      assert.deepEqual(await linkIds(), [other], "再 start 一次也一样");
      assert.deepEqual(views.map((view) => view.linkId), [other], "那一行没了，不留一条停止共享中的");
    } finally {
      release();
      mock.restoreAll();
      syncBuiltinESMExports();
      warned.mock.restore();
    }
  });

  test("记着的停止共享补回 remote.json 之后意图照样留着，等互联电脑上删掉时与那一条一起去掉：意图去掉的那一刻 remote.json 里已经没有它", async () => {
    let views: CloudLinkView[] = [];
    const mirror = quietService((next) => (views = next));
    await mirror.start();
    const { shared, other } = await twoLinks(mirror, () => views);
    const good = await readFile(configPath, "utf8");
    const warned = mock.method(console, "warn", () => undefined);
    const realRm = fsp.rm;
    const entryAtRemoval: boolean[] = [];
    try {
      await writeFile(configPath, "{ not json");
      offline = true;
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.equal(await pathThere(intentsFile()), true, "坏着：记在旁边");
      mock.method(fsp, "rm", async (...args: Parameters<typeof fsp.rm>) => {
        if (args[0] === intentsFile()) entryAtRemoval.push(readFileSync(configPath, "utf8").includes(shared));
        return realRm(...args);
      });
      syncBuiltinESMExports();
      await writeFile(configPath, good);
      await mirror.start();
      const entry = (await loadRemoteConfig(configPath))?.links.find((link) => link.linkId === shared);
      assert.equal(entry?.pendingUnlink, true, "补进 remote.json：停止共享中");
      assert.equal(await pathThere(intentsFile()), true, "补进去了，意图照样留着：那边还没删");
      await waitFor(async () => views.find((view) => view.linkId === shared)?.state === "pending-unlink", HELPER_WAIT_MS, "the row waits for the computer");
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      assert.equal(await pathThere(intentsFile()), true, "连不上：意图照样留着");
      assert.deepEqual(entryAtRemoval, []);
      offline = false;
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => !(await pathThere(intentsFile())), HELPER_WAIT_MS, "intent dropped");
      assert.deepEqual(await sessionsOnCloud(shared), []);
      assert.deepEqual(await linkIds(), [other], "意图没了的那一刻起 remote.json 里就没有它");
      assert.deepEqual(entryAtRemoval, [false], "去掉意图的那一下，remote.json 里那条已经去掉");
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      warned.mock.restore();
    }
  });

  test("移除一台互联电脑：记着的停止它上面那几条关联的意图一起丢掉，不再每隔一阵补一次", async () => {
    let views: CloudLinkView[] = [];
    const mirror = quietService((next) => (views = next));
    await mirror.start();
    const { other } = await twoLinks(mirror, () => views);
    const warned = mock.method(console, "warn", () => undefined);
    try {
      await writeFile(configPath, "{ not json");
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.equal(await pathThere(intentsFile()), true);
      await writeFile(configPath, JSON.stringify({ hosts: [], links: [] }));
      await mirror.dropComputer(HOST);
      assert.equal(await pathThere(intentsFile()), false, "那台电脑上的意图同 remote.json 里那几条一起丢掉");
      await mirror.start();
      assert.deepEqual(await linkIds(), [], "不补回去");
      assert.ok(!views.some((view) => view.linkId === other));
    } finally {
      warned.mock.restore();
    }
  });

  /** WS_SHARED 共享上去了，然后应用关了；记着的停止共享里有这一条（同 recordUnlinkIntent 写的样子），remote.json 换成 config */
  async function sharedThenStopped(config: unknown): Promise<string> {
    const first = quietService(() => undefined);
    await first.start();
    await store.ensureSession(meta(S1, WS_SHARED));
    await store.record(S1, userItem("工作区里的"));
    assert.deepEqual(await first.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
    const raw = (JSON.parse(await readFile(configPath, "utf8")) as { links: { linkId: string; linkedAt: number }[] }).links[0];
    assert.ok(raw !== undefined);
    await waitFor(async () => (await sessionsOnCloud(raw.linkId)).includes(S1), HELPER_WAIT_MS, "copy uploaded");
    await first.stop();
    const at = raw.linkedAt;
    await writeFile(intentsFile(), JSON.stringify({ version: 1, items: [{ localWorkspaceId: WS_SHARED, at }], links: [{ at, computerName: HOST_LINE.name, link: raw }] }));
    await writeFile(configPath, JSON.stringify(config));
    return raw.linkId;
  }

  const recordedStops = async (): Promise<string[]> =>
    ((JSON.parse(await readFile(intentsFile(), "utf8").catch(() => "{}")) as { links?: { link: { linkId: string } }[] }).links ?? []).map((lost) => lost.link.linkId);

  test("补回 remote.json 的停止共享（standing）：remote.json 里那条又丢了，下一次照样补回；重启之后还在；连上就删，两样一起去掉", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const stopped = await sharedThenStopped({ hosts: [HOST_LINE] });
      offline = true;
      const mirror = quietService(() => undefined);
      for (const round of ["第一次补回", "又丢了之后再补回"]) {
        if (round !== "第一次补回") await writeFile(configPath, JSON.stringify({ hosts: [HOST_LINE] }));
        await mirror.start();
        assert.equal((await loadRemoteConfig(configPath))?.links.find((link) => link.linkId === stopped)?.pendingUnlink, true, `${round}：补进 remote.json，停止共享中`);
        assert.deepEqual(await recordedStops(), [stopped], `${round}：记着的停止共享还在`);
      }
      await mirror.stop();
      let views: CloudLinkView[] = [];
      const again = quietService((next) => (views = next));
      await again.start();
      assert.equal((await loadRemoteConfig(configPath))?.links.find((link) => link.linkId === stopped)?.pendingUnlink, true, "重启之后：照样停止共享中");
      assert.deepEqual(await recordedStops(), [stopped], "重启之后：记着的停止共享还在");
      assert.equal(views.find((view) => view.linkId === stopped)?.state, "pending-unlink");
      offline = false;
      await again.syncNow({ localWorkspaceId: WS_SHARED });
      await waitFor(async () => (await sessionsOnCloud(stopped)).length === 0 && (await linkIds()).length === 0 && !(await pathThere(intentsFile())), HELPER_WAIT_MS, "deleted, then both records go");
    } finally {
      warned.mock.restore();
    }
  });

  test("位置被后来的一次共享占着的停止共享：补一次、补两次、重启都留着、不补回；后来那次停了，下一次 start 补回去删掉旧的那份", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const old = await sharedThenStopped({ hosts: [HOST_LINE] });
      const mirror = quietService(() => undefined);
      assert.deepEqual(await mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
      const later = (await linkIds()).find((id) => id !== old) ?? "";
      await waitFor(async () => (await sessionsOnCloud(later)).includes(S1), HELPER_WAIT_MS, "the later share uploaded");
      const holds = async (what: string): Promise<void> => {
        assert.deepEqual(await linkIds(), [later], `${what}：位置被占着，不补回`);
        assert.deepEqual(await recordedStops(), [old], `${what}：记着的停止共享还在`);
        assert.deepEqual(await sessionsOnCloud(old), [S1], `${what}：旧的那份还在那边，没人删`);
      };
      await mirror.start();
      await holds("补一次");
      await mirror.start();
      await holds("补两次");
      await mirror.stop();
      const again = quietService(() => undefined);
      await again.start();
      await holds("重启之后");
      assert.deepEqual(await again.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: true });
      assert.deepEqual(await sessionsOnCloud(later), []);
      assert.deepEqual(await recordedStops(), [old], "后来那次停了：旧的那条照样记着");
      await again.start();
      await waitFor(async () => (await sessionsOnCloud(old)).length === 0 && (await linkIds()).length === 0 && !(await pathThere(intentsFile())), HELPER_WAIT_MS, "the old copy is deleted once the slot is free");
    } finally {
      warned.mock.restore();
    }
  });

  test("等那台电脑回到 remote.json 的停止共享：补一次、补两次、重启都留着；电脑回来（同一个 id）就补回去删掉", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    try {
      const stopped = await sharedThenStopped({ hosts: [] });
      const mirror = quietService(() => undefined);
      const holds = async (what: string): Promise<void> => {
        assert.deepEqual(await linkIds(), [], `${what}：电脑不在，不补回`);
        assert.deepEqual(await recordedStops(), [stopped], `${what}：记着的停止共享还在`);
        assert.deepEqual(await sessionsOnCloud(stopped), [S1], `${what}：那边的副本还在`);
      };
      await mirror.start();
      await holds("补一次");
      await mirror.start();
      await holds("补两次");
      await mirror.stop();
      const again = quietService(() => undefined);
      await again.start();
      await holds("重启之后");
      await writeFile(configPath, JSON.stringify({ hosts: [HOST_LINE] }));
      await again.start();
      await waitFor(async () => (await sessionsOnCloud(stopped)).length === 0 && (await linkIds()).length === 0 && !(await pathThere(intentsFile())), HELPER_WAIT_MS, "deleted once the computer is back");
    } finally {
      warned.mock.restore();
    }
  });
});

describe("旧版应用在中间重写过 remote.json / remote-unlinks.json（丢掉它不认的键）：退回旧版那一侧的行为，不比它多传、多删", { skip: POSIX_ONLY }, () => {
  /** 每一次发给助手的命令连同关联 id */
  function recordSends(): { sent: { cmd: string; linkId: unknown }[]; restore: () => void } {
    const sent: { cmd: string; linkId: unknown }[] = [];
    const real = exec;
    exec = async (request) => {
      const parsed = helperRequestOf(request);
      if (parsed !== null) sent.push({ cmd: parsed.cmd, linkId: parsed.args["linkId"] });
      return real(request);
    };
    return { sent, restore: () => void (exec = real) };
  }
  const on = (sent: { cmd: string; linkId: unknown }[], linkId: string): string[] => sent.filter((call) => call.linkId === linkId).map((call) => call.cmd);
  /** 旧版重写 remote-unlinks.json 的样子：只认 version 与 items */
  async function rewriteIntentsAsOldApp(): Promise<void> {
    const body = JSON.parse(await readFile(intentsFile(), "utf8")) as { items?: unknown };
    await writeFile(intentsFile(), JSON.stringify({ version: 1, items: body.items ?? [] }));
  }
  /** 旧版重写 remote.json 的样子：关联里不认的 resumedAt 丢掉 */
  async function rewriteConfigAsOldApp(): Promise<void> {
    const body = JSON.parse(await readFile(configPath, "utf8")) as { hosts: unknown; links?: Record<string, unknown>[] };
    await writeFile(configPath, JSON.stringify({ hosts: body.hosts, links: (body.links ?? []).map(({ resumedAt: _dropped, ...rest }) => rest) }));
  }

  /** 运行着时 remote.json 被移走、停止共享记进了意图（连同整条关联），应用退出；旧版接着打开、把那份意图重写成只剩 items */
  async function lostLinkRewrittenByOldApp(): Promise<{ shared: string; other: string; good: string }> {
    let views: CloudLinkView[] = [];
    const first = service((next) => (views = next));
    await first.start();
    const links = await twoLinks(first, () => views);
    const good = await readFile(configPath, "utf8");
    await rm(configPath);
    assert.deepEqual(await first.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
    await first.stop();
    assert.ok((JSON.parse(await readFile(intentsFile(), "utf8")) as { links?: unknown[] }).links?.length === 1, "the new app recorded the whole link");
    await rewriteIntentsAsOldApp();
    return { ...links, good };
  }

  test("意图里的整条关联被旧版丢了、remote.json 带着那条回来：只剩的那条 items 照样把它记成等删，只发删、不传", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const sends = recordSends();
    try {
      const { shared, good } = await lostLinkRewrittenByOldApp();
      await writeFile(configPath, good);
      let views: CloudLinkView[] = [];
      const since = sends.sent.length;
      const again = service((next) => (views = next));
      await again.start();
      assert.equal(views.find((view) => view.linkId === shared)?.state, "pending-unlink");
      await waitFor(async () => (await sessionsOnCloud(shared)).length === 0, HELPER_WAIT_MS, "deleted");
      assert.ok(!on(sends.sent.slice(since), shared).includes("mirror-push"), JSON.stringify(on(sends.sent.slice(since), shared)));
    } finally {
      sends.restore();
      warned.mock.restore();
    }
  });

  test("意图里的整条关联被旧版丢了、回来的 remote.json 里也没有那条：同旧版一样那边的副本留着，不传、不删、不补回去", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const sends = recordSends();
    try {
      const { shared, other, good } = await lostLinkRewrittenByOldApp();
      const body = JSON.parse(good) as { hosts: unknown; links: { linkId: string }[] };
      await writeFile(configPath, JSON.stringify({ hosts: body.hosts, links: body.links.filter((link) => link.linkId !== shared) }));
      let views: CloudLinkView[] = [];
      const since = sends.sent.length;
      const again = service((next) => (views = next));
      await again.start();
      await waitFor(async () => views.length === 1 && views[0]?.linkId === other && views[0].state === "synced", HELPER_WAIT_MS, "the other link syncs");
      await sleep(400);
      assert.deepEqual(on(sends.sent.slice(since), shared), [], "nothing sent for the link the old app forgot");
      assert.deepEqual(await sessionsOnCloud(shared), [S1], "its copy stays where it is, as with the old app");
      assert.deepEqual((await loadRemoteConfig(configPath))?.links.map((link) => link.linkId), [other], "not put back");
    } finally {
      sends.restore();
      warned.mock.restore();
    }
  });

  test("「这之前共享上的先暂停」被旧版丢了（unsureUntil）：同旧版一样照常传；那一刻之前确认过的 resumedAt 被旧版丢了、unsureUntil 还在：重新暂停，一笔都不多传", async () => {
    const warned = mock.method(console, "warn", () => undefined);
    const sends = recordSends();
    try {
      let views: CloudLinkView[] = [];
      const first = service((next) => (views = next));
      await first.start();
      const { shared } = await twoLinks(first, () => views);
      await first.stop();
      await writeFile(intentsFile(), JSON.stringify({ version: 1, items: [], unsureUntil: Date.now() }));
      let paused: CloudLinkView[] = [];
      const second = service((next) => (paused = next));
      await second.start();
      await waitFor(async () => causeOf(paused.find((view) => view.linkId === shared)) === "intents-unreadable", HELPER_WAIT_MS, "paused by the new app");
      await second.syncNow({ localWorkspaceId: WS_SHARED });
      assert.ok(typeof (await loadRemoteConfig(configPath))?.links.find((link) => link.linkId === shared)?.resumedAt === "number", "confirmed: resumedAt");
      await second.stop();

      await rewriteConfigAsOldApp();
      let again: CloudLinkView[] = [];
      const third = service((next) => (again = next));
      const before = sends.sent.length;
      await third.start();
      await waitFor(async () => causeOf(again.find((view) => view.linkId === shared)) === "intents-unreadable", HELPER_WAIT_MS, "resumedAt dropped: paused again");
      await store.record(S1, userItem("旧版改过之后写的"));
      third.onRecordAppended(S1);
      await sleep(500);
      assert.ok(!on(sends.sent.slice(before), shared).includes("mirror-push"), "nothing uploaded while paused again");
      await third.stop();

      await rewriteIntentsAsOldApp();
      let fourth: CloudLinkView[] = [];
      const old = service((next) => (fourth = next));
      const later = sends.sent.length;
      await old.start();
      await waitFor(async () => fourth.find((view) => view.linkId === shared)?.state === "synced", HELPER_WAIT_MS, "unsureUntil dropped: shares as the old app does");
      assert.ok(on(sends.sent.slice(later), shared).includes("mirror-push"), "the line written meanwhile goes up, as with the old app");
    } finally {
      sends.restore();
      warned.mock.restore();
    }
  });
});

describe("守卫：配置与意图的规矩只有一处", () => {
  const source = readSource(fileURLToPath(new URL("mirror.ts", import.meta.url)));
  /** 每一处调用所在的方法名（类里两格缩进的方法头） */
  const callersOf = (needle: string): string[] => {
    const lines = source.split(/\r?\n/);
    const out: string[] = [];
    let method = "";
    for (const line of lines) {
      const head = /^ {2}(?:private |async |static )*([A-Za-z]\w*)\s*(?:<[^>]*>)?\(/.exec(line);
      if (head?.[1] !== undefined && !["if", "for", "while", "switch", "return"].includes(head[1])) method = head[1];
      if (line.includes(needle)) out.push(method);
    }
    return out;
  };

  test("改一条已有关联的写都经 updateRemoteLink / updateRemoteLinkWhere（文件不在不当成「里面没有」）：直接 mutateRemoteConfig 的只有建关联、补意图这两处", () => {
    assert.deepEqual([...new Set(callersOf("mutateRemoteConfig("))].sort(), ["applyUnlinkIntents", "link"].sort());
    assert.ok(callersOf("updateRemoteLink(").length >= 4);
  });

  test("记着的停止共享与 remote.json 一起变：读写 remote-unlinks.json 的都在 withIntents 里，同一方法里写 remote.json 的那一笔也在里面；去掉 remote.json 里那条只有 forgetUnlinked 一处", () => {
    const heads = [...source.matchAll(/^ {2}(?:private |async |static )*([A-Za-z]\w*)\s*(?:<[^>]*>)?\(/gm)].filter((match) => !["if", "for", "while", "switch", "return"].includes(match[1] ?? ""));
    const bodies = heads.map((match, index) => ({ name: match[1] ?? "", body: source.slice(match.index, heads[index + 1]?.index ?? source.length) }));
    const intentOps = /this\.(?:readIntents|writeIntents|recordUnlinkIntent)\(/;
    const configWrites = /(?:mutateRemoteConfig|updateRemoteLink)\(/;
    const users = bodies.filter(({ name, body }) => !["readIntents", "writeIntents", "recordUnlinkIntent"].includes(name) && intentOps.test(body));
    assert.deepEqual(users.map(({ name }) => name).sort(), ["abandonLink", "applyUnlinkIntents", "dropComputer", "forgetUnlinked", "markUnlink", "unlinkWithoutRuntime"].sort(), "新的一处读写 remote-unlinks.json：放进 withIntents，并写进这张清单");
    for (const { name, body } of users) {
      const chain = body.indexOf("this.withIntents(");
      assert.ok(chain >= 0, `${name}：不在 withIntents 里`);
      assert.ok(chain < (intentOps.exec(body)?.index ?? 0), `${name}：读写意图在 withIntents 之前`);
      const write = configWrites.exec(body)?.index;
      if (write !== undefined) assert.ok(chain < write, `${name}：写 remote.json 的那一笔在 withIntents 之外`);
    }
    const record = bodies.find(({ name }) => name === "recordUnlinkIntent")?.body ?? "";
    assert.ok(!record.includes("this.withIntents("), "recordUnlinkIntent 只在链里调，自己不再进链");
    assert.deepEqual(callersOf("linkId, () => null)"), ["forgetUnlinked"], "去掉 remote.json 里的一条关联只经 forgetUnlinked");
  });

  test("要据此传、删的读一律 readRemoteConfigState；loadRemoteConfig 只给显示名字与计数", () => {
    assert.deepEqual([...new Set(callersOf("loadRemoteConfig("))].sort(), ["links", "settlePendingUnlinks"].sort());
  });

  test("运行时的暂停只在 start（按 deriveLink）与「立即同步」里改；调助手之前先查暂停", () => {
    assert.deepEqual([...new Set(callersOf(".paused = "))].sort(), ["start", "syncNow"].sort());
    for (const line of source.split(/\r?\n/).filter((each) => each.includes(".paused = ") && !each.includes("false"))) assert.match(line, /= (?:derived|fresh|rt)\.paused|derived\.paused/, line);
    const call = source.slice(source.indexOf("  private async call("), source.indexOf("  private views("));
    assert.ok((call.match(/refusePaused\(rt\)/g) ?? []).length >= 2, "ensureHelper 前后都查");
    const start = source.slice(source.indexOf("  async start("), source.indexOf("  private configProblem"));
    assert.ok((start.match(/deriveLink\(/g) ?? []).length >= 2, "新建与已有的运行时都经 deriveLink");
  });
});

describe("守卫：remote.json 读不出来时谁都写不进去", () => {
  const mainDir = fileURLToPath(new URL("../", import.meta.url));
  const sources = (readdirSync(mainDir, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".test-util.ts"))
    .map((name) => ({ name, text: readSource(join(mainDir, name)) }));

  test("写 remote.json 的只有 mutateRemoteConfig 一处，它先查坏没坏、坏了就抛，不收任何放行的选项", () => {
    const writers = sources.flatMap(({ name, text }) => (text.match(/saveRemoteConfig\(/g) ?? []).map(() => name));
    assert.deepEqual(writers.sort(), [join("remote", "config.ts"), join("remote", "config.ts")]);
    const config = sources.find(({ name }) => name === join("remote", "config.ts"))?.text ?? "";
    const body = config.slice(config.indexOf("export function mutateRemoteConfig("), config.indexOf("\n}\n", config.indexOf("export function mutateRemoteConfig(")));
    assert.match(body, /^export function mutateRemoteConfig\(filePath: string, change: \(config: RemoteConfig, read: \{ missing: boolean \}\) => RemoteConfig\): Promise<RemoteConfig> \{/);
    const refuse = body.indexOf("if (current.damaged !== null || current.unparsed > 0) throw new RemoteConfigDamaged(");
    assert.ok(refuse > 0 && refuse < body.indexOf("change(current"), "先拒，再改");
    for (const { name, text } of sources) assert.ok(!text.includes("keepStoreFileCopy") && !/deliberate/.test(text), `${name} 不留「留一份再盖」的路`);
  });

  test("加入团队、加电脑、起名、认领、起名添加：发给互联电脑之前先查 remote.json 写得进去", () => {
    const team = sources.find(({ name }) => name === join("remote", "team-service.ts"))?.text ?? "";
    const join_ = team.slice(team.indexOf("  join(draft"), team.indexOf("  private async joinInner("));
    assert.ok(join_.indexOf("this.writable()") >= 0 && join_.indexOf("this.writable()") < join_.indexOf("try {"), "join 在 try 之前拒（邀请的钥匙留着）");
    const add = team.slice(team.indexOf("  addComputer(teamId"), team.indexOf("\n  }\n", team.indexOf("  addComputer(teamId")));
    assert.ok(add.indexOf("this.writable()") >= 0 && add.indexOf("this.writable()") < add.indexOf("this.call("), "addComputer 先拒再连");
    const setup = sources.find(({ name }) => name === join("remote", "setup-service.ts"))?.text ?? "";
    for (const method of ["  async addNamed(", "  async setName(", "  async adopt("]) {
      const body = setup.slice(setup.indexOf(method), setup.indexOf("\n  }\n", setup.indexOf(method)));
      const gate = body.indexOf("await readWritableConfig(this.deps.configPath);");
      assert.ok(gate >= 0 && gate < body.indexOf("ensureHelper("), `${method.trim()} 先拒再连`);
    }
  });

  test("设置与团队里，同一个方法里先发给互联电脑、再写 remote.json 的，发之前都经 readWritableConfig、用的配置也出自那一次读（同步那一轮与 join 里头那一段除外）", () => {
    const exempt: Record<string, string> = {
      "team-service.ts syncTeam": "同步：交的是合并后的团队记录（再交一次结果一样），去掉一台的那一笔写不进，下一轮同步再去",
      "team-service.ts joinInner": "只由 join 调，join 在调它之前就拒了",
    };
    const found: string[] = [];
    for (const file of ["setup-service.ts", "team-service.ts"]) {
      const text = sources.find(({ name }) => name === join("remote", file))?.text ?? "";
      const heads = [...text.matchAll(/^ {2}(?:private |async |static )*([A-Za-z]\w*)\s*(?:<[^>]*>)?\(/gm)].filter((match) => !["if", "for", "while", "switch", "return"].includes(match[1] ?? ""));
      heads.forEach((match, index) => {
        const body = text.slice(match.index, heads[index + 1]?.index ?? text.length);
        const send = /callHelper[<(]|this\.call\(/.exec(body);
        const write = /this\.mutate\(|this\.rememberMe\(|mutateRemoteConfig\(|this\.writeConfig\(|this\.deps\.removeHost|this\.addMissingHosts\(/.exec(body);
        if (send === null || write === null) return;
        const key = `${file} ${match[1] ?? ""}`;
        found.push(key);
        if (key !== "team-service.ts syncTeam") {
          const second = /this\.config\(\)|this\.hostById\(|loadRemoteConfig\(|readRemoteConfigState\(/.exec(body);
          assert.ok(second === null || second.index > send.index, `${key}：发之前又读了一次 remote.json，内容与「写得进去」不是同一次读的`);
        }
        if (exempt[key] !== undefined) return;
        const gate = /readWritableConfig\(|this\.writable\(\)/.exec(body);
        assert.ok(gate !== null && gate.index < send.index, `${key}：先发给互联电脑、再写 remote.json，发之前没经 readWritableConfig`);
      });
    }
    assert.deepEqual(found.sort(), ["setup-service.ts addNamed", "setup-service.ts adopt", "setup-service.ts setName", "team-service.ts addComputer", "team-service.ts joinInner", "team-service.ts syncTeam"].sort(), "新的一处先发后记：经 readWritableConfig，并写进这张清单");
    const team = sources.find(({ name }) => name === join("remote", "team-service.ts"))?.text ?? "";
    assert.equal((team.match(/this\.joinInner\(/g) ?? []).length, 1, "joinInner 只由 join 调");
  });
});
