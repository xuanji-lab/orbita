import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { encodeInviteCode } from "../../../../shared/invite-code.ts";
import type { ComposerPasteBlock } from "../../shell/paste-blocks.ts";
import { draftWithoutInvitation, handOffInvitation, invitationInDraft, onInvitationHandoff, takeHandedInvitation } from "./invite-handoff.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const FP = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const code = (team?: string): string => encodeInviteCode({ secret: new Uint8Array(16).fill(3), expiresAt: Date.UTC(2026, 11, 27), ...(team === undefined ? {} : { team }) });
const teamInvite = zh.team.inviteMessage("小组", "teamhost", "dev@inviteteam-deadlink", [FP], "direct", code("0123456789"), []);
const computerInvite = en.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP], null, code(), []);
const token = (seq: number, lines: number): string => zh.composer.pasteToken(seq, lines);

describe("输入框里的邀请：Orbita 生成的两种都认", () => {
  it("团队邀请（zh）、一台电脑的邀请（en）：整段就是那份邀请", () => {
    for (const text of [teamInvite, computerInvite]) {
      const found = invitationInDraft(text, []);
      strictEqual(found?.where, "draft");
      strictEqual(found?.text, text);
    }
  });

  it("夹在话里：交出去的只是邀请，拿掉后别的话留着", () => {
    const draft = `你好，帮我看下\n${teamInvite}\n谢谢`;
    const found = invitationInDraft(draft, []);
    strictEqual(found?.text, teamInvite);
    strictEqual(found === null ? draft : draftWithoutInvitation(found, draft, [], token).draft, "你好，帮我看下\n谢谢");
  });

  it("没有邀请、码是坏的：没有那一行", () => {
    strictEqual(invitationInDraft("随便聊聊", []), null);
    strictEqual(invitationInDraft(teamInvite.replace(/邀请码：.*/, "邀请码：ABCDE-FGHJK"), []), null);
  });

  it("两份：先给第一份", () => {
    strictEqual(invitationInDraft(`${computerInvite}\n\n${teamInvite}`, [])?.text, computerInvite);
  });
});

describe("收着的大段粘贴里的邀请", () => {
  const block = (text: string): ComposerPasteBlock => ({ id: "b", seq: 4, text, lines: text.split("\n").length, range: null });

  it("整块就是邀请：认得出；拿掉后连胶囊一起去掉，前后的字留着", () => {
    const pasted = [block(teamInvite)];
    const draft = `看这个 ${token(4, 9)} 怎么办`;
    const found = invitationInDraft(draft, pasted);
    strictEqual(found?.where, "paste");
    strictEqual(found?.text, teamInvite);
    deepStrictEqual(found === null ? null : draftWithoutInvitation(found, draft, pasted, token), { draft: "看这个\n怎么办", block: null });
  });

  it("块里还有别的：块留下剩的字，胶囊换成新的行数", () => {
    const rest = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行日志`).join("\n");
    const pasted = [block(`${rest}\n${teamInvite}`)];
    const draft = token(4, 30);
    const found = invitationInDraft(draft, pasted);
    const after = found === null ? null : draftWithoutInvitation(found, draft, pasted, token);
    deepStrictEqual(after, { draft: token(4, 12), block: { seq: 4, text: rest, lines: 12 } });
  });

  it("草稿里没有它的胶囊、块是展开的：不算这一块", () => {
    strictEqual(invitationInDraft("你好", [block(teamInvite)]), null);
    strictEqual(invitationInDraft(token(4, 9), [{ ...block(teamInvite), range: { start: 0, end: 1 } }]), null);
  });
});

describe("交给设置页", () => {
  it("交一次、拿一次；拿过就没了；交的时候叫醒在等的人", () => {
    let woke = 0;
    const off = onInvitationHandoff(() => {
      woke += 1;
    });
    handOffInvitation(teamInvite);
    strictEqual(woke, 1);
    strictEqual(takeHandedInvitation(), teamInvite);
    strictEqual(takeHandedInvitation(), null);
    off();
    handOffInvitation("x");
    strictEqual(woke, 1);
    takeHandedInvitation();
  });
});

describe("接线（读源码）", () => {
  const read = (path: string): string => readSource(new URL(path, import.meta.url));
  const chat = read("../chat/ChatView.tsx");
  const page = read("./CloudSettings.tsx");
  const app = read("../../App.tsx");

  it("本机输入框：草稿里有邀请才有那一行，键把邀请拿出草稿再交出去；互联电脑会话的输入框没有", () => {
    ok(chat.includes("props.remote !== undefined ? null : invitationInDraft(session.draft, session.pasted)"));
    ok(chat.includes("{draftInvitation !== null && <InviteComposerLine onGo={handOffDraftInvitation} />}"));
    const go = chat.slice(chat.indexOf("const handOffDraftInvitation"), chat.indexOf("handOffInvitation(draftInvitation.text)"));
    ok(go.includes("session.setDraft(after.draft)"));
  });

  it("App 一交就打开 设置 › 互联", () => {
    const hook = app.slice(app.indexOf("onInvitationHandoff(() => {"), app.indexOf("onInvitationHandoff(() => {") + 120);
    ok(hook.includes('setSettingsTab("cloud")') && hook.includes('setOverlay("settings")'));
  });

  it("设置页：打开时、开着时都拿；开的是粘贴邀请码那张卡（teamId null），邀请填进它的框，不自己开始", () => {
    const take = page.slice(page.indexOf("const take = (): void => {"), page.indexOf("return onInvitationHandoff(take);"));
    ok(take.includes("teamId: null, initialText: text"));
    ok(take.includes("setOpen((current) => openIn(forgetCard(current, NEW_KEY), START_GROUP, NEW_KEY));"), "粘贴那张开在页面那一组里，不算在哪个团队");
    ok(page.includes("    take();\n    return onInvitationHandoff(take);"), "打开时先拿一次，再等着");
    ok(page.includes("initialText={adding.initialText}"));
    ok(page.includes('initialText={props.initialText ?? ""}'));
  });

  it("那一行的字说去设置里贴，不说加入", () => {
    for (const table of [zh, en]) {
      ok(!/加入|join/i.test(`${table.inviteInComposer.line}${table.inviteInComposer.go}`));
    }
    ok(zh.inviteInComposer.line.includes("设置 › 互联 › 粘贴邀请码"));
    ok(en.inviteInComposer.line.includes("Settings › Interconnect › Paste invite code"));
  });
});
