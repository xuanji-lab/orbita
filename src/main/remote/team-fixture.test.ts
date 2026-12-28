import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { pendingRemovals, teamPowers, workspacesByTeam } from "../../shared/remote-team.ts";
import { FIXTURE_TEAM_ONE, FIXTURE_TEAM_TWO, TeamFixture } from "./team-fixture.ts";

const COMPUTERS = [
  { id: "gpubox", name: "gpubox", ssh: "dev@100.64.0.10" },
  { id: "labbox", name: "labbox", ssh: "dev@labbox" },
  { id: "studio", name: "studio", ssh: "dev@studio" },
];

describe("fixture 的团队", () => {
  test("两个团队都在 labbox 上、是两个账号，成员不一样，我在两个里；还有一台升级前的", () => {
    const teams = new TeamFixture(COMPUTERS).list().teams;
    const one = teams.find((t) => t.id === FIXTURE_TEAM_ONE);
    const two = teams.find((t) => t.id === FIXTURE_TEAM_TWO);
    assert.ok(one !== undefined && two !== undefined);
    assert.deepEqual(one.computers.map((c) => c.name), ["gpubox", "labbox"]);
    assert.deepEqual(two.computers.map((c) => [c.name, c.account]), [["labbox", "orbita-night"]]);
    assert.notEqual(one.computers[1]?.account, two.computers[0]?.account);
    assert.notEqual(one.me, two.me);
    assert.equal(one.members.some((m) => two.members.some((n) => n.id === m.id)), false);
    assert.equal(one.computers[1]?.contact.state, "offline");
    assert.deepEqual(pendingRemovals(one).map((p) => [p.name, p.computers.map((c) => c.name)]), [["Kai", ["labbox"]]]);
    assert.deepEqual(teamPowers(two), { mayInvite: false, mayManage: false });
    assert.equal(teams.find((t) => t.name === "studio")?.provisional, true);
  });

  test("移除时连不上的那台记成没删干净；同步后 provisional 成了真的团队", () => {
    const fixture = new TeamFixture(COMPUTERS);
    const removed = fixture.removeMember(FIXTURE_TEAM_ONE, fixture.list().teams.find((t) => t.id === FIXTURE_TEAM_ONE)?.members.find((m) => m.name === "jordan")?.id ?? "");
    assert.equal(removed.ok && removed.pending.length, 1);
    assert.deepEqual(removed.ok && removed.noKey, ["pc-0f0f0f0f0001"]);
    const synced = fixture.sync();
    assert.equal(synced.ok && synced.teams.teams.some((t) => t.provisional === true), false);
  });

  test("侧栏按团队分组：labbox 的工作区进 Orbit Lab", () => {
    const fixture = new TeamFixture(COMPUTERS);
    const ws = { id: "ws-1", host: "labbox", dir: "/w", name: "w", me: null, connection: { status: "online" as const, syncedAt: 1 }, sessions: [], notes: { items: [], truncated: false, people: [] } };
    const groups = workspacesByTeam(fixture.list(), COMPUTERS, [ws]);
    assert.equal(groups.find((g) => g.workspaces.length > 0)?.team?.name, "Orbit Lab");
  });
});
