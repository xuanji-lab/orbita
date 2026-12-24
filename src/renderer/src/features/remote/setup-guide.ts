/**
 * 设置 › 互联 的纯逻辑（React 无关，配测试）：
 * - 添加互联电脑（2026-12-21 起只问 SSH 地址；2026-12-24 起贴邀请，见 invitation.ts / join-flow.ts）：连接结果读成下一步、
 *   从地址推一个默认的显示名、邀请同事时公钥的类型与注释；
 * - 「还没有服务器？怎么准备一台」那份教程里给人复制的命令。教程只教、不动手：命令由用户自己在服务器上跑，
 *   恒为 POSIX shell（服务器是 Linux）。拼进命令的只有校验过的东西：账号名（白名单）、服务器地址（parseSshAddress 之上再收窄到
 *   ASCII 字母数字与少数符号）、公钥（parsePublicKey 重新拼出的一行，只含安全字符）。校验不过就不出命令（回 null），不靠转义兜底。
 */
import {
  parseSshAddress,
  sameSshAddress,
  type CloudComputer,
  type CloudProbe,
  type CloudRetentionDays,
  type CloudUnreachable,
  type PublicKeyParse,
  type SshAddressProblem,
} from "../../../../shared/remote-setup.ts";
import { loginStateOf } from "./cloud-view.ts";
import type { Messages } from "../../messages-en.ts";

type ValidPublicKey = Extract<PublicKeyParse, { ok: true }>;

/** 共享账号名：Linux 常见的规矩（小写字母或 _ 开头，小写字母、数字、_、-，至多 32 个） */
export function isAccountName(value: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(value);
}

/**
 * 拼进可复制命令的主机部分：只许 ASCII 字母数字与 . _ : % -（IPv4、带 zone id 的 IPv6、ssh 别名都过）。
 * 比 parseSshAddress 严：那条管的是直接交给 ssh 的参数（不经 shell）；这里的串要被人贴进 POSIX shell 或 PowerShell，
 * 弯引号（PowerShell 当引号）、逗号（PowerShell 拿它分参数）、! ^ = / 与非 ASCII 字符一律不要
 */
const COMMAND_HOST = /^[A-Za-z0-9._:%-]+$/;
const COMMAND_USER = /^[A-Za-z0-9._-]+$/;

/** SSH 地址能不能原样拼进给人复制的文字：先过 parseSshAddress（端口已校验过是 1–65535 的数），再过上面的窄字符集 */
function isCommandTarget(value: string): boolean {
  const parsed = parseSshAddress(value);
  if (!parsed.ok) return false;
  const { user, host } = parsed.address;
  return COMMAND_HOST.test(host) && (user === null || COMMAND_USER.test(user));
}

/** 服务器地址（队友怎么找到它）：主机名、IP 或 ssh 配置里的别名，可带端口（转发机给的 1.2.3.4:2201）；不带用户（用户就是共享账号） */
export function isServerHost(value: string): boolean {
  return !value.includes("@") && isCommandTarget(value);
}

/**
 * 地址框下面那句说什么（2026-12-24）：空的、合格的不说（null）；端口写坏了、IPv6 带端口各有一句，其余是笼统的那句。
 * 搭建引导里的服务器地址框（不许带用户）把带了用户的也算笼统的那句
 */
export function addressProblemOf(value: string, options?: { serverHost?: boolean }): SshAddressProblem | null {
  if (value === "") return null;
  const trimmed = value.trim();
  const parsed = parseSshAddress(trimmed);
  if (!parsed.ok) return parsed.problem;
  return options?.serverHost === true && !isServerHost(trimmed) ? "invalid" : null;
}

/** 添加时：这个地址是不是已经添加过了（端口 22 与不写算同一台，见 sameSshAddress） */
export function existingComputerOf<T extends Pick<CloudComputer, "ssh">>(computers: readonly T[], ssh: string): T | undefined {
  return computers.find((computer) => sameSshAddress(computer.ssh, ssh));
}

