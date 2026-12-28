import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { readSource } from "../../../shared/source-text.test-util.ts";

const sidebar = readSource(new URL("./Sidebar.tsx", import.meta.url));
const between = (source: string, from: string, to: string): string => {
  const start = source.indexOf(from);
  ok(start >= 0, from);
  return source.slice(start, source.indexOf(to, start));
};
const count = (source: string, needle: string): number => source.split(needle).length - 1;

describe("留言数与运行态：一处画、一个顺序（读源码）", () => {
  it("NotesAndRuns 先画留言数，后画运行态", () => {
    const body = between(sidebar, "function NotesAndRuns(", "\n}\n");
    const badge = body.indexOf('className="shared-badge"');
    const runs = body.indexOf("<RunAgg");
    ok(badge >= 0 && runs >= 0);
    ok(badge < runs, "数在饼前");
    strictEqual(count(body, "<RunAgg"), 1);
  });

  it("切换的一段、收起的团队卡片、收起的工作区组头都用它，别处不再自己画运行态", () => {
    ok(between(sidebar, "function SideSwitch(", "\n}\n").includes("<NotesAndRuns notes={notes} runs={runs} />"));
    ok(between(sidebar, "function LinkedCard(", "\n}\n").includes("<NotesAndRuns notes={marks.notes} runs={marks.runs}"));
    ok(between(sidebar, "function SharedWorkspaceGroup(", "\n}\n").includes("<NotesAndRuns"));
    strictEqual(count(sidebar, "<RunAgg"), 1, "运行态只在 NotesAndRuns 里画");
    strictEqual(count(sidebar, "<NotesAndRuns"), 3);
  });
});
