import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { relayTunnelUnit, type RelayTunnelTarget } from "../../../../shared/remote-relay.ts";
import type { CloudComputer, CloudRelayDraft } from "../../../../shared/remote-setup.ts";
import type { CloudTeams } from "../../../../shared/remote-team.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  passwordOffTerminal,
  RELAY_SUGGESTED,
  relayDraftWithSuggestions,
  relayKeyFact,
  relayOwnerRequest,
  relayPrepareNeedOf,
  relaySetupPlan,
  relayTunnelFact,
  sudoLoginOf,
  sudoRefusalOf,
  type RelaySetupFacts,
  type SudoLoginRefusal,
  type RelaySetupPlan,
  type RelayStepId,
} from "./relay-setup.ts";
import { passwordOffRemote } from "./relay-prepare.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";
import { loopbackAuthCommand, relayKeyCommand, relayTunnelCommand, relayTunnelFull } from "./route-guide.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
const DRAFT: CloudRelayDraft = { host: "relay.example.net", port: "2222", account: "tunnel", sshPort: "", side: "owner" };
const TARGET: RelayTunnelTarget = { relay: { host: "relay.example.net", port: 2222, account: "tunnel" }, relaySshPort: 22, sshdPort: 22 };

function facts(change: Partial<RelaySetupFacts> = {}): RelaySetupFacts {
  return {
    auth: { state: "off", methods: ["publickey"] },
    key: { state: "made", publicKey: KEY },
    draft: DRAFT,
    copied: { message: true, reply: true },
    tunnel: { state: "unknown" },
    line: { state: "idle" },
    os: "linux",
    ssh: "dev@192.168.1.20",
    sudoLogin: { state: "known", ssh: "dev@192.168.1.20" },
    ...change,
  };
}

function plan(change: Partial<RelaySetupFacts> = {}): RelaySetupPlan {
  return relaySetupPlan(facts(change), en.cloud);
}

function states(p: RelaySetupPlan): string[] {
  return p.steps.map((step) => `${step.id}:${step.status.state}`);
}

function need(p: RelaySetupPlan, id: RelayStepId) {
  const step = p.steps.find((each) => each.id === id);
  ok(step !== undefined && step.status.state === "current", `${id} is not current: ${JSON.stringify(step)}`);
  return step.status.need;
}

