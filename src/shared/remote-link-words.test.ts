import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { computerLinks } from "./remote-links.ts";
import type { CloudComputer, CloudProbe } from "./remote-setup.ts";
import { brokenLinkSentence, firstLinkSentence, LINK_WORDS_EN, LINK_WORDS_ZH } from "./remote-link-words.ts";

const computer: CloudComputer = { id: "c1", name: "gpubox", ssh: "team@gpubox", claudeConfigDir: null, me: { id: "a".repeat(32), name: "Mira" }, roster: null };

function reached(extra: Partial<Extract<CloudProbe, { reachable: true }>> = {}): CloudProbe {
  return {
    reachable: true,
    home: "/home/team",
    claudePath: "/home/team/.local/bin/claude",
    python3: true,
    os: "linux",
    loginDirs: [],
    loginDir: { dir: "/home/team/.claude", state: "usable", expiresAt: null },
    me: { id: "a".repeat(32), name: "Mira" },
    people: [],
    ...extra,
  } as CloudProbe;
}

describe("卡上那一句：智能体与卡读同一张表", () => {
  test("五个都成立：没有句子", () => {
    const links = computerLinks({ kind: "saved", computer, probe: reached() });
    assert.equal(firstLinkSentence(links, "gpubox", "team", LINK_WORDS_EN), null);
  });

  test("缺 Claude Code：整句点名电脑与团队账号；中英各一句", () => {
    const links = computerLinks({ kind: "saved", computer, probe: reached({ claudePath: null }) });
    const en = firstLinkSentence(links, "gpubox", "team", LINK_WORDS_EN);
    assert.equal(en?.link, "agent");
    assert.match(en?.sentence ?? "", /team account team on gpubox has no Claude Code/);
    const zh = firstLinkSentence(links, "gpubox", "team", LINK_WORDS_ZH);
    assert.match(zh?.sentence ?? "", /^gpubox 上的团队账号 team 里没有 Claude Code/);
  });

  test("连不上：短句；登录过期：登录那一句；主机密钥变了在第二环", () => {
    const off = computerLinks({ kind: "saved", computer, probe: { reachable: false, reason: "timeout", detail: "" } });
    assert.deepEqual(firstLinkSentence(off, "gpubox", "team", LINK_WORDS_EN), { link: "reachable", sentence: "Can't connect" });
    const expired = computerLinks({ kind: "saved", computer, probe: reached({ loginDir: { dir: "/home/team/.claude", state: "expired", expiresAt: 1 } }) });
    assert.match(firstLinkSentence(expired, "gpubox", "team", LINK_WORDS_EN)?.sentence ?? "", /^Claude Code on gpubox isn't signed in/);
    const changed = computerLinks({ kind: "saved", computer, probe: { reachable: false, reason: "host-key-changed", detail: "" } });
    assert.deepEqual(firstLinkSentence(changed, "gpubox", "team", LINK_WORDS_ZH), { link: "host", sentence: "主机密钥变了" });
  });

  test("还没起名：卡上的提示；没探过的智能体那一环：还没做到", () => {
    const unnamed = computerLinks({ kind: "saved", computer: { ...computer, me: null }, probe: reached({ me: null }) });
    assert.deepEqual(firstLinkSentence(unnamed, "gpubox", null, LINK_WORDS_EN), { link: "named", sentence: LINK_WORDS_EN.todoNamed });
    const never = computerLinks({ kind: "saved", computer, probe: null });
    assert.deepEqual(firstLinkSentence(never, "gpubox", null, LINK_WORDS_ZH), { link: "agent", sentence: "还没做到" });
  });

  test("缺 Claude Code 那一句指着卡上的「装」，不再叫人在终端里装", () => {
    const zh = LINK_WORDS_ZH.noClaude("gpubox", "team");
    assert.match(zh, /选 Claude Code、按「装」/);
    assert.doesNotMatch(zh, /在终端里装/);
    const en = LINK_WORDS_EN.noClaude("gpubox", "team");
    assert.match(en, /Pick Claude Code on the card and press "Install"/);
    assert.doesNotMatch(en, /Install it in the terminal/);
  });

  test("看不出登录了没有不算不成立", () => {
    assert.equal(brokenLinkSentence("login-unknown", "gpubox", null, LINK_WORDS_EN), null);
  });
});
