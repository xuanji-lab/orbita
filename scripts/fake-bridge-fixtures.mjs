/**
 * 把 fake-bridge-record.mjs 录下的 JSONL 转成浏览器假后端的录像夹具（src/renderer/src/fake/recordings/<id>.json）。
 *
 *   node scripts/fake-bridge-fixtures.mjs <capture.jsonl> <out.json> [--snapshot <书签>] [--common <common.json>]
 *     [--rewrite <旧前缀>=<新前缀> ...] [--meta-at-snapshot]
 *
 * 取值规则（一份录像里同一个调用会出现多次，取哪一次决定假后端的「此刻」）：
 * - 快照时刻 = `--snapshot` 书签（缺省：第一个 `state:` 开头的书签）。假后端打开时，时钟对齐到这一刻。
 * - 会话列表 / 每条会话的 load / 状态卡摘要 / 在跑的会话：取**最后一次页面加载之后**的第一次结果
 *   （录制流程最后会刷新页面、逐条点开会话，这样每条会话都有一份盘上的样子）。
 *   `--meta-at-snapshot`：会话的 meta（标题、未读……）改取快照之后的第一次列表——逐条点开会清掉未读，
 *   分几趟点开的录像里，最后一次加载时的列表已经没有未读了。
 * - 设置、右栏记忆：取快照之前最后一次写入的值。
 * - 在跑的会话：快照时还没落盘的那条流式消息，把它从 item_started 起的事件按相对快照的毫秒存下来，
 *   假后端启动时重放（早于快照的立即发，晚于快照的按时发）。
 * - 其余调用：按「方法 + 参数」去重，取最后一次页面加载之后的第一次结果，没有就取最近一次；
 *   真实例里就出错的调用记成 `error`（假后端照原话 reject）；
 *   一个方法不论参数结果都一样时只留一条 `"args": "*"`。
 * - `provider.builtins` / `plugin.list` / `plugin.skills` 与场景无关，另写进 `--common`。
 */
import { readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const [input, output] = argv;
const opts = (name) => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1]] : []));
if (!input || !output) {
  console.error("用法：fake-bridge-fixtures.mjs <capture.jsonl> <out.json> [--snapshot <书签>] [--common <common.json>] [--rewrite 旧=新 ...]");
  process.exit(1);
}

