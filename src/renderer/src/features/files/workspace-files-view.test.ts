import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceFile, WorkspaceFilesResponse } from "@shared/files";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  effectiveScope,
  filterWorkspaceFiles,
  limitText,
  placeText,
  remainingCount,
  scopeAvailable,
  sourceTip,
  sourceTitle,
} from "./workspace-files-view.ts";

const file = (name: string, patch: Partial<WorkspaceFile> = {}): WorkspaceFile => ({
  root: "/w",
  path: `/w/${name}`,
  name,
  place: { kind: "workspace", label: "alpha", dir: "" },
  size: 1,
  modifiedAt: 1,
  source: null,
  ...patch,
});

const response = (patch: Partial<WorkspaceFilesResponse> = {}): WorkspaceFilesResponse => ({
  files: [],
  total: 0,
  limits: { entries: false, depth: false, time: false },
  maxEntries: 100_000,
  maxDepth: 12,
  timeBudgetMs: 3000,
  ...patch,
});

describe("范围开关只给属于工作区的会话", () => {
  it("没有工作区（任务区的会话、聊天）：没有开关，拨到整个工作区也按这条会话算", () => {
    assert.equal(scopeAvailable(null), false);
    assert.equal(effectiveScope("workspace", null), "session");
  });
  it("有工作区：开关在，拨到哪档就是哪档", () => {
    assert.equal(scopeAvailable("ws-1"), true);
    assert.equal(effectiveScope("workspace", "ws-1"), "workspace");
    assert.equal(effectiveScope("session", "ws-1"), "session");
  });
});

describe("在哪", () => {
  it("工作区文件夹：工作区名，有子目录就接在后面", () => {
    assert.equal(placeText({ kind: "workspace", label: "alpha", dir: "" }, zh), "alpha");
    assert.equal(placeText({ kind: "workspace", label: "alpha", dir: "src/lib" }, zh), "alpha / src/lib");
    assert.equal(placeText({ kind: "attached", label: "refs", dir: "a" }, en), "refs / a");
  });
  it("会话自己的文件夹：不说「工作台」，说「会话文件夹」", () => {
    assert.equal(placeText({ kind: "workbench", label: "", dir: "" }, zh), "会话文件夹");
    assert.equal(placeText({ kind: "workbench", label: "", dir: "figs" }, en), "Session folder / figs");
  });
});

describe("出处", () => {
  it("标题空退「未命名任务」；提示说出凭据", () => {
    assert.equal(sourceTitle({ sessionId: "s", title: "  ", by: "record" }, zh), "未命名任务");
    assert.equal(sourceTitle({ sessionId: "s", title: "写报告", by: "record" }, zh), "写报告");
    assert.equal(sourceTip({ sessionId: "s", title: "写报告", by: "record" }, zh), "打开「写报告」 · 最近一次是这条会话写的（按它的写入记录）");
    assert.equal(sourceTip({ sessionId: "s", title: "Report", by: "workbench" }, en), "Open “Report” · the file is in this session's own folder");
  });
});

describe("撞到上限要说出来，一句话", () => {
  it("没撞到：null", () => {
    assert.equal(limitText(response(), zh), null);
  });
  it("每一道上限各有说法，带上数字", () => {
    assert.equal(
      limitText(response({ limits: { entries: true, depth: false, time: false } }), zh),
      "列表可能缺了一些：只查看了前 100000 个条目。",
    );
    assert.equal(
      limitText(response({ limits: { entries: false, depth: true, time: false } }), en),
      "Some files may be missing: folders more than 12 levels deep were skipped.",
    );
    assert.equal(
      limitText(response({ limits: { entries: false, depth: false, time: true } }), zh),
      "列表可能缺了一些：查找到 3 秒就停了。",
    );
  });
  it("几道一起撞：还是一句", () => {
    const text = limitText(response({ limits: { entries: true, depth: true, time: true } }), zh);
    assert.equal(text, "列表可能缺了一些：只查看了前 100000 个条目、超过 12 层的文件夹没有查看、查找到 3 秒就停了。");
    assert.equal(text?.split("。").filter((part) => part !== "").length, 1);
  });
});

describe("过滤与「再显示」", () => {
  it("按文件名过滤，大小写不敏感；空词全留", () => {
    const files = [file("Report.md"), file("data.csv")];
    assert.deepEqual(filterWorkspaceFiles(files, "report").map((f) => f.name), ["Report.md"]);
    assert.equal(filterWorkspaceFiles(files, "  ").length, 2);
  });
  it("还有没回来的才出「再显示」", () => {
    assert.equal(remainingCount(response({ files: [file("a")], total: 1 })), 0);
    assert.equal(remainingCount(response({ files: [file("a")], total: 201 })), 200);
  });
});
