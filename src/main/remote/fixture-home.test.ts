import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { RemoteChatFixture, RemoteSetupFixture, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：新建的文件夹、发话后的在跑都记在模块里

test("fixture 选工作区文件夹：顶是家目录、带回 home；家目录外面被拒成一句话；新建文件夹落在当前这一层、同名已有回 exists", () => {
  const setup = new RemoteSetupFixture("full", null);
  const top = setup.listDirs({ computerId: "gpubox", path: null, purpose: "workspace" });
  assert.ok(top.ok);
  assert.equal(top.home, top.path);
  const outside = setup.listDirs({ computerId: "gpubox", path: "/home/shared", purpose: "workspace" });
  assert.equal(outside.ok ? "ok" : outside.failure, "outside-home");
  const attach = setup.listDirs({ computerId: "gpubox", path: "/home/shared", purpose: "attach" });
  assert.ok(attach.ok && attach.dirs.some((entry) => entry.name === "datasets"), "附加文件夹照旧能到家目录外面");
  const older = setup.listDirs({ computerId: "gpubox", path: "/home/shared" });
  assert.ok(older.ok, "不给 purpose（老客户端）按附加列");

  const dir = `${top.path}/新实验`;
  assert.deepEqual(setup.addWorkspace({ computerId: "gpubox", dir, name: "新实验", create: true }), { ok: true });
  const after = setup.listDirs({ computerId: "gpubox", path: null, purpose: "workspace" });
  assert.ok(after.ok && after.dirs.some((entry) => entry.name === "新实验" && entry.registered));
  assert.ok(remoteFixture("full", Date.now()).workspaces.some((w) => w.dir === dir && w.name === "新实验"));
  const again = setup.addWorkspace({ computerId: "gpubox", dir, name: "新实验", create: true });
  assert.equal(again.ok ? "ok" : again.failure, "exists");
  const refused = setup.addWorkspace({ computerId: "gpubox", dir: "/home/shared/外面", name: "外面", create: true });
  assert.equal(refused.ok ? "ok" : refused.failure, "outside-home");
});

test("fixture 发话：被接住就推一份快照，我那一行是在跑", () => {
  const snapshots: RemoteSnapshot[] = [];
  const chat = new RemoteChatFixture("full", (snapshot) => snapshots.push(snapshot));
  const workspace = remoteFixture("full", Date.now()).workspaces.find((w) =>
    w.sessions.some((s) => s.origin === undefined && s.author?.id === w.me && s.state !== "running"),
  );
  const mine = workspace?.sessions.find((s) => s.origin === undefined && s.author?.id === workspace.me && s.state !== "running");
  assert.ok(workspace !== undefined && mine !== undefined);
  const sent = chat.send({ host: mine.host, dir: mine.dir, sessionId: mine.id, isNew: false, text: "再跑一轮" });
  assert.ok(sent.started, JSON.stringify(sent));
  const pushed = snapshots.at(-1)?.workspaces.flatMap((w) => w.sessions).find((s) => s.id === mine.id);
  assert.equal(pushed?.state, "running");
});
