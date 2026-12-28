/** 互联电脑上的引用者按同步结果对账：列全了、一直没有它、过了宽限才不再因它而开；读不准的一次什么都不算 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SessionMeta } from "../../shared/session.ts";
import { LinkedReferrerSweep } from "./linked-referrers.ts";
import type { HostListing } from "./source.ts";

const GONE = "11111111-1111-4111-8111-111111111111";
const KEPT = "22222222-2222-4222-8222-222222222222";
const LINK = "lk-0123456789abcdef";
const GRACE = 1000;

function meta(id: string, by: string[]): SessionMeta {
  return {
    id,
    title: "t",
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    openedOnLinks: [{ linkId: LINK, by }],
  };
}

function rig(): { sweep: LinkedReferrerSweep; forgotten: string[] } {
  const forgotten: string[] = [];
  const metas = [meta("local-a", [`box/${GONE}`, `other/${GONE}`]), meta("local-b", [`box/${KEPT}`])];
  const sweep = new LinkedReferrerSweep({
    metas: async () => metas,
    forget: async (referrer) => {
      forgotten.push(referrer);
      for (const entry of metas) {
        const links = entry.openedOnLinks ?? [];
        entry.openedOnLinks = links.map((link) => ({ ...link, by: link.by.filter((key) => key !== referrer) })).filter((link) => link.by.length > 0);
      }
    },
    graceMs: GRACE,
  });
  return { sweep, forgotten };
}

const listing = (sessions: string[], capped = false): HostListing[] => [
  { dir: "/srv/a", capped, sessions },
  { dir: "/srv/b", capped: false, sessions: [] },
];

describe("LinkedReferrerSweep", () => {
  test("列全了、过了宽限一直没有：只忘那一台上的那一条；还在的、别的台上的同 id 不动", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 10_000);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 10_000 + GRACE - 1);
    assert.deepEqual(forgotten, [], "还在宽限里");
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 10_000 + GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 10_000 + 5 * GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`], "忘过一次就不再忘");
  });

  test("只有一次没看到（刚起的会话还没落盘、一时读不出来），之后又列出来了：不忘，重新计时", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT, GONE]) }], GRACE / 2);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], GRACE + 1);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 2 * GRACE + 1);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("读不准的同步什么都不忘，也打断计时：到了上限的工作区、一个工作区都没列出来", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT], true) }], 2 * GRACE);
    await sweep.observe([{ hostId: "box", listing: [] }], 3 * GRACE);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 4 * GRACE);
    assert.deepEqual(forgotten, [], "从打断之后重新计时");
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]) }], 5 * GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("没同步上的台（不在这一轮里）不算没有：只靠同步上了的那几次", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "other", listing: listing([GONE]) }], 0);
    await sweep.observe([{ hostId: "other", listing: listing([GONE]) }], 10 * GRACE);
    assert.deepEqual(forgotten, [], "box 一次都没同步上");
  });

  test("忘的时候出错：下一轮再试", async () => {
    let fail = true;
    const forgotten: string[] = [];
    const sweep = new LinkedReferrerSweep({
      metas: async () => [meta("local-a", [`box/${GONE}`])],
      forget: async (referrer) => {
        if (fail) throw new Error("EACCES");
        forgotten.push(referrer);
      },
      graceMs: GRACE,
    });
    await sweep.observe([{ hostId: "box", listing: listing([]) }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([]) }], GRACE);
    assert.deepEqual(forgotten, []);
    fail = false;
    await sweep.observe([{ hostId: "box", listing: listing([]) }], GRACE + 1);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });
});
