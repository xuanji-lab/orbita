import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudTeam, CloudTeams, TeamComputer, TeamContact, TeamMember, TeamResult } from "../../../../shared/remote-team.ts";
import { teamMemberRows } from "../../../../shared/remote-team.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  failureNeedsSync,
  hoursLeftOf,
  inviteComputerOf,
  memberActionsOf,
  memberLinesOf,
  memberStripOf,
  missedNamesOf,
  newWorkspaceStepOf,
  orderedTeams,
  provisionalReachedOf,
  rolePickerOf,
  saveTeamName,
  teamBlockOf,
  teamRenameReady,
  teamComputerWaiting,
  createTeamReady,
  teamInviteAsCloud,
  teamWithdrawAsCloud,
  teamsPageOf,
} from "./team-view.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const ZHOU = "c".repeat(32);
const KAI = "d".repeat(32);

function member(id: string, name: string, role: TeamMember["role"]): TeamMember {
  return { id, name, role, picture: null, hasKey: true };
}

const ONLINE: TeamContact = { state: "online", at: 1 };
const OFFLINE: TeamContact = { state: "offline", at: 1, reason: "timeout", lastOnlineAt: null };

function computer(id: string, name: string, localId: string | null, contact: TeamContact = ONLINE): TeamComputer {
  return { id, name, account: "orbita-lab", addresses: [`orbita-lab@${name}`], localId, contact };
}

const GPU = "pc-000000000001";
const LAB = "pc-000000000002";

function team(over: Partial<CloudTeam> = {}): CloudTeam {
  return {
    id: "tm-0000000000000001",
    name: "Lab",
    members: [member(SAM, "Sam", "member"), member(ME, "Me", "manager"), member(ZHOU, "Zhou", "inviter")],
    computers: [computer(GPU, "gpubox", "cloud-1"), computer(LAB, "labbox", "cloud-2", OFFLINE)],
    removals: [],
    conflicts: [],
    invites: [],
    me: ME,
    seenAt: 1,
    ...over,
  };
}

describe("团队块上有什么", () => {
  it("管理员：邀请、加电脑、去掉电脑都在", () => {
    const view = teamBlockOf(team());
    strictEqual(view.invite, true);
    strictEqual(view.addComputer, true);
    strictEqual(view.removeComputer, "team");
    strictEqual(view.noComputer, false);
  });

  it("可以邀请的人只有邀请；成员什么都没有", () => {
    const inviter = teamBlockOf(team({ me: ZHOU }));
    deepStrictEqual([inviter.invite, inviter.addComputer, inviter.removeComputer], [true, false, null]);
    const plain = teamBlockOf(team({ me: SAM }));
    deepStrictEqual([plain.invite, plain.addComputer, plain.removeComputer], [false, false, null]);
  });

  it("还没有电脑：那一句在，邀请不在（码要装到电脑上），加电脑照样在", () => {
    const view = teamBlockOf(team({ computers: [] }));
    deepStrictEqual([view.noComputer, view.invite, view.addComputer], [true, false, true]);
  });

  it("升级后还没连上过：什么都不能改，去掉那台只从本机去掉", () => {
    const view = teamBlockOf(team({ provisional: true }));
    deepStrictEqual([view.invite, view.addComputer, view.removeComputer], [false, false, "local"]);
  });

  it("还没删干净的移除：一人一句，列出没删的电脑名；删完了就没有", () => {
    const view = teamBlockOf(team({ removals: [{ personId: KAI, name: "Kai", removedAt: 5, pending: [LAB] }] }));
    deepStrictEqual(view.pending, [{ personId: KAI, name: "Kai", computers: ["labbox"] }]);
    deepStrictEqual(teamBlockOf(team({ removals: [{ personId: KAI, name: "Kai", removedAt: 5, pending: ["pc-00000000000f"] }] })).pending, []);
  });
});

