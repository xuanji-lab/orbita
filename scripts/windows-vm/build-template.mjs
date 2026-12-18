#!/usr/bin/env node
/**
 * Orbita Windows 软件机模板构建（AppSandbox 外部服务，PR5-2）。
 *
 * 用法（在仓库根）：
 *   node scripts/windows-vm/build-template.mjs --iso <正版 Windows 11 LTSC ISO 路径>
 *        [--name orbita-windows-ltsc2024] [--home <manifest 根目录>] [--host-json <AppSandbox host.json>]
 *
 * 只调用 AppSandbox HTTP API：不下载 ISO / AppSandbox / 驱动，不安装服务、不提权。
 * 模板创建后从临时克隆做健康检查（ping / 截图非黑 / uia-list / CDP / 剪贴板 / 文件 SHA-256 往返），
 * 成功写 manifest（原子 tmp+rename），失败标 health.status="failed" 并以非 0 退出。
 * stdout 只输出一行 JSON 摘要；过程日志走 stderr，均不含 token / 密码 / 剪贴板内容。
 */
import { buildWindowsVmTemplate, WINDOWS_VM_TEMPLATE_DEFAULT_NAME } from "../../src/main/computer-use/windows-vm-template-build.ts";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`无法识别的参数：${arg}`);
    const key = arg.slice(2);
    if (key !== "iso" && key !== "name" && key !== "home" && key !== "host-json") {
      throw new Error(`未知参数：${arg}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} 需要一个值`);
    out[key] = value;
    i += 1;
  }
  if (out.iso === undefined || out.iso.trim() === "") {
    throw new Error(`必须提供 --iso <ISO 路径>（例：node scripts/windows-vm/build-template.mjs --iso D:\ISO\Win11_IoT_Enterprise_LTSC_2024.iso）`);
  }
  return out;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (cause) {
  const message = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(`[windows-vm/template] 参数错误：${message}\n`);
  process.stdout.write(
    `${JSON.stringify({ ok: false, code: "invalid-args", error: message, manifestWritten: false, health: "failed" })}\n`,
  );
  process.exit(2);
}

const result = await buildWindowsVmTemplate(
  {
    isoPath: args.iso,
    ...(args.name === undefined ? {} : { name: args.name }),
    ...(args.home === undefined ? {} : { home: args.home }),
    ...(args["host-json"] === undefined ? {} : { hostJsonPath: args["host-json"] }),
  },
  {
    log: (line) => process.stderr.write(`[windows-vm/template] ${line}\n`),
  },
);

process.stdout.write(
  `${JSON.stringify({
    ok: result.ok,
    code: result.code,
    ...(result.error === undefined ? {} : { error: result.error }),
    name: args.name ?? WINDOWS_VM_TEMPLATE_DEFAULT_NAME,
    templateId: result.templateId,
    manifestPath: result.manifestPath,
    manifestWritten: result.manifestWritten,
    health: result.health,
    checks: result.checks,
  })}\n`,
);
process.exitCode = result.ok ? 0 : 1;
