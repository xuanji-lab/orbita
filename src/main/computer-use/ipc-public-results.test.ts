/**
 * H5 阶段 1 守卫：设置页消费的 computer-use IPC 结果只带 code / 事实，
 * 不带用户可读整句字段（guidance:string、reason:string、message:string、error:string）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type {
  ComputerUseProbeResult,
  ComputerUseScreenshotResult,
  ComputerUseStartResult,
  ComputerUseStopResult,
  EmergencyStopStatus,
  SandboxStatus,
} from "../../shared/computer-use.ts";
import { toPublicStartResult, toPublicStopResult } from "./provider.ts";

type AssertTrue<T extends true> = T;
type Not<T extends boolean> = T extends true ? false : true;
type HasKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? true : false) : never;

type _StartFailureHasNoSentenceFields = AssertTrue<
  Not<HasKey<Extract<ComputerUseStartResult, { ok: false }>, "error" | "message" | "guidance" | "reason">>
>;
type _StopFailureHasNoSentenceFields = AssertTrue<
  Not<HasKey<Extract<ComputerUseStopResult, { ok: false }>, "error" | "message" | "guidance" | "reason">>
>;
type _ScreenshotFailureHasNoSentenceFields = AssertTrue<
  Not<HasKey<Extract<ComputerUseScreenshotResult, { ok: false }>, "error" | "message" | "guidance" | "reason">>
>;
type _StatusErrorHasNoMessage = AssertTrue<
  Not<HasKey<Extract<SandboxStatus, { state: "error" }>["error"], "message" | "error">>
>;
type _ProbeGuidanceIsStructured = AssertTrue<
  Exclude<ComputerUseProbeResult["guidance"], null>[number] extends { code: string } ? true : false
>;
type _ProbeIsolationReasonIsStructured = AssertTrue<
  Exclude<ComputerUseProbeResult["isolationSession"]["reason"], null> extends { code: string } ? true : false
>;
type _EmergencyErrorIsStructured = AssertTrue<
  Exclude<EmergencyStopStatus["error"], null> extends { code: string } ? true : false
>;

// 让类型断言真的被 tsc 检查到（不产生运行时行为）
const typeChecks: [_StartFailureHasNoSentenceFields, _StopFailureHasNoSentenceFields, _ScreenshotFailureHasNoSentenceFields, _StatusErrorHasNoMessage, _ProbeGuidanceIsStructured, _ProbeIsolationReasonIsStructured, _EmergencyErrorIsStructured] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];
void typeChecks;

const here = dirname(fileURLToPath(import.meta.url));

describe("设置页 IPC 公共结果守卫", () => {
  test("start / stop 的内部兼容 error 在 IPC 边界被剥掉，只留 code + detail/params", () => {
    const internalStart = { ok: false as const, code: "bridge-exe-missing" as const, detail: "C:\\bridge.exe", error: "整句原文" };
    const internalStop = {
      ok: false as const,
      code: "backend-switch-stop-failed" as const,
      params: { backend: "wsb", causeCode: "start-failed" as const, causeDetail: "boom" },
      error: "整句原文",
    };
    const start = toPublicStartResult(internalStart);
    const stop = toPublicStopResult(internalStop);
    assert.deepEqual(start, { ok: false, code: "bridge-exe-missing", detail: "C:\\bridge.exe" });
    assert.deepEqual(stop, {
      ok: false,
      code: "backend-switch-stop-failed",
      params: { backend: "wsb", causeCode: "start-failed", causeDetail: "boom" },
    });
    for (const result of [start, stop]) {
      assert.equal("error" in result, false, "内部兼容 error 不得出现在 IPC 结果里");
    }
    assert.deepEqual(toPublicStartResult({ ok: true }), { ok: true });
    assert.deepEqual(toPublicStopResult({ ok: true }), { ok: true });
  });

  test("ipc.ts 的 start / stop handler 走剥离函数，且不再拼 emergency 整句", async () => {
    const src = await readFile(join(here, "ipc.ts"), "utf8");
    assert.match(src, /toPublicStartResult\(await controller\.start\(\)\)/);
    assert.match(src, /toPublicStopResult\(await controller\.stop\(\)\)/);
    assert.doesNotMatch(src, /cuTexts\(\)/, "ipc.ts 不再调 cuTexts 拼用户文案");
    assert.match(src, /error:\s*\{\s*code:\s*"not-wired"\s*\}/);
  });

  test("probe / status / screenshot 失败样本字段只有 code / detail / params", () => {
    const probe = {
      ready: false,
      guidance: [{ code: "home-edition" as const }],
      isolationSession: { available: false, reason: { code: "node-too-old" as const, detail: "24.14.0" } },
    };
    assert.deepEqual(Object.keys(probe.guidance[0]!), ["code"]);
    assert.deepEqual(Object.keys(probe.isolationSession.reason), ["code", "detail"]);
    const statusSamples: Array<Extract<SandboxStatus, { state: "error" }>> = [
      { state: "error", error: { code: "bridge-ready-timeout", params: { seconds: 180 } } },
    ];
    for (const sample of statusSamples) {
      assert.equal("message" in sample, false);
      assert.deepEqual(Object.keys(sample.error).sort(), ["code", "params"]);
    }
    const shot: ComputerUseScreenshotResult = { ok: false, code: "screenshot-failed", detail: "boom" };
    assert.equal("error" in shot, false);
  });
});
