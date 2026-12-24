import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor, RemoteReadResult } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import type { ReadOthersCard } from "@shared/agent-ipc";
import {
  authorLabelOf,
  EMPTY_REMOTE_CHAT,
  mergeRemoteRead,
  offlineText,
  othersFootOf,
  ownerTitleOf,
  remoteComposerState,
  remoteTargetOfCloudCard,
  remoteUnansweredCalls,
  transcriptWithPartial,
  type RemoteChatData,
  type RemoteChatMirror,
} from "./remote-chat.ts";

const ME: RemoteAuthor = { id: "a".repeat(32), name: "我" };
const SAM: RemoteAuthor = { id: "b".repeat(32), name: "Sam Lee" };
const user = (id: string, text: string): TranscriptItem => ({ id, role: "user", content: [{ type: "text", text }], timestamp: 1 });
const ok = (over: Partial<Extract<RemoteReadResult, { ok: true }>>): RemoteReadResult => ({
  ok: true,
  records: [],
  authors: [],
  reset: false,
  cursor: "0",
  turn: null,
  ...over,
});

describe("mergeRemoteRead", () => {
  it("reset 整份替换，增量接在后面，同 id 原地覆盖", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1"), user("b", "2")], cursor: "2" }));
    data = mergeRemoteRead(data, ok({ records: [user("b", "2+"), user("c", "3")], cursor: "3" }));
    deepStrictEqual(data.records.map((r) => (r.role === "user" && r.content[0]?.type === "text" ? r.content[0].text : "")), ["1", "2+", "3"]);
    strictEqual(data.cursor, "3");
    strictEqual(data.loading, false);
    data = mergeRemoteRead(data, ok({ reset: true, records: [user("z", "new")] }));
    strictEqual(data.records.length, 1);
  });

  it("读失败只记原因，已经看到的记录不清空；下一次读成功清掉失败", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1")] }));
    data = mergeRemoteRead(data, { ok: false, failure: "offline", detail: "timeout" });
    strictEqual(data.records.length, 1);
    strictEqual(data.failure?.failure, "offline");
    data = mergeRemoteRead(data, ok({}));
    strictEqual(data.failure, null);
  });

  it("署名累积，reset 时重来；fixture 与 turnFailure 照搬", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, authors: [{ recordId: "a", author: SAM }], fixture: true }));
    data = mergeRemoteRead(data, ok({ authors: [{ recordId: "b", author: null }], turnFailure: { turnId: "t", code: "auth", detail: "x" } }));
    strictEqual(data.authors.get("a"), SAM);
    strictEqual(data.authors.get("b"), null);
    strictEqual(data.turnFailure?.code, "auth");
    strictEqual(data.fixture, false);
  });
});