/**
 * 连不上时要不要补一句「核对一下端口号」：地址写了非 22 的端口，且原因是拒绝连接、或根本没连到的超时（连到了只是慢的不算——
 * 端口是对的）。要补就回那个端口，不补是 null
 */
export function portHintOf(ssh: string, reason: CloudUnreachable, detail: string): number | null {
  const parsed = parseSshAddress(ssh);
  const port = parsed.ok ? parsed.address.port : null;
  if (port === null || port === 22) return null;
  if (reason === "refused") return port;
  if (reason === "timeout" && timeoutKindOf(detail) !== "slow") return port;
  return null;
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
 * 只用单引号、不用双引号与 $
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

// ———————————— 添加互联电脑：一条路（2026-12-21） ————————————

/**
 * 连一次之后的下一步：
 * - key：不接受这台电脑的钥（给本机公钥 / 生成一把）；host-key：第一次连（读指纹请人确认）；
 *   host-key-changed：主机密钥变了（只说清楚，不一键接受）；unreachable：其余连不上（原来的原因与下一步）；
 * - python3：连上了但没有 python3——Orbita 的助手跑不了、起不了名，停在这里（mac：它是 macOS，句子里说装命令行工具）；
 * - ready：可以加上、去起名。note 是连上了但缺的那一样（没找到 Claude Code / 登录过期 / 看不出登录），一句话说出来、不挡
 */
type ConnectStep =
  | { kind: "key" }
  | { kind: "host-key" }
  | { kind: "host-key-changed" }
  | { kind: "unreachable"; reason: Exclude<CloudUnreachable, "no-key" | "host-key" | "host-key-changed"> }
  | { kind: "python3"; mac: boolean }
  | { kind: "ready"; note: "claude" | "login-expired" | "login-unknown" | null };

export function connectStepOf(probe: CloudProbe): ConnectStep {
  if (!probe.reachable) {
    const reason = probe.reason;
    if (reason === "no-key") return { kind: "key" };
    if (reason === "host-key") return { kind: "host-key" };
    if (reason === "host-key-changed") return { kind: "host-key-changed" };
    return { kind: "unreachable", reason };
  }
  if (!probe.python3) return { kind: "python3", mac: probe.os === "macos" };
  if (probe.claudePath === null) return { kind: "ready", note: "claude" };
  const login = loginStateOf(probe).kind;
  return { kind: "ready", note: login === "expired" ? "login-expired" : login === "unknown" ? "login-unknown" : null };
}

/**
 * 第一次连（host-key）那一步怎么显示：这个地址刚在这一屏上确认过指纹、接着连却还报第一次连 → stuck——说清楚「记下了，
 * ssh 还是不认」、给原话与手动的路，不再显示同一屏指纹（2026-12-24：用户点了「一致，继续连接」，看到的还是同一屏，像什么都没发生）。
 * 其余 → confirm（读指纹请人确认）
 */
export function hostKeyStepOf(ssh: string, confirmed: HostKeyConfirmed | null): "confirm" | "stuck" {
  return confirmed?.ssh === ssh ? "stuck" : "confirm";
}

/**
 * 这一屏上确认过指纹的那一次：哪个地址；recheck = 主进程写完 known_hosts 再核对、却没找到时的原话（找到了是 null）。
 * 核对没找到不挡人，接着照常连；连通了这段就不出现
 */
export interface HostKeyConfirmed {
  ssh: string;
  recheck: string | null;
}

/** 「记下了，ssh 还是不认」那一屏的原话：核对的那段（有就放前面：写了哪个文件、按什么名字找的）+ 这一次 ssh 说的 */
export function stuckDetailOf(sshDetail: string, confirmed: HostKeyConfirmed): string {
  return confirmed.recheck === null ? sshDetail : `${confirmed.recheck}\n\n${sshDetail}`;
}

/**
 * 同一时刻只放行一次：take() 拿到了才往下走，release() 之后才能再拿。
 * 「一致，继续连接」同一拍里点两下（两次点击都在 React 重渲染之前到）只记一次——按 state 里的 busy 挡不住
 */
export function createGate(): { take: () => boolean; release: () => void } {
  let held = false;
  return {
    take: () => {
      if (held) return false;
      held = true;
      return true;
    },
    release: () => {
      held = false;
    },
  };
}

/** 连到了这个地址、没在时限里答完：交换版本串时超时、之后的读包超时、ServerAlive 没回、Orbita 自己的看门狗到点 */
const REACHED_BUT_SLOW =
  /banner exchange|^connection to \S+ port \d+ timed out|kex_exchange_identification:.*timed out|ssh_dispatch_run_fatal:.*timed out|server \S+ not responding|orbita stopped waiting/im;
const TIMED_OUT = /timed out|timeout|no route to host|network is unreachable/i;

/**
 * 超时是哪一种（按 ssh 的原话）：slow = 连到了、线路慢或不稳（再试常常就好）；unreached = 根本没连到这个地址
 * （TCP 连接超时、没有路由、网络不通）。原话里看不出是超时：null
 */
export function timeoutKindOf(detail: string): "slow" | "unreached" | null {
  if (REACHED_BUT_SLOW.test(detail)) return "slow";
  return TIMED_OUT.test(detail) ? "unreached" : null;
}

/**
 * 连不上时的下一步那一句：知道这台叫什么（设置里的卡）就说名字；不知道（添加那一屏还没有名字）说「那台互联电脑」
 */
export function nextStepOf(t: Pick<Messages["cloud"], "next" | "nextOn">, reason: CloudUnreachable, detail: string, computer: string | null): string {
  const slow = reason === "timeout" && timeoutKindOf(detail) === "slow";
  if (reason === "timeout") return slow || computer === null ? t.next.timeout(slow) : t.nextOn.timeout(computer);
  if (computer !== null && (reason === "refused" || reason === "host-key-changed")) return t.nextOn[reason](computer);
  return t.next[reason];
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * 不再先问显示名：从 SSH 地址推一个。主机名取第一段（gpubox.lab.example → gpubox）；IP 与带冒号的（IPv6）原样；
 * 端口不算（dev@gpubox:2201 → gpubox）；截到 40 个字符；与已有的重名时加 -2、-3……（显示名在本机不能重，详情里随时可以改）
 */
export function defaultComputerName(ssh: string, taken: readonly string[]): string {
  const parsed = parseSshAddress(ssh);
  const host = parsed.ok ? parsed.address.host : ssh.includes("@") ? ssh.slice(ssh.indexOf("@") + 1) : ssh;
  const first = IPV4.test(host) || host.includes(":") ? host : (host.split(".")[0] ?? "");
  return uniqueComputerName((first === "" ? host : first).slice(0, 40), taken);
}

/** 显示名在本机不能重：与已有的重了加 -2、-3……（整个名字截在 40 个字符以内）。邀请里带来的名字也走这里 */
export function uniqueComputerName(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${String(n)}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/** 公钥类型给人看的名字 */
const KEY_TYPE_LABEL: Readonly<Record<string, string>> = {
  "ssh-ed25519": "ED25519",
  "ssh-rsa": "RSA",
  "ecdsa-sha2-nistp256": "ECDSA",
  "ecdsa-sha2-nistp384": "ECDSA",
  "ecdsa-sha2-nistp521": "ECDSA",
  "sk-ssh-ed25519@openssh.com": "ED25519-SK",
  "sk-ecdsa-sha2-nistp256@openssh.com": "ECDSA-SK",
};

/** 邀请同事的确认里写明的：类型与注释（注释通常是 user@host；没有是 null）。只接 parsePublicKey 通过的 */
export function keySummary(key: Extract<PublicKeyParse, { ok: true }>): { type: string; comment: string | null } {
  const [type = "", , ...rest] = key.line.split(" ");
  const comment = rest.join(" ");
  return { type: KEY_TYPE_LABEL[type] ?? type, comment: comment === "" ? null : comment };
}
