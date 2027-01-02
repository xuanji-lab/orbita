import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudInvite, CloudInviteCreateResult, CloudInviteWithdrawResult } from "@shared/remote-setup";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { inviteBlockOf, inviteOpening, type InviteBlockFacts, type InviteCode, type InviteOpeningDeps } from "./invite-block.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));

const base: InviteBlockFacts = { code: { s: "ok", code: "C" }, fingerprintsRead: true, tailscaleNote: false, stepsOpen: false };
const of = (patch: Partial<InviteBlockFacts>) => inviteBlockOf({ ...base, ...patch });

describe("邀请块：每种情形摆哪几行、哪几个按钮", () => {
  it("正在读指纹 / 正在生成：只有那一句和「关闭」，没有消息", () => {
    deepStrictEqual(of({ fingerprintsRead: false, code: { s: "making" } }), { say: "reading", message: false, steps: null });
    deepStrictEqual(of({ code: { s: "making" } }), { say: "making", message: false, steps: null });
    strictEqual(of({ fingerprintsRead: false }).say, "reading");
    strictEqual(of({ fingerprintsRead: false }).message, false);
  });

  it("码开好了：说钥匙的那一句、框起来的消息与复制", () => {
    deepStrictEqual(of({}), { say: "key", message: true, steps: null });
  });

  for (const why of ["unsupported", "failed"] as const) {
    it(`没有码（${why}）：那一句换成为什么，没有消息也没有复制（没有码的消息队友进不来）`, () => {
      deepStrictEqual(of({ code: { s: "none", why } }), { say: why, message: false, steps: null });
    });
  }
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

  it("没有码、消息还没出来时连说明一起不出现", () => {
    strictEqual(of({ tailscaleNote: true, stepsOpen: true, code: { s: "none", why: "unsupported" } }).steps, null);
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

  it("要转的那段话是一个框：说明在框外上面，框里能选中，不用等宽", () => {
    match(sheet, /<p className="cl-step-say relay-text cl-invite-text" data-invite-message onCopy=\{markCopied\}>/);
    ok(sheet.indexOf("ref={sayRef}") < sheet.indexOf("data-invite-message"));
    match(css, /\.cl-invite-text \{[^}]*padding: var\(--space-3\);[^}]*border: 1px solid var\(--color-border-default\);/s);
    match(css, /\.cl-invite-text \{[^}]*user-select: text;/s);
    doesNotMatch(css, /\.cl-invite-text \{[^}]*font-family/s);
  });

  it("框下面只有两个按钮：复制这段话、关闭，关闭在最右；贴公钥那条路没了", () => {
    const message = sheet.indexOf("data-invite-message");
    const copy = sheet.indexOf("<CopyAction text={message} label={t.cloud.relaySteps.action.copyMessage}");
    const close = sheet.indexOf("data-invite-close");
    ok(message > 0 && copy > message && close > copy);
    doesNotMatch(sheet, /data-paste-toggle|textarea|authorizeKey|parsePublicKey|cl-invite-main|data-invite-confirm|data-invite-add/);
    const tail = sheet.slice(message, sheet.indexOf("function InviteRouteLine"));
    strictEqual((tail.match(/<button /g) ?? []).length, 1);
    strictEqual((tail.match(/<CopyAction /g) ?? []).length, 1);
  });

  it("按钮都是 pv-btn line，都放在 StepActions 里", () => {
    const buttons = [...sheet.matchAll(/<button type="button" className="([^"]+)"/g)].map((m) => m[1]);
    ok(buttons.length >= 3);
    for (const name of buttons) strictEqual(name, "pv-btn line");
    strictEqual((sheet.match(/<StepActions>/g) ?? []).length, 3);
  });

  it("滚进眼前用 revealScrollOf，没有第二条滚动规则", () => {
    match(sheet, /revealScrollOf\(spanOf\(scroller\), \{ top: block\.getBoundingClientRect\(\)\.top, bottom: spanOf\(say\)\.bottom \}, last === null \? null : spanOf\(last\)\)/);
    match(sheet, /\}, \[view\.message, view\.steps\?\.shown\]\);/);
    doesNotMatch(sheet, /scrollIntoView|scrollTo\(/);
  });

  it("关上后焦点回到「邀请队友」", () => {
    const settings = read("./TeamBlock.tsx");
    match(settings, /buttonRef=\{inviteButton\}\s+data=\{\{ "data-invite": true \}\}/);
    match(settings, /refocus\.current = true;\s*setInviting\(false\);/);
    match(settings, /inviteButton\.current\?\.focus\(\)/);
  });

  it("旧块的样式删干净了", () => {
    doesNotMatch(css, /\.cloud-editor|\.cloud-confirm|\.route-invite|\.route-fact-link|\.cloud-invite-message/);
    doesNotMatch(sheet, /cloud-editor|cloud-invite|cloud-field"|route-invite/);
    doesNotMatch(css, /cloud-key-paste|cl-invite-main|cl-invite-confirm/);
    match(css, /\.cl-invite > \.cl-step-actions \+ \.cl-step-actions \{\s*margin-top: var\(--space-1\);/);
  });
});

describe("邀请块：文案", () => {
  it("标题、标签和贴公钥那一套字都没了", () => {
    for (const table of [zh, en]) {
      for (const gone of ["title", "messageLabel", "oldOrbita", "pasteShow", "pasteHide", "pasteLabel", "add", "confirmWho", "confirmKey", "confirm", "added", "already", "failed"]) ok(!(gone in table.cloud.invite), gone);
      for (const gone of ["keyPlaceholder", "keyProblem", "commentDropped"]) ok(!(gone in table.cloud.guide), gone);
    }
  });

  it("开头那一句：转给队友、贴进 Orbita、24 小时内是钥匙、只能用一次", () => {
    strictEqual(zh.cloud.invite.codeKey("gpubox"), "把这段话转给队友，让对方贴进 Orbita。24 小时内它就是进入 gpubox 的钥匙，只能用一次。");
    strictEqual(en.cloud.invite.codeKey("gpubox"), "Forward this message to your teammate to paste into Orbita. For 24 hours it is a key to gpubox, and it works once.");
  });

  it("团队邀请那一句说清贴在哪里：设置 › 互联 › 粘贴邀请码；框里第一行也写这个地方，但不再重复 24 小时", () => {
    strictEqual(zh.team.inviteKey("Orbit Lab"), "把这段话转给队友，让对方在 Orbita 的 设置 › 互联 › 粘贴邀请码 里贴进去。24 小时内它就是加入「Orbit Lab」的钥匙，只能用一次。");
    strictEqual(en.team.inviteKey("Orbit Lab"), "Forward this message to your teammate to paste under Settings › Interconnect › Paste invite code in Orbita. For 24 hours it is a key to Orbit Lab, and it works once.");
    for (const [table, place] of [[zh, "设置 › 互联 › 粘贴邀请码"], [en, "Settings › Interconnect › Paste invite code"]] as const) {
      const first = table.team.inviteMessage("Orbit Lab", "gpubox", "u@gpubox", [], null, "c".repeat(32), []).split("\n")[0] ?? "";
      ok(first.includes(place), first);
      ok(first.includes("Orbit Lab"), first);
      doesNotMatch(table.team.inviteMessage("Orbit Lab", "gpubox", "u@gpubox", [], null, "c".repeat(32), []), /24/);
    }
  });

  it("没有码时那一句仍是一句话，也不再叫人贴公钥", () => {
    for (const table of [zh, en]) {
      for (const text of Object.values(table.cloud.invite.noCode)) {
        strictEqual(text.split(/[。.](?=.)/).length, 1, text);
        doesNotMatch(text, /公钥|public key/);
      }
    }
  });
});