describe("本机缓存先显示（chunk.cached）", () => {
  const cached = (records: TranscriptItem[], confirmedAt: number): RemoteReadResult => ({
    ok: true,
    records,
    authors: [],
    reset: true,
    cursor: "",
    turn: null,
    cached: { confirmedAt },
  });

  it("还什么都没显示时用缓存：记录画出来、不再「读取中」，记下确认时刻；互联电脑回了真的就整份换掉、清掉确认时刻", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, cached([user("a", "缓存的")], 1234));
    strictEqual(data.loading, false);
    strictEqual(data.cachedAt, 1234);
    strictEqual(data.records.length, 1);
    data = mergeRemoteRead(data, ok({ reset: true, records: [user("b", "真的")], cursor: "9" }));
    strictEqual(data.cachedAt, null);
    deepStrictEqual(data.records.map((r) => r.id), ["b"]);
  });

  it("连不上：缓存的内容与确认时刻都留着（「这是多久前看到的」）；连回来清掉", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, cached([user("a", "缓存的")], 1234));
    data = mergeRemoteRead(data, { ok: false, failure: "offline", detail: "ssh: connect to host example.com port 22: Connection refused" });
    strictEqual(data.cachedAt, 1234);
    strictEqual(data.records.length, 1);
    strictEqual(data.failure?.failure, "offline");
    data = mergeRemoteRead(data, ok({ reset: true, records: [user("a", "缓存的"), user("c", "新的")] }));
    strictEqual(data.cachedAt, null);
    strictEqual(data.failure, null);
  });

  it("只显示着缓存时互联电脑说不在了（missing）：缓存那份清掉，与没有缓存时打开一条不在了的会话一样", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, cached([user("a", "缓存的")], 1234));
    data = mergeRemoteRead(data, { ok: false, failure: "missing", detail: "the owner stopped sharing this session" });
    strictEqual(data.records.length, 0);
    strictEqual(data.authors.size, 0);
    strictEqual(data.cachedAt, null);
    strictEqual(data.failure?.failure, "missing");
    const fresh = mergeRemoteRead(EMPTY_REMOTE_CHAT, { ok: false, failure: "missing", detail: "the owner stopped sharing this session" });
    deepStrictEqual(data, fresh);
  });

  it("这次打开确认过的内容遇到 missing 照旧留着；缓存遇到连不上 / 格式看不了也留着", () => {
    let confirmed = mergeRemoteRead(EMPTY_REMOTE_CHAT, cached([user("a", "缓存的")], 1234));
    confirmed = mergeRemoteRead(confirmed, ok({ reset: true, records: [user("a", "真的")] }));
    confirmed = mergeRemoteRead(confirmed, { ok: false, failure: "missing", detail: "x" });
    strictEqual(confirmed.records.length, 1);
    strictEqual(confirmed.failure?.failure, "missing");
    for (const failure of ["offline", "unsupported-format"] as const) {
      const data = mergeRemoteRead(mergeRemoteRead(EMPTY_REMOTE_CHAT, cached([user("a", "缓存的")], 1234)), { ok: false, failure, detail: "x" });
      strictEqual(data.records.length, 1, failure);
      strictEqual(data.cachedAt, 1234, failure);
      strictEqual(data.failure?.failure, failure);
    }
  });

  it("已经显示着内容（重试、发话后重看）时来的缓存一推不换回去", () => {
    const live = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1"), user("b", "2")], cursor: "5" }));
    strictEqual(mergeRemoteRead(live, cached([user("a", "1")], 1)), live);
  });

  it("文案：检查中一句；连不上那句接上 relativeTime 的每种样子都通顺（中英两份原样）", () => {
    strictEqual(en.remoteChat.checkingCloud("gpubox"), "Checking gpubox for updates…");
    strictEqual(zh.remoteChat.checkingCloud("gpubox"), "正在看 gpubox 上有没有更新…");
    strictEqual(zh.remoteChat.checkingCloud("实验室"), "正在看实验室上有没有更新…");
    const now = Date.now();
    const cases: [number, string, string][] = [
      [now - 10_000, "Can't reach gpubox. This is what you saw just now.", "连不上 gpubox，这是刚刚看到的内容。"],
      [now - 5 * 60_000, "Can't reach gpubox. This is what you saw 5m ago.", "连不上 gpubox，这是 5 分钟前看到的内容。"],
      [now - 3 * 3_600_000, "Can't reach gpubox. This is what you saw 3h ago.", "连不上 gpubox，这是 3 小时前看到的内容。"],
      [now - 4 * 86_400_000, "Can't reach gpubox. This is what you saw 4d ago.", "连不上 gpubox，这是 4 天前看到的内容。"],
      [now - 400 * 86_400_000, "Can't reach gpubox. This is what you saw 400d ago.", "连不上 gpubox，这是 400 天前看到的内容。"],
    ];
    for (const [at, enText, zhText] of cases) {
      strictEqual(en.remoteChat.cachedOffline("gpubox", relativeTime(at, en)), enText);
      strictEqual(zh.remoteChat.cachedOffline("gpubox", relativeTime(at, zh)), zhText);
    }
  });
});

