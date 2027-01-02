import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NoteAnchor, RemoteNote } from "../shared/remote-notes.ts";
import type { CloudPendingAddition } from "../shared/remote-setup.ts";
import { KeptCommentStore } from "./comments/kept-store.ts";
import { LocalCommentStore } from "./comments/local-store.ts";
import { HandoffStore } from "./handoff/store.ts";
import { loadRemoteConfig, mutateRemoteConfig, onRemoteConfigWritten, readRemoteConfigView, RemoteConfigDamaged } from "./remote/config.ts";
import { PendingAdditionsStore } from "./remote/pending-additions.ts";
import { CloudSetupService } from "./remote/setup-service.ts";
import { TeamStore } from "./remote/team-store.ts";
import { DANGLING_LINK } from "./fs-errors.ts";
import { readStoreFile } from "./store-file.ts";

const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ANCHOR: NoteAnchor = { turn: 1, role: "assistant", text: "eta 调到 0.2 时 FID 反而涨了 0.4", before: "", after: "" };
const NOTE: RemoteNote = {
  id: "n".repeat(16),
  from: { id: "b".repeat(32), name: "Sam" },
  to: "everyone",
  text: "这里再跑一组",
  at: 10,
  about: SESSION,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: true,
  anchor: ANCHOR,
};
const PENDING: CloudPendingAddition = { ssh: "dev@gpubox", name: "gpubox", fingerprints: [], verified: null };
const REMOTE_GOOD = { hosts: [{ id: "h-gpubox", name: "gpubox", ssh: "dev@gpubox" }] };

/** 「读不出来」靠 chmod 造：Windows 上 chmod 不拦读写，root 下也不拦 */
const DENY_READ: string | false =
  process.platform === "win32" ? "Windows 上 chmod 造不出读不了的文件" : process.getuid?.() === 0 ? "root 下 chmod 拦不住读" : false;

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-store-file-"));
  try {
    await run(dir);
  } finally {
    await chmod(dir, 0o700).catch(() => undefined);
    for (const name of await readdir(dir).catch(() => [])) await chmod(join(dir, name), 0o600).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

async function damagedCopies(dir: string, name: string): Promise<string[]> {
  return (await readdir(dir)).filter((entry) => entry.startsWith(`${name}.damaged-`)).sort();
}

/** 原件在、读不出来：操作失败，原件一个字节都没变 */
async function deniedFile(dir: string, name: string, text: string): Promise<{ path: string; unchanged: () => Promise<void> }> {
  const path = join(dir, name);
  await writeFile(path, text, "utf8");
  await chmod(path, 0o000);
  return {
    path,
    unchanged: async () => {
      await chmod(path, 0o600);
      assert.equal(await readFile(path, "utf8"), text);
      assert.deepEqual(await damagedCopies(dir, name), []);
    },
  };
}

describe("readStoreFile：没有、读不出来、坏了是三件事", () => {
  test("没有 = missing；好的 JSON 对象原样回", async () => {
    await withDir(async (dir) => {
      assert.deepEqual(await readStoreFile(join(dir, "a.json")), { state: "missing" });
      await writeFile(join(dir, "a.json"), '{"x":1}', "utf8");
      assert.deepEqual(await readStoreFile(join(dir, "a.json")), { state: "ok", value: { x: 1 }, text: '{"x":1}' });
    });
  });

  test("读不出来（权限、是个目录）抛错，旁边什么都不留", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "a.json", '{"x":1}');
      await assert.rejects(readStoreFile(denied.path), { code: "EACCES" });
      await denied.unchanged();
      await mkdir(join(dir, "b.json"));
      await assert.rejects(readStoreFile(join(dir, "b.json")), { code: "EISDIR" });
    });
  });

  test("坏了：原样留一份，名字带时刻与内容哈希；同样的坏内容再读只留一份、只说一次；换一种坏法再留一份", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "a.json");
      const bad = Buffer.from([0x7b, 0x20, 0xff, 0xfe, 0x22]);
      await writeFile(path, bad);
      const logs: string[] = [];
      let clock = Date.UTC(2026, 11, 28, 10, 15, 30);
      const options = { log: (message: string) => logs.push(message), now: () => clock };
      const first = await readStoreFile(path, options);
      assert.equal(first.state, "damaged");
      const copies = await damagedCopies(dir, "a.json");
      assert.equal(copies.length, 1);
      assert.match(copies[0] ?? "", /^a\.json\.damaged-20261228T101530Z-[0-9a-f]{12}$/);
      assert.deepEqual(await readFile(join(dir, copies[0] ?? "")), bad);
      assert.equal(first.state === "damaged" ? first.keptAs : "", join(dir, copies[0] ?? ""));
      clock += 5_000;
      await readStoreFile(path, options);
      assert.deepEqual(await damagedCopies(dir, "a.json"), copies);
      assert.equal(logs.length, 1);
      await writeFile(path, "[1, 2]", "utf8");
      clock += 60_000;
      assert.equal((await readStoreFile(path, options)).state, "damaged");
      assert.equal((await damagedCopies(dir, "a.json")).length, 2);
      assert.equal(logs.length, 2);
    });
  });

  test("留不下那一份（目录不可写）就抛错，不当空", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const path = join(dir, "a.json");
      await writeFile(path, "{ 写了一半", "utf8");
      await chmod(dir, 0o500);
      await assert.rejects(readStoreFile(path, { log: () => undefined }));
      await chmod(dir, 0o700);
      assert.equal(await readFile(path, "utf8"), "{ 写了一半");
    });
  });
});

