/**
 * 设置 › 云电脑 › 添加 的搭建引导：界面上给人复制的命令（纯函数，React 无关，配测试）。
 *
 * Orbita 只教、不动手：这里拼出的命令由用户自己在终端里跑，Orbita 不执行其中任何一条。
 * 两类命令，跑在哪由函数名与界面标签说清楚：
 * - 在服务器上跑的：恒为 POSIX shell（服务器是 Linux）；
 * - 在这台电脑上跑的：按本机平台——macOS / Linux 是 POSIX shell，Windows 是 PowerShell（系统自带的 OpenSSH 客户端）。
 *   Windows 上没有 ssh-copy-id，绝不给它。
 * 平台由调用方作参数传进来（界面给 api.platform），不在这里读本机平台——测试才能把三种都覆盖到。
 *
 * 拼进命令的只有校验过的东西：账号名（白名单）、SSH 目标（isSshTarget 之上再收窄到 ASCII 字母数字与少数符号）、
 * 公钥（parsePublicKey 重新拼出的一行，只含安全字符）、公钥文件名（ssh 默认身份的固定名字）。
 * 校验不过就不出命令（回 null），不靠转义兜底。
 */
import { isSshTarget, parsePublicKey, type CloudRetentionDays, type PublicKeyParse } from "../../../../shared/remote-setup.ts";

/** 这台电脑上的命令用哪种 shell 写 */
type ClientShell = "posix" | "powershell";

export function clientShellOf(platform: string): ClientShell {
  return platform === "win32" ? "powershell" : "posix";
}

type ValidPublicKey = Extract<PublicKeyParse, { ok: true }>;

/** 共享账号名：Linux 常见的规矩（小写字母或 _ 开头，小写字母、数字、_、-，至多 32 个） */
export function isAccountName(value: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(value);
}

/**
 * 拼进可复制命令的主机部分：只许 ASCII 字母数字与 . _ : % -（IPv4、带 zone id 的 IPv6、ssh 别名都过）。
 * 比 isSshTarget 严：那条管的是直接交给 ssh 的参数（不经 shell）；这里的串要被人贴进 POSIX shell 或 PowerShell，
 * 弯引号（PowerShell 当引号）、逗号（PowerShell 拿它分参数）、! ^ = / 与非 ASCII 字符一律不要
 */
const COMMAND_HOST = /^[A-Za-z0-9._:%-]+$/;
const COMMAND_USER = /^[A-Za-z0-9._-]+$/;

/** SSH 目标能不能原样拼进给人复制的命令：先过 isSshTarget，再过上面的窄字符集 */
function isCommandTarget(value: string): boolean {
  if (!isSshTarget(value)) return false;
  // isSshTarget 已保证至多一个 @、两边非空
  const at = value.indexOf("@");
  const user = at < 0 ? null : value.slice(0, at);
  const host = at < 0 ? value : value.slice(at + 1);
  return COMMAND_HOST.test(host) && (user === null || COMMAND_USER.test(user));
}

/** 服务器地址（队友怎么找到它）：主机名、IP 或 ssh 配置里的别名；不带用户（用户就是共享账号） */
export function isServerHost(value: string): boolean {
  return !value.includes("@") && isCommandTarget(value);
}

/** 发给队友的 SSH 目标：共享账号@服务器地址；任一不合法回 null */
export function sshTargetFor(account: string, host: string): string | null {
  if (!isAccountName(account) || !isServerHost(host)) return null;
  const target = `${account}@${host}`;
  return isCommandTarget(target) ? target : null;
}

/** 在服务器上（管理员）：建共享账号。常见 Linux 的写法，要管理员权限；不设密码——只用密钥登录 */
export function createAccountCommand(account: string): string | null {
  return isAccountName(account) ? `sudo useradd --create-home --shell /bin/bash ${account}` : null;
}

/** 在服务器上（管理员）：切换到共享账号，之后的命令都以它的身份跑 */
export function switchAccountCommand(account: string): string | null {
  return isAccountName(account) ? `sudo -iu ${account}` : null;
}

