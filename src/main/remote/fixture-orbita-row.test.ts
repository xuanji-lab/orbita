/**
 * ORBITA_REMOTE_FIXTURE=full 下电脑卡「智能体」页的 Orbita 那一行：在、正在放、没放成、没有，各有一台
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureStandingInstalls, RemoteChatFixture, RemoteSetupFixture } from "./fixture.ts";

test("gpubox 放过（还带着各种装上的先后）；studio 正在传；lab-pc 没放成；nuc 没有", () => {
  const setup = new RemoteSetupFixture("full", "full");
  const probe = (id: string) => {
    const found = setup.probe({ id });
    assert.ok(found.reachable);
    return found.agents;
  };
  assert.equal(probe("gpubox")?.runner, true);
  const at = probe("gpubox")?.installedAt ?? {};
  assert.ok((at["claude-code"] ?? Infinity) < (at.orbita ?? 0) && (at.orbita ?? Infinity) < (at.codex ?? 0));
  assert.equal(probe("nuc")?.runner, false);
  assert.equal(probe("studio")?.runner, false);
  assert.equal(probe("lab-pc")?.runner, false);
  const standing = new Map(fixtureStandingInstalls().map((entry) => [entry.host, entry.state.phase]));
  assert.equal(standing.get("studio"), "uploading");
  assert.equal(standing.get("lab-pc"), "failed");
  assert.equal(standing.has("nuc"), false);
});

test("在那台上按过「重试」：不再摆着，照真的走", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const chat = new RemoteChatFixture("full");
  void chat.prepareRunner("lab-pc", () => undefined);
  assert.equal(fixtureStandingInstalls().some((entry) => entry.host === "lab-pc"), false);
});

test("名字带 putbreaks 的那台（加电脑的流程里装 Orbita）：每次都在上传途中断，回没放成", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const chat = new RemoteChatFixture("full");
  for (const round of [1, 2]) {
    const phases: string[] = [];
    let result: Awaited<ReturnType<RemoteChatFixture["prepareRunner"]>> | null = null;
    void chat.prepareRunner("noclaude-putbreaks", (state) => phases.push(state.phase)).then((done) => {
      result = done;
    });
    for (let step = 0; step < 200 && result === null; step += 1) {
      t.mock.timers.tick(1_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal((result as { ok: boolean } | null)?.ok, false, `第 ${String(round)} 次`);
    assert.deepEqual(phases.slice(0, 2), ["preparing", "local"]);
    assert.ok(phases.includes("uploading"));
    assert.equal(phases.at(-1), "failed");
  }
});
