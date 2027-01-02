import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudComputer, CloudProbe } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  admitWaitingShown,
  applyProbe,
  redeemDue,
  withoutInvite,
  currentStep,
  displayNameFor,
  failedTries,
  finishedComputers,
  lineCheckDue,
  resumeStartOf,
  linesToMeasure,
  nameFormOf,
  pickAfter,
  pendingRecordOf,
  recheckDelayMs,
  recordedCheckFor,
  resumeProgress,
  startProgress,
  STEPS,
  trustedHost,
  unfinishedRows,
  type JoinProgress,
  type JoinTarget,
} from "./join-flow.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const FP = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const candidate: JoinTarget = { ssh: "dev@gpubox:2201", name: "gpubox", fingerprints: [FP], invited: true, computerId: null };
const off = (reason: Extract<CloudProbe, { reachable: false }>["reason"]): CloudProbe => ({ reachable: false, reason, detail: `ssh: ${reason}` });
const up: CloudProbe = { reachable: true, me: null, people: [], home: "/home/dev", claudePath: "/usr/bin/claude", python3: true, os: "linux", loginDirs: [], loginDir: null };

const states = (progress: JoinProgress): string => {
  const at = STEPS.indexOf(currentStep(progress));
  return STEPS.map((step, index) => `${step}:${index < at ? "done" : index === at ? "current" : "later"}`).join(" ");
};

describe("哪一步是现在：只由已经确立的事实定", () => {
  it("刚打开：第 1 步现在，其余在后面", () => {
    strictEqual(states(startProgress()), "find:current verify:later admit:later name:later");
  });

  it("没到得了服务器（找不到、超时、拒绝、别的）：还在第 1 步，结果留着给第 1 步显示", () => {
    for (const reason of ["not-found", "timeout", "refused", "unknown"] as const) {
      const next = applyProbe(startProgress(), off(reason), { candidate });
      strictEqual(currentStep(next), "find", reason);
      strictEqual(next.target, null);
      deepStrictEqual(next.outcome, off(reason));
    }
  });

  it("第一次连 / 主机密钥变了：找到了，第 2 步现在", () => {
    for (const reason of ["host-key", "host-key-changed"] as const) {
      const next = applyProbe(startProgress(), off(reason), { candidate });
      strictEqual(states(next), "find:done verify:current admit:later name:later", reason);
      deepStrictEqual(next.target, candidate);
    }
  });

  it("不接受钥：主机密钥这一关过了（本机以前就记着），第 3 步现在；通了：第 4 步现在", () => {
    const key = applyProbe(startProgress(), off("no-key"), { candidate });
    strictEqual(states(key), "find:done verify:done admit:current name:later");
    strictEqual(key.verified, "known");
    const ready = applyProbe(startProgress(), up, { candidate });
    strictEqual(states(ready), "find:done verify:done admit:done name:current");
  });

  it("按邀请核对、记下之后再探：第 2 步按「与邀请一致」打勾；人核对过的按「核对过」", () => {
    const hostKey = applyProbe(startProgress(), off("host-key"), { candidate });
    const viaInvite = applyProbe(trustedHost(hostKey, "invitation"), off("no-key"));
    strictEqual(viaInvite.verified, "invitation");
    strictEqual(currentStep(viaInvite), "admit");
    const viaHand = applyProbe(trustedHost(hostKey, "manual"), up);
    strictEqual(viaHand.verified, "manual");
    strictEqual(currentStep(viaHand), "name");
  });

  it("记下了、ssh 还是报第一次连：第 2 步还是现在（不打勾）", () => {
    const hostKey = applyProbe(startProgress(), off("host-key"), { candidate });
    const stuck = applyProbe(trustedHost(hostKey, "invitation"), off("host-key"));
    strictEqual(currentStep(stuck), "verify");
    strictEqual(stuck.verified, null);
  });

  it("第 3 步自己再看（quiet）：线路慢、超时就当没发生——勾不收回、结果不变；对方加上了就往下走", () => {
    const waiting = applyProbe(startProgress(), off("no-key"), { candidate });
    for (const reason of ["timeout", "refused", "not-found", "unknown"] as const) {
      strictEqual(applyProbe(waiting, off(reason), { quiet: true }), waiting, reason);
    }
    strictEqual(currentStep(applyProbe(waiting, off("no-key"), { quiet: true })), "admit");
    strictEqual(currentStep(applyProbe(waiting, up, { quiet: true })), "name");
    // 人手点的那一次没连到：结果给第 3 步显示，勾也不收回
    const manual = applyProbe(waiting, off("timeout"));
    strictEqual(states(manual), "find:done verify:done admit:current name:later");
    deepStrictEqual(manual.outcome, off("timeout"));
  });

  it("后来又报第一次连（本机的记录被删了）：第 2 步重新成了现在，第 3 步的勾收回", () => {
    const named = applyProbe(startProgress(), up, { candidate });
    const lost = applyProbe(named, off("host-key"));
    strictEqual(states(lost), "find:done verify:current admit:later name:later");
  });
});

