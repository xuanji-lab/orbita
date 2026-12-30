import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudComputer, CloudProbe } from "../../../../shared/remote-setup.ts";
import type { LineLast, LineMeasured } from "../../../../shared/remote-line.ts";
import { composeQuotedMessage, parseQuotedMessage, type TextQuote } from "../../../../shared/quote.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  askAvailability,
  askCardOf,
  askFactsOf,
  askLineQueries,
  askQuoteOf,
  askRowOf,
  NO_LINES,
  scrubDetail,
  seedAskDraft,
  withAskLines,
  type AskPageState,
} from "./ask-orbita.ts";
import { createAskReporter } from "./ask-orbita-report.ts";
import { computerLinks } from "../../../../shared/remote-links.ts";
import { startProgress, type JoinProgress } from "./join-flow.ts";
import { CLAUDE_INSTALL_ONLY } from "./linked-agent.ts";
import type { InvitationRead } from "../../../../shared/invitation.ts";

const CODE = "1ABCD-EFGH2-JKMNP-QRST3-VWXYZ-45678-9ABCD-EFGH0";
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFake wen@laptop";
const PRIVATE_PATH = "/Users/wen/.ssh/id_ed25519";
const PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----";
const FINGERPRINT = "SHA256:Q2lTZmFrZWZpbmdlcnByaW50Zm9ydGVzdHNvbmx5MDA";

const computer = (over: Partial<CloudComputer> = {}): CloudComputer => ({
  id: "c1",
  name: "gpu-lab",
  ssh: "dev@gpu-lab",
  claudeConfigDir: "/home/dev/.claude-work",
  me: { id: "p1", name: "林雨" },
  roster: null,
  ...over,
});

const reachable: CloudProbe = {
  reachable: true,
  me: { id: "p1", name: "林雨" },
  people: [{ id: "p1", name: "林雨", manager: true, mayInvite: true, hasKey: true }],
  home: "/home/dev",
  claudePath: "/home/dev/.local/bin/claude",
  python3: true,
  os: "linux",
  loginDirs: [{ dir: "/home/dev/.claude-secret-dir", state: "usable", expiresAt: null }],
  loginDir: null,
  invites: [{ id: "0123456789abcdef0123456789abcdef", expiresAt: 1 }],
};

const timeoutDetail = `Load key "${PRIVATE_PATH}": bad permissions\nssh: connect to host gpu-lab port 22: Operation timed out\nConnection closed by 203.0.113.9 port 22`;

function invitation(over: Partial<Extract<InvitationRead, { kind: "ok" }>> = {}): InvitationRead {
  return { kind: "ok", ssh: "dev@gpu-lab", name: "gpu-lab", fingerprints: [FINGERPRINT], unreadableFingerprints: false, source: "invitation", route: "relay", code: CODE, ...over };
}

function addState(progress: JoinProgress, read: InvitationRead = invitation()): Extract<AskPageState, { page: "add" }> {
  return { page: "add", progress, read, codeRun: false, inviteEnd: null, nameProblem: null, line: null };
}

const atVerify: JoinProgress = {
  ...startProgress(),
  target: { ssh: "dev@gpu-lab", name: "gpu-lab", fingerprints: [FINGERPRINT], invited: true, computerId: null },
  outcome: { reachable: false, reason: "timeout", detail: `${timeoutDetail}\n${PUBLIC_KEY}\n${PEM}\ncode ${CODE}` },
};

function neverContains(text: string, ...secrets: string[]): void {
  for (const secret of secrets) ok(!text.includes(secret), `卡里不该有「${secret}」:\n${text}`);
}

