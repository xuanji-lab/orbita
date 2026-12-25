import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CloudComputer, CloudProbe } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  admitWaitingShown,
  applyProbe,
  inviteLineState,
  redeemDue,
  withoutInvite,
  currentStep,
  displayNameFor,
  finishedComputers,
  headingOf,
  nameFormOf,
  newlyDone,
  pendingRecordOf,
  recheckDelayMs,
  recordedCheckFor,
  resumeProgress,
  startProgress,
  stepLine,
  stepState,
  STEPS,
  trustedHost,
  unfinishedRows,
  type JoinProgress,
  type JoinTarget,
} from "./join-flow.ts";

const FP = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const candidate: JoinTarget = { ssh: "dev@gpubox:2201", name: "gpubox", fingerprints: [FP], invited: true, computerId: null };
const off = (reason: Extract<CloudProbe, { reachable: false }>["reason"]): CloudProbe => ({ reachable: false, reason, detail: `ssh: ${reason}` });
const up: CloudProbe = { reachable: true, me: null, people: [], home: "/home/dev", claudePath: "/usr/bin/claude", python3: true, os: "linux", loginDirs: [], loginDir: null };

const states = (progress: JoinProgress): string => STEPS.map((step) => `${step}:${stepState(progress, step)}`).join(" ");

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

