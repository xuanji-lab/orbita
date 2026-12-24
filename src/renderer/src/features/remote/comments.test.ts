import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { NoteAnchor, RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionSummary } from "@shared/remote-sessions";
import { NOTE_ANCHOR_CONTEXT_MAX, NOTE_ANCHOR_TEXT_MAX, isNoteAnchor } from "../../../../shared/remote-notes.ts";
import { composeQuotedMessage } from "../../../../shared/quote.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  agentDraft,
  anchorOf,
  appendDraft,
  findPassage,
  mainQuoteRefusal,
  openForMe,
  passagePreview,
  placeComments,
  placeOf,
  quoteSessionOf,
  splitByState,
} from "./comments.ts";

const ME = "a".repeat(32);
const SAM = "b".repeat(32);
const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const MODEL = { provider: "anthropic", id: "claude-opus-4-5" } as const;

const user = (id: string, text: string): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text }], timestamp: 1 });
const reply = (id: string, ...texts: string[]): TranscriptItem => ({
  id,
  role: "assistant",
  content: texts.map((text) => ({ type: "text" as const, text })),
  model: MODEL,
  timestamp: 2,
  status: "complete",
  stopReason: "stop",
});

const transcript: TranscriptItem[] = [
  user("u1", "最近邻距离用 DINOv2 特征还是像素空间？"),
  reply("a1", "两种都可以算。**DINOv2 特征**对语义近似更稳，像素空间 L2 更容易解释。"),
  user("u2", "两种都跑，画在一张图里。"),
  reply("a2", "已跑完：图在 figs/nn_dist.pdf。", "| n | 阈值 |\n|---|---|\n| 1k | 0.183 |\n\n阈值 0.183 偏松；n=5k 时阈值 0.201。"),
  user("u3", "阈值怎么定？阈值要稳。"),
  reply("a3", "建议用 1% 分位作阈值。"),
];

const anchor = (over: Partial<NoteAnchor>): NoteAnchor => ({ turn: 1, role: "assistant", text: "x", before: "", after: "", ...over });

let seq = 0;
const note = (over: Partial<RemoteNote>): RemoteNote => ({
  id: (seq++).toString(16).padStart(16, "0"),
  from: { id: ME, name: "我" },
  to: { id: SAM, name: "Sam Lee" },
  text: "意见",
  at: 100 + seq,
  about: SESSION,
  state: "open",
  doneBy: null,
  doneAt: null,
  seen: false,
  ...over,
});

describe("findPassage：只认字，跳过空白、标点与符号", () => {
  it("Markdown 记号不碍事：划选拿到的是渲染后的字", () => {
    const hit = findPassage(["两种都可以算。**DINOv2 特征**对语义近似更稳"], { text: "DINOv2 特征对语义", before: "", after: "" });
    deepStrictEqual(hit?.start, { node: 0, offset: 9 });
    deepStrictEqual(hit?.end, { node: 0, offset: 23 });
  });

  it("跨文本节点：起止各落在自己那一段", () => {
    const hit = findPassage(["像素空间 ", "L2", " 更容易解释"], { text: "空间 L2 更容易", before: "", after: "" });
    deepStrictEqual([hit?.start, hit?.end], [{ node: 0, offset: 2 }, { node: 2, offset: 4 }]);
  });

  it("同一段话出现几次：按前后文挑；前后文都对不上取最前的", () => {
    const segments = ["阈值 0.183 偏松；n=5k 时阈值 0.201。"];
    strictEqual(findPassage(segments, { text: "阈值", before: "5k 时", after: "" })?.start.offset, 18);
    strictEqual(findPassage(segments, { text: "阈值", before: "", after: " 0.183" })?.start.offset, 0);
    strictEqual(findPassage(segments, { text: "阈值", before: "无关", after: "无关" })?.start.offset, 0);
  });

  it("没有或只剩标点：null", () => {
    strictEqual(findPassage(["abc"], { text: "xyz", before: "", after: "" }), null);
    strictEqual(findPassage(["a，b"], { text: "，", before: "", after: "" }), null);
  });
});