describe("镜像会话（只读副本）", () => {
  it("输入框恒为只读（哪怕没有回合、读失败也一样：只读的理由优先）", () => {
    const base = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true }));
    strictEqual(remoteComposerState(base, true).kind, "read-only");
    strictEqual(remoteComposerState({ ...base, failure: { failure: "missing", detail: "" } }, true).kind, "read-only");
  });

  it("同步状态跟着读结果走；读失败（不再共享 / 连不上）时留着上一次的，记录也不清", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1")], mirror: { syncedAt: 100, ownerOnline: true } }));
    deepStrictEqual(data.mirror, { syncedAt: 100, ownerOnline: true });
    data = mergeRemoteRead(data, ok({ mirror: { syncedAt: 200, ownerOnline: false } }));
    deepStrictEqual(data.mirror, { syncedAt: 200, ownerOnline: false });
    data = mergeRemoteRead(data, { ok: false, failure: "missing", detail: "link missing" });
    deepStrictEqual(data.mirror, { syncedAt: 200, ownerOnline: false });
    strictEqual(data.records.length, 1);
    strictEqual(data.failure?.failure, "missing");
  });

  it("「不再共享」之后副本回来了（主进程复查到、推一次 reset）：整份换成新内容，失败清掉", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records: [user("a", "1")], mirror: { syncedAt: 100, ownerOnline: true } }));
    data = mergeRemoteRead(data, { ok: false, failure: "missing", detail: "copy missing" });
    data = mergeRemoteRead(data, ok({ reset: true, records: [user("a", "1"), user("b", "2")], mirror: { syncedAt: 300, ownerOnline: true } }));
    strictEqual(data.failure, null);
    deepStrictEqual(
      data.records.map((record) => record.id),
      ["a", "b"],
    );
    deepStrictEqual(data.mirror, { syncedAt: 300, ownerOnline: true });
  });
});

describe("remoteComposerState", () => {
  it("我的会话：没有回合能发；有一轮在跑 = mine（我另一台电脑发的也是我的，能停）；读失败 = blocked", () => {
    const base = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true }));
    strictEqual(remoteComposerState(base, false).kind, "ready");
    const running = { ...base, turn: { turnId: "t", by: ME, startedAt: 0 } };
    deepStrictEqual(remoteComposerState(running, false), { kind: "mine", turn: running.turn });
    strictEqual(remoteComposerState({ ...base, failure: { failure: "unreadable", detail: "" } }, false).kind, "blocked");
  });

  it("不是我的会话（别人的 / 未署名的）：恒为只读，没有回合也不能发；在跑的那一轮只带出来画运行态", () => {
    const base = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true }));
    deepStrictEqual(remoteComposerState(base, true), { kind: "read-only", turn: null });
    const running = { ...base, turn: { turnId: "t", by: SAM, startedAt: 0 } };
    deepStrictEqual(remoteComposerState(running, true), { kind: "read-only", turn: running.turn });
    // 读失败时不再画运行态（无从续上），仍是只读
    deepStrictEqual(remoteComposerState({ ...running, failure: { failure: "offline", detail: "" } }, true), { kind: "read-only", turn: null });
  });
});