describe("问璇玑的卡：加电脑这一页", () => {
  it("带上电脑、地址、第几步、邀请里的指纹与线路、页面上的提示与原话", () => {
    const card = askCardOf(addState(atVerify), zh);
    strictEqual(card.title, "互联 · 加一台互联电脑 · 第 2 步（共 4 步）");
    ok(card.hasError);
    const lines = card.text.split("\n");
    strictEqual(lines[0], "电脑：gpu-lab");
    strictEqual(lines[1], "地址：dev@gpu-lab");
    strictEqual(lines[2], `步骤：第 2 步（共 4 步） · ${zh.cloud.join.step.verify}`);
    ok(card.text.includes(`邀请里的主机指纹：${FINGERPRINT}`));
    ok(card.text.includes("邀请里写的线路：中转站"));
    ok(card.text.includes("带着邀请码（码不在这里）"));
    ok(card.text.includes(`页面上的提示：${zh.cloud.reason.timeout("dev@gpu-lab", false)}`));
    ok(card.text.includes("原话：\n"));
    ok(card.text.includes("  ssh: connect to host gpu-lab port 22: Operation timed out"));
  });

  it("邀请码、私钥、公钥、钥匙文件路径、页面以外的地址，一样都出不来", () => {
    const card = askCardOf(addState(atVerify), zh);
    neverContains(card.text, CODE, CODE.replace(/-/g, ""), PRIVATE_PATH, "id_ed25519", "AAAAC3NzaC1lZDI1NTE5", "BEGIN OPENSSH PRIVATE KEY", "b3BlbnNzaC1rZXktdjE", "203.0.113.9");
    ok(card.text.includes("[邀请码已略去]"));
    ok(card.text.includes("[钥匙文件路径已略去]"));
    ok(card.text.includes("[公钥已略去]"));
    ok(card.text.includes("[私钥已略去]"));
    ok(card.text.includes("[别的地址已略去]"));
    neverContains(askCardOf(addState(atVerify), en).text, CODE, PRIVATE_PATH, "AAAAC3NzaC1lZDI1NTE5", "203.0.113.9");
  });

  it("按邀请码走时前三步收成一行，步数跟着变；码走到头了照页面上的话说", () => {
    const card = askCardOf({ ...addState(atVerify), codeRun: true, inviteEnd: "expired" }, en);
    strictEqual(card.title, "Interconnect · add a linked computer · step 1 of 2");
    ok(card.text.includes(`Step: step 1 of 2 · ${en.cloud.join.inviteStepsLabel}`));
    ok(card.text.includes(`The page says: ${en.cloud.join.inviteGone.expired}`));
  });

  it("还在第 1 步、地址写错了：有错，说页面上那一句", () => {
    const card = askCardOf(addState(startProgress(), { kind: "address-problem", problem: "port" }), en);
    ok(card.hasError);
    ok(card.text.includes(en.cloud.sshPortInvalid));
  });

  it("什么错都没有：hasError 是 false", () => {
    const card = askCardOf(addState(startProgress(), { kind: "empty" }), zh);
    strictEqual(card.hasError, false);
    strictEqual(card.text, `步骤：第 1 步（共 4 步） · ${zh.cloud.join.step.find}`);
  });

  it("贴进来的码换了写法（小写、不带分隔、点号分隔）也认得出是那一串", () => {
    const lower = CODE.replace(/-/g, "").toLowerCase();
    const dotted = CODE.replace(/-/g, ".");
    const card = askCardOf(addState({ ...atVerify, outcome: { reachable: false, reason: "refused", detail: `got ${lower}\nand ${dotted}` } }), zh);
    neverContains(card.text, lower, dotted, CODE.slice(0, 5));
  });

  it("起名那一步的错也擦一遍：钥匙路径与公钥不进卡", () => {
    const card = askCardOf({ ...addState(atVerify), nameProblem: `saving failed: ${PRIVATE_PATH}\n${PUBLIC_KEY}` }, zh);
    neverContains(card.text, PRIVATE_PATH, "AAAAC3NzaC1lZDI1NTE5");
    ok(card.text.includes("saving failed: [钥匙文件路径已略去]"));
  });

  it("主机指纹对不上：原话里的指纹照样带上（指纹不算秘密）", () => {
    const mismatch = `host key read from the server: ${FINGERPRINT} (ED25519)`;
    const card = askCardOf(addState({ ...atVerify, outcome: null, mismatch }), zh);
    ok(card.text.includes(`页面上的提示：${zh.cloud.join.mismatch}`));
    ok(card.text.includes(mismatch));
  });
});

