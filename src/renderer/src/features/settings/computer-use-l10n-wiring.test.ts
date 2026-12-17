/**
 * H5 阶段 1 的 renderer 接线门：设置页的错误 / 指引按当前 locale 从原因码现算文案，
 * 切语言时不重新向主进程取旧句子（主进程结果里已不含用户可读长句）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const settingsFile = join(here, "SettingsView.tsx");

describe("设置页电脑使用文案的运行期语言切换（H5 阶段 1）", () => {
  test("安全组急停状态只取一次，文案由 emergencyErrorMessage 按 locale 现算", async () => {
    const src = await readFile(settingsFile, "utf8");
    const guard = src.slice(src.indexOf("function GuardGroup()"));
    const body = guard.slice(0, guard.indexOf("\n}\n"));
    assert.match(body, /emergencyStopState\(\)/);
    assert.match(body, /emergencyErrorMessage\(state\.error/);
    assert.doesNotMatch(body, /\[locale\]/, "切语言不应重新向主进程取急停状态");
    assert.doesNotMatch(body, /state\.error \?\? ""/, "不把主进程 error 原文塞进界面句");
    assert.doesNotMatch(body, /读取热键状态失败（/, "硬编码中文失败句也要走文案表");
  });

  test("能力检测结果只取一次，guidance / L2b 原因按 locale 映射，不随语言重跑探针", async () => {
    const src = await readFile(settingsFile, "utf8");
    const probe = src.slice(src.indexOf("function ProbeGroup("));
    const body = probe.slice(0, probe.indexOf("\n  const visual"));
    assert.match(body, /\.probe\(\)/);
    assert.doesNotMatch(body, /\[locale\]/, "切语言不应重新探测主进程");
    assert.match(probe, /probeVisual\(props\.result, locale\)/);
    assert.match(probe, /isolationReasonMessage\(/);
    assert.doesNotMatch(probe, /\{props\.result\.isolationSession\.reason\}/, "不原样展示主进程 reason");
  });

  test("设置页 actionError / status.error / 截图失败按当前 locale 现算文案", async () => {
    const src = await readFile(settingsFile, "utf8");
    assert.match(src, /failureMessage\(actionError, locale\)/);
    assert.match(src, /failureMessage\(status\.error, locale\)/);
    assert.match(src, /failureMessage\(shot\.failure, locale\)/);
    assert.doesNotMatch(src, /status\.message/);
    const runAt = src.indexOf('const run = (action: "start" | "stop")');
    assert.ok(runAt > 0);
    const runBody = src.slice(runAt, runAt + 1200);
    assert.doesNotMatch(runBody, /result\.error/);
    assert.doesNotMatch(runBody, /cause instanceof Error \? cause\.message/);
  });

  test("新增文案中英成对存在（急停读失败 / 全局待答提示 / H5 新增）", async () => {
    const zh = await readFile(join(here, "..", "..", "messages-zh.ts"), "utf8");
    const en = await readFile(join(here, "..", "..", "messages-en.ts"), "utf8");
    for (const key of [
      "emergencyReadFailed",
      "consentInboxLabel",
      "consentInboxTitle",
      "consentInboxCurrent",
      "consentInboxOpen",
    ]) {
      assert.match(zh, new RegExp(`${key}:`), `zh 缺 ${key}`);
      assert.match(en, new RegExp(`${key}:`), `en 缺 ${key}`);
    }
  });
});
