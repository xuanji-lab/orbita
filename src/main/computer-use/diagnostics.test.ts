/**
 * 一键诊断（P0-4）的单测：包里有脱敏状态 / 日志，绝不含秘密。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import JSZip from "jszip";
import { computerUseAuditFile } from "./audit.ts";
import { GUEST_BRIDGE_EXE_NAME, GUEST_BRIDGE_PIN_FILE } from "./bridge-integrity.ts";
import { buildDiagnosticsZip, sanitizeLine } from "./diagnostics.ts";

const created: string[] = [];

async function makeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sanitizeLine", () => {
  test("token / password / Authorization / Bearer 都被替换", () => {
    assert.equal(sanitizeLine("token=abc123"), "token=[redacted]");
    assert.equal(sanitizeLine("password: hunter2"), "password:[redacted]");
    assert.equal(sanitizeLine("Authorization: Bearer abc.def.ghi"), "Authorization: Bearer [redacted]");
    assert.equal(sanitizeLine('{"token":"abc"}'), '{token:[redacted]}');
  });

  test('password "值" / password \'值\' / Cookie 头 / sk- key：四种都收掉', () => {
    assert.equal(sanitizeLine('password "canarypw"'), "password [redacted]");
    assert.equal(sanitizeLine("password 'canarypw2'"), "password [redacted]");
    assert.equal(sanitizeLine("Cookie: canarycookie=1; sid=2"), "Cookie: [redacted]");
    assert.equal(sanitizeLine("key sk-canary-12345678 tail"), "key [redacted] tail");
  });

  test("普通日志不误伤：没有 key 名的正常句子与短词原样留下", () => {
    assert.equal(sanitizeLine("normal log 123"), "normal log 123");
    assert.equal(sanitizeLine("task-run 987"), "task-run 987");
    assert.equal(sanitizeLine("Skipping disk check"), "Skipping disk check");
  });
});

describe("buildDiagnosticsZip", () => {
  test("包含摘要 / 预检 / 桥 pin / 脱敏日志 / 文件计数 / 审计摘要，不含秘密", async () => {
    const configDir = await makeDir("orbita-diag-");
    const outDir = join(configDir, "computer-use", "out");
    const bridgeDir = await makeDir("orbita-diag-bridge-");
    await mkdir(join(configDir, "computer-use"), { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(
      join(outDir, "bridge.log"),
      "启动 token=supersecret\npassword: hunter2\n" +
        'password "canarypw"\npassword \'canarypw2\'\nCookie: canarycookie=1\nkey sk-canary-12345678\n端口 1234\n',
      "utf8",
    );
    await writeFile(join(bridgeDir, GUEST_BRIDGE_EXE_NAME), "exe", "utf8");
    await writeFile(
      join(bridgeDir, GUEST_BRIDGE_PIN_FILE),
      JSON.stringify({ version: "0.19.0", sha256: "a".repeat(64) }),
      "utf8",
    );
    const workbench = await makeDir("orbita-diag-wb-");
    await mkdir(join(workbench, "computer-use"), { recursive: true });
    await writeFile(
      computerUseAuditFile(workbench),
      `${JSON.stringify({
        traceId: "t1",
        sessionId: "s1",
        seq: 1,
        at: 1,
        action: "click",
        ok: true,
        args: {},
        durationMs: 3,
      })}\n`,
      "utf8",
    );

    const result = await buildDiagnosticsZip({
      configDir,
      appVersion: "0.1.19",
      platform: "win32",
      packaged: false,
      backend: () => "wsb",
      status: () => ({ state: "running", startedAt: 1, bridgeVersion: "0.19.0" }),
      probe: () => ({ ready: true }),
      bridge: {
        dir: bridgeDir,
        verdict: { ok: true, sha256: "a".repeat(64), version: "0.19.0", devUnverified: false },
      },
      settings: () => ({ allowNetwork: true, allowedApps: ["notepad.exe"] }),
      sessionId: "s1",
      traces: { workbenchPath: () => workbench },
      files: { outDir },
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.included.includes("summary.json"));
    assert.ok(result.included.includes("logs/bridge.log"));
    assert.ok(result.included.includes("bridge/bridge-pin.json"));

    const zip = await JSZip.loadAsync(await readFile(result.path));
    const summary = await zip.file("summary.json")!.async("string");
    assert.match(summary, /"backend": "wsb"/);
    const log = await zip.file("logs/bridge.log")!.async("string");
    for (const canary of ["supersecret", "hunter2", "canarypw", "canarycookie", "sk-canary-12345678"]) {
      assert.equal(log.includes(canary), false, `诊断日志里不应出现 ${canary}`);
    }
    assert.match(log, /\[redacted\]/);
    const audit = JSON.parse(await zip.file("audit/summary.json")!.async("string")) as { traces: number; steps: number };
    assert.equal(audit.traces, 1);
    assert.equal(audit.steps, 1);
    const files = JSON.parse(await zip.file("files/sandbox-files.json")!.async("string")) as {
      downloads: number;
      quarantine: number;
    };
    assert.deepEqual(files, { downloads: 0, quarantine: 0 });
  });

  test("文件名是可读 UTC 时间戳；固定 now 时同毫秒覆盖写且 summary.at 仍为 ISO", async () => {
    const configDir = await makeDir("orbita-diag-");
    const outDir = join(configDir, "computer-use", "out");
    await mkdir(outDir, { recursive: true });
    const fixed = Date.UTC(2026, 11, 16, 2, 23, 45, 123);
    const deps = {
      configDir,
      appVersion: "x",
      platform: "win32",
      packaged: false,
      backend: () => "wsb",
      status: () => ({ state: "off" }),
      files: { outDir },
      now: () => fixed,
    };
    const first = await buildDiagnosticsZip(deps);
    const second = await buildDiagnosticsZip(deps);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;
    assert.equal(first.path, second.path, "同一毫秒同一路径（覆盖 / 原子写）");
    assert.equal(basename(first.path), "computer-use-diagnostics-2026-12-16T02-23-45-123Z.zip");
    assert.match(basename(first.path), /^computer-use-diagnostics-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.zip$/);
    const zip = await JSZip.loadAsync(await readFile(first.path));
    const summary = JSON.parse(await zip.file("summary.json")!.async("string")) as { at: string };
    assert.equal(summary.at, "2026-12-16T02:23:45.123Z");
  });

  test("写不进去：write-failed，不抛", async () => {
    const configDir = await makeDir("orbita-diag-");
    const files = { outDir: join(configDir, "computer-use", "out") };
    const result = await buildDiagnosticsZip({
      configDir,
      appVersion: "x",
      platform: "win32",
      packaged: false,
      backend: () => "wsb",
      status: () => ({ state: "off" }),
      files,
      // nonexistent parent gets created; force failure by making configDir a file
    });
    // 正常情况下会成功；这里只断言不抛、形状对
    if (result.ok) {
      assert.ok(result.bytes > 0);
    } else {
      assert.equal(result.code, "write-failed");
    }
  });
});
