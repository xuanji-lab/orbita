// build.mjs —— 定位 Windows 自带的 .NET Framework 4.x csc.exe 并编译 guest bridge。
// 零依赖 node 脚本；产物为几十 KB 的独立 exe（沙箱里不能装任何运行时，这是刻意为之）。
// 用法：node build.mjs（在任意工作目录运行都可以，路径基于脚本位置解析）。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
// 产物目录默认 guest-bridge/bin；测试/并行构建可用 ORBITA_GUEST_BRIDGE_OUT_DIR 指向独立临时目录
// （不和正在运行的旧 exe 抢同一个文件，也不改生产 bridge 语义）。
const outOverride = (process.env.ORBITA_GUEST_BRIDGE_OUT_DIR ?? "").trim();
const outDir = outOverride !== "" ? path.resolve(outOverride) : path.join(scriptDir, "bin");
const outFile = path.join(outDir, "orbita-guest-bridge.exe");

function findCsc() {
  const winDir = process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    path.join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  // 兜底：扫 Framework64\v4.0.*，版本号大的优先（v4.0.30319 之外的 4.x 编译目录）
  const framework64 = path.join(winDir, "Microsoft.NET", "Framework64");
  try {
    const versions = fs
      .readdirSync(framework64)
      .filter((d) => /^v4\.0\.\d+$/.test(d))
      .sort()
      .reverse();
    for (const v of versions) {
      candidates.push(path.join(framework64, v, "csc.exe"));
    }
  } catch {
    // 目录不存在则跳过兜底扫描
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

const csc = findCsc();
if (!csc) {
  console.error("[build] 未找到 csc.exe（需要 Windows 自带的 .NET Framework 4.x）");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

// 先编译到本进程独占的临时产物，再原子替换最终 exe：多个 build / test 并发跑时
// csc 不会互相抢同一个输出文件（Windows 上会被报「exe 被占用」）。临时文件不论成败都清掉。
const buildTag = `${process.pid}-${Date.now().toString(36)}-${process.hrtime.bigint().toString(36)}`;
const tmpFile = path.join(outDir, `orbita-guest-bridge.${buildTag}.tmp.exe`);

const args = [
  "/nologo",
  "/target:exe",
  "/platform:anycpu",
  "/optimize+",
  "/codepage:65001", // 源码为 UTF-8（含中文注释），显式声明避免按系统 ANSI 码页误读
  `/out:${tmpFile}`,
  "/r:System.dll",
  "/r:System.Core.dll",
  "/r:System.Drawing.dll",
  path.join(scriptDir, "Program.cs"),
  // CDP 浏览器通道（0.4.0）：单独一个源文件，免得 Program.cs 再涨一倍
  // （仍然零依赖、仍然只产出一个 exe）
  path.join(scriptDir, "Cdp.cs"),
  // 可杀的 CDP worker（0.7.0）：主桥路由 + worker 进程本体 + worker 层自测
  path.join(scriptDir, "WorkerHost.cs"),
  // TCP 命令通道（0.8.0）：监听 + 行协议 + 握手；文件协议是它的回退通道
  path.join(scriptDir, "TcpChannel.cs"),
  // 按窗口截图（0.9.0）：win-list / win-shot + 黑帧自检与过滤的纯函数
  path.join(scriptDir, "WinShot.cs"),
  // UI Automation 车道（0.10.0）：uia-list / uia-act + 手写 COM interop、STA 看门狗
  // （不引 UIAutomationClient.dll：那是 .NET 的包装，不暴露 AutoSetFocus）
  path.join(scriptDir, "Uia.cs"),
  path.join(scriptDir, "WmPost.cs"),
  // 应用级准入（0.11.0）：目标窗口 → guest 内 pid → 自己起的进程树 / exe 白名单。
  // 纯判定 + 自测（--selftest-admission），不碰真实窗口
  path.join(scriptDir, "Admission.cs"),
  // 输入让路（0.11.0）：低级钩子线程 + 「人在动还是我们注入」的判定 + 让路闸门的纯函数
  path.join(scriptDir, "InputHook.cs"),
  // 密码框遮罩（0.12.0）：uia-list 记下的密码框矩形 + 截图出图前涂黑的纯函数与缓存
  path.join(scriptDir, "Mask.cs"),
  // 网页截图遮罩：按帧注入 overlay（含 OOPIF）+ 选择器 / 帧与上下文挑选 / 回执字段的纯函数
  path.join(scriptDir, "CdpShotMask.cs"),
  // 剪贴板增量（0.16.0）：clipboard-get / clipboard-set（Win32 CF_UNICODETEXT，上限拒绝 + 读回校验）
  path.join(scriptDir, "Clipboard.cs"),
];

console.log(`[build] csc: ${csc}`);
const result = spawnSync(csc, args, { stdio: "inherit" });
if (result.error) {
  try { fs.rmSync(tmpFile, { force: true }); } catch { /* 临时文件本来就没写成 */ }
  console.error(`[build] 启动 csc 失败：${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  try { fs.rmSync(tmpFile, { force: true }); } catch { /* 临时文件本来就没写成 */ }
  console.error(`[build] 编译失败，退出码 ${result.status}`);
  process.exit(result.status ?? 1);
}

// 替换最终 exe：并发编译 / 别的测试短暂占用最终路径时，有界重试（临时输出互不冲突）。
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let replaced = false;
let lastError = null;
for (let attempt = 0; attempt < 20; attempt += 1) {
  try {
    fs.renameSync(tmpFile, outFile);
    replaced = true;
    break;
  } catch (cause) {
    lastError = cause;
    // 最终产物已存在且与本次编译逐字节一致：无需替换（另一个并发 build 刚写好同内容）
    try {
      if (Buffer.compare(fs.readFileSync(tmpFile), fs.readFileSync(outFile)) === 0) {
        replaced = true;
        break;
      }
    } catch {
      // 最终文件还在被写/不存在：继续重试
    }
    if (attempt + 1 < 20) sleepMs(150);
  }
}
if (!replaced) {
  try { fs.rmSync(tmpFile, { force: true }); } catch { /* 清理失败不掩盖根因 */ }
  console.error(`[build] 替换 ${outFile} 失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
  process.exit(1);
}
try { fs.rmSync(tmpFile, { force: true }); } catch { /* 已改名则不存在 */ }
console.log(`[build] 已生成 ${outFile}`);

// 版本旁注文件：打包版（resources/guest-bridge 只有产物，没有 Program.cs）靠它做 bridge 版本比对。
// 从 Program.cs 的 Version 常量读单一真源；读不到就明确失败，不让打包版静默缺版本。
const programSource = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
const versionMatch = /private\s+const\s+string\s+Version\s*=\s*"([^"]+)"/.exec(programSource);
if (!versionMatch || !versionMatch[1]) {
  console.error("[build] 读不到 Program.cs 的 Version 常量，无法写版本旁注文件");
  process.exit(1);
}
const versionFile = path.join(outDir, "orbita-guest-bridge.version");
fs.writeFileSync(versionFile, `${versionMatch[1]}\n`, "utf8");
console.log(`[build] 已写入版本旁注：${versionFile}（${versionMatch[1]}）`);
