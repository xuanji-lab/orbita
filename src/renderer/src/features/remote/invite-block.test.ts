import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CloudInvite, CloudInviteCreateResult, CloudInviteWithdrawResult } from "@shared/remote-setup";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { inviteBlockOf, inviteOpening, inviteOutcomeOf, type InviteBlockFacts, type InviteCode, type InviteOpeningDeps } from "./invite-block.ts";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

const base: InviteBlockFacts = { code: { s: "ok", code: "C" }, fingerprintsRead: true, pasteOpen: false, key: "empty", confirming: false, busy: false, outcome: null, tailscaleNote: false, stepsOpen: false };
const of = (patch: Partial<InviteBlockFacts>) => inviteBlockOf({ ...base, ...patch });

describe("邀请块：每种情形摆哪几行、哪几个按钮", () => {
  it("正在读指纹 / 正在生成：只有那一句和「关闭」，没有消息、没有贴公钥", () => {
    deepStrictEqual(of({ fingerprintsRead: false, code: { s: "making" } }), { say: "reading", message: false, pasteToggle: null, paste: false, add: null, confirm: null, outcome: null, steps: null });
    deepStrictEqual(of({ code: { s: "making" } }), { say: "making", message: false, pasteToggle: null, paste: false, add: null, confirm: null, outcome: null, steps: null });
    strictEqual(of({ fingerprintsRead: false }).say, "reading");
    strictEqual(of({ fingerprintsRead: false }).message, false);
    strictEqual(of({ fingerprintsRead: false, code: { s: "none", why: "unsupported" } }).paste, false);
  });

  it("码开好了：说钥匙的那一句、消息与复制；贴公钥收在按钮后面", () => {
    deepStrictEqual(of({}), { say: "key", message: true, pasteToggle: "show", paste: false, add: null, confirm: null, outcome: null, steps: null });
  });

  it("旧版那条路：按一下露出框，按钮改成收起；收起后框和结果都不在了", () => {
    const opened = of({ pasteOpen: true });
    strictEqual(opened.pasteToggle, "hide");
    strictEqual(opened.paste, true);
    deepStrictEqual(opened.add, { enabled: false });
    strictEqual(of({ pasteOpen: false, outcome: "added" }).outcome, null);
    strictEqual(of({ pasteOpen: false, key: "valid", confirming: true }).confirm, null);
  });

  for (const why of ["unsupported", "failed"] as const) {
    it(`没有码（${why}）：那一句换成为什么，框不用按就在，没有旧版按钮`, () => {
      const view = of({ code: { s: "none", why } });
      strictEqual(view.say, why);
      strictEqual(view.message, true);
      strictEqual(view.pasteToggle, null);
      strictEqual(view.paste, true);
      deepStrictEqual(view.add, { enabled: false });
    });
  }

  it("贴进合格的公钥才能按「加上这把公钥」；不合格、私钥、空都按不了", () => {
    deepStrictEqual(of({ pasteOpen: true, key: "valid" }).add, { enabled: true });
    for (const key of ["empty", "bad", "private"] as const) deepStrictEqual(of({ pasteOpen: true, key }).add, { enabled: false });
  });

  it("确认那一步：只在公钥合格时出现，取代「加上这把公钥」；忙时两个按钮都按不了", () => {
    deepStrictEqual(of({ pasteOpen: true, key: "valid", confirming: true }).confirm, { busy: false });
    strictEqual(of({ pasteOpen: true, key: "valid", confirming: true }).add, null);
    deepStrictEqual(of({ pasteOpen: true, key: "valid", confirming: true, busy: true }).confirm, { busy: true });
    strictEqual(of({ pasteOpen: true, key: "bad", confirming: true }).confirm, null);
    deepStrictEqual(of({ pasteOpen: true, key: "bad", confirming: true }).add, { enabled: false });
  });

  for (const outcome of ["added", "already", "offline", "invalid", "not-found"] as const) {
    it(`结果「${outcome}」照原样说出来，框和按钮还在`, () => {
      const view = of({ code: { s: "none", why: "unsupported" }, outcome });
      strictEqual(view.outcome, outcome);
      deepStrictEqual(view.add, { enabled: false });
    });
  }

  it("加公钥的结果对到那几句", () => {
    strictEqual(inviteOutcomeOf({ ok: true, added: true }), "added");
    strictEqual(inviteOutcomeOf({ ok: true, added: false }), "already");
    strictEqual(inviteOutcomeOf({ ok: false, failure: "offline", detail: "" }), "offline");
    strictEqual(inviteOutcomeOf({ ok: false, failure: "not-found", detail: "" }), "not-found");
  });
});