describe("每份本机账：读不出来不写，坏了留原件再当空", () => {
  test("只有我看得到的评论", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const original = `${JSON.stringify({ version: 1, items: [{ id: "00000000000000aa", sessionId: SESSION, by: null, text: "原来那条", at: 5, anchor: ANCHOR, state: "open", doneAt: null }] })}\n`;
      const denied = await deniedFile(dir, "local-comments.json", original);
      const store = new LocalCommentStore(denied.path);
      await assert.rejects(store.post({ sessionId: SESSION, text: "新的一条", anchor: ANCHOR }));
      await denied.unchanged();
      assert.equal((await store.list(SESSION)).length, 1);
    });
  });

  test("只有我看得到的评论：坏了留原件，新写的照常写", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "local-comments.json");
      await writeFile(path, "{ 坏的", "utf8");
      const store = new LocalCommentStore(path);
      assert.deepEqual(await store.post({ sessionId: SESSION, text: "新的一条", anchor: ANCHOR }), { ok: true });
      const copies = await damagedCopies(dir, "local-comments.json");
      assert.equal(copies.length, 1);
      assert.equal(await readFile(join(dir, copies[0] ?? ""), "utf8"), "{ 坏的");
    });
  });

  test("经引用会话抄下来的评论", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "kept-comments.json", `${JSON.stringify({ version: 1, entries: [], marked: { x: "done" } })}\n`);
      const store = new KeptCommentStore(denied.path);
      await assert.rejects(store.parked({ computerId: "h1", cloudWorkspaceId: "ws-0123456789ab", linkId: "lk-0123456789abcdef", owner: "a".repeat(32) }, [NOTE]));
      await denied.unchanged();
    });
  });

  test("经引用会话抄下来的评论：这一次读不出来不记住，下一次照常读", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "kept-comments.json", `${JSON.stringify({ version: 1, entries: [], marked: {} })}\n`);
      const store = new KeptCommentStore(denied.path);
      await assert.rejects(store.list(SESSION));
      await chmod(denied.path, 0o600);
      await store.parked({ computerId: "h1", cloudWorkspaceId: "ws-0123456789ab", linkId: "lk-0123456789abcdef", owner: "a".repeat(32) }, [NOTE]);
      assert.equal((await store.list(SESSION)).length, 1);
    });
  });

  test("团队缓存", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "remote-teams.json", '{"v":1,"teams":[]}\n');
      const store = new TeamStore(denied.path);
      await assert.rejects(store.read());
      await assert.rejects(store.mutate((file) => ({ store: file, result: null })));
      await denied.unchanged();
    });
  });

  test("团队缓存：坏了留原件", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote-teams.json");
      await writeFile(path, "not json", "utf8");
      assert.deepEqual(await new TeamStore(path).read(), { teams: [] });
      assert.equal((await damagedCopies(dir, "remote-teams.json")).length, 1);
    });
  });

  test("还没加完的互联电脑：读不出来不写，也不补种", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "remote-pending.json", `${JSON.stringify({ pending: [PENDING] })}\n`);
      const store = new PendingAdditionsStore(denied.path);
      await assert.rejects(store.list());
      await assert.rejects(store.save({ ...PENDING, ssh: "dev@labbox" }));
      await assert.rejects(store.forget(PENDING.ssh));
      await denied.unchanged();
      const hidden = join(dir, "hidden");
      await mkdir(hidden);
      await chmod(hidden, 0o000);
      await assert.rejects(new PendingAdditionsStore(join(hidden, "remote-pending.json")).seedIfAbsent([PENDING]));
      await chmod(hidden, 0o700);
      assert.deepEqual(await readdir(hidden), []);
    });
  });

  test("还没加完的互联电脑：坏了留原件", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote-pending.json");
      await writeFile(path, "{", "utf8");
      const store = new PendingAdditionsStore(path);
      assert.deepEqual(await store.save(PENDING), [PENDING]);
      assert.equal((await damagedCopies(dir, "remote-pending.json")).length, 1);
    });
  });

  test("交接账：读不出来不写；坏了留原件", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "handoffs.json", '{"version":1,"handoffs":[]}\n');
      await assert.rejects(new HandoffStore(denied.path).update((list) => list));
      await denied.unchanged();
      const path = join(dir, "handoffs-2.json");
      await writeFile(path, '{"version":1,"handoffs":[', "utf8");
      assert.deepEqual(await new HandoffStore(path).list(), []);
      assert.equal((await damagedCopies(dir, "handoffs-2.json")).length, 1);
    });
  });
});