describe("placeOf / placeComments：按轮、角色、原文找回位置", () => {
  it("助手的话挂在含原文的那个文本块下；用户的话挂在那条消息下", () => {
    deepStrictEqual(placeOf(transcript, anchor({ turn: 1, text: "DINOv2 特征对语义近似更稳" })), { messageId: "a1", entryKey: "a1:0" });
    deepStrictEqual(placeOf(transcript, anchor({ turn: 2, text: "n=5k 时阈值" })), { messageId: "a2", entryKey: "a2:1" });
    deepStrictEqual(placeOf(transcript, anchor({ turn: 3, role: "user", text: "阈值要稳" })), { messageId: "u3", entryKey: "u3" });
  });

  it("轮号或角色对不上就不算：别的轮里一样的字不顶替", () => {
    strictEqual(placeOf(transcript, anchor({ turn: 2, text: "DINOv2 特征对语义近似更稳" })), null);
    strictEqual(placeOf(transcript, anchor({ turn: 1, role: "user", text: "DINOv2 特征对语义近似更稳" })), null);
  });

  it("用户消息里的引用块不算他的话", () => {
    const quoted = composeQuotedMessage([{ text: "引来的别处的话", messageId: "m", role: "assistant", turn: 1 }], "我自己的话");
    const items = [user("q1", quoted)];
    strictEqual(placeOf(items, anchor({ role: "user", text: "引来的别处的话" })), null);
    deepStrictEqual(placeOf(items, anchor({ role: "user", text: "我自己的话" })), { messageId: "q1", entryKey: "q1" });
  });

  it("只收关于这条会话、带锚的；找不到的进 lost 不丢；同一格从旧到新", () => {
    const later = note({ at: 300, anchor: anchor({ turn: 3, text: "1% 分位" }) });
    const earlier = note({ at: 200, anchor: anchor({ turn: 3, text: "作阈值" }) });
    const gone = note({ anchor: anchor({ turn: 2, text: "附录 C 的第二张表" }) });
    const plain = note({});
    const elsewhere = note({ about: "1".repeat(32), anchor: anchor({ turn: 3, text: "1% 分位" }) });
    const placed = placeComments(transcript, [later, gone, plain, elsewhere, earlier], SESSION);
    deepStrictEqual(placed.byEntry.get("a3:0")?.map((n) => n.id), [earlier.id, later.id]);
    deepStrictEqual(placed.lost.map((n) => n.id), [gone.id]);
    strictEqual(placed.places.size, 2);
  });
});

describe("anchorOf：划选 → 锚，每段字都有上限", () => {
  it("原文同引用一样去掉首尾空白；前后文取紧挨着原文的字", () => {
    const got = anchorOf({ role: "assistant", turn: 3, text: "  1%   分位\n" }, { before: "前".repeat(60) + "建议用", after: "作阈值" + "后".repeat(60) });
    strictEqual(got?.text, "1%   分位");
    strictEqual(got?.before.endsWith("建议用"), true);
    strictEqual(Array.from(got?.before ?? "").length, NOTE_ANCHOR_CONTEXT_MAX);
    strictEqual(got?.after.startsWith("作阈值"), true);
    strictEqual(Array.from(got?.after ?? "").length, NOTE_ANCHOR_CONTEXT_MAX);
  });

  it("太长截到上限；控制字符与改方向的字符换掉，仍是合法的锚", () => {
    const got = anchorOf({ role: "user", turn: 1, text: "字".repeat(NOTE_ANCHOR_TEXT_MAX + 50) }, { before: "a\u0007b‮", after: "" });
    strictEqual(Array.from(got?.text ?? "").length, NOTE_ANCHOR_TEXT_MAX);
    strictEqual(got !== null && isNoteAnchor(got), true);
    strictEqual(/[\u0007‮]/.test(got?.before ?? ""), false);
  });

  it("没有轮号或只剩空白：null", () => {
    strictEqual(anchorOf({ role: "user", text: "x" }, { before: "", after: "" }), null);
    strictEqual(anchorOf({ role: "user", turn: 1, text: "  \n " }, { before: "", after: "" }), null);
  });
});