describe("问璇玑的卡：电脑列表", () => {
  const list = (over: Partial<Extract<AskPageState, { page: "list" }>> = {}): AskPageState => ({
    page: "list",
    computers: [
      { computer: computer(), probe: { reachable: false, reason: "timeout", detail: timeoutDetail }, status: "连不上：连接超时。" },
      { computer: computer({ id: "c2", name: "studio", ssh: "dev@10.0.0.8" }), probe: reachable, status: "状态：一切正常" },
    ],
    unfinished: ["labbox"],
    loadError: null,
    editing: null,
    lines: NO_LINES,
    ...over,
  });

  it("每台一行：名字、地址、卡头那句；连不上的带原话", () => {
    const card = askCardOf(list(), zh);
    strictEqual(card.title, "互联 · 电脑列表");
    ok(card.hasError);
    ok(card.text.startsWith("互联电脑（2 台）：\n- gpu-lab · 地址：dev@gpu-lab · 连不上：连接超时。\n  原话：\n"));
    ok(card.text.includes("- studio · 地址：dev@10.0.0.8 · 状态：一切正常"));
    ok(card.text.includes("还没加完：labbox"));
  });

  it("列表页不认识哪串是码：原话里分组写的邀请码照样换掉", () => {
    const other = "ZYXWV-TSRQP-NMKJH-GFEDC-BA987-65432-10ZYX-WVTSR";
    const card = askCardOf(list({ computers: [{ computer: computer(), probe: { reachable: false, reason: "refused", detail: `invite ${other} rejected` }, status: "x" }] }), zh);
    neverContains(card.text, other);
    ok(card.text.includes("invite [邀请码已略去] rejected"));
  });

  it("登录目录、家目录、我的名字、成员名册、邀请 id、Claude 的路径都不进卡", () => {
    const card = askCardOf(list(), zh);
    neverContains(card.text, "/home/dev/.claude-work", "/home/dev/.claude-secret-dir", "林雨", "0123456789abcdef", "/home/dev/.local/bin/claude", PRIVATE_PATH, "203.0.113.9");
  });

  it("都连得上：没有错", () => {
    strictEqual(askCardOf(list({ computers: [{ computer: computer(), probe: reachable, status: "ok" }] }), zh).hasError, false);
  });

  it("正在改某台的地址、测试连接失败：带上输入框里的地址与原话", () => {
    const card = askCardOf(list({ editing: { name: "gpu-lab", ssh: "dev@gpu-lab.example.org", tested: { reachable: false, reason: "refused", detail: "Connection refused" } } }), en);
    ok(card.text.includes("Editing gpu-lab\nAddress: dev@gpu-lab.example.org"));
    ok(card.text.includes("Connection refused"));
  });
});