describe("给中转站主人的那一条消息", () => {
  for (const [lang, m] of [
    ["en", en.cloud.relaySetup],
    ["zh", zh.cloud.relaySetup],
  ] as const) {
    it(`${lang}：账号、端口、真的公钥行、GatewayPorts 那段、防火墙与安全组、要回什么，一样不少；没有占位`, () => {
      const text = relayOwnerRequest(m, DRAFT, KEY);
      ok(text !== null);
      ok(text.includes(`restrict,port-forwarding,permitlisten="2222" ${KEY}`), "受限的那一行公钥");
      ok(text.includes("Match User tunnel\n    AllowTcpForwarding remote\n    GatewayPorts yes"), "sshd 那一段");
      ok(text.includes("relay.example.net"));
      ok(text.includes("~tunnel/.ssh/authorized_keys"));
      ok(text.includes(lang === "en" ? "Open TCP port 2222 in the server's firewall and in your hosting provider's security group" : "防火墙和云厂商的安全组里都放行 2222 端口"), "防火墙与安全组");
      ok(text.includes("Orbita") && text.includes("Claude Code") && text.includes(lang === "en" ? "Nothing needs to be installed" : "什么都不用装"), "说清楚什么都不用装");
      ok(text.includes("22"), "问服务器自己的 ssh 端口");
      ok(text.includes(lang === "en" ? "teammates" : "队友") && !/colleague|同事|同伴|peer/i.test(text), "人叫队友");
      ok(!text.includes("<"), `留了占位：${text}`);
    });
  }

  it("还不知道地址：不写地址；端口按数值写", () => {
    const text = relayOwnerRequest(en.cloud.relaySetup, { ...DRAFT, host: "", port: "02222" }, KEY);
    ok(text !== null);
    ok(text.includes("set up a relay on your server?"));
    ok(text.includes('permitlisten="2222"'));
  });

  it("出不了的：公钥不是规范的一行（私钥、多行、带选项）、账号或端口不合格", () => {
    const m = en.cloud.relaySetup;
    strictEqual(relayOwnerRequest(m, DRAFT, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc"), null);
    strictEqual(relayOwnerRequest(m, DRAFT, `${KEY}\n${KEY}`), null);
    strictEqual(relayOwnerRequest(m, DRAFT, `restrict ${KEY}`), null);
    strictEqual(relayOwnerRequest(m, { ...DRAFT, account: "Root" }, KEY), null);
    strictEqual(relayOwnerRequest(m, { ...DRAFT, account: "" }, KEY), null);
    strictEqual(relayOwnerRequest(m, { ...DRAFT, port: "70000" }, KEY), null);
    strictEqual(relayOwnerRequest(m, { ...DRAFT, port: "" }, KEY), null);
  });

  it("没填的账号与端口先用建议值", () => {
    deepStrictEqual(relayDraftWithSuggestions({ host: "", port: " ", account: "", sshPort: "" }), { host: "", port: RELAY_SUGGESTED.port, account: RELAY_SUGGESTED.account, sshPort: "" });
    deepStrictEqual(relayDraftWithSuggestions(DRAFT), DRAFT);
  });
});

describe("步骤：Orbita 自己装", () => {
  it("顺序：只收钥匙 → 转发钥匙 → 发消息 → 填回来的 → 装转发 → 存成线路", () => {
    deepStrictEqual(
      plan().steps.map((step) => [step.id, step.by]),
      [
        ["password", "person"],
        ["key", "orbita"],
        ["side", "person"],
        ["message", "person"],
        ["reply", "person"],
        ["tunnel", "orbita"],
        ["line", "orbita"],
      ],
    );
  });

  it("一路走下去：每次只有一步是当前的", () => {
    const empty = { host: "", port: "", account: "", sshPort: "", side: "owner" as const };
    const p0 = plan({ auth: { state: "checking" }, key: { state: "unknown" }, draft: empty, copied: {} });
    deepStrictEqual(states(p0), ["password:current", "key:not-yet", "side:done", "message:not-yet", "reply:not-yet", "tunnel:not-yet", "line:not-yet"]);
    deepStrictEqual(need(p0, "password"), { kind: "wait" });
    const p1 = plan({ key: { state: "unknown" }, draft: empty, copied: {} });
    strictEqual(p1.current, "key");
    deepStrictEqual(need(p1, "key"), { kind: "make-key" });
    deepStrictEqual(need(plan({ key: { state: "making" }, draft: empty, copied: {} }), "key"), { kind: "wait" });
    const p2 = plan({ draft: empty, copied: {} });
    deepStrictEqual(need(p2, "message"), { kind: "choose", bad: { port: true, account: true } });
    const p3 = plan({ draft: { ...empty, account: "tunnel", port: "2222" }, copied: {} });
    const sent = need(p3, "message");
    ok(sent.kind === "send-message" && sent.text.includes(KEY));
    const p4 = plan({ draft: { ...empty, account: "tunnel", port: "2222" }, copied: { message: true } });
    strictEqual(p4.current, "reply");
    strictEqual(p4.canTest, false);
    const p5 = plan();
    strictEqual(p5.current, "tunnel");
    deepStrictEqual(need(p5, "tunnel"), { kind: "install-tunnel" });
    deepStrictEqual(p5.target, TARGET);
    deepStrictEqual(need(plan({ tunnel: { state: "working" } }), "tunnel"), { kind: "wait" });
    const p6 = plan({ tunnel: { state: "report", tunnel: { state: "running", target: TARGET, atBoot: true } } });
    strictEqual(p6.current, "line");
    deepStrictEqual(need(p6, "line"), { kind: "test" });
    strictEqual(p6.canTest, true);
    const p7 = plan({ tunnel: { state: "report", tunnel: { state: "running", target: TARGET, atBoot: true } }, line: { state: "done", result: { outcome: "match", address: "dev@relay.example.net:2222" } } });
    strictEqual(p7.current, null);
    ok(p7.steps.every((step) => step.status.state === "done"));
    strictEqual(p7.canTest, false);
  });

  it("填回来的地址也算消息发过了；字段不合格时说哪一格", () => {
    strictEqual(plan({ copied: { reply: true } }).steps.find((step) => step.id === "message")?.status.state, "done");
    const p = plan({ draft: { ...DRAFT, host: "-bad", sshPort: "x" }, copied: {} });
    deepStrictEqual(need(p, "message").kind, "send-message");
    const replied = plan({ draft: { ...DRAFT, host: "-bad", sshPort: "x" }, copied: { message: true } });
    deepStrictEqual(need(replied, "reply"), { kind: "fill-reply", bad: { host: true, port: false, account: false, sshPort: true, login: false } });
  });

  it("回话要人说填好了才算：地址一个字母也合格，敲着的时候这一步不收起来", () => {
    const typing = plan({ draft: { ...DRAFT, host: "r" }, copied: { message: true } });
    strictEqual(typing.current, "reply");
    deepStrictEqual(need(typing, "reply"), { kind: "fill-reply", bad: { host: false, port: false, account: false, sshPort: false, login: false } });
    strictEqual(plan({ draft: { ...DRAFT, host: "r" }, copied: { message: true, reply: true } }).current, "tunnel");
    strictEqual(plan({ draft: { ...DRAFT, host: "-bad" }, copied: { message: true, reply: true } }).current, "reply");
  });

  it("还收密码登录：第一步要人关，装转发与存线路挡着（说为什么），别的照常往下", () => {
    const p = plan({ auth: { state: "on", methods: ["publickey", "password"] } });
    const first = need(p, "password");
    deepStrictEqual(first, { kind: "password-off", command: passwordOffRemote(en.cloud.passwordOff), login: "dev@192.168.1.20" });
    deepStrictEqual(p.steps.find((step) => step.id === "tunnel")?.status, { state: "blocked", reason: "password-on", detail: "publickey, password" });
    deepStrictEqual(p.steps.find((step) => step.id === "line")?.status, { state: "blocked", reason: "password-on", detail: "publickey, password" });
    strictEqual(p.canTest, false);
  });

  describe("关密码要 root：经哪个登录去", () => {
    const TEAM_ID = "tm-0123456789abcdef";
    const MADE = "orbita-01234567@192.0.2.20";
    const ON = { auth: { state: "on" as const, methods: ["publickey", "password"] } };
    const computer = (id: string, ssh: string): Pick<CloudComputer, "id" | "ssh"> => ({ id, ssh });
    const team = (localIds: string[], provisional = false): CloudTeams => ({
      teams: [
        {
          id: provisional ? "pv-host" : TEAM_ID,
          name: "lab",
          members: [],
          computers: localIds.map((localId, at) => ({ id: `pc-00000000000${String(at)}`, name: localId, account: null, addresses: [], localId, contact: { state: "not-set-up" } })),
          removals: [],
          conflicts: [],
          invites: [],
          me: null,
          seenAt: null,
          ...(provisional ? { provisional: true as const } : {}),
        },
      ],
    });
    const offNeed = (input: Parameters<typeof sudoLoginOf>[0]) => {
      const sudoLogin = sudoLoginOf(input);
      const first = need(plan({ ...ON, ssh: input.computer.ssh, sudoLogin }), "password");
      ok(first.kind === "password-off");
      return { sudoLogin, first, posix: passwordOffTerminal(first, "posix") };
    };
    const target = (command: string | null): string | undefined => command?.split(" \\\n")[0]?.split(" ").at(-1);

    it("个人登录的电脑（不在哪个团队里，或只在升级前拼出来的那种团队里）：照旧经 computer.ssh", () => {
      for (const teams of [{ teams: [] }, team(["pc"], true)]) {
        const { first, posix } = offNeed({ computer: computer("pc", "dev@192.0.2.20"), computers: [], teams, typed: "" });
        strictEqual(first.login, "dev@192.0.2.20");
        strictEqual(target(posix), "dev@192.0.2.20");
      }
    });

    it("团队账号、本机另一台记着人自己在同一台电脑上的登录：经那个登录，不经团队账号", () => {
      const own = computer("mine", "alex@192.0.2.20");
      const { first, posix } = offNeed({ computer: computer("pc", MADE), computers: [computer("pc", MADE), own, computer("far", "alex@192.0.2.99")], teams: team(["pc"]), typed: "" });
      strictEqual(first.login, "alex@192.0.2.20");
      strictEqual(target(posix), "alex@192.0.2.20");
    });

    it("团队账号、人自己的登录不知道：问；填上之后经填的那个", () => {
      const asked = offNeed({ computer: computer("pc", MADE), computers: [], teams: team(["pc"]), typed: "" });
      deepStrictEqual(asked.sudoLogin, { state: "ask", account: "orbita-01234567", refused: null });
      strictEqual(asked.first.login, null);
      const typed = offNeed({ computer: computer("pc", MADE), computers: [], teams: team(["pc"]), typed: " alex@192.0.2.20 " });
      strictEqual(typed.first.login, "alex@192.0.2.20");
      ok(typed.posix?.startsWith("ssh -t -- alex@192.0.2.20 "), typed.posix ?? "");
    });

    it("凭邀请码加入、在那台电脑上没有自己登录的人：没有命令（界面上只有那一句和「再查一次」）", () => {
      const { first, posix } = offNeed({ computer: computer("pc", MADE), computers: [computer("pc", MADE)], teams: team(["pc"]), typed: "" });
      strictEqual(first.login, null);
      strictEqual(posix, null);
    });

    it("填的是团队账号本身、或不是地址：不出命令，说为什么", () => {
      deepStrictEqual(sudoLoginOf({ computer: computer("pc", MADE), computers: [], teams: team(["pc"]), typed: MADE }), { state: "ask", account: "orbita-01234567", refused: "team" });
      deepStrictEqual(sudoLoginOf({ computer: computer("pc", MADE), computers: [], teams: team(["pc"]), typed: "192.0.2.20" }), { state: "ask", account: "orbita-01234567", refused: "no-account" });
      deepStrictEqual(sudoLoginOf({ computer: computer("pc", MADE), computers: [], teams: team(["pc"]), typed: "alex@192.0.2.20:99999" }), { state: "ask", account: "orbita-01234567", refused: "port" });
    });

    it("填的登录不是这台电脑的地址（别的主机、同一主机别的端口）：不出命令，说不是这台；地址的比法与找本机另一台记着的登录相同", () => {
      for (const typed of ["alex@198.51.100.7", "alex@192.0.2.20:2201", "alex@192.0.2.200"]) {
        const { sudoLogin, first, posix } = offNeed({ computer: computer("pc", MADE), computers: [], teams: team(["pc"]), typed });
        deepStrictEqual(sudoLogin, { state: "ask", account: "orbita-01234567", refused: "elsewhere" }, typed);
        strictEqual(first.login, null, typed);
        strictEqual(posix, null, typed);
      }
      const ported = computer("pc", "orbita-01234567@192.0.2.20:2201");
      strictEqual(offNeed({ computer: ported, computers: [], teams: team(["pc"]), typed: "alex@192.0.2.20:2201" }).first.login, "alex@192.0.2.20:2201");
      strictEqual(offNeed({ computer: ported, computers: [], teams: team(["pc"]), typed: "alex@192.0.2.20" }).first.login, null);
      strictEqual(offNeed({ computer: ported, computers: [computer("mine", "alex@192.0.2.20")], teams: team(["pc"]), typed: "" }).first.login, null);
      strictEqual(offNeed({ computer: ported, computers: [computer("mine", "alex@192.0.2.20:2201")], teams: team(["pc"]), typed: "" }).first.login, "alex@192.0.2.20:2201");
      const unparsed = offNeed({ computer: computer("pc", "not an address"), computers: [], teams: team(["pc"]), typed: "alex@192.0.2.20" });
      strictEqual(unparsed.first.login, null);
    });

    it("看不出 computer.ssh 能不能 sudo（团队里「用已经建好的」账号、团队还没读到）：按团队的算，问；填回同一个登录也行", () => {
      const existing = offNeed({ computer: computer("pc", "shared@192.0.2.20"), computers: [], teams: team(["pc"]), typed: "" });
      strictEqual(existing.first.login, null);
      const unread = offNeed({ computer: computer("pc", "dev@192.0.2.20"), computers: [], teams: null, typed: "" });
      strictEqual(unread.first.login, null);
      strictEqual(offNeed({ computer: computer("pc", "dev@192.0.2.20"), computers: [], teams: null, typed: "dev@192.0.2.20" }).first.login, "dev@192.0.2.20");
    });

    it("团队读到了、这台不在哪个团队里（或只在升级前拼出来的团队里），登录却是 Orbita 建的团队账号：照样问，不经它", () => {
      for (const teams of [{ teams: [] }, team(["pc"], true)]) {
        const { sudoLogin, first, posix } = offNeed({ computer: computer("pc", MADE), computers: [], teams, typed: "" });
        deepStrictEqual(sudoLogin, { state: "ask", account: "orbita-01234567", refused: null });
        strictEqual(first.login, null);
        strictEqual(posix, null);
      }
    });

    it("同一台电脑上另一条记着的也是 Orbita 建的团队账号（团队读到了、那一条不在哪个团队里）：不当成人自己的登录", () => {
      const sibling = computer("other", "orbita-89abcdef@192.0.2.20");
      const { first } = offNeed({ computer: computer("pc", "shared@192.0.2.20"), computers: [computer("pc", "shared@192.0.2.20"), sibling], teams: team(["pc"]), typed: "" });
      strictEqual(first.login, null);
    });

    it("团队账号就是 Orbita 建的那种名字：团队还没读到也认得出", () => {
      deepStrictEqual(sudoLoginOf({ computer: computer("pc", MADE), computers: [computer("mine", "alex@192.0.2.20")], teams: null, typed: "" }), { state: "ask", account: "orbita-01234567", refused: null });
    });
  });

  it("问不出来：给手查的命令（在互联电脑上问本机、端口是它的 sshd 端口）；转发挡着（password-unknown），试连不挡", () => {
    const p = plan({ auth: { state: "unknown", detail: "Connection closed" } });
    const first = need(p, "password");
    deepStrictEqual(first, { kind: "password-check", command: loopbackAuthCommand(22), detail: "Connection closed" });
    const other = need(plan({ auth: { state: "unknown", detail: "x" }, ssh: "dev@192.168.1.20:2201" }), "password");
    ok(other.kind === "password-check" && other.command.endsWith("-p 2201 localhost true"));
    deepStrictEqual(p.steps.find((step) => step.id === "tunnel")?.status, { state: "blocked", reason: "password-unknown", detail: "Connection closed" });
    strictEqual(p.canTest, true);
  });

  it("装上了没连上：带原话；装着的指向别处（或改了字段）：重新装", () => {
    const down = plan({ tunnel: { state: "report", tunnel: { state: "not-connected", target: TARGET, atBoot: true, detail: "Permission denied (publickey)." } } });
    deepStrictEqual(need(down, "tunnel"), { kind: "tunnel-down", detail: "Permission denied (publickey)." });
    const elsewhere = { ...TARGET, relay: { ...TARGET.relay, port: 2300 } };
    deepStrictEqual(need(plan({ tunnel: { state: "report", tunnel: { state: "running", target: elsewhere, atBoot: true } } }), "tunnel"), { kind: "install-tunnel" });
    deepStrictEqual(need(plan({ tunnel: { state: "report", tunnel: { state: "running", target: null, atBoot: null } } }), "tunnel"), { kind: "install-tunnel" });
    deepStrictEqual(need(plan({ tunnel: { state: "report", tunnel: { state: "absent" } } }), "tunnel"), { kind: "install-tunnel" });
    const otherAccount = { ...TARGET, relay: { ...TARGET.relay, account: "fwd" } };
    deepStrictEqual(need(plan({ tunnel: { state: "report", tunnel: { state: "running", target: otherAccount, atBoot: true } } }), "tunnel"), { kind: "install-tunnel" });
  });

  it("这台装不了（没有用户级服务）：这一步换成人跑那一行，复制了就往下", () => {
    const report = { state: "report" as const, tunnel: { state: "unsupported" as const, reason: "no-user-manager" as const, detail: "Failed to connect to bus" } };
    const p = plan({ tunnel: report });
    const step = p.steps.find((each) => each.id === "tunnel");
    strictEqual(step?.by, "person");
    deepStrictEqual(need(p, "tunnel"), { kind: "run-command", command: relayTunnelCommand(TARGET.relay, 22, 22) ?? "", preview: null });
    strictEqual(plan({ tunnel: report, copied: { message: true, reply: true, tunnel: true } }).current, "line");
  });

  it("不是 Linux：不去装，直接给那一行", () => {
    const p = plan({ os: "macos" });
    deepStrictEqual(need(p, "tunnel"), { kind: "run-command", command: relayTunnelCommand(TARGET.relay, 22, 22) ?? "", preview: null });
  });

  it("装失败了（不是旧助手、不是密码）：说原因，可以再试", () => {
    deepStrictEqual(need(plan({ tunnel: { state: "failed", failure: "offline", detail: "timed out" } }), "tunnel"), { kind: "tunnel-failed", failure: "offline", detail: "timed out" });
  });

  it("试连没对上：带结果，留在这一步", () => {
    const result = { outcome: "refused" as const, detail: "Connection refused" };
    const p = plan({ tunnel: { state: "report", tunnel: { state: "running", target: TARGET, atBoot: true } }, line: { state: "done", result } });
    deepStrictEqual(need(p, "line"), { kind: "test-failed", result });
  });

  it("钥匙没生成成：说原因", () => {
    deepStrictEqual(need(plan({ key: { state: "failed", failure: "not-manager", detail: "x" } }), "key"), { kind: "key-failed", failure: "not-manager", detail: "x" });
  });
});

describe("步骤：旧助手退回到给人复制命令", () => {
  it("relay-key 不认得：同样六步同样的次序；钥匙由人生成后贴回来，消息里是真的那一行，没有占位", () => {
    const base = { key: { state: "unavailable" as const }, ssh: "dev@192.168.1.20:2201" };
    const p0 = plan({ ...base, draft: { host: "", port: "", account: "", sshPort: "", side: "owner" }, copied: {} });
    strictEqual(p0.mode, "manual");
    deepStrictEqual(
      p0.steps.map((step) => [step.id, step.by]),
      [
        ["password", "person"],
        ["key", "person"],
        ["side", "person"],
        ["message", "person"],
        ["reply", "person"],
        ["tunnel", "person"],
        ["line", "orbita"],
      ],
    );
    deepStrictEqual(need(p0, "key"), { kind: "paste-key", command: relayKeyCommand() });
    strictEqual(plan({ ...base, pastedKey: "ssh-ed25519 AAAA not-a-key" }).current, "key");
    const pasted = plan({ ...base, pastedKey: KEY, copied: {} });
    const sent = need(pasted, "message");
    ok(sent.kind === "send-message" && sent.text.includes(`permitlisten="2222" ${KEY}`) && !sent.text.includes("<"));
    const p2 = plan({ ...base, pastedKey: KEY });
    const full = relayTunnelFull(TARGET.relay, 22, 2201, "linux");
    deepStrictEqual(need(p2, "tunnel"), { kind: "run-command", command: full ?? "", preview: relayTunnelCommand(TARGET.relay, 22, 2201) });
    strictEqual(p2.canTest, true);
    strictEqual(plan({ ...base, pastedKey: KEY, copied: { message: true, reply: true, tunnel: true } }).current, "line");
  });

  it("relay-tunnel-install 不认得：也退回去", () => {
    strictEqual(plan({ tunnel: { state: "failed", failure: "unavailable", detail: "unknown cmd" } }).mode, "manual");
  });

  it("试连对上了：老几步也全打勾", () => {
    const p = plan({ key: { state: "unavailable" }, line: { state: "done", result: { outcome: "match", address: "dev@relay.example.net:2222" } } });
    ok(p.steps.every((step) => step.status.state === "done"));
  });
});

describe("把调用的结果折成事实", () => {
  it("relayKey：成了、旧助手、别的失败、调用本身抛了", async () => {
    deepStrictEqual(await relayKeyFact(async () => ({ ok: true, publicKey: KEY, created: true })), { state: "made", publicKey: KEY });
    deepStrictEqual(await relayKeyFact(async () => ({ ok: false, failure: "unavailable", detail: "unknown cmd" })), { state: "unavailable" });
    deepStrictEqual(await relayKeyFact(async () => ({ ok: false, failure: "conflict", detail: "x" })), { state: "failed", failure: "conflict", detail: "x" });
    deepStrictEqual(await relayKeyFact(async () => Promise.reject(new Error("bridge gone"))), { state: "failed", failure: "failed", detail: "bridge gone" });
  });

  it("relayTunnelInstall / relayTunnelStatus：报告、失败、抛了", async () => {
    const running = { state: "running" as const, target: TARGET, atBoot: true };
    deepStrictEqual(await relayTunnelFact(async () => ({ ok: true, changed: false, tunnel: running })), { state: "report", tunnel: running });
    deepStrictEqual(await relayTunnelFact(async () => ({ ok: true, tunnel: { state: "absent" } })), { state: "report", tunnel: { state: "absent" } });
    deepStrictEqual(await relayTunnelFact(async () => ({ ok: false, failure: "password-on", detail: "x" })), { state: "failed", failure: "password-on", detail: "x" });
    deepStrictEqual(await relayTunnelFact(async () => Promise.reject(new Error("boom"))), { state: "failed", failure: "failed", detail: "boom" });
  });
});

describe("手装的与 Orbita 装的是同一个服务", () => {
  it("给人复制的那一段里写进服务文件的，就是助手写的那一份", () => {
    for (const [relaySshPort, sshdPort] of [
      [22, 22],
      [2200, 2201],
    ] as const) {
      const full = relayTunnelFull(TARGET.relay, relaySshPort, sshdPort, "linux");
      ok(full !== null);
      const body = /<<'EOF'\n([\s\S]*?)\nEOF/.exec(full)?.[1];
      strictEqual(body, relayTunnelUnit({ relay: TARGET.relay, relaySshPort, sshdPort }));
      ok(full.includes("cat > ~/.config/systemd/user/orbita-relay.service"));
    }
  });
});

describe("关密码那一步的话：关的是谁的", () => {
  it("一句话：要你在终端里关经中转站进来的；局域网与 Tailscale 不受影响；名字与做完后的那一句跟着变（中英）", () => {
    strictEqual(zh.cloud.relaySteps.say.passwordOn("lab-pc"), "要你在终端里关掉 lab-pc 经中转站进来的密码登录，局域网和 Tailscale 里的登录不受影响。");
    strictEqual(
      en.cloud.relaySteps.say.passwordOn("lab-pc"),
      "In the terminal, turn off password logins through the relay on lab-pc; logins on the local network and over Tailscale are not affected.",
    );
    strictEqual(zh.cloud.relaySteps.name.password, "中转站来的只认钥匙");
    strictEqual(zh.cloud.relaySteps.fact.password, "中转站来的已不收密码");
    strictEqual(en.cloud.relaySteps.name.password, "Keys only via the relay");
    strictEqual(en.cloud.relaySteps.fact.password, "Relay logins take keys only");
  });
});

describe("中转站那头谁来配", () => {
  const SELF: CloudRelayDraft = { host: "relay.example.net", port: "2222", account: "tunnel", sshPort: "", side: "self", login: "alex@relay.example.net" };

  it("没选过：钥匙之后先问这一句；哪条路的步骤都还不列", () => {
    const p = plan({ draft: { ...DRAFT, side: undefined }, copied: {} });
    deepStrictEqual(states(p), ["password:done", "key:done", "side:current", "tunnel:not-yet", "line:not-yet"]);
    const manual = plan({ key: { state: "unavailable" }, draft: { ...DRAFT, side: undefined }, copied: {} });
    deepStrictEqual(manual.steps.map((step) => step.id), ["password", "key", "side", "tunnel", "line"]);
    deepStrictEqual(need(p, "side"), { kind: "choose-side" });
  });

  it("旧草稿（没有 side、消息或回话做过）：当作请主人配，不再问", () => {
    strictEqual(plan({ draft: { ...DRAFT, side: undefined }, copied: { message: true } }).current, "reply");
    strictEqual(plan({ draft: { ...DRAFT, side: undefined } }).current, "tunnel");
  });

  it("自己配：消息与回话两步换成一步；那一步给出一段要 sudo 跑的、带转发钥匙的命令", () => {
    const p = plan({ draft: SELF, copied: {} });
    deepStrictEqual(
      p.steps.map((step) => [step.id, step.by]),
      [
        ["password", "person"],
        ["key", "orbita"],
        ["side", "person"],
        ["prepare", "person"],
        ["tunnel", "orbita"],
        ["line", "orbita"],
      ],
    );
    const prepare = need(p, "prepare");
    ok(prepare.kind === "prepare" && prepare.script !== null && prepare.script.includes(`permitlisten="2222" ${KEY}`));
    ok(prepare.kind === "prepare" && prepare.script.includes("ACCOUNT=tunnel"));
    deepStrictEqual(prepare.kind === "prepare" ? prepare.login : null, { account: "alex", host: "relay.example.net" });
  });

  it("转发用的账号就是自己登录用的：当场说，不给命令", () => {
    const prepare = need(plan({ draft: { ...SELF, login: "tunnel@relay.example.net" }, copied: {} }), "prepare");
    ok(prepare.kind === "prepare" && prepare.same && prepare.script === null);
    const other = need(plan({ draft: SELF, copied: {} }), "prepare");
    ok(other.kind === "prepare" && !other.same);
  });

  it("缺了什么就不给命令：登录写错、钥匙还没有、端口或中转站 ssh 端口不合格", () => {
    for (const draft of [
      { ...SELF, login: "" },
      { ...SELF, login: "relay.example.net" },
      { ...SELF, port: "70000" },
      { ...SELF, account: "Bad" },
      { ...SELF, sshPort: "x" },
    ]) {
      const prepare = need(plan({ draft, copied: {} }), "prepare");
      ok(prepare.kind === "prepare" && prepare.script === null, JSON.stringify(draft));
    }
    const noKey = plan({ draft: SELF, copied: {}, key: { state: "unavailable" } });
    const keyFirst = noKey.steps.find((step) => step.id === "key")?.status;
    strictEqual(keyFirst?.state, "current");
  });

  it("人说配好了：常驻转发与试一次照旧，用的是登录里的地址与填的端口、账号、ssh 端口；没说之前不装", () => {
    strictEqual(plan({ draft: SELF, copied: {} }).steps.find((step) => step.id === "tunnel")?.status.state, "not-yet");
    const ready = plan({ draft: { ...SELF, sshPort: "2200" }, copied: { prepared: true } });
    strictEqual(ready.current, "tunnel");
    deepStrictEqual(need(ready, "tunnel"), { kind: "install-tunnel" });
    deepStrictEqual(ready.target, { ...TARGET, relaySshPort: 2200 });
    const installed = plan({ draft: SELF, copied: { prepared: true }, tunnel: { state: "report", tunnel: { state: "running", target: TARGET, atBoot: true } } });
    strictEqual(installed.current, "line");
    strictEqual(plan({ draft: { ...SELF, login: "tunnel@relay.example.net" }, copied: { prepared: true } }).current, "prepare");
  });

  it("转发端口撞上中转站自己的 ssh 端口、或在 1024 以下：两条路都不出命令", () => {
    for (const [port, sshPort] of [["22", ""], ["2200", "2200"], ["80", ""]] as const) {
      const self = relayPrepareNeedOf(facts({ draft: { ...SELF, port, sshPort } }), en.cloud);
      strictEqual(self.script, null, `${port}/${sshPort}`);
      strictEqual(self.bad.port, true);
      const owner = plan({ draft: { ...DRAFT, port, sshPort }, copied: {} });
      deepStrictEqual(need(owner, "message"), { kind: "choose", bad: { port: true, account: false } }, `${port}/${sshPort}`);
      strictEqual(plan({ draft: { ...DRAFT, port, sshPort }, copied: { message: true, reply: true } }).target, null);
    }
  });

  it("点开已经配好的那一步再来：命令照样给（不看这一步做没做完）", () => {
    const done = facts({ draft: SELF, copied: { prepared: true } });
    strictEqual(relaySetupPlan(done, en.cloud).steps.find((step) => step.id === "prepare")?.status.state, "done");
    const again = relayPrepareNeedOf(done, en.cloud);
    ok(again.script !== null && again.script.includes("ACCOUNT=tunnel"));
  });
});

describe("关密码要 root：框下那一句", () => {
  const ALL: Record<SudoLoginRefusal, true> = { invalid: true, port: true, "ipv6-port": true, "no-account": true, team: true, elsewhere: true };

  it("refused 的每一种，中英文都有一句、不空；elsewhere 说出是哪台，team 说出是哪个账号；没拒或已知登录时没有这一句", () => {
    for (const m of [en, zh]) {
      for (const refused of Object.keys(ALL) as SudoLoginRefusal[]) {
        const said = sudoRefusalOf({ state: "ask", account: "orbita-01234567", refused }, "Lab Box", m.cloud);
        ok(said !== null && said.trim() !== "", refused);
      }
      ok(sudoRefusalOf({ state: "ask", account: null, refused: "elsewhere" }, "Lab Box", m.cloud)?.includes("Lab Box"));
      ok(sudoRefusalOf({ state: "ask", account: "orbita-01234567", refused: "team" }, "Lab Box", m.cloud)?.includes("orbita-01234567"));
      strictEqual(sudoRefusalOf({ state: "ask", account: null, refused: "elsewhere" }, "Lab Box", m.cloud), m.cloud.relaySteps.say.loginElsewhere("Lab Box"));
      strictEqual(sudoRefusalOf({ state: "ask", account: null, refused: "port" }, "Lab Box", m.cloud), m.cloud.teamAccount.refused.port);
      strictEqual(sudoRefusalOf({ state: "ask", account: null, refused: null }, "Lab Box", m.cloud), null);
      strictEqual(sudoRefusalOf({ state: "known", ssh: "alex@192.0.2.20" }, "Lab Box", m.cloud), null);
    }
  });

  it("RelaySteps 的框经 sudoRefusalOf 取这一句，组件里不再自己挑", () => {
    const source = readSource(new URL("./RelaySteps.tsx", import.meta.url));
    ok(source.includes("refusal = sudoRefusalOf(sudoLogin, computer.name, t.cloud);"));
    ok(!source.includes("teamAccount.refused["));
    ok(!source.includes("say.teamLogin(") && !source.includes("say.loginElsewhere("));
  });
});
