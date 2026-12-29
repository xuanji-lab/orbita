/** 共享着的会话里的引用开到哪一步（task-ref / quote 的 share）、会话记着的 openedRefs、上传侧与输入框共用的判定、产出清单的解析 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MIRROR_FILE_MAX_BYTES,
  MIRROR_FILES_MAX,
  isReferableSession,
  openableOnSend,
  parseMirrorFilesIndex,
  referenceVerdict,
  referredByLink,
  sessionLinkKey,
} from "./cloud-mirror.ts";
import { isRemoteOutputDownloadArgs, isRemoteOutputDownloadIdArgs, isRemoteOutputRef, remoteOutputKindOf } from "./remote-outputs.ts";
import { mergeOpenedRefs, OPENED_REFS_MAX, parseSessionMeta, type SessionMeta } from "./session.ts";
import { collapseTaskTags, expandTaskTokens, taskRefToken, type LinkedSessionRef } from "./task-ref.ts";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
const D = "dddddddd-4444-4444-8444-444444444444";
const WS1 = "0a0a0a0a-0000-4000-8000-000000000001";
const WS2 = "0b0b0b0b-0000-4000-8000-000000000002";
const WS3 = "0c0c0c0c-0000-4000-8000-000000000003";
const L1 = "lk-0000000000000001";
const L3 = "lk-0000000000000003";

function meta(id: string, workspaceId: string | null, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `t-${id.slice(0, 4)}`,
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    ...patch,
  };
}

describe("引用标签的 share", () => {
  test("展开时按 shareOf 写 share，折回时原样读回；不给 shareOf 时标签与以前一字不差", () => {
    const text = `看 ${taskRefToken(A)} 和 ${taskRefToken(B)}`;
    const tasks = [
      { id: A, title: "甲" },
      { id: B, title: "乙" },
    ];
    const plain = expandTaskTokens(text, tasks);
    assert.equal(plain.includes("share="), false);
    assert.equal(plain, `看 <referenced_task id="${A}" title="甲" /> 和 <referenced_task id="${B}" title="乙" />`);
    const scoped = expandTaskTokens(text, tasks, [], (target) => (target.kind === "task" && target.id === A ? "open" : "name"));
    assert.ok(scoped.includes(`id="${A}" title="甲" share="open" />`));
    assert.ok(scoped.includes(`id="${B}" title="乙" share="name" />`));
    const back = collapseTaskTags(scoped);
    assert.equal(back.text, text);
    assert.deepEqual(
      back.tasks.map((task) => [task.id, task.share]),
      [
        [A, "open"],
        [B, "name"],
      ],
    );
  });

  test("同伴会话的标签同样带 share；不认识的 share 值当没写", () => {
    const linked: LinkedSessionRef = { ref: "cloud:labbox/ws-0123456789ab/sid", title: "他的", owner: "Sam Lee", mine: false };
    const tag = expandTaskTokens("[会话 x]", [], [linked], () => "elsewhere");
    assert.equal(tag, "[会话 x]", "token 对不上时不动");
    const back = collapseTaskTags(`<referenced_session ref="${linked.ref}" owner="Sam Lee" title="他的" share="elsewhere" />`);
    assert.equal(back.linked[0]?.share, "elsewhere");
    const odd = collapseTaskTags(`<referenced_task id="${A}" title="甲" share="everyone" />`);
    assert.equal(odd.tasks[0]?.share, undefined);
  });
});

describe("会话 meta 的 openedRefs", () => {
  test("解析：只留合法的小写 UUID、去重、封顶；空的当缺席", () => {
    const raw = { ...meta(A, null), openedRefs: [B, B, "nope", 3, C.toUpperCase(), C] };
    assert.deepEqual(parseSessionMeta(raw)?.openedRefs, [B, C]);
    assert.equal(parseSessionMeta({ ...meta(A, null), openedRefs: ["x"] })?.openedRefs, undefined);
    const many = Array.from({ length: OPENED_REFS_MAX + 10 }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
    assert.equal(parseSessionMeta({ ...meta(A, null), openedRefs: many })?.openedRefs?.length, OPENED_REFS_MAX);
  });

  test("合并：只增不减；没有新的回 null；不合法的不收", () => {
    assert.deepEqual(mergeOpenedRefs(undefined, [B]), [B]);
    assert.deepEqual(mergeOpenedRefs([B], [C, B]), [B, C]);
    assert.equal(mergeOpenedRefs([B], [B]), null);
    assert.equal(mergeOpenedRefs([B], ["bad"]), null);
    const full = Array.from({ length: OPENED_REFS_MAX }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
    assert.equal(mergeOpenedRefs(full, [D]), null, "满了不再记");
  });
});

describe("被引用而开给同伴（referredByLink / isReferableSession）", () => {
  const links = [{ localWorkspaceId: WS1, linkId: L1, computerId: "c-test", cloudWorkspaceId: "cw-L1", pendingUnlink: false }];

  test("上传着的会话以 open 引用的、不在共享着的工作区里的根会话 → 随它那条关联上传", () => {
    const metas = [meta(A, WS1, { openedRefs: [B, C, D] }), meta(B, WS2), meta(C, null), meta(D, WS1)];
    const out = referredByLink(metas, links);
    assert.deepEqual([...(out.get(WS1) ?? [])].sort(), [B, C], "D 在共享着的工作区里：本来就在，不经引用");
  });

  test("引用者自己不上传（留在本地 / 不在共享着的工作区 / 关联在停止共享）→ 什么都不开", () => {
    assert.equal(referredByLink([meta(A, WS1, { openedRefs: [B], keepLocal: true }), meta(B, WS2)], links).size, 0);
    assert.equal(referredByLink([meta(A, WS2, { openedRefs: [B] }), meta(B, WS3)], links).size, 0);
    assert.equal(referredByLink([meta(A, WS1, { openedRefs: [B] }), meta(B, WS2)], [{ localWorkspaceId: WS1, linkId: L1, computerId: "c-test", cloudWorkspaceId: "cw-L1", pendingUnlink: true }]).size, 0);
  });

  test("聊天作为引用者：放进这条关联的（sharedTo 对得上）才算在上传；作为被引用的：没放进任何关联的照开，收回过的不开", () => {
    const sharedChat = meta(A, null, { kind: "chat", sharedTo: { workspaceId: WS1, linkId: L1 }, openedRefs: [B, C] });
    const metas = [sharedChat, meta(B, null, { kind: "chat" }), meta(C, null, { kind: "chat", keepLocal: true })];
    assert.deepEqual([...(referredByLink(metas, links).get(WS1) ?? [])], [B]);
    const stale = { ...sharedChat, sharedTo: { workspaceId: WS1, linkId: "lk-00000000000000ff" } };
    assert.equal(referredByLink([stale, ...metas.slice(1)], links).size, 0);
  });

  test("被引用的留在本地、是子会话、被删了 → 不开", () => {
    const metas = [meta(A, WS1, { openedRefs: [B, C, D] }), meta(B, WS2, { keepLocal: true }), meta(C, WS2, { parentId: A }), meta("eeeeeeee-5555-4555-8555-555555555555", null)];
    assert.equal(referredByLink(metas, links).size, 0);
    assert.equal(isReferableSession(meta(B, WS2), links), true);
    assert.equal(isReferableSession(meta(B, WS1), links), false);
  });
});

describe("输入框里引用胶囊的判定（referenceVerdict）", () => {
  const links = [
    { localWorkspaceId: WS1, linkId: L1, cloudWorkspaceId: "cw-L1", computerId: "gpubox", pendingUnlink: false },
    { localWorkspaceId: WS3, linkId: L3, cloudWorkspaceId: "cw-L3", computerId: "labbox", pendingUnlink: false },
  ];
  const verdict = (target: SessionMeta, metas: SessionMeta[] = [target], linkList = links): string =>
    referenceVerdict({ target, computerId: "gpubox", links: linkList, metas });

  test("没共享的工作区里 / 没有工作区 → opens；同一台上共享着的 → already；另一台 → elsewhere", () => {
    assert.equal(verdict(meta(B, WS2)), "opens");
    assert.equal(verdict(meta(B, null)), "opens");
    assert.equal(verdict(meta(B, WS1)), "already");
    assert.equal(verdict(meta(B, WS3)), "elsewhere");
  });

  test("留在本地 → kept-local；另一台上的留在本地仍说 elsewhere；子会话 / 停止共享中 → unavailable", () => {
    assert.equal(verdict(meta(B, WS2, { keepLocal: true })), "kept-local");
    assert.equal(verdict(meta(B, WS3, { keepLocal: true })), "elsewhere");
    assert.equal(verdict(meta(B, WS2, { parentId: A })), "unavailable");
    assert.equal(verdict(meta(B, WS1), [meta(B, WS1)], [{ localWorkspaceId: WS1, linkId: L1, cloudWorkspaceId: "cw-L1", computerId: "gpubox", pendingUnlink: true }]), "unavailable");
  });

  test("聊天：从没放进共享工作区的 → opens；用户收回过的（keepLocal）→ kept-local；放进同一台 → already、另一台 → elsewhere；放进去的关联已经换过 → 当没放进去", () => {
    const chat = (patch: Partial<SessionMeta> = {}): SessionMeta => meta(B, null, { kind: "chat", ...patch });
    assert.equal(verdict(chat()), "opens");
    assert.equal(verdict(chat({ keepLocal: true })), "kept-local");
    assert.equal(verdict(chat({ sharedTo: { workspaceId: WS1, linkId: L1 } })), "already");
    assert.equal(verdict(chat({ sharedTo: { workspaceId: WS3, linkId: L3 } })), "elsewhere");
    assert.equal(verdict(chat({ sharedTo: { workspaceId: WS1, linkId: "lk-00000000000000ff" } })), "opens");
    assert.equal(verdict(chat({ parentId: A })), "unavailable");
  });

  test("已被另一条上传着的会话开过 → already", () => {
    const target = meta(B, WS2);
    assert.equal(verdict(target, [target, meta(A, WS1, { openedRefs: [B] })]), "already");
    assert.equal(verdict(target, [target, meta(A, WS3, { openedRefs: [B] })]), "opens", "开在另一台上的不算这台");
  });
});

describe("发送时主进程再判一次开给同伴的会话（openableOnSend）", () => {
  const links = [
    { localWorkspaceId: WS1, linkId: L1, cloudWorkspaceId: "cw-L1", computerId: "gpubox", pendingUnlink: false },
    { localWorkspaceId: WS3, linkId: L3, cloudWorkspaceId: "cw-L3", computerId: "labbox", pendingUnlink: false },
  ];
  const E = "eeeeeeee-5555-4555-8555-555555555555";
  const writing = meta(A, WS1);
  const metas = [writing, meta(B, WS2), meta(C, WS2, { keepLocal: true }), meta(D, WS3), meta(E, WS2, { parentId: B })];

  test("opens 的记下，kept-local 的记下并改回不留在本地；另一台、子会话、不认识的、写的会话本身丢掉", () => {
    const out = openableOnSend({ writing, ids: [B, C, D, E, A, B, "ffffffff-6666-4666-8666-666666666666"], links, metas });
    assert.deepEqual(out, { open: [B, C], unkeep: [C] });
  });

  test("写的会话此刻不上传（留在本地 / 不在共享着的工作区 / 子会话 / 关联在停止共享 / 没有 meta）→ 什么都不开", () => {
    const ids = [B, C];
    assert.deepEqual(openableOnSend({ writing: meta(A, WS1, { keepLocal: true }), ids, links, metas }), { open: [], unkeep: [] });
    assert.deepEqual(openableOnSend({ writing: meta(A, WS2), ids, links, metas }), { open: [], unkeep: [] });
    assert.deepEqual(openableOnSend({ writing: meta(A, WS1, { parentId: D }), ids, links, metas }), { open: [], unkeep: [] });
    assert.deepEqual(openableOnSend({ writing, ids, links: [{ localWorkspaceId: WS1, linkId: L1, cloudWorkspaceId: "cw-L1", computerId: "gpubox", pendingUnlink: true }], metas }), { open: [], unkeep: [] });
    assert.deepEqual(openableOnSend({ writing: null, ids, links, metas }), { open: [], unkeep: [] });
    const single = [{ localWorkspaceId: sessionLinkKey(A), linkId: "lk-00000000000000ee", cloudWorkspaceId: "cw-lk-00000000000000ee", computerId: "gpubox", pendingUnlink: false }];
    assert.deepEqual(openableOnSend({ writing: meta(A, WS2), ids, links: single, metas }).open, [B, C], "单独共享着的：开");
    assert.deepEqual(openableOnSend({ writing: meta(A, WS2, { keepLocal: true }), ids, links: single, metas }), { open: [], unkeep: [] }, "单独共享过、又设成留在本地：不开");
  });

  test("写的是放进共享工作区的聊天：放进去的那次关联还在才开；关联换过（linkId 对不上）或收回了 → 什么都不开", () => {
    const ids = [B, C];
    const chat = (patch: Partial<SessionMeta>): SessionMeta => meta(A, null, { kind: "chat", ...patch });
    assert.deepEqual(openableOnSend({ writing: chat({ sharedTo: { workspaceId: WS1, linkId: L1 } }), ids, links, metas }), { open: [B, C], unkeep: [C] });
    assert.deepEqual(openableOnSend({ writing: chat({ sharedTo: { workspaceId: WS1, linkId: "lk-00000000000000ff" } }), ids, links, metas }), { open: [], unkeep: [] });
    assert.deepEqual(openableOnSend({ writing: chat({ keepLocal: true }), ids, links, metas }), { open: [], unkeep: [] });
  });
});

describe("产出清单（parseMirrorFilesIndex）", () => {
  const good = { id: "0123456789abcdef", name: "a.pdf", kind: "pdf", size: 10, mtime: 5, sha256: "a".repeat(64), by: null };

  test("坏项丢掉不整份作废：名字里的目录分隔与控制字符拿掉、空名 / . / .. 当坏；同 id 只留第一项", () => {
    const index = parseMirrorFilesIndex({
      v: 1,
      files: [
        good,
        { ...good, name: "../../etc/passwd", id: "1123456789abcdef" },
        { ...good, name: "..", id: "2123456789abcdef" },
        { ...good, id: "BAD" },
        { ...good, kind: "exe", id: "3123456789abcdef" },
        { ...good, sha256: "nothex", id: "4123456789abcdef" },
        { ...good, size: MIRROR_FILE_MAX_BYTES + 1, id: "5123456789abcdef" },
        { ...good, size: MIRROR_FILE_MAX_BYTES + 1, sha256: null, id: "6123456789abcdef" },
        { ...good, name: "dup.pdf" },
      ],
    });
    assert.ok(index !== null);
    assert.deepEqual(
      index.files.map((entry) => [entry.id, entry.name]),
      [
        ["0123456789abcdef", "a.pdf"],
        ["1123456789abcdef", "....etcpasswd"],
        ["6123456789abcdef", "a.pdf"],
      ],
    );
    assert.equal(parseMirrorFilesIndex({ v: 2, files: [] }), null);
    assert.equal(parseMirrorFilesIndex(null), null);
  });

  test("至多 MIRROR_FILES_MAX 项", () => {
    const files = Array.from({ length: MIRROR_FILES_MAX + 5 }, (_, i) => ({ ...good, id: i.toString(16).padStart(16, "0") }));
    assert.equal(parseMirrorFilesIndex({ v: 1, files })?.files.length, MIRROR_FILES_MAX);
  });
});

describe("产出的 IPC 入参校验", () => {
  const ref = { host: "gpubox", dir: "/home/shared/x", sessionId: A };
  test("outputId 必须是 16 位小写十六进制；downloadId 必须是 UUID", () => {
    assert.equal(isRemoteOutputRef({ ...ref, outputId: "0123456789abcdef" }), true);
    assert.equal(isRemoteOutputRef({ ...ref, outputId: "../x" }), false);
    assert.equal(isRemoteOutputDownloadArgs({ ...ref, outputId: "0123456789abcdef", downloadId: B }), true);
    assert.equal(isRemoteOutputDownloadArgs({ ...ref, outputId: "0123456789abcdef", downloadId: "x" }), false);
    assert.equal(isRemoteOutputDownloadIdArgs({ downloadId: B }), true);
    assert.equal(isRemoteOutputDownloadIdArgs({ downloadId: "/etc/passwd" }), false);
  });
  test("类型按后缀，认不出的是 file", () => {
    assert.equal(remoteOutputKindOf("a.PDF"), "pdf");
    assert.equal(remoteOutputKindOf("deck.slides.json"), "slides");
    assert.equal(remoteOutputKindOf("x.npz"), "file");
    assert.equal(remoteOutputKindOf("Makefile"), "file");
  });
});
