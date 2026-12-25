/**
 * 教程只教、不动手：命令由用户自己在服务器上跑，恒为 POSIX shell。拼进命令的只有校验过的东西（账号名白名单、收窄过的服务器地址、
 * parsePublicKey 重新拼出的公钥）；校验不过就不出命令（回 null），不靠转义兜底。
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

/** Linux 常见的规矩：小写字母或 _ 开头，小写字母、数字、_、-，至多 32 个 */
export function isAccountName(value: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(value);
}

/**
 * 比 parseSshAddress 严：那条管的是直接交给 ssh 的参数（不经 shell）；这里的串要被人贴进 POSIX shell 或 PowerShell，
 * 弯引号（PowerShell 当引号）、逗号（PowerShell 拿它分参数）、! ^ = / 与非 ASCII 字符一律不要
 */
const COMMAND_HOST = /^[A-Za-z0-9._:%-]+$/;
const COMMAND_USER = /^[A-Za-z0-9._-]+$/;

function isCommandTarget(value: string): boolean {
  const parsed = parseSshAddress(value);
  if (!parsed.ok) return false;
  const { user, host } = parsed.address;
  return COMMAND_HOST.test(host) && (user === null || COMMAND_USER.test(user));
}

/** 不带用户：用户就是共享账号 */
export function isServerHost(value: string): boolean {
  return !value.includes("@") && isCommandTarget(value);
}

/** 搭建引导里的服务器地址框（不许带用户）把带了用户的也算笼统的那句 */
export function addressProblemOf(value: string, options?: { serverHost?: boolean }): SshAddressProblem | null {
  if (value === "") return null;
  const trimmed = value.trim();
  const parsed = parseSshAddress(trimmed);
  if (!parsed.ok) return parsed.problem;
  return options?.serverHost === true && !isServerHost(trimmed) ? "invalid" : null;
}

/** 端口 22 与不写算同一台（sameSshAddress） */
export function existingComputerOf<T extends Pick<CloudComputer, "ssh">>(computers: readonly T[], ssh: string): T | undefined {
  return computers.find((computer) => sameSshAddress(computer.ssh, ssh));
}

/** 超时只算根本没连到的那种：连到了只是慢，端口是对的 */
export function portHintOf(ssh: string, reason: CloudUnreachable, detail: string): number | null {
  const parsed = parseSshAddress(ssh);
  const port = parsed.ok ? parsed.address.port : null;
  if (port === null || port === 22) return null;
  if (reason === "refused") return port;
  if (reason === "timeout" && timeoutKindOf(detail) !== "slow") return port;
  return null;
}

/** 任一不合法回 null */
export function sshTargetFor(account: string, host: string): string | null {
  if (!isAccountName(account) || !isServerHost(host)) return null;
  const target = `${account}@${host}`;
  return isCommandTarget(target) ? target : null;
}

/** 不设密码：只用密钥登录 */
export function createAccountCommand(account: string): string | null {
  return isAccountName(account) ? `sudo useradd --create-home --shell /bin/bash ${account}` : null;
}

export function switchAccountCommand(account: string): string | null {
  return isAccountName(account) ? `sudo -iu ${account}` : null;
}

const KEYS = "~/.ssh/authorized_keys";

/**
 * 跑两遍不会重复、不会坏：已有这把钥（按「类型 本体」查，不管注释）就不动；以 # 开头的行不算已有
 * （服务器主人把某人的钥注释掉＝收回，重新加要真加上）；前面带选项（no-pty 等）的同一把钥算已有。
 * 文件末尾没有换行时先补一个，免得新钥接在上一把的行尾、把两把都弄坏。只用单引号、不用双引号与 $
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

/** 约十年。Claude Code 文档没写上限，这个值没在真的 Claude Code 上验过 */
export const RETENTION_DAYS = 3650;

const SAFE_DIR = /^\/[A-Za-z0-9._/-]+$/;

