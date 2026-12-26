import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { claudeCodeUsableOf, computerLinks, type LinkOptions, type LinkSubject } from "./remote-links.ts";
import type { CloudComputer, CloudLoginDir, CloudPendingAddition, CloudProbe, CloudUnreachable } from "./remote-setup.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const ME = { id: "a".repeat(32), name: "Alex" };
const USABLE: CloudLoginDir = { dir: "/home/dev/.claude", state: "usable", expiresAt: 1 };

function reachable(over: Partial<Reachable> = {}): Reachable {
  return { reachable: true, me: ME, people: [], home: "/home/dev", claudePath: "/usr/local/bin/claude", python3: true, os: "linux", loginDirs: [USABLE], loginDir: USABLE, ...over };
}

function down(reason: CloudUnreachable): CloudProbe {
  return { reachable: false, reason, detail: "ssh said so" };
}

function computer(over: Partial<CloudComputer> = {}): CloudComputer {
  return { id: "labbox", name: "labbox", ssh: "dev@labbox", claudeConfigDir: null, me: ME, roster: null, ...over };
}

function pending(over: Partial<CloudPendingAddition> = {}): CloudPendingAddition {
  return { ssh: "dev@newbox", name: "newbox", fingerprints: [], verified: null, ...over };
}

/** 五格写成一行：o = ok，x = broken，. = todo；后面跟着各格的 reason */
function row(subject: LinkSubject, options?: LinkOptions): string {
  const result = computerLinks(subject, options);
  const marks = result.links.map((link) => (link.state === "ok" ? "o" : link.state === "broken" ? "x" : ".")).join("");
  const reasons = result.links.map((link) => (link.ownModel === true ? "own-model" : (link.reason ?? "-"))).join(" ");
  return `${marks} ${reasons} first=${String(result.firstNotOk)} ok=${String(result.okCount)}`;
}

const saved = (probe: CloudProbe | null, over: Partial<CloudComputer> = {}, lastReachable?: Reachable): LinkSubject => ({
  kind: "saved",
  computer: computer(over),
  probe,
  ...(lastReachable === undefined ? {} : { lastReachable }),
});

