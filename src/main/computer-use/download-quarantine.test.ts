/**
 * 下载收尾（MOTW + 高风险隔离）的宿主侧单测。
 *
 * 这些用例只在 Windows 上跑真实 ADS：`applyDownloadQuarantine` 在其它平台直接放行
 * （开发机 / CI 的 POSIX 上没有 Zone.Identifier，也不该把文件判成隔离）。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COMPUTER_USE_DOWNLOAD_MAX_BYTES,
  COMPUTER_USE_HIGH_RISK_DOWNLOAD_EXTENSIONS,
  MOTW_ZONE_IDENTIFIER,
  applyDownloadQuarantine,
  downloadSizeAllowed,
  isHighRiskDownloadName,
  quarantinePathFor,
} from "./download-quarantine.ts";

const isWindows = process.platform === "win32";

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "orbita-download-q-"));
}

describe("下载大小 / 类型策略（纯函数）", () => {
  test("大小上限是包含边界的明确常量", () => {
    assert.equal(downloadSizeAllowed(0), true);
    assert.equal(downloadSizeAllowed(COMPUTER_USE_DOWNLOAD_MAX_BYTES), true);
    assert.equal(downloadSizeAllowed(COMPUTER_USE_DOWNLOAD_MAX_BYTES + 1), false);
    assert.equal(downloadSizeAllowed(-1), false);
    assert.equal(downloadSizeAllowed(Number.NaN), false);
    assert.equal(downloadSizeAllowed(Number.POSITIVE_INFINITY), false);
  });

  test("高风险类型名单覆盖任务点名的扩展名（大小写不敏感）", () => {
    for (const ext of [".exe", ".msi", ".bat", ".cmd", ".ps1", ".js", ".vbs", ".scr", ".lnk", ".jar", ".apk", ".dll"]) {
      assert.ok(COMPUTER_USE_HIGH_RISK_DOWNLOAD_EXTENSIONS.includes(ext as never), ext);
      assert.equal(isHighRiskDownloadName(`report${ext.toUpperCase()}`), true, ext);
    }
    assert.equal(isHighRiskDownloadName("paper.pdf"), false);
    assert.equal(isHighRiskDownloadName("archive.zip"), false);
    assert.equal(isHighRiskDownloadName("no-extension"), false);
  });

  test("隔离落点在同一个下载标签目录下的 quarantine/，并带时间戳防重名", { skip: !isWindows && "Windows only" }, () => {
    const file = path.join("C:\\tmp\\downloads\\run1", "setup.exe");
    assert.equal(quarantinePathFor(file, 1234), path.join("C:\\tmp\\downloads\\run1", "quarantine", "1234-setup.exe"));
  });
});

describe("applyDownloadQuarantine（Windows：真实 ADS）", () => {
  test("普通文件留在原处并写入 Zone.Identifier", { skip: !isWindows && "Windows only" }, async () => {
    const dir = tempDir();
    const file = path.join(dir, "paper.pdf");
    writeFileSync(file, "pdf bytes");
    try {
      const outcome = await applyDownloadQuarantine(file);
      assert.equal(outcome.action, "allowed");
      assert.equal(outcome.path, file);
      assert.equal(existsSync(file), true);
      assert.equal(readFileSync(`${file}:Zone.Identifier`, "utf8"), MOTW_ZONE_IDENTIFIER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("高风险类型移进 quarantine/ 并仍写 MOTW", { skip: !isWindows && "Windows only" }, async () => {
    const dir = tempDir();
    const file = path.join(dir, "setup.EXE");
    writeFileSync(file, "MZ");
    try {
      const outcome = await applyDownloadQuarantine(file);
      assert.equal(outcome.action, "quarantined");
      assert.equal(outcome.reason, "high-risk-type");
      assert.equal(existsSync(file), false);
      assert.equal(outcome.path.startsWith(path.join(dir, "quarantine")), true);
      assert.equal(existsSync(outcome.path), true);
      assert.equal(readFileSync(`${outcome.path}:Zone.Identifier`, "utf8"), MOTW_ZONE_IDENTIFIER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("MOTW 写失败是 fail-closed：文件被隔离，reason = motw-failed", { skip: !isWindows && "Windows only" }, async () => {
    const dir = tempDir();
    const file = path.join(dir, "notes.pdf");
    writeFileSync(file, "pdf bytes");
    try {
      const outcome = await applyDownloadQuarantine(file, async () => {
        throw new Error("ADS denied");
      });
      assert.equal(outcome.action, "quarantined");
      assert.equal(outcome.reason, "motw-failed");
      assert.equal(existsSync(file), false);
      assert.equal(existsSync(outcome.path), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
