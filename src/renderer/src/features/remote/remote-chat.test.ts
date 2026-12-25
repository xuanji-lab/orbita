import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor, RemoteReadResult } from "@shared/remote-sessions";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import type { ReadOthersCard } from "@shared/agent-ipc";
import { linkedRefOf } from "./linked-sessions.ts";
import {
  authorLabelOf,
  EMPTY_REMOTE_CHAT,
  mergeRemoteRead,
  offlineText,
  ownerTitleOf,
  remoteCapsuleOf,
  remoteChatTarget,
  remoteChoosable,
  remoteComposerState,
  remoteKindIcon,
  remoteOpenPlace,
  remoteReadingKey,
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
    deepStrictEqual(remoteComposerState({ ...running, failure: { failure: "offline", detail: "" } }, true), { kind: "read-only", turn: null });
  });
});

describe("打开在哪：我的在主对话区，别人的开在右栏（每一种会话）", () => {
  const mirror = (over: Partial<RemoteChatMirror>): RemoteChatMirror => ({ linkId: "l", owner: "Sam Lee", mine: false, readable: true, ownerOnline: true, syncedAt: 0, ...over });
  it("我在互联电脑上的、新开的、我另一台电脑共享来的副本 → 主对话区", () => {
    strictEqual(remoteOpenPlace({}), "main");
    strictEqual(remoteOpenPlace({ mirror: mirror({ mine: true }) }), "main");
  });
  it("队友的、未署名的、队友共享来的副本（含主人名册里查不到的）、已被移出名单的人的 → 右栏", () => {
    strictEqual(remoteOpenPlace({ notMine: { kind: "person", name: "Sam Lee" } }), "panel");
    strictEqual(remoteOpenPlace({ notMine: { kind: "unsigned" } }), "panel");
    strictEqual(remoteOpenPlace({ mirror: mirror({}) }), "panel");
    strictEqual(remoteOpenPlace({ mirror: mirror({ owner: null }) }), "panel");
  });
  it("从快照拼出来的目标走同一条判断：署名是我 → 主对话区；别人 / 未署名 / 我没起名 → 右栏", () => {
    const workspace = { id: "ws-1", host: "gpubox", dir: "/srv/a", name: "生成模型", me: ME.id, connection: { status: "online" as const, syncedAt: 0 }, sessions: [], notes: { items: [], people: [], seen: {} } } as never;
    const session = (author: RemoteAuthor | null) => ({ host: "gpubox", dir: "/srv/a", id: "s-1", title: "t", author, state: "idle" as const, lastActiveAt: 0 });
    strictEqual(remoteOpenPlace(remoteChatTarget(workspace, false, session(ME))), "main");
    strictEqual(remoteOpenPlace(remoteChatTarget(workspace, false, session(SAM))), "panel");
    strictEqual(remoteOpenPlace(remoteChatTarget(workspace, false, session(null))), "panel");
    strictEqual(remoteOpenPlace(remoteChatTarget(workspace, false, null)), "main");
  });
  it("已被移出名单的队友的会话（署名还在，名册里没有他）→ 右栏；我没起名时连我署名的也不算我的", () => {
    const removed = { id: "ws-1", host: "gpubox", dir: "/srv/a", name: "生成模型", me: ME.id, connection: { status: "online" as const, syncedAt: 0 }, sessions: [], notes: { items: [], people: [{ id: ME.id, name: ME.name }], seen: {} } } as never;
    const unnamed = { id: "ws-1", host: "gpubox", dir: "/srv/a", name: "生成模型", me: null, connection: { status: "online" as const, syncedAt: 0 }, sessions: [], notes: { items: [], people: [], seen: {} } } as never;
    const session = (author: RemoteAuthor | null) => ({ host: "gpubox", dir: "/srv/a", id: "s-1", title: "t", author, state: "idle" as const, lastActiveAt: 0 });
    strictEqual(remoteOpenPlace(remoteChatTarget(removed, false, session(SAM))), "panel");
    strictEqual(remoteOpenPlace(remoteChatTarget(unnamed, false, session(ME))), "panel");
  });
  it("右栏标签键：同一条同一个键；换台电脑、换个目录、换份副本都不同，且不像本机会话 id", () => {
    const one = { host: "gpubox", dir: "/srv/a", sessionId: "s-1" };
    strictEqual(remoteReadingKey(one), remoteReadingKey({ ...one }));
    strictEqual(remoteReadingKey(one).startsWith("remote:"), true);
    const keys = new Set([
      remoteReadingKey(one),
      remoteReadingKey({ ...one, host: "gpubox2" }),
      remoteReadingKey({ ...one, dir: "/srv/b" }),
      remoteReadingKey({ ...one, mirror: mirror({}) }),
    ]);
    strictEqual(keys.size, 4);
  });
});

