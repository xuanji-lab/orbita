// bridge.test.mjs —— guest bridge 集成测试（在宿主机上直接跑，不需要沙箱）。
// 用法：node guest-bridge/bridge.test.mjs（或 bun guest-bridge/bridge.test.mjs）。
// 文件协议：宿主写 out/cmd/<名字>.req.json（tmp+rename）→ 桥执行 →
// 写 <名字>.resp.json（截图的 JPEG 是同名 .jpg 兄弟文件）→ 删 req。
// 覆盖：build.mjs 编译出 exe；bridge.json 就绪通告；screenshot 命令全链
// （req 消失、resp 字段、JPEG 魔数与尺寸、长边 ≤ maxWidth）；未知命令 / 坏请求的 error 响应；
// 输入命令（click / type / key / scroll）的参数校验与键名→VK 映射；
// 轮询的序号直探与全量对齐（跳号 / 迟到 / 半截）。
//
// ⚠ **红线 2**：所有 spawn 都带 `--no-firewall`——0.8.2 起桥启动时会用 netsh 建入站防火墙规则，
//   那是改用户机器的系统设置；宿主上的测试只验逻辑，绝不真跑它（selftest 里也有同样的开关）。
//
// ⚠ **红线**：输入命令在宿主上跑就是劫持用户真实的鼠标键盘。所以这个文件里所有
// click / type / key / scroll 请求一律带 `dryRun: true`（桥只解析不注入），并且
// 第一个探针用的是「就算 dryRun 被忽略也没有任何副作用」的空文本 type——
// 探针回执不带 dryRun 就当场失败，后面一条都不发。

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const buildScript = path.join(scriptDir, "build.mjs");
const exePath = path.join(scriptDir, "bin", "orbita-guest-bridge.exe");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isWindows = process.platform === "win32";

// 从 JPEG 字节流里解析图像尺寸（扫 SOF0..SOF15 标记段，跳过 C4/C8/CC）
function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen <= 0) return null;
    i += 2 + segLen;
  }
  return null;
}

/** 宿主侧写命令：tmp + rename（协议的原子写纪律，与主进程实现同款） */
function writeRequest(cmdDir, name, body) {
  const tmp = path.join(cmdDir, name + ".tmp");
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, path.join(cmdDir, name + ".req.json"));
}

/** 轮询等响应文件出现 */
async function waitForFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
  return true;
}

/**
 * 收尾：按 `<out>/worker/<会话>/worker.json` 里记下的 pid 逐个清掉 worker。
 *
 * 为什么测试也要做：桥被 kill 之后，worker 是它的子进程——正常情况下 worker 会在 ~2s 内
 * 发现父进程没了就自己退（WorkerHost.cs 的 ParentGone），但测试进程不该赌那 2 秒，
 * 而且残留的 worker 会去轮询一个已被删掉的临时目录。**只杀 worker.json 里的 pid**（仓规）。
 */
function killLeftoverWorkers(outDir) {
  let names;
  try {
    names = fs.readdirSync(path.join(outDir, "worker"));
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(outDir, "worker", name, "worker.json"), "utf8"));
      if (Number.isInteger(info.pid) && info.pid > 0) {
        spawnSync("taskkill", ["/PID", String(info.pid), "/T", "/F"], { windowsHide: true });
      }
    } catch {
      // 桥已经把它撤掉了（worker.json 不在了）：没有可杀的
    }
  }
}

test("build.mjs 编译出 exe", { skip: !isWindows && "仅在 Windows 上运行" }, async () => {
  const r = spawnSync(process.execPath, [buildScript], { encoding: "utf8" });
  assert.equal(r.status, 0, `build.mjs 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.ok(fs.existsSync(exePath), "bin/orbita-guest-bridge.exe 应生成");
});

test(
  "JSON 取值器 selftest：Chromium 的 /json/version spaced 写法与转义都要吃",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    // 这段测的是真机验收抓到的第一个 bug：/json/version 是 `"key": "value"`（冒号后有空格），
    // 旧取值器只认紧凑写法，cdp-start 拿不到 webSocketDebuggerUrl。selftest 还覆盖
    // 转义序列（引号 / 反斜杠 / 换行 / \uXXXX）——cdp-observe / cdp-extract 的正文缺尾巴就是它。
    // 纯函数用例，不需要沙箱、不碰桌面。
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-json"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 20, `用例数应 >= 20，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

test(
  "桥就绪通告 + screenshot 命令全链 + 错误命令",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-test-"));
    const cmdDir = path.join(outDir, "cmd");

    // --no-firewall：宿主上绝不真跑 netsh（那会改用户机器的防火墙规则）
    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    try {
      // ---- 就绪通告 ----
      const infoPath = path.join(outDir, "bridge.json");
      assert.ok(await waitForFile(infoPath), `桥应在超时前写出 bridge.json。桥日志：\n${bridgeLog}`);
      const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
      assert.equal(info.version, "0.19.0");
      assert.ok(Number.isInteger(info.pid) && info.pid > 0, "bridge.json 应带 pid");
      // 0.8.0 起通告 TCP 通道（宿主优先走它）：端口由系统分配、令牌 32 位十六进制
      assert.ok(Number.isInteger(info.port) && info.port > 0, "bridge.json 应带 TCP 端口");
      assert.match(info.token, /^[0-9a-f]{32}$/, "令牌应是 32 位十六进制");
      assert.ok(Array.isArray(info.ipv4), "bridge.json 应带 ipv4 数组");
      // 0.8.2：防火墙放行结果（宿主要能据此说清「连不上是因为沙箱防火墙没放行」）
      assert.equal(typeof info.fwAllowed, "boolean", "bridge.json 应带布尔 fwAllowed");
      assert.equal(typeof info.fwStateOff, "boolean", "bridge.json 应带布尔 fwStateOff（是否关掉了沙箱防火墙）");
      // 不带 --loopback 就是原来的沙箱行为（另一台一次性 VM）：网关明明写 false，.wsb 那条路才允许关防火墙
      assert.equal(info.loopback, false, "不带 --loopback 时 bridge.json 应明确写 loopback:false");
      assert.ok(fs.existsSync(cmdDir), "cmd 目录应由桥创建");

      // ---- ping 命令（宿主就绪探针）----
      writeRequest(cmdDir, "cmd-000000", JSON.stringify({ seq: 0, command: "ping" }));
      const resp0Path = path.join(cmdDir, "cmd-000000.resp.json");
      assert.ok(await waitForFile(resp0Path), "ping 应有响应");
      assert.deepEqual(JSON.parse(fs.readFileSync(resp0Path, "utf8")), { ok: true });

      // ---- screenshot 命令全链 ----
      writeRequest(cmdDir, "cmd-000001", JSON.stringify({ seq: 1, command: "screenshot", maxWidth: 320 }));
      const respPath = path.join(cmdDir, "cmd-000001.resp.json");
      assert.ok(await waitForFile(respPath), `应收到响应。桥日志：\n${bridgeLog}`);
      const resp = JSON.parse(fs.readFileSync(respPath, "utf8"));
      assert.equal(resp.ok, true, "截图应成功（宿主机有桌面会话）");
      assert.ok(Number.isInteger(resp.nativeWidth) && resp.nativeWidth > 0);
      assert.ok(Number.isInteger(resp.nativeHeight) && resp.nativeHeight > 0);
      assert.ok(Math.max(resp.width, resp.height) <= 320, `长边应 ≤ 320，实际 ${resp.width}x${resp.height}`);
      assert.ok(!fs.existsSync(path.join(cmdDir, "cmd-000001.req.json")), "req 应由桥删掉");

      const jpg = fs.readFileSync(path.join(cmdDir, resp.jpeg));
      assert.equal(jpg[0], 0xff, "JPEG 魔数首字节 FFD8");
      assert.equal(jpg[1], 0xd8, "JPEG 魔数次字节 FFD8");
      const size = jpegSize(jpg);
      assert.deepEqual(size, { width: resp.width, height: resp.height }, "resp 尺寸应与 JPEG 实际一致");
      console.log(`    截图：原始 ${resp.nativeWidth}x${resp.nativeHeight} → ${resp.width}x${resp.height}，${jpg.length} 字节`);

      // ---- 缺省 maxWidth=1280 ----
      writeRequest(cmdDir, "cmd-000002", JSON.stringify({ seq: 2, command: "screenshot" }));
      const resp2Path = path.join(cmdDir, "cmd-000002.resp.json");
      assert.ok(await waitForFile(resp2Path));
      const resp2 = JSON.parse(fs.readFileSync(resp2Path, "utf8"));
      assert.equal(resp2.ok, true);
      assert.ok(Math.max(resp2.width, resp2.height) <= 1280, `缺省长边应 ≤ 1280，实际 ${resp2.width}x${resp2.height}`);

      // ---- 局部截图（0.19.0）：nativeWidth/Height 是裁剪区域，回执带原点 ----
      writeRequest(
        cmdDir,
        "cmd-000006",
        JSON.stringify({
          seq: 6,
          command: "screenshot",
          maxWidth: 640,
          regionX: 10,
          regionY: 20,
          regionWidth: 100,
          regionHeight: 80,
        }),
      );
      const resp6Path = path.join(cmdDir, "cmd-000006.resp.json");
      assert.ok(await waitForFile(resp6Path), "region 截图应有响应");
      const resp6 = JSON.parse(fs.readFileSync(resp6Path, "utf8"));
      assert.equal(resp6.ok, true, "region 截图应成功");
      assert.equal(resp6.nativeWidth, 100);
      assert.equal(resp6.nativeHeight, 80);
      assert.equal(resp6.regionX, 10);
      assert.equal(resp6.regionY, 20);
      const jpg6 = fs.readFileSync(path.join(cmdDir, resp6.jpeg));
      assert.deepEqual(jpegSize(jpg6), { width: resp6.width, height: resp6.height });
      assert.ok(jpg6.length > 0);

      // ---- region 越界：明确拒绝，不说「截图失败」这种含糊话 ----
      writeRequest(
        cmdDir,
        "cmd-000007",
        JSON.stringify({
          seq: 7,
          command: "screenshot",
          regionX: 9999,
          regionY: 9999,
          regionWidth: 1000,
          regionHeight: 1000,
        }),
      );
      const resp7Path = path.join(cmdDir, "cmd-000007.resp.json");
      assert.ok(await waitForFile(resp7Path));
      const resp7 = JSON.parse(fs.readFileSync(resp7Path, "utf8"));
      assert.equal(resp7.ok, false);
      assert.match(resp7.error, /region 超出屏幕/);

      // ---- 未知命令 → 人话 error ----
      writeRequest(cmdDir, "cmd-000003", JSON.stringify({ seq: 3, command: "rm-rf" }));
      const resp3Path = path.join(cmdDir, "cmd-000003.resp.json");
      assert.ok(await waitForFile(resp3Path));
      const resp3 = JSON.parse(fs.readFileSync(resp3Path, "utf8"));
      assert.equal(resp3.ok, false);
      assert.match(resp3.error, /未知命令/);

      // ---- 坏请求（缺 command）→ error，不弄死命令循环 ----
      writeRequest(cmdDir, "cmd-000004", JSON.stringify({ seq: 4 }));
      const resp4Path = path.join(cmdDir, "cmd-000004.resp.json");
      assert.ok(await waitForFile(resp4Path));
      const resp4 = JSON.parse(fs.readFileSync(resp4Path, "utf8"));
      assert.equal(resp4.ok, false);

      // 循环还活着：再发一个正常命令验证
      writeRequest(cmdDir, "cmd-000005", JSON.stringify({ seq: 5, command: "screenshot", maxWidth: 640 }));
      assert.ok(await waitForFile(path.join(cmdDir, "cmd-000005.resp.json")), "坏命令之后循环应继续工作");

      // 启动行必须报出枚举周期与计量阈值：父会话读实验日志时，靠这一行确认跑的是哪一档
      assert.match(bridgeLog, /对齐枚举周期：每 16 轮/, `启动行应报出枚举周期。桥日志：\n${bridgeLog}`);
      assert.match(bridgeLog, /耗时日志阈值 500ms/, "启动行应报出计量阈值");
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── 回环模式（0.15.1）：L2b（isolation-session）专用，**绝不碰宿主防火墙** ─────────
//
// 真机的理由：L2b 后端跑在**用户自己这台 Windows 上的另一个登录会话**里——同一个内核、
// 同一套防火墙。桥默认的启动会 `netsh advfirewall set allprofiles state off` + 加一条
// `profile=any` 的入站端口规则（那是给 Windows Sandbox 的一次性 VM 准备的）。在那条后端上
// 跑一次电脑使用，用户的整机防火墙就没了——这是本项目的红线。
// 带 `--loopback` 之后：一次 netsh 都不跑、只绑 127.0.0.1、bridge.json 的 ipv4 只通告 127.0.0.1。
//
// ⚠ 这个用例同时带 `--no-firewall`（红线 2）：就算以后有人把 --loopback 的防火墙分支写漏了，
//   测试也不会真的去跑 netsh 改这台机器的系统设置。

test(
  "回环模式：不碰防火墙、只绑 127.0.0.1、bridge.json 的 ipv4 恰好是 [127.0.0.1]",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-loopback-test-"));
    // --no-firewall：宿主上绝不真跑 netsh；--loopback：被测的行为本身
    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall", "--loopback"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    try {
      const infoPath = path.join(outDir, "bridge.json");
      assert.ok(await waitForFile(infoPath), `桥应写出 bridge.json。桥日志：\n${bridgeLog}`);
      const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));

      // ---- 通告：只给回环地址 ----
      assert.deepEqual(info.ipv4, ["127.0.0.1"], "回环模式的 ipv4 必须恰好是 [127.0.0.1]（不许通告局域网地址）");
      assert.ok(Number.isInteger(info.port) && info.port > 0, "回环模式仍要通告 TCP 端口（宿主走 TCP 才快）");
      assert.match(info.token, /^[0-9a-f]{32}$/, "令牌机制不变");
      // loopback=true 是**有区分度**的：--no-firewall 不会写它，只有 --loopback 会。
      assert.equal(info.loopback, true, "回环模式应在 bridge.json 里标出来（宿主退回文件协议时能说清为什么）");
      // ⚠ fwAllowed / fwStateOff **故意不在这里断言**：这个用例必带 --no-firewall（红线 2），
      // 而那条路本身就把 _fwAllowed 写死 true / _fwStateOff 写死 false——两个模式下都会通过，
      // 断言它们等于没验，还会让人误以为「没碰防火墙」是这两条在守。「没碰防火墙」在这里靠下面
      // 三条日志/帧断言的**可达性**证明（回环模式根本不进那个分支）；真机取证（netsh 调用计数、
      // 防火墙状态前后一致）在验收记录里，不在这个宿主测试里。

      // ---- 日志：说清楚没碰防火墙，且监听地址是回环 ----
      assert.match(bridgeLog, /回环模式：不触碰防火墙/, `启动日志应明说回环模式不碰防火墙。桥日志：\n${bridgeLog}`);
      // 回环模式**根本不进** PrepareFirewallBeforeListen / AddPortRuleAfterListen：任何一行
      // 「防火墙：…」都是它走了 netsh 分支的铁证（带 --no-firewall 时那一支会打「自测跳过放行」）。
      assert.doesNotMatch(bridgeLog, /防火墙：/, `回环模式不得进任何防火墙分支（连自测跳过那行也不该有）。桥日志：\n${bridgeLog}`);
      assert.match(bridgeLog, /TCP 通道已监听：127\.0\.0\.1:\d+/, "监听地址应是 127.0.0.1");
      assert.doesNotMatch(bridgeLog, /TCP 通道已监听：0\.0\.0\.0:/, "回环模式不得监听 0.0.0.0");

      // ---- 回环上真的能连：握手 + 一条 ping（证明通告的地址不是摆设）----
      const client = await openTcpClient(info.port);
      client.send(JSON.stringify({ t: "hello", token: info.token }));
      assert.deepEqual(await client.next(), { t: "hello-ok" }, "回环地址应用正确令牌握手成功");
      client.send(JSON.stringify({ id: 1, command: "ping", fields: {} }));
      const pong = await client.next();
      assert.equal(pong.id, 1);
      assert.deepEqual(pong.resp, { ok: true });
      client.close();
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── TCP 命令通道（0.8.0）：宿主主动连进 guest，一条连接复用到底 ──────────────
//
// 真机的理由：文件协议每一跳 2.9–7.5 秒，TCP 只有毫秒级。这里在宿主机上起真桥、
// 用 127.0.0.1 走真行协议，验「握手 → 命令 → 截图内联 → 断线重连」，同时确认文件协议
// （回退通道）与 TCP 并存、一条行为都没退化。

/** 极小的行协议客户端（与宿主 bridge-client.ts 的 TCP 侧同一套语义） */
function openTcpClient(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let buffer = "";
    const waiters = [];
    const inbox = [];
    const deliver = (line) => {
      const message = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else inbox.push(message);
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line !== "") deliver(line);
      }
    });
    socket.on("error", reject);
    socket.once("connect", () => {
      resolve({
        socket,
        send: (line) => socket.write(line + "\n"),
        next: (timeoutMs = 5000) =>
          new Promise((res, rej) => {
            if (inbox.length > 0) {
              res(inbox.shift());
              return;
            }
            const timer = setTimeout(() => rej(new Error("等回执超时")), timeoutMs);
            waiters.push((message) => {
              clearTimeout(timer);
              res(message);
            });
          }),
        close: () => socket.destroy(),
      });
    });
  });
}

