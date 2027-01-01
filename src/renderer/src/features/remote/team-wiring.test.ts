import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { setTeamFolded, teamCardKey } from "../../shell/sidebar-interconnect.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { configUnreadableLine, nameFailedLine, probeRefused, probeRefusedLine, settingsUnreadable } from "./config-unreadable.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));
const block = read("./TeamBlock.tsx");
const page = read("./CloudSettings.tsx");
const sidebar = read("../../shell/Sidebar.tsx");
const between = (source: string, from: string, to: string): string => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

describe("团队块（读源码）", () => {
  it("团队是一组：组头用 WallGroupHead，邀请队友和加电脑在组头右端，只看 teamBlockOf 给不给", () => {
    ok(block.includes('<section className="pv-wall-group cl-team"'));
    const head = between(block, "<WallGroupHead", "\n      )}\n      {team.members.length > 0");
    ok(head.length < 3000, "组头那一段找到了尾");
    ok(head.includes("title={team.name}"));
    ok(head.includes("view.invite && (") && head.includes("label={w.invite}"), "能不能邀请看 view.invite");
    ok(head.includes("view.addComputer && (") && head.includes("label={w.addComputer}"), "加电脑只给管理员");
    ok(head.indexOf("label={w.invite}") < head.indexOf("label={w.addComputer}"));
  });

  it("成员条那一行没有按钮；卡墙下面什么都不挂；没电脑时一句话留在组里", () => {
    const members = between(block, 'className="cl-team-members"', "</div>");
    ok(members.includes("cl-team-strip"));
    ok(!members.includes("data-invite") && !members.includes("WallButton"));
    const tail = block.slice(block.indexOf("{props.wall}"), block.indexOf("</section>", block.indexOf("{props.wall}")));
    strictEqual(tail.trim(), "{props.wall}");
    ok(block.includes("view.noComputer && !props.adding && <p className=\"cl-team-say\">{w.noComputer}</p>"));
  });

  it("成员那一行：按钮只按 memberActionsOf 出，没有就整段不画（不是灰掉）", () => {
    const line = between(block, "function MemberLine(", "function RolePicker(");
    ok(line.includes("const actions = memberActionsOf(row);"));
    ok(line.includes("actions.length > 0 &&"));
    ok(line.includes('actions.includes("role") &&') && line.includes('actions.includes("remove") &&'));
    ok(line.includes("{w.role[row.member.role]}"), "角色用字说");
  });

  it("改角色：一个问题、选项在下、确定按钮一开始就在，没选是灰的", () => {
    const picker = block.slice(block.indexOf("function RolePicker("));
    ok(picker.includes("<StepSay>"));
    ok(picker.includes("disabled={!view.confirm || props.busy}"));
  });

  it("没删干净：一人一句，跟着 view.pending", () => {
    ok(block.includes("view.pending.map((line) =>"));
    ok(block.includes("{w.pending(line.name, line.computers.join(w.listSeparator))}"));
  });

  it("只改了一半：一台一句，跟着 view.halfChanged，紧挨着没删干净那几句、同一个样式，没有按钮", () => {
    const lines = between(block, "view.halfChanged.map((line) =>", "</p>");
    ok(lines.includes('className="cl-team-say"'));
    ok(lines.includes("{w.halfChanged(line.computer, line.files.join(w.listSeparator))}"));
    ok(!lines.includes("button") && !lines.includes("Button"));
    ok(block.indexOf("view.pending.map((line) =>") < block.indexOf("view.halfChanged.map((line) =>"));
  });

  it("升级后还没连上过的团队不单独成块，电脑并在一处；本机没有的那台只有名字和一句话", () => {
    ok(page.includes('teams.teams.filter((team) => team.provisional !== true).map((team) =>'));
    ok(page.includes('data-team="provisional"'));
    ok(page.includes("t.team.contact[teamComputerStatus(computer)]"));
  });

  it("加电脑交给 JoinRow：在团队里加时带上团队，贴邀请码进来的不带；加好之后收起那张卡、停在那个团队", () => {
    ok(page.includes("team={adding.teamId === null ? null : { id: adding.teamId }}"));
    ok(page.includes("onTeamDone={teamDone}"));
    ok(page.includes("team={props.team ?? null}"));
    ok(!page.includes("teamSource.addComputer") && !page.includes("teamSource.join"), "页面不再自己加电脑、加入");
    const done = between(page, "const teamDone = ", "};");
    ok(done.includes("setAdding(null);") && done.includes("scrollIntoView"));
  });

  it("升级后还没连上过、这台设备却连上了的团队：同步一次", () => {
    ok(page.includes("provisionalReachedOf(teams, (localId) => probes.get(localId)?.reachable === true)"));
    ok(page.includes("teamSource.sync({ teamId })"));
  });

  it("账号给了别的团队：卡停下（不量线路、不再查智能体），第二行说账号的事；这台的记录忘掉（同「移除」一样只调 pendingForget）", () => {
    const row = read("./JoinCloudComputer.tsx");
    ok(row.includes("const lineDue = lineCheckDue(progress) && !refused;"));
    ok(row.includes("const teachShown = teach !== null && teachProbe !== null && !refused &&"));
    ok(row.includes("const shownLinks = refused && links !== null ? refusedLinksOf(links) : links;"));
    ok(row.includes("onLinks(shownLinks);"));
    ok(row.includes("const refusedNote = refused ? t.cloud.teamAccount.taken : null;"));
    const forget = between(row, "const refusedSsh = ", "}, [refusedSsh]);");
    ok(forget.includes("api.remoteSetup.pendingForget({ ssh: refusedSsh })"));
    ok(forget.includes("forgetPendingTeam(refusedSsh)"));
    ok(page.includes("onNote={setNote}"));
  });

  it("没加完的那台记着团队：卡留在那个团队里，接着加时照团队的路走", () => {
    const row = read("./JoinCloudComputer.tsx");
    ok(row.includes('setPendingTeam(markSsh, { kind: "add", teamId: markTeam })'));
    ok(row.includes('setPendingTeam(markSsh, { kind: "join" })'));
    ok(row.includes("resumedPathOf(addPathOf(props.team, pastedCode), props.teamJoin === true)"));
    ok(page.includes('resumeTeamOf(subject.kind === "pending" ? pendingTeamOf(subject.addition.ssh) : null, teamIds)'));
    ok(page.includes("if (card.teamId !== team.id || placed.has(card.key)) continue;"));
  });

  it("团队里用已经建好的账号：只要那个账号的登录，不提邀请", () => {
    const row = read("./JoinCloudComputer.tsx");
    ok(row.includes("teamLogin={props.team !== null && props.team !== undefined && fresh && teamFor === null}"));
    ok(row.includes("props.teamLogin === true ? t.cloud.teamAccount.existingLogin : t.cloud.cards.say.address"));
  });

  it("团队的先后在取团队那一处定下：设置页和侧栏同一份", () => {
    ok(read("./team-source.ts").includes("shown = orderedTeams(next);"));
  });

  it("团队的邀请：消息说加入哪个团队，没送到的电脑说一句", () => {
    ok(block.includes("team={{ name: team.name, missed }}"));
    ok(block.includes("setMissed(missedNamesOf(team, result.missed));"));
    const sheet = read("./InviteSheet.tsx");
    ok(sheet.includes("t.team.inviteMessage(props.team.name"));
    ok(sheet.includes("{missed !== null && <StepSay>{missed}</StepSay>}"));
  });

  it("页面：「新建团队」「粘贴邀请码」不论几个团队都在顶上的工具栏里；最后一个团队下面没有页面级的东西", () => {
    ok(page.includes("<TeamBlock"));
    const bar = between(page.slice(page.indexOf("export function CloudSettingsView")), "<WallToolbar label={t.cloud.title}>", "</WallToolbar>");
    ok(bar.includes("label={t.team.create}") && bar.includes("label={t.team.paste}"));
    ok(!bar.includes("teamsPageOf"), "按钮不看有没有团队");
    ok(page.includes('{(unreadable || teamsPageOf(teams) === "none") && !startBusy && <p className="cl-team-say">{remoteEmptyLine(unreadable, t.team.none, t)}</p>}'), "读不出来时有团队也说那一句，不和侧栏、共享那几行打架");
    ok(page.includes("const unreadable = settingsUnreadable(configUnreadable, settings);"), "设置这一次读到的读不出来也算：快照还没到时第一次打开也说那一句");
    ok(/if \(unreadableSeen\.current === configUnreadable\) return;\s*unreadableSeen\.current = configUnreadable;\s*api\.remoteSetup\.get\(\)\.then\(setSettings\)/.test(page), "侧栏的轮询读到能读 / 不能读了，电脑列表跟着重取（自己清掉那一句）");
    ok(!page.includes("function TeamStart("));
    const after = page.slice(page.indexOf("{blocks}"), page.indexOf("</OwnModelContext.Provider>"));
    ok(!after.includes("WallButton") && !after.includes("CreateTeam") && !after.includes("START_GROUP"), "新建、粘贴那一组在团队前面");
  });
});

