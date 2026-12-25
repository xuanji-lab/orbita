import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { lineVerdict, summarizeEchoes, type LineCheckResult, type LineMeasured } from "../../../../shared/remote-line.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { lineRowOf, lineStateOf, lineViewOf, summaryStateOf, type LineState, type LineView } from "./line-view.ts";

const AT = 1_766_000_000_000;

/**
 * main/remote/line-fixture.ts 那张表的抄本（renderer 的类型工程读不到 main）：
 * 下面「抄本与 fixture 表一致」那条读源码核对，表改了这里会跟着失败
 */
const FIXTURE_COPY: Record<string, LineCheckResult> = {};
function fixture(ssh: string, relay = false): LineCheckResult {
  const found = FIXTURE_COPY[`${ssh}${relay ? " relay" : ""}`];
  if (found === undefined) throw new Error(`not in the copy: ${ssh}`);
  return found;
}

function view(result: LineCheckResult, locale: "zh" | "en" = "zh"): LineView {
  const shown = lineViewOf(result, (locale === "zh" ? zh : en).cloud.line);
  if (shown === null) throw new Error("no view");
  return shown;
}

function measured(times: (number | null)[], kind: LineMeasured["kind"] = "direct", tailscale: LineMeasured["tailscale"] = null): LineMeasured {
  const summary = summarizeEchoes(times);
  const sent = times.length;
  return {
    ssh: "dev@box",
    kind,
    measuredAt: AT,
    outcome: "measured",
    readyMs: 300,
    sent,
    failed: summary.failed,
    timesMs: times,
    medianMs: summary.medianMs,
    slowestMs: summary.slowestMs,
    end: "complete",
    tailscale,
    verdict: lineVerdict({ kind, sent, failed: summary.failed, medianMs: summary.medianMs, slowestMs: summary.slowestMs, tailscale }),
  };
}

const COPY_ROWS: [string, (number | null)[], LineMeasured["kind"], LineMeasured["tailscale"]][] = [
  ["dev@labbox", [38, 41, 35, 44, 40, 39, 42, 37, 43, 40], "direct", null],
  ["dev@nuc.lan", [140, 152, 148, 160, 155, 149, 151, 158, 146, 150], "direct", null],
  ["dev@slowlink", [310, 325, 298, 340, 330, 315, 322, 305, 318, 335], "direct", null],
  ["dev@studio.example.ts.net", [255, 262, 248, 270, 258, 265, 251, 268, 260, 257], "tailscale", { path: "relayed", via: "derp", region: "fra" }],
  ["dev@100.64.0.10", [22, 25, 24, 21, 26, 23, 25, 24, 22, 27], "tailscale", { path: "direct" }],
  ["dev@studio", [60, null, 72, 65, null, 70, 68, 66, 71, 64], "direct", null],
  ["alex@mac-mini", [90, null, null, 110, 95, null, 105, null, 100, 98], "direct", null],
  ["alex@relay.example.net:2222 relay", [170, 182, 176, 190, 185, 178, 181, 188, 175, 179], "relay", null],
];
for (const [key, times, kind, tailscale] of COPY_ROWS) FIXTURE_COPY[key] = { ...measured(times, kind, tailscale), ssh: key.split(" ")[0] ?? key };
FIXTURE_COPY["dev@deadlink"] = { ssh: "dev@deadlink", kind: "direct", measuredAt: AT, outcome: "unreachable", reason: "timeout", detail: "Connection timed out during banner exchange" };
FIXTURE_COPY["admin@nas.local"] = { ssh: "admin@nas.local", kind: "direct", measuredAt: AT, outcome: "no-echo", detail: "sh: 1: python3: not found" };