describe("remote.json 读不出来：谁都不写，用户亲手加电脑也一样", () => {
  test("坏了：读出空配置、原件留着；mutate 拒写，原文件不变", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      await writeFile(path, '{"hosts": [{"id": "h-gpubox", 写坏', "utf8");
      assert.deepEqual(await loadRemoteConfig(path, () => undefined), { hosts: [], links: [] });
      await assert.rejects(mutateRemoteConfig(path, (config) => ({ ...config, links: [] })), /does not parse/);
      assert.equal(await readFile(path, "utf8"), '{"hosts": [{"id": "h-gpubox", 写坏');
      const copies = await damagedCopies(dir, "remote.json");
      assert.equal(copies.length, 1);
      assert.equal(await readFile(join(dir, copies[0] ?? ""), "utf8"), '{"hosts": [{"id": "h-gpubox", 写坏');
    });
  });

  test("拒写的那一次不通知写后的听众；移走之后写的那一次通知", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      await writeFile(path, "{ 坏的", "utf8");
      let written = 0;
      const off = onRemoteConfigWritten(path, () => {
        written += 1;
      });
      try {
        await assert.rejects(mutateRemoteConfig(path, (config) => config), /does not parse/);
        assert.equal(written, 0);
        await rm(path);
        await mutateRemoteConfig(path, (config) => config);
        assert.equal(written, 1);
      } finally {
        off();
      }
    });
  });

  test("不是 JSON 对象（[]）同样算坏", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      await writeFile(path, "[]", "utf8");
      await assert.rejects(mutateRemoteConfig(path, (config) => config), /does not parse/);
      assert.equal(await readFile(path, "utf8"), "[]");
    });
  });

  test("用户在设置里加一台：拒写，原件一个字节不动；移走它之后照新装加得进去", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      await writeFile(path, "{ 坏的", "utf8");
      const setup = new CloudSetupService({
        configPath: path,
        exec: () => Promise.reject(new Error("no ssh in this test")),
        requestSidebarSync: () => undefined,
      });
      const refused = await setup.add({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null });
      assert.deepEqual(refused, { configUnreadable: true, computers: [] }, "refused with the unreadable flag, not thrown");
      assert.equal(await readFile(path, "utf8"), "{ 坏的");
      await rm(path);
      const settings = await setup.add({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null });
      assert.deepEqual(
        settings.computers.map((computer) => computer.name),
        ["gpubox"],
      );
    });
  });

  test("起名再加的那一台：发给互联电脑之前就拒了（一次 ssh 都没有），原件不动", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      await writeFile(path, "{ 坏的", "utf8");
      let sent = 0;
      const setup = new CloudSetupService({
        configPath: path,
        exec: () => {
          sent += 1;
          return Promise.reject(new Error("no ssh in this test"));
        },
        requestSidebarSync: () => undefined,
      });
      const refused = await setup.addNamed({ draft: { name: "本地", ssh: "local", claudeConfigDir: null }, identity: { name: "Alex" } });
      assert.ok(!refused.ok && refused.failure === "config-damaged" && /does not parse/.test(refused.detail), JSON.stringify(refused));
      assert.equal(sent, 0);
      assert.equal(await readFile(path, "utf8"), "{ 坏的");
    });
  });

  test("界面还留着的「删掉一台」不算亲手改坏的那份：拒写", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      await writeFile(path, "{ 坏的", "utf8");
      const setup = new CloudSetupService({ configPath: path, exec: () => Promise.reject(new Error("no ssh in this test")), requestSidebarSync: () => undefined });
      assert.deepEqual(await setup.remove("h-gpubox"), { configUnreadable: true, computers: [] }, "refused with the unreadable flag, not thrown");
      assert.equal(await readFile(path, "utf8"), "{ 坏的");
    });
  });

  test("读不出来（权限）：读与写都失败，不当空", { skip: DENY_READ }, async () => {
    await withDir(async (dir) => {
      const denied = await deniedFile(dir, "remote.json", `${JSON.stringify(REMOTE_GOOD)}\n`);
      await assert.rejects(loadRemoteConfig(denied.path));
      await assert.rejects(mutateRemoteConfig(denied.path, () => ({ hosts: [], links: [] })));
      await denied.unchanged();
    });
  });

  test("5 秒一轮重读：同样的坏内容、同样的坏条目只警告一次；内容变了再说", async () => {
    await withDir(async (dir) => {
      const path = join(dir, "remote.json");
      const warns: string[] = [];
      const warn = (message: string): void => {
        warns.push(message);
      };
      await writeFile(path, "{ 坏的", "utf8");
      for (let tick = 0; tick < 5; tick += 1) await loadRemoteConfig(path, warn);
      assert.equal(warns.length, 1);
      await writeFile(path, "{ 坏得不一样", "utf8");
      for (let tick = 0; tick < 5; tick += 1) await loadRemoteConfig(path, warn);
      assert.equal(warns.length, 2);
      await writeFile(path, JSON.stringify({ hosts: [{ id: "bad id!" }] }), "utf8");
      for (let tick = 0; tick < 5; tick += 1) await loadRemoteConfig(path, warn);
      assert.equal(warns.length, 3);
      await writeFile(path, JSON.stringify({ hosts: [{ id: "bad id?" }] }), "utf8");
      await loadRemoteConfig(path, warn);
      assert.equal(warns.length, 4);
    });
  });
});