describe("侧栏：互联 › 团队 › 工作区（读源码）", () => {
  it("有团队就按 workspacesByTeam 分组，每个团队一行，收起时下面的工作区不画", () => {
    ok(sidebar.includes("workspacesByTeam(teams, flow.computers, snapshot.workspaces).filter((group) => group.workspaces.length > 0)"), "没有工作区的团队不出行");
    ok(sidebar.includes("<TeamGroup"));
    const group = between(sidebar, "function TeamGroup(", "\n}\n");
    ok(group.includes("cardKey={teamCardKey(team.id)}"));
    const card = between(sidebar, "function LinkedCard(", "\n}\n");
    ok(card.includes("const [folded, setFolded] = useTeamFolded(props.cardKey);"));
    ok(card.includes("{!folded && props.children}"));
    ok(card.includes('className="workspace-group team-group team-card glass-card"'));
    ok(card.includes('className="ws-head shared-ws-head team-head"'));
  });

  it("问放哪台：确定按钮一开始就在，没选是灰的", () => {
    ok(sidebar.includes('<div className="team-pick-footer">'));
    ok(sidebar.includes("disabled={picked === null} onClick={() => pickConfirm(picked)}"));
  });

  it("团队行默认展开，折起来只折那一个", () => {
    const once = setTeamFolded([], teamCardKey("tm-a"), true);
    deepStrictEqual([once.includes(teamCardKey("tm-a")), once.includes(teamCardKey("tm-b"))], [true, false]);
  });
});