/** fixture 表里每一种结果：屏上的那一句、点、原因与办法、句尾有没有「再量一次」 */
const OUTCOMES: { name: string; result: () => LineCheckResult; tone: LineView["tone"]; zh: [string, string | null]; en: [string, string | null]; worth: boolean }[] = [
  { name: "好", result: () => fixture("dev@labbox"), tone: "good", zh: ["直连 · 40 毫秒 · 好", null], en: ["Direct · 40 ms · Good", null], worth: false },
  { name: "能用", result: () => fixture("dev@nuc.lan"), tone: "ok", zh: ["直连 · 151 毫秒 · 能用", null], en: ["Direct · 151 ms · Usable", null], worth: false },
  {
    name: "慢",
    result: () => fixture("dev@slowlink"),
    tone: "slow",
    zh: ["直连 · 320 毫秒 · 慢", "这条路慢，改走中转站可能会快一些。"],
    en: ["Direct · 320 ms · Slow", "This path is slow; going through the relay may be faster."],
    worth: true,
  },
  {
    name: "连不上",
    result: () => fixture("dev@deadlink"),
    tone: "failed",
    zh: ["没量成：连接超时", null],
    en: ["Not measured: the connection timed out", null],
    worth: true,
  },
  {
    name: "Tailscale 走了中转",
    result: () => fixture("dev@studio.example.ts.net"),
    tone: "slow",
    zh: ["Tailscale 中转 · 259 毫秒 · 慢", "Tailscale 没打通直连，正绕道它的中转服务器：换个网络再量一次，或者改走中转站。"],
    en: [
      "Tailscale relayed · 259 ms · Slow",
      "Tailscale couldn't connect directly and is going through its relay servers: try another network and measure again, or switch to the relay.",
    ],
    worth: true,
  },
  { name: "Tailscale 直连", result: () => fixture("dev@100.64.0.10"), tone: "good", zh: ["Tailscale 直连 · 24 毫秒 · 好", null], en: ["Tailscale direct · 24 ms · Good", null], worth: false },
  {
    name: "丢 2 次",
    result: () => fixture("dev@studio"),
    tone: "unstable",
    zh: ["直连 · 67 毫秒 · 丢 2 次 · 不稳", "这条路不稳，改走中转站可能会稳一些。"],
    en: ["Direct · 67 ms · 2 lost · Unstable", "This path is unstable; going through the relay may be steadier."],
    worth: true,
  },
  {
    name: "丢 4 次（很不稳）",
    result: () => fixture("alex@mac-mini"),
    tone: "unstable",
    zh: ["直连 · 99 毫秒 · 丢 4 次 · 不稳", "这条路很不稳，改走中转站可能会稳一些。"],
    en: ["Direct · 99 ms · 4 lost · Unstable", "This path is very unstable; going through the relay may be steadier."],
    worth: true,
  },
  { name: "中转站", result: () => fixture("alex@relay.example.net:2222", true), tone: "ok", zh: ["中转站 · 180 毫秒 · 能用", null], en: ["Relay · 180 ms · Usable", null], worth: false },
  {
    name: "那边没有 python3",
    result: () => fixture("admin@nas.local"),
    tone: "failed",
    zh: ["没量成：那边没有能用的 python3", null],
    en: ["Not measured: there is no usable python3 on the other side", null],
    worth: true,
  },
  {
    name: "主机密钥没记过",
    result: () => ({ ssh: "dev@newhost", kind: "direct", measuredAt: AT, outcome: "unreachable", reason: "host-key", detail: "Host key verification failed." }),
    tone: "failed",
    zh: ["没量成：它的主机指纹还没确认过", null],
    en: ["Not measured: its host fingerprint hasn't been confirmed", null],
    worth: true,
  },
];

