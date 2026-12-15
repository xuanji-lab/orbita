/**
 * H5 窄修的 renderer 接线门：设置页在界面语言变化时重新取「现在这句话」，
 * 不把启动时拿到的整句留在旧语言上。主进程侧每次现取在 emergency-stop.test.ts 里测；
 * 真实 Electron/CDP 的两种方向切换另做。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const settingsFile = join(here, "SettingsView.tsx");

describe("设置页电脑使用文案的运行期语言切换", () => {
  test("安全组急停状态在 locale 变化时重新向主进程取一次（冲突句跟随语言）", async () => {
    const src = await readFile(settingsFile, "utf8");
    const guard = src.slice(src.indexOf("function GuardGroup()"));
    const body = guard.slice(0, guard.indexOf("\n}\n"));
    assert.match(body, /const locale = useLocale\(\)/);
    assert.match(body, /emergencyStopState\(\)/);
    assert.match(body, /\[locale\]/);
    assert.doesNotMatch(body, /读取热键状态失败（/, "硬编码中文失败句也要走文案表");
  });

  test("能力检测 / MXC 探测原因在 locale 变化时按新语言重取（OS 原文保持原样）", async () => {
    const src = await readFile(settingsFile, "utf8");
    const probe = src.slice(src.indexOf("function ProbeGroup("));
    const body = probe.slice(0, probe.indexOf("\n  const visual"));
    assert.match(body, /const locale = useLocale\(\)/);
    assert.match(body, /\.probe\(\)/);
    assert.match(body, /\[locale\]/);
  });

  test("新增文案中英成对存在（急停读失败 / 全局待答提示）", async () => {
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