describe("会话标题行：只有标题，没有会话 id；在哪、谁的进悬停说明（中英两份的原样）", () => {
  const base = { title: "推第 3 节", isNew: false, sessionId: "7d1e0c4a-1111-4222-8333-444455556666", workspaceName: "生成模型", host: "gpubox", dir: "/home/shared/gen" };
  it("我的：只有标题；说明写工作区 · 互联电脑 · 目录", () => {
    deepStrictEqual(remoteCapsuleOf(base, zh), { title: "推第 3 节", tip: "生成模型 · gpubox · /home/shared/gen" });
  });
  it("新开的：标题是「新会话」", () => {
    deepStrictEqual(remoteCapsuleOf({ ...base, title: "" }, zh), { title: "新会话", tip: "生成模型 · gpubox · /home/shared/gen" });
    strictEqual(remoteCapsuleOf({ ...base, title: "" }, en).title, "New session");
  });
  it("队友的：同样只有标题与说明，不出会话 id", () => {
    deepStrictEqual(Object.keys(remoteCapsuleOf({ ...base, notMine: { kind: "person", name: "Sam Lee" } }, zh)).sort(), ["tip", "title"]);
  });
  it("别人的：说明末尾加是谁的（标题本身不加）；未署名、副本同理", () => {
    const sams = remoteCapsuleOf({ ...base, notMine: { kind: "person", name: "Sam Lee" } }, zh);
    strictEqual(sams.title, "推第 3 节");
    strictEqual(sams.tip, "生成模型 · gpubox · /home/shared/gen · Sam Lee 的会话");
    strictEqual(remoteCapsuleOf({ ...base, notMine: { kind: "person", name: "Sam Lee" } }, en).tip, "生成模型 · gpubox · /home/shared/gen · Sam Lee's session");
    strictEqual(remoteCapsuleOf({ ...base, notMine: { kind: "unsigned" } }, zh).tip, "生成模型 · gpubox · /home/shared/gen · 未署名的会话");
    strictEqual(remoteCapsuleOf({ ...base, notMine: { kind: "unsigned" } }, en).tip, "生成模型 · gpubox · /home/shared/gen · Unsigned session");
    const copy = { linkId: "l", owner: "jordan", mine: false, readable: true, ownerOnline: false, syncedAt: 0 };
    strictEqual(remoteCapsuleOf({ ...base, mirror: copy }, zh).tip, "生成模型 · gpubox · /home/shared/gen · jordan 的会话");
    strictEqual(remoteCapsuleOf({ ...base, mirror: { ...copy, mine: true } }, zh).tip, "生成模型 · gpubox · /home/shared/gen");
  });
});

describe("authorLabelOf", () => {
  it("我不标、没署名不标，别人只写名字（没有设备、主机、IP、邮箱）", () => {
    strictEqual(authorLabelOf(ME, ME.id), null);
    strictEqual(authorLabelOf(null, ME.id), null);
    strictEqual(authorLabelOf(SAM, ME.id), "Sam Lee");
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

describe("队友共享来的聊天：读法与队友的智能体任务完全一样，只多一枚图标", () => {
  const workspace = { id: "ws-1", host: "gpubox", dir: "/srv/a", name: "生成模型", me: ME.id, connection: { status: "online" as const, syncedAt: 0 }, sessions: [], notes: { items: [], people: [], seen: {} } } as never;
  const copy = (chat: boolean, author: RemoteAuthor = SAM) => ({
    host: "gpubox",
    dir: "/srv/a",
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    title: "DDPM 和 score matching",
    author,
    state: "idle" as const,
    lastActiveAt: 0,
    origin: { kind: "mirror" as const, linkId: "lk-0123456789abcdef", syncedAt: 0, ownerOnline: true, readable: true, ...(chat ? { chat: true as const } : {}) },
  });

  it("只读、开在右栏、不出模型选择、输入框只读；拖进输入框的引用与任务的同形", () => {
    const chat = remoteChatTarget(workspace, false, copy(true));
    const task = remoteChatTarget(workspace, false, copy(false));
    strictEqual(chat.mirror?.chat, true);
    strictEqual(task.mirror?.chat, undefined);
    deepStrictEqual({ ...chat, mirror: { ...chat.mirror, chat: undefined } }, { ...task, mirror: { ...task.mirror, chat: undefined } });
    strictEqual(remoteChoosable(chat), false);
    strictEqual(remoteOpenPlace(chat), "panel");
    strictEqual(remoteComposerState(mergeRemoteRead(EMPTY_REMOTE_CHAT, ok({ reset: true })), true).kind, "read-only");
    deepStrictEqual(linkedRefOf(workspace, copy(true)), linkedRefOf(workspace, copy(false)));
  });

  it("图标：聊天画一枚，任务、Claude Code 会话不画；我另一台电脑共享来的聊天也画", () => {
    strictEqual(remoteKindIcon(remoteChatTarget(workspace, false, copy(true))), "message-circle");
    strictEqual(remoteKindIcon(remoteChatTarget(workspace, false, copy(false))), undefined);
    strictEqual(remoteKindIcon(remoteChatTarget(workspace, false, { ...copy(false), origin: undefined })), undefined);
    const mine = remoteChatTarget(workspace, false, copy(true, ME));
    strictEqual(mine.mirror?.mine, true);
    strictEqual(remoteKindIcon(mine), "message-circle");
  });
});