describe("体检结果到屏上那一句（fixture 表里每一种）", () => {
  for (const outcome of OUTCOMES) {
    it(`${outcome.name}：${outcome.zh[0]}`, () => {
      for (const locale of ["zh", "en"] as const) {
        const shown = view(outcome.result(), locale);
        deepStrictEqual([shown.fact, shown.remedy], outcome[locale]);
        strictEqual(shown.tone, outcome.tone);
        strictEqual(shown.worth, outcome.worth);
        strictEqual(shown.measuredAt, AT);
      }
    });
  }

  it("抄本与 fixture 表一致", () => {
    const table = readFileSync(new URL("../../../../main/remote/line-fixture.ts", import.meta.url), "utf8");
    for (const [key, times, , tailscale] of COPY_ROWS) {
      const row = `"${key.split(" ")[0] ?? key}",`;
      ok(table.includes(row), row);
      ok(table.includes(`timesMs: [${times.map((time) => (time === null ? "null" : String(time))).join(", ")}]`), key);
      if (tailscale !== null) ok(table.includes(`tailscale: { ${Object.entries(tailscale).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")} }`), key);
    }
    ok(table.includes('["dev@deadlink", { kind: "unreachable", reason: "timeout"'));
    ok(table.includes('["admin@nas.local", { kind: "no-echo"'));
  });

  it("量成了的带着十次（丢了的是 null，原样、按先后）；没量成的没有十次", () => {
    deepStrictEqual(view(fixture("dev@studio")).times, [60, null, 72, 65, null, 70, 68, 66, 71, 64]);
    strictEqual(view(fixture("dev@deadlink")).times, null);
    strictEqual(view(fixture("admin@nas.local")).times, null);
  });

  it("中位数是小数时四舍五入；一次都没回来时不写毫秒，说十次都没通，算很不稳", () => {
    strictEqual(view(measured([40, 41, 42, 43, 44, 45, 46, 47, 48, 49])).fact, "直连 · 45 毫秒 · 好");
    const none = view(measured(new Array<number | null>(10).fill(null)));
    strictEqual(none.fact, "直连 · 10 次都没通 · 不稳");
    strictEqual(view(measured(new Array<number | null>(10).fill(null)), "en").fact, "Direct · none of 10 got through · Unstable");
    strictEqual(none.tone, "unstable");
    strictEqual(none.remedy, zh.cloud.line.remedy.severe);
  });

  it("原因与办法只照规则：中转站线路慢也没有可换的，不多说一句，但有「再量一次」", () => {
    const slowRelay = view(measured([300, 310, 320, 330, 340, 350, 360, 370, 380, 390], "relay"));
    strictEqual(slowRelay.tone, "slow");
    strictEqual(slowRelay.remedy, null);
    strictEqual(slowRelay.worth, true);
  });

  it("Tailscale 走了中转但够快：是好，不说原因", () => {
    const fast = view(measured([30, 31, 32, 33, 34, 35, 36, 37, 38, 39], "tailscale", { path: "relayed", via: "derp", region: "fra" }));
    strictEqual(fast.tone, "good");
    strictEqual(fast.fact, "Tailscale 中转 · 35 毫秒 · 好");
    strictEqual(fast.remedy, null);
  });

  it("Tailscale 读不出走哪条路：只写 Tailscale", () => {
    strictEqual(view(measured([30, 31, 32, 33, 34, 35, 36, 37, 38, 39], "tailscale", { path: "unknown" })).fact, "Tailscale · 35 毫秒 · 好");
  });

  it("每一种连不上的原因都有自己的一句", () => {
    const reasons = ["no-key", "host-key", "host-key-changed", "not-found", "timeout", "refused", "unknown"] as const;
    const facts = reasons.map((reason) => view({ ssh: "dev@box", kind: "direct", measuredAt: AT, outcome: "unreachable", reason, detail: "" }).fact);
    strictEqual(new Set(facts).size, reasons.length);
    for (const fact of facts) match(fact, /^没量成：/);
  });

  it("停下了的不算结果（还没量）；地址不合格算没量成、没有时刻", () => {
    const cancelled: LineCheckResult = { ssh: "dev@box", kind: "direct", measuredAt: AT, outcome: "cancelled" };
    strictEqual(lineViewOf(cancelled, zh.cloud.line), null);
    deepStrictEqual(lineStateOf(cancelled, zh.cloud.line), { kind: "never" });
    deepStrictEqual(lineStateOf(null, zh.cloud.line), { kind: "never" });
    const invalid = view({ outcome: "invalid", detail: "not an ssh address" });
    deepStrictEqual([invalid.tone, invalid.fact, invalid.measuredAt], ["failed", "没量成：连不上", null]);
  });
});

