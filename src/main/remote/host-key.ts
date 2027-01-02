/**
 * 第一次连一台互联电脑时读出主机指纹给人确认，确认之后把读出来的那一把记进本机 known_hosts。
 *
 * 不用 ssh-keyscan：它不认 ~/.ssh/config 里的别名（HostName / Port / ProxyJump / HostKeyAlias）。这里让系统 ssh
 * 按用户配置去连，只把 known_hosts 换成临时文件、StrictHostKeyChecking=accept-new、所有登录方式都关：ssh 把主机密钥
 * 写进临时文件后在认证这一步停下（远端什么都不跑），那一行用的就是 ssh 自己认的名字，原样追加后下次一定找得到。
 *
 * 确认的正是读出来的那一把：行按随机 token 存在主进程内存里，确认时只追加那一行，不重新连。之后的连接照旧严格检查，
 * 对方换了钥就连不上。已经记着这个名字的任何一把钥（哪怕类型不同）就是 changed，不一键接受，留给人手动处理。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parsePublicKey, type CloudHostKeyRecorded, type CloudHostKeyScan, type CloudHostKeyTrustResult, type CloudUnreachable } from "../../shared/remote-setup.ts";
import { INTERCONNECT_OFF_DETAIL, sshAllowed } from "./interconnect-switch.ts";
import { runLocal, type LocalRunner, type LocalRunResult } from "./local-run.ts";
import { sshIdentityArgs } from "./ssh-identity.ts";
import { cloudUnreachableOf, isConnectTimeout, PATIENT_BUDGET_MS, PATIENT_CONNECT_TIMEOUT_S, retryOnceOnTimeout, sshTargetArgs, stoppedWaiting } from "./ssh-exec.ts";

/** SHA256: + 密钥本体（线格式）的 sha256 的 base64，去掉末尾的 = */
export function sshFingerprint(body: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(body, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** 只在主进程内存里 */
interface PendingHostKey {
  /** ssh 自己写的，散列过就是散列后的 */
  lines: string;
  /** 未散列 */
  name: string;
  /** 用户配置里的第一个 UserKnownHostsFile */
  userFile: string;
  knownFiles: string[];
  /** 主进程读的时候自己算的：按邀请核对时比的就是它 */
  fingerprint: string;
  at: number;
}

const PENDING_TTL_MS = 10 * 60_000;
const PENDING_MAX = 20;

/** 值里可能有几条路径（空格隔开，路径本身可能带空格：按「下一段像路径的开头」切） */
function configValue(output: string, key: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const at = line.indexOf(" ");
    if (at > 0 && line.slice(0, at).toLowerCase() === key) return line.slice(at + 1).trim();
  }
  return null;
}

/**
 * Windows 上 Git for Windows 的 ssh 打印 MSYS 形态的 /c/Users/...（或 /cygdrive/c/...）。不转回来 Node 会把它当成
 * 本盘根下的 c 目录，主机被记到假 known_hosts，下一次 ssh 仍然读不到。
 */
export function sshConfigPaths(value: string, home: string, platform: NodeJS.Platform = process.platform): string[] {
  return value
    .split(/\s+(?=(?:\/|~|[A-Za-z]:[\\/]))/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      if (part === "~") return home;
      if (part.startsWith("~/") || part.startsWith("~\\")) return join(home, part.slice(2));
      if (platform === "win32") {
        const msys = /^\/(?:cygdrive\/)?([A-Za-z])(?:\/(.*))?$/.exec(part);
        if (msys !== null) return `${String(msys[1]).toUpperCase()}:\\${(msys[2] ?? "").replaceAll("/", "\\")}`;
      }
      return part;
    });
}

/**
 * 整段放进双引号（路径可能带空格）；% 是 ssh 的展开符，写成 %%；Windows 上反斜杠换成正斜杠
 * （反斜杠在引号里可能被当转义）。含双引号的路径放不进去：null
 */
export function sshConfigPath(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const normalized = platform === "win32" ? path.replaceAll("\\", "/") : path;
  if (normalized.includes('"') || /[\r\n]/.test(normalized)) return null;
  return `"${normalized.replaceAll("%", "%%")}"`;
}

export function hostKeyFetchArgs(target: string, tempConfigPath: string): string[] {
  const options = [
    "BatchMode=yes",
    `ConnectTimeout=${String(PATIENT_CONNECT_TIMEOUT_S)}`,
    "StrictHostKeyChecking=accept-new",
    `UserKnownHostsFile=${tempConfigPath}`,
    "HashKnownHosts=no",
    "UpdateHostKeys=no",
    "CheckHostIP=no",
    "ControlMaster=no",
    "ControlPath=none",
    // 所有登录方式都关：读完主机密钥就在认证这一步停下，远端什么都不跑
    "PubkeyAuthentication=no",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "HostbasedAuthentication=no",
    "GSSAPIAuthentication=no",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "PermitLocalCommand=no",
  ];
  return [...options.flatMap((option) => ["-o", option]), "-T", ...sshIdentityArgs(), ...sshTargetArgs(target), "true"];
}

