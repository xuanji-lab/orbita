/**
 * ORBITA_REMOTE_FIXTURE=full 下的命令行智能体（B6）：不连 ssh，每一种情形都有一台
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { cliAgentsOf, type AgentModelsResult, type AgentUpdateEntry, type AgentVersions } from "../../shared/remote-cli-agents.ts";
import { CliAgentsFixture } from "./cli-agents-fixture.ts";
import { RemoteSetupFixture } from "./fixture.ts";
import { waitFor } from "./test-rig.ts";

function fixtureRig() {
  const setup = new RemoteSetupFixture("full", "full");
  const pushes = { versions: [] as AgentVersions[], update: [] as AgentUpdateEntry[], models: [] as AgentModelsResult[] };
  const fixture = new CliAgentsFixture(async (id) => setup.probe({ id }), {
    versions: (versions) => pushes.versions.push(versions),
    update: (entry) => pushes.update.push(entry),
    models: (models) => pushes.models.push(models),
  });
  const views = (id: string) => {
    const probe = setup.probe({ id });
    assert.ok(probe.reachable);
    return cliAgentsOf(probe);
  };
  return { setup, pushes, fixture, views };
}

describe("合成数据：谁登录的、装了几份", () => {
  test("gpubox 由同伴登录（有记录）；labbox 登录的人不知道是谁；lab-pc 有两份 Claude Code", () => {
    const { views } = fixtureRig();
    assert.equal(views("gpubox")[0]?.by?.name, "Sam Lee");
    assert.equal(views("labbox")[0]?.signedIn, true);
    assert.equal(views("labbox")[0]?.by, null);
    assert.equal(views("lab-pc")[0]?.copies.length, 2);
    assert.equal(views("lab-pc")[0]?.copies[0]?.inUse, true);
    assert.equal(views("gpubox")[0]?.copies.length, 1);
  });
});

describe("合成数据：更新", () => {
  test("gpubox → updated、labbox → current、lab-pc → failed、nuc → busy；Kimi → manual；没装的 → not-installed；连不上的 → unreachable", async () => {
    const { fixture, pushes } = fixtureRig();
    const final = async (computerId: string) => {
      const started = await fixture.update({ computerId, agent: "claude-code" });
      if (!started.ok) return started.reason;
      assert.equal(started.state.state, "running");
      await waitFor(async () => pushes.update.some((entry) => entry.computerId === computerId && entry.state.state !== "running"), 10_000, computerId);
      return fixture.updateStates().find((entry) => entry.computerId === computerId)?.state.state;
    };
    const results = await Promise.all(["gpubox", "labbox", "lab-pc", "nuc", "gpu-lab", "studio"].map(final));
    assert.deepEqual(results, ["updated", "current", "failed", "busy", "unreachable", "not-installed"]);
    const kimi = await fixture.update({ computerId: "gpubox", agent: "kimi" });
    assert.deepEqual(kimi.ok ? null : kimi.reason, "manual");
    const expired = await fixture.update({ computerId: "mac-mini", agent: "claude-code" });
    assert.deepEqual(expired.ok ? null : expired.reason, "manual", "登录过期的 mac-mini");
    fixture.updateSeen({ computerId: "gpubox", agent: "claude-code" });
    assert.ok(!fixture.updateStates().some((entry) => entry.computerId === "gpubox"));
  });
});

describe("合成数据：模型表与版本", () => {
  test("gpubox 是智能体自己报的；labbox 是备用表；lab-pc 先回备用表，两秒后推来智能体的", async () => {
    const { fixture, pushes } = fixtureRig();
    assert.equal((await fixture.models({ computerId: "gpubox", agent: "claude-code" })).source, "agent");
    assert.equal((await fixture.models({ computerId: "labbox", agent: "claude-code" })).source, "fallback");
    const asked = Date.now();
    const slow = await fixture.models({ computerId: "lab-pc", agent: "claude-code" });
    assert.deepEqual([slow.source, slow.refreshing], ["fallback", true]);
    await waitFor(async () => pushes.models.length === 1, 5_000, "两秒后推");
    assert.ok(Date.now() - asked >= 1_900);
    assert.equal(pushes.models[0]?.source, "agent");
    assert.equal((await fixture.models({ computerId: "lab-pc", agent: "claude-code" })).source, "agent");
  });

  test("版本先回空、稍后推；lab-pc 两份 Claude Code 各有版本", async () => {
    const { fixture, pushes } = fixtureRig();
    assert.deepEqual(await fixture.versions({ computerId: "lab-pc" }), { computerId: "lab-pc", versions: [], refreshing: true });
    await waitFor(async () => pushes.versions.length === 1, 5_000, "推");
    const claude = pushes.versions[0]?.versions.filter((version) => version.agent === "claude-code").map((version) => version.version);
    assert.deepEqual(claude, ["2.1.5", "1.0.88"]);
  });
});
