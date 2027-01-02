/**
 * 互联电脑上 Orbita 的一份记录在却读不出来：助手回 unreadable 或 unreadable-file，两个码同一个意思（helper-client.ts 的 unreadableRecordOf），
 * 主人那一行说是哪一份（相对 ~/.orbita-shared）、副本原样留着；修好之后照常。真的助手，本地 shell 扮 ssh。
 */
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { readSource } from "../../shared/source-text.test-util.ts";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import type { SessionMeta } from "../../shared/session.ts";
import { SessionStore } from "../session/store.ts";
import { loadRemoteConfig } from "./config.ts";
import { HelperCallError, unreadableRecordOf } from "./helper-client.ts";
import { MirrorService } from "./mirror.ts";
import { sessionEditFailure } from "./session-edit.ts";
import { POSIX_ONLY, makeTestRig, waitFor, type TestRig } from "./test-rig.ts";

type MirrorTuning = NonNullable<ConstructorParameters<typeof MirrorService>[0]["tuning"]>;

const ME = "aa".repeat(16);
const CLOUD_WS = "ws-0123456789ab";
const HOST = "cloud-1";
const WS_SHARED = "0a0a0a0a-0000-4000-8000-000000000001";
const S1 = "11111111-1111-4111-8111-111111111111";

const FAST: Partial<MirrorTuning> = { debounceMs: 20, maxDelayMs: 60, heartbeatMs: 600_000, backoffMs: [80, 160, 320], reconcileMs: 3_600_000, slowRetryMs: 300 };

describe("unreadable 与 unreadable-file 同一个意思，只在一处认", () => {
  const message = (name: string): string => `~/.orbita-shared/${name} exists but could not be read; it was left as it is`;

  test("两个码都认成那边的一份记录读不出来，说得出是哪份", () => {
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", message("notes.jsonl"))), { file: "notes.jsonl", shown: "~/.orbita-shared/notes.jsonl" });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable", message("parked-comments.json"))), { file: "parked-comments.json", shown: "~/.orbita-shared/parked-comments.json" });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", message("agent/11111111-1111-4111-8111-111111111111/subs.json"))), {
      file: "agent/11111111-1111-4111-8111-111111111111/subs.json",
      shown: "~/.orbita-shared/agent/11111111-1111-4111-8111-111111111111/subs.json",
    });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable", "~/.orbita-shared/mirrors/lk-0123456789abcdef could not be read; it was left as it is")), {
      file: "mirrors/lk-0123456789abcdef",
      shown: "~/.orbita-shared/mirrors/lk-0123456789abcdef",
    });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", message("agent/"))), { file: "agent/", shown: "~/.orbita-shared/agent/" });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", "~/.claude/projects exists but could not be read; it was left as it is")), { file: null, shown: "~/.claude/projects" });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", `~/.claude/projects/-srv-ws/${S1}.jsonl exists but could not be read; it was left as it is`)), {
      file: null,
      shown: `~/.claude/projects/-srv-ws/${S1}.jsonl`,
    });
  });

  test("说不出是哪份（老助手的原话）、路径里有 .. 或别的字：只认码，不点名", () => {
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable", "link unreadable")), { file: null, shown: null });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", message("../.ssh/id_ed25519"))), { file: null, shown: null });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", "~/.orbita-shared/a\u202eb exists but could not be read")), { file: null, shown: null });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", "~/.claude/../.ssh/id exists but could not be read")), { file: null, shown: null });
    assert.deepEqual(unreadableRecordOf(new HelperCallError("unreadable-file", "~/.claude/a\u202eb exists but could not be read")), { file: null, shown: null });
    assert.equal(unreadableRecordOf(new HelperCallError("helper", message("notes.jsonl"))), null);
    assert.equal(unreadableRecordOf(new Error(message("notes.jsonl"))), null);
  });

  test("删掉互联会话：两个码都回 unreadable，带着文件", () => {
    for (const code of ["unreadable", "unreadable-file"]) {
      const failure = sessionEditFailure(new HelperCallError(code, message("agent/11111111-1111-4111-8111-111111111111/subs.json")));
      assert.equal(failure.failure, "unreadable", code);
      assert.equal(failure.file, "~/.orbita-shared/agent/11111111-1111-4111-8111-111111111111/subs.json", code);
    }
    assert.equal(sessionEditFailure(new HelperCallError("unreadable-file", "something else")).file, undefined);
  });

  test("守卫：src/main 里别处不按这两个码比较（新的一处得经 unreadableRecordOf）", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const found: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test-util.ts") && entry.name !== "helper.ts") {
          if (/(?:\.code|\bcode)\s*[!=]==?\s*"unreadable(?:-file)?"|case\s+"unreadable-file"/.test(readSource(path))) found.push(relative(root, path).split("\\").join("/"));
        }
      }
    };
    return walk(root).then(() => {
      // setup-service 的 attachFailure：那里的 unreadable 是「附加的文件夹那个账号读不了」，不是 Orbita 的记录
      assert.deepEqual(found.sort(), ["remote/setup-service.ts"]);
    });
  });
});

