/**
 * 在互联电脑上为命令行智能体跑的那几段 shell，与读它们输出的纯函数：版本（`<path> --version`，每份 5 秒）、更新（智能体自己的
 * 非交互更新命令）、Claude Code 自己报的模型表、这台电脑上有没有会话正在跑一轮。
 * 路径都来自探测，照样当不可信，一律 quotePosix 之后才进命令
 */
import type { LinkedAgentId } from "../../shared/remote-agent.ts";
import type { AgentModel, AgentUpdateState } from "../../shared/remote-cli-agents.ts";
import { isRemoteEffort, isRemoteModel, REMOTE_EFFORTS, type RemoteEffort, type RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { quotePosix, type SshExecResult } from "./ssh-exec.ts";

export const VERSION_TIMEOUT_S = 5;
export const UPDATE_TIMEOUT_MS = 120_000;
export const UPDATE_DETAIL_CHARS = 400;

/**
 * v 标签 路径 [isolate]：跑 `路径 --version`，5 秒不完就杀；回一行「orbita-标签:退出码\t路径\t输出的头 200 字节（换行换成空格）」。
 * 输出写临时文件而不是管道：被杀时留下的子进程拖不住命令替换与 ssh 通道。
 * isolate（Claude Code）：CLAUDE_CONFIG_DIR 指向这一次新建的空目录、用完删掉，它对「自己的」配置做什么都落在那里，
 * 碰不到真的登录；建不出这个目录就不跑（退出码 125 = 读不出）
 */
const VERSION_FN =
  'v() { d=""; if [ "$3" = isolate ]; then d=$(mktemp -d 2>/dev/null); ' +
  "if [ -z \"$d\" ] || [ ! -d \"$d\" ]; then printf 'orbita-%s:125\\t%s\\t\\n' \"$1\" \"$2\"; return 0; fi; fi; " +
  't=$(mktemp 2>/dev/null) || t="$HOME/.orbita-version-check-$$"; ' +
  'if [ -n "$d" ]; then CLAUDE_CONFIG_DIR="$d" "$2" --version </dev/null >"$t" 2>&1 & k=$!; else "$2" --version </dev/null >"$t" 2>&1 & k=$!; fi; ' +
  `( sleep ${String(VERSION_TIMEOUT_S)}; kill -9 $k ) </dev/null >/dev/null 2>&1 & w=$!; ` +
  "wait $k 2>/dev/null; s=$?; kill $w 2>/dev/null; " +
  "printf 'orbita-%s:%s\\t%s\\t' \"$1\" \"$s\" \"$2\"; head -c 200 \"$t\" 2>/dev/null | tr '\\n\\r\\t' '   '; echo; rm -f \"$t\"; " +
  'if [ -n "$d" ]; then rm -rf "$d"; fi; }';

/** isolate = Claude Code 的那几份（见 VERSION_FN） */
export function versionScript(copies: readonly { path: string; isolate: boolean }[]): string {
  return [VERSION_FN, ...copies.map((copy) => `v version ${quotePosix(copy.path)}${copy.isolate ? " isolate" : ""}`), "true"].join("; ");
}

/** 一份输出里的版本号：第一行里第一个「数字.数字」开头的那一段。读不出就是 null，不猜 */
export function versionOf(output: string): string | null {
  const first = output.trim().split(/\s{2,}|\n/)[0] ?? "";
  const match = /(?:^|[^0-9A-Za-z.])v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?(?:\+[0-9A-Za-z.]+)?)(?![0-9A-Za-z])/.exec(first);
  return match?.[1] ?? null;
}

interface VersionLine {
  tag: string;
  path: string;
  version: string | null;
}

function versionLines(stdout: string): VersionLine[] {
  const lines: VersionLine[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^orbita-([a-z]+):(\d+)\t([^\t]*)\t(.*)$/.exec(line);
    if (match === null) continue;
    const [, tag = "", code = "", path = "", output = ""] = match;
    lines.push({ tag, path, version: code === "0" ? versionOf(output) : null });
  }
  return lines;
}

