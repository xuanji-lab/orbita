import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HandoffStore, type HandoffRecord } from "./store.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-handoff-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const record = (id: string, patch: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id,
  parentId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  title: "跑消融实验",
  host: "gpubox",
  dir: "/srv/shared/paper",
  workspaceName: "论文",
  sessionId: "11111111-2222-4333-8444-555555555555",
  createdAt: 10,
  turnId: "turn-1",
  state: "running",
  checkedAt: 10,
  unreachableSince: null,
  ...patch,
});

describe("HandoffStore", () => {
  it("落盘、换一个实例（重启）读回同样的内容", async () => {
    const path = join(dir, "handoffs.json");
    const store = new HandoffStore(path);
    const message = { id: "m1", from: "child" as const, author: "model" as const, kind: "done" as const, text: "好了", delivery: "followUp" as const, createdAt: 20 };
    await store.update(() => [record("h1"), record("h2", { state: "done", finalText: "好了", report: { message, consumed: false } })]);
    const again = new HandoffStore(path);
    const list = await again.list();
    assert.deepEqual(list.map((entry) => entry.id), ["h1", "h2"]);
    assert.equal(list[1]?.report?.message.id, "m1");
    assert.equal(list[1]?.report?.consumed, false);
    const file = JSON.parse(await readFile(path, "utf8")) as { version: number };
    assert.equal(file.version, 1);
  });

  it("坏的记录整条跳过，好的照读；整份读不出来当空，不抛", async () => {
    const path = join(dir, "handoffs.json");
    await writeFile(path, JSON.stringify({ version: 1, handoffs: [record("ok"), { id: "bad", state: "flying" }, null, record("also-ok", { failure: { code: "auth", detail: "x" } })] }));
    const list = await new HandoffStore(path).list();
    assert.deepEqual(list.map((entry) => entry.id), ["ok", "also-ok"]);
    assert.equal(list[1]?.failure?.code, "auth");
    await writeFile(path, "{not json");
    assert.deepEqual(await new HandoffStore(path).list(), []);
  });

  it("并发的改动串行：两次 patch 都留下", async () => {
    const store = new HandoffStore(join(dir, "handoffs.json"));
    await store.update(() => [record("h1"), record("h2")]);
    await Promise.all([
      store.patch("h1", (current) => ({ ...current, state: "done" })),
      store.patch("h2", (current) => ({ ...current, state: "failed" })),
    ]);
    const list = await new HandoffStore(join(dir, "handoffs.json")).list();
    assert.deepEqual(list.map((entry) => entry.state), ["done", "failed"]);
  });

  it("用的哪家服务只认 id、型号、思考档与显示名：多带的键（哪怕叫 apiKey）读回来没有、写回去也没有；形状不对整个当 Claude Code", async () => {
    const path = join(dir, "handoffs.json");
    const choice = { providerId: "deepseek", modelId: "deepseek-chat", thinkingLevel: "medium", apiKey: "sk-should-not-survive" };
    await writeFile(
      path,
      JSON.stringify({ version: 1, handoffs: [{ ...record("h1"), agent: { choice, providerName: "DeepSeek", extra: 1 } }, { ...record("h2"), agent: { choice: { providerId: "x" }, providerName: "X" } }] }),
    );
    const store = new HandoffStore(path);
    const [own, broken] = await store.list();
    assert.deepEqual(own?.agent, { choice: { providerId: "deepseek", modelId: "deepseek-chat", thinkingLevel: "medium" }, providerName: "DeepSeek" });
    assert.equal(broken?.agent, undefined);
    await store.update((list) => list);
    const raw = await readFile(path, "utf8");
    assert.ok(!raw.includes("apiKey") && !raw.includes("sk-should-not-survive"), raw);
  });
});