describe("别人的会话：标题前的「X 的会话」、输入框位置的留言与一句「只能看」（中英两份的原样）", () => {
  const mirror = (over: Partial<RemoteChatMirror>): RemoteChatMirror => ({ linkId: "l", owner: "Sam Lee", mine: false, readable: true, ownerOnline: true, syncedAt: 0, ...over });
  const MIRROR_LINE = "mirror-line";
  it("我的会话（含新开的、我另一台电脑上的副本）：标题前没有东西，输入框照旧", () => {
    strictEqual(ownerTitleOf({}, zh), null);
    strictEqual(ownerTitleOf({ mirror: mirror({ mine: true }) }, zh), null);
    deepStrictEqual(othersFootOf({}, { name: "Sam Lee" }, zh, MIRROR_LINE), { kind: "mine" });
    deepStrictEqual(othersFootOf({ mirror: mirror({ mine: true }) }, null, zh, MIRROR_LINE), { kind: "mine" });
  });
  it("别人的：标题前写他的名字；还在名册里就给他留言，那一句说只能看", () => {
    const sams = { notMine: { kind: "person" as const, name: "Sam Lee" } };
    strictEqual(ownerTitleOf(sams, zh), "Sam Lee 的会话");
    strictEqual(ownerTitleOf(sams, en), "Sam Lee's session");
    deepStrictEqual(othersFootOf(sams, { name: "Sam Lee" }, zh, MIRROR_LINE), { kind: "note", to: "Sam Lee", line: "这是 Sam Lee 的会话，只能看，不能接着聊。" });
    strictEqual(zh.remoteChat.othersSession("周航"), "这是周航的会话，只能看，不能接着聊。");
    strictEqual(en.remoteChat.othersSession("Sam Lee"), "This is Sam Lee's session. You can read it but not continue it.");
    // 他已不在名册里（被移除了）：写不了留言，只剩那一句
    deepStrictEqual(othersFootOf(sams, null, zh, MIRROR_LINE), { kind: "line", line: "这是 Sam Lee 的会话，只能看，不能接着聊。" });
    strictEqual(zh.remoteChat.notePlaceholder("Sam Lee"), "给 Sam Lee 留言…");
    strictEqual(zh.remoteChat.notePlaceholder("周航"), "给周航留言…");
    strictEqual(zh.remoteChat.noteSend, "留言");
    strictEqual(en.remoteChat.notePlaceholder("Sam Lee"), "Leave Sam Lee a note…");
  });
  it("会话的主人被移除了（名单里没有他、留言写给的人是 null）：标题照样写他的名字，底部只剩那一句、没有留言框", () => {
    const removed = { notMine: { kind: "person" as const, name: "Sam Lee" } };
    strictEqual(ownerTitleOf(removed, zh), "Sam Lee 的会话");
    strictEqual(ownerTitleOf(removed, en), "Sam Lee's session");
    deepStrictEqual(othersFootOf(removed, null, zh, MIRROR_LINE), { kind: "line", line: "这是 Sam Lee 的会话，只能看，不能接着聊。" });
    deepStrictEqual(othersFootOf(removed, null, en, MIRROR_LINE), { kind: "line", line: "This is Sam Lee's session. You can read it but not continue it." });
  });
  it("未署名的：标题前写「未署名的会话」，只有一句，没有留言", () => {
    const unsigned = { notMine: { kind: "unsigned" as const } };
    strictEqual(ownerTitleOf(unsigned, zh), "未署名的会话");
    strictEqual(ownerTitleOf(unsigned, en), "Unsigned session");
    deepStrictEqual(othersFootOf(unsigned, null, zh, MIRROR_LINE), { kind: "line", line: "这条会话没有署名，只能看。" });
  });
  it("别人的副本：标题前同样写名字；那一句说在谁的电脑上跑（调用方给）", () => {
    strictEqual(ownerTitleOf({ mirror: mirror({}) }, zh), "Sam Lee 的会话");
    strictEqual(ownerTitleOf({ mirror: mirror({ owner: null }) }, zh), "未署名的会话");
    deepStrictEqual(othersFootOf({ mirror: mirror({}) }, { name: "Sam Lee" }, zh, MIRROR_LINE), { kind: "note", to: "Sam Lee", line: MIRROR_LINE });
  });
});

describe("authorLabelOf", () => {
  it("我不标、没署名不标，别人只写名字（没有设备、主机、IP、邮箱）", () => {
    strictEqual(authorLabelOf(ME, ME.id), null);
    strictEqual(authorLabelOf(null, ME.id), null);
    strictEqual(authorLabelOf(SAM, ME.id), "Sam Lee");
    // 改名：同一个 id 换了名字，标签跟着名字走
    strictEqual(authorLabelOf({ ...SAM, name: "Samantha" }, ME.id), "Samantha");
  });
});

