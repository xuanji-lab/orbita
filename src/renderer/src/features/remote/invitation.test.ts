import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { encodeInviteCode } from "../../../../shared/invite-code.ts";
import { fingerprintMatches, readInvitation, type InvitationRead } from "../../../../shared/invitation.ts";

/** 第 43 个字符都是低 2 位为 0 的那 16 个之一，看起来像真的指纹 */
const FP_A = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const FP_B = "SHA256:pq/7Yk1Zr2XvB0TqA8dnTn5JvUeO8H9n4Qk1pLs6rRw";
const FP_C = "SHA256:0bQxk7XfI1cJ7m2c9vYd3JQe9u6t1o8XKk0n2kz5ZqA";

const ok = (ssh: string, name: string | null, fingerprints: string[], source: "invitation" | "legacy" | "address" | "command", unreadableFingerprints = false): InvitationRead => ({
  kind: "ok",
  ssh,
  name,
  fingerprints,
  unreadableFingerprints,
  source,
});

describe("读邀请：Orbita 自己生成的那段话，中英两种都读得回来", () => {
  it("zh / en 的邀请原样贴回来：名字、地址（带端口）、全部指纹", () => {
    for (const table of [zh, en]) {
      deepStrictEqual(readInvitation(table.cloud.invite.message("gpubox", "dev@100.64.0.10:2201", [FP_A, FP_B, FP_C])), ok("dev@100.64.0.10:2201", "gpubox", [FP_A, FP_B, FP_C], "invitation"));
    }
  });

  it("没读到指纹的邀请：只有名字与地址；读出来照样是邀请，第 2 步请人自己核对", () => {
    deepStrictEqual(readInvitation(zh.cloud.invite.message("gpubox", "dev@gpubox", [])), ok("dev@gpubox", "gpubox", [], "invitation"));
  });

  it("名字里有空格、中文、点，照原样；名字不合格（控制字符、改写方向、太长）就当没写", () => {
    deepStrictEqual(readInvitation(zh.cloud.invite.message("实验室 GPU v2.1", "dev@gpubox", [])), ok("dev@gpubox", "实验室 GPU v2.1", [], "invitation"));
    strictEqual(readKind(`名称：gpu\u202ebox\n地址：dev@gpubox`, "name"), null);
    strictEqual(readKind(`名称：${"x".repeat(41)}\n地址：dev@gpubox`, "name"), null);
  });
});

describe("读邀请：改名前后的说法都认", () => {
  it("旧说法 zh、旧说法 en、新说法 zh、新说法 en：读出来一模一样", () => {
    const fields = (lines: readonly string[]): string => ["", ...lines, "地址：dev@gpubox:2201", `主机指纹：${FP_A}`, `主机指纹：${FP_B}`].join("\n");
    const fieldsEn = (lines: readonly string[]): string => ["", ...lines, "Address: dev@gpubox:2201", `Host fingerprint: ${FP_A}`, `Host fingerprint: ${FP_B}`].join("\n");
    const oldZh = `邀请你加入云电脑 gpubox。在 Orbita 里打开 设置 › 云电脑 › 添加云电脑，把这一整段话贴进去。\n${fields(["名称：gpubox"])}`;
    const oldEn = `You're invited to the cloud computer gpubox. In Orbita, open Settings › Cloud computers › Add cloud computer and paste this whole message.\n${fieldsEn(["Name: gpubox"])}`;
    const newZh = zh.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A, FP_B]);
    const newEn = en.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A, FP_B]);
    strictEqual(newZh.startsWith("邀请你和 gpubox 互联。在 Orbita 里打开 设置 › 互联 › 添加互联电脑"), true);
    strictEqual(newEn.startsWith("You're invited to link with gpubox. In Orbita, open Settings › Interconnect › Add linked computer"), true);
    const expected = ok("dev@gpubox:2201", "gpubox", [FP_A, FP_B], "invitation");
    for (const text of [oldZh, oldEn, newZh, newEn]) deepStrictEqual(readInvitation(text), expected, text);
  });
});

function readKind(text: string, field: "name" | "ssh"): string | null {
  const read = readInvitation(text);
  return read.kind === "ok" ? read[field] : null;
}

