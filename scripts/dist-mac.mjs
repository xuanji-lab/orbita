#!/usr/bin/env node
/**
 * macOS 打包入口（bun run dist 的最后一步）：定签名方式，转发给 electron-builder，出包后校验产物。
 * 请通过 `bun run dist` 调用（依赖 node_modules/.bin 在 PATH 上）。
 *
 * **正式包必须用固定证书签名，没有证书就中止。** Squirrel.Mac（electron-updater 在 macOS 上的
 * 安装器）只认正在运行的 app 自己的签名要求：ad-hoc 签名的要求绑在 cdhash 上，每次打包都会变，
 * 旧版永远认不出新版——装了 ad-hoc 包的用户从此收不到自动更新，只能手动重装。所以不再默认产出
 * ad-hoc 包（2026-10 为了「默认路径零变化」留的那个行为，在接通 macOS 自动更新之后不成立了）。
 *
 *   ORBITA_MAC_SIGN_IDENTITY=<证书名> bun run dist   正式包：用这张固定证书签名
 *   ORBITA_MAC_ALLOW_ADHOC=1 bun run dist             本地验收包：ad-hoc，收不到自动更新
 *
 * 固定证书用的是证书叶子那条要求（identifier + certificate），跨构建稳定。它同时稳住了 TCC
 * （隐私授权）——TCC 按 bundle id + 签名要求记录授权，ad-hoc 包每次重新打包，第一次访问
 * ~/Documents 等受保护目录都要重新弹窗，多份构建并存时授权还会互相顶掉（tccd 日志：Failed to
 * match existing code requirement for subject com.orbita.desktop）。
 *
 * 自签名证书就够，不需要 Apple 开发者账号（Squirrel.Mac 不要求证书由 Apple 签发）。创建一次：
 * 钥匙串访问 → 证书助理 → 创建证书，证书类型选「代码签名」（必须，缺 codeSigning 扩展的证书会被
 * 过滤掉）；证书助理创建的同时会把证书标记为受信任（需要输入一次密码）——信任是硬前提，不受
 * 信任的证书既不会被 electron-builder 发现，codesign 也拒绝使用（实测 macOS 25）。
 * Developer ID + 公证（99 美元/年）只多换来首次安装不弹 Gatekeeper 警告，自动更新两条路一样。
 *
 * 出包后对 dist/mac-arm64/<productName>.app 跑 `codesign -d -r-`：要求签名时，结果必须不是
 * cdhash——防 electron-builder 没用上证书时只记一条错误、照样出一个 ad-hoc 包。判定用运行时
 * 同一个函数（src/main/updater/mac-signature.ts）：打包时放行的包，装上以后一定走完整自动更新。
 * 本脚本因此要 Node 直接加载 .ts（类型剥离，Node 22.18+ 起；scripts/p3-desktop/agent-desk.mjs 同样做法）。
 *
 * 为什么不复用 electron-builder 原生的 CSC_NAME：package.json 里 identity 固定为 "-"，
 * 而 app-builder-lib 的 findIdentity 是 `qualifier || process.env.CSC_NAME`——配置里非空的
 * "-" 永远压过环境变量；若为让 CSC_NAME 生效而删掉 "-"，未配置的协作者会落进自动发现分支
 * （钥匙串里任意可用代码签名证书都可能被选中），不再是确定的 ad-hoc。独立变量 +
 * `--config.mac.identity=` 显式覆盖，语义最窄。
 *
 * electron-builder 26.16.1 对自签名证书的处理（调研结论）：非 MAS 构建的证书类型是
 * "Developer ID Application"，findIdentity 在该类型下有「非 Apple 证书」的回退查找
 * （macCodeSign.js _findIdentity 第二个循环，上游 issue #458），自签名证书按名字子串匹配，
 * 前提是证书带 codeSigning EKU。将来接 Apple Developer ID + 公证时，同一变量换填
 * Developer ID 证书名即可（hardenedRuntime / entitlements / 公证另行立项）。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  allowAdhocBuild,
  electronBuilderMacIdentityArgs,
  parseCodesigningIdentities,
  resolveSignIdentity,
  resolveSigningPlan,
  selectIdentityMatches,
  verifyArtifactSignature,
} from "./mac-sign-identity.mjs";

const plan = resolveSigningPlan({
  identity: resolveSignIdentity(process.env),
  allowAdhoc: allowAdhocBuild(process.env),
});

if (plan.mode === "refused") {
  console.error(plan.message);
  process.exit(1);
}

if (plan.mode === "adhoc") {
  console.warn(
    "警告：按 ORBITA_MAC_ALLOW_ADHOC=1 打 ad-hoc 包。它的签名要求每次打包都变，装了它的用户收不到" +
      "自动更新——只用于本地验收，不要当正式包发出去。",
  );
} else {
  const list = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  if (list.error != null) {
    console.error(`查询代码签名证书失败（security find-identity）：${list.error.message}`);
    process.exit(1);
  }
  const names = parseCodesigningIdentities(list.stdout ?? "");
  const matches = selectIdentityMatches(names, plan.identity);
  if (matches.length === 0) {
    // electron-builder 找不到身份时只警告并跳过签名（非强制场景），会静默产出未签名包——
    // 这里提前失败，宁可不打也不要打出一份意料之外的包。
    console.error(
      [
        `钥匙串里没有可用的代码签名证书匹配 ORBITA_MAC_SIGN_IDENTITY=${JSON.stringify(plan.identity)}。`,
        names.length > 0 ? `当前可用证书：${names.join("、")}` : "当前没有可用的代码签名证书。",
        "常见原因：证书不存在；缺代码签名扩展（输出里标 (Missing required extension)）；",
        "或证书不受系统信任（openssl 手搓导入的自签名证书就是这样，需要手动设置信任）。",
        "建议用「钥匙串访问 → 证书助理 → 创建证书」创建，类型选「代码签名」，",
        "创建时会自动标记为受信任。",
      ].join("\n"),
    );
    process.exit(1);
  }
  if (matches.length > 1) {
    console.warn(
      `警告：名字包含 ${JSON.stringify(plan.identity)} 的代码签名证书有多张（${matches.join("、")}），` +
        "electron-builder 会取第一张命中的；建议用能唯一确定证书的完整名字。",
    );
  }
}

const result = spawnSync("electron-builder", ["--mac", "--arm64", "--publish", "never", ...electronBuilderMacIdentityArgs(plan.identity)], {
  stdio: "inherit",
});
if (result.error != null) {
  console.error(`启动 electron-builder 失败：${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

// 出包后校验：electron-builder 的产物目录是 <output>/mac-arm64/<productName>.app（arm64 带后缀，mac 不带 -unpacked）
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const appBundle = path.join(pkg.build.directories.output, "mac-arm64", `${pkg.build.productName}.app`);
const verdict = verifyArtifactSignature({
  mode: plan.mode,
  appBundle,
  probe: spawnSync("codesign", ["-d", "-r-", appBundle], { encoding: "utf8" }),
});
if (!verdict.ok) {
  console.error(`\n${verdict.message}`);
  process.exit(1);
}
if (verdict.stability === "stable") {
  console.log(`\n签名校验通过：${appBundle}\n  签名要求：${verdict.requirement}\n  跨版本稳定，这个包能收到自动更新。`);
} else {
  console.log(`\n产物是 ad-hoc 签名（按 ORBITA_MAC_ALLOW_ADHOC=1 放行）：${appBundle}\n  签名要求：${verdict.requirement ?? "读不出来"}`);
}
