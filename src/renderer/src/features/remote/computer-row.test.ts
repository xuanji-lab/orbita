import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CloudMember, CloudProbe } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { addressKey, askShownOf, bySeen, joinActionOf, keyAfterMove, linksLabelOf, membersSummaryOf, rowNameOf, savedBodyOf, withMove, withSeen, type JoinAction, type JoinActionInput } from "./computer-row.ts";
import { LINK_IDS, type ComputerLinks, type LinkState } from "../../../../shared/remote-links.ts";

const rows = zh.cloud.rows;

function reached(patch: { python3?: boolean; me?: boolean } = {}): CloudProbe {
  return {
    reachable: true,
    me: patch.me === false ? null : { id: "me", name: "林夕" },
    people: [],
    home: "/home/dev",
    claudePath: "/usr/bin/claude",
    python3: patch.python3 ?? true,
    os: "linux",
    loginDirs: [],
    loginDir: null,
  };
}

const lost = (reason: "no-key" | "host-key" | "timeout"): CloudProbe => ({ reachable: false, reason, detail: "" });

function input(patch: Partial<JoinActionInput>): JoinActionInput {
  return { hasTarget: true, busy: false, current: "verify", outcome: null, mismatch: false, inviteEnd: null, invite: false, measuring: false, ...patch };
}

function links(states: LinkState[]): ComputerLinks {
  const list = LINK_IDS.map((id, index) => ({ id, state: states[index] ?? "todo", reason: null }));
  const first = list.findIndex((link) => link.state !== "ok");
  return { links: list, firstNotOk: first < 0 ? null : first, okCount: list.filter((link) => link.state === "ok").length };
}

describe("加一台：点开的行下面任何时候只有一件事", () => {
  const cases: [string, Partial<JoinActionInput>, JoinAction][] = [
    ["什么都还没填：输入框与「连接」", { hasTarget: false }, "connect"],
    ["没找到它就没连成：再连一次", { hasTarget: false, outcome: lost("timeout") }, "connect-again"],
    ["正在做：没有要人做的", { busy: true, outcome: lost("timeout") }, "none"],
    ["没有邀请的地址：核对指纹", { current: "verify", outcome: lost("host-key") }, "confirm-host"],
    ["是这台之前就连不上：再试一次", { current: "verify", outcome: lost("timeout") }, "retry"],
    ["没有邀请、它还不认识本机：发公钥", { current: "admit", outcome: lost("no-key") }, "send-key"],
    ["带邀请码：应用自己让它认识，不要人做", { current: "admit", outcome: lost("no-key"), invite: true }, "none"],
    ["让它认识时连不上：再试一次", { current: "admit", outcome: lost("timeout") }, "retry"],
    ["三环都成：起名字", { current: "name", outcome: reached({ me: false }) }, "name"],
    ["三环都成、还在量线路：先量完，不出名字框", { current: "name", outcome: reached({ me: false }), measuring: true }, "none"],
    ["那边没有 python3：再试一次", { current: "name", outcome: reached({ python3: false }) }, "retry"],
    ["邀请里的指纹对不上：重新贴", { mismatch: true, outcome: lost("host-key") }, "repaste"],
    ["邀请码已用过：重新贴", { inviteEnd: "used" }, "repaste"],
    ["邀请码过期：重新贴", { inviteEnd: "expired" }, "repaste"],
    ["邀请被收回：重新贴", { inviteEnd: "withdrawn" }, "repaste"],
    ["兑邀请码时连不上：再试一次", { inviteEnd: "offline" }, "retry"],
    ["兑邀请码失败：再试一次", { inviteEnd: "failed" }, "retry"],
    ["还没有结果：等着", { current: "verify", outcome: null }, "none"],
  ];
  for (const [name, patch, action] of cases) {
    it(name, () => strictEqual(joinActionOf(input(patch)), action));
  }
});

describe("「问璇玑」只在出了错、停在那里的时候出现", () => {
  it("再试一次与再连一次旁边有它，其余都没有", () => {
    const all: JoinAction[] = ["connect", "connect-again", "confirm-host", "send-key", "name", "retry", "repaste", "none"];
    deepStrictEqual(
      all.filter((action) => askShownOf(action)),
      ["connect-again", "retry"],
    );
  });
});