describe("团队记录在一台上只改了一半", () => {
  const half = ["~/.orbita-shared/people.json", "~/.ssh/authorized_keys"];
  it("一台一句，带那台的名字与那几份文件；别的电脑、不带这一项的（老主进程）都不说", () => {
    const view = teamBlockOf(team({ computers: [{ ...computer(GPU, "gpubox", "cloud-1"), halfChanged: half }, computer(LAB, "labbox", "cloud-2", OFFLINE)] }));
    deepStrictEqual(view.halfChanged, [{ computerId: GPU, computer: "gpubox", files: half }]);
    deepStrictEqual(teamBlockOf(team()).halfChanged, []);
    deepStrictEqual(teamBlockOf(team({ computers: [{ ...computer(GPU, "gpubox", "cloud-1"), halfChanged: [] }] })).halfChanged, []);
  });

  it("那一句（中英文）：文件用列表分隔符连起来", () => {
    strictEqual(zh.team.halfChanged("gpubox", half.join(zh.team.listSeparator)), "gpubox 上的 ~/.orbita-shared/people.json、~/.ssh/authorized_keys 只改了一半，谁能登录这台可能和名单对不上。");
    strictEqual(en.team.halfChanged("gpubox", half.join(en.team.listSeparator)), "~/.orbita-shared/people.json, ~/.ssh/authorized_keys on gpubox were only half changed. Who can sign in there may not match this list.");
  });
});

describe("改团队名", () => {
  it("只有管理员有改名的键；可以邀请的人、成员、升级后还没连上过的都没有", () => {
    strictEqual(teamBlockOf(team()).rename, true);
    strictEqual(teamBlockOf(team({ me: ZHOU })).rename, false);
    strictEqual(teamBlockOf(team({ me: SAM })).rename, false);
    strictEqual(teamBlockOf(team({ provisional: true })).rename, false);
    strictEqual(teamBlockOf(team({ computers: [] })).rename, true);
  });

  it("升级后还没同步过的团队：我是管理员也没有改名键", () => {
    strictEqual(team({ provisional: true }).members.find((each) => each.id === ME)?.role, "manager");
    strictEqual(teamBlockOf(team({ provisional: true })).rename, false);
    const source = readSource(new URL("./team-view.ts", import.meta.url));
    ok(source.includes("rename: powers.mayManage && team.provisional !== true,"), "改名自己也挡住还没同步的团队，不只靠 teamPowers");
  });

  it("空的、全是空白的、和原来一样的不存", () => {
    strictEqual(teamRenameReady("", "Lab"), false);
    strictEqual(teamRenameReady("   ", "Lab"), false);
    strictEqual(teamRenameReady("Lab", "Lab"), false);
    strictEqual(teamRenameReady(" Lab ", "Lab"), false);
    strictEqual(teamRenameReady("x".repeat(41), "Lab"), false);
    strictEqual(teamRenameReady(" Night Shift ", "Lab"), true);
  });

  it("不该存的名字根本不去问那边", async () => {
    const calls: unknown[] = [];
    const source = { rename: (args: { teamId: string; name: string }): Promise<TeamResult> => (calls.push(args), Promise.resolve({ ok: true, teams: { teams: [] } })) };
    strictEqual(await saveTeamName(source, "tm-1", "   ", "Lab"), null);
    deepStrictEqual(calls, []);
  });

  it("存成了：去掉两头空白再送，回来的整份团队直接换上", async () => {
    const teams: CloudTeams = { teams: [team({ name: "Night Shift" })] };
    const calls: { teamId: string; name: string }[] = [];
    const source = { rename: (args: { teamId: string; name: string }): Promise<TeamResult> => (calls.push(args), Promise.resolve({ ok: true, teams })) };
    deepStrictEqual(await saveTeamName(source, "tm-1", "  Night Shift ", "Lab"), { ok: true, teams });
    deepStrictEqual(calls, [{ teamId: "tm-1", name: "Night Shift" }]);
  });

  it("没存成（那边拒了、连不上、抛错）：报没成，不给新名字，名字还是原来的", async () => {
    const refused = { rename: (): Promise<TeamResult> => Promise.resolve({ ok: false, failure: "not-manager", detail: "x" }) };
    deepStrictEqual(await saveTeamName(refused, "tm-1", "New", "Lab"), { ok: false, offline: false });
    const offline = { rename: (): Promise<TeamResult> => Promise.resolve({ ok: false, failure: "offline", detail: "x" }) };
    deepStrictEqual(await saveTeamName(offline, "tm-1", "New", "Lab"), { ok: false, offline: true });
    const thrown = { rename: (): Promise<TeamResult> => Promise.reject(new Error("boom")) };
    deepStrictEqual(await saveTeamName(thrown, "tm-1", "New", "Lab"), { ok: false, offline: false });
  });

  it("没存成那一句是一句话，说名字还是原来那个", () => {
    for (const offline of [false, true]) {
      strictEqual(zh.team.renameFailed("Lab", offline).split(/。(?=.)/).length, 1);
      ok(zh.team.renameFailed("Lab", offline).includes("还是叫「Lab」"));
      ok(en.team.renameFailed("Lab", offline).endsWith("still called Lab."));
    }
  });

  it("组头：管理员看到改名键，改名时整行换成输入框、取消、保存，没存成的那句在旁边；存成了直接换上整份团队", () => {
    const block = readSource(new URL("./TeamBlock.tsx", import.meta.url));
    ok(block.includes('{view.rename && <WallButton icon="pencil-line" label={w.rename}'));
    const rename = block.slice(block.indexOf("function TeamRename("), block.indexOf("type Asking"));
    ok(rename.includes("showTeams(outcome.teams);"));
    ok(rename.includes("setProblem(w.renameFailed(team.name, outcome.offline));"));
    ok(rename.includes('role="alert"'));
    ok(rename.includes("disabled={!ready}"));
    ok(!rename.includes("setDraft(team.name)"), "没存成不清掉人打的字");
  });

  it("详情里那一行叫「电脑名字」，只改这台电脑", () => {
    strictEqual(zh.cloud.nameLabel, "电脑名字");
    strictEqual(en.cloud.nameLabel, "Computer name");
  });
});