/** 只回脚本里问过的那几份；没回到的（连不上、中途断了）不在结果里 */
export function parseVersions(stdout: string, asked: readonly string[]): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const line of versionLines(stdout)) if (line.tag === "version" && asked.includes(line.path)) result.set(line.path, line.version);
  return result;
}

/**
 * Claude Code、Codex 各有 `update`；Kimi、Antigravity 没有写明的非交互更新命令，由页面给终端与安装那一行。
 * Codex 先看它的帮助里列没列 update，没列就同 Kimi
 */
export function hasUpdateCommand(agent: LinkedAgentId): boolean {
  return agent === "claude-code" || agent === "codex";
}

const MANUAL_MARK = "orbita-update-manual";
const EXIT_MARK = "orbita-update-exit:";

const HELP_MARK = "orbita-help:";
const LISTS_UPDATE = `grep -Eq '^[[:space:]]+update([[:space:]]|,|$)'`;

/** 只看帮助里有没有 update 这个子命令，不跑它 */
export function helpScript(path: string): string {
  return `if ${quotePosix(path)} --help </dev/null 2>/dev/null | ${LISTS_UPDATE}; then echo ${HELP_MARK}yes; else echo ${HELP_MARK}no; fi`;
}

/** null = 没回话（连不上、超时） */
export function helpListsUpdate(stdout: string): boolean | null {
  const line = stdout.split("\n").find((each) => each.startsWith(HELP_MARK));
  return line === undefined ? null : line.slice(HELP_MARK.length).trim() === "yes";
}

/** configDir = Claude Code 用的登录目录不是默认的那个时带上，更新的是起回合的那一份 */
export function updateScript(agent: "claude-code" | "codex", path: string, configDir: string | null): string {
  const p = quotePosix(path);
  const run =
    agent === "claude-code"
      ? `${configDir === null ? "" : `CLAUDE_CONFIG_DIR=${quotePosix(configDir)} `}${p} update </dev/null 2>&1; s=$?`
      : `if ${p} --help </dev/null 2>/dev/null | ${LISTS_UPDATE}; then ${p} update </dev/null 2>&1; s=$?; else echo ${MANUAL_MARK}; exit 0; fi`;
  const isolate = agent === "claude-code" ? " isolate" : "";
  return [VERSION_FN, `v before ${p}${isolate}`, run, `echo; echo "${EXIT_MARK}$s"`, `v after ${p}${isolate}`, "true"].join("; ");
}

export type UpdateOutcome = { kind: "manual" } | { kind: "done"; state: Extract<AgentUpdateState, { state: "updated" | "current" | "failed" }> };

function said(result: SshExecResult): string {
  const kept = result.stdout
    .split("\n")
    .filter((line) => !line.startsWith("orbita-") && line.trim() !== "")
    .join("\n");
  const text = [kept, result.stderr.trim(), result.spawnError ?? ""].filter((part) => part !== "").join("\n");
  return text.slice(-UPDATE_DETAIL_CHARS);
}

/** 前后两次版本一样（含都读不出）算「已经是最新」，不一样算更新了 */
export function updateOutcomeOf(result: SshExecResult): UpdateOutcome {
  const lines = result.stdout.split("\n");
  if (lines.some((line) => line.trim() === MANUAL_MARK)) return { kind: "manual" };
  const exitLine = lines.find((line) => line.startsWith(EXIT_MARK));
  const exit = exitLine === undefined ? null : Number(exitLine.slice(EXIT_MARK.length).trim());
  if (result.timedOut) return { kind: "done", state: { state: "failed", detail: (said(result) || `no answer within ${String(UPDATE_TIMEOUT_MS / 1000)} s`).slice(-UPDATE_DETAIL_CHARS) } };
  if (exit === null || !Number.isInteger(exit) || exit !== 0) {
    return { kind: "done", state: { state: "failed", detail: said(result) || `exit ${String(exit ?? result.code)}` } };
  }
  const versions = versionLines(result.stdout);
  const before = versions.find((line) => line.tag === "before")?.version ?? null;
  const after = versions.find((line) => line.tag === "after")?.version ?? null;
  if (before === after) return { kind: "done", state: { state: "current", version: after } };
  return { kind: "done", state: { state: "updated", from: before, to: after } };
}