describe("第 3 步的「正在等对方加上」：有钥匙可发才画", () => {
  it("本机没有钥匙：只有那句话与「生成一把密钥」，不说在等", () => {
    strictEqual(admitWaitingShown({ state: "ready", key: null }), false);
  });
  it("有钥匙：在等，能再看一次", () => {
    strictEqual(admitWaitingShown({ state: "ready", key: { line: "ssh-ed25519 AAAA" } }), true);
  });
  it("还在读、读不出来：不先画出来", () => {
    strictEqual(admitWaitingShown({ state: "loading" }), false);
    strictEqual(admitWaitingShown({ state: "failed" }), false);
  });
});

describe("第 3 步自己再看一次的节奏", () => {
  it("头 2 分钟每 5 秒、10 分钟内每 15 秒、1 小时内每分钟、之后每 5 分钟", () => {
    deepStrictEqual(
      [0, 119_999, 120_000, 599_999, 600_000, 3_599_999, 3_600_000, 86_400_000].map(recheckDelayMs),
      [5_000, 5_000, 15_000, 15_000, 60_000, 60_000, 300_000, 300_000],
    );
  });
});

describe("本机早就记着这台、邀请里又带着指纹：先拿记着的比，不因为认得就打勾（2026-12-24）", () => {
  it("要不要比：邀请里有指纹、第 2 步还没过、这一次也没刚记下、ssh 过了主机密钥这一关", () => {
    strictEqual(recordedCheckFor(startProgress(), up, candidate), candidate);
    strictEqual(recordedCheckFor(startProgress(), off("no-key"), candidate), candidate);
    strictEqual(recordedCheckFor(startProgress(), off("host-key"), candidate), null);
    strictEqual(recordedCheckFor(startProgress(), off("timeout"), candidate), null);
    strictEqual(recordedCheckFor(startProgress(), up, { ...candidate, fingerprints: [] }), null);
    const found = applyProbe(startProgress(), off("host-key"), { candidate });
    strictEqual(recordedCheckFor(trustedHost(found, "invitation"), up), null);
  });

  it("一致：第 2 步打勾，那一行说和邀请一致", () => {
    const next = applyProbe(startProgress(), up, { candidate, recorded: { kind: "match" } });
    strictEqual(states(next), "find:done verify:done admit:done name:current");
    strictEqual(next.verified, "invitation");
    strictEqual(pendingRecordOf(next)?.verified, "invitation");
  });

  it("对不上：停在第 2 步，带着原话；钥早就被接受了也不往下走", () => {
    for (const probe of [up, off("no-key")]) {
      const next = applyProbe(startProgress(), probe, { candidate, recorded: { kind: "mismatch", detail: "recorded: X" } });
      strictEqual(states(next), "find:done verify:current admit:later name:later");
      strictEqual(next.mismatch, "recorded: X");
      strictEqual(pendingRecordOf(next)?.verified, null);
    }
  });

  it("读不出（或没问）：照旧算以前确认过，从不说一致", () => {
    for (const recorded of [{ kind: "unknown" as const, detail: "x" }, undefined]) {
      const next = applyProbe(startProgress(), up, { candidate, recorded });
      strictEqual(next.verified, "known");
      strictEqual(next.mismatch, null);
    }
  });

  it("继续：上次只是「以前确认过」、邀请里又带着指纹的，回到第 2 步再比；手填地址的照样打勾", () => {
    strictEqual(currentStep(resumeProgress({ kind: "pending", addition: { ssh: "dev@gpubox", name: "gpubox", fingerprints: [FP], verified: "known" } })), "verify");
    strictEqual(currentStep(resumeProgress({ kind: "pending", addition: { ssh: "dev@gpubox", name: "gpubox", fingerprints: [], verified: "known" } })), "admit");
  });
});