describe("五个环节：存着的这台", () => {
  test("刚探过、样样都好：五个 ok，first 是 null", () => {
    assert.equal(row(saved(reachable())), "ooooo - - - - - first=null ok=5");
    const links = computerLinks(saved(reachable())).links.map((link) => link.id);
    assert.deepEqual(links, ["reachable", "host", "admitted", "named", "agent"]);
  });

  test("连不上：第一格红、带原因；后面几格按上次连上时的", () => {
    for (const reason of ["timeout", "refused", "not-found", "unknown"] as const) {
      assert.equal(row(saved(down(reason), {}, reachable())), `xoooo ${reason} - - - - first=0 ok=4`);
    }
  });

  test("连不上、这次运行里没连上过：前四格按存着的（起名经过了前三环），智能体那格空", () => {
    assert.equal(row(saved(down("timeout"))), "xooo. timeout - - - - first=0 ok=3");
    assert.equal(row(saved(down("timeout"), { me: null })), "xoo.. timeout - - - - first=0 ok=2");
  });

  test("连不上，上次连上时智能体就不能用：照上次的标红", () => {
    assert.equal(row(saved(down("refused"), {}, reachable({ python3: false }))), "xooox refused - - - no-python3 first=0 ok=3");
  });

  test("主机密钥变了：第二格红；本机没记着它的主机密钥：也是第二格红", () => {
    assert.equal(row(saved(down("host-key-changed"), {}, reachable())), "oxooo - host-key-changed - - - first=1 ok=4");
    assert.equal(row(saved(down("host-key"), {}, reachable())), "oxooo - host-key - - - first=1 ok=4");
  });

  test("那边不认本机的钥：第三格红", () => {
    assert.equal(row(saved(down("no-key"), {}, reachable())), "ooxoo - - no-key - - first=2 ok=4");
  });

  test("还没起名：第四格空；探测说名册里没有我（被移除了）也是空", () => {
    assert.equal(row(saved(reachable({ me: null }), { me: null })), "ooo.o - - - - - first=3 ok=4");
    assert.equal(row(saved(reachable({ me: null }))), "ooo.o - - - - - first=3 ok=4");
  });

  test("没有 python3：名字查不了，按本机存着的；智能体那格红", () => {
    assert.equal(row(saved(reachable({ python3: false, me: null, people: [] }))), "oooox - - - - no-python3 first=4 ok=4");
    assert.equal(row(saved(reachable({ python3: false, me: null }), { me: null })), "ooo.x - - - - no-python3 first=3 ok=3");
  });

  test("智能体：没装 Claude、登录过期（指定的目录过期 / 自动且候选全过期）红；看不出登录了没有是 ok 带 login-unknown", () => {
    assert.equal(row(saved(reachable({ claudePath: null }))), "oooox - - - - no-claude first=4 ok=4");
    const expired: CloudLoginDir = { dir: "/home/dev/.claude", state: "expired", expiresAt: 1 };
    assert.equal(row(saved(reachable({ loginDirs: [expired], loginDir: expired }))), "oooox - - - - login-expired first=4 ok=4");
    assert.equal(row(saved(reachable({ loginDirs: [expired], loginDir: null }))), "oooox - - - - login-expired first=4 ok=4");
    const unknown: CloudLoginDir = { dir: "/home/dev/.claude", state: "unknown", expiresAt: null };
    assert.equal(row(saved(reachable({ loginDirs: [unknown], loginDir: unknown }))), "ooooo - - - - login-unknown first=null ok=5");
    assert.equal(row(saved(reachable({ loginDirs: [], loginDir: null }))), "ooooo - - - - login-unknown first=null ok=5");
  });

  test("没有 python3 排在没有 Claude 前面：两样都缺说的是 python3", () => {
    assert.equal(computerLinks(saved(reachable({ python3: false, claudePath: null }))).links[4]?.reason, "no-python3");
  });

  test("还没探过：有名字是前四格 ok、智能体空；名册缓存（上次连上时读的）里没有我就算没名字", () => {
    assert.equal(row(saved(null)), "oooo. - - - - - first=4 ok=4");
    assert.equal(row(saved(null, { me: null })), "ooo.. - - - - - first=3 ok=3");
    const roster = { people: [{ id: "b".repeat(32), name: "Sam", manager: true, mayInvite: false, hasKey: true }], seenAt: 1, os: "linux" as const };
    assert.equal(row(saved(null, { roster })), "ooo.. - - - - - first=3 ok=3");
    const withMe = { ...roster, people: [...roster.people, { ...ME, manager: false, mayInvite: false, hasKey: true }] };
    assert.equal(row(saved(null, { roster: withMe })), "oooo. - - - - - first=4 ok=4");
  });

  test("探到了就不看上次的：这次智能体好了，上次的坏结果不算", () => {
    assert.equal(row(saved(reachable(), {}, reachable({ claudePath: null }))), "ooooo - - - - - first=null ok=5");
  });
});

