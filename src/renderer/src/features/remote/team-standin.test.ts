import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudComputer, CloudMember } from "../../../../shared/remote-setup.ts";
import { isTeamComputerId, isTeamId, teamPowers } from "../../../../shared/remote-team.ts";
import { computerAttached, joinedTeams, memberRemoved, migratedTeamOf, reconciledTeams, roleSet, standInTeams, withContacts } from "./team-standin.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);

function person(id: string, name: string, manager: boolean, mayInvite = false): CloudMember {
  return { id, name, manager, mayInvite, hasKey: true };
}

function local(id: string, people: CloudMember[] = [person(ME, "Me", true), person(SAM, "Sam", false, true)]): CloudComputer {
  return { id, name: id, ssh: `dev@${id}`, claudeConfigDir: null, me: { id: ME, name: "Me" }, roster: { people, seenAt: 7, os: "linux" } };
}

describe("升级前的互联电脑成了只有它一台的团队", () => {
  it("名字取电脑名，成员、角色、我都是本机记着的那份；先是 provisional", () => {
    const team = migratedTeamOf(local("gpubox"));
    strictEqual(team.name, "gpubox");
    strictEqual(team.provisional, true);
    strictEqual(team.me, ME);
    deepStrictEqual(team.members.map((m) => [m.name, m.role]), [["Me", "manager"], ["Sam", "inviter"]]);
    deepStrictEqual(team.computers.map((c) => c.localId), ["gpubox"]);
    ok(isTeamComputerId(team.computers[0]?.id));
    deepStrictEqual(teamPowers(team), { mayInvite: false, mayManage: false });
  });

  it("连上一次换成真的团队：同一台电脑总得到同一个团队 id，成员不变", () => {
    const one = withContacts(standInTeams([local("gpubox")], false, 1), new Map([["gpubox", { state: "online", at: 2 }]]), 2).teams[0];
    const two = withContacts(standInTeams([local("gpubox")], false, 9), new Map([["gpubox", { state: "online", at: 9 }]]), 9).teams[0];
    ok(one !== undefined && isTeamId(one.id));
    strictEqual(one?.provisional, undefined);
    strictEqual(one?.id, two?.id);
    deepStrictEqual(one?.members.map((m) => m.name), ["Me", "Sam"]);
  });

  it("连不上的那台留着 provisional", () => {
    const team = withContacts(standInTeams([local("gpubox")], false, 1), new Map([["gpubox", { state: "offline", at: 2, reason: "timeout", lastOnlineAt: null }]]), 2).teams[0];
    strictEqual(team?.provisional, true);
  });

  it("本机新加的那台自己成一个团队，去掉的那台跟着没了", () => {
    const start = standInTeams([local("gpubox")], false, 1);
    deepStrictEqual(reconciledTeams(start, [local("gpubox"), local("labbox")]).teams.map((t) => t.name), ["gpubox", "labbox"]);
    deepStrictEqual(reconciledTeams(start, []).teams, []);
  });
});

describe("替身里的改动守着团队的规矩", () => {
  const real = withContacts(standInTeams([local("gpubox"), local("labbox")], false, 1), new Map([["gpubox", { state: "online", at: 2 }], ["labbox", { state: "online", at: 2 }]]), 2);
  const gpu = real.teams.find((t) => t.name === "gpubox");

  it("唯一的管理员改不成别的", () => {
    if (gpu === undefined) throw new Error("no team");
    const result = roleSet(real, gpu.id, ME, "member");
    strictEqual(result.ok ? null : result.failure, "last-manager");
  });

  it("移除：连上的删干净，连不上的记成没删完", () => {
    if (gpu === undefined) throw new Error("no team");
    const attached = computerAttached(real, gpu.id, local("labbox"), 3);
    if (!attached.ok) throw new Error(attached.failure);
    const withOffline = withContacts(attached.teams, new Map([["labbox", { state: "offline", at: 4, reason: "timeout", lastOnlineAt: null }]]), 4);
    const removed = memberRemoved(withOffline, gpu.id, SAM, 5);
    if (!removed.ok) throw new Error(removed.failure);
    strictEqual(removed.done.length, 1);
    strictEqual(removed.pending.length, 1);
    const team = removed.teams.teams.find((t) => t.id === gpu.id);
    deepStrictEqual(team?.members.map((m) => m.name), ["Me"]);
    deepStrictEqual(team?.removals.map((r) => r.name), ["Sam"]);
  });

  it("管理员的 Orbita 连上了那台：那里没删完的移除删完；不是管理员不动", () => {
    if (gpu === undefined) throw new Error("no team");
    const attached = computerAttached(real, gpu.id, local("labbox"), 3);
    if (!attached.ok) throw new Error(attached.failure);
    const offline = withContacts(attached.teams, new Map([["labbox", { state: "offline", at: 4, reason: "timeout", lastOnlineAt: null }]]), 4);
    const removed = memberRemoved(offline, gpu.id, SAM, 5);
    if (!removed.ok) throw new Error(removed.failure);
    const back = withContacts(removed.teams, new Map([["labbox", { state: "online", at: 6 }]]), 6);
    deepStrictEqual(back.teams.find((t) => t.id === gpu.id)?.removals, []);
    const asMember = { teams: removed.teams.teams.map((t) => (t.id === gpu.id ? { ...t, me: SAM } : t)) };
    strictEqual(withContacts(asMember, new Map([["labbox", { state: "online", at: 6 }]]), 6).teams.find((t) => t.id === gpu.id)?.removals.length, 1);
  });

  it("加入：团队带着每台电脑出来，这台设备没连上的那台是 waiting", () => {
    const joined = joinedTeams({ teams: [] }, local("teamhost"), "Me", ME, true, 1);
    deepStrictEqual(joined.computers.map((c) => c.outcome), ["joined", "waiting"]);
    strictEqual(joined.teams.teams[0]?.me, ME);
  });
});