describe("每一步那一行：做完的说确立了什么，后面的说它是做什么的", () => {
  it("zh：刚打开 / 停在第 3 步（与邀请一致）/ 第 4 步（以前确认过）", () => {
    const m = zh.cloud.join;
    const lines = (progress: JoinProgress) => STEPS.map((step) => stepLine(progress, step, m));
    deepStrictEqual(lines(startProgress()), ["把同事发来的邀请整段贴进来，或者直接填地址。", "防止连到冒充的机器。", "把你的公钥交给管那台互联电脑的人。", "同事看到的你。"]);
    const atAdmit = applyProbe(trustedHost(applyProbe(startProgress(), off("host-key"), { candidate }), "invitation"), off("no-key"));
    deepStrictEqual(lines(atAdmit), ["找到了 dev@gpubox:2201。", "和邀请里写的一致。", null, "同事看到的你。"]);
    const known = applyProbe(startProgress(), up, { candidate });
    deepStrictEqual(lines(known), ["找到了 dev@gpubox:2201。", "这台电脑以前确认过。", "它认得这台电脑了。", null]);
    const manual = applyProbe(trustedHost(applyProbe(startProgress(), off("host-key"), { candidate }), "manual"), up);
    strictEqual(stepLine(manual, "verify", m), "你核对过它的主机指纹。");
  });

  it("en：同样的几行", () => {
    const m = en.cloud.join;
    const atAdmit = applyProbe(trustedHost(applyProbe(startProgress(), off("host-key"), { candidate }), "invitation"), off("no-key"));
    deepStrictEqual(STEPS.map((step) => stepLine(atAdmit, step, m)), ["Found dev@gpubox:2201.", "Matches the invitation.", null, "What the others see."]);
  });

  it("标题：知道名字了是「加入 名字」（贴进来的邀请里带的、或找到的那台），否则「添加互联电脑」", () => {
    strictEqual(headingOf(startProgress(), null, zh.cloud.join, zh.cloud.add), "添加互联电脑");
    strictEqual(headingOf(startProgress(), "gpubox", zh.cloud.join, zh.cloud.add), "加入 gpubox");
    strictEqual(headingOf(applyProbe(startProgress(), off("no-key"), { candidate: { ...candidate, name: "lab" } }), "gpubox", en.cloud.join, en.cloud.add), "Join lab");
  });

  it("新打上的勾：一次探测可以连着勾上几步（邀请对上、钥早就加好了：1–3 一起）", () => {
    const before = startProgress();
    deepStrictEqual(newlyDone(before, applyProbe(before, up, { candidate })), ["find", "verify", "admit"]);
    const hostKey = applyProbe(before, off("host-key"), { candidate });
    deepStrictEqual(newlyDone(before, hostKey), ["find"]);
    deepStrictEqual(newlyDone(hostKey, hostKey), []);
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
    strictEqual(stepLine(next, "verify", zh.cloud.join), "和邀请里写的一致。");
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
      strictEqual(stepLine(next, "verify", zh.cloud.join), "这台电脑以前确认过。");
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
    strictEqual(stepLine(resumed, "verify", zh.cloud.join), "和邀请里写的一致。");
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

describe("第 4 步（起个名字）：已有的名字摆着、点了先问一句、一屏只有一个主按钮", () => {
  const people = [
    { id: "me", name: "Kai" },
    { id: "a", name: "Alex Lin" },
    { id: "b", name: "Sam Lee" },
  ];

  it("没人起过名：不出「在别的设备上用过这台？」那一行，框旁的按钮是主按钮", () => {
    deepStrictEqual(nameFormOf({ people: [], meId: null, pickedId: null, renaming: false }), { names: [], confirm: null, saveIsPrimary: true });
  });

  it("已有名字不用展开就摆着，我自己不在里面", () => {
    const view = nameFormOf({ people, meId: "me", pickedId: null, renaming: false });
    deepStrictEqual(view.names.map((entry) => entry.name), ["Alex Lin", "Sam Lee"]);
    strictEqual(view.confirm, null);
    strictEqual(view.saveIsPrimary, true);
    deepStrictEqual(nameFormOf({ people, meId: null, pickedId: null, renaming: false }).names.length, 3);
  });

  it("点了一个：原地问一句，「我是 X」成了主按钮，框旁的按钮退成次要的", () => {
    const view = nameFormOf({ people, meId: "me", pickedId: "b", renaming: false });
    deepStrictEqual(view.confirm, { personId: "b", name: "Sam Lee" });
    strictEqual(view.saveIsPrimary, false);
    deepStrictEqual(view.names.map((entry) => entry.picked), [false, true]);
  });

  it("点的是名单里没有的（或是我自己）：当没点", () => {
    for (const pickedId of ["me", "gone"]) deepStrictEqual(nameFormOf({ people, meId: "me", pickedId, renaming: false }).confirm, null);
  });

  it("改名时不给认领", () => {
    deepStrictEqual(nameFormOf({ people, meId: "me", pickedId: "a", renaming: true }), { names: [], confirm: null, saveIsPrimary: true });
  });

  it("界面照它摆：框旁的按钮按 saveIsPrimary 换主次；确认那一块一个主按钮一个安静的取消", () => {
    const join = readFileSync(new URL("./JoinCloudComputer.tsx", import.meta.url), "utf8");
    const settings = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
    for (const source of [join, settings]) ok(source.includes('className={view.saveIsPrimary ? "pv-btn accent" : "pv-btn line"}'));
    const picker = join.slice(join.indexOf("export function NamePicker("), join.indexOf("function NameStep("));
    strictEqual(picker.match(/pv-btn accent/g)?.length, 1);
    ok(picker.includes("t.cloud.adoptConfirm(view.confirm.name)") && picker.includes("{t.cloud.cancel}"));
  });

  it("文案：一句说谁看得到；问的那一句说后果；「选错了？移除再加」不再出现", () => {
    strictEqual(zh.cloud.identityIntro, "同伴会在你的会话和消息上看到这个名字。");
    strictEqual(en.cloud.identityIntro, "Others see this name on your sessions and messages.");
    strictEqual(zh.cloud.adoptIntro, "在别的设备上用过这台？选你自己：");
    strictEqual(zh.cloud.adoptAsk("Sam Lee"), "这台设备上的会话会算作 Sam Lee 的。");
    strictEqual(zh.cloud.adoptAsk("周航"), "这台设备上的会话会算作周航的。");
    strictEqual(en.cloud.adoptAsk("Sam Lee"), "Sessions from this device will count as Sam Lee's.");
    strictEqual(zh.cloud.adoptConfirm("Sam Lee"), "我是 Sam Lee");
    for (const table of [zh, en]) {
      ok(!("adoptUndo" in table.cloud));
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

  it("收起来的那一行：到起名字之前都是「现在」，到了就是做完了", () => {
    strictEqual(inviteLineState(startProgress()), "current");
    strictEqual(inviteLineState(applyProbe(startProgress(), off("no-key"), { candidate: coded, recorded: { kind: "match" } })), "current");
    strictEqual(inviteLineState(applyProbe(startProgress(), up, { candidate: coded, recorded: { kind: "match" } })), "done");
  });

  it("指纹对不上：照旧挡在第 2 步，不去登记", () => {
    const bad = applyProbe(startProgress(), off("no-key"), { candidate: coded, recorded: { kind: "mismatch", detail: "x" } });
    strictEqual(currentStep(bad), "verify");
    strictEqual(redeemDue(bad), false);
  });
});
