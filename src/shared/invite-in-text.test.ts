import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeInviteCode } from "./invite-code.ts";
import { firstInvitation, hideInviteCodes, invitationsIn, withoutInvitation } from "./invite-in-text.ts";

const FP = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const EXPIRES = Date.UTC(2026, 11, 27);

function code(fill: number, team?: string): string {
  return encodeInviteCode({ secret: new Uint8Array(16).fill(fill), expiresAt: EXPIRES, ...(team === undefined ? {} : { team }) });
}

const TEAM_CODE = code(7, "0123456789");
const COMPUTER_CODE = code(9);

const teamZh = [
  "邀请你加入团队「小组」。在 Orbita 里打开 设置 › 互联 › 粘贴邀请码，把这一整段话贴进去。",
  "",
  "名称：teamhost",
  "地址：dev@inviteteam-deadlink",
  `主机指纹：${FP}`,
  "另一条线路：Tailscale dev@inviteteam.example.ts.net",
  `邀请码：${TEAM_CODE}`,
].join("\n");

const computerEn = [
  "You're invited to link with gpubox. In Orbita, open Settings › Interconnect › Add linked computer and paste this whole message.",
  "",
  "Name: gpubox",
  "Address: dev@gpubox:2201",
  `Host fingerprint: ${FP}`,
  `Invite code: ${COMPUTER_CODE}`,
].join("\n");

describe("认出一段话里的邀请", () => {
  it("团队的邀请（zh）与一台电脑的旧式邀请（en）：整段都算，从开头那句到邀请码", () => {
    for (const text of [teamZh, computerEn]) {
      const span = firstInvitation(text);
      strictEqual(span?.start, 0, text);
      strictEqual(span?.end, text.length, text);
    }
    strictEqual(firstInvitation(computerEn)?.codeLanguage, "en");
    strictEqual(firstInvitation(teamZh)?.codeLanguage, "zh");
  });

  it("夹在别的话中间：只框邀请那几行", () => {
    const text = `帮我看看这个\n\n${teamZh}\n\n谢谢`;
    const span = firstInvitation(text);
    strictEqual(text.slice(span?.start, span?.end), teamZh);
  });

  it("开头那句跟在别的字后面同一行：从那句开始", () => {
    const text = `看看：${teamZh}`;
    const span = firstInvitation(text);
    strictEqual(text.slice(span?.start, span?.end), teamZh);
  });

  it("没有开头那句、码被聊天软件折成两行：照样认出，码那两行都算", () => {
    const [head, tail] = [TEAM_CODE.slice(0, 24), TEAM_CODE.slice(24)];
    const text = ["名称：teamhost", "地址：dev@inviteteam-deadlink", `邀请码：${head}`, tail, "收到请回复"].join("\n");
    const span = firstInvitation(text);
    strictEqual(text.slice(span?.start, span?.end), ["名称：teamhost", "地址：dev@inviteteam-deadlink", `邀请码：${head}`, tail].join("\n"));
  });

  it("码坏了（抄错一个字、少一截）、没有地址、只有码：都不算", () => {
    const broken = teamZh.replace(TEAM_CODE, `${TEAM_CODE.slice(0, -1)}${TEAM_CODE.endsWith("0") ? "1" : "0"}`);
    const short = teamZh.replace(TEAM_CODE, TEAM_CODE.slice(0, 30));
    for (const text of [broken, short, `邀请码：${TEAM_CODE}`, "名称：teamhost\n地址：dev@inviteteam-deadlink", "随便聊聊"]) {
      strictEqual(firstInvitation(text), null, text);
    }
  });

  it("两份邀请：先出现的那份，两份互不重叠", () => {
    const text = `${computerEn}\n\n${teamZh}`;
    const spans = invitationsIn(text);
    strictEqual(spans.length, 2);
    strictEqual(text.slice(spans[0]?.start, spans[0]?.end), computerEn);
    strictEqual(text.slice(spans[1]?.start, spans[1]?.end), teamZh);
    deepStrictEqual(firstInvitation(text), spans[0]);
  });
});

describe("从输入框里拿掉邀请", () => {
  it("别的话留着，接缝处不留一堆空行", () => {
    const text = `帮我看看这个\n\n${teamZh}\n\n谢谢`;
    const span = firstInvitation(text);
    strictEqual(span === null ? text : withoutInvitation(text, span), "帮我看看这个\n谢谢");
  });

  it("只有邀请：拿掉后是空的；同一行前面的字留着", () => {
    const only = firstInvitation(teamZh);
    strictEqual(only === null ? teamZh : withoutInvitation(teamZh, only), "");
    const inline = `看看：${teamZh}`;
    const span = firstInvitation(inline);
    strictEqual(span === null ? inline : withoutInvitation(inline, span), "看看：");
  });

  it("两份邀请拿掉第一份，第二份还在", () => {
    const text = `${computerEn}\n${teamZh}`;
    const span = firstInvitation(text);
    strictEqual(span === null ? text : withoutInvitation(text, span), teamZh);
  });
});

describe("发给模型之前藏起邀请码", () => {
  it("码那一行换成固定的一句，按标签的语言；地址、指纹、别的话不动", () => {
    const text = `帮我加入\n${teamZh}\n${computerEn}`;
    const hidden = hideInviteCodes(text);
    strictEqual(hidden.includes(TEAM_CODE), false);
    strictEqual(hidden.includes(COMPUTER_CODE), false);
    strictEqual(hidden, `帮我加入\n${teamZh.replace(`邀请码：${TEAM_CODE}`, "邀请码：（已隐去）")}\n${computerEn.replace(`Invite code: ${COMPUTER_CODE}`, "Invite code: (hidden)")}`);
  });

  it("折成两行的码两行都藏；引用符号留着", () => {
    const [head, tail] = [TEAM_CODE.slice(0, 24), TEAM_CODE.slice(24)];
    const text = ["> 名称：teamhost", "> 地址：dev@inviteteam-deadlink", `> 邀请码：${head}`, `> ${tail}`].join("\n");
    strictEqual(hideInviteCodes(text), ["> 名称：teamhost", "> 地址：dev@inviteteam-deadlink", "> 邀请码：（已隐去）"].join("\n"));
  });

  it("没有邀请、码是坏的：原样", () => {
    const broken = teamZh.replace(TEAM_CODE, TEAM_CODE.slice(0, 30));
    for (const text of ["随便聊聊", broken]) strictEqual(hideInviteCodes(text), text);
  });
});
