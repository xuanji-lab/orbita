import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudAgentsFound } from "../../shared/remote-setup.ts";
import { AgentsSeenStore, mergeInstalledAt, presentAgentsOf } from "./agents-seen.ts";
import { CloudSetupService } from "./setup-service.ts";
import { POSIX_ONLY, makeTestRig } from "./test-rig.ts";

describe("每种智能体装上的时刻：本机记着最早看到的", () => {
  test("这次在的取早的；更新（文件变新）不往后挪；不在的忘掉", () => {
    const present = new Set(["claude-code", "orbita"] as const);
    assert.deepEqual(mergeInstalledAt({ "claude-code": 100, codex: 50 }, { "claude-code": 900, orbita: 300 }, present), { "claude-code": 100, orbita: 300 });
    assert.deepEqual(mergeInstalledAt({}, {}, present), {});
    assert.deepEqual(mergeInstalledAt({ orbita: 10 }, {}, present), { orbita: 10 });
  });

  test("在哪几种：Claude Code 看路径或份数，三个工具看 tools / 份数，Orbita 看这一份或旧版", () => {
    const agents: CloudAgentsFound = { tools: ["kimi"], runner: false, runnerOther: true, copies: { codex: ["/c"] } };
    assert.deepEqual([...presentAgentsOf(agents, null)].sort(), ["codex", "kimi", "orbita"]);
    assert.deepEqual([...presentAgentsOf({ tools: [], runner: false }, "/usr/bin/claude")], ["claude-code"]);
  });

  test("存进文件：重启后照样是最早的那个；移除那台就忘掉", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-agents-seen-"));
    try {
      const path = join(dir, "remote-agents-seen.json");
      const first = new AgentsSeenStore(path);
      assert.deepEqual(await first.seen("c1", { tools: ["codex"], runner: true, installedAt: { codex: 200, orbita: 400 } }, null), { codex: 200, orbita: 400 });
      const restarted = new AgentsSeenStore(path);
      assert.deepEqual(await restarted.seen("c1", { tools: ["codex"], runner: true, installedAt: { codex: 999, orbita: 999 } }, null), { codex: 200, orbita: 400 });
      await restarted.forget("c1");
      assert.deepEqual(await new AgentsSeenStore(path).seen("c1", { tools: ["codex"], runner: false, installedAt: { codex: 999 } }, null), { codex: 999 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("探一台已加的互联电脑：带回来的 installedAt 是记着的最早那个，Codex 更新以后不往后挪", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      const codex = join(rig.home, ".local", "bin", "codex");
      await mkdir(join(rig.home, ".local", "bin"), { recursive: true });
      await writeFile(codex, "#!/bin/sh\n");
      await chmod(codex, 0o755);
      await utimes(codex, 1_000, 1_000);
      const configPath = join(rig.root, "remote.json");
      await writeFile(configPath, JSON.stringify({ hosts: [{ id: "c1", name: "box", ssh: "local" }], links: [] }));
      const setup = new CloudSetupService({ configPath, exec: rig.exec, requestSidebarSync: () => undefined, agentsSeenPath: join(rig.root, "seen.json") });
      const first = await setup.probe({ id: "c1" });
      assert.ok(first.reachable, JSON.stringify(first));
      assert.equal(first.agents?.installedAt?.codex, 1_000_000);
      await utimes(codex, 5_000, 5_000);
      const later = await setup.probe({ id: "c1" });
      assert.ok(later.reachable);
      assert.equal(later.agents?.installedAt?.codex, 1_000_000);
    } finally {
      await rig.cleanup();
    }
  });
});
