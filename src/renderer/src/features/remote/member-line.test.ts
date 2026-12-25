import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { CloudLineReport } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { MEMBER_LINE_STALE_MS, memberLineRow } from "./member-line.ts";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const line = (patch: Partial<CloudLineReport>): CloudLineReport => ({ kind: "direct", medianMs: 40, lost: 0, at: NOW - 60_000, ...patch });

describe("成员行上的线路", () => {
  it("没报过：null，什么都不画", () => {
    strictEqual(memberLineRow(undefined, NOW, zh.cloud.memberLine), null);
    strictEqual(memberLineRow(null, NOW, en.cloud.memberLine), null);
  });

  it("新的、好的：种类、毫秒、好；没丢、不淡", () => {
    deepStrictEqual(memberLineRow(line({}), NOW, zh.cloud.memberLine), { kind: "直接连", ms: 40, tone: "good", lost: null, faded: false, stale: null });
  });

  it("种类：直接连 / Tailscale / Tailscale 中转 / 中转站，中英各一套", () => {
    const kinds = (text: typeof zh.cloud.memberLine): string[] =>
      [line({}), line({ kind: "tailscale" }), line({ kind: "tailscale", tailscale: "direct" }), line({ kind: "tailscale", tailscale: "relayed" }), line({ kind: "relay" })].map(
        (each) => memberLineRow(each, NOW, text)?.kind ?? "",
      );
    deepStrictEqual(kinds(zh.cloud.memberLine), ["直接连", "Tailscale", "Tailscale", "Tailscale 中转", "中转站"]);
    deepStrictEqual(kinds(en.cloud.memberLine), ["Direct", "Tailscale", "Tailscale", "Tailscale relayed", "Relay"]);
  });

  it("色调与体检的档位一样：100 好、101–200 能用、过 200 慢、丢过或一次都没回来不稳", () => {
    const tone = (patch: Partial<CloudLineReport>): string | null => memberLineRow(line(patch), NOW, en.cloud.memberLine)?.tone ?? "none";
    strictEqual(tone({ medianMs: 100 }), "good");
    strictEqual(tone({ medianMs: 101 }), "ok");
    strictEqual(tone({ medianMs: 200 }), "ok");
    strictEqual(tone({ medianMs: 201 }), "slow");
    strictEqual(tone({ medianMs: 30, lost: 1 }), "unstable");
    strictEqual(tone({ medianMs: null, lost: 10 }), "unstable");
  });

  it("丢了几次：0 不写，丢了写「丢 n 次 / lost n」", () => {
    strictEqual(memberLineRow(line({ lost: 0 }), NOW, zh.cloud.memberLine)?.lost, null);
    strictEqual(memberLineRow(line({ lost: 2 }), NOW, zh.cloud.memberLine)?.lost, "丢 2 次");
    strictEqual(memberLineRow(line({ lost: 2 }), NOW, en.cloud.memberLine)?.lost, "lost 2");
  });

  it("换了线路还没量（没有数字）：只画种类，没有毫秒、没有色调", () => {
    deepStrictEqual(memberLineRow(line({ kind: "relay", medianMs: null, lost: null }), NOW, en.cloud.memberLine), { kind: "Relay", ms: null, tone: null, lost: null, faded: false, stale: null });
  });

  it("新旧：恰好一天不淡；多一毫秒就淡、写 1 天前；三天前；时间在将来的不淡", () => {
    const at = (age: number) => memberLineRow(line({ at: NOW - age }), NOW, zh.cloud.memberLine);
    strictEqual(MEMBER_LINE_STALE_MS, DAY);
    deepStrictEqual([at(DAY)?.faded, at(DAY)?.stale], [false, null]);
    deepStrictEqual([at(DAY + 1)?.faded, at(DAY + 1)?.stale], [true, "1 天前"]);
    deepStrictEqual([at(3 * DAY + 5)?.faded, at(3 * DAY + 5)?.stale], [true, "3 天前"]);
    strictEqual(memberLineRow(line({ at: NOW - 3 * DAY }), NOW, en.cloud.memberLine)?.stale, "3 days ago");
    strictEqual(memberLineRow(line({ at: NOW - DAY - 1 }), NOW, en.cloud.memberLine)?.stale, "1 day ago");
    deepStrictEqual([at(-DAY)?.faded, at(-DAY)?.stale], [false, null]);
  });

  it("旧了照样给数字（谁看都知道是什么时候量的）", () => {
    const row = memberLineRow(line({ medianMs: 243, at: NOW - 3 * DAY }), NOW, en.cloud.memberLine);
    deepStrictEqual([row?.ms, row?.tone, row?.faded], [243, "slow", true]);
  });
});
