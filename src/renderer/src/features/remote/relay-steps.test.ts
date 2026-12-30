import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { LinesView } from "../../../../shared/remote-line.ts";
import { relayTunnelUnit, type RelayTunnelReport, type RelayTunnelTarget } from "../../../../shared/remote-relay.ts";
import { copyCloudRelayDraft, type CloudComputer, type CloudRelayDraft, type CloudRoute } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { askCardOf } from "./ask-orbita.ts";
import { lineRowsOf } from "./lines-panel.ts";
import { relayDraftWithSuggestions, relaySetupPlan, type RelaySetupPlan } from "./relay-setup.ts";
import { childEnv } from "../../../../shared/test-env.test-util.ts";
import {
  EMPTY_RELAY_DRAFT,
  chooseRelaySide,
  editRelayDraft,
  failureWords,
  installDue,
  keyCallDue,
  manualTestShown,
  markRelayDraft,
  relayAddOutcomeOf,
  relayAskStateOf,
  relayFactsOf,
  relayRightOf,
  relayRowsOf,
  relayTunnelRemote,
  relayUnreachable,
  removeAskOf,
  replacedLineOf,
  resumeDraft,
  tunnelFactOfStatus,
  tunnelSystemdOf,
  type RelayPageState,
} from "./relay-steps.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
const COMPUTER: CloudComputer = { id: "lab-pc", name: "lab-pc", ssh: "dev@192.168.1.20", claudeConfigDir: null, me: null, roster: null };
const OWN = { state: "known", ssh: COMPUTER.ssh } as const;
const FILLED: CloudRelayDraft = { host: "relay.example.net", port: "2222", account: "orbita", sshPort: "" };
const TARGET: RelayTunnelTarget = { relay: { host: "relay.example.net", port: 2222, account: "orbita" }, relaySshPort: 22, sshdPort: 22 };
const RUNNING: RelayTunnelReport = { state: "running", target: TARGET, atBoot: true };
const w = en.cloud.relaySteps;

function page(change: Partial<RelayPageState> = {}): RelayPageState {
  return {
    auth: { state: "off", methods: ["publickey"] },
    key: { state: "made", publicKey: KEY },
    draft: { ...relayDraftWithSuggestions(EMPTY_RELAY_DRAFT), side: "owner" },
    tunnel: { state: "unknown" },
    line: { state: "idle" },
    ...change,
  };
}

function planOf(state: RelayPageState, os: "linux" | "macos" = "linux"): RelaySetupPlan {
  return relaySetupPlan(relayFactsOf(state, COMPUTER, os, OWN), en.cloud);
}

/** 页面上看到的：每一行的方块状态与右边那一句 */
function shown(state: RelayPageState, reopened: Parameters<typeof relayRowsOf>[1] = null): string[] {
  const plan = planOf(state);
  const rows = relayRowsOf(plan, reopened);
  return plan.steps.map((step, index) => {
    const row = rows[index];
    ok(row !== undefined);
    const right = relayRightOf(step, row, { computer: COMPUTER.name, draft: state.draft, tunnel: state.tunnel, plan }, w);
    return `${step.id}:${row.state}${row.broken ? "!" : ""}${right === "" ? "" : ` ${right}`}`;
  });
}

const sent = (draft: CloudRelayDraft, marks: CloudRelayDraft["marks"]): CloudRelayDraft => ({ ...draft, marks });