const KEYS = "~/.ssh/authorized_keys";

/**
 * 在服务器上（以共享账号）：把一把公钥加进 authorized_keys。
 * - 没有 ~/.ssh（700）与 authorized_keys（600）就建，有就把权限收紧到 sshd 要求的样子；
 * - 已经有这把钥（按「类型 本体」查，不管注释）就什么都不做——跑两遍不会重复、不会坏；以 # 开头的注释行不算
 *   （服务器主人把某人的钥注释掉＝收回，重新加要真加上）；前面带选项（no-pty 等）的同一把钥算已有，不动它；
 * - 文件末尾没有换行时先补一个，免得新钥接在上一把的行尾、把两把都弄坏。
 * 只用单引号、不用双引号与 $：同一串原样塞进 PowerShell 的单引号里（见 passwordInstallCommand）也不变样
 */
export function authorizeKeyCommand(key: ValidPublicKey): string {
  const [type = "", body = ""] = key.line.split(" ");
  return [
    "mkdir -p ~/.ssh",
    "chmod 700 ~/.ssh",
    `touch ${KEYS}`,
    `chmod 600 ${KEYS}`,
    `{ grep -v '^[[:space:]]*#' ${KEYS} | grep -qF -- '${type} ${body}' || { if tail -c1 ${KEYS} | grep -q .; then echo >> ${KEYS}; fi; printf '%s\\n' '${key.line}' >> ${KEYS}; }; }`,
  ].join(" && ");
}

/**
 * 在这台电脑上：生成一把密钥。macOS / Linux 的终端与 Windows 的 PowerShell（自带 OpenSSH）是同一条，
 * 一路回车就存到 ssh 默认会用的位置；界面按平台说「在终端里」还是「在 PowerShell 里」
 */
export const KEYGEN_COMMAND = "ssh-keygen -t ed25519";

/** 本机公钥文件名：只认 ssh 默认身份的那几个（主进程回来的也当不可信） */
function isDefaultKeyFile(file: string): boolean {
  return /^id_(ed25519|ecdsa|rsa|ed25519_sk|ecdsa_sk)\.pub$/.test(file);
}

/**
 * 在这台电脑上：已经能用密码登录服务器时，自己把本机公钥加上去（不经服务器主人）。
 * - POSIX：ssh-copy-id，-i 指明是哪一把；
 * - PowerShell：没有 ssh-copy-id。用 ssh 登录一次、在服务器上跑 authorizeKeyCommand；整串放进 PowerShell 的单引号
 *   （单引号里 $ 不展开，内含的单引号写成两个），里面没有双引号——Windows PowerShell 5.1 传给外部程序时会弄丢内嵌的双引号。
 * 目标、文件名、公钥任一不合法回 null
 */
export function passwordInstallCommand(shell: ClientShell, target: string, file: string, keyLine: string): string | null {
  const key = parsePublicKey(keyLine);
  if (!isCommandTarget(target) || !isDefaultKeyFile(file) || !key.ok) return null;
  if (shell === "posix") return `ssh-copy-id -i ~/.ssh/${file} ${target}`;
  return `ssh ${target} '${authorizeKeyCommand(key).replaceAll("'", "''")}'`;
}

/** 建议的会话保留天数（约十年）。Claude Code 文档没写上限，这个值没在真的 Claude Code 上验过 */
export const RETENTION_DAYS = 3650;

/** 登录目录的绝对路径能不能原样拼进命令：/ 开头，只有 ASCII 字母数字与 . _ / -（空格、引号、$、非 ASCII 都不行） */
const SAFE_DIR = /^\/[A-Za-z0-9._/-]+$/;

/**
 * 改会话保留天数的那段 python（argv[1] 是登录目录）。只用双引号、不含单引号，整段放进 sh 的单引号里。
 * - 目录或 settings.json 不在就建（新文件的权限按 umask，同正常新建）；
 * - 其余的键原样保留、文件权限照旧；写临时文件再在同一目录 rename，不会留下写了一半的文件；
 * - 不是合法 JSON、顶层不是对象、是软链、不是普通文件：一个字节都不动，一行说明，非零退出；
 *   软链不跟——rename 会把软链换成普通文件、跟过去又会改到别处，两样都不该替人决定；
 * - 已经是 3650 就什么都不写（跑两遍结果一样）。
 */