describe("问璇玑的卡：线路页", () => {
  const relayState = (over: Partial<Extract<AskPageState, { page: "route" }>> = {}): AskPageState => ({
    page: "route",
    computer: computer(),
    probe: reachable,
    viewer: "manager",
    route: null,
    open: "relay",
    saveFailure: null,
    relay: {
      auth: { state: "unknown", detail: `Permission denied (publickey).\n${PRIVATE_PATH}` },
      host: "relay.example.net",
      port: "2222",
      account: "orbita-tunnel",
      sshPort: "",
      bad: { host: false, port: false, account: false, sshPort: false },
      trial: { state: "done", result: { outcome: "failed", detail: "connect to host relay.example.net port 22: Connection refused" } },
    },
    line: null,
    ...over,
  });

  it("中转站：几步的状态、中转站地址与端口、试连的原话；账号与钥匙路径不进", () => {
    const card = askCardOf(relayState(), zh);
    strictEqual(card.title, "互联 · 线路");
    ok(card.hasError);
    ok(card.text.includes("我的身份：管理员"));
    ok(card.text.includes("页面上选着的：中转站"));
    ok(card.text.includes(`密码登录：${zh.cloud.route.passwordUnknown("gpu-lab")}`));
    ok(card.text.includes("中转站：relay.example.net"));
    ok(card.text.includes("2222"));
    ok(card.text.includes(`页面上的提示：${zh.cloud.route.result.failed}`));
    ok(card.text.includes("connect to host relay.example.net port 22: Connection refused"));
    neverContains(card.text, "orbita-tunnel", PRIVATE_PATH);
  });

  it("连不上这台：照页面说离线，带原话", () => {
    const card = askCardOf(relayState({ probe: { reachable: false, reason: "timeout", detail: "ssh: connect to host gpu-lab port 22: Operation timed out" } }), en);
    ok(card.text.includes(`The page says: ${en.cloud.route.offline("gpu-lab")}`));
    ok(card.text.includes("Operation timed out"));
  });

  it("线路体检有结果：带上数字；不是页面上那个地址的线路只说种类，不说地址", () => {
    const measured = (ssh: string, kind: "direct" | "relay", times: (number | null)[], failed: number, median: number): LineMeasured => ({
      ssh,
      kind,
      measuredAt: 1,
      outcome: "measured",
      readyMs: 380,
      sent: 10,
      failed,
      timesMs: times,
      medianMs: median,
      slowestMs: 340,
      end: "complete",
      tailscale: null,
      verdict: { band: failed > 0 ? "unstable" : "slow", severe: false, cause: null, suggestions: kind === "relay" ? [] : ["use-relay"] },
    });
    const last: LineLast = {
      check: null,
      compare: {
        outcome: "compared",
        computerId: "c1",
        lines: [
          { ...measured("dev@gpu-lab", "direct", [310, 325], 0, 320), rank: 1 },
          { ...measured("tunnel@relay.example.net:2222", "relay", [60, null], 1, 64), rank: 2 },
        ],
      },
    };
    const card = askCardOf(relayState({ line: last, relay: null, open: null }), zh);
    ok(card.text.includes("线路体检（这次运行里最近一次的结果）："));
    ok(card.text.includes("- 直接连（就是上面这个地址） · 10 次来回丢了 0 次，中位 320 毫秒，最慢 340 毫秒，准备用了 380 毫秒、慢、建议：改用中转站"));
    ok(card.text.includes("- 中转站 · 10 次来回丢了 1 次"));
    neverContains(card.text, "tunnel@relay.example.net");
  });

  it("体检连不上：说页面上同一句原因，不露枚举名", () => {
    const last: LineLast = {
      check: { ssh: "dev@gpu-lab", kind: "direct", measuredAt: 1, outcome: "unreachable", reason: "timeout", detail: "ssh: connect to host gpu-lab port 22: Operation timed out" },
      compare: null,
    };
    const card = askCardOf(relayState({ line: last, relay: null, open: null }), zh);
    ok(card.text.includes(`- 直接连（就是上面这个地址） · ${zh.cloud.reason.timeout("dev@gpu-lab")}`));
    neverContains(card.text, "（timeout）");
  });

  it("体检中途停了：说停了，不编数字", () => {
    const last: LineLast = { check: { ssh: "dev@gpu-lab", kind: "direct", measuredAt: 1, outcome: "cancelled" }, compare: null };
    const card = askCardOf(relayState({ line: last, relay: null, open: null }), zh);
    ok(card.text.includes(`- 直接连（就是上面这个地址） · ${zh.cloud.ask.line.cancelled}`));
  });

  it("成员看直连：没有线路地址那一行（页面上成员的直连只有一句话）；Tailscale 的地址页面上给成员看，卡里也带", () => {
    const direct = askCardOf(relayState({ viewer: "member", route: { kind: "direct", address: "dev@10.0.0.8" }, open: null, relay: null }), zh);
    ok(!direct.text.includes(zh.cloud.ask.label.routeAddress), direct.text);
    neverContains(direct.text, "10.0.0.8");
    const tailscale = askCardOf(relayState({ viewer: "member", route: { kind: "tailscale", address: "dev@100.64.0.10" }, open: null, relay: null }), zh);
    ok(tailscale.text.includes(`${zh.cloud.ask.label.routeAddress}dev@100.64.0.10`));
  });
});

describe("原话的清理", () => {
  const keep = { addresses: ["dev@192.168.1.20"], secrets: [] };
  it("页面上那个地址的 IP 留着，别的换掉；IPv6 也一样；时间与指纹不当成地址", () => {
    const out = scrubDetail("from 192.168.1.20 via 10.1.2.3 and fe80::1 at 18:45:01 key SHA256:abc/def+ghi aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99", en.cloud.ask, keep);
    strictEqual(out, "from 192.168.1.20 via [other address left out] and [other address left out] at 18:45:01 key SHA256:abc/def+ghi aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99");
  });
  it("只有公钥本体、前面没有类型词，也换掉", () => {
    const blob = "AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFake";
    strictEqual(scrubDetail(`offered key ${blob} was refused`, en.cloud.ask, keep), `offered key ${en.cloud.ask.hidden.publicKey} was refused`);
  });
  it("known_hosts 的路径留着（主机密钥变了时要改它），钥匙文件的路径换掉", () => {
    const out = scrubDetail("Offending ED25519 key in /home/dev/.ssh/known_hosts:3\nno such identity: /home/dev/.ssh/id_rsa\nC:\\Users\\dev\\keys\\work.pem\n~/.ssh/orbita_relay.pub", en.cloud.ask, keep);
    strictEqual(out, "Offending ED25519 key in /home/dev/.ssh/known_hosts:3\nno such identity: [key file path left out]\n[key file path left out]\n[key file path left out]");
  });
  it("已知的邀请码不论怎么写都换掉", () => {
    const raw = CODE.replace(/-/g, "");
    strictEqual(scrubDetail(`x ${raw} y`, zh.cloud.ask, { addresses: [], secrets: [raw] }), "x [邀请码已略去] y");
  });
});