describe("轮到哪一行、每行右边写什么（页面喂进去的事实）", () => {
  it("刚打开：在查密码登录，下面每一行写它要什么", () => {
    deepStrictEqual(shown(page({ auth: { state: "checking" }, key: { state: "unknown" }, draft: relayDraftWithSuggestions(EMPTY_RELAY_DRAFT) })), [
      "password:current Checking…",
      "key:todo Orbita makes it on lab-pc",
      "side:todo Needs your choice",
      "tunnel:todo Orbita installs it on lab-pc",
      "line:todo Orbita connects once through the relay",
    ]);
  });

  it("还收密码：关密码那一行轮到；装转发、试一次写在等它；再查一次还是开着就还挡着，查到关了才往下", () => {
    const on = page({ auth: { state: "on", methods: ["publickey", "password"] }, draft: sent(FILLED, { sent: true, replied: true }) });
    deepStrictEqual(shown(on), [
      "password:current",
      "key:done In ~/.ssh/orbita_relay",
      "side:done Its owner does",
      "message:done Account orbita, port 2222",
      "reply:done relay.example.net:2222",
      "tunnel:todo Waits until relay logins take keys only",
      "line:todo Waits until relay logins take keys only",
    ]);
    const stillOn = { ...on, auth: { state: "on" as const, methods: ["password"] } };
    strictEqual(planOf(stillOn).current, "password");
    ok(shown(stillOn).includes("tunnel:todo Waits until relay logins take keys only"));
    strictEqual(planOf({ ...on, auth: { state: "off", methods: ["publickey"] } }).current, "tunnel");
  });

  it("查不出：这一行轮到，下面什么都不开始", () => {
    const unknown = page({ auth: { state: "unknown", detail: "Connection closed" }, key: { state: "unknown" } });
    const plan = planOf(unknown);
    strictEqual(plan.current, "password");
    strictEqual(keyCallDue(plan, false), false);
    ok(shown(unknown).includes("tunnel:todo Waits until Orbita can tell about relay logins"));
  });

  it("一路走下去：钥匙在生成、消息、回话、装转发（在装）、试一次（在试）", () => {
    strictEqual(shown(page({ key: { state: "making" } }))[1], "key:current Making…");
    strictEqual(shown(page())[3], "message:current");
    strictEqual(shown(page({ draft: sent(FILLED, { sent: true }) }))[4], "reply:current");
    strictEqual(shown(page({ draft: sent(FILLED, { sent: true, replied: true }) }))[5], "tunnel:current");
    strictEqual(shown(page({ draft: sent(FILLED, { sent: true, replied: true }), tunnel: { state: "working" } }))[5], "tunnel:current Installing…");
    const running = page({ draft: sent(FILLED, { sent: true, replied: true }), tunnel: { state: "report", tunnel: RUNNING } });
    deepStrictEqual(shown(running).slice(5), ["tunnel:done Running, starts at boot", "line:current"]);
    strictEqual(shown({ ...running, line: { state: "busy" } })[6], "line:current Trying…");
  });

  it("失败的那一行方块是红的：钥匙没生成、转发没连上、试一次没对上", () => {
    strictEqual(shown(page({ key: { state: "failed", failure: "offline", detail: "x" } }))[1], "key:current!");
    const filled = sent(FILLED, { sent: true, replied: true });
    strictEqual(shown(page({ draft: filled, tunnel: { state: "report", tunnel: { state: "not-connected", target: TARGET, atBoot: true, detail: "denied" } } }))[5], "tunnel:current!");
    const tried = page({ draft: filled, tunnel: { state: "report", tunnel: RUNNING }, line: { state: "done", result: { outcome: "refused", detail: "x" } } });
    strictEqual(shown(tried)[6], "line:current!");
  });

  it("做完的消息与回话能点开再来：点开的那一行展开，原来轮到的先收着；别的做完的点不开", () => {
    const state = page({ draft: sent(FILLED, { sent: true, replied: true }) });
    const plan = planOf(state);
    deepStrictEqual(
      relayRowsOf(plan, null).map((row) => `${row.id}:${row.reopenable ? "reopen" : "-"}`),
      ["password:-", "key:-", "side:reopen", "message:reopen", "reply:reopen", "tunnel:-", "line:-"],
    );
    deepStrictEqual(
      relayRowsOf(plan, "message").map((row) => `${row.id}:${row.state}`),
      ["password:done", "key:done", "side:done", "message:current", "reply:done", "tunnel:todo", "line:todo"],
    );
    deepStrictEqual(
      relayRowsOf(plan, "key").map((row) => row.state),
      relayRowsOf(plan, null).map((row) => row.state),
    );
  });
});

