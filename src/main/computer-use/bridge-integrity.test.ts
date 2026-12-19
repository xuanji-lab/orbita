/**
 * 桥完整性（P0-5）的单测：哈希 / 版本 / 开发未校验 / 打包拒绝。
 * 全部在临时目录里跑，不碰真桥、不碰 Electron。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import {
  GUEST_BRIDGE_EXE_NAME,
  GUEST_BRIDGE_PIN_FILE,
  announcedVersionAcceptable,
  sha256File,
  verifyBridge,
} from "./bridge-integrity.ts";

const created: string[] = [];

async function tempBridge(bytes = "fake-bridge"): Promise<{ dir: string; sha256: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-bridge-"));
  created.push(dir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, GUEST_BRIDGE_EXE_NAME), bytes, "utf8");
  return { dir, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function writePin(dir: string, pin: { version: string; sha256: string }): Promise<void> {
  await writeFile(join(dir, GUEST_BRIDGE_PIN_FILE), JSON.stringify(pin), "utf8");
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("verifyBridge", () => {
  test("missing：没有 exe 就是 missing，不去算哈希", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-bridge-"));
    created.push(dir);
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: true });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.equal(verdict.reason, "missing");
  });

  test("pin 一致 + 版本够：通过，不是 devUnverified", async () => {
    const { dir, sha256 } = await tempBridge();
    await writePin(dir, { version: "0.19.0", sha256 });
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: true });
    assert.equal(verdict.ok, true);
    if (verdict.ok) {
      assert.equal(verdict.sha256, sha256);
      assert.equal(verdict.version, "0.19.0");
      assert.equal(verdict.devUnverified, false);
    }
  });

  test("哈希不一致：拒绝（被替换的桥）", async () => {
    const { dir } = await tempBridge();
    await writePin(dir, { version: "0.19.0", sha256: "0".repeat(64) });
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: false });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.equal(verdict.reason, "pinned-mismatch");
  });

  test("版本太旧：拒绝（pin 自报 0.18.0）", async () => {
    const { dir, sha256 } = await tempBridge();
    await writePin(dir, { version: "0.18.0", sha256 });
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: true });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.equal(verdict.reason, "version-too-old");
  });

  test("开发构建没有 pin：通过但显式 devUnverified", async () => {
    const { dir, sha256 } = await tempBridge();
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: false });
    assert.equal(verdict.ok, true);
    if (verdict.ok) {
      assert.equal(verdict.sha256, sha256);
      assert.equal(verdict.devUnverified, true);
    }
  });

  test("打包版没有 pin 也没有签名验证器：拒绝（不静默放行）", async () => {
    const { dir } = await tempBridge();
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: true });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.equal(verdict.reason, "unpinned");
  });

  test("打包版没有 pin 但有有效签名：通过", async () => {
    const { dir, sha256 } = await tempBridge();
    const verdict = await verifyBridge({
      bridgeDir: dir,
      packaged: true,
      signatureValid: async () => true,
    });
    assert.equal(verdict.ok, true);
    if (verdict.ok) assert.equal(verdict.sha256, sha256);
  });

  test("打包版签名无效：拒绝", async () => {
    const { dir } = await tempBridge();
    const verdict = await verifyBridge({
      bridgeDir: dir,
      packaged: true,
      signatureValid: async () => false,
    });
    assert.equal(verdict.ok, false);
    if (!verdict.ok) assert.equal(verdict.reason, "signature-invalid");
  });

  test("坏 pin（半截 JSON / 哈希形状不对）当作没有 pin", async () => {
    const { dir } = await tempBridge();
    await writeFile(join(dir, GUEST_BRIDGE_PIN_FILE), "{nope", "utf8");
    const verdict = await verifyBridge({ bridgeDir: dir, packaged: false });
    assert.equal(verdict.ok, true);
    if (verdict.ok) assert.equal(verdict.devUnverified, true);
  });

  test("sha256File 与文件内容一致", async () => {
    const { dir, sha256 } = await tempBridge("hello");
    assert.equal(await sha256File(join(dir, GUEST_BRIDGE_EXE_NAME)), createHash("sha256").update("hello").digest("hex"));
    assert.notEqual(sha256, "");
  });
});

describe("announcedVersionAcceptable", () => {
  test("空版本：拒绝（桥没自报）", () => {
    assert.equal(announcedVersionAcceptable(""), false);
  });
  test("明确低于最低版本：拒绝", () => {
    assert.equal(announcedVersionAcceptable("0.18.0"), false);
    assert.equal(announcedVersionAcceptable("0.9.9"), false);
  });
  test("够新：通过", () => {
    assert.equal(announcedVersionAcceptable("0.19.0"), true);
    assert.equal(announcedVersionAcceptable("1.0.0"), true);
  });
  test("非 semver（单测 / 开发自报）：不拿它判旧", () => {
    assert.equal(announcedVersionAcceptable("test"), true);
  });
});
