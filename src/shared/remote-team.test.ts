import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteWorkspace } from "./remote-sessions.ts";
import {
  accountFit,
  isTeamAddComputerArgs,
  isTeamCreateArgs,
  isTeamId,
  isTeamMemberArgs,
  isTeamSetRoleArgs,
  isTeamSyncArgs,
  migratedTeamName,
  parseTeamAccountHolding,
  pendingRemovals,
  provisionalTeamId,
  removalProgress,
  teamMemberRows,
  teamOfLocalComputer,
  teamPowers,
  workspaceComputerChoices,
  workspacesByTeam,
  type CloudTeam,
  type TeamComputer,
  type TeamMember,
} from "./remote-team.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const ZHOU = "c".repeat(32);

function member(id: string, name: string, role: TeamMember["role"]): TeamMember {
  return { id, name, role, picture: null, hasKey: true };
}

function computer(id: string, name: string, localId: string | null): TeamComputer {
  return { id, name, account: "orbita-team", addresses: [`orbita-team@${name}`], localId, contact: { state: "online", at: 1 } };
}

const GPU = "pc-000000000001";
const LAB = "pc-000000000002";

function team(over: Partial<CloudTeam> = {}): CloudTeam {
  return {
    id: "tm-0000000000000001",
    name: "Lab",
    members: [member(ME, "Me", "manager"), member(SAM, "Sam", "member"), member(ZHOU, "Zhou", "inviter")],
    computers: [computer(GPU, "gpubox", "cloud-1"), computer(LAB, "labbox", "cloud-2")],
    removals: [],
    conflicts: [],
    invites: [],
    me: ME,
    seenAt: 1,
    ...over,
  };
}

function workspace(host: string, id: string): RemoteWorkspace {
  return { id, host, dir: `/w/${id}`, name: id, me: ME, connection: { status: "online", syncedAt: 1 }, sessions: [], notes: { items: [], truncated: false, people: [] } };
}

describe("团队里我能做什么", () => {
  it("管理员能邀请、能管；可以邀请的人只能邀请；成员都不能", () => {
    deepStrictEqual(teamPowers(team()), { mayInvite: true, mayManage: true });
    deepStrictEqual(teamPowers(team({ me: ZHOU })), { mayInvite: true, mayManage: false });
    deepStrictEqual(teamPowers(team({ me: SAM })), { mayInvite: false, mayManage: false });
  });

  it("没有电脑的团队不能邀请；还没连上过的（provisional）什么都不能改", () => {
    strictEqual(teamPowers(team({ computers: [] })).mayInvite, false);
    deepStrictEqual(teamPowers(team({ provisional: true })), { mayInvite: false, mayManage: false });
  });

  it("被移除了（me 为 null）什么都不能", () => {
    deepStrictEqual(teamPowers(team({ me: null })), { mayInvite: false, mayManage: false });
  });
});

describe("成员行", () => {
  it("管理员看别人：能改成另外两种角色、能移除；看自己：什么都没有", () => {
    const rows = teamMemberRows(team({ members: [member(ME, "Me", "manager"), member(SAM, "Sam", "manager"), member(ZHOU, "Zhou", "member")] }));
    const mine = rows.find((row) => row.isMe);
    deepStrictEqual(mine?.roles, []);
    strictEqual(mine?.mayRemove, false);
    const sam = rows.find((row) => row.member.id === SAM);
    deepStrictEqual(sam?.roles, ["inviter", "member"]);
    strictEqual(sam?.mayRemove, true);
    deepStrictEqual(rows.find((row) => row.member.id === ZHOU)?.roles, ["manager", "inviter"]);
  });

  it("唯一的管理员那一行没有动作（别人是管理员看它时也一样）", () => {
    const rows = teamMemberRows(team({ me: SAM, members: [member(ME, "Me", "member"), member(SAM, "Sam", "manager")] }));
    const sam = rows.find((row) => row.member.id === SAM);
    deepStrictEqual(sam?.roles, []);
    strictEqual(sam?.mayRemove, false);
    strictEqual(rows.find((row) => row.member.id === ME)?.mayRemove, true);
  });

  it("不是管理员看谁都没有动作", () => {
    for (const row of teamMemberRows(team({ me: ZHOU }))) {
      deepStrictEqual(row.roles, []);
      strictEqual(row.mayRemove, false);
    }
  });
});

describe("移除完没完成", () => {
  it("removals 里没有他 = 完成了", () => {
    deepStrictEqual(removalProgress(team(), SAM), { finished: true, pending: [] });
  });

  it("还有电脑没删干净：列出那几台；去掉了的电脑不算", () => {
    const t = team({ removals: [{ personId: SAM, name: "Sam", removedAt: 5, pending: [LAB, "pc-00000000000f"] }] });
    const progress = removalProgress(t, SAM);
    strictEqual(progress.finished, false);
    deepStrictEqual(progress.pending.map((each) => each.id), [LAB]);
    deepStrictEqual(pendingRemovals(t).map((each) => [each.name, each.computers.map((c) => c.name)]), [["Sam", ["labbox"]]]);
  });

  it("pending 里只剩已经去掉的电脑：算完成，团队块上不说", () => {
    const t = team({ removals: [{ personId: SAM, name: "Sam", removedAt: 5, pending: ["pc-00000000000f"] }] });
    strictEqual(removalProgress(t, SAM).finished, true);
    deepStrictEqual(pendingRemovals(t), []);
  });
});