describe("钥匙：轮到它就替人生成，一次打开只一次", () => {
  it("轮到钥匙、还没开始：要生成；开始过了（哪怕失败了）就不再自己来", () => {
    const plan = planOf(page({ key: { state: "unknown" } }));
    strictEqual(keyCallDue(plan, false), true);
    strictEqual(keyCallDue(plan, true), false);
    strictEqual(keyCallDue(planOf(page({ key: { state: "making" } })), false), false);
    strictEqual(keyCallDue(planOf(page({ key: { state: "failed", failure: "offline", detail: "x" } })), false), false);
    strictEqual(keyCallDue(planOf(page()), false), false);
  });

  it("还没轮到（在查密码、还收密码）不生成；旧助手（手动）不生成", () => {
    strictEqual(keyCallDue(planOf(page({ auth: { state: "checking" }, key: { state: "unknown" } })), false), false);
    strictEqual(keyCallDue(planOf(page({ auth: { state: "on", methods: ["password"] }, key: { state: "unknown" } })), false), false);
    strictEqual(keyCallDue(planOf(page({ key: { state: "unavailable" } })), false), false);
  });
});

describe("填的与做过的存下来，回来接着走", () => {
  it("账号、端口先填建议值；在消息那一步改账号端口，发过的消息作废；在回话那一步改，消息不用重发", () => {
    deepStrictEqual(relayDraftWithSuggestions(EMPTY_RELAY_DRAFT), { host: "", port: "2222", account: "orbita", sshPort: "" });
    const done = sent(FILLED, { sent: true, replied: true, ranTunnel: true });
    deepStrictEqual(editRelayDraft(done, "port", "2300", "message").marks, { sent: false, replied: false, ranTunnel: false, prepared: false });
    deepStrictEqual(editRelayDraft(done, "host", "relay2.example.net", "reply"), { ...FILLED, host: "relay2.example.net", marks: { sent: true, replied: false, ranTunnel: false, prepared: false } });
    deepStrictEqual(markRelayDraft(FILLED, "sent").marks, { sent: true });
  });

  it("存盘再读回来（关卡、换页、重启都走这一份）：填的与做过的几步都在，页面停在原来那一步", () => {
    const draft = editRelayDraft(markRelayDraft(markRelayDraft(relayDraftWithSuggestions(EMPTY_RELAY_DRAFT), "sent"), "replied"), "host", "relay.example.net", "message");
    const typed = markRelayDraft(markRelayDraft(draft, "sent"), "replied");
    const restored = copyCloudRelayDraft(JSON.parse(JSON.stringify(copyCloudRelayDraft(typed))) as CloudRelayDraft);
    deepStrictEqual(restored, { ...FILLED, marks: { sent: true, replied: true } });
    strictEqual(planOf(page({ draft: restored })).current, "tunnel");
  });

  it("那边已经装着转发（别的管理员、本机草稿没了）：回话填回来，消息与回话都算做过，停在下一步", () => {
    const resumed = resumeDraft(relayDraftWithSuggestions(EMPTY_RELAY_DRAFT), RUNNING, []);
    deepStrictEqual(resumed, { ...FILLED, marks: { sent: true, replied: true, prepared: true } });
    const state = page({ draft: resumed, tunnel: { state: "report", tunnel: RUNNING } });
    strictEqual(planOf(state).current, "line");
    const withPort = resumeDraft(EMPTY_RELAY_DRAFT, { state: "not-connected", target: { ...TARGET, relaySshPort: 2200 }, atBoot: true, detail: "x" }, []);
    strictEqual(withPort.sshPort, "2200");
  });

  it("不从转发填回来的：已经存成线路的那个中转站（是在加另一个）、本机草稿里填着别的、没装着", () => {
    const line: CloudRoute = { kind: "relay", address: "dev@relay.example.net:2222", relay: TARGET.relay };
    const base = relayDraftWithSuggestions(EMPTY_RELAY_DRAFT);
    deepStrictEqual(resumeDraft(base, RUNNING, [line]), base);
    const other = { ...FILLED, host: "relay2.example.net" };
    deepStrictEqual(resumeDraft(other, RUNNING, []), other);
    deepStrictEqual(resumeDraft(base, { state: "absent" }, []), base);
    deepStrictEqual(resumeDraft(base, null, []), base);
    deepStrictEqual(resumeDraft(FILLED, RUNNING, []).marks, { sent: true, replied: true, prepared: true });
  });

  it("打开时问装着的转发：旧助手不认得就是手动；问不到当作还不知道", () => {
    deepStrictEqual(tunnelFactOfStatus({ ok: true, tunnel: RUNNING }), { state: "report", tunnel: RUNNING });
    deepStrictEqual(tunnelFactOfStatus({ ok: false, failure: "unavailable", detail: "unknown cmd" }), { state: "failed", failure: "unavailable", detail: "unknown cmd" });
    deepStrictEqual(tunnelFactOfStatus({ ok: false, failure: "offline", detail: "timeout" }), { state: "unknown" });
    strictEqual(planOf(page({ tunnel: tunnelFactOfStatus({ ok: false, failure: "unavailable", detail: "x" }) })).mode, "manual");
  });
});

