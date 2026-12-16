#!/usr/bin/env node
/**
 * Orbita Linux 桌面模板构建（microsandbox / msb）。
 *
 * 用法（在仓库根）：
 *   node scripts/microsandbox/build-template.mjs --msb C:\path\to\msb.exe
 *   ORBITA_MSB_PATH=... node scripts/microsandbox/build-template.mjs
 *
 * 产出（都在 MSB_HOME 下）：
 *   snapshots/<template>           msb snapshot 组
 *   templates/<template>/manifest.json
 *
 * 纪律：
 *   - 不写系统 PATH、不装服务、不提权；MSB_HOME 由本脚本显式指定；
 *   - 模板构建与健康检查都只按**自己的实例名**停/删，绝不按进程名杀；
 *   - 健康检查失败不写「passed」，并以非 0 退出（失败模板不进入可用列表）。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { hashGuestFiles, listGuestFiles, parseBridgeVersion, REQUIRED_GUEST_FILES } from "./guest-payload.mjs";

const REQUIRED_PACKAGES = [
  "xvfb",
  "openbox",
  "chromium",
  "xdotool",
  "xclip",
  "maim",
  "fonts-wqy-zenhei",
  "procps",
  "curl",
  "ca-certificates",
  "dbus-x11",
  "python3",
  "x11vnc",
  "novnc",
  "websockify",
  "ffmpeg",
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const name = key.slice(2);
    if (name === "keep") {
      out.keep = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} 需要一个值`);
    out[name] = value;
    i += 1;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const appData = process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? "", "AppData", "Roaming");
const root = path.join(appData, "orbita", "microsandbox");
const home = args.home ?? process.env.ORBITA_MSB_HOME ?? path.join(root, "msb-home");
const msb = args.msb ?? process.env.ORBITA_MSB_PATH ?? path.join(root, "bin", "msb.exe");
const template = args.template ?? "orbita-linux-desktop";
const image = args.image ?? process.env.ORBITA_MSB_BASE_IMAGE ?? "docker.1ms.run/library/debian:bookworm-slim";
const manifestFile = path.join(home, "templates", template, "manifest.json");
const buildName = `orbita-tpl-build-${Date.now().toString(36)}`;
const healthName = `orbita-tpl-health-${Date.now().toString(36)}`;

function log(message) {
  process.stdout.write(`[template] ${message}\n`);
}

function run(command, argv, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, {
      windowsHide: true,
      env: { ...process.env, ...(options.env ?? {}) },
      cwd: options.cwd,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-2_000_000);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000_000);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} ${argv.join(" ")} 超时（${timeoutMs} ms）\n${stderr.slice(-2000)}`));
    }, timeoutMs);
    child.on("error", (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} ${argv.join(" ")} 退出码 ${code}\n${stderr.slice(-3000)}\n${stdout.slice(-3000)}`));
    });
  });
}

function msbRun(argv, timeoutMs = 120_000) {
  return run(msb, argv, { timeoutMs, env: { MSB_HOME: home } });
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

function request(method, port, pathname, body, token) {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
          ...(payload === undefined
            ? {}
            : { "Content-Type": "application/json", "Content-Length": String(payload.length) }),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed = null;
          try {
            parsed = JSON.parse(raw.toString("utf8"));
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, text: raw.toString("utf8"), json: parsed });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(30_000, () => req.destroy(new Error("http timeout")));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function readBridgeToken(name) {
  const reply = await msbRun(["exec", name, "--", "/bin/sh", "-c", "cat /tmp/orbita-run/bridge.token"], 30_000);
  const token = reply.stdout.trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw new Error(`guest 桥没有写出 token：${reply.stderr.slice(-300)}`);
  return token;
}

async function waitHealth(port, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const reply = await request("GET", port, "/health");
      if (reply.status === 200 && reply.json?.ok === true) return reply.json;
      last = reply.text;
    } catch (cause) {
      last = cause instanceof Error ? cause.message : String(cause);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`bridge 未就绪：${last}`);
}

function findDigest(value) {
  if (typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDigest(item);
      if (found !== null) return found;
    }
    return null;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) {
      const found = findDigest(item);
      if (found !== null) return found;
    }
  }
  return null;
}

function setupScript() {
  return `#!/bin/sh
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ${REQUIRED_PACKAGES.join(" ")}
mkdir -p /opt/orbita /workspace/session/upload /workspace/session/downloads
# 包版本写进 manifest 的包清单（可复核）
dpkg-query -W -f='\${Package}=\${Version}\\n' ${REQUIRED_PACKAGES.join(" ")} > /opt/orbita/packages.txt
`;
}

async function copyToGuest(name, hostFile, guestFile) {
  await msbRun(["copy", hostFile, `${name}:${guestFile}`], 60_000);
}

async function startDesktop(name) {
  await msbRun(["exec", name, "--", "/bin/sh", "-c", "/opt/orbita/start-desktop.sh"], 120_000);
}

async function stopDesktop(name) {
  await msbRun(["exec", name, "--", "/bin/sh", "-c", "/opt/orbita/stop-desktop.sh"], 60_000).catch(() => undefined);
}

/**
 * 拷进 guest 之后再算一遍摘要：manifest 记的必须是**模板里真实躺着的那几个文件**，
 * 不能只是源文件的哈希（拷贝失败、改名、拷了旧文件都要在这里炸掉）。
 */