describe("还没加完的那一条", () => {
  const computer = (id: string, ssh: string, named: boolean): CloudComputer => ({ id, name: id, ssh, claudeConfigDir: null, me: named ? { id: "a".repeat(32), name: "小林" } : null, roster: null });

  it("邀请里不止一条：每一条都记进未完成的那条，接着走时原样回到 target（还能换别的线路）", () => {
    const lines = [
      { kind: "direct" as const, ssh: "dev@teamhost" },
      { kind: "tailscale" as const, ssh: "dev@teamhost.example.ts.net" },
      { kind: "relay" as const, ssh: "dev@relay.example.net:2223" },
    ];
    const found = applyProbe(startProgress(), off("host-key"), { candidate: { ...candidate, ssh: "dev@relay.example.net:2223", invitationLines: lines } });
    const record = pendingRecordOf(found);
    deepStrictEqual(record?.invitationLines, lines);
    strictEqual(record?.ssh, "dev@relay.example.net:2223");
    if (record === null) throw new Error("no record");
    deepStrictEqual(resumeProgress({ kind: "pending", addition: record }).target?.invitationLines, lines);
    strictEqual(pendingRecordOf(applyProbe(startProgress(), off("host-key"), { candidate }))?.invitationLines, undefined);
  });

  it("找到之前不记；找到之后记地址、名字、指纹，第 2 步过了记怎么过的；改版前存下的那台不另记", () => {
    strictEqual(pendingRecordOf(startProgress()), null);
    const found = applyProbe(startProgress(), off("host-key"), { candidate });
    deepStrictEqual(pendingRecordOf(found), { ssh: "dev@gpubox:2201", name: "gpubox", fingerprints: [FP], verified: null });
    const verified = applyProbe(trustedHost(found, "invitation"), off("no-key"));
    deepStrictEqual(pendingRecordOf(verified)?.verified, "invitation");
    strictEqual(pendingRecordOf(resumeProgress({ kind: "computer", computer: computer("old", "dev@old", false) })), null);
  });

  it("继续：已经确立的照样打勾（还没再探），停在接下来那一步", () => {
    const resumed = resumeProgress({ kind: "pending", addition: { ssh: "dev@gpubox", name: "gpubox", fingerprints: [FP], verified: "invitation" } });
    strictEqual(states(resumed), "find:done verify:done admit:current name:later");
    strictEqual(resumed.verified, "invitation");
    strictEqual(resumed.target?.invited, true);
    const notVerified = resumeProgress({ kind: "pending", addition: { ssh: "dev@gpubox", name: "gpubox", fingerprints: [], verified: null } });
    strictEqual(currentStep(notVerified), "verify");
    strictEqual(notVerified.target?.invited, false);
    strictEqual(currentStep(applyProbe(resumed, up)), "name");
    strictEqual(currentStep(applyProbe(resumed, off("host-key"))), "verify");
    strictEqual(applyProbe(resumed, off("no-key")).verified, "invitation");
  });

  it("改版前加上、还没起名的那台：前三步打勾，停在第 4 步；探出来不接受钥就回到第 3 步", () => {
    const resumed = resumeProgress({ kind: "computer", computer: computer("render-box", "render@10.0.0.42", false) });
    strictEqual(states(resumed), "find:done verify:done admit:done name:current");
    strictEqual(resumed.target?.computerId, "render-box");
    strictEqual(currentStep(applyProbe(resumed, off("no-key"))), "admit");
  });

  it("列表：起好名字的才是卡片；没起名的与本机记着的是「还没加完」的行；记着的地址已经是一台互联电脑了就不再列（22 与不写同一个）", () => {
    const computers = [computer("gpubox", "dev@gpubox", true), computer("labbox", "dev@labbox", false)];
    deepStrictEqual(finishedComputers(computers).map((c) => c.id), ["gpubox"]);
    const pending = [
      { ssh: "dev@newhost", name: "newhost", fingerprints: [], verified: null },
      { ssh: "dev@gpubox:22", name: "gpubox", fingerprints: [], verified: "known" as const },
    ];
    deepStrictEqual(
      unfinishedRows(computers, pending).map((row) => (row.kind === "computer" ? `computer:${row.computer.id}` : `pending:${row.addition.ssh}`)),
      ["computer:labbox", "pending:dev@newhost"],
    );
  });

  it("显示名：邀请里带的优先、与本机的名字去重；没有、或不合格就从地址推", () => {
    strictEqual(displayNameFor("gpubox", "dev@10.0.0.1:2201", []), "gpubox");
    strictEqual(displayNameFor("gpubox", "dev@10.0.0.1:2201", ["gpubox"]), "gpubox-2");
    strictEqual(displayNameFor(null, "dev@10.0.0.1:2201", []), "10.0.0.1");
    strictEqual(displayNameFor("  ", "dev@lab.example:2201", []), "lab");
    strictEqual(displayNameFor("x".repeat(41), "dev@lab", []), "lab");
  });
});

