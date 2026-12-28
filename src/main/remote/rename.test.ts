/**
 * 设置里给互联电脑改了名：改名前开着的会话、草稿、交接都还按旧名字指它，照样能用。
 * 快照还没换成新名字（刚改、还没同步）与已经换了两种情况都走一遍。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentCloudRef, type RemoteSnapshot, type RemoteWorkspace } from "../../shared/remote-sessions.ts";
import { RemoteChatService } from "./chat-service.ts";
import { findRemoteHost, parseRemoteConfig, renamedOf, serializeRemoteConfig, withRename, FORMER_NAMES_KEEP, type RemoteConfig, type RemoteHostConfig } from "./config.ts";
import { HandoffStore } from "../handoff/store.ts";
import { NO_NOTES } from "./notes.ts";
import { applyReadOthers, type CloudSessionsReader } from "./read-others.ts";
import { CloudSetupService } from "./setup-service.ts";
import { syncRemote } from "./source.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, installFakeClaude, makeTestRig, nameOnRig, testPersonId } from "./test-rig.ts";

const ME_ID = testPersonId("a");
const SID = "aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa";
const OLD = "old-box";
const NEW = "lab";

const host = (extra: Partial<RemoteHostConfig> = {}): RemoteHostConfig => ({ id: "c1", name: NEW, ssh: "local", claudeConfigDir: null, claudePath: null, me: null, ...extra });

describe("remote.json 记着改名前的名字", () => {
  test("读写来回不丢；坏的、与现在同名的、重复的丢掉；最多记几个", () => {
    const parsed = parseRemoteConfig(
      { hosts: [{ id: "c1", name: NEW, ssh: "local", formerNames: [OLD, NEW, "", 7, OLD, "older"] }] },
      () => undefined,
    );
    assert.deepEqual(parsed.hosts[0]?.formerNames, [OLD, "older"]);
    assert.deepEqual(parseRemoteConfig(JSON.parse(serializeRemoteConfig(parsed)) as unknown, () => undefined).hosts[0]?.formerNames, [OLD, "older"]);
    const many = parseRemoteConfig({ hosts: [{ id: "c1", name: NEW, ssh: "local", formerNames: Array.from({ length: 20 }, (_, i) => `n${String(i)}`) }] }, () => undefined);
    assert.equal(many.hosts[0]?.formerNames?.length, FORMER_NAMES_KEEP);
    assert.equal(many.hosts[0]?.formerNames?.at(-1), "n19");
    assert.equal(parseRemoteConfig({ hosts: [{ id: "c1", name: NEW, ssh: "local", formerNames: "x" }] }, () => undefined).hosts[0]?.formerNames, undefined);
  });

  test("改名：旧名字进足迹；改回去时那个名字从足迹里拿掉；别的电脑起了旧名字时它赢", () => {
    const once = withRename({ hosts: [host({ name: OLD })], links: [] }, "c1", NEW);
    assert.equal(once.hosts[0]?.name, NEW);
    assert.deepEqual(once.hosts[0]?.formerNames, [OLD]);
    assert.deepEqual(renamedOf(once), { [OLD]: NEW });
    const back = withRename(once, "c1", OLD);
    assert.deepEqual(back.hosts[0]?.formerNames, [NEW]);
    const config: RemoteConfig = { hosts: [host({ formerNames: [OLD] }), { ...host(), id: "c2", name: OLD }], links: [] };
    assert.equal(findRemoteHost(config, OLD)?.id, "c2");
    assert.equal(renamedOf(config), undefined);
    assert.equal(findRemoteHost(config, NEW)?.id, "c1");
    assert.equal(findRemoteHost(config, "c1")?.id, "c1");
    assert.equal(findRemoteHost({ hosts: [host({ formerNames: [OLD] })], links: [] }, OLD)?.id, "c1");
  });
});

describe("设置页改名", () => {
  test("改名记下旧名字、通知本机改交接；只改地址不算改名；新加一台用了旧名字就从足迹里拿掉", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rename-setup-"));
    try {
      const renamed: string[] = [];
      const setup = new CloudSetupService({
        configPath: join(dir, "remote.json"),
        exec: () => Promise.resolve({ code: 1, stdout: "", stderr: "", timedOut: false, spawnError: null }),
        requestSidebarSync: () => undefined,
        onComputerRenamed: (id, from, to) => renamed.push(`${id} ${from} → ${to}`),
      });
      const added = await setup.add({ name: OLD, ssh: "dev@box.example", claudeConfigDir: null });
      const id = added.computers[0]?.id ?? "";
      await setup.update({ id, name: NEW, ssh: "dev@box.example", claudeConfigDir: null });
      await setup.update({ id, name: NEW, ssh: "dev@other.example", claudeConfigDir: null });
      assert.deepEqual(renamed, [`${id} ${OLD} → ${NEW}`]);
      assert.notEqual(await setup.probeByName(OLD), null, "交接挑引擎时按旧名字也探得到这台");
      assert.equal(await setup.probeByName("nobody"), null);
      const stored = parseRemoteConfig(JSON.parse(await readFile(join(dir, "remote.json"), "utf8")) as unknown, () => undefined);
      assert.deepEqual(stored.hosts[0]?.formerNames, [OLD]);
      await setup.add({ name: OLD, ssh: "dev@third.example", claudeConfigDir: null });
      const after = parseRemoteConfig(JSON.parse(await readFile(join(dir, "remote.json"), "utf8")) as unknown, () => undefined);
      assert.equal(after.hosts[0]?.formerNames, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** 一台扮演的电脑，配置里已经改成 NEW、记着 OLD；快照两种：还是旧名字的，与换成新名字的 */
