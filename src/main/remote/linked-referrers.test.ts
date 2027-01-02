/** 互联电脑上的引用者按同步结果对账：列全了、一直没有它、过了宽限才不再因它而开；读不准的一次什么都不算 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { SessionMeta } from "../../shared/session.ts";
import { LinkedReferrerSweep } from "./linked-referrers.ts";
import { PROBE_MAX, type HostListing, type HostProbed, type HostUnlisted, type SessionPresence } from "./source.ts";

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

const NONE: HostUnlisted = { ids: [], more: false };

const listing = (sessions: string[], capped = false): HostListing[] => [
  { dir: "/srv/a", capped, sessions },
  { dir: "/srv/b", capped: false, sessions: [] },
];

describe("LinkedReferrerSweep", () => {
  test("列全了、过了宽限一直没有：只忘那一台上的那一条；还在的、别的台上的同 id 不动", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 10_000);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 10_000 + GRACE - 1);
    assert.deepEqual(forgotten, [], "还在宽限里");
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 10_000 + GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 10_000 + 5 * GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`], "忘过一次就不再忘");
  });

  test("只有一次没看到（刚起的会话还没落盘、一时读不出来），之后又列出来了：不忘，重新计时", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT, GONE]), unlisted: NONE, probed: null }], GRACE / 2);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], GRACE + 1);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 2 * GRACE + 1);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("读不准的同步什么都不忘，也打断计时：到了上限的工作区、一个工作区都没列出来", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT], true), unlisted: NONE, probed: null }], 2 * GRACE);
    await sweep.observe([{ hostId: "box", listing: [], unlisted: NONE, probed: null }], 3 * GRACE);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 4 * GRACE);
    assert.deepEqual(forgotten, [], "从打断之后重新计时");
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 5 * GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("助手说它在盘上、只是读不出（unlisted）：不算没有，打断计时；只回了一部分的那一次整台不算", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: { ids: [GONE], more: false }, probed: null }], 2 * GRACE);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: { ids: [], more: true }, probed: null }], 3 * GRACE);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 4 * GRACE);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 5 * GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("一个工作区到了上限：整台都不算列全（引用者在哪个工作区不知道）", async () => {
    const { sweep, forgotten } = rig();
    const capped: HostListing[] = [
      { dir: "/srv/a", capped: false, sessions: [KEPT] },
      { dir: "/srv/b", capped: true, sessions: [] },
    ];
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: NONE, probed: null }], 10 * GRACE);
    assert.deepEqual(forgotten, []);
  });

  test("没同步上的一轮（failed）：那台什么都不忘，计时从头来过；别的台照常", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }, { hostId: "other", listing: listing([]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "other", listing: listing([]), unlisted: NONE, probed: null }], 2 * GRACE, ["box"]);
    assert.deepEqual(forgotten, [`other/${GONE}`], "同一轮里同步上了的那台照常对账");
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 2 * GRACE + 1);
    assert.deepEqual(forgotten, [`other/${GONE}`], "box 从没同步上的那一轮之后重新计时");
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: null }], 3 * GRACE + 1);
    assert.deepEqual(forgotten, [`other/${GONE}`, `box/${GONE}`]);
  });

  test("没同步上的台（不在这一轮里）不算没有：只靠同步上了的那几次", async () => {
    const { sweep, forgotten } = rig();
    await sweep.observe([{ hostId: "other", listing: listing([GONE]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "other", listing: listing([GONE]), unlisted: NONE, probed: null }], 10 * GRACE);
    assert.deepEqual(forgotten, [], "box 一次都没同步上");
  });

  test("名单到了上限、unlisted 截断：逐条问的那一条答 gone，照样计时、过了宽限忘掉；答在、答读不出、没答都打断", async () => {
    const { sweep, forgotten } = rig();
    const capped = listing([KEPT], true);
    const more: HostUnlisted = { ids: [], more: true };
    const said = (answer: SessionPresence | null): HostProbed => new Map(answer === null ? [] : [[GONE, answer]]);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("gone") }], 0);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("present") }], GRACE);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("gone") }], GRACE + 1);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("unreadable") }], 2 * GRACE + 1);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("gone") }], 2 * GRACE + 2);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said(null) }], 3 * GRACE + 2);
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("gone") }], 3 * GRACE + 3);
    assert.deepEqual(forgotten, [], "every answer other than gone (and no answer on a capped listing) restarts the clock");
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("gone") }], 4 * GRACE + 2);
    assert.deepEqual(forgotten, [], "still inside the grace");
    await sweep.observe([{ hostId: "box", listing: capped, unlisted: more, probed: said("gone") }], 4 * GRACE + 3);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("答 gone 却在名单里（或 unlisted 里）：不算没有；一个工作区都没列出来的一次答 gone 也不算", async () => {
    const { sweep, forgotten } = rig();
    const gone: HostProbed = new Map([[GONE, "gone"]]);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT, GONE], true), unlisted: NONE, probed: gone }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT], true), unlisted: { ids: [GONE], more: true }, probed: gone }], 2 * GRACE);
    await sweep.observe([{ hostId: "box", listing: [], unlisted: NONE, probed: gone }], 3 * GRACE);
    await sweep.observe([{ hostId: "box", listing: [], unlisted: NONE, probed: gone }], 5 * GRACE);
    assert.deepEqual(forgotten, []);
  });

  test("列全了时老助手的口径不变；答了 present 就算列全了也不忘（盘上有，只是这次没列出来）", async () => {
    const { sweep, forgotten } = rig();
    const present: HostProbed = new Map([[GONE, "present"]]);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: present }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: present }], 5 * GRACE);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: new Map() }], 6 * GRACE);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT]), unlisted: NONE, probed: new Map() }], 7 * GRACE);
    assert.deepEqual(forgotten, [`box/${GONE}`], "an id the helper did not answer falls back to the complete listing");
  });

  test("答 gone 期间有一轮没同步上：那台从头计时", async () => {
    const { sweep, forgotten } = rig();
    const gone: HostProbed = new Map([[GONE, "gone"]]);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT], true), unlisted: NONE, probed: gone }], 0);
    await sweep.observe([], GRACE / 2, ["box"]);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT], true), unlisted: NONE, probed: gone }], GRACE + 1);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([KEPT], true), unlisted: NONE, probed: gone }], 2 * GRACE + 1);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });

  test("waitingOn：按电脑分好、排好，每台至多 PROBE_MAX 条；电脑 id 里带斜杠也分得对", async () => {
    const many = Array.from({ length: PROBE_MAX + 5 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    const sweep = new LinkedReferrerSweep({
      metas: async () => [meta("local-a", [`box/${KEPT}`, `box/${GONE}`, `team/one/${GONE}`]), meta("local-b", many.map((id) => `big/${id}`))],
      forget: async () => undefined,
    });
    const asked = await sweep.waitingOn();
    assert.deepEqual(asked.get("box"), [GONE, KEPT]);
    assert.deepEqual(asked.get("team/one"), [GONE]);
    assert.equal(asked.get("big")?.length, PROBE_MAX);
    assert.deepEqual(asked.get("big"), many.slice(0, PROBE_MAX));
  });

  test("缺省宽限是 10 分钟", async () => {
    const forgotten: string[] = [];
    const sweep = new LinkedReferrerSweep({ metas: async () => [meta("local-a", [`box/${GONE}`])], forget: async (referrer) => void forgotten.push(referrer) });
    await sweep.observe([{ hostId: "box", listing: listing([]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([]), unlisted: NONE, probed: null }], 10 * 60_000 - 1);
    assert.deepEqual(forgotten, []);
    await sweep.observe([{ hostId: "box", listing: listing([]), unlisted: NONE, probed: null }], 10 * 60_000);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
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
    await sweep.observe([{ hostId: "box", listing: listing([]), unlisted: NONE, probed: null }], 0);
    await sweep.observe([{ hostId: "box", listing: listing([]), unlisted: NONE, probed: null }], GRACE);
    assert.deepEqual(forgotten, []);
    fail = false;
    await sweep.observe([{ hostId: "box", listing: listing([]), unlisted: NONE, probed: null }], GRACE + 1);
    assert.deepEqual(forgotten, [`box/${GONE}`]);
  });
});