async function verifyGuestDigests(name, files, expected) {
  const reply = await msbRun(
    ["exec", name, "--", "/bin/sh", "-c", `cd /opt/orbita && sha256sum ${files.join(" ")}`],
    30_000,
  );
  const actual = {};
  for (const line of reply.stdout.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match !== null) actual[match[2].trim()] = `sha256:${match[1]}`;
  }
  for (const file of files) {
    if (actual[file] !== expected[file]) {
      throw new Error(`模板里的 ${file} 摘要不符：guest=${actual[file] ?? "缺失"}，源=${expected[file]}`);
    }
  }
}

/** 实例里自报的桥版本必须就是这份源码的版本，否则 manifest 记的哈希描述不到真正在跑的东西 */
function assertBridgeVersion(health, expected) {
  const reported = health.health.bridge;
  if (typeof reported === "string" && reported !== expected) {
    throw new Error(`桥自报 ${reported}，但 guest/bridge.py 是 ${expected}：实例里跑的不是这份源码`);
  }
}

async function healthCheck(port, token) {
  const health = await waitHealth(port);
  const shot = await request("GET", port, "/screenshot", undefined, token);
  if (shot.status !== 200 || shot.json?.ok !== true) throw new Error(`截图失败：${shot.text.slice(0, 300)}`);
  const mean = shot.json.mean_luma;
  const ratio = shot.json.nonblack_ratio;
  if (typeof mean !== "number" || typeof ratio !== "number" || mean <= 8 || ratio <= 0.01) {
    throw new Error(`截图接近全黑（mean_luma=${mean}, nonblack_ratio=${ratio}）`);
  }
  const cdp = await request("POST", port, "/cdp", { command: "cdp-status", fields: { session: "default" } }, token);
  if (cdp.status !== 200 || cdp.json?.ok !== true || cdp.json?.running !== true) {
    throw new Error(`CDP 不可用：${cdp.text.slice(0, 300)}`);
  }
  const targets = await request("GET", port, "/browser/targets", undefined, token);
  if (targets.status !== 200 || !Array.isArray(targets.json?.targets) || targets.json.targets.length === 0) {
    throw new Error(`CDP target 列表为空：${targets.text.slice(0, 300)}`);
  }
  return {
    health,
    shot: { width: shot.json.width, height: shot.json.height, mean_luma: mean, nonblack_ratio: ratio },
    cdpTargets: targets.json.targets.length,
  };
}

async function rawPut(port, pathname, bytes, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Length": String(bytes.length) },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(bytes);
  });
}

async function rawGet(port, pathname, token) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathname, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, bytes: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

async function fullHealthCheck(port, token) {
  const base = await healthCheck(port, token);
  // 鉴权负向：控制端点不带 token 必须 401（health 是唯一公开端点）
  const anonymous = await request("GET", port, "/screenshot");
  if (anonymous.status !== 401) throw new Error(`无 token 的 /screenshot 没有回 401（实际 ${anonymous.status}）`);
  const wrongToken = await request("GET", port, "/screenshot", undefined, "wrong-token-000000");
  if (wrongToken.status !== 401) throw new Error(`错 token 的 /screenshot 没有回 401（实际 ${wrongToken.status}）`);
  const payload = Buffer.from(`orbita-health-${Date.now()}`);
  const put = await rawPut(port, "/files/health.txt", payload, token);
  if (put.status !== 200) throw new Error(`文件 PUT 失败：${put.text.slice(0, 300)}`);
  const got = await rawGet(port, "/files/health.txt", token);
  if (got.status !== 200 || !got.bytes.equals(payload)) throw new Error("文件 PUT/GET 字节不一致");
  const escape = await rawGet(port, "/files/%2e%2e/%2e%2e/etc/passwd", token);
  if (escape.status !== 403) throw new Error(`路径逃逸没有回 403（实际 ${escape.status}）`);
  return { ...base, files: "PUT/GET 一致", escape: "403", auth: "无/错 token 401" };
}