describe("第 4 步（起个名字）：一句话问，名字从左排，选了按右边的「确认」", () => {
  const people = [
    { id: "me", name: "Kai" },
    { id: "a", name: "Alex Lin" },
    { id: "b", name: "Sam Lee" },
  ];
  const form = (pickedId: string | null, busy = false, renaming = false) => nameFormOf({ people, meId: "me", pickedId, renaming, busy });

  it("没人起过名：不出这一块", () => {
    deepStrictEqual(nameFormOf({ people: [], meId: null, pickedId: null, renaming: false, busy: false }), { names: [], choice: null, confirm: { enabled: false, spinning: false } });
  });

  it("已有名字不用展开就摆着，我自己不在里面；「确认」一开始就在、按不了", () => {
    const view = form(null);
    deepStrictEqual(view.names, [
      { id: "a", name: "Alex Lin", picked: false, disabled: false },
      { id: "b", name: "Sam Lee", picked: false, disabled: false },
    ]);
    strictEqual(view.choice, null);
    deepStrictEqual(view.confirm, { enabled: false, spinning: false });
    strictEqual(nameFormOf({ people, meId: null, pickedId: null, renaming: false, busy: false }).names.length, 3);
  });

  it("选了一个：只它按下，「确认」能按", () => {
    const view = form("b");
    deepStrictEqual(view.names.map((entry) => entry.picked), [false, true]);
    deepStrictEqual(view.choice, { personId: "b", name: "Sam Lee" });
    deepStrictEqual(view.confirm, { enabled: true, spinning: false });
  });

  it("点别的就换过去，再点选中的那个就不选了", () => {
    strictEqual(pickAfter(null, "a"), "a");
    strictEqual(pickAfter("a", "b"), "b");
    strictEqual(pickAfter("b", "b"), null);
    deepStrictEqual(form(pickAfter("b", "b")).confirm, { enabled: false, spinning: false });
  });

  it("点的是名单里没有的（或是我自己）：当没选", () => {
    for (const pickedId of ["me", "gone"]) {
      strictEqual(form(pickedId).choice, null);
      strictEqual(form(pickedId).confirm.enabled, false);
    }
  });

  it("认领在路上：「确认」转圈、按不了，名字都按不了；存名字在路上（没选名字）：名字按不了、「确认」不转圈", () => {
    const claiming = form("a", true);
    deepStrictEqual(claiming.confirm, { enabled: false, spinning: true });
    ok(claiming.names.every((entry) => entry.disabled));
    const saving = form(null, true);
    deepStrictEqual(saving.confirm, { enabled: false, spinning: false });
    ok(saving.names.every((entry) => entry.disabled));
  });

  it("改名时不给认领", () => {
    deepStrictEqual(form("a", false, true).names, []);
    strictEqual(form("a", false, true).choice, null);
  });

  it("界面照它摆：没有实心主按钮；名字与「确认」在同一排里，「确认」在最后；没有「我是 X」与取消，选了也不多出一句", () => {
    const join = readSource(new URL("./JoinCloudComputer.tsx", import.meta.url));
    const settings = readSource(new URL("./CloudSettings.tsx", import.meta.url));
    strictEqual(join.match(/pv-btn accent/g), null);
    ok(settings.includes('className="pv-btn line" data-role="save"'));
    const picker = join.slice(join.indexOf("export function NamePicker("), join.indexOf("/** 新加的起好名字才写进本机配置"));
    strictEqual(picker.match(/<StepSay>/g)?.length, 1);
    doesNotMatch(picker, /adoptAsk|adoptConfirm|t\.cloud\.cancel|cloud-adopt-confirm|role="alert"/);
    const row = picker.indexOf('<div className="cl-name-pick">');
    const name = picker.indexOf('className="pv-btn line cl-name-pick-name"');
    const confirm = picker.indexOf('className="pv-btn line cl-name-pick-confirm"');
    ok(row > 0 && name > row && confirm > name);
    match(picker, /aria-pressed=\{person\.picked\}/);
    match(picker, /disabled=\{person\.disabled\}/);
    match(picker, /onClick=\{\(\) => props\.onPick\(pickAfter\(current, person\.id\)\)\}/);
    match(picker, /disabled=\{!view\.confirm\.enabled\}/);
    match(picker, /\{view\.confirm\.spinning && <Icon name="loader-circle" size=\{14\} spin \/>\}\s*\{t\.cloud\.cards\.action\.confirm\}/);
    for (const source of [join, settings]) {
      match(source, /<NamePicker[\s\S]{0,40}view=\{view\}[\s\S]{0,20}onPick=\{setPickedId\}/);
      doesNotMatch(source, /onCancel=\{\(\) => setPickedId\(null\)\}/);
    }
    match(join, /nameFormOf\(\{ people: probe\.people, meId: probe\.me\?\.id \?\? null, pickedId, renaming: false, busy: saving \}\)/);
    match(settings, /nameFormOf\(\{ people: probe\.people, meId: probe\.me\?\.id \?\? null, pickedId, renaming: false, busy \}\)/);
  });

  it("排版：名字从左排、隔 8、按需折行，长名字在键里截断；「确认」推到右端；旧的确认块样式没了", () => {
    const css = readSource(new URL("./cloud.css", import.meta.url));
    const block = (selector: string): string => {
      const at = css.indexOf(`${selector} {`);
      ok(at >= 0, selector);
      return css.slice(at, css.indexOf("}", at));
    };
    match(block(".cl-name-pick"), /flex-wrap: wrap;[\s\S]*gap: var\(--space-2\);/);
    doesNotMatch(block(".cl-name-pick"), /justify-content/);
    match(block(".cl-name-pick-name"), /min-width: 0;\s*max-width: 100%;/);
    match(block(".cl-name-pick-text"), /text-overflow: ellipsis;\s*white-space: nowrap;/);
    match(block(".cl-name-pick-confirm"), /flex: none;\s*margin-left: auto;/);
    match(block('.cl-name-pick-name[aria-pressed="true"]'), /background: var\(--option-active-bg\);/);
    doesNotMatch(css, /cloud-adopt-confirm/);
  });

  it("文案：一句话既问又说后果；「我是 X」「会算作 X 的」不在了", () => {
    strictEqual(zh.cloud.identityIntro, "队友会在你的会话和消息上看到这个名字。");
    strictEqual(en.cloud.identityIntro, "Others see this name on your sessions and messages.");
    strictEqual(zh.cloud.adoptIntro, "在别的设备上用过这台？选你自己，这台设备上的会话就算在这个名字下。");
    strictEqual(en.cloud.adoptIntro, "Used it from another device? Pick yourself, and sessions from this device count under that name.");
    strictEqual(zh.cloud.cards.action.confirm, "确认");
    strictEqual(en.cloud.cards.action.confirm, "Confirm");
    for (const table of [zh, en]) {
      for (const gone of ["adoptAsk", "adoptConfirm", "adoptUndo"]) ok(!(gone in table.cloud), gone);
      doesNotMatch(JSON.stringify(table.cloud.join), /选错了|wrong one/);
    }
    match(zh.cloud.identityTaken("Sam Lee", "gpubox"), /^「Sam Lee」已经有人用了/);
    doesNotMatch(zh.cloud.identityTaken("Sam Lee", "gpubox"), /gpubox/);
  });
});