describe("卡放进输入框", () => {
  const card = { title: "互联 · 线路", text: "电脑：gpu-lab", hasError: true };
  const calm = { ...card, hasError: false };
  const prefills = [zh.cloud.ask.prefill, en.cloud.ask.prefill];
  const other: TextQuote = { text: "别的引用", messageId: "m1", role: "assistant", turn: 2 };

  it("页面有错：预填那一句；没错：输入框空着；都不发", () => {
    deepStrictEqual(seedAskDraft({ draft: "", quotes: [] }, card, prefills, zh.cloud.ask.prefill), { draft: "这一步报了这个错，怎么办？", quotes: [askQuoteOf(card)] });
    deepStrictEqual(seedAskDraft({ draft: "", quotes: [] }, calm, prefills, zh.cloud.ask.prefill), { draft: "", quotes: [askQuoteOf(calm)] });
  });

  it("再点一次：旧的页面卡换成新的，别的引用留着；预填过的那句跟着这次有没有错走", () => {
    const first = seedAskDraft({ draft: "", quotes: [other] }, card, prefills, zh.cloud.ask.prefill);
    const second = seedAskDraft(first, calm, prefills, zh.cloud.ask.prefill);
    deepStrictEqual(second, { draft: "", quotes: [other, askQuoteOf(calm)] });
  });

  it("人自己写了字：一个字都不动", () => {
    deepStrictEqual(seedAskDraft({ draft: "我换了网络还是不行", quotes: [askQuoteOf(card)] }, card, prefills, zh.cloud.ask.prefill).draft, "我换了网络还是不行");
  });

  it("发出去的正文：卡在前、问题在后，读回来还是那张卡", () => {
    const quote = askQuoteOf(card);
    const message = composeQuotedMessage([quote], zh.cloud.ask.prefill);
    strictEqual(message, `<quoted_context index="1" role="user" page="互联 · 线路">\n电脑：gpu-lab\n</quoted_context>\n\n这一步报了这个错，怎么办？`);
    deepStrictEqual(parseQuotedMessage(message).quotes, [quote]);
  });
});

describe("按钮能不能点", () => {
  it("有模型：按钮能点，后面没有原因；没模型：按钮灰着，后面跟原因与「添加服务商」；没接上：只有页面自己的键", () => {
    deepStrictEqual(askRowOf({ enabled: true }), { ask: { disabled: false }, why: false });
    deepStrictEqual(askRowOf({ enabled: false }), { ask: { disabled: true }, why: true });
    deepStrictEqual(askRowOf(null), { ask: null, why: false });
    deepStrictEqual(askRowOf(askAvailability(0)), { ask: { disabled: true }, why: true });
  });
  it("没有能发消息的模型就不能点", () => {
    strictEqual(askAvailability(0).enabled, false);
    strictEqual(askAvailability(1).enabled, true);
  });
});

describe("线路体检只读最近一次", () => {
  it("列表按每台的 id，加电脑按页面上的地址（邀请说是中转站时带上），线路页按这台", () => {
    deepStrictEqual(askLineQueries({ page: "list", computers: [{ computer: computer(), probe: undefined, status: "" }], unfinished: [], loadError: null, editing: null, lines: NO_LINES }), [{ key: "c1", args: { computerId: "c1" } }]);
    deepStrictEqual(askLineQueries(addState(atVerify)), [{ key: "dev@gpu-lab", args: { ssh: "dev@gpu-lab", relay: true } }]);
    deepStrictEqual(askLineQueries(addState(startProgress(), { kind: "empty" })), []);
  });
  it("读回来的结果按键合进去", () => {
    const last: LineLast = { check: null, compare: null };
    const merged = withAskLines(addState(atVerify), new Map([["dev@gpu-lab", last]]));
    strictEqual(merged.page === "add" ? merged.line : undefined, last);
  });
});