describe("点开一台存下的：三种之一", () => {
  it("有一格红：错的那一种（终端与再试一次）", () => {
    strictEqual(savedBodyOf(links(["ok", "ok", "ok", "ok", "broken"]), reached()), "broken");
    strictEqual(savedBodyOf(links(["broken", "ok", "ok", "ok", "ok"]), undefined), "broken");
  });

  it("只差名字、而且这次连上了能起：起名字", () => {
    strictEqual(savedBodyOf(links(["ok", "ok", "ok", "todo", "ok"]), reached({ me: false })), "name");
    strictEqual(savedBodyOf(links(["ok", "ok", "ok", "todo", "ok"]), undefined), "healthy");
    strictEqual(savedBodyOf(links(["ok", "ok", "ok", "todo", "ok"]), reached({ python3: false })), "healthy");
  });

  it("其余：成员、线路、详情三行", () => {
    strictEqual(savedBodyOf(links(["ok", "ok", "ok", "ok", "ok"]), reached()), "healthy");
    strictEqual(savedBodyOf(links(["ok", "ok", "ok", "ok", "todo"]), undefined), "healthy");
  });
});

describe("行头", () => {
  it("五个格子读屏读成 n/5 加每一格的名字与状态", () => {
    strictEqual(
      linksLabelOf(links(["ok", "ok", "ok", "todo", "broken"]), rows),
      "3/5。连得上：成立；是这台：成立；它认识你：成立；你有名字：还没做到；那边的智能体能用：现在不成立",
    );
  });

  it("没有名字的新一行写「新的互联电脑」，而且是浅色的那一种", () => {
    deepStrictEqual(rowNameOf(null, rows), { text: "新的互联电脑", placeholder: true });
    deepStrictEqual(rowNameOf("  ", en.cloud.rows), { text: en.cloud.rows.newName, placeholder: true });
    deepStrictEqual(rowNameOf("gpubox", rows), { text: "gpubox", placeholder: false });
  });
});

describe("成员那一行说的话", () => {
  const person = (id: string, name: string, manager = false): CloudMember => ({ id, name, manager, mayInvite: false, hasKey: true });

  it("我在最前写「你」，管理员带标注，最多三个名字，其余说另几人", () => {
    const people = [person("a", "周宁"), person("b", "陈一", true), person("me", "林夕"), person("c", "吴桐"), person("d", "赵乐")];
    strictEqual(membersSummaryOf(people, "me", rows), "你、陈一（管理员）、周宁，另 2 人");
    strictEqual(membersSummaryOf(people.slice(0, 2), null, rows), "陈一（管理员）、周宁");
  });

  it("名册还读不到", () => {
    strictEqual(membersSummaryOf([], "me", rows), rows.noMembers);
  });
});