describe("remote.json 读不出来的那一句只有一处出（读源码）", () => {
  const share = read("../../shell/workspace-share-items.ts");
  const join = read("./JoinCloudComputer.tsx");
  const unreadable = read("./config-unreadable.ts");
  it("三处原来的空状态句都经 remoteEmptyLine，看同一个标记", () => {
    ok(page.includes("{remoteEmptyLine(unreadable, t.team.none, t)}"));
    ok(sidebar.includes("{remoteEmptyLine(snapshot.configUnreadable === true, t.remote.noneYet, t)}"));
    ok(share.includes("remoteEmptyLine(input.configUnreadable === true, t.share.noTargets, t)"));
    ok(unreadable.includes("return unreadable ? configUnreadableLine(t) : empty;"));
    for (const source of [page, sidebar, share, join, block]) ok(!source.includes("t.remote.configUnreadable"), "句子只从 configUnreadableLine 出");
  });
  it("加入、加电脑报错的地方用同一句；加入在发任何东西之前就拒", () => {
    const connect = join.slice(join.indexOf("const connectWith"), join.indexOf("const go = (target: JoinTarget)"));
    ok(connect.includes("if (configUnreadable) {\n      setRefused(configUnreadableLine(t));\n      return;\n    }"), "先拒，再连");
    ok(connect.indexOf("if (configUnreadable) {") < connect.indexOf("setPastedCode("), "拒在一切动作之前");
    ok(join.includes("configUnreadableLine(t)"));
    ok(block.includes('result.failure === "config-damaged" ? configUnreadableLine(t)'));
  });
});