async function renamedRig(options: { trail?: boolean } = {}) {
  const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "30" });
  const workDir = join(rig.home, "proj");
  await mkdir(workDir, { recursive: true });
  await nameOnRig(rig, ME_ID, "Alex");
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
  const claudePath = await installFakeClaude(rig, join(rig.root, "record.txt"));
  const config: RemoteConfig = {
    hosts: [host({ id: "local", claudePath, me: { id: ME_ID, name: "Alex" }, ...(options.trail === false ? {} : { formerNames: [OLD] }) })],
    links: [],
  };
  const workspace = (name: string): RemoteWorkspace => ({
    id: "ws-000000000001",
    host: name,
    dir: workDir,
    name: "ddpm",
    me: ME_ID,
    connection: { status: "online", syncedAt: 1 },
    sessions: [{ host: name, dir: workDir, id: SID, title: "t", author: { id: ME_ID, name: "Alex" }, state: "idle", lastActiveAt: 1 }],
    notes: NO_NOTES,
  });
  const snapshots = {
    stale: { workspaces: [workspace(OLD)] } satisfies RemoteSnapshot,
    fresh: { workspaces: [workspace(NEW)], renamed: { [OLD]: NEW } } satisfies RemoteSnapshot,
  };
  let snapshot: RemoteSnapshot = snapshots.stale;
  const chat = new RemoteChatService({ exec: rig.exec, loadConfig: () => Promise.resolve(config), getSnapshot: () => snapshot, requestSidebarSync: () => undefined, intervalMs: 30 });
  const useSnapshot = (which: keyof typeof snapshots): void => {
    snapshot = snapshots[which];
  };
  const appendLines = async (): Promise<void> => {
    const dir = join(rig.home, ".claude", "projects", "-proj");
    await mkdir(dir, { recursive: true });
    const cwd = await realpath(workDir);
    const line = (uuid: string, parentUuid: string | null, message: Record<string, unknown>): string =>
      JSON.stringify({ uuid, parentUuid, timestamp: new Date(1_800_000_000_000).toISOString(), cwd, type: message["role"], message });
    await writeFile(join(dir, `${SID}.jsonl`), `${line("u0", null, { role: "user", content: "帮我看看" })}\n${line("u1", "u0", { id: "m1", role: "assistant", model: "m", content: [{ type: "text", text: "看了" }] })}\n`);
  };
  return { rig, chat, workDir, useSnapshot, appendLines };
}