describe("成员行", () => {
  it("收着：我在最前，超出的只报个数", () => {
    const strip = memberStripOf(team(), 2);
    deepStrictEqual(strip.shown.map((m) => m.name), ["Me", "Sam"]);
    strictEqual(strip.more, 1);
    strictEqual(memberStripOf(team()).more, 0);
  });

  it("打开：我在最前；管理员看别人有改角色与移除，看自己什么都没有", () => {
    const lines = memberLinesOf(team());
    deepStrictEqual(lines.map((row) => row.member.name), ["Me", "Sam", "Zhou"]);
    deepStrictEqual(lines.map(memberActionsOf), [[], ["role", "remove"], ["role", "remove"]]);
  });

  it("唯一的管理员那一行两样都没有；不是管理员看谁都没有", () => {
    const rows = memberLinesOf(team({ me: SAM, members: [member(ME, "Me", "manager"), member(SAM, "Sam", "manager"), member(ZHOU, "Zhou", "member")] }));
    deepStrictEqual(rows.map((row) => [row.member.name, memberActionsOf(row)]), [
      ["Sam", []],
      ["Me", ["role", "remove"]],
      ["Zhou", ["role", "remove"]],
    ]);
    const lone = memberLinesOf(team({ me: ZHOU, members: [member(ME, "Me", "manager"), member(ZHOU, "Zhou", "manager")] })).find((row) => row.member.id === ME);
    deepStrictEqual(lone === undefined ? null : memberActionsOf(lone), ["role", "remove"]);
    for (const row of memberLinesOf(team({ me: ZHOU }))) deepStrictEqual(memberActionsOf(row), []);
  });

  it("改角色：选项是他现在之外的两种，选了才能按「改好」", () => {
    const sam = teamMemberRows(team()).find((row) => row.member.id === SAM);
    if (sam === undefined) throw new Error("no row");
    deepStrictEqual(rolePickerOf(sam, null), { choices: ["manager", "inviter"], confirm: false });
    strictEqual(rolePickerOf(sam, "inviter").confirm, true);
    strictEqual(rolePickerOf(sam, "member").confirm, false);
  });
});

describe("电脑那一行", () => {
  it("邀请消息用这次连上的第一台；一台都没连上是 null", () => {
    strictEqual(inviteComputerOf(team())?.name, "gpubox");
    strictEqual(inviteComputerOf(team({ computers: [computer(LAB, "labbox", "cloud-2", OFFLINE)] })), null);
    strictEqual(inviteComputerOf(team({ computers: [computer(LAB, "labbox", null)] })), null);
  });

  it("邀请单子写的那一台与主进程开码用的一样：团队里第一台连上了、本机有的；没送到的按名字说", () => {
    const night = computer("pc-000000000003", "nightbox", "cloud-3");
    const lab = team({ computers: [computer(LAB, "labbox", "cloud-2", OFFLINE), computer(GPU, "gpubox", null), night] });
    strictEqual(inviteComputerOf(lab)?.id, night.id);
    deepStrictEqual(missedNamesOf(lab, [LAB, GPU]), ["labbox", "gpubox"]);
    deepStrictEqual(missedNamesOf(team(), []), []);
  });

  it("升级后还没连上过、这会儿却连上了：只挑这样的团队去同步", () => {
    const old = team({ id: "tm-old", provisional: true, computers: [computer(GPU, "gpubox", "gpubox", { state: "unknown", lastOnlineAt: null })] });
    const far = team({ id: "tm-far", provisional: true, computers: [computer(LAB, "labbox", "labbox", { state: "unknown", lastOnlineAt: null })] });
    const real = team({ id: "tm-real" });
    deepStrictEqual(provisionalReachedOf({ teams: [old, far, real] }, (localId) => localId === "gpubox" || localId === "cloud-1"), ["tm-old"]);
  });

  it("这台设备上还没有它：只有一句话", () => {
    strictEqual(teamComputerWaiting(computer(LAB, "labbox", null, { state: "not-set-up" })), true);
    strictEqual(teamComputerWaiting(computer(LAB, "labbox", null)), true);
    strictEqual(teamComputerWaiting(computer(LAB, "labbox", "cloud-2", OFFLINE)), false);
  });

  it("邀请还剩几小时：不到一小时是 0", () => {
    strictEqual(hoursLeftOf(10 + 2.5 * 3_600_000, 10), 2);
    strictEqual(hoursLeftOf(5, 10), 0);
  });
});

