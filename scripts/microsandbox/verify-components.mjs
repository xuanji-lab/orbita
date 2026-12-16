#!/usr/bin/env node
/**
 * 发布前组件校验：msb / libkrunfw / 模板 manifest 的哈希与健康状态。
 *
 * 用法（仓库根）：
 *   node scripts/microsandbox/verify-components.mjs
 *   node scripts/microsandbox/verify-components.mjs --root D:\path\to\microsandbox
 *   node scripts/microsandbox/verify-components.mjs --msb C:\path\msb.exe --home C:\path\msb-home
 *
 * 输出：**只往 stdout 打一份 JSON**（人读也行，机器读也行）；退出码 0 = 可发布，1 = 不可发布。
 * JSON 里带每个组件的实测哈希与 manifest 里记的期望值，发布记录可以直接存这份输出。
 *
 * 纪律：
 *   - 只读：不下载、不构建、不启动实例、不删模板；
 *   - 复用运行时同一份 manifest 读取与哈希实现（`src/main/computer-use/`），不在这里
 *     再写一遍字段规则——两份规则迟早会分叉；
 *   - 路径 / 哈希不是 secrets，但也不打模板里的包清单之外的内容。
 */
import path from "node:path";
import process from "node:process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  MICROSANDBOX_TEMPLATE_NAME,
  createMsbRunner,
  filePresent,
  parseMsbVersion,
  sha256File,
  snapshotListed,
} from "../../src/main/computer-use/microsandbox-msb.ts";
import { readTemplateManifest } from "../../src/main/computer-use/microsandbox-template.ts";
import {
  compareBridgeVersions,
  parseBridgeVersion,
  REQUIRED_GUEST_FILES,
  sha256Of,
} from "./guest-payload.mjs";

const TEMPLATE = MICROSANDBOX_TEMPLATE_NAME;

/** 与运行时同一条路径规则（scripts 里不 import electron） */
export function resolvePaths(options = {}) {
  const appData =
    process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? "", "AppData", "Roaming");
  const root = options.root ?? process.env.ORBITA_MSB_ROOT ?? path.join(appData, "orbita", "microsandbox");
  const home = options.home ?? process.env.ORBITA_MSB_HOME ?? path.join(root, "msb-home");
  const msb = options.msb ?? process.env.ORBITA_MSB_PATH ?? path.join(root, "bin", "msb.exe");
  return {
    root,
    home,
    msb,
    libkrunfw: path.join(path.dirname(msb), "libkrunfw.dll"),
    templateManifest: path.join(home, "templates", TEMPLATE, "manifest.json"),
  };
}

/**
 * 仓库 `guest/` 的现状。why：模板 manifest 里的摘要只能和**源码现在的样子**比——
 * 差值就是「模板里烤的不是这份 guest」（旧模板、漏拷、拷错）的证据。
 */
async function readGuestSource(dir, names) {
  const hashes = {};
  const missing = [];
  let bridgeSource = null;
  for (const name of names) {
    let bytes;
    try {
      bytes = await readFile(path.join(dir, name));
    } catch {
      missing.push(name);
      continue;
    }
    hashes[name] = sha256Of(bytes);
    if (name === "bridge.py") bridgeSource = bytes.toString("utf8");
  }
  return {
    dir,
    hashes,
    missing,
    bridgeVersion: bridgeSource === null ? null : parseBridgeVersion(bridgeSource),
    displayProbe: bridgeSource !== null && /\bdisplay_probe\b/.test(bridgeSource),
  };
}

/**
 * 校验。`deps.runMsb(args, options)` 可注入（单测不 spawn 真 msb）；
 * `deps.guestDir` 也可注入（单测不用仓库真实 guest/）。
 * 返回 { ok, paths, msb, libkrunfw, template, guestSource, issues }。
 */