describe("partial（正在写的那段）", () => {
  const done = (id: string, text: string): TranscriptItem => ({
    id,
    role: "assistant",
    content: [{ type: "text", text }],
    model: { provider: "anthropic", id: "claude-opus" },
    timestamp: 5,
    status: "complete",
    stopReason: "stop",
  });

  it("装成最后一条 streaming 的 assistant：先思考后正文，模型沿用最近一条回答的", () => {
    const out = transcriptWithPartial([user("u", "q"), done("a", "旧")], { turnId: "t", text: "新的一段", thinking: "想一下" });
    strictEqual(out.length, 3);
    const last = out[2];
    strictEqual(last?.role === "assistant" && last.status, "streaming");
    deepStrictEqual(last?.role === "assistant" ? last.content.map((b) => b.type) : [], ["thinking", "text"]);
    strictEqual(last?.role === "assistant" ? last.model.id : "", "claude-opus");
  });

  it("正在写那条的时间不早于回合开始（提问还没落进记录时不借很久以前的旧回答）", () => {
    const old = { ...done("a", "旧回答"), timestamp: 1_000 };
    const out = transcriptWithPartial([user("u", "q"), old], { turnId: "t", text: "新", thinking: "" }, 90_000);
    strictEqual(out.at(-1)?.timestamp, 90_000);
    const asked = { ...user("u2", "这一轮的提问"), timestamp: 95_000 };
    strictEqual(transcriptWithPartial([asked], { turnId: "t", text: "新", thinking: "" }, 90_000).at(-1)?.timestamp, 95_000);
  });

  it("没写完就停了（stopped）：留下停下时的那段，装成 aborted 的 assistant（不再是流式帧）", () => {
    const out = transcriptWithPartial([user("u", "q")], { turnId: "t", text: "写到一半", thinking: "", stopped: true });
    const last = out.at(-1);
    strictEqual(last?.role === "assistant" && last.status, "aborted");
    deepStrictEqual(last?.role === "assistant" ? last.content : [], [{ type: "text", text: "写到一半" }]);
  });

  it("没有 partial / 空 partial 原样返回", () => {
    const records = [user("u", "q")];
    strictEqual(transcriptWithPartial(records, null), records);
    strictEqual(transcriptWithPartial(records, { turnId: "t", text: "", thinking: "" }), records);
  });

  it("最后一条记录已经是这段话（数据源慢一拍没清 partial）：不画第二遍", () => {
    const records = [user("u", "q"), done("a", "整段已经落盘的话")];
    strictEqual(transcriptWithPartial(records, { turnId: "t", text: "整段已经落", thinking: "" }), records);
  });

  it("id 随记录条数变：一段落成记录后，下一段是新的一条", () => {
    const a = transcriptWithPartial([user("u", "q")], { turnId: "t", text: "第一段", thinking: "" });
    const b = transcriptWithPartial([user("u", "q"), done("x", "第一段")], { turnId: "t", text: "第二", thinking: "" });
    strictEqual(a.at(-1)?.id === b.at(-1)?.id, false);
  });

  it("merge：partial 照搬；读失败清掉 partial、fixture 标记保留", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, fixture: true, partial: { turnId: "t", text: "写", thinking: "" } }));
    strictEqual(data.partial?.text, "写");
    data = mergeRemoteRead(data, { ok: false, failure: "offline", detail: "x" });
    strictEqual(data.partial, null);
    strictEqual(data.fixture, true);
    strictEqual(mergeRemoteRead(EMPTY_REMOTE_CHAT, { ok: false, failure: "offline", detail: "x", fixture: true }).fixture, true);
  });
});