describe("那边的记录读不出来时主人那一行（A-R4-02、B-11）", { skip: POSIX_ONLY }, () => {
  let rig: TestRig;
  let configPath = "";
  let store: SessionStore;
  let mirror: MirrorService;
  let views: CloudLinkView[] = [];
  let linkId = "";
  const shared = (): string => join(rig.home, ".orbita-shared");

  function meta(id: string): SessionMeta {
    return {
      id,
      title: "会话",
      titleSource: "derived",
      stats: null,
      cwd: "/repo/game",
      providerId: "zai",
      modelId: "glm-5.3",
      thinkingLevel: "medium",
      createdAt: 1000,
      updatedAt: 1000,
      workspaceId: WS_SHARED,
      piSessionFile: null,
      pinned: false,
      archived: false,
      recentQueries: [],
    };
  }
  const item: TranscriptItem = { id: "u1", role: "user", content: [{ type: "text", text: "写的这条" }], timestamp: 2001 };

  beforeEach(async () => {
    rig = await makeTestRig();
    await mkdir(shared(), { recursive: true });
    await writeFile(join(shared(), "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
    await writeFile(join(shared(), "workspaces.json"), JSON.stringify({ workspaces: [{ id: CLOUD_WS, dir: "/srv/game", name: "game", createdBy: { id: ME }, createdAt: 1 }] }));
    configPath = join(rig.root, "config", "remote.json");
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ hosts: [{ id: HOST, name: "Lab box", ssh: "dev@example.com", me: { id: ME, name: "Alex Lin" } }] }));
    store = new SessionStore(join(rig.root, "local", "sessions"));
    await store.ensureSession(meta(S1));
    await store.record(S1, item);
    views = [];
    mirror = new MirrorService({
      configPath,
      sessions: store,
      writer: store,
      hasLocalWorkspace: async (id) => id === WS_SHARED,
      clientVersion: "0.0.0-test",
      exec: rig.exec,
      onChange: (next) => (views = next),
      takeBack: async () => new Set<string>(),
      tuning: FAST,
    });
    await mirror.start();
    assert.deepEqual(await mirror.link({ localWorkspaceId: WS_SHARED, computerId: HOST, cloudWorkspaceId: CLOUD_WS }), { ok: true });
    linkId = (await loadRemoteConfig(configPath))?.links[0]?.linkId ?? "";
    await waitFor(async () => views[0]?.state === "synced", 8000, "synced");
  });

  afterEach(async () => {
    try {
      await mirror.stop();
    } finally {
      await rig.cleanup();
    }
  });

  const damagedFile = (view: CloudLinkView | undefined): string | null => (view?.failure?.reason === "damaged" ? (view.failure.file ?? "") : null);

  test("link.json 读不出来（mirror-state 回 unreadable-file）：那一行说是这份、副本原样留着；再试一次同样；修好后照常同步", async () => {
    const file = join(shared(), "mirrors", linkId, "link.json");
    const good = await readFile(file, "utf8");
    await rm(file);
    await mkdir(file);
    const failed = mock.method(console, "error", () => undefined);
    try {
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      assert.equal(views[0]?.state, "failing");
      assert.equal(damagedFile(views[0]), `mirrors/${linkId}/link.json`);
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      assert.equal(damagedFile(views[0]), `mirrors/${linkId}/link.json`, "第二次：同样");
      await rm(file, { recursive: true });
      await writeFile(file, good);
      await mirror.syncNow({ localWorkspaceId: WS_SHARED });
      assert.equal(views[0]?.state, "synced");
      assert.equal(views[0]?.failure, null);
    } finally {
      failed.mock.restore();
    }
  });

  test("停止共享时 notes.jsonl 读不出来（comment-collect 回 unreadable-file）：回还没删，那一行点名 notes.jsonl；慢重试同样；修好后删掉", async () => {
    const notes = join(shared(), "notes.jsonl");
    await mkdir(notes);
    const failed = mock.method(console, "error", () => undefined);
    try {
      assert.deepEqual(await mirror.unlink({ localWorkspaceId: WS_SHARED }), { ok: true, deleted: false });
      assert.equal(views[0]?.state, "pending-unlink");
      assert.equal(damagedFile(views[0]), "notes.jsonl");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(damagedFile(views[0]), "notes.jsonl", "慢重试之后：同样");
      assert.ok((await readdir(join(shared(), "mirrors"))).includes(linkId), "副本留着");
      await rename(notes, `${notes}.away`);
      await rm(`${notes}.away`, { recursive: true });
      await waitFor(async () => !(await readdir(join(shared(), "mirrors"))).includes(linkId), 8000, "deleted after the repair");
      await waitFor(async () => views.length === 0, 8000, "the line goes away");
    } finally {
      failed.mock.restore();
    }
  });
});
