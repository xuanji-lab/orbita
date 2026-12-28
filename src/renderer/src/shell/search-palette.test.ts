import assert from "node:assert/strict";
import test from "node:test";
import type { SessionMeta } from "../../../shared/session.ts";
import type { Workspace } from "../../../shared/workspace.ts";
import { en } from "../messages-en.ts";
import { buildStaticResults, groupCap, groupResults, highlightSegments } from "./search-palette.ts";

function meta(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: id,
    titleSource: "derived",
    cwd: "/home",
    workspaceId: null,
    providerId: "provider",
    modelId: "model",
    thinkingLevel: "medium",
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    stats: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

function workspace(id: string, name: string, path: string): Workspace {
  return { id, name, path, createdAt: 1, attachedDirs: [] };
}

test("会话搜索：标题优先于最近提问，空标题有名字", () => {
  const sessions = [
    meta("older", { title: "Other", recentQueries: ["Proma migration"], updatedAt: 10 }),
    meta("newer", { title: "Proma search", updatedAt: 20 }),
    meta("blank", { title: "", updatedAt: 30 }),
  ];
  const results = buildStaticResults({ query: "proma", scope: "sessions", commands: [], sessions, workspaces: [], now: 100, t: en });
  assert.deepEqual(results.map((result) => result.id), ["session:newer", "session:older"]);
  const blank = buildStaticResults({ query: "", scope: "sessions", commands: [], sessions, workspaces: [], now: 100, t: en });
  assert.equal(blank.find((result) => result.id === "session:blank")?.title, en.search.untitled);
});

test("工作区路径按同一套分隔符匹配，根会话之外的记录不进搜索", () => {
  const ws = workspace("ws", "Orbita", "C:\\repo\\orbita");
  const sessions = [
    meta("root", { workspaceId: "ws" }),
    meta("child", { parentId: "root", workspaceId: "ws" }),
    meta("automation", { automationId: "a", workspaceId: "ws" }),
    meta("backstage", { backstage: "avatar", workspaceId: "ws" }),
  ];
  const workspaces = buildStaticResults({ query: "repo/orbita", scope: "workspaces", commands: [], sessions: [], workspaces: [ws], now: 1, t: en });
  assert.deepEqual(workspaces.map((result) => result.id), ["workspace:ws"]);
  const roots = buildStaticResults({ query: "", scope: "sessions", commands: [], sessions, workspaces: [ws], now: 1, t: en });
  assert.deepEqual(roots.map((result) => result.id), ["session:root"]);
});

test("分组顺序固定，首屏小限量、单类 50，长清单不一次铺开", () => {
  const sessions = Array.from({ length: 2000 }, (_, index) => meta(`s-${index}`, { title: `Task ${index}`, updatedAt: index }));
  sessions.push(meta("needle", { title: "needle", updatedAt: 3000 }));
  const results = buildStaticResults({ query: "needle", scope: "all", commands: [], sessions, workspaces: [], now: 3001, t: en });
  assert.equal(results.length, 1);
  assert.equal(groupCap("all", "sessions", false), 3);
  assert.equal(groupCap("sessions", "sessions", false), 50);
  assert.equal(groupCap("all", "files", true), 0);
  const groups = groupResults(results, "all", en);
  assert.deepEqual(groups.map((group) => group.kind), ["sessions"]);
});

test("智能体检索提示词带用户输入、范围与只读证据纪律", () => {
  const prompt = en.search.agentPrompt("上次为什么否决预览", "Tasks");
  assert.match(prompt, /上次为什么否决预览/);
  assert.match(prompt, /Selected scope: Tasks/);
  assert.match(prompt, /read_task with no arguments/);
  assert.match(prompt, /Do not modify any files/);
  assert.match(prompt, /Say plainly when evidence is missing/);
});

test("高亮按大小写与路径分隔符匹配，不拼 HTML", () => {
  assert.deepEqual(highlightSegments("Proma", "pro"), [{ text: "Pro", hit: true }, { text: "ma", hit: false }]);
  assert.deepEqual(highlightSegments("C:\\repo\\orbita", "repo/orbita"), [
    { text: "C:\\", hit: false },
    { text: "repo\\orbita", hit: true },
  ]);
  assert.deepEqual(highlightSegments("  hello world", "world"), [
    { text: "  hello ", hit: false },
    { text: "world", hit: true },
  ]);
  assert.deepEqual(highlightSegments("  文件预览白名单", "白名单"), [
    { text: "  文件预览", hit: false },
    { text: "白名单", hit: true },
  ]);
});