describe("主区收不收「引用到对话」", () => {
  it("本地对话收；只读的、设置、同伴页、互联电脑的会话各说一句为什么", () => {
    strictEqual(mainQuoteRefusal({ kind: "local", readOnly: false }, zh), null);
    strictEqual(mainQuoteRefusal({ kind: "local", readOnly: true }, zh), zh.comments.quoteRefused.readOnly);
    strictEqual(mainQuoteRefusal({ kind: "overlay" }, en), en.comments.quoteRefused.overlay);
    strictEqual(mainQuoteRefusal({ kind: "teammates" }, zh), "主区开着同伴页，先在主区打开一条自己的对话再引用。");
    strictEqual(mainQuoteRefusal({ kind: "remote", host: "gpubox" }, zh), "主区开着 gpubox 上的会话，那里的输入框还收不了引用。");
  });
});

describe("quoteSessionOf：引用带上出自哪条队友会话", () => {
  const summary: RemoteSessionSummary = {
    host: "gpubox",
    dir: "/srv/gen",
    id: SESSION,
    title: "确认最近邻用 DINOv2 还是像素空间",
    author: { id: SAM, name: "Sam Lee" },
    state: "idle",
    lastActiveAt: 1,
  };

  it("ref 同 read_others 认的那种；名字与标题照搬", () => {
    deepStrictEqual(quoteSessionOf({ host: "gpubox", id: "ws-0123456789ab" }, summary), {
      ref: `cloud:gpubox/ws-0123456789ab/${SESSION}`,
      owner: "Sam Lee",
      title: "确认最近邻用 DINOv2 还是像素空间",
    });
  });

  it("未署名的 owner 是 null；太长的标题截短", () => {
    const got = quoteSessionOf({ host: "gpubox", id: "ws-0123456789ab" }, { ...summary, author: null, title: "长".repeat(500) });
    strictEqual(got.owner, null);
    strictEqual(Array.from(got.title).length, 200);
  });
});

describe("写给我的意见与「交给智能体」", () => {
  it("openForMe：别人写给我、还开着的才算", () => {
    strictEqual(openForMe(note({ from: { id: SAM, name: "Sam Lee" }, to: { id: ME, name: "我" } }), ME), true);
    strictEqual(openForMe(note({ from: { id: SAM, name: "Sam Lee" }, to: { id: ME, name: "我" }, state: "done" }), ME), false);
    strictEqual(openForMe(note({}), ME), false);
    strictEqual(openForMe(note({ from: { id: SAM, name: "Sam Lee" }, to: "everyone" }), ME), false);
    strictEqual(openForMe(note({ from: { id: SAM, name: "Sam Lee" }, to: { id: "c".repeat(32), name: "Jordan" } }), ME), false);
  });

  const comment = note({
    from: { id: SAM, name: "Sam Lee" },
    to: { id: ME, name: "我" },
    text: "这里说「一致」有点强。",
    anchor: anchor({ turn: 37, text: "和实验里 mem_ratio 的走势一致" }),
  });

  it("草稿是固定的三行纯文本（zh / en）", () => {
    strictEqual(
      agentDraft(comment, "Sam Lee", zh),
      "Sam Lee 对第 37 轮智能体的回复写了意见。\n原文：「和实验里 mem_ratio 的走势一致」\n意见：这里说「一致」有点强。",
    );
    strictEqual(
      agentDraft({ ...comment, anchor: anchor({ turn: 2, role: "user", text: "画在一张图里" }) }, "Sam Lee", en),
      'Sam Lee commented on your message in round 2.\nPassage: "画在一张图里"\nComment: 这里说「一致」有点强。',
    );
  });

  it("输入框里已有字：接在后面隔一个空行；空的就是草稿本身", () => {
    strictEqual(appendDraft("", "草稿"), "草稿");
    strictEqual(appendDraft("  \n", "草稿"), "草稿");
    strictEqual(appendDraft("我先写的\n\n\n", "草稿"), "我先写的\n\n草稿");
  });

  it("splitByState：open 整条显示，done 收成一摞", () => {
    const open = note({});
    const done = note({ state: "done", doneBy: { id: SAM, name: "Sam Lee" }, doneAt: 5 });
    deepStrictEqual(splitByState([done, open]), { open: [open], done: [done] });
  });

  it("passagePreview：压平空白，太长加省略号", () => {
    strictEqual(passagePreview("一\n二   三"), "一 二 三");
    strictEqual(passagePreview("字".repeat(90)), `${"字".repeat(80)}…`);
  });
});
