import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  moreMatchesOf,
  normalizeSearchQuery,
  normalizeSearchText,
  searchableEntryText,
  searchSnippet,
} from "./mobile-search.ts";
import { CLOSING_SCAN_HEAD } from "./legacy-closing-scan.ts";
import { MOBILE_SEARCH, type TailEntry } from "./mobile.ts";

const entry = (patch: Partial<TailEntry>): TailEntry => ({ id: "e1", at: 1, kind: "user", ...patch });

describe("搜索：查询归一化与匹配", () => {
  test("trim + 连续空白压单空格（换行、制表、全角空格都算）", () => {
    assert.equal(normalizeSearchQuery("  协议   设计\t\n能力  "), "协议 设计 能力");
    assert.equal(normalizeSearchQuery("a\u3000\u3000b"), "a b");
    // 片段用的同一套归一化：控制字符换成空格再压
    assert.equal(normalizeSearchText("一\u0000二\u001f三"), "一 二 三");
  });

  test("大小写不敏感：中文不受影响，英文任意大小写都命中", () => {
    assert.ok(searchSnippet("这一段讲的是协议版本与能力协商", "协议") !== null);
    assert.ok(searchSnippet("This is about Protocol Version", "protocol") !== null);
    assert.ok(searchSnippet("PROTOCOL VERSION", "Protocol") !== null);
    assert.equal(searchSnippet("和协议无关的话", "搜索"), null);
  });

  test("空白折叠后能跨越原文换行命中，片段里是单行", () => {
    const snippet = searchSnippet("第一段讲能力\n\n第二段讲  能力协商", "能力协商");
    assert.ok(snippet !== null);
    assert.equal(snippet?.includes("\n"), false);
    assert.ok(snippet?.includes("能力协商"));
  });
});

describe("搜索：片段", () => {
  test("命中在开头：不补前省略号；在结尾：不补后省略号", () => {
    assert.equal(searchSnippet("协议从这里开始，后面还有别的话", "协议"), "协议从这里开始，后面还有别的话");
    assert.equal(searchSnippet("前面还有别的话，最后是协议", "协议"), "前面还有别的话，最后是协议");
  });

  test("长文本两端补省略号，总长不超过上限", () => {
    const long = `${"前".repeat(200)}协议${"后".repeat(400)}`;
    const snippet = searchSnippet(long, "协议");
    assert.ok(snippet !== null);
    assert.ok(snippet?.startsWith("…"));
    assert.ok(snippet?.endsWith("…"));
    assert.equal([...(snippet ?? "")].length <= MOBILE_SEARCH.snippetChars, true);
    assert.ok(snippet?.includes("协议"));
    // 命中前留 32、后留 96（减去两侧省略号占的两个码点以内）
    assert.ok([...(snippet ?? "")].length >= 32 + 2 + 96 - 2);
  });

  test("按码点切：emoji 与代理对不被切坏，也不出现孤立代理项", () => {
    const text = `${"😀".repeat(40)}协议${"🧪".repeat(40)}`;
    const snippet = searchSnippet(text, "协议");
    assert.ok(snippet !== null);
    assert.ok(snippet?.includes("协议"));
    assert.equal([...(snippet ?? "")].every((char) => char.length >= 1), true);
    // 没有孤立代理项：把片段按 UTF-8 编码再解码回来不该变
    const bytes = new TextEncoder().encode(snippet ?? "");
    assert.equal(new TextDecoder().decode(bytes), snippet);
    assert.equal(/\p{Surrogate}/u.test(snippet ?? ""), false);
  });

  test("命中词带 emoji 也能切在码点边界上", () => {
    const snippet = searchSnippet(`前文🙂‍↔️中间${"字".repeat(300)}`, "中间");
    assert.ok(snippet !== null);
    assert.ok(snippet?.includes("中间"));
  });

  test("一条超长正文里命中多次仍只回一段", () => {
    const snippet = searchSnippet(`协议${"字".repeat(300)}协议`, "协议");
    assert.ok(snippet !== null);
    assert.equal(snippet?.split("协议").length, 2);
  });
});

describe("搜索：可见性（补尾部不剥的两刀）", () => {
  test("只搜 user / assistant 的正文；process 没有正文", () => {
    assert.equal(searchableEntryText(entry({ kind: "process", steps: 2, failed: 0, text: undefined })), null);
    assert.equal(searchableEntryText(entry({ kind: "assistant", text: "说了话" })), "说了话");
  });

  test("没有文字的条目（只有图片）不参与匹配", () => {
    assert.equal(searchableEntryText(entry({ kind: "user", text: undefined, images: 2 })), null);
    assert.equal(searchableEntryText(entry({ kind: "user", text: "   " })), null);
  });

  test("跳过机器提问（收尾扫描）", () => {
    assert.equal(searchableEntryText(entry({ text: `${CLOSING_SCAN_HEAD}\n回看这几轮……` })), null);
    assert.equal(searchableEntryText(entry({ text: `帮我看看 ${CLOSING_SCAN_HEAD}` })), "帮我看看 【Orbita 收尾扫描】");
  });

  test("跳过首行是 <channel …> 的子会话投递信封，正文里出现的不管", () => {
    const envelope = `<channel from="parent" kind="task">\n帮我查下协议\n</channel>`;
    assert.equal(searchableEntryText(entry({ text: envelope })), null);
    assert.equal(searchableEntryText(entry({ text: `协议里提到 <channel x> 这种写法` })), "协议里提到 <channel x> 这种写法");
    // 不是信封（不是首行 / 没有空白）
    assert.equal(searchableEntryText(entry({ text: "首行\n<channel from=parent>" })), "首行\n<channel from=parent>");
  });
});

describe("搜索：moreMatches 按记录计数", () => {
  test("未列出的条数，上限 99", () => {
    assert.equal(moreMatchesOf(5, 3), 2);
    assert.equal(moreMatchesOf(2, 3), 0);
    assert.equal(moreMatchesOf(500, 3), 99);
    assert.equal(moreMatchesOf(0, 0), 0);
  });
});