describe("改名之后，改名前开着的照样能用", { skip: POSIX_ONLY }, () => {
  for (const which of ["stale", "fresh"] as const) {
    test(`从改名前的草稿发出去（快照${which === "stale" ? "还没换名字" : "已经换了名字"}）`, async () => {
      const r = await renamedRig();
      try {
        r.useSnapshot(which);
        const sent = await r.chat.send({ host: OLD, dir: r.workDir, sessionId: "cccccccc-2222-4222-8222-cccccccccccc", isNew: true, text: "你好" });
        assert.ok(sent.started, JSON.stringify(sent));
        const stopped = await r.chat.stop({ host: OLD, dir: r.workDir, sessionId: "cccccccc-2222-4222-8222-cccccccccccc", turnId: sent.turnId });
        assert.equal(stopped.stopped, true);
      } finally {
        await r.rig.cleanup();
      }
    });

    test(`接着改名前开着的会话：读得出、续得上（快照${which === "stale" ? "还没换名字" : "已经换了名字"}）`, async () => {
      const r = await renamedRig();
      try {
        r.useSnapshot(which);
        await r.appendLines();
        for (const name of [OLD, NEW]) {
          const read = await r.chat.read({ host: name, dir: r.workDir, sessionId: SID });
          assert.ok(read.ok, `${name}: ${JSON.stringify(read)}`);
          assert.equal(read.records.length, 2);
        }
        const opened = "dddddddd-2222-4222-8222-dddddddddddd";
        const first = await r.chat.send({ host: OLD, dir: r.workDir, sessionId: opened, isNew: true, text: "改名前开的" });
        assert.ok(first.started, JSON.stringify(first));
        await r.chat.stop({ host: OLD, dir: r.workDir, sessionId: opened, turnId: first.turnId });
        const again = await r.chat.send({ host: OLD, dir: r.workDir, sessionId: opened, isNew: false, text: "改名后接着说" });
        assert.ok(again.started, JSON.stringify(again));
        await r.chat.stop({ host: NEW, dir: r.workDir, sessionId: opened, turnId: again.turnId });
      } finally {
        await r.rig.cleanup();
      }
    });
  }

  test("没有足迹（例如旧版应用写回过配置）：旧名字认不出，照旧是连不上", async () => {
    const r = await renamedRig({ trail: false });
    try {
      r.useSnapshot("fresh");
      const sent = await r.chat.send({ host: OLD, dir: r.workDir, sessionId: SID, isNew: false, text: "再看" });
      assert.equal(sent.started, false);
      if (!sent.started && "failure" in sent) assert.equal(sent.failure, "offline");
    } finally {
      await r.rig.cleanup();
    }
  });
});

describe("改名之后，快照已换成新名字时按旧名字找这条会话", () => {
  const OTHER_ID = testPersonId("b");
  const run = async (author: string, agent: boolean): Promise<{ result: Awaited<ReturnType<RemoteChatService["send"]>>; calls: number }> => {
    let calls = 0;
    const config: RemoteConfig = { hosts: [host({ formerNames: [OLD], me: { id: ME_ID, name: "Alex" } })], links: [] };
    const snapshot: RemoteSnapshot = {
      renamed: { [OLD]: NEW },
      workspaces: [
        {
          id: "ws-000000000001",
          host: NEW,
          dir: "/w",
          name: "w",
          me: ME_ID,
          connection: { status: "online", syncedAt: 1 },
          sessions: [{ host: NEW, dir: "/w", id: SID, title: "t", author: { id: author, name: "x" }, state: "idle", lastActiveAt: 1 }],
          notes: NO_NOTES,
        },
      ],
    };
    const chat = new RemoteChatService({
      exec: () => {
        calls += 1;
        return Promise.resolve({ code: 1, stdout: "", stderr: "no", timedOut: false, spawnError: null });
      },
      loadConfig: () => Promise.resolve(config),
      getSnapshot: () => snapshot,
      requestSidebarSync: () => undefined,
      resolveLoginDir: () => Promise.resolve({ ok: true, claudeConfigDir: null }),
    });
    const result = await chat.send({
      host: OLD,
      dir: "/w",
      sessionId: SID,
      isNew: false,
      text: "接着说",
      ...(agent ? { agent: { providerId: "north", modelId: "north-a", thinkingLevel: "off" as const } } : {}),
    });
    return { result, calls };
  };

  test("用我的服务接着改名前开的一条 Claude Code 会话：认出是 Claude Code 跑的，说引擎不对，不去那台电脑", async () => {
    const { result, calls } = await run(ME_ID, true);
    assert.equal(!result.started && "failure" in result ? result.failure : null, "engine");
    assert.equal(calls, 0);
  });

  test("改名前打开的队友的会话：认出不是我的，只读，不去那台电脑", async () => {
    const { result, calls } = await run(OTHER_ID, false);
    assert.equal(!result.started && "failure" in result ? result.failure : null, "read-only");
    assert.equal(calls, 0);
  });

  test("cloud: 引用里一个旧名字是另一个的前缀（到 / 为止）：按长的那个换", () => {
    const renamed = { lab: "first", "lab/gpu": "second" };
    assert.equal(currentCloudRef(renamed, `cloud:lab/gpu/ws-1/${SID}`), `cloud:second/ws-1/${SID}`);
    assert.equal(currentCloudRef(renamed, `cloud:lab/ws-1/${SID}`), `cloud:first/ws-1/${SID}`);
  });
});

