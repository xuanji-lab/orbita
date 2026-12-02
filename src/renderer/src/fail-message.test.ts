import { deepStrictEqual, doesNotMatch, match } from "node:assert/strict";
import { describe, test } from "node:test";
import { en } from "./messages-en.ts";
import { zh } from "./messages-zh.ts";
import { failMessage, technicalDetail } from "./fail-message.ts";
import { UI_FAILURE_PREFIX } from "../../shared/failure.ts";

/**
 * 主进程失败 → 界面文案的三条规则（2026-12-02 验收）：
 * 1. 结构化失败（原因码 + 事实）→ 按 code 查 messages 拼句；
 * 2. 不含 CJK 的技术英文 → 原样显示（剥掉 Electron 的 reject 包装）；
 * 3. 含 CJK / 认不出 → 通用文案，原文只进 console（运行时网）。
 */
describe("failMessage —— 主进程失败的唯一出口", () => {
  test("结构化失败：zh 逐字不变、en 新写", () => {
    deepStrictEqual(failMessage({ code: "attach-missing", path: "D:\gone" }, zh, "zh"), "附加目录不存在：D:\gone");
    deepStrictEqual(failMessage({ code: "attach-not-directory", path: "D:\file.txt" }, zh, "zh"), "附加目录不是文件夹：D:\file.txt");
    deepStrictEqual(failMessage({ code: "workspace-missing", workspaceId: "w-1" }, zh, "zh"), "工作区不存在：w-1");
    deepStrictEqual(failMessage({ code: "attach-missing", path: "D:\gone" }, en, "en"), "The folder no longer exists: D:\gone");
    deepStrictEqual(failMessage({ code: "workspace-missing", workspaceId: "w-1" }, en, "en"), "That workspace no longer exists: w-1");
  });

  test("跨 IPC 的结构化失败：前缀 + JSON 活在 message 里，仍按 code 拼句", () => {
    // Electron 的 invoke 拒绝只保留 message，所以 UiFailureError 把码装进 message；
    // renderer 拿到的是套了 "Error invoking remote method …" 包装的同一行
    const wrapped = new Error(
      `Error invoking remote method 'terminal:create': Error: ${UI_FAILURE_PREFIX}{"code":"terminal-start-timeout"}`,
    );
    deepStrictEqual(failMessage(wrapped, zh, "zh"), "终端启动超时");
    deepStrictEqual(failMessage(wrapped, en, "en"), "the terminal did not start in time");
    // 参数一起过 IPC
    const withParam = new Error(`${UI_FAILURE_PREFIX}{"code":"attach-missing","path":"D:\gone"}`);
    deepStrictEqual(failMessage(withParam, en, "en"), "The folder no longer exists: D:\gone");
    // 前缀后不是合法 JSON / 码不认识：当普通文本，不猜
    deepStrictEqual(failMessage(new Error(`${UI_FAILURE_PREFIX}not-json`), en, "en"), `${UI_FAILURE_PREFIX}not-json`);
  });

  test("技术英文原样显示（剥掉 IPC 包装），不误判成失败码", () => {
    deepStrictEqual(failMessage(new Error("HTTP 404: latest.yml not found"), zh, "zh"), "HTTP 404: latest.yml not found");
    deepStrictEqual(
      failMessage(new Error("Error invoking remote method 'fs:read': Error: ENOENT: no such file"), en, "en"),
      "ENOENT: no such file",
    );
    // Node 的 fs 错误也带 code，不能被当成我们的原因码
    const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    deepStrictEqual(failMessage(enoent, zh, "zh"), "ENOENT: no such file");
  });

  test("含 CJK：通用文案 + 原文只进 console（英文界面的运行时网）", (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    deepStrictEqual(failMessage(new Error("工作区不存在：x"), zh, "zh"), "操作失败");
    deepStrictEqual(failMessage(new Error("工作区不存在：x"), en, "en"), "Something went wrong");
    deepStrictEqual(failMessage("中文", en, "en"), "Something went wrong");
    match(String(logged.mock.calls[0]?.arguments[0] ?? ""), /\[i18n\]/);
    match(String(logged.mock.calls[0]?.arguments[0] ?? ""), /工作区不存在/);
  });

  test("空消息 / 非 Error：通用文案", () => {
    deepStrictEqual(failMessage(new Error("   "), zh, "zh"), "操作失败");
    deepStrictEqual(failMessage(undefined, en, "en"), "Something went wrong");
  });

  test("technicalDetail：无 CJK 原样、含 CJK 丢弃并记日志", (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    deepStrictEqual(technicalDetail("HTTP 403: rate limit", "en", "updater"), "HTTP 403: rate limit");
    deepStrictEqual(technicalDetail("更新包是 0 字节。", "en", "updater"), null);
    doesNotMatch(String(logged.mock.calls[0]?.arguments[0] ?? ""), /^$/);
    match(String(logged.mock.calls[0]?.arguments[0] ?? ""), /updater/);
  });
});