describe("线路那一行：一句话（结论是句里的词）、多久以前", () => {
  const m = zh.cloud.line;
  const done = (result: LineCheckResult): LineState => ({ kind: "done", view: view(result) });

  it("量过：种类 · 毫秒 · 结论 · 多久以前；十次都通不说", () => {
    strictEqual(lineRowOf(done(fixture("dev@labbox")), "3 分钟前", m), "直连 · 40 毫秒 · 好 · 3 分钟前");
    strictEqual(lineRowOf(done(fixture("dev@labbox")), "刚刚", m), "直连 · 40 毫秒 · 好 · 刚刚");
    strictEqual(lineRowOf(done(fixture("dev@deadlink")), "刚才", m), "没量成：连接超时 · 刚才");
    strictEqual(lineRowOf({ kind: "done", view: view(fixture("dev@labbox"), "en") }, "3 minutes ago", en.cloud.line), "Direct · 40 ms · Good · 3 minutes ago");
  });

  it("丢了才说丢了几次，结论跟在后面", () => {
    const lossy = measured([254, 250, null, 258, 254, null, 252, 255, 256, 253], "tailscale", { path: "relayed", via: "derp", region: "fra" });
    strictEqual(lineRowOf(done(lossy), "2 分钟前", m), "Tailscale 中转 · 254 毫秒 · 丢 2 次 · 不稳 · 2 分钟前");
    strictEqual(lineRowOf(done(fixture("dev@studio")), null, m), "直连 · 67 毫秒 · 丢 2 次 · 不稳");
    for (const outcome of OUTCOMES) {
      const text = lineRowOf(done(outcome.result()), null, m);
      ok(!text.includes("都通"), text);
    }
  });

  it("结论的词与终端那一行打的是同一个", () => {
    for (const outcome of OUTCOMES) {
      if (outcome.tone === "failed") continue;
      const text = lineRowOf(done(outcome.result()), null, m);
      ok(text.endsWith(` · ${m.tone[outcome.tone]}`), text);
    }
  });

  it("没有时刻的（地址不合格）或者不知道多久以前：不接", () => {
    strictEqual(lineRowOf(done({ outcome: "invalid", detail: "" }), "刚才", m), "没量成：连不上");
    strictEqual(lineRowOf(done(fixture("dev@labbox")), null, m), "直连 · 40 毫秒 · 好");
  });

  it("正在量：只说正在量线路；从没量过：还没量", () => {
    strictEqual(lineRowOf({ kind: "measuring", previous: view(fixture("dev@slowlink")) }, "1 小时前", m), "正在量线路…");
    strictEqual(lineRowOf({ kind: "measuring", previous: null }, null, m), m.measuring);
    strictEqual(lineRowOf({ kind: "never" }, null, m), "还没量");
  });

  it("那一行不再画点：组件与样式里都没有 cl-dot", () => {
    ok(!readFileSync(new URL("./CloudSettings.tsx", import.meta.url), "utf8").includes("cl-dot"));
    ok(!readFileSync(new URL("./cloud.css", import.meta.url), "utf8").includes(".cl-dot"));
  });
});


describe("「线路」行头那一句跟着点开后量的结果", () => {
  const m = zh.cloud.line;
  const older = (): LineState => lineStateOf({ ...measured([30, 30, 30]), measuredAt: AT - 60_000 }, m);
  const newer = { ...measured([80, 80, 80]), measuredAt: AT };

  it("没在点开里量过：照旧", () => {
    deepStrictEqual(summaryStateOf(older(), null, false, m), older());
    deepStrictEqual(summaryStateOf({ kind: "never" }, null, false, m), { kind: "never" });
  });

  it("点开里量的比单量的新：按它说；不比它新：照旧", () => {
    deepStrictEqual(summaryStateOf(older(), newer, false, m), lineStateOf(newer, m));
    deepStrictEqual(summaryStateOf({ kind: "never" }, newer, false, m), lineStateOf(newer, m));
    const same = { ...newer, measuredAt: AT - 60_000 };
    deepStrictEqual(summaryStateOf(older(), same, false, m), older());
    const stale = { ...newer, measuredAt: AT - 120_000 };
    deepStrictEqual(summaryStateOf(older(), stale, false, m), older());
    deepStrictEqual(summaryStateOf(older(), { outcome: "invalid", detail: "x" }, false, m), older());
  });

  it("点开里正在重量：说在量", () => {
    const shown = summaryStateOf(older(), null, true, m);
    strictEqual(shown.kind, "measuring");
    strictEqual(lineRowOf(shown, null, m), m.measuring);
    deepStrictEqual(summaryStateOf({ kind: "never" }, null, true, m), { kind: "measuring", previous: null });
  });

  it("行头自己在单量：照旧（不叠两层在量）", () => {
    const own: LineState = { kind: "measuring", previous: null };
    strictEqual(summaryStateOf(own, newer, true, m), own);
    strictEqual(summaryStateOf(own, newer, false, m), own);
  });
});