describe("改名之后，连不上的那台在侧栏里还在", () => {
  test("上一份快照里还是旧名字：留着，换成新名字", async () => {
    const previous: RemoteSnapshot = {
      workspaces: [
        {
          id: "ws-1",
          host: OLD,
          dir: "/w",
          name: "w",
          me: null,
          connection: { status: "online", syncedAt: 5 },
          sessions: [{ host: OLD, dir: "/w", id: SID, title: "t", author: null, state: "idle", lastActiveAt: 1 }],
          notes: NO_NOTES,
        },
      ],
    };
    const config: RemoteConfig = { hosts: [host({ ssh: "nowhere", formerNames: [OLD] })], links: [] };
    const next = await syncRemote(() => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host nowhere: Connection timed out", timedOut: false, spawnError: null }), {
      config,
      now: 10,
      previous,
    });
    assert.equal(next.workspaces.length, 1);
    assert.equal(next.workspaces[0]?.host, NEW);
    assert.equal(next.workspaces[0]?.sessions[0]?.host, NEW);
    assert.equal(next.workspaces[0]?.connection.status, "offline");
  });
});

describe("改名之后，交接与 read_others 的旧引用", () => {
  test("交接记录里的旧名字改成新名字，只改这一台的；用的哪家服务跟着留下", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rename-handoff-"));
    try {
      const store = new HandoffStore(join(dir, "handoffs.json"));
      const base = { title: "t", dir: "/w", workspaceName: "w", sessionId: SID, createdAt: 1, turnId: "0123456789ab", state: "running" as const, checkedAt: null, unreachableSince: null };
      await store.update(() => [
        { ...base, id: "h1", parentId: "p1", host: OLD, agent: { choice: { providerId: "kimi", modelId: "kimi-chat", thinkingLevel: "low" }, providerName: "Kimi" } },
        { ...base, id: "h2", parentId: "p2", host: "elsewhere" },
      ]);
      assert.deepEqual(await store.renameHost(OLD, NEW), ["p1"]);
      const records = await new HandoffStore(join(dir, "handoffs.json")).list();
      assert.deepEqual(records.map((record) => record.host), [NEW, "elsewhere"]);
      assert.deepEqual(records[0]?.agent, { choice: { providerId: "kimi", modelId: "kimi-chat", thinkingLevel: "low" }, providerName: "Kimi" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("会话里早先拿到的 cloud: 引用还带着旧名字：照样读得到", async () => {
    const workspace: RemoteWorkspace = {
      id: "ws-1",
      host: NEW,
      dir: "/w",
      name: "w",
      me: ME_ID,
      connection: { status: "online", syncedAt: 1 },
      sessions: [{ host: NEW, dir: "/w", id: SID, title: "队友的", author: { id: testPersonId("b"), name: "Sam" }, state: "idle", lastActiveAt: 1 }],
      notes: NO_NOTES,
    };
    const reader: CloudSessionsReader = {
      available: () => Promise.resolve(true),
      listing: () => Promise.resolve({ workspaces: [workspace], hosts: [NEW], failures: new Map(), fixture: false, renamed: { [OLD]: NEW } }),
      read: (ref) => {
        assert.equal(ref.host, NEW);
        return Promise.resolve({ ok: true, records: [], authors: [], reset: true, cursor: "0", turn: null });
      },
    };
    const outcome = await applyReadOthers(reader, { type: "readOthersRequest", requestId: "r", session: `cloud:${OLD}/ws-1/${SID}` } as Parameters<typeof applyReadOthers>[1]);
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
  });
});
