import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CloudLineReport } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { MEMBER_LINE_STALE_MS, memberLineRow, memberLineText } from "./member-line.ts";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const line = (patch: Partial<CloudLineReport>): CloudLineReport => ({ kind: "direct", medianMs: 40, lost: 0, at: NOW - 60_000, ...patch });

describe("成员行上的线路", () => {
  it("没报过：null，什么都不画", () => {
    strictEqual(memberLineRow(undefined, NOW, zh.cloud.memberLine), null);
    strictEqual(memberLineRow(null, NOW, en.cloud.memberLine), null);
  });

  it("新的、好的：种类、毫秒、好；没丢、不淡", () => {
    deepStrictEqual(memberLineRow(line({}), NOW, zh.cloud.memberLine), { kind: "直连", ms: 40, tone: "good", lost: null, faded: false, stale: null });
  });

  it("种类：直连 / Tailscale / Tailscale 中转 / 中转站，中英各一套", () => {
    const kinds = (text: typeof zh.cloud.memberLine): string[] =>
      [line({}), line({ kind: "tailscale" }), line({ kind: "tailscale", tailscale: "direct" }), line({ kind: "tailscale", tailscale: "relayed" }), line({ kind: "relay" })].map(
        (each) => memberLineRow(each, NOW, text)?.kind ?? "",
      );
    deepStrictEqual(kinds(zh.cloud.memberLine), ["直连", "Tailscale", "Tailscale", "Tailscale 中转", "中转站"]);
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

describe("成员名单里名字后面那一句", () => {
  const text = (patch: Partial<CloudLineReport> | null, locale: "zh" | "en" = "zh"): string | null => {
    const m = locale === "zh" ? zh : en;
    const row = memberLineRow(patch === null ? null : line(patch), NOW, m.cloud.memberLine);
    return row === null ? null : memberLineText(row, m.cloud.memberLine, m.cloud.line.ms);
  };

  it("新的：电脑 ┄ 种类 ┄ 服务器 · 毫秒（四舍五入）", () => {
    strictEqual(text({ kind: "tailscale", medianMs: 85.6 }), "电脑 ┄ Tailscale ┄ 服务器 · 86 毫秒");
    strictEqual(text({ kind: "relay", medianMs: 120 }, "en"), "Computer ┄ Relay ┄ Server · 120 ms");
  });

  it("丢过：后面接丢了几次", () => {
    strictEqual(text({ medianMs: 40, lost: 2 }), "电脑 ┄ 直连 ┄ 服务器 · 40 毫秒 · 丢 2 次");
  });

  it("超过一天：照样给数字，后面写几天前", () => {
    strictEqual(text({ kind: "tailscale", tailscale: "relayed", medianMs: 90, at: NOW - 3 * DAY - 1 }), "电脑 ┄ Tailscale 中转 ┄ 服务器 · 90 毫秒 · 3 天前");
  });

  it("没有数字：只画路", () => {
    strictEqual(text({ kind: "relay", medianMs: null, lost: null }), "电脑 ┄ 中转站 ┄ 服务器");
  });

  it("没报过：什么都没有", () => {
    strictEqual(text(null), null);
  });
});

describe("名单里的那一句（读源码）", () => {
  const page = readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./cloud.css", import.meta.url), "utf8");

  it("是字不是控件：一个 span，旧了打 data-faded", () => {
    match(page, /<span className="cloud-person-line cloud-secondary" data-faded=\{row\.faded \|\| undefined\}>/);
    match(css, /\.cloud-person-line\[data-faded\] \{\s*opacity: 0\.55;/);
    ok(!/\.cloud-person-line[^{]*:hover/.test(css));
  });

  it("在名字后面那一格里（名字常规字、那一格占满中间）：长了截断，不挤名字，也不挤后面的 ⋯", () => {
    match(css, /\.cloud-person-line \{[^}]*white-space: nowrap;/);
    match(page, /<span className="cl-row-name cloud-person-name">\{person\.name\}<\/span>\s*<span className="cl-row-fact">[\s\S]{0,200}<MemberLine line=\{person\.line\} now=\{props\.now\} \/>\s*<\/span>\s*<span className="cl-row-end">/);
    match(css, /\.cl-row-fact \{[^}]*flex: 1;[^}]*min-width: 0;/);
  });
});

describe("同一样东西一个词", () => {
  it("名单里的种类与「线路」里的种类用同一个词（中英）", () => {
    for (const m of [zh, en]) {
      strictEqual(m.cloud.memberLine.kind.direct, m.cloud.line.kind.direct);
      strictEqual(m.cloud.memberLine.kind.relay, m.cloud.line.kind.relay);
      strictEqual(m.cloud.memberLine.kind.tailscale, m.cloud.line.kind.tailscale);
    }
  });
});