const rows = readFileSync(input, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const marks = rows.filter((r) => r.kind === "mark");
const snapshotLabel = opts("snapshot")[0];
const snapshot = snapshotLabel === undefined ? marks.find((m) => m.label.startsWith("state:")) : marks.find((m) => m.label === snapshotLabel);
if (snapshot === undefined) throw new Error(`录像里没有快照书签 ${snapshotLabel ?? "state:*"}`);
const T = snapshot.t;
const boots = rows.map((r, i) => (r.kind === "boot" ? i : -1)).filter((i) => i >= 0);
const lastBoot = boots.at(-1);
const afterBoot = rows.slice(lastBoot);
const beforeSnap = rows.filter((r) => r.t <= T);
const calls = (list, path) => list.filter((r) => r.kind === "call" && r.path === path && r.error === undefined);
const first = (path) => calls(afterBoot, path)[0];
const lastBefore = (path) => calls(beforeSnap, path).at(-1);

// —— 会话 ——
const list = first("session.list")?.result;
if (!Array.isArray(list)) throw new Error("最后一次页面加载之后没有 session.list");
if (argv.includes("--meta-at-snapshot")) {
  const atSnapshot = rows.find((r) => r.kind === "call" && r.path === "session.list" && r.error === undefined && r.t >= T)?.result;
  if (!Array.isArray(atSnapshot)) throw new Error("快照之后没有 session.list");
  const metaOf = new Map(atSnapshot.map((meta) => [meta.id, meta]));
  list.forEach((meta, index) => {
    if (metaOf.has(meta.id)) list[index] = metaOf.get(meta.id);
  });
}
const phases = first("agent.livePhases")?.result ?? {};
const loads = new Map();
for (const r of calls(afterBoot, "session.load")) if (r.result !== null && !loads.has(r.args[0])) loads.set(r.args[0], r.result);
const digests = new Map();
for (const r of calls(afterBoot, "session.statusDigests")) {
  for (const [id, digest] of Object.entries(r.result ?? {})) if (!digests.has(id)) digests.set(id, digest);
}

/**
 * 在跑的会话，窗口从这一轮开头就看着时收到、盘上读不出来的事件（到页面重载为止）：
 * - 这一轮的轮级事件：思考档真值（thinking）、用量（stats）、上下文清单（contextInventory）——
 *   不落盘，新开的窗口要等下一轮才有（输入框的思考档、用量环靠它们）；
 * - 快照时还在流式、盘上没有的那条消息：从它的 item_started 起的 progress。
 * 盘上已有条目的 progress 不要（load 里已经有了）。轮的开头 = 快照前最后一条 thinking 事件（agent 开轮时先发它）。
 */
function liveEvents(sessionId, persisted) {
  const known = new Set(persisted.map((item) => item.id));
  const segmentEnd = boots.find((i) => rows[i].t > T) ?? rows.length;
  const segment = rows.slice(0, segmentEnd).filter((r) => r.kind === "event" && r.path === "agent.onEvent" && r.payload?.sessionId === sessionId);
  const turnStart = segment.filter((r) => r.t <= T && r.payload.type === "thinking").at(-1) ?? segment.filter((r) => r.t <= T && r.payload.type === "phase").at(-1);
  if (turnStart === undefined) return [];
  const TURN_LEVEL = new Set(["thinking", "stats", "contextInventory"]);
  return segment
    .filter((r) => r.seq >= turnStart.seq)
    .filter((r) => {
      if (TURN_LEVEL.has(r.payload.type)) return true;
      if (r.payload.type !== "progress") return false;
      const p = r.payload.progress;
      const id = p.type === "assistant_delta" ? p.messageId : p.item.id;
      return !known.has(id);
    })
    .map((r) => ({ at: r.t - T, event: r.payload }));
}

const sessions = list.map((meta) => {
  const detail = loads.get(meta.id);
  if (detail === undefined) console.warn(`⚠ 会话 ${meta.title} 没录到 load：录制时要逐条点开`);
  const transcript = detail?.transcript ?? [];
  const session = { meta, transcript, window: detail?.window ?? { total: transcript.length, hasMore: false, compactionsBefore: 0 } };
  if (digests.has(meta.id)) session.digest = digests.get(meta.id);
  if (phases[meta.id] !== undefined) {
    session.phase = phases[meta.id];
    const live = liveEvents(meta.id, transcript);
    if (live.length > 0) session.live = live;
  }
  return session;
});

// —— 有状态的几样：取快照前最后写入的值 ——
const settings = lastBefore("settings.set")?.result ?? lastBefore("settings.get")?.result ?? first("settings.get")?.result;
const panelSave = calls(beforeSnap, "rightPanelMemory.save").at(-1);
const rightPanelMemory = panelSave?.args[0] ?? lastBefore("rightPanelMemory.load")?.result ?? null;
const bootRow = rows[lastBoot];

// —— 其余调用：按方法 + 参数 ——
const HANDLED = new Set([
  "session.list", "session.load", "session.meta", "session.statusDigests", "agent.livePhases", "agent.submit",
  "settings.get", "settings.set", "rightPanelMemory.load", "rightPanelMemory.save", "workspace.list", "provider.list",
  "session.setUnread", "session.pin", "session.star", "session.rename", "session.archive", "session.outboxPut",
  "session.outboxRemove", "session.outboxList", "notify.logChime", "panelUsage.bump", "docs.watch", "docs.unwatch",
]);
const COMMON = new Set(["provider.builtins", "plugin.list", "plugin.skills"]);
const grouped = new Map();
const pick = new Map();
for (const r of rows) {
  if (r.kind !== "call" || r.sync === true || HANDLED.has(r.path)) continue;
  const key = `${r.path}\u0000${JSON.stringify(r.args)}`;
  const index = rows.indexOf(r);
  const prev = pick.get(key);
  // 成功的 > 出错的；同样成败时，最后一次加载之后的第一次 > 之前最近的一次
  const better = prev === undefined || (prev.row.error !== undefined && r.error === undefined) || ((prev.row.error === undefined) === (r.error === undefined) && prev.index < lastBoot);
  if (better) pick.set(key, { index, row: r });
}
for (const { row } of pick.values()) {
  const entries = grouped.get(row.path) ?? [];
  // 真实例里就出错的调用照样录下来：假后端照原话 reject，而不是当成「没实现」
  entries.push(row.error === undefined ? { args: row.args, result: row.result } : { args: row.args, error: row.error });
  grouped.set(row.path, entries);
}
const scenarioCalls = {};
const commonCalls = {};
for (const [path, entries] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const same = entries.every((e) => e.error === undefined && JSON.stringify(e.result) === JSON.stringify(entries[0].result));
  const value = same && entries.length > 1 ? [{ args: "*", result: entries[0].result }] : entries;
  (COMMON.has(path) ? commonCalls : scenarioCalls)[path] = value;
}

const recording = {
  format: 1,
  recordedAt: T,
  source: { capturedFrom: bootRow.href, snapshot: snapshot.label },
  scalars: bootRow.scalars,
  settings,
  workspaces: first("workspace.list")?.result ?? lastBefore("workspace.list")?.result ?? [],
  providers: first("provider.list")?.result ?? [],
  rightPanelMemory,
  sessions,
  calls: scenarioCalls,
};

let text = JSON.stringify(recording, null, 1);
let commonText = JSON.stringify({ format: 1, calls: commonCalls }, null, 1);
// 机器上的路径换成中性路径（长的先换）
const rewrites = opts("rewrite").map((pair) => pair.split("=")).sort((a, b) => b[0].length - a[0].length);
for (const [from, to] of rewrites) {
  text = text.split(from).join(to);
  commonText = commonText.split(from).join(to);
}
writeFileSync(output, text + "\n");
console.log(`会话 ${sessions.length} 条（在跑 ${sessions.filter((s) => s.phase).length}，带流式重放 ${sessions.filter((s) => s.live).length}），其余调用 ${Object.keys(scenarioCalls).length} 种 → ${output}`);
const common = opts("common")[0];
if (common !== undefined) {
  writeFileSync(common, commonText + "\n");
  console.log(`共用调用 ${Object.keys(commonCalls).length} 种 → ${common}`);
}
