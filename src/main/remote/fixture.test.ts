import { test } from "node:test";
import assert from "node:assert/strict";
import type { CloudLinkView } from "../../shared/remote-setup.ts";
import { remoteFixture, RemoteSetupFixture } from "./fixture.ts";
import { sleep } from "./test-rig.ts";

const LOCAL_A = "0a0a0a0a-0000-4000-8000-000000000001";
const LOCAL_B = "0b0b0b0b-0000-4000-8000-000000000002";

test("fixture 的共享只演状态：同步中 → 已同步；「游戏开发」演传不上去，此时停止共享 = 记着等连上；labbox 没起名 → no-name；目标被移除 → target-missing", async () => {
  const pushed: CloudLinkView[][] = [];
  const fixture = new RemoteSetupFixture("full", null, (views) => pushed.push(views));
  const workspaces = remoteFixture("full", Date.now()).workspaces;
  const byName = (name: string) => workspaces.find((w) => w.name === name);
  const generative = byName("生成模型");
  const game = byName("游戏开发");
  const orbita = byName("orbita");
  assert.ok(generative !== undefined && game !== undefined && orbita !== undefined);
  const unnamed = fixture.link({ localWorkspaceId: LOCAL_A, computerId: "labbox", cloudWorkspaceId: orbita.id });
  assert.equal(unnamed.ok ? "ok" : unnamed.failure, "no-name");
  assert.deepEqual(fixture.link({ localWorkspaceId: LOCAL_A, computerId: "gpubox", cloudWorkspaceId: generative.id }), { ok: true });
  assert.deepEqual(fixture.link({ localWorkspaceId: LOCAL_B, computerId: "gpubox", cloudWorkspaceId: game.id }), { ok: true });
  assert.deepEqual(fixture.links().map((view) => view.state), ["syncing", "syncing"]);
  await sleep(1400);
  assert.deepEqual(fixture.links().map((view) => view.state), ["synced", "failing"]);
  assert.deepEqual(fixture.unlink({ localWorkspaceId: LOCAL_B }), { ok: true, deleted: false });
  assert.equal(fixture.links()[1]?.state, "pending-unlink");
  fixture.removeWorkspace({ host: generative.host, dir: generative.dir });
  assert.equal(fixture.links()[0]?.state, "target-missing");
  assert.deepEqual(fixture.unlink({ localWorkspaceId: LOCAL_A }), { ok: true, deleted: true });
  assert.ok(pushed.length >= 5);
  const dir = "/home/shared/fixture-rejects";
  assert.deepEqual(fixture.addWorkspace({ computerId: "gpubox", dir, name: "拒收演示" }), { ok: true });
  try {
    const added = remoteFixture("full", Date.now()).workspaces.find((w) => w.dir === dir);
    assert.ok(added !== undefined);
    assert.deepEqual(fixture.link({ localWorkspaceId: LOCAL_A, computerId: "gpubox", cloudWorkspaceId: added.id }), { ok: true });
    await sleep(1400);
    assert.deepEqual(
      fixture.links().map((view) => [view.state, view.rejectedSessions]),
      [
        ["pending-unlink", 0],
        ["synced", 1],
      ],
    );
  } finally {
    fixture.removeWorkspace({ host: "gpubox", dir });
  }
});

test("full 场景的会话保留天数：一台默认 30 天（要提示）、一台调长过（不提示）、一台读不懂", () => {
  const fixture = new RemoteSetupFixture("full", null);
  const days = fixture.get().computers.map((computer) => {
    const probe = fixture.probe({ id: computer.id });
    return [computer.name, probe.reachable ? (probe.retention?.days ?? null) : null];
  });
  assert.deepEqual(
    days.filter(([, d]) => d !== null),
    [
      ["gpubox", 3650],
      ["labbox", "default"],
      ["mac-mini", 14],
      ["render-box", "unknown"],
    ],
  );
});

test("fixture 的共享关联带 linkId（聊天放进共享工作区时记的就是它）；停止共享再共享换一个", () => {
  const fixture = new RemoteSetupFixture("full", null, () => undefined);
  const game = remoteFixture("full", Date.now()).workspaces.find((w) => w.name === "游戏开发");
  assert.ok(game !== undefined);
  assert.deepEqual(fixture.link({ localWorkspaceId: "local-chat-a", computerId: "gpubox", cloudWorkspaceId: game.id }), { ok: true });
  const first = fixture.links()[0]?.linkId ?? "";
  assert.match(first, /^lk-[0-9a-f]{16}$/);
  assert.deepEqual(fixture.unlink({ localWorkspaceId: "local-chat-a" }), { ok: true, deleted: true });
  assert.deepEqual(fixture.link({ localWorkspaceId: "local-chat-a", computerId: "gpubox", cloudWorkspaceId: game.id }), { ok: true });
  assert.notEqual(fixture.links()[0]?.linkId, first);
});