describe("侧栏：互联 › 团队 › 工作区", () => {
  const two = { teams: [team(), team({ id: "tm-0000000000000002", name: "Other", computers: [computer("pc-000000000003", "labbox", "cloud-3")], me: "d".repeat(32) })] };
  const locals = [
    { id: "cloud-1", name: "gpubox" },
    { id: "cloud-2", name: "labbox" },
    { id: "cloud-3", name: "labbox-2" },
  ];

  it("同一台物理电脑在两个团队里：按本机那台的名字分开，一个团队的工作区不进另一个", () => {
    const groups = workspacesByTeam(two, locals, [workspace("gpubox", "ws-1"), workspace("labbox", "ws-2"), workspace("labbox-2", "ws-3")]);
    deepStrictEqual(
      groups.map((group) => [group.team?.name ?? null, group.workspaces.map((item) => [item.workspace.id, item.computer?.name ?? null])]),
      [
        ["Lab", [["ws-1", "gpubox"], ["ws-2", "labbox"]]],
        ["Other", [["ws-3", "labbox"]]],
      ],
    );
  });

  it("认不出团队的工作区不丢，放在最后一组", () => {
    const groups = workspacesByTeam(two, locals, [workspace("elsewhere", "ws-9")]);
    strictEqual(groups.at(-1)?.team, null);
    deepStrictEqual(groups.at(-1)?.workspaces.map((item) => item.workspace.id), ["ws-9"]);
  });

  it("本机 id 找团队", () => {
    strictEqual(teamOfLocalComputer(two, "cloud-3")?.team.name, "Other");
    strictEqual(teamOfLocalComputer(two, "cloud-9"), null);
  });

  it("新建工作区问放哪台：只列本机已经有的那几台", () => {
    deepStrictEqual(workspaceComputerChoices(team({ computers: [computer(GPU, "gpubox", "cloud-1"), computer(LAB, "labbox", null)] })).map((c) => c.id), [GPU]);
  });
});

describe("一个账号一个团队", () => {
  it("空账号、没人的旧名册能加；自己团队那台算 same；别的团队、有人的旧名册拒", () => {
    strictEqual(accountFit({ kind: "empty" }, "tm-0000000000000001"), "fits");
    strictEqual(accountFit({ kind: "legacy", members: 0 }, "tm-0000000000000001"), "fits");
    strictEqual(accountFit({ kind: "legacy", members: 2 }, "tm-0000000000000001"), "other-team");
    strictEqual(accountFit({ kind: "team", teamId: "tm-0000000000000001", name: "Lab", members: 3 }, "tm-0000000000000001"), "same");
    strictEqual(accountFit({ kind: "team", teamId: "tm-0000000000000002", name: "X", members: 1 }, "tm-0000000000000001"), "other-team");
  });

  it("助手报来的不可信：形状不对是 null", () => {
    strictEqual(parseTeamAccountHolding({ kind: "team", teamId: "nope", name: "x", members: 1 }), null);
    strictEqual(parseTeamAccountHolding({ kind: "legacy", members: -1 }), null);
    deepStrictEqual(parseTeamAccountHolding({ kind: "empty", extra: 1 }), { kind: "empty" });
  });
});

describe("入参校验", () => {
  it("团队 id 的两种形状", () => {
    ok(isTeamId("tm-0123456789abcdef"));
    ok(!isTeamId("tm-0123"));
    ok(isTeamSyncArgs(undefined));
    ok(isTeamSyncArgs({ teamId: provisionalTeamId("cloud-abc") }));
    ok(!isTeamSyncArgs({ teamId: "x" }));
  });

  it("角色只有三种；人 id 是 32 位十六进制", () => {
    ok(isTeamSetRoleArgs({ teamId: "tm-0123456789abcdef", personId: SAM, role: "inviter" }));
    ok(!isTeamSetRoleArgs({ teamId: "tm-0123456789abcdef", personId: SAM, role: "owner" }));
    ok(!isTeamMemberArgs({ teamId: "tm-0123456789abcdef", personId: "sam" }));
  });

  it("新建团队要团队名与我的名字", () => {
    ok(isTeamCreateArgs({ name: "Lab", myName: "Me" }));
    ok(!isTeamCreateArgs({ name: "", myName: "Me" }));
    ok(!isTeamCreateArgs({ name: "Lab" }));
    ok(isTeamAddComputerArgs({ teamId: "tm-0123456789abcdef", draft: { name: "gpubox", ssh: "orbita-x@gpubox", claudeConfigDir: null } }));
    ok(!isTeamAddComputerArgs({ teamId: "tm-0123456789abcdef", draft: { name: "gpubox", ssh: "a b", claudeConfigDir: null } }));
  });

  it("迁移的团队名取电脑名，截到 40 个字符", () => {
    strictEqual(migratedTeamName(" gpubox "), "gpubox");
    strictEqual([...migratedTeamName("x".repeat(60))].length, 40);
  });
});