describe("带邀请码的那一次", () => {
  const coded: JoinTarget = { ...candidate, invite: { expiresAt: Date.UTC(2026, 11, 26) } };

  it("连不上（线路断着）也先记下这一条，码的到期时刻跟着存；不带码的照旧不记", () => {
    const down = applyProbe(startProgress(), off("timeout"), { candidate: coded });
    deepStrictEqual(down.target, coded);
    deepStrictEqual(pendingRecordOf(down)?.invite, { expiresAt: Date.UTC(2026, 11, 26) });
    strictEqual(applyProbe(startProgress(), off("timeout"), { candidate }).target, null);
    strictEqual(applyProbe(startProgress(), off("timeout"), { candidate: coded, quiet: true }).target, null);
  });

  it("从未完成的那一行接着走：码还在", () => {
    const resumed = resumeProgress({ kind: "pending", addition: { ssh: coded.ssh, name: coded.name, fingerprints: [FP], verified: null, invite: { expiresAt: 5 } } });
    deepStrictEqual(resumed.target?.invite, { expiresAt: 5 });
    strictEqual(resumed.target?.invited, true);
    strictEqual(resumeProgress({ kind: "pending", addition: { ssh: coded.ssh, name: coded.name, fingerprints: [], verified: "known" } }).target?.invite, undefined);
  });

  it("该去登记：第 3 步、对方说不认得本机、手里有码；别的时候都不", () => {
    const admit = applyProbe(startProgress(), off("no-key"), { candidate: coded, recorded: { kind: "match" } });
    strictEqual(currentStep(admit), "admit");
    strictEqual(redeemDue(admit), true);
    strictEqual(redeemDue(withoutInvite(admit)), false);
    strictEqual(redeemDue(applyProbe(startProgress(), off("host-key"), { candidate: coded })), false);
    strictEqual(redeemDue(applyProbe(startProgress(), up, { candidate: coded })), false);
    strictEqual(redeemDue({ ...admit, outcome: off("timeout") }), false);
  });

  it("码用掉（或作废）之后记录里不再带码", () => {
    const admit = applyProbe(startProgress(), off("no-key"), { candidate: coded, recorded: { kind: "match" } });
    strictEqual(pendingRecordOf(withoutInvite(admit))?.invite, undefined);
    strictEqual(withoutInvite(admit).target?.ssh, coded.ssh);
  });

  it("指纹对不上：照旧挡在第 2 步，不去登记", () => {
    const bad = applyProbe(startProgress(), off("no-key"), { candidate: coded, recorded: { kind: "mismatch", detail: "x" } });
    strictEqual(currentStep(bad), "verify");
    strictEqual(redeemDue(bad), false);
  });
});

