/**
 * Office 请求的主进程入口：取消信号在**任何授权 / 进程启动之前**就要生效。
 * 这里用一个「一碰就炸」的 sessions 桩证明取消路径不会去算授权（也不必起 OfficeCLI）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { applyOfficeRequest } from "./agent.ts";
import type { OfficeService } from "./service.ts";
import type { OfficeAgentRequest } from "../../shared/office.ts";

const throwingSessions = {
  readMeta: async (): Promise<never> => {
    throw new Error("cancelled request must not resolve authorized roots");
  },
  workbenchPath: (): never => {
    throw new Error("cancelled request must not resolve the workbench");
  },
};

const throwingWorkspaces = {
  attachedDirsOf: async (): Promise<never> => {
    throw new Error("cancelled request must not resolve attached dirs");
  },
};

/** OfficeService 只在这一条路径上用；取消时一个方法都不该被调到 */
const untouchedOffice = {
  read: async (): Promise<never> => {
    throw new Error("cancelled request must not spawn OfficeCLI");
  },
  edit: async (): Promise<never> => {
    throw new Error("cancelled request must not spawn OfficeCLI");
  },
} as unknown as OfficeService;

describe("applyOfficeRequest：取消", () => {
  const request: OfficeAgentRequest = { kind: "read", file: "/ws/book.xlsx" };

  test("signal 已 aborted：直接回 cancelled，不碰授权与 OfficeCLI", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await applyOfficeRequest(
      untouchedOffice,
      throwingSessions,
      throwingWorkspaces,
      { sessionId: "s1", request },
      controller.signal,
    );
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /cancelled/);
  });

  test("授权途中被停：仍然回 cancelled（不是「文件不在授权目录」）", async () => {
    const controller = new AbortController();
    const sessions = {
      readMeta: async (): Promise<{ cwd: string }> => {
        controller.abort();
        return { cwd: "/ws" };
      },
      workbenchPath: () => "/ws/workbench",
    };
    const outcome = await applyOfficeRequest(
      untouchedOffice,
      sessions,
      { attachedDirsOf: async () => [] },
      { sessionId: "s1", request },
      controller.signal,
    );
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.match(outcome.error, /cancelled/);
  });
});