describe("加一台那一行接上 V0：每一次量、试都带着 run，失败也收尾", () => {
  const source = readFileSync(new URL("./JoinCloudComputer.tsx", import.meta.url), "utf8");

  it("lineInvitation / lineCheck / addNamed / lineJoin 都带 run；lineInvitation 只量加入走的那条与没试过的几条，joinedOver 是加入走的那条", () => {
    ok(source.includes("const measured = linesToMeasure(invited.lines, joinFailed.current, lineSsh);"));
    ok(source.includes(".lineInvitation({ lines: measured, fingerprints: invited.fingerprints, joinedOver: lineSsh, run: follow.run })"));
    ok(source.includes("const order = measured.map("));
    ok(source.includes("joinFailed.current = failedTries(result.tries);"));
    strictEqual(source.match(/\.lineCheck\(relay \? \{ ssh: lineSsh, relay: true, run: follow\.run \} : \{ ssh: lineSsh, run: follow\.run \}\)/g)?.length, 1);
    ok(source.includes("identity, run: props.addRun() })"));
    ok(source.includes(".lineJoin({ lines, fingerprints: target.fingerprints, run: follow.run })"));
  });

  it("没加完的那台换一条线路：先告诉上面换了地址，先存新的再忘旧的（中间不会少了这一行）", () => {
    ok(/onMoved\?\.\(from\.ssh, next\.ssh\);\s*const record = pendingRecordOf\(\{ \.\.\.startProgress\(\), target: next \}\);\s*\(record === null \? Promise\.resolve\(\) : api\.remoteSetup\.pendingSave\(record\)\)\s*\.then\(\(\) => api\.remoteSetup\.pendingForget\(\{ ssh: from\.ssh \}\)\)/.test(source));
    ok(source.includes('if (resumeStartOf(target) === "join") joinOver(target, (next) => (sameSshAddress(next.ssh, target.ssh) ? run(target, false) : moveTo(target, next)));'));
    ok(source.includes("else run(target, false, true);"));
    ok(source.includes("invitedMeasure: lineSsh !== null && invitation.current !== null"));
  });

  it("invoke 失败：量的那一次补一个 end，试线路的那一次照样收尾、退回第一条", () => {
    ok(/const failed = \(\): void => \{\s*follow\.stop\(\);\s*if \(live\) setMeasure\(\(before\) => measureStep\(before \?\? NO_MEASURE, \{ type: "end", cancelled: false \}\)\);/.test(source));
    ok(source.includes(".catch(() => settle(target));"));
    ok(/const settle = \(next: JoinTarget\): void => \{\s*follow\.stop\(\);\s*setJoin\(\(before\) => joinStep\(before \?\? NO_JOIN, \{ type: "end", cancelled: false \}\)\);/.test(source));
  });
});

describe("没加完的那台换了地址，行的 key 不变", () => {
  it("新地址的 key 指回最初那一行的；再换一次还是最初那个", () => {
    const first = withMove(new Map(), "dev@teamhost", "dev@relay.example.net:2231");
    strictEqual(keyAfterMove(first, addressKey("dev@relay.example.net:2231")), addressKey("dev@teamhost"));
    const second = withMove(first, "dev@relay.example.net:2231", "dev@other.example.net");
    strictEqual(keyAfterMove(second, addressKey("dev@other.example.net")), addressKey("dev@teamhost"));
    strictEqual(keyAfterMove(second, addressKey("dev@nokey-box")), addressKey("dev@nokey-box"));
  });

  it("地址没变不记", () => {
    const none = new Map<string, string>();
    strictEqual(withMove(none, "dev@teamhost", "dev@teamhost"), none);
  });

  it("页面按它来定 key、点开的状态与 body id", () => {
    const page = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    ok(page.includes("const keyOf = (subject: RowSubject): string => keyAfterMove(moved, rowKey(subject));"));
    ok(page.includes("const key = keyOf(subject);"));
    ok(page.includes("const bodyId = `cl-body-${props.rowId}`;"));
    ok(page.includes("onMoved={props.onMoved}"));
  });
});

describe("行按第一次画出来的先后排", () => {
  const id = (key: string): string => key;

  it("第一次就是平常的顺序；新来的接在后面", () => {
    const first = withSeen([], ["a", "b", "c"]);
    deepStrictEqual(bySeen(["a", "b", "c"], id, first), ["a", "b", "c"]);
    const more = withSeen(first, ["a", "b", "c", "d"]);
    deepStrictEqual(more, ["a", "b", "c", "d"]);
  });

  it("换了线路的那台（列表里挪到了最后，key 不变）留在原处", () => {
    const seen = withSeen([], ["gpubox", "teamhost", "nokey-box"]);
    deepStrictEqual(bySeen(["gpubox", "nokey-box", "teamhost"], id, withSeen(seen, ["gpubox", "nokey-box", "teamhost"])), ["gpubox", "teamhost", "nokey-box"]);
  });

  it("没有新来的时 seen 不换（不重画）；没见过的排在见过的后面、彼此照原来的先后", () => {
    const seen = withSeen([], ["a", "b"]);
    strictEqual(withSeen(seen, ["b", "a"]), seen);
    deepStrictEqual(withSeen([], ["a", "a", "b"]), ["a", "b"]);
    deepStrictEqual(bySeen(["y", "b", "x", "a"], id, seen), ["a", "b", "y", "x"]);
  });

  it("页面按它排", () => {
    const page = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    ok(page.includes("seen.current = withSeen(seen.current, listed.map(keyOf));"));
    ok(page.includes("const subjects = bySeen(listed, keyOf, seen.current);"));
  });
});