describe("remoteTargetOfCloudCard（read_others 卡的「只读打开」）", () => {
  const card: ReadOthersCard = {
    host: "gpubox",
    dir: "/srv/ws-1",
    sessionId: "s-9",
    workspaceName: "Lab",
    title: "调参",
    author: "Sam Lee",
    mine: false,
    me: "Alex Lin",
    mode: "briefing",
    roundCount: 3,
  };

  it("别人在互联电脑上的会话：带 notMine（署名人），打开即只读", () => {
    const target = remoteTargetOfCloudCard(card);
    deepStrictEqual(target.notMine, { kind: "person", name: "Sam Lee" });
    strictEqual(target.mirror, undefined);
    strictEqual(target.isNew, false);
    strictEqual(target.fixture, false);
    deepStrictEqual(remoteTargetOfCloudCard({ ...card, author: null }).notMine, { kind: "unsigned" });
  });

  it("我自己的会话不标 notMine；副本带镜像字段（主人在线与否、同步时刻）", () => {
    strictEqual(remoteTargetOfCloudCard({ ...card, mine: true, author: "Alex Lin" }).notMine, undefined);
    const mirrored = remoteTargetOfCloudCard({ ...card, author: "周航", mirror: { linkId: "l-1", readable: true, ownerOnline: false, syncedAt: 1000 }, fixture: true });
    strictEqual(mirrored.notMine, undefined);
    deepStrictEqual(mirrored.mirror, { linkId: "l-1", owner: "周航", mine: false, readable: true, ownerOnline: false, syncedAt: 1000 });
    strictEqual(mirrored.fixture, true);
  });
});

describe("offlineText：连不上时对话区底部那一句（2026-12-20）", () => {
  const failure = { failure: "offline" as const, detail: "ssh: connect to host gpubox port 22: Operation timed out" };
  it("显示着本机缓存：说那是多久前看到的", () => {
    const data = { ...EMPTY_REMOTE_CHAT, failure, cachedAt: Date.now() - 2 * 60 * 60_000 };
    strictEqual(offlineText(en, "gpubox", data), "Can't reach gpubox. This is what you saw 2h ago.");
    strictEqual(offlineText(zh, "gpubox", data), "连不上 gpubox，这是 2 小时前看到的内容。");
  });
  it("没缓存、也什么都没读到（旧名单里点开、没在这台电脑上打开过）：说清楚为什么是空的", () => {
    const data = { ...EMPTY_REMOTE_CHAT, failure, loading: false };
    strictEqual(
      offlineText(en, "gpubox", data),
      "Can't reach gpubox, and this session hasn't been opened on this computer before, so there's nothing to show yet.",
    );
    strictEqual(offlineText(zh, "gpubox", data), "连不上 gpubox，这条会话也没在这台电脑上打开过，暂时没有内容可看。");
  });
  it("这次读到过一些、后来断了：照旧说连不上哪台", () => {
    const data = { ...EMPTY_REMOTE_CHAT, failure, records: [{ id: "r1", role: "user" as const, content: [{ type: "text" as const, text: "x" }], timestamp: 1 }] };
    strictEqual(offlineText(en, "gpubox", data), "Can't reach gpubox.");
  });
});

describe("停下留着的半截回复 × 连不上（2026-12-20）", () => {
  const ok = (partial: RemoteChatData["partial"]): RemoteReadResult => ({
    ok: true,
    records: [{ id: "u1", role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 }],
    authors: [],
    reset: true,
    cursor: "c1",
    turn: null,
    turnFailure: null,
    partial,
  });
  const offline: RemoteReadResult = { ok: false, failure: "offline", detail: "ssh: connect to host gpubox port 22: Operation timed out" };

  it("停下留着的那段：连不上之后照旧留着（「已停止」与「连不上」各说各的），连回来的整份照常换上", () => {
    const stopped = { turnId: "t1", text: "写到一半", thinking: "", stopped: true as const };
    const shown = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok(stopped));
    const cut = mergeRemoteRead(shown, offline);
    deepStrictEqual(cut.partial, stopped);
    strictEqual(cut.failure?.failure, "offline");
    strictEqual(offlineText(en, "gpubox", cut), "Can't reach gpubox.");
    const back = mergeRemoteRead(cut, ok(null));
    strictEqual(back.partial, null);
    strictEqual(back.failure, null);
  });

  it("还在写的那段：连不上就不再画（无从续上）", () => {
    const shown = mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ turnId: "t1", text: "正在写", thinking: "" }));
    strictEqual(mergeRemoteRead(shown, offline).partial, null);
  });
});

