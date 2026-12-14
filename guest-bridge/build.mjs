// build.mjs —— 定位 Windows 自带的 .NET Framework 4.x csc.exe 并编译 guest bridge。
// 零依赖 node 脚本；产物为几十 KB 的独立 exe（沙箱里不能装任何运行时，这是刻意为之）。
// 用法：node build.mjs（在任意工作目录运行都可以，路径基于脚本位置解析）。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(scriptDir, "bin");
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

const args = [
  "/nologo",
  "/target:exe",
  "/platform:anycpu",
  "/optimize+",
  "/codepage:65001", // 源码为 UTF-8（含中文注释），显式声明避免按系统 ANSI 码页误读
  `/out:${outFile}`,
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
  // 命令幂等（0.18.0）：有界 LRU（commandId → 原回执）+ 取消终态；纯逻辑、不碰文件
  path.join(scriptDir, "CommandLedger.cs"),
  // 感知补齐（0.18.0）：像素 ROI diff / 安全预检 / 窗口动作 / 文件对话框 / 剪贴板
  path.join(scriptDir, "Perception.cs"),
];

console.log(`[build] csc: ${csc}`);
const result = spawnSync(csc, args, { stdio: "inherit" });
if (result.error) {
  console.error(`[build] 启动 csc 失败：${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  console.error(`[build] 编译失败，退出码 ${result.status}`);
  process.exit(result.status ?? 1);
}
console.log(`[build] 已生成 ${outFile}`);

// 桥完整性（PR7）：把版本与 SHA-256 钉进 sidecar，宿主启动前按它校验。
// 每次重新编译都必须重写——「被替换的桥」就是 exe 变了、pin 没变（或反过来）。
const programSource = fs.readFileSync(path.join(scriptDir, "Program.cs"), "utf8");
const versionMatch = /private const string Version = "([^"]+)";/.exec(programSource);
if (!versionMatch) {
  console.error("[build] 读不到 Program.cs 的 Version 常量，无法生成 bridge-pin.json");
  process.exit(1);
}
const sha256 = createHash("sha256").update(fs.readFileSync(outFile)).digest("hex");
const pinFile = path.join(outDir, "bridge-pin.json");
fs.writeFileSync(
  pinFile,
  `${JSON.stringify({ version: versionMatch[1], sha256 }, null, 2)}
`,
  "utf8",
);
console.log(`[build] 已钉住桥 ${versionMatch[1]}：${sha256.slice(0, 16)}… → ${pinFile}`);