async function imageDigest() {
  try {
    const reply = await msbRun(["image", "inspect", image, "--format", "json"], 60_000);
    const parsed = JSON.parse(reply.stdout);
    if (parsed !== null && typeof parsed === "object" && typeof parsed.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(parsed.digest)) {
      return parsed.digest;
    }
    return findDigest(parsed) ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function main() {
  if (!fs.existsSync(msb)) throw new Error(`找不到 msb.exe：${msb}（用 --msb 或 ORBITA_MSB_PATH 指定）`);
  fs.mkdirSync(home, { recursive: true });
  log(`msb=${msb}`);
  log(`MSB_HOME=${home}`);
  log(`image=${image}`);
  log(`template=${template}`);

  const bridgePort = await freePort();
  let viewerPort = await freePort();
  while (viewerPort === bridgePort) viewerPort = await freePort();
  let buildCreated = false;
  let healthCreated = false;
  let health = null;
  /** 写进 manifest 的 `guest` 段：{ bridgeVersion, files: { 名字: "sha256:…" } } */
  let guestPayload = null;
  let failure = null;
  try {
    const versionOut = await msbRun(["--version"], 15_000);
    const version = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(`${versionOut.stdout}\n${versionOut.stderr}`)?.[1] ?? "unknown";
    log(`msb version=${version}`);

    log("pull image ...");
    await msbRun(["pull", image], 1_800_000);
    const digest = await imageDigest();
    log(`image digest=${digest}`);

    log(`create build sandbox ${buildName} ...`);
    await msbRun([
      "run", "-d", "-n", buildName, "-c", "2", "-m", "2G", "--root-disk", "8G",
      "-p", `127.0.0.1:${bridgePort}:15311`, "-p", `127.0.0.1:${viewerPort}:6080`,
      image, "--", "sleep", "infinity",
    ], 300_000);
    buildCreated = true;

    const setupFile = path.join(os.tmpdir(), `orbita-setup-${Date.now()}.sh`);
    fs.writeFileSync(setupFile, setupScript(), "utf8");
    log("copy setup script ...");
    await copyToGuest(buildName, setupFile, "/tmp/orbita-setup.sh");
    log("apt-get install packages ...");
    await msbRun(["exec", buildName, "--", "/bin/sh", "/tmp/orbita-setup.sh"], 1_800_000);

    log("copy guest payload ...");
    const guestDir = path.join(import.meta.dirname, "guest");
    // 清单规则只有一份（`guest-payload.mjs`）：遍历 guest/，不写死（2026-12-13 写死清单漏了
    // x-display.sh，模板里的 start-desktop.sh source 不到它而恢复失败）。新增 .sh/.py 自动纳入。
    const guestFiles = listGuestFiles(guestDir);
    if (guestFiles.length === 0) throw new Error(`guest 目录里没有可拷贝的脚本：${guestDir}`);
    const missingGuest = REQUIRED_GUEST_FILES.filter((name) => !guestFiles.includes(name));
    if (missingGuest.length > 0) throw new Error(`guest/ 缺必需文件：${missingGuest.join(", ")}（模板不可用）`);
    const guestBridgeVersion = parseBridgeVersion(fs.readFileSync(path.join(guestDir, "bridge.py"), "utf8"));
    if (guestBridgeVersion === null) throw new Error("guest/bridge.py 里读不到 BRIDGE_VERSION：manifest 无法记录桥版本");
    guestPayload = { bridgeVersion: guestBridgeVersion, files: await hashGuestFiles(guestDir, guestFiles) };
    for (const file of guestFiles) {
      await copyToGuest(buildName, path.join(guestDir, file), `/opt/orbita/${file}`);
    }
    await msbRun(["exec", buildName, "--", "/bin/sh", "-c", "chmod +x /opt/orbita/*.sh"], 30_000);
    log("verify guest payload digests ...");
    await verifyGuestDigests(buildName, guestFiles, guestPayload.files);

    log("build sandbox health check ...");
    await startDesktop(buildName);
    health = await fullHealthCheck(bridgePort, await readBridgeToken(buildName));
    assertBridgeVersion(health, guestPayload.bridgeVersion);
    log(`health ok: mean=${health.shot.mean_luma} ratio=${health.shot.nonblack_ratio}`);

    const packageList = (await msbRun(["exec", buildName, "--", "cat", "/opt/orbita/packages.txt"], 30_000)
      .catch(() => null))?.stdout.split(/\r?\n/).filter((line) => line.includes("=")) ?? REQUIRED_PACKAGES;
    await stopDesktop(buildName);
    log("stop build sandbox ...");
    await msbRun(["stop", buildName], 180_000);
    log(`snapshot create ${template} ...`);
    await msbRun(["snapshot", "create", template, "--sandbox", buildName, "-n", "clean", "--integrity"], 300_000);
    await msbRun(["remove", "--force", buildName], 120_000);
    buildCreated = false;

    // 从快照克隆一台做真健康检查：证明「模板 → 克隆 → bridge/截图/CDP/文件/Viewer」链路。
    log(`clone health sandbox ${healthName} ...`);
    await msbRun([
      "create", "-n", healthName, "--from-snapshot", template, "-c", "2", "-m", "1536M", "--root-disk", "8G",
      "-p", `127.0.0.1:${bridgePort}:15311`, "-p", `127.0.0.1:${viewerPort}:6080`,
    ], 300_000);
    healthCreated = true;
    await startDesktop(healthName);
    health = await fullHealthCheck(bridgePort, await readBridgeToken(healthName));
    assertBridgeVersion(health, guestPayload.bridgeVersion);
    await stopDesktop(healthName);
    await msbRun(["remove", "--force", healthName], 120_000);
    healthCreated = false;

    const manifest = {
      schema: 1,
      template,
      snapshot: template,
      baseImage: image,
      baseDigest: digest,
      packages: packageList,
      bridgeVersion: guestPayload.bridgeVersion,
      // guest 载荷：桥版本 + 每个文件的 SHA-256。发布校验（verify-components）拿它与仓库
      // guest/ 的现状比对——旧模板（没有这一段）或摘要不符一律拦下。
      guest: guestPayload,
      msbVersion: version,
      msbSha256: await sha256(msb),
      libkrunfwSha256: await sha256(path.join(path.dirname(msb), "libkrunfw.dll")),
      createdAt: new Date().toISOString(),
      health: {
        status: "passed",
        checkedAt: new Date().toISOString(),
        detail: `screenshot ${health.shot.width}x${health.shot.height} mean=${health.shot.mean_luma} ratio=${health.shot.nonblack_ratio}; CDP targets=${health.cdpTargets}; files=${health.files}; escape=${health.escape}; auth=${health.auth}`,
      },
    };
    fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    log(`manifest written: ${manifestFile}`);
    log("template ready");
  } catch (cause) {
    failure = cause instanceof Error ? cause : new Error(String(cause));
    log(`FAILED: ${failure.message}`);
    if (health !== null) {
      const failedManifest = {
        schema: 1,
        template,
        snapshot: template,
        baseImage: image,
        baseDigest: "unknown",
        packages: REQUIRED_PACKAGES,
        bridgeVersion: health.health?.bridge ?? guestPayload?.bridgeVersion ?? "unknown",
        ...(guestPayload === null ? {} : { guest: guestPayload }),
        msbVersion: "unknown",
        msbSha256: await sha256(msb).catch(() => ""),
        libkrunfwSha256: await sha256(path.join(path.dirname(msb), "libkrunfw.dll")).catch(() => ""),
        createdAt: new Date().toISOString(),
        health: { status: "failed", checkedAt: new Date().toISOString(), detail: failure.message.slice(0, 2000) },
      };
      fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
      fs.writeFileSync(manifestFile, `${JSON.stringify(failedManifest, null, 2)}\n`, "utf8");
    }
  } finally {
    if (args.keep !== true) {
      if (healthCreated) await msbRun(["remove", "--force", healthName], 120_000).catch(() => undefined);
      if (buildCreated) {
        await stopDesktop(buildName);
        await msbRun(["remove", "--force", buildName], 120_000).catch(() => undefined);
      }
    }
  }
  if (failure !== null) process.exit(1);
}

main().catch((cause) => {
  console.error(cause);
  process.exit(1);
});
