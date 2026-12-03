import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { performance } from "node:perf_hooks";
import type { DocxEditReplyMessage, DocxEditRequestMessage } from "../../../../shared/docx.ts";

/**
 * 没有宿主（本次运行还没打开过任何 docx）时**立刻**回 `not-open`。
 * 以前订阅跟着第一份文档建立，没有订阅者时主进程只能等满 10 s 回 `busy`——
 * 第一次用 `edit_docx` 的用户白等十秒。订阅现在常驻（main.tsx），这条路只剩这一个答案。
 */
function request(path: string): DocxEditRequestMessage {
  return {
    requestId: "req-1",
    sessionId: "s-1",
    author: "user",
    request: { sessionId: "s-1", workspaceId: "w-1", path, replace: "new text" },
  };
}

// api.ts 在模块顶层读 `window.orbita`（Electron 的桥）。node --test 里没有 window：
// 先给一个空壳（桥缺失 → api 退回 bridgeless 替身），再动态 import 被测模块。
(globalThis as unknown as { window: unknown }).window = { orbita: undefined };
const { handleDocxEditRequest } = await import("./docx-edit-host.ts");

describe("docx 编辑宿主：没有宿主就当场回 not-open", () => {
  test("立刻回执（同一拍），带上路径，原因是 not-open", async () => {
    const replies: DocxEditReplyMessage[] = [];
    const started = performance.now();
    await handleDocxEditRequest(request("C:/w/paper.docx"), {
      find: () => null,
      reply: (message) => replies.push(message),
    });
    const elapsed = performance.now() - started;

    deepStrictEqual(replies, [
      {
        requestId: "req-1",
        outcome: {
          ok: false,
          reason: "not-open",
          error: "The document is not open in Orbita: C:/w/paper.docx",
          facts: { path: "C:/w/paper.docx" },
        },
      },
    ]);
    // 主进程那 10 s 的上限不该在这条路上被碰到：回执在同一个微任务里就发出去了
    deepStrictEqual(elapsed < 500, true);
  });

  test("有宿主：交给它写，回执原样送回去（不自己造结论）", async () => {
    const replies: DocxEditReplyMessage[] = [];
    await handleDocxEditRequest(request("C:/w/paper.docx"), {
      find: () => ({
        path: "C:/w/paper.docx",
        apply: (edit) => ({
          ok: true,
          path: edit.path,
          groups: [],
          skipped: [],
          note: "done",
        }),
      }),
      reply: (message) => replies.push(message),
    });
    deepStrictEqual(replies.map((message) => message.outcome.ok), [true]);
  });

  test("宿主抛错：兜成 engine 失败（主进程不必等到超时）", async () => {
    const replies: DocxEditReplyMessage[] = [];
    await handleDocxEditRequest(request("C:/w/paper.docx"), {
      find: () => ({
        path: "C:/w/paper.docx",
        apply: () => {
          throw new Error("engine blew up");
        },
      }),
      reply: (message) => replies.push(message),
    });
    const outcome = replies[0]?.outcome;
    deepStrictEqual(
      outcome !== undefined && !outcome.ok ? [outcome.reason, outcome.facts] : null,
      ["engine", { path: "C:/w/paper.docx", detail: "engine blew up" }],
    );
  });
});
