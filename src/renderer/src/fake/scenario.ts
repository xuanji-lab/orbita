/**
 * 浏览器假后端的场景数据：类型、URL 参数、录像 → 场景、时间平移、按参数配调用。
 * 纯函数，不碰 window（scenario.test.ts 直接在 node 里跑）。
 *
 * 一个场景 = scenarios/<id>.ts 里的一个 `FakeScenario`。数据多半来自录像（recordings/<id>.json，
 * scripts/fake-bridge-record.mjs 录、fake-bridge-fixtures.mjs 转），手写的部分（罐头回复、生成的会话）
 * 用这里的类型写，形状漂移就是类型错误。
 */
import type { JsonValue } from "@earendil-works/pi-protocol";
import type { AgentEvent, LiveSessionPhases } from "@shared/agent-ipc";
import type { ProviderDto } from "@shared/provider";
import type { SessionMeta, SessionRecord, SessionWindow } from "@shared/session";
import type { AppSettings, Language, ThemePreference } from "@shared/settings";
import type { StatusDigestState } from "@shared/status-digest";
import type { Workspace } from "@shared/workspace";

/** 一条录下来的调用结果。`args: "*"` = 不论参数都回它；有 `error` = 真实例里这次调用就出错了，照原话 reject */
export interface CallFixture {
  args: unknown[] | "*";
  result?: unknown;
  error?: string;
}

/** 相对场景「此刻」的毫秒数上的一条事件：≤ 0 的启动时立即发，> 0 的到点发 */
export interface TimedEvent {
  at: number;
  event: AgentEvent;
}

/**
 * 工作区。`color` 是假后端自带的字段（主进程的 Workspace 还没有它）：场景可以先带着，
 * 等界面真要用时再进契约。
 */
export interface FakeWorkspace extends Workspace {
  color?: string;
}

export interface FakeSession {
  meta: SessionMeta;
  transcript: SessionRecord[];
  window?: SessionWindow;
  /** 状态卡摘要；缺席时按 transcript 现算（与主进程 seed 同一个 fold） */
  digest?: StatusDigestState | null;
  /** 此刻不在 idle（在跑一轮 / 在压缩） */
  phase?: LiveSessionPhases[string];
  /** 在跑的会话：盘上还没有的那条流式消息的事件 */
  live?: TimedEvent[];
}

/** 罐头回复的一条 assistant 消息：可带思考、正文、一次工具调用 */
export interface ReplyMessage {
  think?: string;
  say?: string;
  tool?: {
    name: string;
    input: JsonValue;
    output: string;
    details?: JsonValue;
    isError?: boolean;
    /** 工具跑多久（毫秒） */
    runMs?: number;
  };
  /** 这条消息开始流之前等多久（毫秒，模拟首字延迟） */
  pauseMs?: number;
}

/** 录像文件的形状（fake-bridge-fixtures.mjs 的输出） */
export interface RecordingFile {
  format: 1;
  recordedAt: number;
  scalars: { platform: string; initialTheme: ThemePreference | null; initialLanguage: Language | null };
  settings: AppSettings;
  workspaces: FakeWorkspace[];
  providers: ProviderDto[];
  rightPanelMemory: unknown;
  sessions: FakeSession[];
  calls: Record<string, CallFixture[]>;
}

/** 与场景无关的共用调用（服务商目录、插件清单），recordings/common.json */
export interface CommonFile {
  format: 1;
  calls: Record<string, CallFixture[]>;
}

export interface FakeScenario {
  id: string;
  /** 数据的「此刻」：时间平移以它为准 */
  recordedAt: number;
  platform: string;
  settings: AppSettings;
  workspaces: FakeWorkspace[];
  providers: ProviderDto[];
  rightPanelMemory: unknown;
  sessions: FakeSession[];
  /** 其余方法按参数回放；场景的条目排在共用条目前面 */
  calls: Record<string, CallFixture[]>;
  /** 在任意会话里发一句话后的罐头回复 */
  reply: ReplyMessage[];
  /**
   * URL 的 `count=<n>` 选哪几条会话（按标题，手改方便）；缺席或没有这一档 = 全部。
   * 书架场景用它看三档书脊与「+N」：同一份录像，4 / 8 / 12 / 30 / 35 条。
   */
  subsets?: Readonly<Record<string, readonly string[]>>;
}