const INVITE: CloudInvite = { id: "a".repeat(32), expiresAt: 1 };

function harness(createResult: CloudInviteCreateResult | Error, withdrawResult: CloudInviteWithdrawResult = { ok: true, invites: [] }) {
  const log = { creates: 0, withdrawn: [] as string[], invites: [] as CloudInvite[][], codes: [] as InviteCode[] };
  let resolveCreate: () => void = () => undefined;
  const created = new Promise<void>((resolve) => (resolveCreate = resolve));
  const deps: InviteOpeningDeps = {
    create: () => {
      log.creates += 1;
      return created.then(() => {
        if (createResult instanceof Error) throw createResult;
        return createResult;
      });
    },
    withdraw: (id) => {
      log.withdrawn.push(id);
      return Promise.resolve(withdrawResult);
    },
    onInvites: (invites) => log.invites.push(invites),
    onCode: (code) => log.codes.push(code),
  };
  return { log, deps: () => deps, resolve: resolveCreate };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const OK: CloudInviteCreateResult = { ok: true, code: "CODE", invite: INVITE, invites: [INVITE] };

describe("邀请块：Tailscale 那几步就地展开", () => {
  it("线路不是 Tailscale：没有这颗按钮，也没有步骤", () => {
    strictEqual(of({}).steps, null);
    strictEqual(of({ stepsOpen: true }).steps, null);
  });

  it("是 Tailscale：收着时按钮是「看步骤」，正文里没有步骤", () => {
    deepStrictEqual(of({ tailscaleNote: true }).steps, { shown: false, toggle: "show" });
  });

  it("展开后步骤摆出来，按钮换成「收起步骤」", () => {
    deepStrictEqual(of({ tailscaleNote: true, stepsOpen: true }).steps, { shown: true, toggle: "hide" });
  });

  it("没码的块里一样能展开；消息还没出来时连说明一起不出现", () => {
    deepStrictEqual(of({ tailscaleNote: true, stepsOpen: true, code: { s: "none", why: "unsupported" } }).steps, { shown: true, toggle: "hide" });
    strictEqual(of({ tailscaleNote: true, code: { s: "making" } }).steps, null);
    strictEqual(of({ tailscaleNote: true, fingerprintsRead: false }).steps, null);
  });

  it("步骤与「复制这 n 步」是同一段字，摆成消息那种字；按钮带 aria-expanded，按的是展开收起，不再切页签", () => {
    const sheet = read("./InviteSheet.tsx");
    match(sheet, /const text = tailscaleStepsText\(r, props\.computer, props\.address\);/);
    match(sheet, /<p className="cl-step-say relay-text" data-tailscale-steps>\s*\{text\}/);
    match(sheet, /<CopyButton text=\{text\} label=\{r\.copySteps\} \/>/);
    match(sheet, /data-steps-toggle aria-expanded=\{props\.steps\.shown\} onClick=\{props\.onSteps\}/);
    match(sheet, /\{props\.steps\.toggle === "show" \? r\.seeSteps : r\.hideSteps\}/);
    doesNotMatch(sheet, /link\(r\.seeSteps\)/);
    match(sheet, /link\(r\.pickRoute\)/);
    const say = sheet.indexOf('data-note="tailscale"');
    const steps = sheet.indexOf("data-tailscale-steps");
    const row = sheet.indexOf("<CopyButton text={text}");
    ok(say > 0 && steps > say && row > steps);
    strictEqual(zh.cloud.route.hideSteps, "收起步骤");
    strictEqual(en.cloud.route.hideSteps, "Hide steps");
  });
});

describe("邀请块：一次打开只开一份，没人复制就撤掉", () => {
  it("StrictMode 下 mount → unmount → mount：只开一份，码照样给出来，不撤", async () => {
    const h = harness(OK);
    const opening = inviteOpening(true, h.deps);
    opening.mount();
    opening.unmount();
    opening.mount();
    h.resolve();
    await settle();
    strictEqual(h.log.creates, 1);
    deepStrictEqual(h.log.codes, [{ s: "ok", code: "CODE" }]);
    deepStrictEqual(h.log.invites, [[INVITE]]);
    deepStrictEqual(h.log.withdrawn, []);
  });

  it("关上时一次都没复制过：撤掉，等待中的行跟着换成撤后的", async () => {
    const after: CloudInvite[] = [{ id: "b".repeat(32), expiresAt: 2 }];
    const h = harness(OK, { ok: true, invites: after });
    const opening = inviteOpening(true, h.deps);
    opening.mount();
    h.resolve();
    await settle();
    opening.unmount();
    await settle();
    deepStrictEqual(h.log.withdrawn, [INVITE.id]);
    deepStrictEqual(h.log.invites, [[INVITE], after]);
  });

  it("复制过（按钮或手选复制）就不撤", async () => {
    const h = harness(OK);
    const opening = inviteOpening(true, h.deps);
    opening.mount();
    h.resolve();
    await settle();
    opening.copied();
    opening.unmount();
    await settle();
    deepStrictEqual(h.log.withdrawn, []);
  });

  it("还没开成就关了：开成那一刻撤掉，码不给出来", async () => {
    const h = harness(OK);
    const opening = inviteOpening(true, h.deps);
    opening.mount();
    opening.unmount();
    h.resolve();
    await settle();
    deepStrictEqual(h.log.withdrawn, [INVITE.id]);
    deepStrictEqual(h.log.codes, []);
  });

  it("撤不成：等待中的行不动", async () => {
    const h = harness(OK, { ok: false, failure: "offline", detail: "" });
    const opening = inviteOpening(true, h.deps);
    opening.mount();
    h.resolve();
    await settle();
    opening.unmount();
    await settle();
    deepStrictEqual(h.log.withdrawn, [INVITE.id]);
    deepStrictEqual(h.log.invites, [[INVITE]]);
  });

  it("只撤一次：关了再关不会再撤", async () => {
    const h = harness(OK);
    const opening = inviteOpening(true, h.deps);
    opening.mount();
    h.resolve();
    await settle();
    opening.unmount();
    opening.unmount();
    await settle();
    deepStrictEqual(h.log.withdrawn, [INVITE.id]);
  });

  it("助手做不了邀请码：根本不去开", async () => {
    const h = harness(OK);
    const opening = inviteOpening(false, h.deps);
    opening.mount();
    h.resolve();
    await settle();
    strictEqual(h.log.creates, 0);
    deepStrictEqual(h.log.codes, []);
  });

  it("开不成：unsupported 归 unsupported，其余与抛错都归 failed", async () => {
    for (const [result, why] of [
      [{ ok: false, failure: "unsupported", detail: "" }, "unsupported"],
      [{ ok: false, failure: "offline", detail: "" }, "failed"],
      [new Error("boom"), "failed"],
    ] as const) {
      const h = harness(result);
      inviteOpening(true, h.deps).mount();
      h.resolve();
      await settle();
      deepStrictEqual(h.log.codes, [{ s: "none", why }]);
      deepStrictEqual(h.log.withdrawn, []);
    }
  });
});

describe("邀请块：卡的语言", () => {
  const sheet = read("./InviteSheet.tsx");
  const css = read("./cloud.css") + read("./route.css");

  it("没有标题行、没有实底按钮、没有下拉三角、没有警告三角、没有等宽", () => {
    doesNotMatch(sheet, /cloud-title|\.title\(|accent|Disclosure|chevron-|<Note\b|triangle-alert|cloud-mono|CopyBox/);
  });

  it("消息与加中转站那段话同一种元素：cl-step-say relay-text，不套框", () => {
    match(sheet, /<p className="cl-step-say relay-text" data-invite-message onCopy=\{markCopied\}>/);
    match(read("./RelaySteps.tsx"), /<p className="cl-step-say relay-text" data-relay-message>/);
  });

  it("「复制这段话」与加中转站同一个词、同一个按钮，放在消息下面；主排是 旧版 · 复制 · 关闭，关闭在最右", () => {
    const message = sheet.indexOf("data-invite-message");
    const toggle = sheet.indexOf("data-paste-toggle");
    const copy = sheet.indexOf("<CopyAction text={message} label={t.cloud.relaySteps.action.copyMessage}");
    const close = sheet.indexOf("data-invite-close");
    ok(message > 0 && toggle > message && copy > toggle && close > copy);
    const group = sheet.indexOf('<span className="cl-invite-main">');
    ok(group > toggle && group < copy && sheet.indexOf("</span>", close) > close);
    match(read("./cloud.css"), /\.cl-invite-main \{[^}]*gap: var\(--space-3\);/);
    match(read("./RelaySteps.tsx"), /<CopyAction text=\{text\} label=\{w\.action\.copyMessage\}/);
    ok(!read("./RelaySteps.tsx").includes("function CopyAction"));
  });

  it("确认那一排：确认在前，取消在最右", () => {
    const confirm = sheet.indexOf("data-invite-confirm");
    const cancel = sheet.indexOf("{t.cloud.cancel}");
    ok(confirm > 0 && cancel > confirm);
  });

  it("按钮都是 pv-btn line，都放在 StepActions 里", () => {
    const buttons = [...sheet.matchAll(/<button type="button" className="([^"]+)"/g)].map((m) => m[1]);
    ok(buttons.length >= 6);
    for (const name of buttons) strictEqual(name, "pv-btn line");
    strictEqual((sheet.match(/<StepActions>/g) ?? []).length, 5);
  });

  it("滚进眼前用 revealScrollOf，没有第二条滚动规则", () => {
    match(sheet, /revealScrollOf\(spanOf\(scroller\), \{ top: block\.getBoundingClientRect\(\)\.top, bottom: spanOf\(say\)\.bottom \}, last === null \? null : spanOf\(last\)\)/);
    match(sheet, /\}, \[view\.message, view\.paste, view\.confirm !== null, view\.outcome, view\.steps\?\.shown\]\);/);
    doesNotMatch(sheet, /scrollIntoView|scrollTo\(/);
  });

  it("关上后焦点回到「邀请队友」", () => {
    const settings = read("./CloudSettings.tsx");
    match(settings, /data-invite ref=\{inviteButton\}/);
    match(settings, /refocus\.current = true;\s*setInviting\(false\);/);
    match(settings, /inviteButton\.current\?\.focus\(\)/);
  });

  it("旧块的样式删干净了", () => {
    doesNotMatch(css, /\.cloud-editor|\.cloud-confirm|\.route-invite|\.route-fact-link|\.cloud-invite-message/);
    doesNotMatch(sheet, /cloud-editor|cloud-invite|cloud-field"|route-invite/);
    match(css, /\.cl-invite > \.cl-step-actions \+ \.cl-step-actions \{\s*margin-top: var\(--space-1\);/);
  });
});

describe("邀请块：文案", () => {
  it("标题和「把这段话发给队友：」这类标签没了，旧版那条路是一个动作", () => {
    for (const table of [zh, en]) {
      for (const gone of ["title", "messageLabel", "oldOrbita"]) ok(!(gone in table.cloud.invite), gone);
      notStrictEqual(table.cloud.invite.pasteShow, table.cloud.invite.pasteHide);
    }
    strictEqual(zh.cloud.invite.pasteShow, "贴旧版 Orbita 发回的公钥");
    strictEqual(en.cloud.invite.pasteShow, "Paste a key from an older Orbita");
  });

  it("开头那一句：转给队友、贴进 Orbita、24 小时内是钥匙、只能用一次", () => {
    strictEqual(zh.cloud.invite.codeKey("gpubox"), "把这段话转给队友，让对方贴进 Orbita。24 小时内它就是进入 gpubox 的钥匙，只能用一次。");
    strictEqual(en.cloud.invite.codeKey("gpubox"), "Forward this message to your teammate to paste into Orbita. For 24 hours it is a key to gpubox, and it works once.");
  });

  it("没有码时那一句仍是一句话", () => {
    for (const table of [zh, en]) for (const text of Object.values(table.cloud.invite.noCode)) strictEqual(text.split(/[。.](?=.)/).length, 1, text);
  });

  it("确认的两句是句子，说出电脑名", () => {
    strictEqual(zh.cloud.invite.confirmKey("ssh-ed25519", null), "要加的是一把 ssh-ed25519 公钥，没有备注。");
    strictEqual(zh.cloud.invite.confirmKey("ssh-ed25519", "kai@laptop"), "要加的是一把 ssh-ed25519 公钥，备注是 kai@laptop。");
    strictEqual(en.cloud.invite.confirmKey("ssh-ed25519", null), "The key is ssh-ed25519, with no label.");
    match(zh.cloud.invite.confirmWho("gpubox", "/home/dev"), /登录 gpubox，看到 \/home\/dev/);
    match(en.cloud.invite.confirmWho("gpubox", "/home/dev"), /log in to gpubox and see everything under the account \/home\/dev/);
  });
});