describe("团队里新建工作区", () => {
  it("能用的电脑多于一台才问放哪台；一台直接选文件夹；没有就不问", () => {
    deepStrictEqual(newWorkspaceStepOf(team()).kind, "ask");
    const one = newWorkspaceStepOf(team({ computers: [computer(GPU, "gpubox", "cloud-1"), computer(LAB, "labbox", null, { state: "not-set-up" })] }));
    deepStrictEqual(one.kind === "folder" ? one.computer.id : null, GPU);
    strictEqual(newWorkspaceStepOf(team({ computers: [] })).kind, "none");
  });
});

describe("整页", () => {
  it("还在读 / 没有团队 / 有团队", () => {
    strictEqual(teamsPageOf(null), "loading");
    strictEqual(teamsPageOf({ teams: [] }), "none");
    strictEqual(teamsPageOf({ teams: [team()] }), "teams");
  });

  it("角色在别处被改了、还没连上过：先同步一次", () => {
    strictEqual(failureNeedsSync("not-manager"), true);
    strictEqual(failureNeedsSync("provisional"), true);
    strictEqual(failureNeedsSync("last-manager"), false);
  });
});

describe("团队的邀请交给邀请单子", () => {
  it("码、这一份、还开着的照搬；装不了码的照旧是 unsupported，其余失败读成没开成", () => {
    const invite = { id: "f".repeat(32), expiresAt: 9, computers: [GPU] };
    deepStrictEqual(teamInviteAsCloud({ ok: true, code: "x", invite, computerId: GPU, localId: "cloud-1", missed: [LAB], invites: [invite] }), {
      ok: true,
      code: "x",
      invite: { id: invite.id, expiresAt: 9 },
      invites: [{ id: invite.id, expiresAt: 9 }],
    });
    deepStrictEqual(teamInviteAsCloud({ ok: false, failure: "unsupported", detail: "" }), { ok: false, failure: "unsupported", detail: "" });
    deepStrictEqual(teamInviteAsCloud({ ok: false, failure: "last-manager", detail: "d" }), { ok: false, failure: "invalid", detail: "d" });
    for (const failure of ["offline", "not-allowed", "not-found"] as const) {
      deepStrictEqual(teamInviteAsCloud({ ok: false, failure, detail: "d" }), { ok: false, failure, detail: "d" }, failure);
      deepStrictEqual(teamWithdrawAsCloud({ ok: false, failure, detail: "d" }), { ok: false, failure, detail: "d" }, failure);
    }
  });
});

describe("团队的先后", () => {
  it("有队友的在前、只有我一个的在后，各自按名字", () => {
    const solo = (id: string, name: string): CloudTeam => team({ id, name, members: [member(ME, "Me", "manager")] });
    const order = orderedTeams({ teams: [solo("tm-1", "edge-box"), team({ id: "tm-2", name: "Orbit Lab" }), solo("tm-3", "alpha"), team({ id: "tm-4", name: "Night Shift" })] });
    deepStrictEqual(order.teams.map((each) => each.name), ["Night Shift", "Orbit Lab", "alpha", "edge-box"]);
  });
});

describe("新建团队", () => {
  it("团队名与我的名字都要有，团队名不过 40 个字", () => {
    strictEqual(createTeamReady("Lab", "Me"), true);
    strictEqual(createTeamReady("  ", "Me"), false);
    strictEqual(createTeamReady("Lab", ""), false);
    strictEqual(createTeamReady("x".repeat(41), "Me"), false);
  });
});
