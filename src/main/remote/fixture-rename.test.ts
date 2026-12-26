import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureHandoffCloud } from "../handoff/cloud.ts";
import { RemoteChatFixture, RemoteSetupFixture, remoteFixture } from "./fixture.ts";

// 单独一个文件（单独一个进程）：改名记在模块里

test("fixture 里在设置改了电脑名：快照用新名字、带 renamed；对话、交接、探测新旧名字都认；名册还是那份", () => {
  const setup = new RemoteSetupFixture("full", "full");
  const before = setup.get().computers.find((c) => c.name === "gpubox");
  assert.ok(before !== undefined);
  const row = remoteFixture("full", Date.now())
    .workspaces.find((w) => w.host === "gpubox" && w.me !== null)
    ?.sessions.find((s) => s.author !== null);
  assert.ok(row !== undefined);
  assert.equal(remoteFixture("full", Date.now()).renamed, undefined);

  setup.update({ id: before.id, name: "gpu-2", ssh: before.ssh, claudeConfigDir: before.claudeConfigDir });

  const after = remoteFixture("full", Date.now());
  assert.deepEqual(after.renamed, { gpubox: "gpu-2" });
  assert.ok(after.workspaces.every((w) => w.host !== "gpubox" && w.sessions.every((s) => s.host !== "gpubox")));
  assert.ok(after.workspaces.some((w) => w.host === "gpu-2" && w.sessions.some((s) => s.id === row.id && s.host === "gpu-2")));
  const renamed = setup.get().computers.find((c) => c.id === before.id);
  assert.equal(renamed?.name, "gpu-2");
  assert.deepEqual(renamed?.me, before.me);

  const chat = new RemoteChatFixture("full");
  for (const host of ["gpubox", "gpu-2"]) {
    const read = chat.read({ host, dir: row.dir, sessionId: row.id }, undefined);
    assert.ok(read.ok, host);
    assert.equal(chat.knowsWorkspace({ host, dir: row.dir }), true);
    assert.notEqual(setup.probeByName(host), null);
  }
  const sent = chat.send({ host: "gpu-2", dir: row.dir, sessionId: "0f0f0f0f-0000-4000-8000-000000000001", isNew: true, text: "改名后新开的" });
  assert.equal(sent.started, true, JSON.stringify(sent));
});

test("fixture 的交接：工作区用新名字；智能体给的旧名字换成新名字", async () => {
  const setup = new RemoteSetupFixture("full", "full");
  const box = setup.get().computers.find((c) => c.name === "labbox");
  assert.ok(box !== undefined);
  setup.update({ id: box.id, name: "lab-2", ssh: box.ssh, claudeConfigDir: box.claudeConfigDir });
  const cloud = fixtureHandoffCloud("full", new RemoteChatFixture("full"));
  const workspaces = (await cloud.workspaces()) ?? [];
  assert.ok(workspaces.some((w) => w.host === "lab-2"));
  assert.ok(workspaces.every((w) => w.host !== "labbox"));
  assert.equal(await cloud.currentHost("labbox"), "lab-2");
  assert.equal(await cloud.currentHost("lab-2"), "lab-2");
});
