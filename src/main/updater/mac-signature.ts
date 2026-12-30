/**
 * macOS 包的签名要求稳不稳定 —— 它决定这个 Mac 包能不能走完整的自动更新。
 *
 * Squirrel.Mac 装新版本前只校验一件事：新包必须满足**正在运行的 app 自己**的签名要求
 * （designated requirement）。ad-hoc 签名的要求是 `cdhash H"…"`，绑在这一次构建的代码
 * 哈希上，每次打包都变——旧版永远认不出新版，下载了也装不上。用一张固定的证书签名，
 * 要求变成 `identifier "…" and certificate leaf = H"…"`（非 Apple 签发的证书实测是
 * `certificate root = H"…"`，Developer ID 是 `anchor apple generic and certificate leaf[…]`），
 * 跨版本不变，装得上。
 * Squirrel.Mac 不要求这张证书由 Apple 签发，所以不付年费也走得通。
 *
 * 这里只回答「稳不稳」，不判断证书是谁发的：要求里出现 `cdhash` 就是 adhoc；能读到一条
 * 不含 `cdhash` 的要求就是 stable；读不到、读出来是垃圾、codesign 失败或超时，一律按
 * adhoc——宁可只提醒，也不要让用户点了「重启安装」再失败。
 *
 * 解析是纯函数，打包脚本拿同一份去校验产物（scripts/dist-mac.mjs）：打包时放行的包，
 * 运行时一定认。上半部分不碰进程，下半部分才去跑 codesign。
 */
import { execFile } from "node:child_process";

/**
 * - `stable`：签名要求跨版本不变，新包能满足旧包的要求 → 完整的下载与安装
 * - `adhoc`：要求绑在 cdhash 上（或根本读不出来）→ 只提醒
 */
export type MacSignatureStability = "stable" | "adhoc";

/**
 * `designated => …` 那一行。ad-hoc 包的输出行首带 `#`（实测，Electron 自带的二进制就是这样），
 * 带不带都认。
 */
const DESIGNATED_LINE = /^(?:#\s*)?designated[ \t]*=>[ \t]*(.*)$/m;

/** 引号串：标识符、证书字段值、`H"…"` 哈希 */
const QUOTED = /"(?:[^"\\]|\\.)*"/g;

const CDHASH_KEYWORD = /\bcdhash\b/;

/** `designated =>` 后面那一段原文（去首尾空白）；输出里没有这一行是 null */
export function designatedRequirementOf(text: string): string | null {
  const requirement = DESIGNATED_LINE.exec(text)?.[1];
  return requirement === undefined ? null : requirement.trim();
}

/**
 * `codesign -d -r- <app>` 的输出（它写在 stderr）→ 这份签名的稳定性。
 *
 * 先摘掉引号串再找关键字：标识符里恰好带 `cdhash` 字样（`"com.cdhash.app"`）不算数。
 */
export function parseDesignatedRequirement(text: string): MacSignatureStability {
  const requirement = designatedRequirementOf(text);
  if (requirement === null) return "adhoc";
  const keywords = requirement.replace(QUOTED, "");
  if (keywords.trim() === "") return "adhoc";
  return CDHASH_KEYWORD.test(keywords) ? "adhoc" : "stable";
}

/** codesign 是本机工具，读一次签名 10–20ms；卡住就到点杀掉，按 ad-hoc 处理 */
const CODESIGN_TIMEOUT_MS = 3_000;

/** 跑一条外部命令并把 stderr 交回来。默认是 node 的 execFile；测试传替身，不真的调 codesign */
export interface CodesignRunner {
  (
    file: string,
    args: readonly string[],
    options: { timeout: number },
    done: (error: Error | null, stderr: string) => void,
  ): void;
}

const runExecFile: CodesignRunner = (file, args, options, done) => {
  execFile(file, [...args], options, (error, _stdout, stderr) => done(error, stderr));
};

export interface MacSignatureContext {
  /** app.isPackaged：dev 下不去问（没有可更新的安装） */
  packaged: boolean;
  /** process.platform：只有 darwin 去问 */
  platform: string;
  /** process.execPath：打包后是 `<app>.app/Contents/MacOS/<可执行文件>`，codesign 直接读它的签名 */
  execPath: string;
}

/**
 * 这个实例的签名稳定性。**只在打包的 macOS 上真的去问 codesign**，其余场景直接给 adhoc
 * （那个值在这些场景不参与判定，见 state.ts 的 updateSupport）。
 *
 * **永不 reject**：读不到就是 adhoc。调用方（index.ts）在构造更新器之前 await 它——第一份
 * 快照里的 support 就是定论，不会先按「只提醒」广播一次、再改口成「可安装」。一个进程
 * 只问一次，结果随更新器活到进程结束。
 */
export function detectMacSignature(
  context: MacSignatureContext,
  run: CodesignRunner = runExecFile,
): Promise<MacSignatureStability> {
  if (!context.packaged || context.platform !== "darwin") return Promise.resolve("adhoc");
  return new Promise<MacSignatureStability>((resolve) => {
    // codesign -d 把结果写到 stderr；退出码不为 0 时 execFile 给 error（超时也是：到点杀进程）
    run("codesign", ["-d", "-r-", context.execPath], { timeout: CODESIGN_TIMEOUT_MS }, (error, stderr) => {
      if (error !== null) {
        console.warn(`[更新] 读不到 macOS 包的签名要求（${error.message.trim()}），按 ad-hoc 处理：只提醒，不自动安装`);
        resolve("adhoc");
        return;
      }
      resolve(parseDesignatedRequirement(stderr));
    });
  }).catch((error: unknown) => {
    console.warn("[更新] 读取 macOS 签名要求时出错，按 ad-hoc 处理：", error);
    return "adhoc";
  });
}