describe("起名、认领、起名添加被 remote.json 读不出来拒了：同一句", () => {
  it("设置页说不说那一句：快照说读不出来，或设置这一次读到的就读不出来（快照还没到）；两边都读得出来才不说", () => {
    strictEqual(settingsUnreadable(false, { computers: [], configUnreadable: true }), true);
    strictEqual(settingsUnreadable(true, { computers: [] }), true);
    strictEqual(settingsUnreadable(false, { computers: [] }), false);
  });

  it("config-damaged 出 configUnreadableLine（中英），别的照旧是起名失败那一句", () => {
    for (const t of [zh, en]) {
      strictEqual(nameFailedLine("config-damaged", "gpubox", t), configUnreadableLine(t));
      strictEqual(nameFailedLine("offline", "gpubox", t), t.cloud.identityFailed.offline("gpubox"));
      ok(nameFailedLine("offline", "gpubox", t) !== configUnreadableLine(t));
    }
  });
  it("设置页与加电脑流程的起名那一步都经 nameFailedLine（读源码）", () => {
    const join = read("./JoinCloudComputer.tsx");
    for (const source of [page, join]) {
      ok(source.includes("setProblem(nameFailedLine(outcome.failure, "), "没成的那一句经 nameFailedLine");
      ok(!source.includes("t.cloud.identityFailed["), "不再直接查 identityFailed");
    }
  });
});

describe("主进程因为 remote.json 读不出来拒了探测、改「我」的名字：同一句", () => {
  it("只有带 configUnreadable 的那一种探测算被拒；连不上照旧是连不上", () => {
    strictEqual(probeRefused({ reachable: false, reason: "unknown", detail: "x", configUnreadable: true }), true);
    strictEqual(probeRefused({ reachable: false, reason: "timeout", detail: "x" }), false);
  });
  it("被拒的探测（带标记）说读不出来那一句；一样连不上、不带标记的不说（中英）", () => {
    for (const t of [zh, en]) {
      strictEqual(probeRefusedLine({ reachable: false, reason: "unknown", detail: "remote.json can't be read; nothing was sent", configUnreadable: true }, t), configUnreadableLine(t));
      strictEqual(probeRefusedLine({ reachable: false, reason: "unknown", detail: "remote.json can't be read; nothing was sent" }, t), null);
      strictEqual(probeRefusedLine({ reachable: false, reason: "timeout", detail: "timed out" }, t), null);
    }
  });
  it("加电脑：点了测试、等着那边放行的重探，被拒都说那一句、不往下走（读源码）", () => {
    const join = read("./JoinCloudComputer.tsx");
    strictEqual(join.split("const refusal = probeRefusedLine(probe, t);").length - 1, 2);
    ok(join.includes("if (refusal !== null) {\n          setRefused(refusal);\n          return;\n        }"));
    ok(join.includes("if (refusal !== null) setRefused(refusal);\n          else update(applyProbe("));
  });
  it("设置 › 我：config-damaged 说那一句（读源码）", () => {
    const me = read("../settings/MeGroup.tsx");
    ok(me.includes('setFailure(result.failure === "config-damaged" ? configUnreadableLine(t) : result.detail)'));
  });
});

describe("运行中才坏的 remote.json：人点开那三处时重读一次（读源码）", () => {
  const share = read("../../shell/WorkspaceShare.tsx");
  const recheck = read("./config-recheck.ts");
  it("重读只有一处：经 remote:list，不加计时器", () => {
    ok(recheck.includes("void api.remote.list().catch(() => undefined);"));
    for (const source of [page, sidebar, share]) ok(!/setInterval\([^)]*recheckRemoteConfig/.test(source));
  });
  it("设置 › 互联：打开页面、取设置的那一次一起重读", () => {
    ok(page.includes("useEffect(() => {\n    recheckRemoteConfig();\n    api.remoteSetup\n      .get()"));
  });
  it("侧栏：切到互联一边、展开互联那一节时重读", () => {
    ok(sidebar.includes('if (value === "linked") recheckRemoteConfig();\n        props.onSide(value);'));
    ok(sidebar.includes("if (folded) recheckRemoteConfig();"));
  });
  it("工作区的共享菜单：打开时重读", () => {
    ok(share.includes("if (open) recheckRemoteConfig();"));
  });
});