/** 做不出软链（Windows 没开开发者模式）就跳过这一格：回 false */
async function danglingAt(path: string, target: string): Promise<boolean> {
  try {
    await symlink(target, path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") return false;
    throw error;
  }
}

describe("悬空软链不是「没有」", () => {
  test("读：在却读不出来（EDANGLING），不当成空的；位置上什么都没有才是 missing", async (t) => {
    await withDir(async (dir) => {
      const path = join(dir, "remote-teams.json");
      if (!(await danglingAt(path, join(dir, "gone.json")))) return t.skip("this system does not let a test make a symlink");
      await assert.rejects(readStoreFile(path), (error: unknown) => error instanceof Error && "code" in error && error.code === DANGLING_LINK);
      assert.deepEqual(await readStoreFile(join(dir, "never-written.json")), { state: "missing" });
      assert.deepEqual(await readStoreFile(join(dir, "no-such-folder", "x.json")), { state: "missing" });
    });
  });

  test("remote.json 与团队账是一条悬空软链：读的一侧说读不出来，写的一侧不写、软链原样留着；指向的文件出现了就接着读", async (t) => {
    await withDir(async (dir) => {
      const configPath = join(dir, "remote.json");
      const teamsPath = join(dir, "remote-teams.json");
      const target = join(dir, "elsewhere.json");
      if (!(await danglingAt(configPath, target))) return t.skip("this system does not let a test make a symlink");
      await symlink(join(dir, "teams-elsewhere.json"), teamsPath);
      assert.deepEqual(await readRemoteConfigView(configPath, () => undefined), { config: { hosts: [], links: [] }, unreadable: true });
      await assert.rejects(loadRemoteConfig(configPath, () => undefined), RemoteConfigDamaged);
      await assert.rejects(mutateRemoteConfig(configPath, (config) => config), RemoteConfigDamaged);
      await assert.rejects(new TeamStore(teamsPath).mutate((file) => ({ store: file, result: null })));
      for (const [link, to] of [
        [configPath, target],
        [teamsPath, join(dir, "teams-elsewhere.json")],
      ] as const) {
        assert.ok((await lstat(link)).isSymbolicLink(), `${link} is still the link`);
        assert.equal(await readlink(link), to);
      }
      await writeFile(target, '{"hosts":[],"links":[]}\n');
      assert.deepEqual(await readRemoteConfigView(configPath, () => undefined), { config: { hosts: [], links: [] }, unreadable: false });
    });
  });
});