/** 20 秒，加上人手点的连接等连上多给的 7 秒 */
const FETCH_TIMEOUT_MS = 27_000;

const CHANGED = /remote host identification has changed|host key for .{0,300} has changed|possible dns spoofing/i;

/** 读完就丢，不记进任何 known_hosts */
export type OfferedHostKey = { ok: true; type: string; fingerprint: string; key: string } | { ok: false; reason: CloudUnreachable; detail: string };

export interface HostKeyServiceDeps {
  run?: LocalRunner;
  /** ssh -G 吐出 ~ 开头的路径时用 */
  home: string;
  tempRoot?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export class HostKeyService {
  private readonly run: LocalRunner;
  private readonly home: string;
  private readonly tempRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingHostKey>();

  constructor(deps: HostKeyServiceDeps) {
    this.run = deps.run ?? runLocal;
    this.home = deps.home;
    this.tempRoot = deps.tempRoot ?? tmpdir();
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? (() => Date.now());
  }

  async scan(target: string): Promise<CloudHostKeyScan> {
    // ssh 据端口把这一行记成 [主机]:端口，下面按这个名字查、写、核对
    const config = await this.run("ssh", ["-G", ...sshIdentityArgs(), ...sshTargetArgs(target)], 15_000);
    if (config.code !== 0) {
      return { ok: false, failure: "unsupported", detail: (config.spawnError ?? config.stderr).trim().slice(0, 300) || `ssh -G exit ${String(config.code)}` };
    }
    const userValue = configValue(config.stdout, "userknownhostsfile");
    const userFiles = userValue === null ? [] : sshConfigPaths(userValue, this.home, this.platform);
    const userFile = userFiles[0];
    if (userFile === undefined || userFile.toLowerCase() === "none") {
      return { ok: false, failure: "unsupported", detail: "UserKnownHostsFile is not set to a file" };
    }
    const globalValue = configValue(config.stdout, "globalknownhostsfile");
    const knownFiles = [...userFiles, ...(globalValue === null ? [] : sshConfigPaths(globalValue, this.home, this.platform))].filter((file) => file.toLowerCase() !== "none");
    const hashed = configValue(config.stdout, "hashknownhosts") === "yes";

    const work = await mkdtemp(join(this.tempRoot, "orbita-hostkey-"));
    try {
      const temp = join(work, "known_hosts");
      const configPath = sshConfigPath(temp, this.platform);
      if (configPath === null) return { ok: false, failure: "unsupported", detail: `temporary path cannot be passed to ssh: ${temp}` };
      const fetched = await retryOnceOnTimeout(
        async (timeoutMs): Promise<LocalRunResult & { lines: string[] }> => {
          const result = await this.run("ssh", hostKeyFetchArgs(target, configPath), timeoutMs);
          const lines = (await readOptional(temp)).split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("#"));
          const said = result.stderr.trim();
          const stderr = !result.timedOut ? result.stderr : said === "" ? stoppedWaiting(timeoutMs) : `${stoppedWaiting(timeoutMs)}\n${said}`;
          return { ...result, stderr, lines };
        },
        { perTryMs: FETCH_TIMEOUT_MS, budgetMs: PATIENT_BUDGET_MS, isTimeout: (result) => result.lines.length === 0 && isConnectTimeout(result) },
      );
      const said = (fetched.spawnError ?? fetched.stderr).trim().slice(0, 300);
      if (CHANGED.test(fetched.stderr)) return { ok: false, failure: "changed", detail: said };
      const { lines } = fetched;
      if (lines.length !== 1) return { ok: false, failure: "failed", detail: said || `read ${String(lines.length)} host keys` };
      const match = /^([^\s,|#@][^\s,]*) (\S+) ([A-Za-z0-9+/]+={0,2})$/.exec(lines[0] ?? "");
      const [, name = "", type = "", body = ""] = match ?? [];
      if (match === null || !parsePublicKey(`${type} ${body}`).ok) return { ok: false, failure: "failed", detail: "ssh wrote a host key line Orbita does not understand" };
      if (await this.knownAnywhere(name, knownFiles)) {
        return { ok: false, failure: "changed", detail: `this computer already knows a different host key for ${name}` };
      }
      let finalLines = `${lines[0] ?? ""}\n`;
      if (hashed) {
        const hashing = await this.run("ssh-keygen", ["-H", "-f", temp], 15_000);
        const after = (await readOptional(temp)).split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("#"));
        // 散列失败就照未散列的写（ssh 读两种都认）
        if (hashing.code === 0 && after.length === 1 && (after[0] ?? "").startsWith("|1|") && (after[0] ?? "").endsWith(` ${type} ${body}`)) {
          finalLines = `${after[0] ?? ""}\n`;
        }
      }
      const token = randomBytes(16).toString("hex");
      const fingerprint = sshFingerprint(body);
      this.prune();
      this.pending.set(token, { lines: finalLines, name, userFile, knownFiles, fingerprint, at: this.now() });
      return { ok: true, key: { token, type, fingerprint } };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** 不查、不写本机的 known_hosts，也不留 token */
  async offered(target: string): Promise<OfferedHostKey> {
    const work = await mkdtemp(join(this.tempRoot, "orbita-hostkey-"));
    try {
      const temp = join(work, "known_hosts");
      const configPath = sshConfigPath(temp, this.platform);
      if (configPath === null) return { ok: false, reason: "unknown", detail: `temporary path cannot be passed to ssh: ${temp}` };
      const fetched = await retryOnceOnTimeout(
        async (timeoutMs): Promise<LocalRunResult & { lines: string[] }> => {
          const result = await this.run("ssh", hostKeyFetchArgs(target, configPath), timeoutMs);
          const lines = (await readOptional(temp)).split(/\r?\n/).filter((line) => line.trim() !== "" && !line.startsWith("#"));
          return { ...result, lines };
        },
        { perTryMs: FETCH_TIMEOUT_MS, budgetMs: PATIENT_BUDGET_MS, isTimeout: (result) => result.lines.length === 0 && isConnectTimeout(result) },
      );
      const match = /^\S+ (\S+) ([A-Za-z0-9+/]+={0,2})$/.exec(fetched.lines[0] ?? "");
      const [, type = "", body = ""] = match ?? [];
      if (match !== null && parsePublicKey(`${type} ${body}`).ok) return { ok: true, type, fingerprint: sshFingerprint(body), key: `${type} ${body}` };
      const said = (fetched.spawnError ?? fetched.stderr).trim().slice(0, 300);
      return { ok: false, reason: cloudUnreachableOf(fetched), detail: said || (fetched.timedOut ? stoppedWaiting(FETCH_TIMEOUT_MS) : "no host key was offered") };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** expected = 邀请里写着的指纹：与读出的这一把逐字比，一个都不等就不写（token 作废） */
  async trust(token: string, expected?: readonly string[]): Promise<CloudHostKeyTrustResult> {
    this.prune();
    const entry = this.pending.get(token);
    if (entry === undefined) return { ok: false, failure: "expired", detail: "read the host key again" };
    this.pending.delete(token);
    if (expected !== undefined && !expected.includes(entry.fingerprint)) {
      return { ok: false, failure: "mismatch", detail: mismatchDetail(entry.fingerprint, expected) };
    }
    if (await this.knownAnywhere(entry.name, entry.knownFiles)) {
      return { ok: false, failure: "changed", detail: `this computer already knows a different host key for ${entry.name}` };
    }
    if (!sshAllowed()) return { ok: false, failure: "failed", detail: INTERCONNECT_OFF_DETAIL };
    try {
      await appendKnownHost(entry.userFile, entry.lines);
    } catch (error) {
      return { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    // 核对没找到不挡人：实测过 ssh 自己认得这一行而 ssh-keygen -F 找不到。只把原话带回去，接着连还报第一次连时给人看
    const check = await this.lookup(entry.name, entry.userFile);
    if (!check.found) return { ok: true, recheck: notFoundAfterWrite(entry.name, entry.userFile, check.said) };
    return { ok: true };
  }

  /**
 * 只读，不写也不连主机。本机记着的每一把指纹都在邀请里才算一致；读不出（只有 @cert-authority / @revoked 之类）是
 * unknown，不说一致。邀请里一个指纹都没有：直接对不上
 */
  async recorded(target: string, expected: readonly string[]): Promise<CloudHostKeyRecorded> {
    if (expected.length === 0) return { kind: "mismatch", detail: "the invitation lists no host fingerprint" };
    const config = await this.run("ssh", ["-G", ...sshIdentityArgs(), ...sshTargetArgs(target)], 15_000);
    if (config.code !== 0) return { kind: "unknown", detail: (config.spawnError ?? config.stderr).trim().slice(0, 300) || `ssh -G exit ${String(config.code)}` };
    const host = configValue(config.stdout, "hostkeyalias") ?? configValue(config.stdout, "hostname");
    if (host === null || host === "") return { kind: "unknown", detail: "ssh -G printed no hostname" };
    const port = configValue(config.stdout, "port") ?? "22";
    const name = port === "22" || configValue(config.stdout, "hostkeyalias") !== null ? host : `[${host}]:${port}`;
    const files = [configValue(config.stdout, "userknownhostsfile"), configValue(config.stdout, "globalknownhostsfile")]
      .flatMap((value) => (value === null ? [] : sshConfigPaths(value, this.home, this.platform)))
      .filter((file) => file.toLowerCase() !== "none");
    const recorded: string[] = [];
    for (const file of files) {
      try {
        await stat(file);
      } catch {
        continue;
      }
      const result = await this.run("ssh-keygen", ["-F", name, "-f", file], 15_000);
      if (result.code !== 0) continue;
      for (const line of result.stdout.split(/\r?\n/)) {
        // @ 开头的是证书颁发者 / 吊销，不是这台的钥
        const fields = line.trim().split(/\s+/);
        if (line.trim() === "" || line.startsWith("#") || (fields[0] ?? "").startsWith("@")) continue;
        const [, type = "", body = ""] = fields;
        if (parsePublicKey(`${type} ${body}`).ok) recorded.push(sshFingerprint(body));
      }
    }
    if (recorded.length === 0) return { kind: "unknown", detail: `found no readable host key recorded for ${name}` };
    const strangers = recorded.filter((fingerprint) => !expected.includes(fingerprint));
    if (strangers.length > 0) return { kind: "mismatch", detail: recordedMismatchDetail(name, strangers, expected) };
    return { kind: "match" };
  }

  private async knownAnywhere(name: string, files: readonly string[]): Promise<boolean> {
    for (const file of files) {
      try {
        await stat(file);
      } catch {
        continue;
      }
      if ((await this.lookup(name, file)).found) return true;
    }
    return false;
  }

  private async lookup(name: string, file: string): Promise<{ found: boolean; said: string }> {
    const result = await this.run("ssh-keygen", ["-F", name, "-f", file], 15_000);
    const found = result.code === 0 && result.stdout.split(/\r?\n/).some((line) => line.trim() !== "" && !line.startsWith("#"));
    return { found, said: (result.spawnError ?? result.stderr).trim().slice(0, 300) };
  }

  private prune(): void {
    const now = this.now();
    for (const [token, entry] of this.pending) if (now - entry.at > PENDING_TTL_MS) this.pending.delete(token);
    while (this.pending.size >= PENDING_MAX) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }
}

/** 团队同步、加入团队前：本机还没记着这台的主机密钥、团队记录里有它的指纹，就读出来，对上了记下 */
export function trustRecordedHost(keys: Pick<HostKeyService, "recorded" | "scan" | "trust">): (ssh: string, fingerprints: readonly string[]) => Promise<void> {
  return async (ssh, fingerprints) => {
    if (fingerprints.length === 0 || (await keys.recorded(ssh, fingerprints)).kind !== "unknown") return;
    const scanned = await keys.scan(ssh);
    if (scanned.ok) await keys.trust(scanned.key.token, fingerprints);
  };
}

export function mismatchDetail(read: string, expected: readonly string[]): string {
  return [`host key read from the server: ${read}`, ...expected.map((fingerprint) => `fingerprint in the invitation: ${fingerprint}`)].join("\n");
}

function recordedMismatchDetail(name: string, strangers: readonly string[], expected: readonly string[]): string {
  return [...strangers.map((fingerprint) => `host key this computer has recorded for ${name}: ${fingerprint}`), ...expected.map((fingerprint) => `fingerprint in the invitation: ${fingerprint}`)].join("\n");
}

export function notFoundAfterWrite(name: string, file: string, said: string): string {
  const base = `wrote the host key for ${name} to ${file}, but ssh-keygen -F ${name} -f ${file} did not find it there afterwards`;
  return said === "" ? base : `${base}: ${said}`;
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * 追加，不走临时文件 + rename：那会把用户软链过去的 known_hosts 换成普通文件、丢掉原有权限。
 * 末尾没有换行先补一个，免得新行接在上一行后面
 */
async function appendKnownHost(file: string, lines: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const handle = await open(file, "a+", 0o600);
  try {
    const { size } = await handle.stat();
    let prefix = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = "\n";
    }
    await handle.write(`${prefix}${lines}`);
  } finally {
    await handle.close();
  }
}