describe("常驻转发：一个按钮，按两下也只装一次", () => {
  const ready = page({ draft: sent(FILLED, { sent: true, replied: true }) });
  it("轮到它、没在装：装；上一下还没回来、在装、已经在跑：不装", () => {
    strictEqual(installDue(planOf(ready), false), true);
    strictEqual(installDue(planOf(ready), true), false);
    strictEqual(installDue(planOf({ ...ready, tunnel: { state: "working" } }), false), false);
    strictEqual(installDue(planOf({ ...ready, tunnel: { state: "report", tunnel: RUNNING } }), false), false);
  });
  it("没连上、没装成：再试一次就是再装", () => {
    strictEqual(installDue(planOf({ ...ready, tunnel: { state: "report", tunnel: { state: "not-connected", target: TARGET, atBoot: true, detail: "x" } } }), false), true);
    strictEqual(installDue(planOf({ ...ready, tunnel: { state: "failed", failure: "offline", detail: "x" } }), false), true);
  });
  it("格子都填对了、还没按「填好了」：转发那一步不算做完，也装不了（那边正好装着同一个也一样）", () => {
    const typed = page({ draft: sent(FILLED, { sent: true }), tunnel: { state: "report", tunnel: RUNNING } });
    const plan = planOf(typed);
    strictEqual(plan.current, "reply");
    strictEqual(plan.steps[5]?.status.state, "not-yet");
    strictEqual(installDue(plan, false), false);
    strictEqual(shown(typed)[5], "tunnel:todo Orbita installs it on lab-pc");
  });
  it("在跑但开机不会自己起：右边只说在跑", () => {
    const noBoot = page({ draft: sent(FILLED, { sent: true, replied: true }), tunnel: { state: "report", tunnel: { ...RUNNING, atBoot: false } } });
    strictEqual(shown(noBoot)[5], "tunnel:done Running");
  });
  it("还没填好回话、还收密码：不装", () => {
    strictEqual(installDue(planOf(page()), false), false);
    strictEqual(installDue(planOf({ ...ready, auth: { state: "on", methods: ["password"] } }), false), false);
  });
});

describe("试一次：加上了就收起，没加上留在这一步", () => {
  const view: LinesView = { computerId: "lab-pc", lines: [], inUse: "dev@192.168.1.20", previous: null, lastSwitch: null, basis: null, helper: "lines" };
  it("加上了：把新的线路表交回去（列表收起、线路表里多了它、接着量）", () => {
    deepStrictEqual(relayAddOutcomeOf({ ok: true, view }), { kind: "added", view });
  });
  it("没对上、还收密码、别的加线路失败", () => {
    deepStrictEqual(relayAddOutcomeOf({ ok: false, failure: "mismatch", detail: "x" }), { kind: "failed", trial: { outcome: "mismatch", detail: "x" }, recheck: false });
    deepStrictEqual(relayAddOutcomeOf({ ok: false, failure: "password-on", detail: "x" }), { kind: "failed", trial: { outcome: "password-on", detail: "x" }, recheck: true });
    deepStrictEqual(relayAddOutcomeOf({ ok: false, failure: "duplicate", detail: "x" }), { kind: "failed", trial: { outcome: "line", failure: "duplicate" }, recheck: false });
  });
});