test(
  "TCP 通道：握手 / 命令 / 截图内联 / 断线重连，且与文件协议并存",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-tcp-test-"));
    const cmdDir = path.join(outDir, "cmd");
    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    try {
      const infoPath = path.join(outDir, "bridge.json");
      assert.ok(await waitForFile(infoPath), `桥应写出 bridge.json。桥日志：
${bridgeLog}`);
      const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));

      // ---- 错误令牌：被拒，且收不到任何命令回执 ----
      const wrong = await openTcpClient(info.port);
      wrong.send(JSON.stringify({ t: "hello", token: "0".repeat(32) }));
      const rejected = await wrong.next();
      assert.equal(rejected.t, "hello-fail", "错令牌应回 hello-fail");
      wrong.close();

      // ---- 正确令牌：握手 + ping ----
      const client = await openTcpClient(info.port);
      client.send(JSON.stringify({ t: "hello", token: info.token }));
      assert.deepEqual(await client.next(), { t: "hello-ok" }, "正确令牌应握手成功");
      client.send(JSON.stringify({ id: 1, command: "ping", fields: {} }));
      const pong = await client.next();
      assert.equal(pong.id, 1);
      assert.deepEqual(pong.resp, { ok: true });

      // ---- 截图：JPEG 内联在回执里，映射目录里不留产物 ----
      client.send(JSON.stringify({ id: 2, command: "screenshot", fields: { maxWidth: 320 } }));
      const shot = await client.next();
      assert.equal(shot.resp.ok, true, "TCP 截图应成功（宿主机有桌面会话）");
      assert.ok(typeof shot.jpegBase64 === "string" && shot.jpegBase64.length > 100, "回执应内联 jpegBase64");
      const jpeg = Buffer.from(shot.jpegBase64, "base64");
      assert.equal(jpeg[0], 0xff, "内联 JPEG 魔数首字节");
      assert.equal(jpeg[1], 0xd8, "内联 JPEG 魔数次字节");
      const size = jpegSize(jpeg);
      assert.deepEqual(size, { width: shot.resp.width, height: shot.resp.height }, "内联 JPEG 尺寸应与 resp 一致");
      assert.ok(!fs.existsSync(path.join(cmdDir, shot.resp.jpeg)), "TCP 路径读完应删掉那张 jpg");

      // ---- 两条命令不读回执就连发：按 id 对号、都成功 ----
      client.send(JSON.stringify({ id: 3, command: "ping", fields: {} }));
      client.send(JSON.stringify({ id: 4, command: "ping", fields: {} }));
      assert.equal((await client.next()).id, 3);
      assert.equal((await client.next()).id, 4);

      // ---- 文件协议（回退通道）在同一进程里照旧工作 ----
      writeRequest(cmdDir, "cmd-000001", JSON.stringify({ seq: 1, command: "ping" }));
      const fileResp = path.join(cmdDir, "cmd-000001.resp.json");
      assert.ok(await waitForFile(fileResp), `文件协议应与 TCP 并存。桥日志：
${bridgeLog}`);
      assert.deepEqual(JSON.parse(fs.readFileSync(fileResp, "utf8")), { ok: true });

      // ---- 并发连接：第一条保持不断时，第二条仍要能握手、能跑命令 ----
      // 0.8.1 修的就是这条：真机上第一条连接建立后，监听再也不接新连接（连 SYN 都不回）。
      const parallel = await openTcpClient(info.port);
      try {
        parallel.send(JSON.stringify({ t: "hello", token: info.token }));
        assert.deepEqual(await parallel.next(), { t: "hello-ok" }, "另一条连接同时存在时也要能握手");
        parallel.send(JSON.stringify({ id: 1, command: "ping", fields: {} }));
        assert.deepEqual((await parallel.next()).resp, { ok: true }, "第二条连接也要能跑命令");
      } finally {
        parallel.close();
      }

      // ---- 断开之后监听仍在：重连 + 握手 + 命令 ----
      client.close();
      const again = await openTcpClient(info.port);
      again.send(JSON.stringify({ t: "hello", token: info.token }));
      assert.deepEqual(await again.next(), { t: "hello-ok" }, "断开重连应握手成功");
      again.send(JSON.stringify({ id: 1, command: "ping", fields: {} }));
      assert.deepEqual((await again.next()).resp, { ok: true });
      again.close();

      // 日志里不许出现令牌真值（它会被贴进 PR / 截图）
      assert.ok(!bridgeLog.includes(info.token), "bridge.log 里不许出现令牌真值");
      assert.match(bridgeLog, /TCP 通道已监听：0\.0\.0\.0:\d+/, "启动时应报出监听端口");
      assert.match(bridgeLog, /TCP 握手成功/, "握手结果应有一行日志");
      // 接入行：现场靠它区分「SYN 没到达」与「到了但没被 accept」
      assert.match(bridgeLog, /TCP 接入（#\d+）：127\.0\.0\.1:\d+/, "每条连接被 accept 后都要留一行接入日志");
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      killLeftoverWorkers(outDir);
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── 输入命令（全部 dryRun：只验解析与校验，绝不注入）───────────────────────

test(
  "输入命令 dryRun：键名→VK、坐标/文本解析与参数校验；不注入任何事件",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-input-test-"));
    const cmdDir = path.join(outDir, "cmd");

    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    let seq = 0;
    /** 发一个请求并等回执（req 名字带序号，桥按名字排序处理） */
    const ask = async (body) => {
      seq += 1;
      const name = "cmd-" + String(seq).padStart(6, "0");
      writeRequest(cmdDir, name, JSON.stringify({ seq, ...body }));
      const respPath = path.join(cmdDir, name + ".resp.json");
      assert.ok(await waitForFile(respPath), `应收到响应。桥日志：\n${bridgeLog}`);
      return JSON.parse(fs.readFileSync(respPath, "utf8"));
    };

    try {
      assert.ok(await waitForFile(path.join(outDir, "bridge.json")), "桥应就绪");

      // ---- 探针：dryRun 缝真的生效（空文本 type，就算被忽略也是零事件）----
      const probe = await ask({ command: "type", text: "", dryRun: true });
      assert.equal(probe.ok, true);
      assert.equal(probe.dryRun, true, "dryRun 没被桥认——后面的注入类请求一律不发（宿主上注入是红线）");
      assert.equal(probe.delivery, undefined, "dryRun 什么都没派发，不能声称 dispatched 或 failed");

      // ---- click（dryRun 回执多了应用级准入字段，见 0.11.0）----
      const click = await ask({ command: "click", x: 120, y: 340, dryRun: true });
      assert.equal(click.ok, true);
      assert.equal(click.dryRun, true);
      assert.equal(click.x, 120);
      assert.equal(click.y, 340);
      assert.equal(click.button, "left");
      assert.equal(click.double, false);
      // 准入判定是观察模式：任何 verdict 都放行，但字段本身必须齐（宿主靠它们拼回执）
      assert.ok(
        ["owned", "allowlisted", "bypassed", "unknown"].includes(click.admission),
        `admission 应为四个 verdict 之一，实得 ${JSON.stringify(click.admission)}`,
      );
      assert.equal(typeof click.targetExe, "string");
      assert.equal(typeof click.targetPid, "number");
      const right = await ask({ command: "click", x: 5, y: 6, button: "right", double: true, dryRun: true });
      assert.equal(right.ok, true);
      assert.equal(right.dryRun, true);
      assert.equal(right.x, 5);
      assert.equal(right.y, 6);
      assert.equal(right.button, "right");
      assert.equal(right.double, true);
      assert.ok(["owned", "allowlisted", "bypassed", "unknown"].includes(right.admission));
      const noX = await ask({ command: "click", y: 6, dryRun: true });
      assert.equal(noX.ok, false);
      assert.equal(noX.delivery, "failed", "参数非法是「明确失败」：什么都没注入");
      assert.match(noX.error, /整数 x 与 y/);
      const badButton = await ask({ command: "click", x: 1, y: 2, button: "wheel", dryRun: true });
      assert.equal(badButton.ok, false);
      assert.equal(badButton.delivery, "failed");
      assert.match(badButton.error, /button 只能是/);

      // ---- key：键名 → VK（宿主侧只看解析结果，不关心 VK 具体值是否“对”到某个物理键）----
      const vks = async (key) => (await ask({ command: "key", key, dryRun: true })).vks;
      assert.deepEqual(await vks("enter"), [0x0d]);
      assert.deepEqual(await vks("Escape"), [0x1b]);
      assert.deepEqual(await vks("f12"), [0x7b]);
      assert.deepEqual(await vks("ctrl+a"), [0x11, 0x41]);
      assert.deepEqual(await vks("alt+f4"), [0x12, 0x73]);
      assert.deepEqual(await vks("win+r"), [0x5b, 0x52]);
      assert.deepEqual(await vks("Ctrl + Shift + S"), [0x11, 0x10, 0x53]);
      assert.deepEqual(await vks("numpad7"), [0x67]);
      const unknown = await ask({ command: "key", key: "hyper+x", dryRun: true });
      assert.equal(unknown.ok, false);
      assert.equal(unknown.delivery, "failed");
      assert.match(unknown.error, /不认识的按键名：hyper/);
      const emptyKey = await ask({ command: "key", dryRun: true });
      assert.equal(emptyKey.ok, false);
      assert.equal(emptyKey.delivery, "failed");

      // ---- type：转义与中文原样回显（引号/反斜杠/换行/中文都不能被切坏）----
      const text = '他说"你好" \\ 换行\n制表\t结束';
      const typed = await ask({ command: "type", text, dryRun: true });
      assert.equal(typed.ok, true);
      assert.equal(typed.text, text);
      assert.equal(typed.length, text.length);
      const noText = await ask({ command: "type", dryRun: true });
      assert.equal(noText.ok, false);
      assert.equal(noText.delivery, "failed");
      assert.match(noText.error, /text 字段/);

      // ---- 取消标记（0.17.0）：watcher 消费标记；下一条命令开始前清旧标记 ----
      const cancelDir = path.join(outDir, "cancel");
      fs.mkdirSync(cancelDir, { recursive: true });
      const cancelFile = path.join(cancelDir, "sx.json");
      fs.writeFileSync(cancelFile, JSON.stringify({ session: "sx" }), "utf8");
      // 先让 sx 成为「已知会话」（命令里出现一次），watcher 才会盯它的标记
      const afterMarker = await ask({ command: "type", session: "sx", text: "", dryRun: true });
      assert.equal(afterMarker.ok, true);
      assert.equal(fs.existsSync(cancelFile), false, "新命令开始时应把旧取消标记一次性消费掉");
      // 命令执行后写标记：watcher 应在 ~200ms 内消费（不许留到下一轮误伤）
      fs.writeFileSync(cancelFile, JSON.stringify({ session: "sx" }), "utf8");
      let consumed = false;
      for (let i = 0; i < 50; i += 1) {
        if (!fs.existsSync(cancelFile)) { consumed = true; break; }
        await sleep(100);
      }
      assert.equal(consumed, true, "取消标记应被桥的 watcher 消费");
      // 消费之后的下一条命令不受影响（旧 cancel 不追杀新轮）
      const afterCancel = await ask({ command: "type", session: "sx", text: "", dryRun: true });
      assert.equal(afterCancel.ok, true);

      // ---- scroll（与 click 同一条准入路径：滚动作用于指针下面的窗口）----
      const scroll = await ask({ command: "scroll", x: 10, y: 20, deltaY: -3, dryRun: true });
      assert.equal(scroll.ok, true);
      assert.equal(scroll.dryRun, true);
      assert.equal(scroll.x, 10);
      assert.equal(scroll.y, 20);
      assert.equal(scroll.deltaY, -3);
      assert.ok(["owned", "allowlisted", "bypassed", "unknown"].includes(scroll.admission));
      const zeroDelta = await ask({ command: "scroll", x: 1, y: 2, deltaY: 0, dryRun: true });
      assert.equal(zeroDelta.ok, false);
      assert.equal(zeroDelta.delivery, "failed");
      assert.match(zeroDelta.error, /deltaY 不能是 0/);
      const noDelta = await ask({ command: "scroll", x: 1, y: 2, dryRun: true });
      assert.equal(noDelta.ok, false);
      assert.equal(noDelta.delivery, "failed");
      assert.match(noDelta.error, /整数 deltaY/);

      // 校验类请求也不许留下 req 文件（桥执行完就删）
      assert.deepEqual(
        fs.readdirSync(cmdDir).filter((f) => f.endsWith(".req.json")),
        [],
        "req 应全部由桥删掉",
      );
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── 取消标记的新旧判别（0.17.0 竞态回归）──────────────────────────────────
//
// 真实顺序：宿主写 req（带 sentAt）→ 用户点「停止」→ 宿主写 cancel（带 cancelledAt）
// → 桥这才轮询到那条 req。旧实现无条件消费标记，把**本轮取消**当旧标记吃掉，命令仍会注入。
// 这里用远前序号（快路径只直探 next seq）让桥只能靠 ~4s 的对齐枚举处理，保证 cancel
// 在它处理 req 之前落盘；命令本身是 type + dryRun，就算 dryRun 失效也不会注入任何东西。
test(
  "取消标记：req 先写 / cancel 后写 / 桥随后处理 → cancelled；旧标记消费后放行",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-cancel-race-test-"));
    const cmdDir = path.join(outDir, "cmd");
    const cancelDir = path.join(outDir, "cancel");
    const name = (seq) => "cmd-" + String(seq).padStart(6, "0");
    const respPath = (seq) => path.join(cmdDir, name(seq) + ".resp.json");
    const readResp = async (seq) => {
      assert.ok(await waitForFile(respPath(seq), 20_000), "应收到 seq=" + seq + " 的响应");
      return JSON.parse(fs.readFileSync(respPath(seq), "utf8"));
    };

    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    try {
      assert.ok(await waitForFile(path.join(outDir, "bridge.json")), "桥应就绪");
      fs.mkdirSync(cancelDir, { recursive: true });

      // ① 本轮取消：sentAt 在 req 里，cancelledAt 更大（cancel 后落盘）
      const raceSeq = 60;
      const sentAt = Date.now();
      writeRequest(
        cmdDir,
        name(raceSeq),
        JSON.stringify({ seq: raceSeq, command: "type", session: "race", text: "x", dryRun: true, sentAt }),
      );
      // req 已落盘；桥的快路径还停在下一个序号，只能等对齐枚举（~4s），cancel 先到
      const raceCancel = path.join(cancelDir, "race.json");
      fs.writeFileSync(raceCancel, JSON.stringify({ session: "race", cancelledAt: sentAt + 5 }), "utf8");
      const race = await readResp(raceSeq);
      assert.equal(race.cancelled, true, "本轮取消必须回 cancelled。桥日志：\n" + bridgeLog);
      assert.notEqual(race.ok, true, "本轮取消的命令不能被当成 dryRun 成功放行");
      assert.equal(race.dryRun, undefined, "取消的命令不应执行到 dryRun 分支");
      assert.equal(fs.existsSync(raceCancel), false, "本轮取消的标记也应被一次性消费");

      // ② 旧标记：cancelledAt 早于 sentAt → 消费后放行，dryRun 正常
      const oldSeq = 120;
      const oldSentAt = Date.now();
      writeRequest(
        cmdDir,
        name(oldSeq),
        JSON.stringify({ seq: oldSeq, command: "type", session: "old", text: "x", dryRun: true, sentAt: oldSentAt }),
      );
      const oldCancel = path.join(cancelDir, "old.json");
      fs.writeFileSync(oldCancel, JSON.stringify({ session: "old", cancelledAt: oldSentAt - 60_000 }), "utf8");
      const old = await readResp(oldSeq);
      assert.equal(old.ok, true, "旧标记不应误伤新命令。桥日志：\n" + bridgeLog);
      assert.equal(old.dryRun, true);
      assert.equal(fs.existsSync(oldCancel), false, "旧标记应被一次性消费");

      // ③ 旧标记消费后的下一条正常
      const nextSeq = 121;
      writeRequest(
        cmdDir,
        name(nextSeq),
        JSON.stringify({ seq: nextSeq, command: "type", session: "old", text: "x", dryRun: true, sentAt: Date.now() }),
      );
      const next = await readResp(nextSeq);
      assert.equal(next.ok, true, "旧标记被消费后，下一条应正常执行");
      assert.equal(next.dryRun, true);
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── 轮询策略：序号直探（快路径）+ 全量枚举对齐（慢路径）────────────────────
//
// 为什么值得测：映射文件夹的目录枚举会被 RDP 驱动器重定向的缓存卡住——2026-10-14 真机
// 实测，win+r 弹出「运行」框之后宿主刚写进的 req 在 Directory.GetFiles 里 20 秒内看不见。
// 桥因此改成直探 `cmd-<序号>.req.json`（File.Exists），枚举退成每 ~4s 一次的兜底对齐。
// 这里在宿主机上测的是**策略本身**（快路径即时、跳号能被兜住、迟到的 req 不被误判），
// 不是那个只有沙箱里才复现得出来的黑窗。

test(
  "轮询：序号直探即时；跳号靠对齐兜住；迟到 / 半截的 req 不弄死循环",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-poll-test-"));
    const cmdDir = path.join(outDir, "cmd");
    const name = (seq) => "cmd-" + String(seq).padStart(6, "0");
    const respPath = (seq) => path.join(cmdDir, name(seq) + ".resp.json");
    const readResp = (seq) => JSON.parse(fs.readFileSync(respPath(seq), "utf8"));

    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    try {
      assert.ok(await waitForFile(path.join(outDir, "bridge.json")), "桥应就绪");

      // ---- 快路径：序号从 1 起的连续三条命令应当「即时」回（不等 4s 的对齐周期）----
      const fastStart = Date.now();
      for (const seq of [1, 2, 3]) {
        writeRequest(cmdDir, name(seq), JSON.stringify({ seq, command: "ping" }));
        assert.ok(await waitForFile(respPath(seq), 5_000), `cmd-${seq} 应有响应。桥日志：\n${bridgeLog}`);
        assert.equal(readResp(seq).ok, true);
      }
      const fastMs = Date.now() - fastStart;
      assert.ok(fastMs < 3_000, `三条连续命令应走直探快路径（不等 4s 对齐），实际 ${fastMs}ms`);

      // ---- 跳号：下一个序号没来、更远的序号先到 → 最多一个对齐周期（~4s）被捡到 ----
      const jumpStart = Date.now();
      writeRequest(cmdDir, name(9), JSON.stringify({ seq: 9, command: "ping" }));
      assert.ok(await waitForFile(respPath(9), 8_000), `跳号应在一次对齐周期内被捡到。桥日志：\n${bridgeLog}`);
      const jumpMs = Date.now() - jumpStart;
      assert.ok(jumpMs < 8_000, `跳号对齐不该超过两个周期，实际 ${jumpMs}ms`);
      // 对齐之后 _nextSeq 跟上了：10 又走回快路径
      const afterStart = Date.now();
      writeRequest(cmdDir, name(10), JSON.stringify({ seq: 10, command: "ping" }));
      assert.ok(await waitForFile(respPath(10), 5_000));
      assert.ok(Date.now() - afterStart < 3_000, "对齐之后应回到快路径");

      // ---- 迟到：宿主只落了 .tmp、还没 rename → 桥看不到也不该误判 ----
      // （这正是黑窗的宿主机等价物：文件「还没出现」。同一个序号会被反复重探，落空不跳过）
      fs.writeFileSync(path.join(cmdDir, name(11) + ".tmp"), JSON.stringify({ seq: 11, command: "ping" }), "utf8");
      await sleep(1_200); // 桥至少转了两轮
      assert.ok(!fs.existsSync(respPath(11)), "req 还没出现，不该有任何响应");
      fs.renameSync(path.join(cmdDir, name(11) + ".tmp"), path.join(cmdDir, name(11) + ".req.json"));
      assert.ok(await waitForFile(respPath(11), 3_000), "rename 之后应立刻被直探捡到");
      assert.equal(readResp(11).ok, true);

      // ---- 半截内容：不当成功、不注入、循环继续 ----
      // （读失败那条路——rename 途中读不到——在桥里是静默下轮，Windows 上没法从测试进程
      //  确定性地制造「读不到」：node 打开文件默认带共享读写。这里测的是它的邻面。）
      fs.writeFileSync(path.join(cmdDir, name(12) + ".req.json"), '{"seq":12,"command":"type","text":"半截', "utf8");
      assert.ok(await waitForFile(respPath(12), 5_000));
      const broken = readResp(12);
      assert.equal(broken.ok, false, "半截请求不许当成成功");
      assert.match(broken.error, /text 字段/, "半截的 text 没有收尾引号，应当读不出来");
      assert.ok(!fs.existsSync(path.join(cmdDir, name(12) + ".req.json")), "坏请求也要删掉 req，不然会一直重跑");

      // 循环还活着
      writeRequest(cmdDir, name(13), JSON.stringify({ seq: 13, command: "ping" }));
      assert.ok(await waitForFile(respPath(13), 5_000), `坏请求之后循环应继续工作。桥日志：\n${bridgeLog}`);
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);


// ── CDP 命令：参数校验 / 错误文案 / 测试模式下不碰 Edge ─────────────────────
//
// ⚠ **红线**：快路径的 cdp-nav / cdp-observe 在真机上会 Process.Start msedge.exe——
// 在宿主上跑就是拉起用户真实的浏览器。所以这一组全部用桥的 `--no-browser` 测试缝
// （启动 Edge 那一步直接报错），验的是分派、参数校验与人话错误，不碰任何进程。
// 真机路径（起 Edge / WS / 截图 / 上传下载）只能由沙箱里的验收覆盖，这里如实不测。

test(
  "cdp-*：分派与参数校验；--no-browser 下绝不启动 Edge",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-cdp-test-"));
    const cmdDir = path.join(outDir, "cmd");

    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-browser", "--no-firewall"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    let seq = 0;
    const ask = async (body) => {
      seq += 1;
      const name = "cmd-" + String(seq).padStart(6, "0");
      writeRequest(cmdDir, name, JSON.stringify({ seq, ...body }));
      const respPath = path.join(cmdDir, name + ".resp.json");
      assert.ok(await waitForFile(respPath), `应收到响应。桥日志：\n${bridgeLog}`);
      return JSON.parse(fs.readFileSync(respPath, "utf8"));
    };

    try {
      assert.ok(await waitForFile(path.join(outDir, "bridge.json")), "桥应就绪");

      // 没起过 Edge：status 报 running:false 并给出下一步（不启动任何进程）
      // 不带 session = **汇总**形态（宿主在缓存到上限时靠它拿真值）
      const status = await ask({ command: "cdp-status" });
      assert.equal(status.ok, true);
      assert.equal(status.running, false);
      assert.equal(status.count, 0, "还没有任何会话实例");
      assert.deepEqual(status.sessions, []);

      // 带 session = 那个会话自己：回执里回显**安全化之后**的键。
      // 没起过也是 ok:true + running:false（宿主靠 running 决定要不要 cdp-start；status 是查询不是命令）
      const one = await ask({ command: "cdp-status", session: "agent-1" });
      assert.equal(one.ok, true);
      assert.equal(one.running, false);
      assert.equal(one.session, "agent-1");
      assert.match(one.hint, /computer_screenshot/, "要告诉模型可以退回像素工具");
      const sanitized = await ask({ command: "cdp-status", session: "..\\..\\evil / x" });
      assert.equal(sanitized.session, "______evil___x", "会话键进 profile 目录前必须安全化");

      // stop 幂等：没起过也回 ok（并且说是 default 会话、已经停过）
      const stopDefault = await ask({ command: "cdp-stop" });
      assert.equal(stopDefault.ok, true);
      assert.equal(stopDefault.session, "default");
      assert.equal(stopDefault.alreadyStopped, true);
      const stopOne = await ask({ command: "cdp-stop", session: "agent-1" });
      assert.equal(stopOne.ok, true);
      assert.equal(stopOne.session, "agent-1");

      // 参数校验失败都发生在「碰 CDP」之前（带 session 也一样）
      const noUrl = await ask({ command: "cdp-nav", session: "agent-1" });
      assert.equal(noUrl.ok, false);
      assert.match(noUrl.error, /需要 url/);

      const noSelector = await ask({ command: "cdp-click", session: "agent-1" });
      assert.equal(noSelector.ok, false);
      assert.match(noSelector.error, /需要 selector/);

      // 没起过这个会话的浏览器：报「没有在运行」并给出降级指引（宿主靠这句话自愈）
      const notRunning = await ask({ command: "cdp-observe", session: "agent-2" });
      assert.equal(notRunning.ok, false);
      assert.match(notRunning.error, /没有在运行/);
      assert.match(notRunning.error, /computer_screenshot/);

      const noText = await ask({ command: "cdp-type", selector: "#q" });
      assert.equal(noText.ok, false);
      assert.match(noText.error, /需要 text/);

      const noWait = await ask({ command: "cdp-wait" });
      assert.equal(noWait.ok, false);
      assert.match(noWait.error, /selector 或 ms/);

      const badUploadDir = await ask({ command: "cdp-upload", selector: "#f", path: "C:\\Windows\\win.ini" });
      assert.equal(badUploadDir.ok, false);
      assert.match(badUploadDir.error, /只接受/);
      assert.match(badUploadDir.error, /orbita-out/);

      const badDownloadDir = await ask({ command: "cdp-download", selector: "#f", dir: "C:\\Windows\\Temp" });
      assert.equal(badDownloadDir.ok, false);
      assert.match(badDownloadDir.error, /orbita-out/);

      const badOp = await ask({ command: "cdp-tabs", op: "delete" });
      assert.equal(badOp.ok, false);
      assert.match(badOp.error, /list 或 switch/);

      // PR5：新命令的参数闸门都在「碰 CDP」之前
      const noKey = await ask({ command: "cdp-key", session: "agent-1" });
      assert.equal(noKey.ok, false);
      assert.match(noKey.error, /需要 key/);

      const noDelta = await ask({ command: "cdp-scroll", session: "agent-1" });
      assert.equal(noDelta.ok, false);
      assert.match(noDelta.error, /deltaY 或 deltaX/);

      const noChoice = await ask({ command: "cdp-select", selector: "#s" });
      assert.equal(noChoice.ok, false);
      assert.match(noChoice.error, /value、label 或 index/);

      // cdp-value（P0-4）：缺 selector 在碰 CDP 之前就拒（--no-browser 下也能验）
      const noValueSelector = await ask({ command: "cdp-value", session: "agent-1" });
      assert.equal(noValueSelector.ok, false);
      assert.match(noValueSelector.error, /需要 selector/);

      const badDialog = await ask({ command: "cdp-dialog", perform: "explode" });
      assert.equal(badDialog.ok, false);
      assert.match(badDialog.error, /accept \/ dismiss \/ input \/ policy/);

      // PR5 P1：布尔 auto 必须按原始 JSON 解析（裸 false 不能静默回落 true）。
      // policy 分支不碰 CDP，--no-browser 下也能验到真实回执。
      const policyOff = await ask({ command: "cdp-dialog", perform: "policy", auto: false });
      assert.equal(policyOff.ok, true);
      assert.equal(policyOff.auto, false, "裸 false 必须回 auto:false");
      const policyOn = await ask({ command: "cdp-dialog", perform: "policy", auto: true });
      assert.equal(policyOn.auto, true);
      const policyDefault = await ask({ command: "cdp-dialog", perform: "policy" });
      assert.equal(policyDefault.auto, true, "缺省 true");
      const policyOffString = await ask({ command: "cdp-dialog", perform: "policy", auto: "false" });
      assert.equal(policyOffString.auto, false, "字符串 false 也兼容");

      const badPdfDir = await ask({ command: "cdp-pdf", dir: "C:\\Windows\\Temp" });
      assert.equal(badPdfDir.ok, false);
      assert.match(badPdfDir.error, /orbita-out/);

      const badPdfName = await ask({ command: "cdp-pdf", fileName: "..\\evil.pdf" });
      assert.equal(badPdfName.ok, false);
      assert.match(badPdfName.error, /fileName/);

      const unknown = await ask({ command: "cdp-eval", expression: "1+1", session: "agent-1" });
      assert.equal(unknown.ok, false);
      assert.match(unknown.error, /未知的 CDP 命令/);

      // 会去起 Edge 的命令：cdp-start 被测试缝挡住；其余命令报「浏览器没在运行」
      // （宿主那边会先自动 cdp-start，所以这句只在自动拉起也失败时才会被模型看到）
      const start = await ask({ command: "cdp-start", session: "agent-3" });
      assert.equal(start.ok, false, "cdp-start 在 --no-browser 下不许成功");
      assert.match(start.error, /测试模式/);
      assert.match(start.error, /computer_screenshot/, "错误里要有降级指引");

      // 启动失败不占名额：下一次发同一个会话的命令仍然按「没在运行」报，而不是「已起过」
      const afterFailedStart = await ask({ command: "cdp-status", session: "agent-3" });
      assert.equal(afterFailedStart.running, false);
      assert.equal(afterFailedStart.session, "agent-3");

      for (const body of [
        { command: "cdp-nav", url: "https://example.com/" },
        { command: "cdp-observe" },
        { command: "cdp-shot" },
        { command: "cdp-extract" },
        { command: "cdp-key", key: "Enter" },
        { command: "cdp-reload" },
        { command: "cdp-scroll", deltaY: 300 },
        { command: "cdp-select", selector: "#s", value: "a" },
        { command: "cdp-value", selector: "#q" },
        { command: "cdp-pdf" },
      ]) {
        const resp = await ask(body);
        assert.equal(resp.ok, false, `${body.command} 在 --no-browser 下不许成功`);
        assert.match(resp.error, /没有在运行/, `${body.command} 应报浏览器未启动：${JSON.stringify(resp)}`);
        assert.match(resp.error, /computer_screenshot/, `${body.command} 的错误里要有降级指引`);
      }

      // 循环还活着（CDP 分支报错不能弄死命令循环）
      const ping = await ask({ command: "ping" });
      assert.deepEqual(ping, { ok: true });

      // 没留下任何 jpg 兄弟文件（截图命令在测试缝下根本没跑）
      assert.deepEqual(fs.readdirSync(cmdDir).filter((f) => f.endsWith(".jpg")), []);
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      killLeftoverWorkers(outDir);
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── worker 层（v1.5-3）：cdp-* 由该会话自己的可杀 worker 子进程执行 ────────────────
//
// 为什么这一层只能靠自测证：它的全部能力都是「进程能起来、能到点被杀、崩了能再起」，
// 纯函数测不到；而真机验收（沙箱 + Edge）太贵，且在这里碰 msedge 是红线。
// `--selftest-worker` 自己起一个子桥（--no-browser --test-hooks），再扮演宿主发命令：
//   ① worker 被拉起并应答 worker-ping（pid 与 worker.json 一致）
//   ② 转发超时（worker-hang 睡 60s）→ 主桥 taskkill，回执是「没有响应（<命令> 超时）」
//   ③ 超时后下一条命令拉起新 worker；把新 worker 打死，下一条还能拉起
//   ④ worker-stop → worker 自己退出（不是被 taskkill 带走的）
//   ⑤ 没有 worker 时汇总 cdp-status 只回 0 个、不拉新进程

test(
  "worker 层 selftest：拉起 / 超时被杀 / 崩了能重启 / 自己退出（全程不碰 Edge）",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 180_000 },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-worker"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 150_000,
    });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    // 只解析最后一行：万一自测进程自己也往 stdout 写了一条日志，不该把整份回执打坏
    const line = (r.stdout ?? "").trim().split(/\r?\n/).filter((text) => text.length > 0).pop();
    const parsed = JSON.parse(line);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 12, `用例数应 >= 12，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
    console.log(`    worker 自测：${parsed.cases} 条断言全过`);
  },
);

// ── 超时杀 worker 之后的自愈（v1.5-3 真机第一轮的 bug）─────────────────────────
//
// 现场：40s 超时杀 worker 只杀进程树、不删 profile（故意的：登录态要留），于是
// `<profile>\DevToolsActivePort` 里还留着上一只 Edge 的端口。新 Edge 起来后
// WaitForPortFile 一进循环就看见「文件已存在」立刻回 true，把旧端口当成新端口 →
// 下一条 cdp-start 回「Unable to connect to the remote server」，模型既看不懂也修不了。
//
// 修复的两半都要钉住：
//   ① 起 Edge **之前**清掉旧端口文件（顺序错了等于没修）——纯函数行为由
//      `--selftest-worker` 的 ⑥ 那组断言覆盖；
//   ② 连不上要在 guest 内重试，最后回一句带下一步的人话，而不是把 .NET 的裸错误扔给模型。
// 真 Edge 只能在沙箱里验（宿主上碰 msedge 是红线），所以这里锁源码里的顺序与文案。

test("超时杀 worker 后的自愈：起 Edge 前清旧端口文件，连不上在 guest 内重试", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");

  const clearAt = src.indexOf("ClearStalePortFile(_profileDir)");
  const startAt = src.indexOf("Process.Start(new ProcessStartInfo(exe, args))");
  assert.ok(clearAt > 0, "Launch() 里应当清旧端口文件");
  assert.ok(startAt > 0, "Launch() 里应当启动浏览器");
  assert.ok(clearAt < startAt, "清端口文件必须排在 Process.Start 之前——晚了就是把旧端口当新端口用");

  // 连接要重试（不是一次 HttpGet 失败就抛），且重试前重读端口文件
  assert.match(src, /ConnectRetryMs/);
  assert.match(src, /RefreshPortFromFile\(\)/);
  // 最终失败也要给模型一句能照着做的：裸的 "Unable to connect to the remote server" 不算
  assert.match(src, /稍后重试一次 sandbox_navigate/);
  assert.match(src, /computer_screenshot \/ computer_click 像素工具/);
});

// ── 注入失败文案（B）────────────────────────────────────────────────────
//
// 真机在垂死 / 未就绪的沙箱里拿到「SendInput 只送达 0/4（错误码 5）」，模型只能看见一个
// 裸数字，白试了两轮。这条**测不了那条路径**（要 SendInput 真的失败，而宿主上跑注入是红线），
// 所以照约定直接断言源码里的文案常量：它被删掉 / 被改回裸错误码时这条会红。

test("注入失败文案：错误码 5 带人话解释（模型看得到的就这一句）", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(src, /DescribeSendInputError/);
  assert.match(src, /错误码 5 = 拒绝访问/);
  assert.match(src, /先截图确认沙箱状态/);
  // 文案要接进异常消息里，不能只定义不用
  assert.match(src, /个事件（" \+ DescribeSendInputError/);
});

// ── 像素输入的回执：交付语义（三档）─────────────────────────────────────
//
// 成功路径（SendInput 返回全部送达）**测不了**：它必须真的注入，而宿主上注入是红线。
// 所以照约定断言源码：四条命令的成功回执都走 DispatchedReceipt()，且它只声明
// 「已派发、未验证」；明确的失败一律带 delivery:failed（参数校验那部分在
// 上面的 dryRun 测试里已经真跑过）。

test("像素输入回执：成功=dispatched、失败=failed，且 ok 保留（向后兼容）", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");

  // 成功回执只有两处构造（一个无准入、一个带准入）：改它们就同时改了四条命令。
  // 两个都接 `suffix`（让路的 yielded / waitedMs，没让路时是空串）。
  assert.match(src, /private static string DispatchedReceipt\(string suffix\)/);
  assert.match(src, /"\{\\"ok\\":true,\\"delivery\\":\\"dispatched\\"" \+ suffix \+ "\}"/);
  // 四条命令的成功路径都接上它（而不是各写各的 ok:true）。
  // click / scroll 带准入字段（DispatchedReceipt(suffix, admit)），type / key 没有目标坐标。
  const dispatchedCalls = src.match(/return DispatchedReceipt\([^)]*\);/g) ?? [];
  // click 自 0.18.0 起自己拼回执（要带 ROI diff 的 changed 字段），所以走 DispatchedReceipt 的是 3 处
  assert.equal(dispatchedCalls.length, 3, "type / key / scroll 各一处；click 带 ROI diff 自己拼");
  // click 的 dispatched 回执必须把画面结论（changed / unchanged / uncertain）带上
  assert.match(src, /Perception\.DeltaFields\(delta\)/);
  // 本刀不产出 applied：留了位置但不能凭空声称生效（注释里提到不算，回执字面量才算）
  assert.equal(src.includes('\\"delivery\\":\\"applied\\"'), false, "applied 这一档留空位，不在桥里凭空写出来");

  // 四条命令里的明确失败都带 failed（参数非法 / SendInput 返回值不对 / 找不到目标）
  for (const [name, pattern] of [
    ["click", /点击失败：" \+ JsonEscape\(ex\.Message\)/],
    ["type", /输入失败：" \+ JsonEscape\(ex\.Message\)/],
    ["key", /按键失败：" \+ JsonEscape\(ex\.Message\)/],
    ["scroll", /滚动失败：" \+ JsonEscape\(ex\.Message\)/],
  ]) {
    assert.match(src, pattern, `${name} 的注入异常应翻译成人话`);
  }
  const failedReceipts = src.match(/\\"delivery\\":\\"failed\\"/g) ?? [];
  assert.ok(failedReceipts.length >= 8, `明确失败都要报 failed，实际只有 ${failedReceipts.length} 处`);
});

// ── 注入证据（0.15.0）：setValue 读回 + SendInput partial ──────────────────
//
// 这两条都需要真桌面才能端到端验（一个要 UIA 读回，一个要 SendInput 真的只插一半），
// 在宿主上注入是红线。所以能在这里钉住的是：规划/判定这些纯函数（--selftest-input /
// --selftest-uia）、以及「源码里真的接上了」这几条结构断言。

test(
  "像素注入 partial 规划 selftest：卡住的键 / 按钮、反序补发、文案上限（不注入、不碰桌面）",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 60_000 },
  () => {
    const r = spawnSync(exePath, ["--selftest-input"], { encoding: "utf8", windowsHide: true, timeout: 45_000 });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse((r.stdout ?? "").trim().split(/\r?\n/).filter((line) => line.length > 0).pop());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 20, `规划用例应成规模，实际 ${parsed.cases}`);
  },
);

test("partial 的产出路径在源码里真的接上了（SendInput 少送几个 → 补发松开 + partial 回执）", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  // 少了几个不再直接抛失败：只有「一个都没插入」才是 refuse
  assert.match(src, /if \(sent == 0\)/, "只有插入数 0 才当失败");
  assert.doesNotMatch(src, /sent != \(uint\)inputs\.Length/, "少送几个不能再直接抛成 failed");
  // 补发松开的规划与发送都是真调用（不是只定义了函数）
  const plans = src.match(/PlanStuckReleases\(/g) ?? [];
  assert.ok(plans.length >= 5, `四条命令 + 定义本身都要走规划，实际 ${plans.length} 处`);
  const releases = src.match(/ReleaseStuckInputs\(/g) ?? [];
  assert.ok(releases.length >= 5, `四条命令都要真补发松开，实际 ${releases.length} 处`);
  // partial 回执带人话与 released（补发失败不假装成功）
  assert.ok(src.includes('\\"delivery\\":\\"partial\\"'), "partial 要作为回执字面量出现");
  assert.ok(src.includes('\\"released\\":'), "回执要说清补发松开成没成");
  assert.match(src, /PartialNote\(/, "差几个事件 / 补松开了哪些要有一句人话");
  assert.ok(src.includes(" 等 ") && src.includes(" 个"), "超过 5 个键名只报数量");
  // 测试缝 forceInsertCount：四条像素命令都只经 SendInputsFirst 截短，且**不重写 batch**——
  // 重写过一次（真机 2026-11-22：key 先把 batch 换成切片再比 sent < batch.Length，
  // partial 永远不触发），这里把它钉住：比较必须对着请求的那一批。
  const forced = src.match(/SendInputsFirst\(/g) ?? [];
  assert.ok(forced.length >= 5, `四道命令 + 定义本身都要走 SendInputsFirst，实际 ${forced.length} 处`);
  assert.doesNotMatch(src, /batch = SliceBatch\(/, "截短不能重写 batch（否则 partial 的比较失效）");
  // 只有 --test-hooks 的桥认这个字段
  assert.match(src, /if \(!WorkerHost\.TestHooks\) return 0;/, "测试缝必须先判 --test-hooks");
});

test("uia-act setValue 的读回证据在源码里真的接上了（两种读回 + 密码框不带值）", () => {
  const uia = fs.readFileSync(path.join(scriptDir, "Uia.cs"), "utf8");
  // 两条读回通道都在，且有先后（ValuePattern 优先）
  assert.match(uia, /SlotValueCurrentValue/, "ValuePattern.Current.Value 是主路径");
  assert.ok(
    uia.indexOf("SlotValueCurrentValue") < uia.indexOf("SlotTextRangeGetText"),
    "ValuePattern 先试，TextPattern 是退路",
  );
  assert.match(uia, /TextPatternId = 10014/);
  // 判定必须在 setValue 分支里、且把 evidence 写进回执
  assert.ok(uia.indexOf('if (action == "setValue")') < uia.indexOf("ReadCurrentValue(target"), "读回发生在 setValue 之后");
  assert.ok(uia.includes('\\"evidence\\":{\\"kind\\":\\"value\\"'), "回执里的 evidence 形状与宿主契约对齐");
  // 三档都接：confirmed / suspected_noop / unverifiable
  assert.match(uia, /\"confirmed\"/);
  assert.match(uia, /\"suspected_noop\"/);
  assert.match(uia, /\"unverifiable\"/);
  // 密码框只写一致/不一致，值本身绝不进证据
  assert.match(uia, /密码框：读回值与期望一致/);
  assert.match(uia, /密码框：读回值与期望不一致/);
  const verdict = uia.slice(
    uia.indexOf("internal static ReadbackVerdict JudgeSetValueReadback"),
    uia.indexOf("private static bool ReadbackMatches"),
  );
  // 密码框分支必须**在拼 detail 之前返回**，且那里一个值都不引用（只写一致/不一致）
  const secretBranch = verdict.slice(verdict.indexOf("if (isPassword)"), verdict.indexOf("string where ="));
  assert.ok(secretBranch.length > 0, "密码框分支要单独一段");
  assert.ok(secretBranch.indexOf("QuoteForDetail") < 0, "密码框分支里不能拼值（会写进 evidence）");
  assert.ok(secretBranch.indexOf("actual") < 0, "密码框分支里不能碰读回值");
  // detail 不塞超长文本
  assert.match(uia, /EvidenceDetailMax = 200/);
  assert.match(uia, /已截断/);
});

test("密码框三车道拒绝在源码里都接上了（CDP 先于 clear / UIA 先于写 / 像素先查焦点）", () => {
  const cdp = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");
  assert.ok(cdp.includes("password-field"), "CDP 回执要带机器可读的 errorCode");
  assert.ok(cdp.includes("PasswordGateJs()"), "密码判定必须来自唯一的 JS 片段");
  assert.ok(
    cdp.indexOf("PasswordGateJs()") < cdp.indexOf("el.value=''"),
    "密码判定必须在清空旧值之前（否则页面值已经变了）",
  );

  const uia = fs.readFileSync(path.join(scriptDir, "Uia.cs"), "utf8");
  assert.ok(uia.includes("SlotGetFocusedElement"), "焦点控件走 IUIAutomation.GetFocusedElement（槽 8）");
  assert.ok(uia.includes("PasswordState("), "焦点判定要收成可自测的三档纯函数");
  // 只看 uia-act 的执行体（BuildActJson）：0.18.0 起文件对话框也用了 SetValueFn，
  // 全文首现顺序不再代表「uia-act 先判密码再写」。
  const actBody = uia.slice(
    uia.indexOf("private static string BuildActJson"),
    uia.indexOf("private static IntPtr FindByName"),
  );
  assert.ok(
    actBody.indexOf("ReadIsPassword(target)") >= 0 &&
      actBody.indexOf("ReadIsPassword(target)") < actBody.indexOf("Slot<SetValueFn>"),
    "UIA setValue 必须在真正写入之前判 IsPassword",
  );
  assert.ok(uia.includes('\\"errorCode\\":\\"password-field\\"'), "UIA 拒绝也要带同一个 errorCode");

  const program = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  const typeBody = program.slice(program.indexOf("private static string ExecuteType"), program.indexOf("private static string ExecuteKey"));
  assert.ok(typeBody.includes("FocusedPasswordState"), "像素 type 注入前要读焦点控件");
  assert.ok(
    typeBody.indexOf("FocusedPasswordState") < typeBody.indexOf("SendInputsFirst"),
    "判定必须先于任何 SendInput",
  );
  assert.ok(typeBody.includes("passwordStateUnknown"), "UIA 不可用要记录 unknown，不改现有行为");
});

// ── launch 路径闸门的纯函数自测（--selftest-launch）────────────────────────────
//
// launch 能 Process.Start 任意 exe，边界就是那道路径闸门；它是纯函数，宿主上就能测，
// 不必起沙箱、更不必真启动一份打包版（在宿主上真启动打包版属于红线）。

test(
  "launch 路径闸门 selftest：只放行沙箱桌面下的 .exe，.. / 大小写 / 相对路径都被判对",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-launch"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 8, `用例数应 >= 8，实际 ${parsed.cases}`);
  },
);

// ── 命令幂等（--selftest-command-id / 文件协议）────────────────────────────────
//
// 同一个 commandId 重试必须回原回执且不重复执行；账本有界；取消过的 id 不复活。
// 纯逻辑在 --selftest-command-id 里验，文件协议这里套一遍真实请求（type + dryRun）。
test(
  "commandId 幂等 selftest：命中 / LRU 淘汰 / 取消终态 / 坏 id",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-command-id"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 8, `用例数应 >= 8，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

test(
  "commandId 幂等（文件协议）：同 id 第二次回 cached、回执同源、不重复执行",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-commandid-"));
    const cmdDir = path.join(outDir, "cmd");
    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));
    let seq = 0;
    const ask = async (body) => {
      seq += 1;
      const name = "cmd-" + String(seq).padStart(6, "0");
      writeRequest(cmdDir, name, JSON.stringify({ seq, ...body }));
      const respPath = path.join(cmdDir, name + ".resp.json");
      assert.ok(await waitForFile(respPath), `应收到响应。桥日志：\n${bridgeLog}`);
      const resp = JSON.parse(fs.readFileSync(respPath, "utf8"));
      fs.rmSync(respPath, { force: true });
      return resp;
    };
    try {
      assert.ok(await waitForFile(path.join(outDir, "bridge.json")), "桥应就绪");
      const image = { command: "type", session: "s1", text: "x", dryRun: true, commandId: "cid-int-1" };
      const first = await ask(image);
      const second = await ask(image);
      assert.equal(first.ok, true);
      assert.equal(first.dryRun, true);
      assert.equal(first.cached, undefined, "第一次不能标 cached");
      assert.equal(second.cached, true, "同 commandId 第二次必须标 cached");
      assert.equal(second.dryRun, true);
      assert.equal(second.text, first.text);
      // 命中要留一行诊断日志：commandId + 会话，不回显命令载荷（dryRun 文本也别出现）
      assert.match(bridgeLog, /命令幂等命中（cached）：commandId=cid-int-1，会话=s1/);
    } finally {
      try { bridge.kill(); } catch { }
      killLeftoverWorkers(outDir);
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

test("命令幂等命中日志在源码里接上了（cached / 等待在飞 / cancelled 三支，不回显 raw）", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(src, /命令幂等命中（cached）：commandId=/);
  assert.match(src, /命令幂等命中（cached，等待在飞结束）：commandId=/);
  assert.match(src, /命令幂等命中（cancelled）：commandId=/);
  assert.doesNotMatch(src, /命令幂等命中[^;]*\+\s*raw/, "日志不能把原始请求拼进去");
});

// ── 按窗口截图（win-list / win-shot，0.9.0）────────────────────────────────────
//
// 为什么要它：整桌面截图要排队（desktop:exclusive），而 PrintWindow 读窗口自己的 surface，
// 被别的窗口完全遮住也拍得到（真沙箱实测逐像素一致）。这条能力一旦回一张黑图而报成功，
// 模型会对着黑屏「操作」——所以黑帧判定的边界比截图本身更值得测。
//
// 纯函数部分在宿主上就能测（--selftest-shot）：枚举过滤、标题匹配、黑帧阈值、缩放。
// 真机才验的部分（能不能列出 Edge / 遮挡下能不能拍 / 最小化恢复）交给沙箱验收。

test(
  "按窗口截图 selftest：过滤 / 标题匹配 / 黑帧判定 / 缩放都是纯函数（不启进程、不碰桌面）",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-shot"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 30, `用例数应 >= 30，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

test("win-list / win-shot 进命令清单，黑帧自检与最小化恢复不是可选项（源码级，不真截图）", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(src, /command == "win-list"/, "Execute 里必须分派 win-list");
  assert.match(src, /command == "win-shot"/, "Execute 里必须分派 win-shot");
  assert.match(src, /--selftest-shot/, "纯函数自测要能从命令行跑到");

  const shot = fs.readFileSync(path.join(scriptDir, "WinShot.cs"), "utf8");
  // 遮挡下拍得到，靠的就是 PW_RENDERFULLCONTENT
  assert.match(shot, /PW_RENDERFULLCONTENT/);
  // 返回值不可信（Chromium flags=0 回 TRUE 但全黑）：必须做黑帧自检 + 重试一次
  assert.match(shot, /LooksBlack\(mean, blackRatio\)/);
  assert.match(shot, /for \(int attempt = 0; attempt < 2; attempt\+\+\)/);
  // 最小化窗口只允许用 SW_SHOWNOACTIVATE 恢复（抢焦点会打扰正在操作的人）
  assert.match(shot, /SW_SHOWNOACTIVATE/);
  assert.ok(shot.indexOf("SW_SHOWNOACTIVATE") < shot.indexOf("Capture(hwnd, flags"), "先恢复再拍");
  // 拍不到时给模型一句能照着换路的人话，且不许把黑图当成功回
  assert.match(shot, /computer_screenshot/);
  assert.match(shot, /这个窗口拍不到/);
});

// ── 关机请求（shutdown 命令 + shutdown.request，0.13.0）──────────────────────────
//
// **这条只做源码级断言，绝不真执行**：一下 shutdown 关的就是跑测试的这台机器。
// 它要守住的语义有三件：
//   ① 命令流里认 `shutdown`（宿主 stop 的主路径）；
//   ② 桥启动时读 out\shutdown.request（「刚起就关」时命令通道还没通，只有文件带得进来）；
//   ③ 读完删文件 + 只认 10 分钟内的热请求——out 目录跨沙箱复用，旧文件不能关掉新沙箱。
test("关机请求：命令分派 + 启动时读 shutdown.request + 读完删除且有 10 分钟新鲜度闸（源码级，不执行）", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(src, /command == "shutdown"/, "Execute 里必须分派 shutdown");
  assert.match(src, /ConsumeShutdownRequest\(\)\) return 0;/, "启动时（进命令循环之前）必须先兑现关机请求");
  assert.match(src, /ShutdownRequestFile = "shutdown\.request"/, "文件名要与宿主 COMPUTER_USE_SHUTDOWN_REQUEST_FILE 一致");
  assert.match(src, /File\.Delete\(path\)/, "读完要删：out 目录跨沙箱复用，留着会把下一次也关掉");
  assert.match(src, /FromMinutes\(10\)/, "只认 10 分钟内的请求（旧文件不关新沙箱）");
  assert.match(src, /shutdown\.exe", "\/s \/t 0 \/f"/, "/s /t 0 /f：不等，VM 停掉后窗口自然消失");
  // 启动时的兑现必须在写 bridge.json 之前（否则宿主会看见一个马上要死的桥）
  assert.ok(
    src.indexOf("ConsumeShutdownRequest()) return 0;") < src.indexOf("WriteBridgeJson();"),
    "兑现在通告之前：宿主不需要看见一个立刻要关的沙箱",
  );
});

// ── UIA 车道（uia-list / uia-act，0.10.0）────────────────────────────────────────
//
// 为什么需要它：像素输入（SendInput）是全局输入，多会话只能靠桌面租约串行；UIA 按控件
// 调模式，不需要窗口在前台。这条车道最容易出「静默错」的两处是：AutoSetFocus 没关掉
// （换了条路抢焦点）与 UIA 调用卡死整条桥（CPU 级阻塞）。前者由 COM 层关开关并读回确认，
// 后者由独立 STA 线程 + 看门狗兜住——两者都不能在宿主上跑，所以这里分两半验：
//   ① 纯函数用 --selftest-uia（ref 编号 / 动作→模式 / 参数校验 / 超时与降级文案）；
//   ② COM 调用链、超时是否真的不拖死桥、能否真的点中按钮，只能真机（沙箱）验收。

test(
  "UIA 纯函数 selftest：ref 编号 / 动作→模式 / 参数校验 / 超时与降级文案（不启 COM、不碰桌面）",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-uia"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    // 0.14.0 把 ref token / 稳定 id / 历史与代次 / diff / since 五组纯逻辑加进来，
    // 用例数从 ~100 抬到 140：门槛钉在 130，删掉任何一组都会红
    assert.ok(parsed.cases >= 130, `用例数应 >= 130，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

test(
  "输入让路纯函数 selftest：判定表 / 等待上限 / tick 回绕 / 归属判定（不装钩子、不碰桌面）",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-yield"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    // 宿主上能验的就是「判定」这部分（钩子本身要沙箱）：用例数钉在 40 以上，别越改越少
    assert.ok(parsed.cases >= 40, `用例数应 >= 40，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

// ── 密码框遮罩（0.12.0）────────────────────────────────────────────────────────
//
// 这张图会进模型上下文，密码不该在里面。遮罩算法的每一步都是纯整数运算（平移 / 裁剪 /
// 过期判定），所以在宿主上就能验完；真机上要验的是另外两件：uia-list 真的读到了密码框
// （vtable 槽 35 是对的）、截图里那块真的是黑的——交给沙箱验收（p1-mask-probe.mjs）。

test(
  "密码框遮罩 selftest：平移 / 裁剪 / DPI 不换算 / 过期策略 / 缓存 / 回执字段",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-mask"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    // 用例数钉在 50 以上：这一组里包含「坐标不换算」「过期边界」「缓存不被外部改到」
    // 这些删掉就再也发现不了的断言，别越改越少
    assert.ok(parsed.cases >= 50, `用例数应 >= 50，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

test("遮罩接在两条截图路径上，且出图/缩放之前（源码级，不真截图）", () => {
  const program = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(program, /--selftest-mask/, "纯函数自测要能从命令行跑到");
  // 整桌面截图：先涂黑、再缩放。顺序反了就会把黑块放大成错的尺寸（位置也会偏）
  assert.ok(program.indexOf("Mask.Paint(full, mask.Rects)") >= 0, "screenshot 必须涂黑");
  assert.ok(
    program.indexOf("Mask.Paint(full, mask.Rects)") < program.indexOf("WinShot.FitLongEdge(nativeW, nativeH, maxWidth, out outW, out outH)"),
    "涂黑必须在缩放之前",
  );

  const winShot = fs.readFileSync(path.join(scriptDir, "WinShot.cs"), "utf8");
  assert.ok(winShot.indexOf("Mask.Paint(captured, mask.Rects)") >= 0, "win-shot 必须涂黑");
  assert.ok(
    winShot.indexOf("Mask.Paint(captured, mask.Rects)") < winShot.indexOf("EncodeScaled(captured, nativeW, nativeH, outW, outH)"),
    "涂黑必须在编码/缩放之前",
  );
  // 窗口截图的图像原点是窗口（PW_CLIENTONLY 回退路径下是客户区）左上角：取错原点就遮偏
  assert.match(winShot, /ClientToScreen/);

  // 两条车道共用一份回执拼法（两处各拼一遍迟早拼出两种形状）
  assert.ok(program.indexOf("Mask.CaptureFields(mask)") >= 0 && winShot.indexOf("Mask.CaptureFields(mask)") >= 0);


  const uia = fs.readFileSync(path.join(scriptDir, "Uia.cs"), "utf8");
  assert.match(uia, /SlotCurrentIsPassword/, "isPassword 走 vtable 槽（与 ReadBool 同一套）");
  assert.match(uia, /PasswordRects\.Record\(key,/, "uia-list 结束时要记账给截图用");
  // 密码框必须在 IsListable **之前**判：Chromium 的密码框常常没有 name/automationId
  assert.ok(
    uia.indexOf("bool isPassword = ReadIsPassword(element)") < uia.indexOf("if (!IsListable(isControl"),
    "密码框要在过滤之前收集（否则会被过滤掉，遮罩就漏了）",
  );
});

test(
  "UIA 客户端自检：COM 客户端拿得到、AutoSetFocus 关掉并读回（只建 in-proc 对象，不取任何窗口）",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 60_000 },
  () => {
    // 这条路径是 COM interop 唯一的硬风险面（CLSID / IID / vtable 槽），纯函数测不到它；
    // 但它只动我们自己的 in-proc 客户端对象、不取窗口、不调任何模式，所以在宿主上跑是安全的。
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-uia-client"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 45_000,
    });
    assert.equal(r.status, 0, `UIA 客户端自检应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const line = (r.stdout ?? "").trim().split(/\r?\n/).filter((text) => text.length > 0).pop();
    const parsed = JSON.parse(line);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.autoSetFocus, true, "Win8+ 的 CUIAutomation8 必须能把 AutoSetFocus 关掉");
  },
);

// ── 感知层（0.14.0）：带代次的 ref + diff ─────────────────────────────────────
//
// 两个真实痛点：每次都回全量（长任务里模型每轮读一遍同样的清单）、ref 是位置式的
// （窗口一变，旧 ref 指向另一个控件，而模型看不出来）。这一层的关键正确性有三条，
// 都是能在宿主上钉住的：
//   ① 稳定 id 跨两次枚举一致（RuntimeId 优先，退化到属性哈希）——diff 只按它比；
//   ② 代次每 list 一次 +1，旧代次的 ref 明确拒绝（文案含「重新 list」）；
//   ③ since 的三种处境：全量 / diff / 太旧回全量并说明。
// 真机上要另验的是「同一个窗口两次 list 的 stableId 真的对得上」（RuntimeId 真值）
// 与「过期 ref 真机被拒」——那要沙箱，纯函数替不了。
test("感知层源码级纪律：ref token、稳定 id、历史保留上限、diff 的按 id 比对", () => {

  const uia = fs.readFileSync(path.join(scriptDir, "Uia.cs"), "utf8");
  // ref 的对外写法拼在一个地方（模型照抄的就是它）
  assert.match(uia, /return "g" \+ generation\.ToString/, "ref token 只该有一个拼法");
  assert.match(uia, /internal const int Retain = 5/, "每个窗口只留最近 5 代（别把内存当无限）");
  // 稳定 id：RuntimeId 优先，取不到才退化——顺序反了 diff 就会莫名抖
  assert.ok(
    uia.indexOf("StableIdFromRuntimeId(runtimeId)") < uia.indexOf("FallbackStableId(controlType, className, name, automationId)"),
    "稳定 id 必须先试 RuntimeId，再退化到属性哈希",
  );
  assert.match(uia, /SlotGetRuntimeId = 3 \+ 2 - 1/, "GetRuntimeId 的 vtable 槽（对头文件数过）");
  assert.match(uia, /SafeArrayDestroy\(array\)/, "GetRuntimeId 的 SAFEARRAY 要销毁（否则每条元素泄漏一块）");
  // 代次只增不减：看门狗换掉历史时 _store 被替换，但 Generations 不重建
  assert.match(uia, /private static readonly UiaGenerations Generations/, "代次计数器要在历史被丢弃时仍然保留");
  // diff 按稳定 id 比，不按序号比
  assert.match(uia, /before\.ById\.TryGetValue\(now\.StableId, out old\)/, "diff 要按稳定 id 比对");
  // 过期 ref 的拒绝文案（真机验收会搜这句）
  assert.match(uia, /先重新 list 再动作/, "旧代次必须让模型「重新 list」而不是自己猜");
});

test("UIA 车道的三条硬纪律写进源码：AutoSetFocus 关+读回、STA 看门狗、不支持模式退回像素", () => {
  const src = fs.readFileSync(path.join(scriptDir, "Uia.cs"), "utf8");
  // ① AutoSetFocus：必须真的写下去，并且读回确认（put 成功不等于生效）
  assert.match(src, /SlotPutAutoSetFocus/, "必须调 put_AutoSetFocus");
  assert.match(src, /SlotGetAutoSetFocus/, "必须读回 get_AutoSetFocus 确认");
  assert.ok(
    src.indexOf("put_AutoSetFocus") >= 0 && src.indexOf("SlotGetAutoSetFocus") >= 0,
    "关掉与读回两半都要在",
  );
  // ② 看门狗：STA 线程 + 到点放弃线程（不能 Join 死等，也不能阻塞命令循环）
  assert.match(src, /SetApartmentState\(ApartmentState\.STA\)/);
  assert.match(src, /IsBackground = true/);
  assert.match(src, /目标窗口没有响应（UIA 调用超时/);
  assert.match(src, /_generation\+\+/, "超时必须让当前 STA 线程作废（否则下一条命令还排在它后面）");
  // ③ 不支持的模式要给人话 + 像素退路，不能静默失败
  assert.match(src, /这个控件不支持 /);
  assert.match(src, /computer_click \/ computer_type 的像素路径/);
  // UIA 调用绝不能在主命令线程上直接跑（那就是把桥堵死）
  assert.match(src, /Run\(delegate/);
});

// ── 会话 id 安全化的纯函数自测（--selftest-session）────────────────────────────────
//
// 会话 id 是**外部输入**（宿主给的 session 字段），而它会被拼进 `C:\orbita-browser\sessions\<键>`。
// 没这层闸门，一个带 `..` 的 id 就能把 profile 目录指到 guest 的任意位置。
// 纯函数，宿主上就能测，不必起沙箱、更不必起 Edge。

test(
  "会话 id 安全化 selftest：只留 [A-Za-z0-9_-]、截断 48、空串回 default、上限文案可照做",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-session"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 12, `用例数应 >= 12，实际 ${parsed.cases}`);
  },
);

// ── 应用级准入的纯函数自测（--selftest-admission）────────────────────────────────
//
// 判定只能在 guest 里做（Windows Sandbox 是完整 VM，guest 进程在宿主任务管理器里看不到、
// PID 不跨边界映射）。纯函数部分——父链判定、白名单匹配、回执 JSON 片段——用假 pid 树 +
// 假白名单在宿主上就能测，**不需要沙箱、不碰任何真实窗口**。
test(
  "应用级准入 selftest：假 pid 树 + 假白名单（owned / allowlisted / bypassed / unknown）",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    const r = spawnSync(exePath, ["--selftest-admission"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.ok(parsed.cases >= 20, `用例数应覆盖父链 / 白名单 / 回执片段，实得 ${parsed.cases}`);
  },
);

// ── 浏览器选择的自测（--selftest-browser，0.12.0）────────────────────────────────
//
// 「这次起哪个浏览器」= 设置 + 沙箱里有没有这个文件。两层都是纯函数：宿主上注入假的
// 「文件存在性」就能把五种请求、绝对路径后门、回退与「一个都没找到」全部验完，
// 不必起沙箱、更不必真起一份 Chrome（宿主上真起浏览器属于红线）。
test(
  "浏览器选择 selftest：五种请求 / 绝对路径后门 / 回退 Edge 并标记 / 一个都没找到",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-browser"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 30, `用例数应覆盖五种请求与回退，实得 ${parsed.cases}`);
  },
);

// ── 准入白名单：桥与 shared 必须是同一份默认 ─────────────────────────────────
//
// 两处硬编码（C# 的 DefaultAllowExe / TS 的 COMPUTER_USE_DEFAULT_ALLOWED_APPS）漂了不会让
// 任何功能报错——只会让「用 Chrome 时每次都判 bypassed」这种日志噪音慢慢变回现实，而且
// 要等真机才看得出来。所以直接在测试里对两份源码做比较。
test("准入内置白名单：guest-bridge/Admission.cs 与 shared/computer-use.ts 逐字一致", () => {
  const csharp = fs.readFileSync(path.join(scriptDir, "Admission.cs"), "utf8");
  const match = csharp.match(/DefaultAllowExe\s*=\s*new string\[\]\s*\{([\s\S]*?)\};/);
  assert.ok(match, "没在 Admission.cs 里找到 DefaultAllowExe 的初始化");
  const guest = [...match[1].matchAll(/"([a-z0-9._-]+\.exe)"/g)].map((m) => m[1]);
  const shared = fs.readFileSync(
    path.join(scriptDir, "..", "src", "shared", "computer-use.ts"),
    "utf8",
  );
  const sharedMatch = shared.match(/COMPUTER_USE_DEFAULT_ALLOWED_APPS\s*=\s*\[([\s\S]*?)\]\s*as const/);
  assert.ok(sharedMatch, "没在 computer-use.ts 里找到 COMPUTER_USE_DEFAULT_ALLOWED_APPS");
  const host = [...sharedMatch[1].matchAll(/"([a-z0-9._-]+\.exe)"/g)].map((m) => m[1]);
  assert.deepEqual(guest, host, "桥与宿主的准入默认必须逐字一致（含顺序）");
  assert.deepEqual(guest, ["msedge.exe", "chrome.exe", "brave.exe", "chromium.exe"]);
});

// ── cdp-value 的源码级门禁（P0-4）───────────────────────────────────────────────
//
// 这条命令的**唯一**硬要求是「密码框在读 value 之前就拒绝、回执只有 chars + sha256」。
// 它要真页面才能端到端验，这里只钉源码层面的四条：命令接通、密码门、哈希、回执不含原文。

test("cdp-value 源码门：命令接通、密码框读前拒绝、回执只有 chars/sha256、没有 raw value", () => {
  const source = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");
  assert.match(source, /command == "cdp-value"/, "Execute 分派里要有 cdp-value");
  assert.match(source, /command == "cdp-value" \|\| command == "cdp-wait"/, "IsKnown 白名单里要有 cdp-value");
  assert.match(source, /\"errorCode\", \"password-field\"/, "密码框要回 errorCode=password-field");
  const selftestSource = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(selftestSource, /ValueGateFor\(\"input\", \"password\"/, "自测里有 password 门用例");
  assert.match(source, /SHA256Managed/, "用 .NET 4.0 的 SHA256Managed");
  assert.match(source, /Num\(\"chars\"/, "回执要有 chars");
  assert.match(source, /Str\(\"sha256\"/, "回执要有 sha256");
  assert.doesNotMatch(source, /Str\(\"value\", value\)/, "回执绝不能回 value 原文");
  // 日志行只拼 value.Length 与哈希，不许直接拼 value
  assert.doesNotMatch(source, /\+ value(?!\.Length)/, "日志不许直接拼 value 原文");
  assert.match(source, /\+ value\.Length/, "日志应记长度");
});

// ── 浏览器错误页判定的纯函数自测（--selftest-cdp）──────────────────────────────────
//
// 离线时错误页也是一个「加载完成」的普通页面，旧行为因此回 ok:true + 「可能还在渲染」——
// 对模型是假成功，而且每次白等满 20 秒。判定与原因码都是纯函数，宿主上就能测；
// 「导航真的落在 chrome-error:// 上」只有沙箱验收能验。

test(
  "浏览器错误页 selftest：chrome-error:// 与正文 ERR_ 码命中、正常页面不命中、码/人话/URL 截断/失效 session 都对得上",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-cdp"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 30, `用例数应 >= 30，实际 ${parsed.cases}`);
  },
);

// ── 前台还原判定的纯函数自测（--selftest-foreground）────────────────────────────
//
// cdp-start 起 Edge 会把前台抢走，而另一个会话可能正用 SendInput 打字（脏输入）。
// 修法是「回执之前把前台还回去」，判据是 GetForegroundWindow() == 起 Edge 之前的窗口。
// 把 read / raise 换成脚本化的假实现，整条判定逻辑在宿主上就能测（不启 Edge、不碰桌面）：
// 没被抢 / 一次抢占 / 第二波 / 抢不回来 / API 说 false 但窗口回来了 / 先前台为 0 /
// 以及 BuildArgs 里为「故意的非前台窗口」加的抗降频开关。

test(
  "前台还原 selftest：判定看 GetForegroundWindow、第二波也要接住、抢不回来不假装成功、BuildArgs 带抗降频开关",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-foreground"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 25, `用例数应 >= 25，实际 ${parsed.cases}`);
  },
);

// ── 耗时计量的纯函数自测（--selftest-metrics）──────────────────────────────────
//
// 计量这一刀的产出就是「能读的数字」，所以先钉住它自己的口径：阈值、mtime 法传播的可信性
// 判定（缺失 / 时基差 / 超窗口）、一行日志的算术（传播可信时总 = 传播 + 读 + 执行 + 落盘，
// 轮询等待是传播内部的细分、**不计入总**），再在临时目录里跑一条真 ping 确认那行真的落出来。
// 全程不碰桌面、不起 Edge、不起子进程。

test(
  "耗时计量 selftest：阈值 / 传播可信性 / 一行日志的算术 / --align-every / 真链路真的落一行",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-metrics"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    // 自测里会临时把打印线压到 0，命令行日志会落到 stdout；JSON 是最后一行
    const jsonLine = r.stdout.trim().split(/\r?\n/).pop();
    const parsed = JSON.parse(jsonLine);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.ok(parsed.cases >= 30, `用例数应 >= 30，实际 ${parsed.cases}`);
  },
);

// ── 打包产物冒烟的三条命令：参数校验与错误路径（不启动、不杀任何真进程）───────────
//
// ⚠ **红线**：launch 真成功就是在宿主上拉起一个 exe。所以这一组：
//   - launch 一律走 dryRun（桥只校验路径，不启动进程）；
//   - 真启动的路径用**沙箱里才存在**的路径去撞（宿主上没有 C:\Users\WDAGUtilityAccount），
//     于是它必然停在「沙箱里没有这个文件」——不启动任何东西，却能把成功前置的校验跑完；
//   - kill 只碰一个几乎不可能存在的 pid，并且一律带 dryRun 或者根本不存在。

test(
  "launch / kill / screenshot-stats：参数校验与错误路径；宿主上不启动任何进程",
  { skip: !isWindows && "仅在 Windows 上运行", timeout: 120_000 },
  async () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbita-bridge-launch-test-"));
    const cmdDir = path.join(outDir, "cmd");

    const bridge = spawn(exePath, ["--out-dir", outDir, "--no-firewall"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let bridgeLog = "";
    bridge.stdout.on("data", (d) => (bridgeLog += d));
    bridge.stderr.on("data", (d) => (bridgeLog += d));

    const guestExe = "C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app\\orbita.exe";
    let seq = 0;
    const ask = async (body) => {
      seq += 1;
      const name = "cmd-" + String(seq).padStart(6, "0");
      writeRequest(cmdDir, name, JSON.stringify({ seq, ...body }));
      const respPath = path.join(cmdDir, name + ".resp.json");
      assert.ok(await waitForFile(respPath), `应收到响应。桥日志：\n${bridgeLog}`);
      return JSON.parse(fs.readFileSync(respPath, "utf8"));
    };

    try {
      assert.ok(await waitForFile(path.join(outDir, "bridge.json")), "桥应就绪");

      // ---- launch：参数校验 ----
      const noPath = await ask({ command: "launch", dryRun: true });
      assert.equal(noPath.ok, false);
      assert.match(noPath.error, /需要 path 字段/);

      const outside = await ask({ command: "launch", path: "C:\\Windows\\System32\\cmd.exe", dryRun: true });
      assert.equal(outside.ok, false, "桌面之外的路径不许放行");
      assert.match(outside.error, /只允许沙箱桌面下/);

      const traversal = await ask({
        command: "launch",
        path: "C:\\Users\\WDAGUtilityAccount\\Desktop\\..\\..\\Windows\\System32\\cmd.exe",
        dryRun: true,
      });
      assert.equal(traversal.ok, false, ".. 穿越回桌面之外要拦下");

      const notExe = await ask({
        command: "launch",
        path: "C:\\Users\\WDAGUtilityAccount\\Desktop\\orbita-app\\resources\\app.asar",
        dryRun: true,
      });
      assert.equal(notExe.ok, false);
      assert.match(notExe.error, /只启动 \.exe/);

      // 路径合法但文件不存在（宿主上没有 WDAGUtilityAccount）→ 人话错误，**不启动任何东西**
      const missing = await ask({ command: "launch", path: guestExe, dryRun: true });
      assert.equal(missing.ok, false);
      assert.match(missing.error, /沙箱里没有这个文件/);
      assert.match(missing.error, /dist\/win-unpacked/, "错误里要写出下一步（先出包）");

      // ---- kill：参数校验与幂等 ----
      const noPid = await ask({ command: "kill" });
      assert.equal(noPid.ok, false);
      assert.match(noPid.error, /整数 pid/);

      const zeroPid = await ask({ command: "kill", pid: 0 });
      assert.equal(zeroPid.ok, false, "pid 0 是拒绝值（不能变成「杀当前进程组」之类）");

      const negative = await ask({ command: "kill", pid: -5 });
      assert.equal(negative.ok, false);

      // 不存在的 pid：幂等成功，并且**没有任何东西被杀**（dryRun 也拦一道）
      const gone = await ask({ command: "kill", pid: 4_000_000, dryRun: true });
      assert.equal(gone.ok, true, JSON.stringify(gone));
      assert.equal(gone.alreadyGone, true);

      // ---- screenshot-stats：字段与边界 ----
      const stats = await ask({ command: "screenshot-stats", maxWidth: 320 });
      assert.equal(stats.ok, true, JSON.stringify(stats));
      assert.ok(Number.isInteger(stats.width) && stats.width > 0);
      assert.ok(Number.isInteger(stats.height) && stats.height > 0);
      assert.ok(Math.max(stats.width, stats.height) <= 320, `长边应 ≤ 320，实际 ${stats.width}x${stats.height}`);
      for (const key of ["mean", "stdDev", "blackRatio", "whiteRatio"]) {
        assert.equal(typeof stats[key], "number", `${key} 应是数字`);
        assert.ok(stats[key] >= 0, `${key} 不该是负数`);
      }
      assert.ok(stats.mean <= 255, "mean 是亮度，不该超过 255");
      assert.ok(stats.blackRatio <= 1 && stats.whiteRatio <= 1, "占比不该超过 1");
      assert.ok(stats.blackRatio + stats.whiteRatio <= 1.0001, "黑与非黑互斥：两者之和不该超过 1");
      assert.ok(Number.isInteger(stats.distinctColors) && stats.distinctColors >= 1);

      const badWidth = await ask({ command: "screenshot-stats", maxWidth: 0 });
      assert.equal(badWidth.ok, false);
      assert.match(badWidth.error, /maxWidth 必须是正整数/);

      // 循环还活着
      assert.deepEqual(await ask({ command: "ping" }), { ok: true });
    } finally {
      bridge.kill();
      await new Promise((r) => bridge.once("exit", r));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  },
);

// ── 网页截图前的密码框遮罩（cdp-shot，浏览器车道）──────────────────────────────
//
// 为什么它必须存在：sandbox_screenshot 的图直接进模型上下文，而网页里的密码框是 DOM，
// 像素车道（UIA 控件矩形）看不见它。遮罩 = 出图前往每个帧注入 overlay、出图后撤掉。
// 纯函数（选择器 / 脚本 / 帧与上下文挑选 / 回执字段）在宿主上验；真沙箱里的实际像素
// （OOPIF 里那块真的黑了吗）交给沙箱验收。
//
// 这里额外用源码级断言钉住三件「删掉就再也发现不了」的事：
//   ① 注入脚本必须含三个选择器与自有打标（少一条，翻转 type 之后就漏）；
//   ② 不许用 Page.createIsolatedWorld（对跨源子帧是假成功，图里明文照旧）；
//   ③ 遮罩要接在 captureScreenshot 之前、撤遮罩在之后，且回执带两档覆盖字段。

test(
  "网页截图遮罩 selftest：选择器 / 注入脚本 / 帧树与上下文挑选 / 回执字段（不启 Edge、不碰桌面）",
  { skip: !isWindows && "仅在 Windows 上运行" },
  () => {
    assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
    const r = spawnSync(exePath, ["--selftest-shotmask"], { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `selftest 应成功退出
stdout: ${r.stdout}
stderr: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    // 用例数钉在 70 以上：这一组里有「同一 frameId 的旧 world 不认」「别的标签页的 iframe
    // 不认」「一个 OOPIF session 报 2 个默认上下文时要注入 2 次」「回执两组数字各自正确」
    // 这些删掉就没人再发现的断言
    assert.ok(parsed.cases >= 70, `用例数应 >= 70，实际 ${parsed.cases}`);
    assert.equal(parsed.failures, undefined, "ok 时不该有 failures");
  },
);

test("截图遮罩接在 cdp-shot 里：注入脚本含三个选择器 + 打标，不用 createIsolatedWorld（源码级，不真截图）", () => {
  const program = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
  assert.match(program, /--selftest-shotmask/, "纯函数自测要能从命令行跑到");

  const mask = fs.readFileSync(path.join(scriptDir, "CdpShotMask.cs"), "utf8");
  // 真正的注入脚本（头部注释里提到 createIsolatedWorld 是为了解释为什么不用它，不算数）
  const scriptMatch = /internal const string MaskScriptTemplate = @"([\s\S]*?)";/.exec(mask);
  assert.ok(scriptMatch !== null, "CdpShotMask.cs 里应有 MaskScriptTemplate 常量");
  const script = scriptMatch[1];
  // 三个命中规则 + 自有标记（「显示密码」翻转 type 之后的兜底）
  assert.match(script, /input\[autocomplete\*=password i\]/);
  assert.match(script, /\[data-sensitive\]/);
  assert.match(script, /input\[type=password\]/);
  assert.match(script, /data-orbita-masked/);
  // overlay 的几何与不挡点击
  assert.match(script, /position:fixed/);
  assert.match(script, /pointer-events:none/);
  assert.match(script, /getBoundingClientRect/);
  // 跨源子帧只能用 executionContextCreated 报出的默认上下文
  assert.doesNotMatch(script, /createIsolatedWorld/, "对子帧是假成功，禁止使用");
  assert.match(mask, /executionContextCreated/);
  assert.match(mask, /auxData/);

  const cdpSource = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");
  const cdp = cdpSource;
  // 遮罩必须在截图之前、撤除在之后（顺序反了就是「遮罩没进图」或「overlay 留在页面上」）
  const injectAt = cdp.indexOf("MaskForShot(mask, maskLabel)");
  const captureAt = cdp.indexOf('Call("Page.captureScreenshot"');
  const clearAt = cdp.indexOf("ClearShotMask(mask)");
  assert.ok(injectAt > 0 && captureAt > injectAt, "先遮罩再截图");
  assert.ok(clearAt > captureAt, "截完再撤遮罩");
  assert.match(cdp, /mask\.AppendTo\(o\)/, "回执要带遮罩字段");
  // OOPIF 必须真的去 attach（只连 page session 的车道永远遮不到跨源 iframe）
  assert.match(cdp, /Target\.attachToTarget/);
  assert.match(cdp, /PickIframeTargets/);
  // iframe 挂不上不许整条命令失败：降级并逐条登记（不是抛出去）
  assert.match(cdp, /report\.Frames\.Add\(outcome\)/);
  // 回执是「两组数字 + 一张没遮到的清单」，不是一个会被读成「全遮了」的布尔
  assert.match(mask, /maskFieldsCovered/);
  assert.match(mask, /maskFramesChecked/);
  assert.match(mask, /maskMissing/);
  // 清单会被截断（8 条）：必须同时给总数，宿主才能说「还有 N 条未列」
  assert.match(mask, /maskMissingTotal/);
  assert.doesNotMatch(mask, /maskCoverage/, "曾经的 main+iframes / main-only 枚举已被两组数字取代");
  // 一个 session 要注入几个 document 由计划算（不是「一个 target 一个上下文」）
  assert.match(mask, /PlanSessionInjections/);
  // overlay 上那行字由宿主给：模板里不许有任何语言的字面标签，标签要过转义
  assert.doesNotMatch(script, /[一-鿿]/, "注入脚本模板里不许有硬编码中文（标签由宿主给）");
  assert.match(mask, /MaskLabelToken/);
  assert.match(mask, /JsSingleQuote/);
  assert.match(cdpSource, /ExtractJsonString\(raw, "maskLabel"\)/, "桥要从 cdp-shot 的字段里读标签");
});

// ── 输入原文不许进回执（P2：`sandbox_type` 的密码落进会话 JSONL）────────────────
//
// 这条链上的原文只有一个去处：会写进会话 JSONL 的工具结果（以及桥的日志）。
// 桥这边能钉住两件事（都把值换成「长度 / 打码」）：
//   ① cdp-type 的读回只回长度（chars / fieldChars），不回 value；
//   ② uia-act setValue 的 evidence 只描述形状（••••（N 字符）），不回显期望/读回值。

test("PR5 修复：fieldChars 读回走字符串、dialog auto 用布尔解析、switch 后 bringToFront（源码级）", { skip: !isWindows && "仅在 Windows 上运行" }, () => {
  const cdp = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");
  // ① fieldChars：EvalString 只解带引号字符串；读回 JS 必须 String(...) 包一层，否则恒为 -1
  assert.match(cdp, /return String\(n\);/, "fieldChars 读回必须返回字符串");
  assert.doesNotMatch(cdp, /return \(el\.value !== undefined && el\.value !== null\) \? String\(el\.value\)\.length/,
    "不许再返回裸数字（EvalString 读不到）");
  // ② dialog auto：必须判字段存在再用 ExtractBool；不能再拿 ExtractString 读布尔
  assert.match(cdp, /HasField\(raw, "auto"\)/, "auto 缺省 true 必须先判字段存在");
  assert.match(cdp, /ExtractBool\(raw, "auto"\)/, "auto 必须用布尔取值器");
  assert.doesNotMatch(cdp, /ExtractString\(raw, "auto"\)/, "不许用字符串取值器读布尔");
  // ③ 切标签页只换 attach 不够：后台页输入会被节流，必须 bringToFront
  const switchAt = cdp.indexOf("ConnectAndAttachWithRetry(switchTarget)");
  const frontAt = cdp.indexOf('"Page.bringToFront"', switchAt > 0 ? switchAt : 0);
  assert.ok(switchAt > 0 && frontAt > switchAt, "switch 之后必须调 Page.bringToFront");
  // ④ 同一 target 只准 attach 一次：双 attach 会让 dialogOpening 投递两次，
  //    手动对话框（dismiss/accept/input）将永久 5s 无回执（真机 HIGH 回归）。
  assert.equal(cdp.indexOf("Attach(pages[index].Id)"), -1, "switch 不许在 ConnectAndAttach 之后再显式 Attach 一次");
  assert.match(cdp, /string switchTarget = pages\[index\]\.Id;/);
  assert.match(cdp, /_targetId = switchTarget;[\s\S]{0,400}ConnectAndAttachWithRetry\(switchTarget\);/,
    "显式切换必须把目标交给 ConnectAndAttachWithRetry（只 attach 一次）");
  // 显式 target 必须绕过 ChooseTargetId（错误页过滤不能把「切到 chrome-error://」挪走）
  assert.match(cdp, /AttachPage\(string forcedTargetId\)[\s\S]{0,400}Attach\(forcedTargetId\);/,
    "forcedTargetId 必须精确 attach，不过 ChooseTargetId");
});

test("D11：pending dialog 下 cdp-tabs switch 不清 session、返回结构化可恢复错误（源码级 + selftest）", { skip: !isWindows && "仅在 Windows 上运行" }, () => {
  const cdp = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");
  // ① switch 的 pending 分支必须在 CloseSocket / 清 _sessionId 之前返回
  const pendingMatch = /if \(_dialogOpen\)\r?\n\s+return DialogPendingFail\("cdp-tabs switch"\);/.exec(cdp);
  assert.ok(pendingMatch !== null, "switch 必须有 pending dialog 早退分支");
  const pendingGuard = pendingMatch !== null ? pendingMatch.index : -1;
  const closeAfter = cdp.indexOf("CloseSocket();", pendingGuard > 0 ? pendingGuard : 0);
  const clearAfter = cdp.indexOf("_sessionId = \"\";", pendingGuard > 0 ? pendingGuard : 0);
  assert.ok(closeAfter > pendingGuard && clearAfter > pendingGuard, "pending 早退必须在 CloseSocket / 清 _sessionId 之前");
  // ② 结构化可恢复回执三件套：errorCode / recoverable / dialog
  assert.match(cdp, /\.Str\("errorCode", "dialog-pending"\)/);
  assert.match(cdp, /\.Bool\("recoverable", true\)/);
  assert.match(cdp, /\.Raw\("dialog", d\.ToString\(\)\)/);
  // ③ 短路只允许 dialog 相关：Target.* / Browser.* / Page.enable 放行，且 session 级阻塞走可恢复错误
  assert.match(cdp, /IsDialogBlockedMethod\(method\) && !_handlingDialog && PendingDialogBlocksSession\(sessionId\)/);
  assert.match(cdp, /method\.StartsWith\("Target\.", StringComparison\.Ordinal\)\) return false;/);
  assert.match(cdp, /if \(IsDialogBlockedMethod\(method\) && PendingDialogBlocksSession\(useSession\)\)\r?\n\s+throw new DialogPendingException\(\);/);
  // ④ 重启 / 新 Edge 必须清 dialog 状态（否则下一轮 attach 继续被 stale 状态打死）
  assert.match(cdp, /ResetDialogState\(\); \/\/ 旧 Edge 已被杀/);
  assert.match(cdp, /ResetDialogState\(\);\r?\n\s+Launch\(headless/);

  assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
  const r = spawnSync(exePath, ["--selftest-cdp"], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `--selftest-cdp 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
});

test("输入原文不进回执：cdp-type 只回长度，setValue 证据只说形状（源码级 + selftest）", { skip: !isWindows && "仅在 Windows 上运行" }, () => {
  const cdp = fs.readFileSync(path.join(scriptDir, "Cdp.cs"), "utf8");
  assert.match(cdp, /Num\("fieldChars"/, "cdp-type 要回读回长度");
  assert.match(cdp, /Num\("chars"/, "cdp-type 要回输入长度");
  assert.doesNotMatch(cdp, /Str\("value", value\)/, "cdp-type 不许把字段的原文写进回执");


  // observe 的元素标签也不许用输入框的值（同样的会话 JSONL 泄漏面）
  assert.doesNotMatch(cdp, /el\.innerText\|\|el\.value/, "observe / click 的 label 不许回落到 el.value");

  const uia = fs.readFileSync(path.join(scriptDir, "Uia.cs"), "utf8");
  assert.match(uia, /DescribeValueForDetail/, "setValue 的证据只描述形状");
  assert.match(uia, /（" \+ value\.Length \+ " 字符）/, "证据里要有长度");
  assert.doesNotMatch(uia, /QuoteForDetail\(expected\)/, "不许再把期望值原文塞进证据");

  // 纯函数那一半：证据里不出现原文（大小写都试），int 校验交给 --selftest-uia
  assert.ok(fs.existsSync(exePath), "exe 应已由 build 测试生成：" + exePath);
  const r = spawnSync(exePath, ["--selftest-uia"], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  assert.equal(r.status, 0, `--selftest-uia 应成功退出\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
});