/**
 * argv[1] 是登录目录。只用双引号、不含单引号，整段放进 sh 的单引号里。
 * 写临时文件再在同一目录 rename，不会留下写了一半的文件。软链不跟：rename 会把软链换成普通文件、
 * 跟过去又会改到别处，两样都不该替人决定。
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

/** 目录正是「家目录/.claude」时写 ~/.claude；路径字符不安全时回 null（界面只提示、不给命令） */
export function retentionCommand(where: "default" | { dir: string; home: string }): string | null {
  let dirArg = "~/.claude";
  if (where !== "default" && where.dir !== `${where.home.replace(/\/+$/, "")}/.claude`) {
    if (!SAFE_DIR.test(where.dir)) return null;
    dirArg = where.dir;
  }
  return `python3 -c '${RETENTION_SCRIPT}' ${dirArg}`;
}

/** Claude Code 文档里的默认值（settings.json 没写 cleanupPeriodDays 时） */
export const CLAUDE_DEFAULT_RETENTION_DAYS = 30;

/** 「几个月前的想法还要回来看」：一年以内都算短 */
const RETENTION_NOTICE_BELOW = 365;

/** null = 够长，不说 */
export function retentionNoticeOf(days: CloudRetentionDays): { kind: "short"; days: number; isDefault: boolean } | { kind: "unknown" } | null {
  if (days === "unknown") return { kind: "unknown" };
  const effective = days === "default" ? CLAUDE_DEFAULT_RETENTION_DAYS : days;
  return effective < RETENTION_NOTICE_BELOW ? { kind: "short", days: effective, isDefault: days === "default" } : null;
}

/** 被拒（没有焦点、权限、系统剪贴板出错）是 failed，不假装成功 */
export async function copyText(write: (text: string) => Promise<void>, text: string): Promise<"copied" | "failed"> {
  try {
    await write(text);
    return "copied";
  } catch {
    return "failed";
  }
}

/**
 * host-key-changed 只说清楚，不一键接受。python3：没有它 Orbita 的助手跑不了，停在这里。
 * ready 的 note 是连上了但缺的那一样，说出来、不挡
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
 * 第 2 步怎么走：邀请里带着读得出的指纹就由 Orbita 自己比（对不上就拦）；没有可比的就一句话加「继续」，
 * 指纹收在一个安静的按钮后面——没人会用眼睛逐字比一长串。主机密钥变了一律拦下，没有一键放行
 */
export type HostKeyPlan = { kind: "auto-check" } | { kind: "continue"; why: "no-invitation" | "invitation-none" } | { kind: "blocked" };

export function hostKeyPlanOf(reason: "host-key" | "host-key-changed", expected: readonly string[], invited: boolean): HostKeyPlan {
  if (reason === "host-key-changed") return { kind: "blocked" };
  if (expected.length > 0) return { kind: "auto-check" };
  return { kind: "continue", why: invited ? "invitation-none" : "no-invitation" };
}

export type HostKeyScreen = "continue" | "changed" | "mismatch" | "retry";

export interface HostKeyAction {
  id: "continue" | "show-fingerprint" | "repaste" | "retry";
  primary: boolean;
}

/** changed 与 mismatch 里没有 continue：只能去问人、重新贴一份 */
export function hostKeyActionsOf(screen: HostKeyScreen, canRepaste: boolean): HostKeyAction[] {
  if (screen === "continue") return [{ id: "continue", primary: true }, { id: "show-fingerprint", primary: false }];
  if (screen === "mismatch") return canRepaste ? [{ id: "repaste", primary: false }] : [];
  if (screen === "retry") return [{ id: "retry", primary: false }];
  return [];
}

/** 刚在这一屏确认过指纹、接着连却还报第一次连 → stuck：不再显示同一屏指纹，否则像什么都没发生 */
export function hostKeyStepOf(ssh: string, confirmed: HostKeyConfirmed | null): "confirm" | "stuck" {
  return confirmed?.ssh === ssh ? "stuck" : "confirm";
}

