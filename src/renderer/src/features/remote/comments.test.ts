import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { NoteAnchor, RemoteNote } from "@shared/remote-notes";
import type { RemoteSessionSummary } from "@shared/remote-sessions";
import { NOTE_ANCHOR_CONTEXT_MAX, NOTE_ANCHOR_TEXT_MAX, isNoteAnchor } from "../../../../shared/remote-notes.ts";
import { composeQuotedMessage } from "../../../../shared/quote.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { commentThreads } from "../../../../shared/remote-notes.ts";
import type { LocalComment } from "@shared/local-comments";
import type { CloudLinkView } from "@shared/remote-setup";
import type { RemoteSnapshot, RemoteWorkspace } from "@shared/remote-sessions";
import type { SessionMeta } from "@shared/session";
import { notePersonName } from "./remote-notes.ts";
import {
  LOCAL_ME,
  localNoteOf,
  mirrorTargetsOf,
  sourcedThreads,
  anchorOf,
  appendDraft,
  findPassage,
  handable,
  layoutCards,
  mainQuoteRefusal,
  marginFits,
  marginOn,
  openCardFor,
  commentDrafts,
  newCommentDraftKey,
  replyDraftKey,
  revealDelta,
  passagePreview,
  placeOf,
  placeThreads,
  quoteSessionOf,
  rememberMargin,
  threadDraft,
  unseenIn,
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

describe("placeOf / placeThreads：按轮、角色、原文找回位置", () => {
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

  it("找得到原文的串记下位置；找不到的进 lost 不丢", () => {
    const here = note({ anchor: anchor({ turn: 3, text: "1% 分位" }) });
    const gone = note({ anchor: anchor({ turn: 2, text: "附录 C 的第二张表" }) });
    const threads = commentThreads([here, gone], SESSION, undefined);
    const placed = placeThreads(transcript, threads);
    deepStrictEqual(placed.places.get(here.id), { messageId: "a3", entryKey: "a3:0" });
    deepStrictEqual(placed.lost.map((thread) => thread.id), [gone.id]);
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
  it("本地对话收；只读的、设置、互联电脑的会话各说一句为什么", () => {
    strictEqual(mainQuoteRefusal({ kind: "local", readOnly: false }, zh), null);
    strictEqual(mainQuoteRefusal({ kind: "local", readOnly: true }, zh), zh.comments.quoteRefused.readOnly);
    strictEqual(mainQuoteRefusal({ kind: "overlay" }, en), en.comments.quoteRefused.overlay);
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

describe("layoutCards：卡与那段话齐平，挤了往下让", () => {
  it("不挤：各落在自己那段话的顶", () => {
    const tops = layoutCards(
      [
        { id: "a", want: 40, height: 60 },
        { id: "b", want: 300, height: 60 },
      ],
      8,
    );
    deepStrictEqual([tops.get("a"), tops.get("b")], [40, 300]);
  });

  it("挤了：后一张排到前一张下面，隔一个间距；顺序按那段话的位置，不按传进来的顺序", () => {
    const tops = layoutCards(
      [
        { id: "late", want: 50, height: 40 },
        { id: "early", want: 20, height: 100 },
      ],
      8,
    );
    deepStrictEqual([tops.get("early"), tops.get("late")], [20, 128]);
  });

  it("active 那张钉在自己的位置，上面的往上让；让到页边顶上外面也不把它往下推", () => {
    const boxes = [
      { id: "a", want: 100, height: 80 },
      { id: "b", want: 120, height: 50 },
    ];
    const pinned = layoutCards(boxes, 8, "b");
    deepStrictEqual([pinned.get("a"), pinned.get("b")], [32, 120]);
    const above = layoutCards(
      [
        { id: "a", want: 0, height: 80 },
        { id: "b", want: 10, height: 50 },
      ],
      8,
      "b",
      36,
    );
    deepStrictEqual([above.get("a"), above.get("b")], [-52, 36]);
  });

  it("前面一摞高卡、active 在最后：仍与自己那段话齐平（不再被前面的卡顶到那段话下面去）", () => {
    const boxes = [
      { id: "q:pq_1", want: 300, height: 220 },
      { id: "0000000000000001", want: 330, height: 180 },
      { id: "q:pq_2", want: 360, height: 200 },
      { id: "__editing", want: 400, height: 150 },
    ];
    const tops = layoutCards(boxes, 8, "__editing", 36);
    strictEqual(tops.get("__editing"), 400);
    deepStrictEqual([tops.get("q:pq_2"), tops.get("0000000000000001"), tops.get("q:pq_1")], [192, 4, -224]);
  });

  it("有 active：顺序照旧按那段话，前后谁也不压谁；后面的往下让", () => {
    const boxes = [
      { id: "e", want: 260, height: 70 },
      { id: "a", want: 40, height: 90 },
      { id: "c", want: 200, height: 120 },
      { id: "b", want: 150, height: 60 },
      { id: "d", want: 230, height: 50 },
    ];
    for (const active of ["a", "b", "c", "d", "e"]) {
      const tops = layoutCards(boxes, 8, active, 36);
      const want = boxes.find((box) => box.id === active)?.want ?? 0;
      strictEqual(tops.get(active), want, `${active} 与它那段话齐平`);
      const order = [...boxes].sort((x, y) => x.want - y.want);
      for (let index = 1; index < order.length; index += 1) {
        const prev = order[index - 1] as (typeof boxes)[number];
        const next = order[index] as (typeof boxes)[number];
        const prevTop = tops.get(prev.id) ?? Number.NaN;
        const nextTop = tops.get(next.id) ?? Number.NaN;
        strictEqual(nextTop >= prevTop + prev.height + 8, true, `active=${active}：${next.id} 排在 ${prev.id} 下面且不重叠`);
      }
    }
  });

  it("没有 active：照旧从上往下排，挤了往下让、不高过 floor", () => {
    const tops = layoutCards(
      [
        { id: "a", want: 10, height: 90 },
        { id: "b", want: 60, height: 60 },
        { id: "c", want: 400, height: 60 },
      ],
      8,
      null,
      36,
    );
    deepStrictEqual([tops.get("a"), tops.get("b"), tops.get("c")], [36, 134, 400]);
    deepStrictEqual(layoutCards([{ id: "a", want: 10, height: 90 }], 8, "gone", 36).get("a"), 36);
  });

  it("不高过 floor（页边顶上那一排键）", () => {
    const tops = layoutCards([{ id: "a", want: 0, height: 40 }], 8, null, 36);
    strictEqual(tops.get("a"), 36);
    strictEqual(layoutCards([{ id: "a", want: 0, height: 40 }], 8, "a", 36).get("a"), 36);
  });
});

describe("页边放不放得下、开关按会话记", () => {
  it("转录区不到门槛就不放页边（右栏读会话那一格约 300 宽）", () => {
    strictEqual(marginFits(300), false);
    strictEqual(marginFits(599), false);
    strictEqual(marginFits(600), true);
    strictEqual(marginFits(1100), true);
  });

  const memory = (): Pick<Storage, "getItem" | "setItem"> => {
    const map = new Map<string, string>();
    return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) };
  };

  it("没动过：有未完成的串就开，没有就关", () => {
    const storage = memory();
    strictEqual(marginOn("s1", true, storage), true);
    strictEqual(marginOn("s1", false, storage), false);
  });

  it("动过就按记下的，各会话分开记", () => {
    const storage = memory();
    rememberMargin("s1", false, storage);
    rememberMargin("s2", true, storage);
    strictEqual(marginOn("s1", true, storage), false);
    strictEqual(marginOn("s2", false, storage), true);
    strictEqual(marginOn("s3", false, storage), false);
  });

  it("记坏了不碍事：当没动过", () => {
    const storage = memory();
    storage.setItem("orbita.comments.margin", "{");
    strictEqual(marginOn("s1", true, storage), true);
  });
});

describe("评论串：交给智能体、没看过的", () => {
  const JORDAN = "c".repeat(32);
  const root = note({
    from: { id: SAM, name: "Sam Lee" },
    to: { id: ME, name: "我" },
    text: "这里说「一致」有点强。",
    at: 10,
    anchor: anchor({ turn: 37, text: "和实验里 mem_ratio 的走势一致" }),
  });
  const mine = note({ from: { id: ME, name: "我" }, to: { id: SAM, name: "Sam Lee" }, text: "改成「相近」？", at: 20, thread: root.id, re: root.id, anchor: root.anchor });
  const jordan = note({ from: { id: JORDAN, name: "jordan" }, to: { id: ME, name: "我" }, text: "同意", at: 30, thread: root.id, anchor: root.anchor });
  const thread = (notes: RemoteNote[]) => {
    const [only] = commentThreads(notes, SESSION, undefined);
    if (only === undefined) throw new Error("no thread");
    return only;
  };

  it("handable：别人开的、还没完成的串才出「交给智能体」；我开的不出", () => {
    strictEqual(handable(thread([root, mine]), ME), true);
    strictEqual(handable(thread([{ ...root, state: "done", doneBy: { id: ME, name: "我" }, doneAt: 40 }]), ME), false);
    strictEqual(handable(thread([note({ anchor: anchor({ turn: 1, text: "x" }) })]), ME), false);
  });

  it("草稿是原文加整串，按时间一人一行（zh / en）", () => {
    const names = new Map([
      [SAM, "Sam Lee"],
      [ME, "你"],
      [JORDAN, "jordan"],
    ]);
    const nameOf = (n: RemoteNote) => names.get(n.from.id) ?? "";
    strictEqual(
      threadDraft(thread([jordan, root, mine]), nameOf, zh),
      "第 37 轮智能体的回复上的评论。\n原文：「和实验里 mem_ratio 的走势一致」\nSam Lee：这里说「一致」有点强。\n你：改成「相近」？\njordan：同意",
    );
    strictEqual(
      threadDraft(thread([{ ...root, anchor: anchor({ turn: 2, role: "user", text: "画在一张图里" }) }]), nameOf, en),
      'Comments on your message in round 2.\nPassage: "画在一张图里"\nSam Lee: 这里说「一致」有点强。',
    );
  });

  it("unseenIn：没看过、该提醒我的那几条；我写的、已看过的不算", () => {
    deepStrictEqual(
      unseenIn(thread([root, mine, jordan]), ME).map((n) => n.id),
      [root.id, jordan.id],
    );
    deepStrictEqual(unseenIn(thread([{ ...root, seen: true }, mine, { ...jordan, seen: true }]), ME), []);
  });

  it("输入框里已有字：接在后面隔一个空行；空的就是草稿本身", () => {
    strictEqual(appendDraft("", "草稿"), "草稿");
    strictEqual(appendDraft("  \n", "草稿"), "草稿");
    strictEqual(appendDraft("我先写的\n\n\n", "草稿"), "我先写的\n\n草稿");
  });

  it("passagePreview：压平空白，太长加省略号", () => {
    strictEqual(passagePreview("一\n二   三"), "一 二 三");
    strictEqual(passagePreview("字".repeat(90)), `${"字".repeat(80)}…`);
  });
});

describe("评论的来源：本机与副本", () => {
  const ANCHOR: NoteAnchor = { turn: 1, role: "assistant", text: "表放在 tables/ablation.md", before: "", after: "" };
  const SID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const local = (over: Partial<LocalComment>): LocalComment => ({
    id: "00000000000000a1",
    sessionId: SID,
    by: null,
    text: "x",
    at: 1,
    anchor: ANCHOR,
    state: "open",
    doneAt: null,
    ...over,
  });

  it("本机留着的队友那条：显示队友的名字，不算我写的（不出撤回）；我写的算我的", () => {
    const sam = localNoteOf(local({ id: "00000000000000a2", by: { name: "Sam Lee" } }));
    const mine = localNoteOf(local({}));
    strictEqual(sam.from.id === LOCAL_ME, false);
    strictEqual(notePersonName(sam.from, LOCAL_ME, zh), "Sam Lee");
    strictEqual(mine.from.id, LOCAL_ME);
    strictEqual(notePersonName(mine.from, LOCAL_ME, zh), zh.remote.me);
  });

  it("队友会话上我既没写过、也不是收件人的串：不出标为完成；写过的出；本机的都出", () => {
    const ME = "a".repeat(32);
    const SAM = "b".repeat(32);
    const JORDAN = "c".repeat(32);
    const base: RemoteNote = {
      id: "00000000000000b1",
      from: { id: JORDAN, name: "jordan" },
      to: { id: SAM, name: "Sam Lee" },
      text: "x",
      at: 1,
      about: SID,
      state: "open",
      doneBy: null,
      doneAt: null,
      seen: true,
      anchor: ANCHOR,
    };
    const others = commentThreads([base], SID, undefined);
    deepStrictEqual(sourcedThreads(others, "cloud", ME).map((thread) => thread.canMark), [false]);
    const withMe = commentThreads([base, { ...base, id: "00000000000000b2", from: { id: ME, name: "Alex" }, thread: base.id, at: 2 }], SID, undefined);
    deepStrictEqual(sourcedThreads(withMe, "cloud", ME).map((thread) => thread.canMark), [true]);
    deepStrictEqual(sourcedThreads(others, "local", LOCAL_ME).map((thread) => thread.canMark), [true]);
  });

  describe("mirrorTargetsOf：本机会话此刻有没有副本", () => {
    const LOCAL_WS = "local-ws-1";
    const meta = (over: Partial<SessionMeta> = {}): SessionMeta =>
      ({ id: SID, title: "t", workspaceId: LOCAL_WS, createdAt: 1, updatedAt: 1, archived: false, ...over }) as SessionMeta;
    const link = (over: Partial<CloudLinkView> = {}): CloudLinkView => ({
      localWorkspaceId: LOCAL_WS,
      linkId: "lk-0123456789abcdef",
      computerId: "h1",
      computerName: "gpubox",
      cloudWorkspaceId: "ws-0123456789ab",
      cloudWorkspaceName: "生成模型",
      state: "synced",
      syncedAt: 1,
      pendingSessions: 0,
      rejectedSessions: 0,
      failure: null,
      ...over,
    });
    const workspace = { id: "ws-0123456789ab", host: "gpubox", me: "a".repeat(32) } as RemoteWorkspace;
    const snapshot: RemoteSnapshot = { workspaces: [workspace] };

    it("共享着的工作区里的会话：有副本", () => {
      strictEqual(mirrorTargetsOf(meta(), [link()], snapshot)[0]?.workspace, workspace);
    });

    it("留在本地的会话：当私人的，评论留在这台电脑上", () => {
      strictEqual(mirrorTargetsOf(meta({ keepLocal: true }), [link()], snapshot).length, 0);
    });

    it("聊天：只有放进这次共享（记着这条关联）的才有副本，评论跟着它走", () => {
      const chat = (over: Partial<SessionMeta>) => meta({ kind: "chat", workspaceId: null, ...over });
      strictEqual(mirrorTargetsOf(chat({ sharedTo: { workspaceId: LOCAL_WS, linkId: "lk-0123456789abcdef" } }), [link()], snapshot)[0]?.workspace, workspace);
      strictEqual(mirrorTargetsOf(chat({}), [link()], snapshot).length, 0);
      strictEqual(mirrorTargetsOf(chat({ sharedTo: { workspaceId: LOCAL_WS, linkId: "lk-ffffffffffffffff" } }), [link()], snapshot).length, 0);
    });

    it("正在停止共享：当私人的", () => {
      strictEqual(mirrorTargetsOf(meta(), [link({ state: "pending-unlink" })], snapshot).length, 0);
    });
  });
});

describe("新开一张卡落在哪", () => {
  it("页边关着：打开；放得下进页边，放不下浮着", () => {
    deepStrictEqual(openCardFor({ on: false, fits: true }), { turnOn: true, floating: false });
    deepStrictEqual(openCardFor({ on: false, fits: false }), { turnOn: true, floating: true });
    deepStrictEqual(openCardFor({ on: true, fits: true }), { turnOn: false, floating: false });
    deepStrictEqual(openCardFor({ on: true, fits: false }), { turnOn: false, floating: true });
  });

  it("引用卡与评论卡一起排：谁也不压谁", () => {
    const tops = layoutCards(
      [
        { id: "0000000000000001", want: 100, height: 120 },
        { id: "q:pq_1", want: 110, height: 90 },
        { id: "q:pq_2", want: 400, height: 90 },
      ],
      8,
    );
    deepStrictEqual([...tops.entries()], [
      ["0000000000000001", 100],
      ["q:pq_1", 228],
      ["q:pq_2", 400],
    ]);
  });
});

describe("刚打开的卡整张看得见：滚多少", () => {
  const view = { top: 100, bottom: 712 };
  it("整张已在可见区里：不滚", () => {
    strictEqual(revealDelta({ top: 300, bottom: 500 }, view, 12), 0);
    strictEqual(revealDelta({ top: 112, bottom: 700 }, view, 12), 0);
  });

  it("下半截（按键）落在可见区下面：往下滚刚好够的一点", () => {
    strictEqual(revealDelta({ top: 560, bottom: 760 }, view, 12), 60);
  });

  it("卡比可见区还高：卡顶停在可见区顶上，不把那段话滚出去", () => {
    strictEqual(revealDelta({ top: 560, bottom: 1400 }, view, 12), 448);
  });

  it("卡顶在可见区上面：往上滚回来", () => {
    strictEqual(revealDelta({ top: 40, bottom: 200 }, view, 12), -72);
  });
});

describe("写了一半的评论与回复", () => {
  it("关掉页边、在浮卡与页边之间挪（输入框重挂）时，按同一把键读回原样的字", () => {
    const drafts = commentDrafts();
    const key = newCommentDraftKey("local:s1", "m1", "方便画误差条");
    drafts.set(key, "  这里的误差条\n要不要换成置信区间  ");
    strictEqual(drafts.get(newCommentDraftKey("local:s1", "m1", "方便画误差条")), "  这里的误差条\n要不要换成置信区间  ");
    const reply = replyDraftKey("local:s1", "0000000000000001");
    drafts.set(reply, "同意");
    strictEqual(drafts.get(replyDraftKey("local:s1", "0000000000000001")), "同意");
  });

  it("各记各的：另一条会话、另一段话、另一串、新评论与回复互不串", () => {
    const drafts = commentDrafts();
    drafts.set(newCommentDraftKey("local:s1", "m1", "方便画误差条"), "新评论");
    drafts.set(replyDraftKey("local:s1", "m1"), "回复");
    strictEqual(drafts.get(newCommentDraftKey("local:s2", "m1", "方便画误差条")), "");
    strictEqual(drafts.get(newCommentDraftKey("local:s1", "m2", "方便画误差条")), "");
    strictEqual(drafts.get(newCommentDraftKey("local:s1", "m1", "误差条")), "");
    strictEqual(drafts.get(replyDraftKey("local:s1", "0000000000000002")), "");
    strictEqual(drafts.get(newCommentDraftKey("local:s1", "m1", "方便画误差条")), "新评论");
    strictEqual(drafts.get(replyDraftKey("local:s1", "m1")), "回复");
  });

  it("发出去或取消（写回空串）就清掉", () => {
    const drafts = commentDrafts();
    const key = replyDraftKey("local:s1", "0000000000000001");
    drafts.set(key, "写了一半");
    drafts.set(key, "");
    strictEqual(drafts.get(key), "");
  });
});
