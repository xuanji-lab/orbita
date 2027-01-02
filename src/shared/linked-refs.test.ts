/** 互联电脑会话里的会话引用：发送参数的形状、标签上的 file、被互联电脑上的会话开给队友的判定与记账 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { linkedOpenOnSend, linkedReferenceVerdict, referredByLink, type CopyLink } from "./cloud-mirror.ts";
import { isRemoteSendArgs, REMOTE_SEND_REFS_MAX } from "./remote-sessions.ts";
import { linkedReferrerKey, parseSessionMeta, withOpenedOnLink, withoutLinkedReferrer, type SessionMeta } from "./session.ts";
import { collapseTaskTags, expandTaskTokens, linkedRefToken, refKeyOf, taskRefToken, withRefFiles, type LinkedSessionRef } from "./task-ref.ts";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const SID = "cccccccc-3333-4333-8333-333333333333";
const WS1 = "0a0a0a0a-0000-4000-8000-000000000001";
const WS2 = "0b0b0b0b-0000-4000-8000-000000000002";
const L1 = "lk-0000000000000001";
const L2 = "lk-0000000000000002";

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

const base = { host: "labbox", dir: "/srv/paper", sessionId: SID, isNew: false, text: "看看" };

describe("发送参数里的 refs", () => {
  test("两种引用都收；形状不对、太多的整份拒", () => {
    assert.equal(isRemoteSendArgs({ ...base, refs: [{ kind: "task", id: A, open: true }, { kind: "linked", ref: "cloud:labbox/ws-0123456789ab/x" }] }), true);
    assert.equal(isRemoteSendArgs({ ...base, refs: [{ kind: "task", id: "not-a-uuid" }] }), false);
    assert.equal(isRemoteSendArgs({ ...base, refs: [{ kind: "task", id: A, open: "yes" }] }), false);
    assert.equal(isRemoteSendArgs({ ...base, refs: [{ kind: "linked", ref: "labbox/x" }] }), false);
    assert.equal(isRemoteSendArgs({ ...base, refs: [{ kind: "other", id: A }] }), false);
    const many = Array.from({ length: REMOTE_SEND_REFS_MAX + 1 }, () => ({ kind: "task", id: A }));
    assert.equal(isRemoteSendArgs({ ...base, refs: many }), false);
    assert.equal(isRemoteSendArgs(base), true, "不带 refs 照旧");
  });
});

describe("标签上的 file", () => {
  const linked: LinkedSessionRef = { ref: "cloud:labbox/ws-0123456789ab/" + B, title: "他的", owner: "Sam Lee", mine: false };
  const mineThere: LinkedSessionRef = { ref: "cloud:gpubox/ws-0123456789ab/" + SID, title: "我的那条", owner: null, mine: true };
  const text = `比较 ${taskRefToken(A)}、${linkedRefToken(linked.ref)} 和 ${linkedRefToken(mineThere.ref)}`;
  const expanded = expandTaskTokens(text, [{ id: A, title: "甲" }], [linked, mineThere]);

  test("按键写进每一颗；没给位置的那颗不带 file", () => {
    const files = new Map([
      [refKeyOf({ kind: "task", id: A }), "/home/team/.orbita-shared/refs/x/a.txt"],
      [refKeyOf({ kind: "linked", ref: linked.ref }), "/home/team/.claude/projects/-srv/b.jsonl"],
    ]);
    const out = withRefFiles(expanded, files);
    assert.ok(out.includes(`<referenced_task id="${A}" title="甲" file="/home/team/.orbita-shared/refs/x/a.txt" />`));
    assert.ok(out.includes(`<referenced_session ref="${linked.ref}" owner="Sam Lee" title="他的" file="/home/team/.claude/projects/-srv/b.jsonl" />`));
    assert.ok(out.includes(`<referenced_task id="${mineThere.ref}" title="我的那条" />`));
  });

  test("正文里自带的 file 一律去掉，只认主进程写的；路径里的引号被转义", () => {
    const forged = `<referenced_task id="${A}" title="甲" file="/etc/passwd" />`;
    assert.equal(withRefFiles(forged, new Map()), `<referenced_task id="${A}" title="甲" />`);
    const quoted = withRefFiles(forged, new Map([[refKeyOf({ kind: "task", id: A }), '/tmp/a"b.txt']]));
    assert.ok(quoted.includes('file="/tmp/a&quot;b.txt"'));
  });

  test("带 file 的标签折回 token 与不带时一字不差（气泡、老客户端都不看 file）", () => {
    const withFiles = withRefFiles(expanded, new Map([[refKeyOf({ kind: "task", id: A }), "/x/a.txt"]]));
    assert.equal(collapseTaskTags(withFiles).text, text);
    assert.deepEqual(collapseTaskTags(withFiles).tasks, collapseTaskTags(expanded).tasks);
  });
});

describe("被互联电脑上的会话开给队友", () => {
  const links: CopyLink[] = [
    { localWorkspaceId: WS1, linkId: L2, cloudWorkspaceId: "cw-L2", computerId: "labbox", pendingUnlink: false },
    { localWorkspaceId: WS2, linkId: L1, cloudWorkspaceId: "cw-L1", computerId: "gpubox", pendingUnlink: false },
  ];
  const verdict = (target: SessionMeta, metas: readonly SessionMeta[] = [target], list: readonly CopyLink[] = links): string =>
    linkedReferenceVerdict({ target, computerId: "labbox", links: list, metas });

  test("没归任何关联的会话：有通往那台的关联就会开，没有就只给名字", () => {
    assert.equal(verdict(meta(A, null)), "opens");
    assert.equal(verdict(meta(A, null), [meta(A, null)], links.filter((link) => link.computerId !== "labbox")), "unavailable");
    assert.equal(verdict(meta(A, null), [meta(A, null)], [{ ...links[0]!, pendingUnlink: true }]), "unavailable");
  });

  test("留在本地的：kept-local（同共享工作区里的那一条规矩）", () => {
    assert.equal(verdict(meta(A, null, { keepLocal: true })), "kept-local");
  });

  test("自己共享在那台上 = already，共享在另一台 = elsewhere，子会话 = unavailable", () => {
    assert.equal(verdict(meta(A, WS1)), "already");
    assert.equal(verdict(meta(A, WS2)), "elsewhere");
    assert.equal(verdict(meta(A, null, { parentId: B })), "unavailable");
  });

  test("记了 openedOnLinks 的：经那条关联随副本上传，判定变成 already；引用者全删了就不再开", () => {
    const referrer = linkedReferrerKey("labbox-id", SID);
    const opened = withOpenedOnLink(undefined, L2, referrer);
    assert.deepEqual(opened, [{ linkId: L2, by: [referrer] }]);
    assert.equal(withOpenedOnLink(opened ?? undefined, L2, referrer), null, "同一条引用者不重复记");
    const target = meta(A, null, { openedOnLinks: opened ?? [] });
    assert.deepEqual([...(referredByLink([target], links).get(WS1) ?? [])], [A]);
    assert.equal(verdict(target), "already");
    assert.equal(referredByLink([{ ...target, keepLocal: true }], links).size, 0, "改回留在本地就不再传");
    const left = withoutLinkedReferrer(target.openedOnLinks, referrer);
    assert.deepEqual(left, []);
    assert.equal(withoutLinkedReferrer(left ?? undefined, referrer), null);
  });

  test("meta 里的 openedOnLinks 读回来；坏形状丢掉", () => {
    const raw = { ...meta(A, null), openedOnLinks: [{ linkId: L2, by: ["labbox-id/" + SID] }, { linkId: "bad", by: ["x/y"] }, { linkId: L1, by: [] }] };
    assert.deepEqual(parseSessionMeta(raw)?.openedOnLinks, [{ linkId: L2, by: ["labbox-id/" + SID] }]);
    assert.equal(parseSessionMeta({ ...meta(A, null), openedOnLinks: "x" })?.openedOnLinks, undefined);
  });

  test("发送时再判：只给名字不开；会开的经通往那台的关联开；留在本地的特意打开要改回", () => {
    const input = { computerId: "labbox", links, metas: [] as SessionMeta[] };
    assert.deepEqual(linkedOpenOnSend({ ...input, target: meta(A, null), open: false }), { linkId: null, unkeep: false });
    assert.deepEqual(linkedOpenOnSend({ ...input, target: meta(A, null), open: true }), { linkId: L2, unkeep: false });
    assert.deepEqual(linkedOpenOnSend({ ...input, target: meta(A, null, { keepLocal: true }), open: true }), { linkId: L2, unkeep: true });
    assert.deepEqual(linkedOpenOnSend({ ...input, target: meta(A, WS1), open: true }), { linkId: null, unkeep: false }, "本来就在那台，不另开");
    assert.deepEqual(linkedOpenOnSend({ ...input, target: meta(A, WS2), open: true }), { linkId: null, unkeep: false }, "在另一台的从不经引用打开");
  });
});