describe("经得起聊天软件的折腾", () => {
  const message = zh.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A, FP_B]);
  const expected = ok("dev@gpubox:2201", "gpubox", [FP_A, FP_B], "invitation");

  it("标签、冒号、值周围是不换行空格、窄空格、细空格、全角空格、制表符：照样读出，名字里的怪空格变成普通空格", () => {
    const odd = ["\u00a0", "\u2009", "\u202f", "\u3000", "\u2002", "\t"];
    for (const space of odd) {
      const text = [
        `名称${space}：${space}实验室${space}GPU${space}`,
        `${space}地址${space}:${space}dev@gpubox:2201${space}`,
        `主机指纹${space}：${space}${FP_A}${space}`,
        `Host${space}fingerprint${space}:${space}${FP_B}`,
      ].join("\n");
      deepStrictEqual(readInvitation(text), ok("dev@gpubox:2201", "实验室 GPU", [FP_A, FP_B], "invitation"), JSON.stringify(space));
    }
  });

  it("指纹后面紧跟着更多 base64 字符（超过 43 个）、或接着 = / - / _ 再跟字符：都不算读到了指纹", () => {
    for (const tail of ["A", "AAAA", "=AAAA", "=A", "-x", "_x", "+", "/"]) {
      const read = readInvitation(`名称：gpubox\n地址：dev@gpubox\n主机指纹：${FP_A}${tail}`);
      deepStrictEqual(read, ok("dev@gpubox", "gpubox", [], "invitation", true), tail);
    }
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：dev@gpubox\n主机指纹：${FP_A}。`), ok("dev@gpubox", "gpubox", [FP_A], "invitation"));
  });

  it("前后多了别的话、首尾空行、Windows 换行", () => {
    deepStrictEqual(readInvitation(`\n\n  老王：\n明天开始用这台。\n${message}\n有问题找我 👍\n\n`), expected);
    deepStrictEqual(readInvitation(message.replaceAll("\n", "\r\n")), expected);
  });

  it("整段被引用（> 、＞、叠两层）、每行前面多了空格或列表符号", () => {
    deepStrictEqual(readInvitation(message.split("\n").map((line) => `> ${line}`).join("\n")), expected);
    deepStrictEqual(readInvitation(message.split("\n").map((line) => `＞＞ ${line}`).join("\n")), expected);
    deepStrictEqual(readInvitation(message.split("\n").map((line) => `   • ${line}`).join("\n")), expected);
  });

  it("每行之间多了空行（有的软件复制多条消息会这样）", () => {
    deepStrictEqual(readInvitation(message.split("\n").join("\n\n")), expected);
  });

  it("全角冒号换成半角、半角换成全角，英文标签与中文标签混着", () => {
    deepStrictEqual(readInvitation(message.replaceAll("：", ":")), expected);
    deepStrictEqual(readInvitation(`Name：gpubox\n地址: dev@gpubox:2201\nHost fingerprint：${FP_A}\n主机指纹: ${FP_B}`), expected);
    deepStrictEqual(readInvitation(`NAME: gpubox\nSSH address: dev@gpubox:2201\nFINGERPRINT: ${FP_A}\nfingerprint: ${FP_B}`), expected);
  });

  it("零宽字符、不换行空格、全角空格夹在里面", () => {
    const noisy = message.replace("地址：", "\u200b地址：\u00a0").replace("名称：", "名称：　").replace(FP_A, `\ufeff${FP_A}\u200d`);
    deepStrictEqual(readInvitation(noisy), expected);
  });

  it("值被包在全角引号、括号里，后面带了句号逗号", () => {
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：「dev@gpubox:2201」。\n主机指纹：${FP_A}，\n主机指纹：（${FP_B}）`), expected);
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：“dev@gpubox：2201”\n主机指纹：${FP_A}。\n主机指纹：${FP_B}`), expected);
  });

  it("一行被折断：标签后面的值掉到下一行；指纹被折成两截，下一行恰好补满才接上", () => {
    deepStrictEqual(readInvitation(`名称：\ngpubox\n地址：\ndev@gpubox:2201\n主机指纹：\n${FP_A}\n主机指纹：${FP_B}`), expected);
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：${FP_A.slice(0, 30)}\n${FP_A.slice(30)}\n主机指纹：${FP_B.slice(0, 7)}\n${FP_B.slice(7)}`), expected);
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：\n${FP_A}\n${FP_B}`), expected);
  });

  it("折断的指纹下一行补多了、补少了、下一行是别的标签：读不出来，不硬拼", () => {
    for (const tail of [`${FP_A.slice(30)}x`, FP_A.slice(31), `Address: dev@gpubox:2201`]) {
      const read = readInvitation(`名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：${FP_A.slice(0, 30)}\n${tail}`);
      strictEqual(read.kind === "ok" && read.unreadableFingerprints, true, tail);
      strictEqual(read.kind === "ok" && read.fingerprints.length, 0, tail);
    }
    // 「补」的那一行若恰好是 11 个字母的标签（Fingerprint）+ 冒号，不能被当成指纹的后半截
    const read = readInvitation(`地址：dev@gpubox\n主机指纹：${FP_A.slice(0, 39)}\nFingerprint: ${FP_B}`);
    strictEqual(read.kind === "ok" && read.fingerprints.join(), FP_B);
    strictEqual(read.kind === "ok" && read.unreadableFingerprints, true);
  });

  it("同一份邀请贴了两遍：还是那一台，指纹去重", () => {
    deepStrictEqual(readInvitation(`${message}\n\n${message}`), expected);
  });
});

describe("改版前的邀请（2026-12-21 那版的几句话）读得出地址与那一个指纹，没有名字", () => {
  const zhOld = [
    "我们在 Orbita 里共用一台云电脑，你也把它加上：",
    "1. 打开 Orbita 的 设置 › 云电脑 › 添加云电脑",
    "2. 填上这个 SSH 地址：dev@gpubox:2201，点「连接」",
    "3. 如果 Orbita 显示了你这台电脑的公钥，把那一行发给我",
    "",
    `第一次连接时 Orbita 会显示这台云电脑的主机指纹，应该是 ${FP_A}。一致再点继续；对不上就先别继续，告诉我。`,
  ].join("\n");
  const enOld = [
    "We share a cloud computer in Orbita. To add it:",
    "1. Open Orbita's Settings › Cloud computers › Add cloud computer",
    "2. Enter this SSH address: dev@gpubox, then click Connect",
    "3. If Orbita shows your computer's public key, send that line back to me",
    "",
    `The first time you connect, Orbita shows the cloud computer's host fingerprint. It should be ${FP_A}. Continue only if it matches; if it doesn't, stop and tell me.`,
  ].join("\n");

  it("zh / en、带不带指纹", () => {
    deepStrictEqual(readInvitation(zhOld), ok("dev@gpubox:2201", null, [FP_A], "legacy"));
    deepStrictEqual(readInvitation(enOld), ok("dev@gpubox", null, [FP_A], "legacy"));
    deepStrictEqual(readInvitation(zhOld.split("\n").slice(0, 4).join("\n")), ok("dev@gpubox:2201", null, [], "legacy"));
    deepStrictEqual(readInvitation(zhOld.split("\n").map((line) => `> ${line}`).join("\n")), ok("dev@gpubox:2201", null, [FP_A], "legacy"));
  });
});

describe("只贴一个地址，或一条 ssh 命令", () => {
  it("主机、用户@主机、带端口；首尾空白、全角冒号与 @（中文输入法打的）", () => {
    deepStrictEqual(readInvitation("gpubox"), ok("gpubox", null, [], "address"));
    deepStrictEqual(readInvitation("  dev@100.64.0.10:2201 \n"), ok("dev@100.64.0.10:2201", null, [], "address"));
    deepStrictEqual(readInvitation("dev＠gpubox：2201"), ok("dev@gpubox:2201", null, [], "address"));
    deepStrictEqual(readInvitation("fe80::1"), ok("fe80::1", null, [], "address"));
  });

  it("ssh 命令：ssh 用户@主机、-p 在前在后、-p2201、-l 用户、ssh:// 网址", () => {
    deepStrictEqual(readInvitation("ssh dev@gpubox"), ok("dev@gpubox", null, [], "command"));
    deepStrictEqual(readInvitation("ssh -p 2201 dev@gpubox"), ok("dev@gpubox:2201", null, [], "command"));
    deepStrictEqual(readInvitation("ssh dev@gpubox -p 2201"), ok("dev@gpubox:2201", null, [], "command"));
    deepStrictEqual(readInvitation("ssh -p2201 -l dev gpubox"), ok("dev@gpubox:2201", null, [], "command"));
    deepStrictEqual(readInvitation("ssh://dev@gpubox:2201"), ok("dev@gpubox:2201", null, [], "command"));
  });

  it("地址写坏了：照添加框原来的规矩说是端口、IPv6 带端口，还是笼统的那句", () => {
    deepStrictEqual(readInvitation("dev@gpubox:0"), { kind: "address-problem", problem: "port" });
    deepStrictEqual(readInvitation("[::1]:22"), { kind: "address-problem", problem: "ipv6-port" });
    deepStrictEqual(readInvitation("dev@@gpubox"), { kind: "address-problem", problem: "invalid" });
    deepStrictEqual(readInvitation("地址：dev@gpubox:70000"), { kind: "address-problem", problem: "port" });
    for (const text of ["ssh -i key dev@gpubox", "ssh dev@a dev@b", "ssh -p 2201 dev@gpubox:2202", "ssh -l dev dev@gpubox"]) {
      strictEqual(readInvitation(text).kind, "address-problem", text);
    }
  });

  it("空的；一句话里没有标签：说没找到地址（不去猜哪个词是地址——邮箱、网址都像）", () => {
    deepStrictEqual(readInvitation(" \n \u200b "), { kind: "empty" });
    for (const text of ["你好，服务器是 dev@gpubox 明天能用", "my email is sam@example.com", "hello\nworld", `主机指纹：${FP_A}`, "名称：gpubox"]) {
      deepStrictEqual(readInvitation(text), { kind: "no-address" }, text);
    }
  });
});

describe("故意捣乱的输入", () => {
  it("两个不同的地址一起贴进来：不猜，列出两个（22 与不写算同一个，不算两个）", () => {
    deepStrictEqual(readInvitation(`地址：dev@gpubox\n地址：dev@evilbox`), { kind: "two-addresses", addresses: ["dev@gpubox", "dev@evilbox"] });
    deepStrictEqual(
      readInvitation(`${zh.cloud.invite.message("gpubox", "dev@gpubox", [FP_A])}\n转发：\n${en.cloud.invite.message("evil", "dev@evilbox", [FP_B])}`),
      { kind: "two-addresses", addresses: ["dev@gpubox", "dev@evilbox"] },
    );
    deepStrictEqual(readInvitation(`地址：dev@gpubox\n地址：dev@gpubox:22`), ok("dev@gpubox", null, [], "invitation"));
    strictEqual(readInvitation(`地址：dev@gpubox\n地址：dev@gpu box`).kind, "two-addresses");
    // 旧的句子不是标签行：照新的那版，不混
    deepStrictEqual(readInvitation(`地址：dev@gpubox\n\n2. 填上这个 SSH 地址：dev@evilbox，点「连接」`), ok("dev@gpubox", null, [], "invitation"));
  });

  it("别的主机的指纹夹在后面（隔着别的话）、或者散在话里：不算进这台的", () => {
    const message = zh.cloud.invite.message("gpubox", "dev@gpubox", [FP_A]);
    deepStrictEqual(readInvitation(`${message}\n顺便，另一台的是：\n主机指纹：${FP_B}`), ok("dev@gpubox", "gpubox", [FP_A], "invitation"));
    deepStrictEqual(readInvitation(`我看到的指纹是 ${FP_B}\n${message}\n也可能是 ${FP_C}`), ok("dev@gpubox", "gpubox", [FP_A], "invitation"));
  });

  it("长得像的字符：西里尔字母、全角字母、base64url 的 - _：读不出来，不会被「修」成合格的", () => {
    const body = FP_A.slice("SHA256:".length);
    for (const bad of [
      `SHA256:${body.replace("u", "у")}`, // 西里尔 у
      `SHA256:${body.replace(/[a-z]/, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0))}`, // 全角
      `SHA256:${body.replace("u", "_")}`,
      `SHA256:${body.replace("u", "-")}`,
      `ＳＨＡ２５６:${body}`,
    ]) {
      const read = readInvitation(`地址：dev@gpubox\n主机指纹：${bad}`);
      deepStrictEqual(read, ok("dev@gpubox", null, [], "invitation", true), bad);
    }
    // 标签的首字母是西里尔字母
    deepStrictEqual(readInvitation(`Аddress: dev@gpubox`), { kind: "no-address" });
  });

  it("43 个字符却不是指纹：最后一个字符不可能出现、多一个、少一个、带了 =：读不出来", () => {
    const body = FP_A.slice("SHA256:".length);
    for (const bad of [`SHA256:${body.slice(0, -1)}t`, `SHA256:${body}A`, `SHA256:${body.slice(0, -1)}`, `SHA256:${"!".repeat(43)}`, "SHA256:"]) {
      const read = readInvitation(`地址：dev@gpubox\n主机指纹：${bad}`);
      deepStrictEqual(read, ok("dev@gpubox", null, [], "invitation", true), bad);
    }
    // 末尾带一个 =（有的工具这样打印）：认，规范写法不带它
    deepStrictEqual(readInvitation(`地址：dev@gpubox\n主机指纹：${FP_A}=`), ok("dev@gpubox", null, [FP_A], "invitation"));
  });

  it("前缀大小写都认、规范成 SHA256:；本体的大小写原样（base64 分大小写）", () => {
    const body = FP_A.slice("SHA256:".length);
    deepStrictEqual(readInvitation(`地址：dev@gpubox\n主机指纹：sha256:${body}\n主机指纹：Sha256:${body}`), ok("dev@gpubox", null, [FP_A], "invitation"));
    const lowered = readInvitation(`地址：dev@gpubox\n主机指纹：SHA256:${body.toLowerCase()}`);
    strictEqual(lowered.kind === "ok" && lowered.fingerprints.includes(FP_A), false);
  });

  it("标签后面是 // 的（ssh://…、网址）不当标签读，免得读成用户名带斜杠的地址", () => {
    deepStrictEqual(readInvitation("ssh://dev@gpubox"), ok("dev@gpubox", null, [], "command"));
    deepStrictEqual(readInvitation("address://dev@gpubox"), { kind: "address-problem", problem: "invalid" });
    deepStrictEqual(readInvitation("https://example.com/dev@gpubox"), { kind: "address-problem", problem: "invalid" });
  });

  it("一个合格的、一个读不出来的写在同一块里：两样都报（合格的照用，读不出来的那句也说）", () => {
    deepStrictEqual(readInvitation(`地址：dev@gpubox\n主机指纹：${FP_A}\n主机指纹：SHA256:short`), ok("dev@gpubox", null, [FP_A], "invitation", true));
  });
});

describe("指纹比较：逐字相等才算", () => {
  it("在邀请里 = 对上；前缀、大小写、多一个字符、不规范的读数都不算", () => {
    strictEqual(fingerprintMatches(FP_B, [FP_A, FP_B]), true);
    strictEqual(fingerprintMatches(FP_A, [FP_B, FP_C]), false);
    strictEqual(fingerprintMatches(FP_A, [FP_A.slice(0, -1)]), false);
    strictEqual(fingerprintMatches(FP_A.slice(0, -1), [FP_A.slice(0, -1)]), false);
    strictEqual(fingerprintMatches(FP_A, [FP_A.toLowerCase()]), false);
    strictEqual(fingerprintMatches(`sha256:${FP_A.slice(7)}`, [`sha256:${FP_A.slice(7)}`]), false);
    strictEqual(fingerprintMatches(FP_A, []), false);
    strictEqual(fingerprintMatches("", [""]), false);
  });
});

describe("邀请里的线路一行", () => {
  it("写邀请：定了线路才多一行「线路：…」/「Route: …」，就在地址下面；没定与改版前一样", () => {
    strictEqual(
      zh.cloud.invite.message("studio", "dev@studio.example.ts.net", [FP_A], "tailscale"),
      [
        "邀请你和 studio 互联。在 Orbita 里打开 设置 › 互联 › 添加互联电脑，把这一整段话贴进去。",
        "",
        "名称：studio",
        "地址：dev@studio.example.ts.net",
        "线路：Tailscale",
        `主机指纹：${FP_A}`,
      ].join("\n"),
    );
    strictEqual(en.cloud.invite.message("mac-mini", "alex@relay.example.net:2222", [], "relay").split("\n")[4], "Route: Relay");
    strictEqual(zh.cloud.invite.message("gpu-lab", "dev@gpu-lab", [], "direct").split("\n")[4], "线路：直接连");
    strictEqual(zh.cloud.invite.message("gpubox", "dev@gpubox", [], null), zh.cloud.invite.message("gpubox", "dev@gpubox", []));
    strictEqual(en.cloud.invite.message("gpubox", "dev@gpubox", [FP_A], null).includes("Route"), false);
  });

  it("读回来：中英两种、三种线路都认；中文的邀请贴进英文界面照样读", () => {
    for (const table of [zh, en]) {
      for (const route of ["direct", "tailscale", "relay"] as const) {
        deepStrictEqual(readInvitation(table.cloud.invite.message("studio", "dev@studio.example.ts.net:2201", [FP_A, FP_B], route)), {
          ...ok("dev@studio.example.ts.net:2201", "studio", [FP_A, FP_B], "invitation"),
          route,
        });
      }
    }
  });

  it("没有这一行、值认不得、两行说法不一：没有 route（照旧读出其余的）", () => {
    deepStrictEqual(readInvitation(zh.cloud.invite.message("gpubox", "dev@gpubox", [FP_A])), ok("dev@gpubox", "gpubox", [FP_A], "invitation"));
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：dev@gpubox\n线路：飞鸽传书\n主机指纹：${FP_A}`), ok("dev@gpubox", "gpubox", [FP_A], "invitation"));
    deepStrictEqual(readInvitation(`Name: gpubox\nAddress: dev@gpubox\nRoute: carrier pigeon`), ok("dev@gpubox", "gpubox", [], "invitation"));
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：dev@gpubox\n线路：中转站\n线路：直接连`), ok("dev@gpubox", "gpubox", [], "invitation"));
  });

  it("聊天软件折腾过的写法：大小写、半角冒号、引用、句号、值折到下一行", () => {
    const expected = { ...ok("dev@gpubox", "gpubox", [], "invitation"), route: "tailscale" as const };
    deepStrictEqual(readInvitation("名称：gpubox\n地址：dev@gpubox\nroute: TAILSCALE"), expected);
    deepStrictEqual(readInvitation("> 名称: gpubox\n> 地址: dev@gpubox\n> 线路: Tailscale。"), expected);
    deepStrictEqual(readInvitation("名称：gpubox\n地址：dev@gpubox\n线路：\nTailscale"), expected);
    deepStrictEqual(readInvitation("名称：gpubox\n地址：dev@gpubox\n线路：中转站"), { ...expected, route: "relay" });
    deepStrictEqual(readInvitation("Name: gpubox\nAddress: dev@gpubox\nRoute: direct"), { ...expected, route: "direct" });
  });

  it("线路一行夹在指纹中间、或被折断的指纹之后：指纹照样读得出", () => {
    deepStrictEqual(readInvitation(`名称：gpubox\n地址：dev@gpubox\n主机指纹：${FP_A}\n线路：Tailscale\n主机指纹：${FP_B}`), {
      ...ok("dev@gpubox", "gpubox", [FP_A, FP_B], "invitation"),
      route: "tailscale",
    });
  });
});

describe("把智能体的整段回答贴进第 1 步", () => {
  const block = (table: typeof zh | typeof en): string => table.cloud.invite.block("lab-box", "orbita@lab.example:2222", [FP_A]);
  const want = ok("orbita@lab.example:2222", "lab-box", [FP_A], "invitation");

  it("邀请前后都是话", () => {
    deepStrictEqual(readInvitation(`配好了，下面是给 Orbita 的那一段：\n\n${block(zh)}\n\n我改了：\n1. 追加了一行公钥\n2. 装了 python3\n没能确认：Claude Code 的登录。`), want);
    deepStrictEqual(readInvitation(`Done. Here is the block for Orbita:\n\n${block(en)}\n\nWhat I changed:\n- appended one key line\nCould not verify: the Claude Code login.`), want);
  });

  it("包在 ``` 里", () => {
    for (const table of [zh, en]) {
      deepStrictEqual(readInvitation(`好了：\n\`\`\`\n${block(table)}\n\`\`\`\n就这些。`), want);
      deepStrictEqual(readInvitation(`\`\`\`text\n${block(table)}\n\`\`\``), want);
    }
  });

  it("标签加粗（**名称：** 或 **名称**：），列表符号照样认", () => {
    deepStrictEqual(readInvitation(`**名称：** lab-box\n**地址：** orbita@lab.example:2222\n**主机指纹：** ${FP_A}`), want);
    deepStrictEqual(readInvitation(`- **Name**: lab-box\n- **Address**: orbita@lab.example:2222\n- **Host fingerprint**: ${FP_A}`), want);
  });

  it("话里顺手提到另一个 ssh 地址：认邀请那一块里写着的地址，不报「两个地址」", () => {
    deepStrictEqual(readInvitation(`我先用 root@lab.example 连上去看过，再用普通账号配的。\n\n${block(zh)}`), want);
    deepStrictEqual(readInvitation(`I first connected as root@203.0.113.7 to check.\n\n${block(en)}\n\nAfterwards I logged out of root@203.0.113.7.`), want);
    deepStrictEqual(readInvitation(`检查时登录的是：\n地址：root@lab.example\n然后用普通账号配好了：\n\n${block(zh)}`), want);
    deepStrictEqual(readInvitation(`${block(en)}\n\nFor the check I used:\nAddress: root@lab.example`), want);
  });

  it("真有两份邀请（两块都带名字或指纹）照旧报两个地址", () => {
    const other = zh.cloud.invite.block("other-box", "dev@other.example", [FP_B]);
    deepStrictEqual(readInvitation(`${block(zh)}\n\n还有一台：\n\n${other}`), { kind: "two-addresses", addresses: ["orbita@lab.example:2222", "dev@other.example"] });
  });
});

