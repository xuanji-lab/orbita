/**
 * shelf：档案书架原型用的那套数据（habit-tracker / notes-api / 论文第四节 三个工作区，各带一种标签色）。
 * 录自真实例：12 条现场跑出来的会话（等你 / 出错 / 在跑 / 未读 / 普通，中英文标题都有）+ 23 条历史，
 * 种子在 /var/tmp/orbita-wafo/file-shelf/seed（scenarios.mjs / history.mjs）。
 * `count=4|8|12|30|35` 挑会话，看三档书脊与「+N」；挑法与种子的 SUBSETS / HISTORY 一致。
 */
import { recording } from "../recordings.ts";
import { scenarioFromRecording, type ReplyMessage } from "../scenario.ts";

const LIVE: Record<string, string> = {
  weekly: "Weekly habit report",
  booktabs: "把表 4.1 改成 booktabs 三线表",
  audit: "排查日期代码里的时区边界问题",
  paginate: "Cursor pagination for GET /notes with stable ordering",
  sliding: "Sliding-window rate limiter",
  refs: "统一第四节参考文献格式：BibTeX 键名与 natbib 引用命令",
  reminders: "Daily reminder notifications at the user's local time",
  figure: "重画图 4.2 的收敛曲线",
  notes: "POST /notes validation & IDs",
  outline: "第四节结构调整：先讲实验设置，再讲消融结果",
  fts: "Full-text search for notes with SQLite FTS5",
  streak: "Streak calendar day counting",
};

/** history.mjs 的顺序（30 条 = 12 + 前 18 条） */
const HISTORY = [
  "Add a habit archive instead of deleting",
  "补充 4.1 节的数据集描述",
  "Return 404 JSON for unknown note IDs",
  "周报里加上连续打卡最长纪录",
  "Request logging with request IDs",
  "把消融实验的结论写得更克制一些",
  "Dark mode for the settings page and the streak calendar",
  "迁移脚本：给 notes 表加 updated_at",
  "Check figure and table cross-references in section 4",
  "Export check-ins as iCalendar",
  "Soft delete for notes",
  "统一全文的数学符号",
  "Fix the onboarding skip button on small screens",
  "Rate-limit headers on every response",
  "Shorten the discussion paragraph to fit the page limit",
  "习惯提醒的文案改得更口语",
  "OpenAPI spec for the notes routes",
  "整理审稿意见与对应修改",
  "Weekly report email",
  "Seed data script for local development",
  "参考文献里补上 DOI",
  "Streak freeze tokens",
  "Upgrade to Express 5",
];

const live = (keys: readonly string[]): string[] => keys.map((key) => LIVE[key] ?? key);
const ALL_LIVE = Object.values(LIVE);

const reply: ReplyMessage[] = [
  {
    pauseMs: 700,
    say: "好，我先看一下现在的代码再动手。",
    tool: { name: "read", input: { path: "README.md" }, output: "# notes-api\n\nA small notes service.\n", runMs: 400 },
  },
  { pauseMs: 800, say: "看过了，改动不大：我会在同一个文件里补上，并加一条测试。要我现在就改吗？" },
];

export default scenarioFromRecording("shelf", recording("shelf"), recording("common"), {
  reply,
  subsets: {
    "4": live(["refs", "figure", "notes", "streak"]),
    "8": live(["weekly", "booktabs", "sliding", "figure", "notes", "outline", "fts", "streak"]),
    "12": ALL_LIVE,
    "30": [...ALL_LIVE, ...HISTORY.slice(0, 18)],
    "35": [...ALL_LIVE, ...HISTORY],
  },
});