/** 这台电脑上有会话正在跑一轮（我的或同伴的）。副本不算：它们跑在主人自己的电脑上 */
export function busyOn(snapshot: RemoteSnapshot | null, computerName: string): boolean {
  if (snapshot === null) return false;
  return snapshot.workspaces.some((workspace) => workspace.host === computerName && workspace.sessions.some((session) => session.origin === undefined && session.state === "running"));
}

const MAX_MODELS = 50;
const MAX_MODEL_NAME = 80;

function nameOf(entry: object, id: string): string {
  for (const key of ["displayName", "resolvedModel"]) {
    const value: unknown = Reflect.get(entry, key);
    if (typeof value === "string" && value.trim() !== "") return value.trim().slice(0, MAX_MODEL_NAME);
  }
  return id;
}

function levelsOf(raw: unknown): RemoteEffort[] {
  if (!Array.isArray(raw)) return [];
  const accepted = new Set((raw as unknown[]).filter(isRemoteEffort));
  return REMOTE_EFFORTS.filter((level) => accepted.has(level));
}

const DEFAULT_ID = "default";

/**
 * Claude Code 回 list_models 的那一行（control_response）→ 模型表；别的样子、出错、空表一律 null（用备用表）。
 * 每项要 value（交给 --model 的，过不了 isRemoteModel 的不收）；名字取 displayName，没有就 resolvedModel，再没有就 value；
 * 思考档取 supportedEffortLevels 里认得的。value 为 default 的那项是「默认」（不传 --model）；表里没有就在最前面补一项。
 * 「默认」那项的 resolvedModel 是个 id 或别名时记成 resolves（它眼下指的型号）；写成别的样子的不记
 */
export function parseClaudeModels(raw: unknown): AgentModel[] | null {
  if (typeof raw !== "object" || raw === null) return null;
  const response: unknown = Reflect.get(raw, "response");
  if (typeof response !== "object" || response === null) return null;
  if (Reflect.get(response, "subtype") !== "success") return null;
  const payload: unknown = Reflect.get(response, "response");
  const list: unknown = Array.isArray(payload) ? payload : typeof payload === "object" && payload !== null ? Reflect.get(payload, "models") : null;
  if (!Array.isArray(list)) return null;
  const models: AgentModel[] = [];
  for (const entry of list as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const id: unknown = Reflect.get(entry, "value");
    if (!isRemoteModel(id) || models.some((model) => model.id === id)) continue;
    const resolves: unknown = Reflect.get(entry, "resolvedModel");
    const pointed = id === DEFAULT_ID && isRemoteModel(resolves) && resolves !== DEFAULT_ID ? { resolves } : {};
    models.push({ id, name: nameOf(entry, id), levels: levelsOf(Reflect.get(entry, "supportedEffortLevels")), isDefault: id === DEFAULT_ID, ...pointed });
    if (models.length >= MAX_MODELS) break;
  }
  if (models.length === 0) return null;
  if (!models.some((model) => model.isDefault)) models.unshift({ id: DEFAULT_ID, name: "Default", levels: [...REMOTE_EFFORTS], isDefault: true });
  return models;
}

/** 存在本机文件里的表读回来：同样不可信 */
export function parseStoredModels(raw: unknown): AgentModel[] | null {
  if (!Array.isArray(raw)) return null;
  const models: AgentModel[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const id: unknown = Reflect.get(entry, "id");
    const name: unknown = Reflect.get(entry, "name");
    const levels: unknown = Reflect.get(entry, "levels");
    const isDefault: unknown = Reflect.get(entry, "isDefault");
    const resolves: unknown = Reflect.get(entry, "resolves");
    if (!isRemoteModel(id) || typeof name !== "string" || name === "" || !Array.isArray(levels) || typeof isDefault !== "boolean") return null;
    models.push({ id, name: name.slice(0, MAX_MODEL_NAME), levels: levelsOf(levels), isDefault, ...(isDefault && isRemoteModel(resolves) ? { resolves } : {}) });
  }
  return models.length > MAX_MODELS ? models.slice(0, MAX_MODELS) : models;
}