describe("页面登记读取函数", () => {
  it("后登记的生效；退出时只清自己那一份", () => {
    const reporter = createAskReporter();
    const list = (): AskPageState => ({ page: "list", computers: [], unfinished: [], loadError: null, editing: null, lines: NO_LINES });
    const add = (): AskPageState => addState(startProgress(), { kind: "empty" });
    reporter.set(list);
    reporter.set(add);
    reporter.clear(list);
    strictEqual(reporter.read()?.page, "add");
    reporter.clear(add);
    strictEqual(reporter.read(), null);
  });
});

describe("问璇玑的卡：点在哪一台上，就带上那一台卡上看得到的", () => {
  const team = computer({ ssh: "orbita-1a2b3c4d@gpu-lab", claudeConfigDir: null });
  const noClaude: CloudProbe = { ...reachable, home: "/home/orbita-1a2b3c4d", claudePath: null, route: { kind: "direct", address: "orbita-1a2b3c4d@gpu-lab" } };
  const cardOf = (probe: CloudProbe, ownModel: boolean, t = zh): string => {
    const links = computerLinks({ kind: "saved", computer: team, probe }, { ownModel });
    const facts = askFactsOf({ computer: team, probe, links, teamName: "北塔", ownModel }, t);
    return askCardOf({ page: "list", computers: [{ computer: team, probe, status: "状态", facts }], unfinished: [], loadError: null, editing: null, lines: NO_LINES }, t).text;
  };

  it("缺 Claude Code、这台设备没有自己的服务：系统、团队、团队账号、线路、没成立的那一环与卡上那一句、两种做法", () => {
    const text = cardOf(noClaude, false);
    ok(text.includes("  系统：Linux"), text);
    ok(text.includes("  团队：北塔"));
    ok(text.includes("  团队账号：orbita-1a2b3c4d"));
    ok(text.includes("  这台设备正在用的线路：直接连 · orbita-1a2b3c4d@gpu-lab"), text);
    ok(text.includes(`  没成立的一环：那边的智能体能用 · ${zh.cloud.cards.say.noClaude("gpu-lab", "orbita-1a2b3c4d")}`), text);
    ok(text.includes(`  卡上给的做法：${zh.cloud.ask.offer.installAgent("orbita-1a2b3c4d")}`));
    ok(text.includes(`  卡上给的做法：${zh.cloud.ask.offer.ownModel(false)}`));
    ok(text.includes("「在这台电脑上装哪种智能体」"));
    ok(!text.includes("在终端里装 Claude Code"), text);
    for (const name of ["Orbita", "Claude Code", "Codex", "Kimi", "Antigravity", "「其他」"]) ok(text.includes(name), name);
    ok(text.includes("还没有能在互联电脑上用的服务"));
    strictEqual(askCardOf({ page: "list", computers: [{ computer: team, probe: noClaude, status: "", facts: askFactsOf({ computer: team, probe: noClaude, links: computerLinks({ kind: "saved", computer: team, probe: noClaude }), teamName: null, ownModel: false }, zh) }], unfinished: [], loadError: null, editing: null, lines: NO_LINES }, zh).hasError, true);
  });

  it("这次没连上：不知道有没有 Claude Code，报告里不说缺、不给装的做法", () => {
    const offline: CloudProbe = { reachable: false, reason: "timeout", detail: "" };
    const links = computerLinks({ kind: "saved", computer: team, probe: offline }, { ownModel: false });
    strictEqual(askFactsOf({ computer: team, probe: offline, links, teamName: "北塔", ownModel: false }, zh).claudeMissing, false);
    strictEqual(askFactsOf({ computer: team, probe: undefined, links, teamName: "北塔", ownModel: false }, zh).claudeMissing, false);
    const text = cardOf(offline, false);
    ok(!text.includes(zh.cloud.ask.offer.installAgent("orbita-1a2b3c4d")), text);
  });

  it("有自己的服务：那一环成立，不算出错，仍说卡上有两种做法、服务已经有了", () => {
    const text = cardOf(noClaude, true);
    ok(!text.includes("没成立的一环"), text);
    ok(text.includes(zh.cloud.ask.offer.ownModel(true)));
    ok(text.includes("已经有"));
  });

  it("macOS 就说 macOS；Claude Code 好好的不说做法", () => {
    const text = cardOf({ ...reachable, os: "macos", loginDirs: [] }, false);
    ok(text.includes("  系统：macOS"));
    ok(!text.includes("卡上给的做法"));
    ok(!text.includes("没成立的一环"));
  });

  it("英文", () => {
    const text = cardOf(noClaude, false, en);
    ok(text.includes("System: Linux"), text);
    ok(text.includes("Team account: orbita-1a2b3c4d"));
    ok(text.includes('"Which agent to install on this computer"'));
    ok(!text.includes("Install Claude Code in the terminal"), text);
  });

  it("卡尾「你可以做的」：用 linked_* 查、团队账号能修的就修；要 sudo / 密码的给命令走终端（两种语言）", () => {
    for (const t of [zh, en]) {
      const text = cardOf({ ...reachable, os: "linux" }, false, t);
      const w = t.cloud.cards.action;
      ok(text.includes(`${t.cloud.ask.label.mayDo}${t.cloud.ask.mayDo(["linked_run", "linked_read_file", "linked_write_file"].join(t.cloud.ask.listSep), [w.connectThere, w.loginThere].join(t.cloud.ask.listSep))}`), text);
      ok(/linked_run/.test(text) && /sudo/.test(text));
      ok(!text.includes("~/.local/bin/claude"), "Claude Code 好好的就不提装");
    }
    ok(cardOf(reachable, false).includes("在 Orbita 的终端里自己跑"));
  });

  it("缺 Claude Code：可以经 linked_run 跑官方安装命令（不登录），装好后让人按卡上的按钮或在终端里 /login", () => {
    for (const t of [zh, en]) {
      const text = cardOf(noClaude, false, t);
      const install = t.cloud.ask.mayInstall("gpu-lab", "orbita-1a2b3c4d", CLAUDE_INSTALL_ONLY, t.cloud.cards.action.install, "linked_run");
      ok(text.includes(`- ${install}`), text);
      ok(/\/login/.test(install));
    }
  });

  it("这次没连上的不写「缺 Claude Code、可以装」；一台都没有就没有卡尾", () => {
    const offline: CloudProbe = { reachable: false, reason: "timeout", detail: "" };
    ok(!cardOf(offline, false).includes("linked_run 跑 `curl"));
    const empty = askCardOf({ page: "list", computers: [], unfinished: [], loadError: null, editing: null, lines: NO_LINES }, zh).text;
    ok(!empty.includes(zh.cloud.ask.label.mayDo));
  });
});