describe("remoteUnansweredCalls：没等到结果的那几步怎么说（2026-12-20）", () => {
  const TURN = { turnId: "t1", by: ME, startedAt: 1 };
  const records = [user("u1", "跑 CIFAR-10 记忆化实验")];
  const confirmed = (turn: typeof TURN | null): RemoteChatData =>
    mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true, records, cursor: "1", turn }));
  const cached: RemoteReadResult = { ok: true, records, authors: [], reset: true, cursor: "", turn: null, cached: { confirmedAt: 1234 } };
  const offline: RemoteReadResult = { ok: false, failure: "offline", detail: "ssh: connect to host gpubox port 22: Operation timed out" };
  const views: [string, RemoteChatData][] = [
    ["读取中", EMPTY_REMOTE_CHAT],
    ["本机缓存那一推", mergeRemoteRead(EMPTY_REMOTE_CHAT, cached)],
    ["缓存之后连不上", mergeRemoteRead(mergeRemoteRead(EMPTY_REMOTE_CHAT, cached), offline)],
    ["没有缓存、连不上", mergeRemoteRead(EMPTY_REMOTE_CHAT, offline)],
    ["确认过、在跑，后来连不上", mergeRemoteRead(confirmed(TURN), offline)],
    ["确认过、没在跑，后来连不上", mergeRemoteRead(confirmed(null), offline)],
  ];

  it("R2：没被互联电脑这次确认过的内容（读取中 / 缓存 / 连不上），谁的都只说「上次看到时还没有结果」", () => {
    for (const [name, data] of views) {
      for (const owner of ["mine", "others", "mirror"] as const) strictEqual(remoteUnansweredCalls(data, owner), "unseen", `${name} × ${owner}`);
    }
  });

  it("R1：确认过、我自己的会话——「被你打断」（没在跑；在跑时那几步本来就不算中断，措辞同样是 by-you）", () => {
    strictEqual(remoteUnansweredCalls(confirmed(null), "mine"), "by-you");
    strictEqual(remoteUnansweredCalls(confirmed(TURN), "mine"), "by-you");
  });

  it("R3：确认过、别人的 / 未署名的——「已中断」，不说「你」；在跑照旧在跑", () => {
    strictEqual(remoteUnansweredCalls(confirmed(null), "others"), "ended");
    strictEqual(remoteUnansweredCalls(confirmed(TURN), "others"), "ended");
  });

  it("R3：镜像副本——读结果不带运行态，turn 为 null 时分不清，只说没看到结果；有在跑的一轮时之前的几轮确实收场了", () => {
    strictEqual(remoteUnansweredCalls(confirmed(null), "mirror"), "unseen");
    strictEqual(remoteUnansweredCalls(confirmed(TURN), "mirror"), "ended");
  });

  it("R4：缓存 → 互联电脑确认，自己换成真状态；确认过的又连不上 → 回到没看到结果", () => {
    let data = mergeRemoteRead(EMPTY_REMOTE_CHAT, cached);
    strictEqual(remoteUnansweredCalls(data, "mine"), "unseen");
    data = mergeRemoteRead(data, offline);
    strictEqual(remoteUnansweredCalls(data, "mine"), "unseen");
    data = mergeRemoteRead(data, ok({ reset: true, records, cursor: "1", turn: TURN }));
    strictEqual(remoteUnansweredCalls(data, "mine"), "by-you");
    strictEqual(data.turn, TURN);
    data = mergeRemoteRead(data, ok({ records: [], cursor: "2", turn: null }));
    strictEqual(remoteUnansweredCalls(data, "mine"), "by-you");
    strictEqual(remoteUnansweredCalls(data, "others"), "ended");
    data = mergeRemoteRead(data, offline);
    strictEqual(remoteUnansweredCalls(data, "mine"), "unseen");
  });
});
