/**
 * ORBITA_REMOTE_FIXTURE=full 下电脑卡「智能体」页的 Orbita 那一行：在、正在放、没放成、没有，各有一台
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureStandingInstalls, RemoteChatFixture, RemoteSetupFixture } from "./fixture.ts";

test("gpubox 放过（还带着各种装上的先后）；render-box 正在传；lab-pc 没放成；nuc 没有", () => {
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
  assert.equal(probe("render-box")?.runner, false);
  assert.equal(probe("lab-pc")?.runner, false);
  const standing = new Map(fixtureStandingInstalls().map((entry) => [entry.host, entry.state.phase]));
  assert.equal(standing.get("render-box"), "uploading");
  assert.equal(standing.get("lab-pc"), "failed");
  assert.equal(standing.has("nuc"), false);
});

test("在那台上按过「重试」：不再摆着，照真的走", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const chat = new RemoteChatFixture("full");
  void chat.prepareRunner("lab-pc", () => undefined);
  assert.equal(fixtureStandingInstalls().some((entry) => entry.host === "lab-pc"), false);
});