describe("问璇玑的卡：「智能体」页上装了两份的那一行", () => {
  const team = computer({ ssh: "orbita-1a2b3c4d@gpu-lab", claudeConfigDir: null });
  const cardOf = (t: typeof zh, withCopies: boolean): string => {
    const links = computerLinks({ kind: "saved", computer: team, probe: reachable }, { ownModel: false });
    const facts = askFactsOf({ computer: team, probe: reachable, links, teamName: null, ownModel: false }, t);
    const copies = [
      { path: "/usr/bin/claude", inUse: true },
      { path: "/home/dev/.local/bin/claude", inUse: false },
    ];
    const shown = withCopies ? { ...facts, copies: { agent: "Claude Code", copies } } : facts;
    return askCardOf({ page: "list", computers: [{ computer: team, probe: reachable, status: "", facts: shown }], unfinished: [], loadError: null, editing: null, lines: NO_LINES }, t).text;
  };

  it("带着这台、这一种、每一份的完整路径与哪份在用，以及一种一份、不问不删那一句", () => {
    const text = cardOf(zh, true);
    ok(text.includes("- gpu-lab"), text);
    ok(text.includes("  Claude Code 装了不止一份："), text);
    ok(text.includes("    - /usr/bin/claude（在用）"), text);
    ok(text.includes("    - /home/dev/.local/bin/claude\n"), text);
    ok(text.includes(`  ${zh.cloud.ask.oneCopy}`));
    ok(zh.cloud.ask.oneCopy.includes("只留一份") && zh.cloud.ask.oneCopy.includes("不要不问就删"));
    const english = cardOf(en, true);
    ok(english.includes("    - /usr/bin/claude (in use)"), english);
    ok(english.includes(en.cloud.ask.oneCopy));
  });

  it("别处点的问璇玑不带这一段", () => {
    ok(!cardOf(zh, false).includes(zh.cloud.ask.oneCopy));
  });
});