const RETENTION_SCRIPT = [
  "import json, os, sys, tempfile",
  "d = sys.argv[1]",
  'p = os.path.join(d, "settings.json")',
  "u = os.umask(0); os.umask(u)",
  "data, mode = {}, 0o666 & ~u",
  'if os.path.islink(p): sys.exit("not changed: " + p + " is a symlink")',
  'if os.path.exists(p) and not os.path.isfile(p): sys.exit("not changed: " + p + " is not a regular file")',
  "if os.path.exists(p):",
  '    with open(p, "rb") as f: raw = f.read()',
  '    try: data = json.loads(raw.decode("utf-8"))',
  '    except ValueError: sys.exit("not changed: " + p + " is not valid JSON")',
  '    if not isinstance(data, dict): sys.exit("not changed: " + p + " is not a JSON object")',
  "    mode = os.stat(p).st_mode & 0o7777",
  `if data.get("cleanupPeriodDays") == ${RETENTION_DAYS}: print("already ${RETENTION_DAYS}: " + p); sys.exit(0)`,
  "os.makedirs(d, exist_ok=True)",
  'fd, tmp = tempfile.mkstemp(dir=d, prefix=".settings.json.")',
  "try:",
  `    with os.fdopen(fd, "w", encoding="utf-8") as f: json.dump(dict(data, cleanupPeriodDays=${RETENTION_DAYS}), f, indent=2, ensure_ascii=False); f.write("\\n")`,
  "    os.chmod(tmp, mode); os.replace(tmp, p)",
  "except BaseException:",
  "    os.unlink(tmp); raise",
  `print("cleanupPeriodDays = ${RETENTION_DAYS}: " + p)`,
].join("\n");

/**
 * 在服务器上（以登录账号）：把这个登录目录的 cleanupPeriodDays 设成 3650。
 * where = "default"：家目录下 .claude（引导里，还不知道服务器长什么样）；否则给探测到的目录与家目录——
 * 目录正是「家目录/.claude」时写 ~/.claude，别的目录写绝对路径，路径字符不安全时回 null（界面只提示、不给命令）
 */
export function retentionCommand(where: "default" | { dir: string; home: string }): string | null {
  let dirArg = "~/.claude";
  if (where !== "default" && where.dir !== `${where.home.replace(/\/+$/, "")}/.claude`) {
    if (!SAFE_DIR.test(where.dir)) return null;
    dirArg = where.dir;
  }
  return `python3 -c '${RETENTION_SCRIPT}' ${dirArg}`;
}

/** Claude Code 文档里的默认保留天数（settings.json 没写 cleanupPeriodDays 时） */
export const CLAUDE_DEFAULT_RETENTION_DAYS = 30;

/** 少于这么多天才在卡上提示（「几个月前的想法还要回来看」：一年以内都算短） */
const RETENTION_NOTICE_BELOW = 365;

/** 卡上要不要为保留天数说一句：short = 天数偏短（带天数、是不是默认值）；unknown = 读不出；null = 够长，不说 */
export function retentionNoticeOf(days: CloudRetentionDays): { kind: "short"; days: number; isDefault: boolean } | { kind: "unknown" } | null {
  if (days === "unknown") return { kind: "unknown" };
  const effective = days === "default" ? CLAUDE_DEFAULT_RETENTION_DAYS : days;
  return effective < RETENTION_NOTICE_BELOW ? { kind: "short", days: effective, isDefault: days === "default" } : null;
}

/** 复制按钮的结果：剪贴板写进去了才算 copied；被拒（没有焦点、权限、系统剪贴板出错）是 failed，不假装成功 */
export async function copyText(write: (text: string) => Promise<void>, text: string): Promise<"copied" | "failed"> {
  try {
    await write(text);
    return "copied";
  } catch {
    return "failed";
  }
}