describe("加入之后量线路：试过没用上的不再量", () => {
  const lines = [
    { kind: "direct" as const, ssh: "dev@teamhost-dead" },
    { kind: "tailscale" as const, ssh: "dev@teamhost.example.ts.net" },
    { kind: "relay" as const, ssh: "dev@relay.example.net:2231" },
    { kind: "tailscale" as const, ssh: "dev@later.example.ts.net" },
  ];
  const tried = (ssh: string, outcome: "offered" | "mismatch" | "unreachable", line: number) => ({ line, ssh, kind: "direct" as const, outcome, reason: null, fingerprint: null, detail: "" });

  it("连不上的、钥不在邀请里的算没用上；连上的那条不算", () => {
    deepStrictEqual(failedTries([tried("dev@teamhost-dead", "unreachable", 0), tried("dev@teamhost.example.ts.net", "mismatch", 1), tried("dev@relay.example.net:2231", "offered", 2)]), ["dev@teamhost-dead", "dev@teamhost.example.ts.net"]);
  });

  it("量加入走的那条和它后面没试过的几条", () => {
    deepStrictEqual(
      linesToMeasure(lines, ["dev@teamhost-dead", "dev@teamhost.example.ts.net"], "dev@relay.example.net:2231").map((line) => line.ssh),
      ["dev@relay.example.net:2231", "dev@later.example.ts.net"],
    );
  });

  it("没试别的（第一条就连上了）：整份邀请都量", () => {
    deepStrictEqual(linesToMeasure(lines, [], "dev@teamhost-dead"), lines);
  });

  it("加入走的那条就算也在没用上的里，也照样量", () => {
    deepStrictEqual(linesToMeasure(lines, ["dev@relay.example.net:2231"], "dev@relay.example.net:2231").map((line) => line.ssh), lines.map((line) => line.ssh));
  });
});

