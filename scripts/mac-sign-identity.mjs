/**
 * macOS 打包签名身份的纯逻辑，供 scripts/dist-mac.mjs 使用；测试见 mac-sign-identity.test.mjs。
 *
 * 两件事：打包前定下「这次怎么签」（没签名身份时默认拒绝，不再静默产出 ad-hoc 包），出包后
 * 校验产物的签名。签名要求的判定（stable / adhoc）不在这里另写一份，用运行时那同一个函数
 * （src/main/updater/mac-signature.ts）——打包时放行的包，装上以后一定走完整自动更新。
 *
 * 解析规则与 app-builder-lib 的身份发现（out/codeSign/macCodeSign.js）保持一致，避免
 * 前置校验和 electron-builder 实际行为说两套话：
 * - 名字匹配是子串匹配（_findIdentity 里 line.includes(qualifier)）；
 * - electron-builder 查身份用的是 `security find-identity -v -p codesigning`，-v 只列「有效」
 *   身份——缺 codeSigning 扩展（输出里标 (Missing required extension)）或不受系统信任的
 *   证书都不会出现（实测 macOS 25：openssl 手搓的自签名证书导入后标 CSSMERR_TP_NOT_TRUSTED，
 *   electron-builder 的 findIdentity 与 codesign 本体都找不到它）；
 * - "N valid identities found" 汇总行、iPhone / Apple IDMS 证书不是本流程的目标。
 */
import { designatedRequirementOf, parseDesignatedRequirement } from "../src/main/updater/mac-signature.ts";

/** 从环境变量解析签名身份：未设置或全空白返回 null（= 没指定证书）。 */
export function resolveSignIdentity(env) {
  const raw = env.ORBITA_MAC_SIGN_IDENTITY;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 要不要放行 ad-hoc 包：只有显式的 `ORBITA_MAC_ALLOW_ADHOC=1`。这个口子只给本地验收包，
 * 顺手填的 "true" / "yes" 都不算，免得一个顺手的值把正式包放成 ad-hoc。
 */
export function allowAdhocBuild(env) {
  const raw = env.ORBITA_MAC_ALLOW_ADHOC;
  return typeof raw === "string" && raw.trim() === "1";
}

/** security find-identity 输出里不代表可用代码签名证书的行。 */
const UNUSABLE_LINE_MARKERS = [
  "(Missing required extension)",
  "valid identities found",
  "iPhone ",
  "com.apple.idms.appleid.prd.",
];

/** `  1) ABCDEF12 "证书名" (状态)` 形态的证书行，取引号内的名字。 */
const IDENTITY_LINE = /^\s*\d+\)\s+[0-9A-Fa-f]+\s+"([^"]*)"/;

/** 解析 `security find-identity -v -p codesigning` 的输出，返回可用证书名列表（去重）。 */export function parseCodesigningIdentities(findIdentityOutput) {
  const names = new Set();
  for (const line of findIdentityOutput.split("\n")) {
    if (UNUSABLE_LINE_MARKERS.some((marker) => line.includes(marker))) continue;
    const match = IDENTITY_LINE.exec(line);
    if (match == null || match[1].length === 0) continue;
    names.add(match[1]);
  }
  return [...names];
}

/** 与 electron-builder 相同的子串匹配，返回所有命中的证书名。 */
export function selectIdentityMatches(names, identity) {
  return names.filter((name) => name.includes(identity));
}

/** 生成 electron-builder 的 CLI 覆盖参数；null 或显式 "-" 时返回空（走 package.json 的 ad-hoc 配置）。 */
export function electronBuilderMacIdentityArgs(identity) {
  if (identity == null || identity === "-") return [];
  // 必须用点号形式的单 token：`--config 值` 会把值当配置文件路径。
  return [`--config.mac.identity=${identity}`];
}

/** 没有签名身份、又没有显式放行 ad-hoc 时的报错全文。 */
export const ADHOC_REFUSED_MESSAGE = [
  "没有设置签名证书，已中止打包：正式发出去的 macOS 包不能用 ad-hoc 签名。",
  "ad-hoc 的签名要求绑在单次构建的 cdhash 上，旧版认不出新版的签名——装了它的用户从此收不到",
  "自动更新，只能手动重装。",
  "",
  "正式包：设 ORBITA_MAC_SIGN_IDENTITY=<证书名>，用一张固定的代码签名证书签名（自签名的就行，",
  "不需要 Apple 开发者账号）。创建：钥匙串访问 → 证书助理 → 创建证书，类型选「代码签名」（必须）。",
  "",
  "只是本地验收、确实只要 ad-hoc 包：显式设 ORBITA_MAC_ALLOW_ADHOC=1。",
].join("\n");

/**
 * 这次打包怎么签：
 * - 设了证书名 → `signed`，用这张证书；
 * - 没设（或显式 "-"）→ 默认 `refused`：ad-hoc 包不能当正式包发（见 ADHOC_REFUSED_MESSAGE）；
 * - 没设且 ORBITA_MAC_ALLOW_ADHOC=1 → `adhoc`，只适合本地验收。
 *
 * `identity` 为 null 时 electron-builder 走 package.json 的 build.mac.identity（"-"，ad-hoc）。
 */
export function resolveSigningPlan({ identity, allowAdhoc }) {
  if (identity != null && identity !== "-") return { mode: "signed", identity };
  if (allowAdhoc) return { mode: "adhoc", identity: null };
  return { mode: "refused", message: ADHOC_REFUSED_MESSAGE };
}

/**
 * 出包后校验产物的签名。`probe` 是对 `<out>/mac-arm64/<productName>.app` 跑
 * `codesign -d -r-` 的结果（spawnSync：error / status / stderr）。
 *
 * - `signed`：产物的签名要求必须是 stable（不含 cdhash），读不出来或仍是 cdhash 都判失败——
 *   electron-builder 签名失败时可能只记一条错误、照样出一个 ad-hoc 包，这里把它拦下。
 * - `adhoc`：只是如实报告，不拦（放行的时候已经知道它是什么）。
 *
 * 返回 `{ ok, stability, requirement }`；失败时带 `message`。
 */
export function verifyArtifactSignature({ mode, appBundle, probe }) {
  const spawnError = probe.error != null ? probe.error.message : null;
  const stderr = typeof probe.stderr === "string" ? probe.stderr : "";
  const readable = spawnError === null && probe.status === 0;
  const requirement = readable ? designatedRequirementOf(stderr) : null;
  const stability = requirement === null ? "adhoc" : parseDesignatedRequirement(stderr);

  if (requirement !== null && stability === "stable") {
    return { ok: true, stability, requirement };
  }

  if (mode === "adhoc") {
    return { ok: true, stability, requirement };
  }
  if (requirement === null) {
    return {
      ok: false,
      stability,
      requirement,
      message: [
        `产物的签名读不出来：${appBundle}`,
        `codesign -d -r- 退出码 ${probe.status}；${spawnError ?? stderr.trim()}`,
        "要求用证书签名的包不能就这样发出去。",
      ].join("\n"),
    };
  }
  return {
    ok: false,
    stability,
    requirement,
    message: [
      `产物还是 ad-hoc 签名：${appBundle}`,
      `签名要求：${requirement}`,
      "设了 ORBITA_MAC_SIGN_IDENTITY，但 electron-builder 没有用上这张证书。",
      "往上翻 electron-builder 的日志看签名那一步为什么失败（钥匙串锁住、证书不受信任都会这样）。",
    ].join("\n"),
  };
}
