/**
 * 互联电脑上的 workspaces.json 坏了：真的助手 list 失败（不回「没有工作区」），应用这一轮当这台没同步上——
 * 上一份名单留着（不标连不上，点名那份文件），本机的上次同步记录与会话缓存不按空名单清，失败原因说的是那个文件读不出。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteWorkspace } from "../../shared/remote-sessions.ts";
import type { RemoteConfig } from "./config.ts";
import { LastSyncStore } from "./last-sync.ts";
import { RemoteService } from "./service.ts";
import { ViewCache, type ViewCacheKey } from "./view-cache.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";

const ME = { id: testPersonId("a"), name: "Alex" };

class SpyLastSync extends LastSyncStore {
  readonly saved: (readonly RemoteWorkspace[])[] = [];
  override save(hostId: string, syncedAt: number, workspaces: readonly RemoteWorkspace[]): Promise<void> {
    this.saved.push(workspaces);
    return super.save(hostId, syncedAt, workspaces);
  }
}

class SpyViewCache extends ViewCache {
  readonly pruned: (readonly { dir: string }[])[] = [];
  override pruneHost(hostId: string, listing: readonly { dir: string; capped: boolean; keys: readonly ViewCacheKey[] }[]): Promise<number> {
    this.pruned.push(listing);
    return super.pruneHost(hostId, listing);
  }
}

const rigs: TestRig[] = [];
const dirs: string[] = [];
after(async () => {
  for (const rig of rigs) await rig.cleanup();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe("workspaces.json 读不出：应用留着上一份名单、不清本机记录", { skip: POSIX_ONLY }, () => {
  test("先正常同步一次；名单文件坏了再同步：工作区还在（不说连不上、点名 workspaces.json），上次同步记录与缓存没被空名单覆盖，原因说读不出", async () => {
    const rig = await makeTestRig();
    rigs.push(rig);
    const local = await mkdtemp(join(tmpdir(), "orbita-list-unreadable-"));
    dirs.push(local);
    const workDir = join(rig.home, "proj");
    await mkdir(workDir, { recursive: true });
    await nameOnRig(rig, ME.id, ME.name);
    await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "proj", identityId: ME.id });
    const config: RemoteConfig = { hosts: [{ id: "cloud-1", name: "box", ssh: "local", claudeConfigDir: null, claudePath: null, me: ME }], links: [] };
    const lastSync = new SpyLastSync({ dir: join(local, "last-sync") });
    const viewCache = new SpyViewCache({ dir: join(local, "view-cache") });
    const service = new RemoteService({
      configPath: join(local, "remote.json"),
      exec: rig.exec,
      loadConfig: async () => config,
      lastSync,
      viewCache,
    });
    try {
      const first = await service.sync();
      assert.equal(first?.workspaces.length, 1);
      assert.equal(first?.workspaces[0]?.connection.status, "online");
      const savedBefore = lastSync.saved.length;
      const prunedBefore = viewCache.pruned.length;

      await writeFile(join(rig.home, ".orbita-shared", "workspaces.json"), '{"workspaces": [{"id": "ws-');
      const second = await service.sync();
      assert.equal(second?.workspaces.length, 1, "the last list is kept");
      assert.equal(second?.workspaces[0]?.dir, workDir);
      assert.equal(second?.workspaces[0]?.connection.status, "online");
      assert.deepEqual(second?.workspaces[0]?.recordsUnreadable, ["~/.orbita-shared/workspaces.json"]);
      assert.equal(lastSync.saved.length, savedBefore, "the stored last sync is not overwritten");
      assert.equal(viewCache.pruned.length, prunedBefore, "the view cache is not pruned against an empty list");
      const failure = service.hostFailures.get("box");
      assert.ok(failure !== undefined && failure.detail.includes("workspaces.json"), JSON.stringify(failure));
      const stored = await lastSync.load("cloud-1", "box");
      assert.equal(stored?.workspaces.length, 1);
    } finally {
      service.stop();
    }
  });
});