describe("重新打开没加完的那台：从哪里开始", () => {
  const invitationLines = [
    { kind: "direct" as const, ssh: "dev@teamhost-dead" },
    { kind: "tailscale" as const, ssh: "dev@teamhost.example.ts.net" },
    { kind: "relay" as const, ssh: "dev@relay.example.net:2231" },
  ];
  const stored = (ssh: string, patch: Partial<JoinTarget> = {}): JoinTarget => ({ ssh, name: "teamhost", fingerprints: [FP], invited: true, computerId: null, invitationLines, ...patch });

  it("还停在邀请的第一条：直接按邀请的先后试，不先单连第一条", () => {
    strictEqual(resumeStartOf(stored("dev@teamhost-dead")), "join");
  });

  it("已经换到别的一条：先连那一条", () => {
    strictEqual(resumeStartOf(stored("dev@relay.example.net:2231")), "probe");
  });

  it("只有一条、或邀请没写指纹、或没记邀请：照旧先连", () => {
    strictEqual(resumeStartOf(stored("dev@teamhost-dead", { invitationLines: invitationLines.slice(0, 1) })), "probe");
    strictEqual(resumeStartOf(stored("dev@teamhost-dead", { fingerprints: [] })), "probe");
    const { invitationLines: _none, ...bare } = stored("dev@teamhost-dead");
    strictEqual(resumeStartOf(bare), "probe");
  });
});

describe("什么时候自己量线路（lineCheckDue）", () => {
  const named: JoinProgress = { target: candidate, verified: "invitation", trusted: null, admitted: true, outcome: up, mismatch: null };

  it("到了起名那一步、这一次真登进去了、邀请对得上：量", () => {
    strictEqual(lineCheckDue(named), true);
  });

  it("还没到起名那一步（对方还不认得本机）：不量，哪怕这一次连上了", () => {
    strictEqual(lineCheckDue({ ...named, admitted: false }), false);
    strictEqual(lineCheckDue({ ...named, verified: null }), false);
  });

  it("邀请对不上：不量", () => {
    strictEqual(lineCheckDue({ ...named, mismatch: "the host key differs from the invitation" }), false);
  });

  it("这一次没连上、或还没连：不量", () => {
    strictEqual(lineCheckDue({ ...named, outcome: off("timeout") }), false);
    strictEqual(lineCheckDue({ ...named, outcome: null }), false);
  });
});