/** 录像 → 场景：结构检查（手改坏了当场说清楚哪一块），共用调用垫在后面 */
export function scenarioFromRecording(
  id: string,
  recording: unknown,
  common: unknown,
  extra: { reply: ReplyMessage[]; subsets?: FakeScenario["subsets"] },
): FakeScenario {
  const file = recording as Partial<RecordingFile> | null;
  if (file === null || typeof file !== "object" || file.format !== 1) throw new Error(`场景 ${id}：录像格式不对（要 format: 1）`);
  for (const key of ["recordedAt", "scalars", "settings", "workspaces", "providers", "sessions", "calls"] as const) {
    if (file[key] === undefined) throw new Error(`场景 ${id}：录像缺 ${key}`);
  }
  const sessions = file.sessions as FakeSession[];
  sessions.forEach((session, index) => {
    if (typeof session?.meta?.id !== "string" || !Array.isArray(session.transcript)) {
      throw new Error(`场景 ${id}：第 ${index + 1} 条会话缺 meta.id 或 transcript`);
    }
  });
  const shared = (common as Partial<CommonFile> | null)?.calls ?? {};
  const calls: Record<string, CallFixture[]> = { ...shared };
  for (const [path, entries] of Object.entries(file.calls as Record<string, CallFixture[]>)) {
    calls[path] = [...entries, ...(shared[path] ?? [])];
  }
  const scalars = file.scalars as RecordingFile["scalars"];
  return {
    id,
    recordedAt: file.recordedAt as number,
    platform: scalars.platform,
    settings: file.settings as AppSettings,
    workspaces: file.workspaces as FakeWorkspace[],
    providers: file.providers as ProviderDto[],
    rightPanelMemory: file.rightPanelMemory ?? null,
    sessions,
    calls,
    reply: extra.reply,
    ...(extra.subsets === undefined ? {} : { subsets: extra.subsets }),
  };
}

/** 按 `count` 挑会话：场景给了这一档就只留这些标题，否则原样 */
export function pickSessions(scenario: FakeScenario, count: number | null): FakeSession[] {
  const titles = count === null ? undefined : scenario.subsets?.[String(count)];
  if (titles === undefined) return scenario.sessions;
  const wanted = new Set(titles);
  return scenario.sessions.filter((session) => wanted.has(session.meta.title));
}

// —— URL 参数 ——

export interface FakeParams {
  scenario: string;
  lang: Language | null;
  theme: ThemePreference | null;
  /** now（缺省）= 数据平移到「刚刚」；recorded = 时间戳原样（与同一时刻的真实例对拍用） */
  clock: "now" | "recorded";
  platform: string | null;
  /** 会话条数（场景的 subsets 里有这一档才生效） */
  count: number | null;
}

const LANGS: readonly Language[] = ["zh", "en"];
const THEMES: readonly ThemePreference[] = ["system", "light", "graphite", "black"];

export function parseFakeParams(search: string): FakeParams {
  const query = new URLSearchParams(search);
  const lang = query.get("lang");
  const theme = query.get("theme");
  return {
    scenario: query.get("scenario") ?? "kettu",
    lang: LANGS.find((l) => l === lang) ?? null,
    // `dark` 是给人记的别名：暗色的默认主题是 graphite
    theme: THEMES.find((t) => t === (theme === "dark" ? "graphite" : theme)) ?? null,
    clock: query.get("clock") === "recorded" ? "recorded" : "now",
    platform: query.get("platform"),
    count: /^\d+$/.test(query.get("count") ?? "") ? Number(query.get("count")) : null,
  };
}

// —— 时间平移 ——

const DAY = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 把录像里的时间整体挪 `offset` 毫秒：「两分钟前」打开时仍是「两分钟前」。
 * 认作时间戳的数 = 落在 recordedAt 前 400 天到后 30 天之间的毫秒数；`YYYY-MM-DD` 串按本地日历挪整天
 * （用量热力图按日期串对「今天」）。返回新对象，不改原件。
 */
export function shiftTimes<T>(value: T, recordedAt: number, offset: number): T {
  if (offset === 0) return value;
  const lo = recordedAt - 400 * DAY;
  const hi = recordedAt + 30 * DAY;
  const dayShift = Math.round((Date.parse(localDay(recordedAt + offset)) - Date.parse(localDay(recordedAt))) / DAY);
  const walk = (v: unknown): unknown => {
    if (typeof v === "number") return v >= lo && v <= hi ? v + offset : v;
    if (typeof v === "string") {
      if (dayShift === 0 || !ISO_DAY.test(v)) return v;
      const t = Date.parse(`${v}T12:00:00`);
      return Number.isNaN(t) ? v : localDay(t + dayShift * DAY);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v)) out[k] = walk(inner);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

// —— 按参数配调用 ——

/** 规范化成可比的串：对象键排序，undefined 丢掉（与 JSON 往返后的录像同口径） */
export function canonical(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : norm(x)));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) {
        const inner = (v as Record<string, unknown>)[key];
        if (inner !== undefined) out[key] = norm(inner);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value)) ?? "null";
}

/** 先找参数完全相同的条目，再找 `"*"`；都没有 = undefined */
export function matchCall(entries: readonly CallFixture[] | undefined, args: readonly unknown[]): CallFixture | undefined {
  if (entries === undefined) return undefined;
  const key = canonical(args);
  return entries.find((e) => e.args !== "*" && canonical(e.args) === key) ?? entries.find((e) => e.args === "*");
}