/** recheck = 主进程写完 known_hosts 再核对却没找到时的原话（找到了是 null）；核对没找到不挡人 */
export interface HostKeyConfirmed {
  ssh: string;
  recheck: string | null;
}

export function stuckDetailOf(sshDetail: string, confirmed: HostKeyConfirmed): string {
  return confirmed.recheck === null ? sshDetail : `${confirmed.recheck}\n\n${sshDetail}`;
}

/** 同一拍里点两下（两次点击都在 React 重渲染之前到）只记一次：按 state 里的 busy 挡不住 */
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

const REACHED_BUT_SLOW =
  /banner exchange|^connection to \S+ port \d+ timed out|kex_exchange_identification:.*timed out|ssh_dispatch_run_fatal:.*timed out|server \S+ not responding|orbita stopped waiting/im;
const TIMED_OUT = /timed out|timeout|no route to host|network is unreachable/i;

/** slow = 连到了、线路慢或不稳（再试常常就好）；unreached = 根本没连到。看不出是超时：null */
export function timeoutKindOf(detail: string): "slow" | "unreached" | null {
  if (REACHED_BUT_SLOW.test(detail)) return "slow";
  return TIMED_OUT.test(detail) ? "unreached" : null;
}

/** 不说电脑的名字：这句话总在点了它名字的标题或卡下面 */
export function nextStepOf(t: Pick<Messages["cloud"], "next">, reason: CloudUnreachable, detail: string): string {
  if (reason === "timeout") return t.next.timeout(timeoutKindOf(detail) === "slow");
  return t.next[reason];
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** 截到 40 个字符，与已有的重名时加 -2、-3……（显示名在本机不能重） */
export function defaultComputerName(ssh: string, taken: readonly string[]): string {
  const parsed = parseSshAddress(ssh);
  const host = parsed.ok ? parsed.address.host : ssh.includes("@") ? ssh.slice(ssh.indexOf("@") + 1) : ssh;
  const first = IPV4.test(host) || host.includes(":") ? host : (host.split(".")[0] ?? "");
  return uniqueComputerName((first === "" ? host : first).slice(0, 40), taken);
}

/** 显示名在本机不能重。邀请里带来的名字也走这里 */
export function uniqueComputerName(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${String(n)}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

const KEY_TYPE_LABEL: Readonly<Record<string, string>> = {
  "ssh-ed25519": "ED25519",
  "ssh-rsa": "RSA",
  "ecdsa-sha2-nistp256": "ECDSA",
  "ecdsa-sha2-nistp384": "ECDSA",
  "ecdsa-sha2-nistp521": "ECDSA",
  "sk-ssh-ed25519@openssh.com": "ED25519-SK",
  "sk-ecdsa-sha2-nistp256@openssh.com": "ECDSA-SK",
};

/** 没有注释是 null */
export function keySummary(key: Extract<PublicKeyParse, { ok: true }>): { type: string; comment: string | null } {
  const [type = "", , ...rest] = key.line.split(" ");
  const comment = rest.join(" ");
  return { type: KEY_TYPE_LABEL[type] ?? type, comment: comment === "" ? null : comment };
}

/** 示例邀请用邀请消息的同一个模板拼，示例值要能被 readInvitation 读回来：智能体照抄格式、换上真值，贴回第 1 步就能读 */
export const AGENT_EXAMPLE = {
  name: "lab-server",
  ssh: "orbita@lab-server.example",
  fingerprint: `SHA256:${"Example".repeat(6)}A`,
} as const;

export function agentExampleBlock(t: Pick<Messages["cloud"], "invite">): string {
  return t.invite.block(AGENT_EXAMPLE.name, AGENT_EXAMPLE.ssh, [AGENT_EXAMPLE.fingerprint]);
}

export function agentSetupPrompt(t: Pick<Messages["cloud"], "agent" | "invite">, publicKey: string): string {
  return t.agent.prompt(publicKey.trim(), agentExampleBlock(t));
}