export async function verifyMicrosandboxComponents(deps) {
  const paths = deps.paths;
  const platform = deps.platform ?? process.platform;
  const runMsb = deps.runMsb ?? (async () => ({ ok: false, stdout: "", stderr: "no runner" }));
  const issues = [];

  const manifestRead = readTemplateManifest(paths.templateManifest);
  const manifest = manifestRead.ok ? manifestRead.manifest : null;
  if (!manifestRead.ok) {
    issues.push({
      code: `template-${manifestRead.error}`,
      facts: { manifestPath: paths.templateManifest, detail: manifestRead.detail },
    });
  } else if (manifest !== null && manifest.health.status !== "passed") {
    issues.push({
      code: "template-unhealthy",
      facts: {
        manifestPath: paths.templateManifest,
        status: manifest.health.status,
        checkedAt: manifest.health.checkedAt,
        detail: manifest.health.detail ?? "",
      },
    });
  }

  if (platform !== "win32") {
    issues.push({ code: "unsupported-platform", facts: { platform } });
  }

  // ---- guest 载荷：模板里烤的是不是仓库这份 guest/（旧模板没有 `guest` 段，必拦） ----
  const guestDir = deps.guestDir ?? path.join(import.meta.dirname, "guest");
  const recordedGuest = manifest?.guest ?? null;
  const guestNames = [
    ...new Set([...REQUIRED_GUEST_FILES, ...Object.keys(recordedGuest?.files ?? {})]),
  ].sort();
  const guestSource = await readGuestSource(guestDir, guestNames);
  if (guestSource.missing.length > 0) {
    issues.push({ code: "guest-source-missing", facts: { dir: guestDir, files: guestSource.missing } });
  }
  if (guestSource.bridgeVersion === null && !guestSource.missing.includes("bridge.py")) {
    issues.push({
      code: "guest-source-version-unreadable",
      facts: { file: path.join(guestDir, "bridge.py"), detail: "读不到 BRIDGE_VERSION" },
    });
  }
  if (guestSource.bridgeVersion !== null && guestSource.displayProbe !== true) {
    issues.push({
      code: "guest-source-no-display-probe",
      facts: { file: path.join(guestDir, "bridge.py"), detail: "没有 display_probe：X 死时 /health 会假绿" },
    });
  }
  if (manifest !== null) {
    if (recordedGuest === null) {
      issues.push({
        code: "template-guest-unrecorded",
        facts: {
          manifestPath: paths.templateManifest,
          detail: "manifest 没有 guest 摘要（旧模板），用 build-template 重建后再发版",
        },
      });
    } else {
      for (const name of REQUIRED_GUEST_FILES) {
        if (recordedGuest.files[name] === undefined) {
          issues.push({ code: "template-guest-file-missing", facts: { name } });
        }
      }
      for (const [name, digest] of Object.entries(recordedGuest.files)) {
        const expected = guestSource.hashes[name];
        if (expected === undefined) {
          issues.push({ code: "template-guest-unknown-file", facts: { name, recorded: digest } });
        } else if (digest !== expected) {
          issues.push({ code: "template-guest-hash-mismatch", facts: { name, expected, actual: digest } });
        }
      }
      if (guestSource.bridgeVersion !== null) {
        const order = compareBridgeVersions(recordedGuest.bridgeVersion, guestSource.bridgeVersion);
        if (order === null) {
          issues.push({
            code: "template-guest-version-unreadable",
            facts: { actual: recordedGuest.bridgeVersion, expected: guestSource.bridgeVersion },
          });
        } else if (order < 0) {
          issues.push({
            code: "template-guest-bridge-outdated",
            facts: { expected: guestSource.bridgeVersion, actual: recordedGuest.bridgeVersion },
          });
        }
      }
    }
  }

  const msbPresent = filePresent(paths.msb);
  const msbSha256 = msbPresent ? await sha256File(paths.msb) : null;
  const expectedMsbSha256 = manifest?.msbSha256 ?? null;
  if (!msbPresent) {
    issues.push({ code: "msb-missing", facts: { path: paths.msb } });
  } else if (msbSha256 === null) {
    issues.push({ code: "msb-hash-unreadable", facts: { path: paths.msb } });
  } else if (expectedMsbSha256 !== null && msbSha256 !== expectedMsbSha256) {
    issues.push({ code: "msb-hash-mismatch", facts: { expected: expectedMsbSha256, actual: msbSha256 } });
  }

  const libkrunfwPresent = filePresent(paths.libkrunfw);
  const libkrunfwSha256 = libkrunfwPresent ? await sha256File(paths.libkrunfw) : null;
  const expectedLibkrunfwSha256 = manifest?.libkrunfwSha256 ?? null;
  if (!libkrunfwPresent) {
    issues.push({ code: "libkrunfw-missing", facts: { path: paths.libkrunfw } });
  } else if (libkrunfwSha256 === null) {
    issues.push({ code: "libkrunfw-hash-unreadable", facts: { path: paths.libkrunfw } });
  } else if (expectedLibkrunfwSha256 !== null && libkrunfwSha256 !== expectedLibkrunfwSha256) {
    issues.push({
      code: "libkrunfw-hash-mismatch",
      facts: { expected: expectedLibkrunfwSha256, actual: libkrunfwSha256 },
    });
  }

  let msbVersion = null;
  let snapshotFound = false;
  let snapshotDetail = null;
  if (msbPresent) {
    const versionReply = await runMsb(["--version"], { timeoutMs: 10_000 });
    msbVersion = versionReply.ok ? parseMsbVersion(`${versionReply.stdout}\n${versionReply.stderr}`) : null;
    if (msbVersion === null) {
      issues.push({
        code: "msb-version-unreadable",
        facts: { path: paths.msb, detail: tail(versionReply) },
      });
    } else if (manifest !== null && manifest.msbVersion !== msbVersion) {
      issues.push({ code: "msb-version-mismatch", facts: { expected: manifest.msbVersion, actual: msbVersion } });
    }
    if (manifest !== null) {
      const listReply = await runMsb(["snapshot", "list", "--format", "json"], { timeoutMs: 20_000 });
      snapshotFound = listReply.ok && snapshotListed(`${listReply.stdout}\n${listReply.stderr}`, manifest.snapshot);
      if (!snapshotFound) {
        snapshotDetail = tail(listReply);
        issues.push({
          code: "template-snapshot-missing",
          facts: { snapshot: manifest.snapshot, detail: snapshotDetail },
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    platform,
    paths,
    msb: {
      path: paths.msb,
      present: msbPresent,
      version: msbVersion,
      sha256: msbSha256,
      expectedSha256: expectedMsbSha256,
      match: msbSha256 !== null && expectedMsbSha256 !== null ? msbSha256 === expectedMsbSha256 : null,
    },
    libkrunfw: {
      path: paths.libkrunfw,
      present: libkrunfwPresent,
      sha256: libkrunfwSha256,
      expectedSha256: expectedLibkrunfwSha256,
      match:
        libkrunfwSha256 !== null && expectedLibkrunfwSha256 !== null
          ? libkrunfwSha256 === expectedLibkrunfwSha256
          : null,
    },
    template: {
      manifestPath: paths.templateManifest,
      present: manifestRead.ok,
      healthy: manifest !== null && manifest.health.status === "passed",
      template: manifest?.template ?? null,
      snapshot: manifest?.snapshot ?? null,
      snapshotListed: snapshotFound,
      checkedAt: manifest?.health.checkedAt ?? null,
      bridgeVersion: manifest?.bridgeVersion ?? null,
      guestBridgeVersion: recordedGuest?.bridgeVersion ?? null,
      guestFiles: recordedGuest?.files ?? null,
      detail: snapshotDetail,
    },
    guestSource: {
      dir: guestDir,
      required: REQUIRED_GUEST_FILES,
      bridgeVersion: guestSource.bridgeVersion,
      displayProbe: guestSource.displayProbe,
      missing: guestSource.missing,
      files: guestSource.hashes,
    },
    issues,
  };
}

function tail(reply) {
  return `${reply.stderr ?? ""}${reply.stdout ?? ""}`.trim().slice(-300);
}

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    const name = key.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} 需要一个值`);
    out[name] = value;
    index += 1;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const paths = resolvePaths({
    ...(args.root === undefined ? {} : { root: args.root }),
    ...(args.msb === undefined ? {} : { msb: args.msb }),
    ...(args.home === undefined ? {} : { home: args.home }),
  });
  const runner = createMsbRunner({ msbPath: paths.msb, home: paths.home });
  const report = await verifyMicrosandboxComponents({
    paths,
    runMsb: (argv, options) => runner.run(argv, options),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.ok ? 0 : 1);
}

const self = fileURLToPath(import.meta.url);
const launchedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]).toLowerCase() === path.resolve(self).toLowerCase();

if (launchedDirectly) {
  main().catch((cause) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exit(1);
  });
}