describe("手动那几步（旧助手、装不了）", () => {
  const manual = page({ key: { state: "unavailable" } });
  it("同样六行；钥匙要人贴回来；贴回来之后照常往下，右边写贴回来的", () => {
    deepStrictEqual(shown(manual), [
      "password:done Relay logins take keys only",
      "key:current",
      "side:done Its owner does",
      "message:todo Needs you to forward one message",
      "reply:todo Needs the address and port the owner sends back",
      "tunnel:todo Needs one command run in the terminal",
      "line:todo Orbita connects once through the relay",
    ]);
    const pasted = { ...manual, draft: { ...manual.draft, pastedKey: KEY } };
    deepStrictEqual(shown(pasted).slice(1, 4), ["key:done Pasted from ~/.ssh/orbita_relay.pub", "side:done Its owner does", "message:current"]);
  });

  it("回话填好了、只收钥匙：随时能试；在查、还收密码、回话没填好、已经轮到试一次时不另给", () => {
    const replied = { ...manual, draft: { ...FILLED, pastedKey: KEY, marks: { sent: true, replied: true } } };
    const facts = relayFactsOf(replied, COMPUTER, "linux", OWN);
    strictEqual(planOf(replied).current, "tunnel");
    strictEqual(manualTestShown(planOf(replied), facts), true);
    const unknown = { ...replied, auth: { state: "unknown" as const, detail: "x" } };
    strictEqual(manualTestShown(planOf(unknown), relayFactsOf(unknown, COMPUTER, "linux", OWN)), false);
    const notReplied = { ...replied, draft: { ...replied.draft, marks: { sent: true } } };
    strictEqual(manualTestShown(planOf(notReplied), relayFactsOf(notReplied, COMPUTER, "linux", OWN)), false);
    const ran = { ...replied, draft: { ...replied.draft, marks: { sent: true, replied: true, ranTunnel: true } } };
    strictEqual(planOf(ran).current, "line");
    strictEqual(manualTestShown(planOf(ran), relayFactsOf(ran, COMPUTER, "linux", OWN)), false);
    strictEqual(manualTestShown(planOf(page({ draft: sent(FILLED, { sent: true, replied: true }) })), relayFactsOf(page(), COMPUTER, "linux", OWN)), false);
    strictEqual(shown(ran)[5], "tunnel:done You ran it");
  });

  it("交给终端的转发命令是一行，写出来的服务文件与手抄的那份字节相同；装不了的那种只是那一行 ssh", { skip: process.platform === "win32" }, () => {
    const remote = relayTunnelRemote(TARGET, true);
    ok(remote !== null && !remote.includes("\n"));
    const printf = remote.split(" && ").find((part) => part.startsWith("printf"));
    ok(printf !== undefined);
    const dir = mkdtempSync(join(tmpdir(), "relay-unit-"));
    try {
      const out = join(dir, "unit");
      const ran = spawnSync("sh", ["-c", printf.replace("~/.config/systemd/user/orbita-relay.service", `'${out.replace(/'/g, "'\\''")}'`)], { encoding: "utf8", env: childEnv() });
      strictEqual(ran.status, 0, ran.stderr);
      strictEqual(readFileSync(out, "utf8"), `${relayTunnelUnit(TARGET) ?? ""}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    ok(remote.endsWith("systemctl --user daemon-reload && systemctl --user enable --now orbita-relay.service && loginctl enable-linger"));
    strictEqual(relayTunnelRemote(TARGET, false)?.startsWith("ssh -N -R 0.0.0.0:2222:localhost:22 -i ~/.ssh/orbita_relay"), true);
  });

  it("整套（带开机自起）只在旧助手、Linux、没报装不了时给；装不了与不是 Linux 只给那一行", () => {
    const facts = relayFactsOf(manual, COMPUTER, "linux", OWN);
    strictEqual(tunnelSystemdOf(planOf(manual), facts), true);
    const mac = relayFactsOf(manual, COMPUTER, "macos", OWN);
    strictEqual(tunnelSystemdOf(relaySetupPlan(mac, en.cloud), mac), false);
    const unsupported = page({ tunnel: { state: "report", tunnel: { state: "unsupported", reason: "no-user-manager", detail: "x" } } });
    const uf = relayFactsOf(unsupported, COMPUTER, "linux", OWN);
    strictEqual(tunnelSystemdOf(relaySetupPlan(uf, en.cloud), uf), false);
    const oldUnsupported = page({ key: { state: "unavailable" }, tunnel: { state: "report", tunnel: { state: "unsupported", reason: "no-user-manager", detail: "x" } } });
    const of = relayFactsOf(oldUnsupported, COMPUTER, "linux", OWN);
    const plan = relaySetupPlan(of, en.cloud);
    strictEqual(plan.mode, "manual");
    strictEqual(tunnelSystemdOf(plan, of), false);
  });
});

describe("装新的常驻转发会换掉旧的", () => {
  const OLD: RelayTunnelTarget = { relay: { host: "relay-old.example.net", port: 2230, account: "orbita" }, relaySshPort: 22, sshdPort: 22 };
  const oldLine: CloudRoute = { kind: "relay", address: "dev@relay-old.example.net:2230", relay: OLD.relay };
  it("同一个中转站不提醒；别的中转站没存成线路不提醒；别的中转站存成了线路就说出那条线路", () => {
    strictEqual(replacedLineOf(RUNNING, TARGET, [oldLine]), null);
    strictEqual(replacedLineOf({ state: "running", target: { ...TARGET, relay: { ...TARGET.relay, host: "RELAY.example.net" } }, atBoot: true }, TARGET, []), null);
    strictEqual(replacedLineOf({ state: "running", target: OLD, atBoot: true }, TARGET, []), null);
    strictEqual(replacedLineOf({ state: "running", target: OLD, atBoot: true }, TARGET, [oldLine]), "dev@relay-old.example.net:2230");
    strictEqual(replacedLineOf({ state: "not-connected", target: OLD, atBoot: true, detail: "x" }, TARGET, [oldLine]), "dev@relay-old.example.net:2230");
    strictEqual(replacedLineOf({ state: "running", target: { ...OLD, relay: { ...OLD.relay, port: 2222 } }, atBoot: true }, TARGET, [oldLine]), null);
  });
  it("装着的就是存成线路的这个中转站、又给它装一次（主机名大小写不同、端口相同）：不提醒", () => {
    const line: CloudRoute = { kind: "relay", address: "dev@relay.example.net:2222", relay: TARGET.relay };
    const again = { ...TARGET, relay: { ...TARGET.relay, host: "Relay.Example.NET" } };
    strictEqual(replacedLineOf(RUNNING, again, [line]), null);
  });
  it("同一台主机换了端口也是另一个中转站：装着的 2222 存成了线路，新的是 2223，提醒那条 2222 的线路", () => {
    const line: CloudRoute = { kind: "relay", address: "dev@relay.example.net:2222", relay: TARGET.relay };
    const other = { ...TARGET, relay: { ...TARGET.relay, port: 2223 } };
    strictEqual(replacedLineOf(RUNNING, other, [line]), "dev@relay.example.net:2222");
  });
  it("没装着、不知道、还没填好回话：不提醒", () => {
    strictEqual(replacedLineOf({ state: "absent" }, TARGET, [oldLine]), null);
    strictEqual(replacedLineOf(null, TARGET, [oldLine]), null);
    strictEqual(replacedLineOf({ state: "running", target: OLD, atBoot: true }, null, [oldLine]), null);
  });
  it("那一句中英都带出那条线路", () => {
    match(zh.cloud.relaySteps.say.tunnelReplaces("lab-pc", "dev@relay-old.example.net:2230"), /lab-pc 上只留一个常驻转发.*dev@relay-old\.example\.net:2230.*走不通/);
    match(en.cloud.relaySteps.say.tunnelReplaces("lab-pc", "dev@relay-old.example.net:2230"), /dev@relay-old\.example\.net:2230.*stops working/);
  });
});

describe("删一条线路时的那一句", () => {
  it("中转站那条说常驻转发一起删、钥匙留着；直连与 Tailscale 照旧", () => {
    for (const m of [en.cloud.lines, zh.cloud.lines]) {
      const relay = removeAskOf({ kind: "relay", address: "dev@relay.example.net:2222" }, "lab-pc", m);
      strictEqual(relay, m.removeAskRelay("dev@relay.example.net:2222", "lab-pc"));
      ok(relay !== m.removeAsk("dev@relay.example.net:2222"));
      strictEqual(removeAskOf({ kind: "direct", address: "dev@lab-pc" }, "lab-pc", m), m.removeAsk("dev@lab-pc"));
      strictEqual(removeAskOf({ kind: "tailscale", address: "dev@lab-pc.example.ts.net" }, "lab-pc", m), m.removeAsk("dev@lab-pc.example.ts.net"));
    }
    ok(en.cloud.lines.removeAskRelay("a", "lab-pc").includes("forwarding key stays"));
    ok(zh.cloud.lines.removeAskRelay("a", "lab-pc").includes("钥匙留着"));
  });
});

describe("不是管理员看不到加中转站", () => {
  const view: LinesView = {
    computerId: "nuc",
    lines: [{ line: { kind: "direct", address: "dev@nuc.lan" }, first: true, recorded: true, inUse: true, hostKey: "own", refused: null, last: null }],
    inUse: "dev@nuc.lan",
    previous: null,
    lastSwitch: null,
    basis: null,
    helper: "lines",
  };
  it("成员（可以邀请的也是成员）：没有加的入口；管理员有", () => {
    strictEqual(lineRowsOf(view, "member", "dev@nuc.lan", true).add.relay, false);
    strictEqual(lineRowsOf(view, "manager", "dev@nuc.lan", true).add.relay, true);
  });
});

describe("问璇玑带过去的", () => {
  it("哪一步坏在哪、原话、填的中转站；公钥与钥匙路径不带", () => {
    const state = relayAskStateOf({
      computer: COMPUTER,
      probe: {
        reachable: true,
        me: { id: "p1", name: "Alex" },
        people: [{ id: "p1", name: "Alex", manager: true, mayInvite: true, hasKey: true }],
        home: "/home/dev",
        claudePath: "/home/dev/.local/bin/claude",
        python3: true,
        os: "linux",
        loginDirs: [],
        loginDir: null,
      },
      viewer: "manager",
      auth: { state: "off", methods: ["publickey"] },
      draft: FILLED,
      trial: { state: "idle" },
      problem: { sentence: "The forwarding is installed but can't reach relay.example.net. ssh says:", detail: `orbita@relay.example.net: Permission denied (publickey). ${KEY} ~/.ssh/orbita_relay` },
    });
    strictEqual(state.page, "route");
    const card = askCardOf(state, en);
    ok(card.hasError, card.text);
    ok(card.text.includes("can't reach relay.example.net"));
    ok(card.text.includes("Permission denied (publickey)"));
    ok(!card.text.includes("AAAAC3NzaC1lZDI1NTE5"), card.text);
    ok(!card.text.includes("orbita_relay"), card.text);
  });

  it("没做成的那半句：认得的照说，不认得的（更新的助手报来的）按「没成功」说", () => {
    strictEqual(failureWords("offline", "lab-pc", w), "can't reach lab-pc");
    strictEqual(failureWords("conflict", "lab-pc", w), w.failure.conflict);
    strictEqual(failureWords("something-new", "lab-pc", w), w.failure.failed);
  });
});

describe("中转站那头自己配：填的、选的存下来，换一边不丢", () => {
  const SELF: CloudRelayDraft = { ...FILLED, side: "self", login: "alex@relay.example.net", host: "relay.example.net" };

  it("改自己的登录：地址跟着换；配好了的记号作废", () => {
    const edited = editRelayDraft({ ...SELF, marks: { prepared: true } }, "login", "alex@relay2.example.net", "prepare");
    strictEqual(edited.host, "relay2.example.net");
    strictEqual(edited.marks?.prepared, false);
    strictEqual(editRelayDraft(SELF, "login", "alex", "prepare").host, "");
    strictEqual(editRelayDraft({ ...SELF, marks: { prepared: true } }, "port", "2300", "prepare").marks?.prepared, false);
  });

  it("换一边再换回来：填过的、做过的都在；选自己配时地址取自己的登录", () => {
    const owner = chooseRelaySide({ ...SELF, marks: { prepared: true, sent: true } }, "owner");
    deepStrictEqual(owner, { ...SELF, side: "owner", marks: { prepared: true, sent: true } });
    const back = chooseRelaySide(owner, "self");
    deepStrictEqual(back, { ...SELF, marks: { prepared: true, sent: true } });
    strictEqual(chooseRelaySide({ ...FILLED, host: "old.example.net", login: "alex@relay.example.net" }, "self").host, "relay.example.net");
    strictEqual(chooseRelaySide({ ...FILLED, host: "old.example.net", login: "" }, "self").host, "old.example.net");
    strictEqual(planOf(page({ draft: owner })).current, "reply");
    strictEqual(planOf(page({ draft: back })).current, "tunnel");
  });

  it("存盘再读回来（重启走这一份）：选的一边、登录、配好了都在，页面停在原来那一步", () => {
    const typed = markRelayDraft(SELF, "prepared");
    const restored = copyCloudRelayDraft(JSON.parse(JSON.stringify(copyCloudRelayDraft(typed))) as CloudRelayDraft);
    deepStrictEqual(restored, { ...SELF, marks: { prepared: true } });
    strictEqual(planOf(page({ draft: restored })).current, "tunnel");
    strictEqual(planOf(page({ draft: { ...SELF } })).current, "prepare");
  });

  it("那边装着转发、本机草稿是自己配：配好了也算做过，停在试一次", () => {
    const resumed = resumeDraft(SELF, RUNNING, []);
    strictEqual(resumed.side, "self");
    strictEqual(resumed.marks?.prepared, true);
    strictEqual(planOf(page({ draft: resumed, tunnel: { state: "report", tunnel: RUNNING } })).current, "line");
  });

  it("每行右边：选了哪一边、配到哪里；没选时写要你选；做完的问题与配好了都能点开再来", () => {
    const fresh = shown(page({ draft: relayDraftWithSuggestions(EMPTY_RELAY_DRAFT), key: { state: "making" } }));
    strictEqual(fresh[2], "side:todo Needs your choice");
    const ready = page({ draft: markRelayDraft(SELF, "prepared") });
    deepStrictEqual(shown(ready).slice(2, 5), ["side:done You do", "prepare:done relay.example.net:2222", "tunnel:current"]);
    strictEqual(shown(page({ draft: SELF }))[3], "prepare:current");
    strictEqual(shown(page({ draft: { ...SELF, side: "self", login: "" } }))[3], "prepare:current");
    const plan = planOf(ready);
    deepStrictEqual(
      relayRowsOf(plan, null).map((row) => `${row.id}:${row.reopenable ? "reopen" : "-"}`),
      ["password:-", "key:-", "side:reopen", "prepare:reopen", "tunnel:-", "line:-"],
    );
    deepStrictEqual(
      relayRowsOf(plan, "side").map((row) => `${row.id}:${row.state}`),
      ["password:done", "key:done", "side:current", "prepare:done", "tunnel:todo", "line:todo"],
    );
    strictEqual(zh.cloud.relaySteps.fact.side.self, "你自己配");
    strictEqual(zh.cloud.relaySteps.fact.side.owner, "中转站的主人配");
  });

  it("旧助手（手动）也是同一个问题、同一步", () => {
    const manual = page({ key: { state: "unavailable" }, draft: { ...SELF, pastedKey: KEY } });
    deepStrictEqual(planOf(manual).steps.map((step) => step.id), ["password", "key", "side", "prepare", "tunnel", "line"]);
    const ready = { ...manual, draft: { ...manual.draft, marks: { prepared: true } } };
    strictEqual(manualTestShown(planOf(ready), relayFactsOf(ready, COMPUTER, "linux", OWN)), true);
  });
});

describe("试一次连不上那个端口", () => {
  it("没有回应才算（多半是云厂商的防火墙）；被拒、找不到名字不算", () => {
    strictEqual(relayUnreachable({ outcome: "timeout", detail: "x" }), true);
    strictEqual(relayUnreachable({ outcome: "line", failure: "timeout" }), true);
    strictEqual(relayUnreachable({ outcome: "refused", detail: "x" }), false);
    strictEqual(relayUnreachable({ outcome: "not-found", detail: "x" }), false);
    strictEqual(relayUnreachable({ outcome: "line", failure: "duplicate" }), false);
  });

  it("给中转站主人的那一句：只说放行 TCP 端口（中英）", () => {
    strictEqual(zh.cloud.relaySteps.say.firewallAsk("relay.example.net", "2222"), "请在云厂商的防火墙（安全组）里为 relay.example.net 放行 TCP 2222 端口的入站连接。");
    strictEqual(en.cloud.relaySteps.say.firewallAsk("relay.example.net", "2222"), "Please allow inbound TCP 2222 to relay.example.net in the hosting provider's firewall (security group).");
    ok(zh.cloud.relaySteps.say.unreachable("2222").includes("云厂商"));
  });
});