describe("五个环节：还没加完的", () => {
  const half = (addition: CloudPendingAddition, probe: CloudProbe | null): LinkSubject => ({ kind: "pending", addition, probe });

  test("第 1 步：还没核过主机密钥、没探过：五格都空", () => {
    assert.equal(row(half(pending(), null)), "..... - - - - - first=0 ok=0");
  });

  test("第 1 步：连不上：第一格红，后面空", () => {
    assert.equal(row(half(pending(), down("timeout"))), "x.... timeout - - - - first=0 ok=0");
    assert.equal(row(half(pending({ verified: "invitation" }), down("not-found"))), "xo... not-found - - - - first=0 ok=1");
  });

  test("第 2 步：连上了、本机还没记它的主机密钥：第二格空（等人核对），不是红", () => {
    assert.equal(row(half(pending(), down("host-key"))), "o.... - - - - - first=1 ok=1");
  });

  test("第 2 步：出示的不是记着的那把：第二格红", () => {
    assert.equal(row(half(pending(), down("host-key-changed"))), "ox... - host-key-changed - - - first=1 ok=1");
  });

  test("第 3 步：核过了、没探：前两格 ok；那边还不认本机的钥：第三格空（等人让它认识你）", () => {
    assert.equal(row(half(pending({ verified: "manual" }), null)), "oo... - - - - - first=2 ok=2");
    assert.equal(row(half(pending({ verified: "known" }), down("no-key"))), "oo... - - - - - first=2 ok=2");
    assert.equal(row(half(pending(), down("no-key"))), "oo... - - - - - first=2 ok=2");
  });

  test("第 4 步：进去了、还没起名：第四格空；智能体好的也先空，看出不能用的标红", () => {
    assert.equal(row(half(pending({ verified: "known" }), reachable({ me: null }))), "ooo.. - - - - - first=3 ok=3");
    assert.equal(row(half(pending({ verified: "known" }), reachable({ me: null, python3: false }))), "ooo.x - - - - no-python3 first=3 ok=3");
    assert.equal(row(half(pending(), reachable({ me: null, claudePath: null }))), "ooo.x - - - - no-claude first=3 ok=3");
  });
});

describe("那边的智能体：这台设备有能在互联电脑上跑的模型服务", () => {
  const own = { ownModel: true };
  const expired: CloudLoginDir = { dir: "/home/dev/.claude", state: "expired", expiresAt: 1 };

  test("这个账号没装 Claude Code：有我自己的模型就是绿的，带 own-model；没有的人照样红", () => {
    assert.equal(row(saved(reachable({ claudePath: null })), own), "ooooo - - - - own-model first=null ok=5");
    assert.equal(row(saved(reachable({ claudePath: null })), { ownModel: false }), "oooox - - - - no-claude first=4 ok=4");
    assert.equal(row(saved(reachable({ claudePath: null }))), "oooox - - - - no-claude first=4 ok=4");
  });

  test("Claude Code 登录过期：有我自己的模型也算能用", () => {
    assert.equal(row(saved(reachable({ loginDirs: [expired], loginDir: expired })), own), "ooooo - - - - own-model first=null ok=5");
  });

  test("没有 python3：我的模型也跑不了，照样红", () => {
    assert.equal(row(saved(reachable({ python3: false })), own), "oooox - - - - no-python3 first=4 ok=4");
  });

  test("Claude Code 本来就能用：不说 own-model", () => {
    assert.equal(row(saved(reachable()), own), "ooooo - - - - - first=null ok=5");
    const unknown: CloudLoginDir = { dir: "/home/dev/.claude", state: "unknown", expiresAt: null };
    assert.equal(row(saved(reachable({ loginDirs: [unknown], loginDir: unknown })), own), "ooooo - - - - login-unknown first=null ok=5");
  });

  test("连不上时按上次连上的算，也认我的模型", () => {
    assert.equal(row(saved(down("timeout"), {}, reachable({ claudePath: null })), own), "xoooo timeout - - - own-model first=0 ok=4");
  });

  test("还没加完的：没装 Claude Code、有我的模型时不标红，等起名后再算", () => {
    const half: LinkSubject = { kind: "pending", addition: pending(), probe: reachable({ me: null, claudePath: null }) };
    assert.equal(row(half, own), "ooo.. - - - - - first=3 ok=3");
    assert.equal(row(half), "ooo.x - - - - no-claude first=3 ok=3");
  });

  test("claudeCodeUsableOf：只看 Claude Code 本身，不看我的模型", () => {
    assert.equal(claudeCodeUsableOf(reachable()), true);
    assert.equal(claudeCodeUsableOf(reachable({ loginDirs: [], loginDir: null })), true);
    assert.equal(claudeCodeUsableOf(reachable({ claudePath: null })), false);
    assert.equal(claudeCodeUsableOf(reachable({ loginDirs: [expired], loginDir: expired })), false);
    assert.equal(claudeCodeUsableOf(reachable({ python3: false })), false);
  });
});