describe("邀请码一行", () => {
  const CODE = encodeInviteCode({ secret: Uint8Array.from({ length: 16 }, (_v, i) => i * 7 + 3), expiresAt: Date.UTC(2026, 11, 26, 9) });
  const OTHER = encodeInviteCode({ secret: Uint8Array.from({ length: 16 }, (_v, i) => i * 5 + 1), expiresAt: Date.UTC(2026, 11, 26, 9) });
  const withCode = (code: string) => ({ ...ok("dev@gpubox:2201", "gpubox", [FP_A], "invitation"), code });
  const readCode = (text: string): InvitationRead => readInvitation(text);

  it("写邀请：带码才多最后一行「邀请码：…」/「Invite code: …」；没码与原来一字不差", () => {
    strictEqual(zh.cloud.invite.message("gpubox", "dev@gpubox", [FP_A], null, CODE).split("\n").at(-1), `邀请码：${CODE}`);
    strictEqual(en.cloud.invite.message("gpubox", "dev@gpubox", [FP_A], null, CODE).split("\n").at(-1), `Invite code: ${CODE}`);
    strictEqual(zh.cloud.invite.message("gpubox", "dev@gpubox", [FP_A], null, null), zh.cloud.invite.message("gpubox", "dev@gpubox", [FP_A]));
    strictEqual(zh.cloud.invite.block("gpubox", "dev@gpubox", [FP_A]).includes("邀请码"), false);
  });

  it("中英两种原样贴回来：读出码（规范写法）", () => {
    for (const table of [zh, en]) {
      deepStrictEqual(readCode(table.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A], null, CODE)), withCode(CODE));
    }
  });

  it("聊天软件的折腾：小写、码里多了空格、去掉了 -、折成两三行、加粗、反引号、代码块、引用、后面跟着话", () => {
    const head = "名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：" + FP_A;
    const groups = CODE.split("-");
    const variants = [
      `${head}\n邀请码：${CODE.toLowerCase()}`,
      `${head}\n邀请码：${groups.join(" ")}`,
      `${head}\n邀请码：${groups.join("")}`,
      `${head}\n邀请码：${groups.slice(0, 3).join("-")}-\n${groups.slice(3, 6).join("-")}-\n${groups.slice(6).join("-")}`,
      `${head}\n邀请码：${CODE.slice(0, 13)}\n${CODE.slice(13)}`,
      `${head}\n**邀请码：** \`${CODE}\``,
      `${head}\n邀请码：\n\`\`\`\n${CODE}\n\`\`\``,
      `> ${head.split("\n").join("\n> ")}\n> 邀请码：${CODE}`,
      `${head}\nInvite Code: ${CODE}（24 小时内有效）`,
      `${head}\ninvite code：${CODE} valid for 24 hours`,
      `${head}\n\n邀请码：${CODE}\n\n有问题再找我。`,
    ];
    for (const text of variants) deepStrictEqual(readCode(text), withCode(CODE), text);
  });

  it("团队的码（48 个字符）：整串、空格隔开、折成几行都读得出；只抄了前 40 个字符读不出", () => {
    const TEAM = encodeInviteCode({ secret: Uint8Array.from({ length: 16 }, (_v, i) => i * 3 + 2), expiresAt: Date.UTC(2026, 11, 26, 9), team: "0123456789" });
    const head = "名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：" + FP_A;
    const groups = TEAM.split("-");
    for (const text of [`${head}\n邀请码：${TEAM}`, `${head}\n邀请码：${groups.join(" ")}`, `${head}\n邀请码：${groups.slice(0, 8).join("-")}-\n${groups.slice(8).join("-")}`, `${head}\n邀请码：${TEAM}（24 小时内有效）`]) {
      deepStrictEqual(readCode(text), withCode(TEAM), text);
    }
    const cut = readCode(`${head}\n邀请码：${groups.slice(0, 8).join("-")}`);
    strictEqual(cut.kind === "ok" ? cut.badCode : undefined, true);
  });

  it("读到 I / L / O（抄错了的）照 Crockford 当 1 / 0", () => {
    const fuzzy = CODE.replaceAll("1", "l").replaceAll("0", "O");
    deepStrictEqual(readCode(`名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：${FP_A}\n邀请码：${fuzzy}`), withCode(CODE));
  });

  it("码不完整、错了一个字、多了一截、两个不同的码：没有码，说一声；其余照旧读出来", () => {
    const head = `名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：${FP_A}`;
    const wrong = `${CODE.slice(0, 5)}${CODE[5] === "Z" ? "Y" : "Z"}${CODE.slice(6)}`;
    for (const text of [`${head}\n邀请码：${CODE.slice(0, -4)}`, `${head}\n邀请码：${wrong}`, `${head}\n邀请码：${CODE}${CODE.slice(-5)}`, `${head}\n邀请码：${CODE}\n邀请码：${OTHER}`, `${head}\n邀请码：`]) {
      deepStrictEqual(readCode(text), { ...ok("dev@gpubox:2201", "gpubox", [FP_A], "invitation"), badCode: true }, text);
    }
  });

  it("一行好的码、一行坏了的码（前面还是后面都一样）：不带码，说码坏了", () => {
    const head = `名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：${FP_A}`;
    const damaged = CODE.slice(0, -6);
    for (const text of [`${head}\n邀请码：${CODE}\n邀请码：${damaged}`, `${head}\n邀请码：${damaged}\n\n邀请码：${CODE}`]) {
      deepStrictEqual(readCode(text), { ...ok("dev@gpubox:2201", "gpubox", [FP_A], "invitation"), badCode: true }, text);
    }
  });

  it("同一个码写了两遍（整段贴了两次）：照样是这一个", () => {
    const message = zh.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A], null, CODE);
    deepStrictEqual(readCode(`${message}\n\n${message}`), withCode(CODE));
  });

  it("码读不完时不吞掉下面的标签行：码写在中间、后面还有指纹", () => {
    deepStrictEqual(readCode(`名称：gpubox\n邀请码：${CODE.slice(0, 10)}\n地址：dev@gpubox:2201\n主机指纹：${FP_A}`), { ...ok("dev@gpubox:2201", "gpubox", [FP_A], "invitation"), badCode: true });
    deepStrictEqual(readCode(`名称：gpubox\n邀请码：${CODE}\n地址：dev@gpubox:2201\n主机指纹：${FP_A}`), withCode(CODE));
  });

  it("旧版 Orbita 读新邀请：把码那一行当一句别的话，其余一模一样（这里拿「换成一句话」来模拟旧版的读法）", () => {
    const message = zh.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A], null, CODE);
    const asOld = message.replace(/^邀请码：.*$/m, "这一行旧版读不懂");
    deepStrictEqual(readCode(asOld), ok("dev@gpubox:2201", "gpubox", [FP_A], "invitation"));
  });

  it("新版读旧邀请（没有码）：没有 code，也不说码坏了", () => {
    const read = readCode(zh.cloud.invite.message("gpubox", "dev@gpubox:2201", [FP_A]));
    deepStrictEqual(read, ok("dev@gpubox:2201", "gpubox", [FP_A], "invitation"));
  });

  it("只贴了地址、ssh 命令：没有码", () => {
    deepStrictEqual(readCode("dev@gpubox"), ok("dev@gpubox", null, [], "address"));
  });
});
