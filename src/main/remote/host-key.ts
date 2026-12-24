/**
 * 第一次连一台互联电脑时的主机密钥（2026-12-21）：读出它的指纹给人确认，确认之后把**读出来的那一把**记进本机 known_hosts。
 *
 * 为什么不用 ssh-keyscan：它不认 ~/.ssh/config 里的别名（HostName / Port / ProxyJump / HostKeyAlias 都不管）。
 * 这里让系统 ssh 自己去读——它按用户的配置连（别名、端口、跳板机都照常），只把 known_hosts 换成一个新建的临时文件、
 * StrictHostKeyChecking=accept-new：ssh 在密钥交换时把对方的主机密钥写进临时文件，然后因为所有登录方式都关了而在认证这一步
 * 停下（远端什么都不跑）。写进临时文件的那一行用的就是 ssh 自己认的名字（含 [主机]:端口、HostKeyAlias；
 * Orbita 地址里写的端口经 -p 交给它，2026-12-24），
 * 之后照原样追加进用户的 known_hosts，下次连接 ssh 一定找得到它。
 *
 * 确认的正是读出来的那一把：读出来的行按随机 token 存在主进程内存里，人点「信任」交回 token，主进程只追加那一行，
 * 不重新连、不再读。之后的连接照旧严格检查（BatchMode）：对方换了钥就连不上，不会「确认了 A 却接受了 B」。
 * 贴了邀请的（2026-12-24）：界面交回 token 时带上邀请里写着的指纹，这里拿读的时候自己算出的、这一把的指纹逐字比，
 * 一个都不等就什么都不写——自动确认比的是这一次从服务器上读出来的钥，记下的也正是比过的那一把。
 *
 * 变了的不一键接受：
 * - 正常连接报 REMOTE HOST IDENTIFICATION HAS CHANGED → 原因码 host-key-changed，根本不走到这里；
 * - 读的时候 ssh 报变了，或读完发现本机（用户的与系统的 known_hosts）已经记着这个名字的任何一把钥（哪怕类型不同）
 *   → changed，只说清楚、留给人手动处理。确认时再查一遍（读完之后又被记上了也拒）。
 *
 * 做不了就说做不了（unsupported，界面回到原来那句「在终端里手动 ssh 一次」）：ssh -G 读不出配置、
 * UserKnownHostsFile 是 none、临时文件的路径放不进 ssh 的配置值。
 * HashKnownHosts=yes（Debian / Ubuntu 的默认）时先用 ssh-keygen -H 把那一行散列了再追加，同 ssh 自己写的样子。
 *
 * 追加完再核对（2026-12-24）：用 ssh-keygen -F、按同一个名字在刚写的那个文件里找一遍。找不到不挡人——
 * ssh 自己常常认得这一行（实测过：核对说没找到，接着的 ssh 却连上了）——回 ok 并带上核对的原话（recheck），
 * 写明写的是哪个文件、按什么名字找的；接着连还报第一次连时，界面把它和 ssh 的原话一起给人看。
 * 写本身失败（建不了、打不开、追加不进去）才是 failed。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parsePublicKey, type CloudHostKeyRecorded, type CloudHostKeyScan, type CloudHostKeyTrustResult, type CloudUnreachable } from "../../shared/remote-setup.ts";
import { runLocal, type LocalRunner, type LocalRunResult } from "./local-run.ts";
import { cloudUnreachableOf, isConnectTimeout, PATIENT_BUDGET_MS, PATIENT_CONNECT_TIMEOUT_S, retryOnceOnTimeout, sshTargetArgs, stoppedWaiting } from "./ssh-exec.ts";

/** ssh 显示的那种指纹：SHA256: + 密钥本体（线格式）的 sha256 的 base64，去掉末尾的 = */
export function sshFingerprint(body: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(body, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** 读出来、等人确认的一把（只在主进程内存里） */
interface PendingHostKey {
  /** 要追加进 known_hosts 的行（ssh 自己写的，散列过就是散列后的） */
  lines: string;
  /** ssh 在 known_hosts 里认的名字（未散列） */
  name: string;
  /** 追加到哪个文件：用户配置里的第一个 UserKnownHostsFile */
  userFile: string;
  /** 「本机已经记着」要查的全部文件 */
  knownFiles: string[];
  /** 这一把的指纹（主进程读的时候自己算的）：按邀请核对时比的就是它 */
  fingerprint: string;
  at: number;
}

const PENDING_TTL_MS = 10 * 60_000;
const PENDING_MAX = 20;

/** ssh -G 的一项：值里可能有几条路径（空格隔开，路径本身可能带空格：按「下一段像路径的开头」切） */
function configValue(output: string, key: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const at = line.indexOf(" ");
    if (at > 0 && line.slice(0, at).toLowerCase() === key) return line.slice(at + 1).trim();
  }
  return null;
}

/**
 * ssh -G 给出的 known_hosts 路径列表 → 本机路径。
 * Windows 上 PATH 里先有 Git for Windows 的 ssh 时，它打印 MSYS 形态的 /c/Users/...（或 /cygdrive/c/...），
 * 不是 C:\Users\...。不转回来 Node 会把它当成本盘根下的 c 目录，主机会被记到 C:\c\Users\... 的假 known_hosts，
 * 下一次 ssh 仍然读不到、仍要确认（2026-12-24 实测）。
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
 * 临时 known_hosts 的路径写成 ssh 配置值：整段放进双引号（路径可能带空格）；% 是 ssh 的展开符，写成 %%；
 * Windows 上反斜杠换成正斜杠（Windows 的 OpenSSH 认正斜杠，反斜杠在引号里可能被当转义）。含双引号的路径放不进去：null
 */
export function sshConfigPath(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const normalized = platform === "win32" ? path.replaceAll("\\", "/") : path;
  if (normalized.includes('"') || /[\r\n]/.test(normalized)) return null;
  return `"${normalized.replaceAll("%", "%%")}"`;
}

/**
 * 只为读主机密钥的那一次连接：严格不登录、不转发、不复用别的连接，known_hosts 换成临时文件。
 * 人手点的（设置页读指纹），等连上的时间同 patientExecutor（ssh-exec.ts）
 */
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
  return [...options.flatMap((option) => ["-o", option]), "-T", ...sshTargetArgs(target), "true"];
}

/** 读一次主机密钥的看门狗：原来的 20 秒，加上等连上多给的 7 秒 */
const FETCH_TIMEOUT_MS = 27_000;

const CHANGED = /remote host identification has changed|host key for .{0,300} has changed|possible dns spoofing/i;

/** 某个地址上此刻亮出来的那把主机密钥（读完就丢，不记进任何 known_hosts） */
export type OfferedHostKey = { ok: true; type: string; fingerprint: string } | { ok: false; reason: CloudUnreachable; detail: string };

export interface HostKeyServiceDeps {
  run?: LocalRunner;
  /** 本机家目录（ssh -G 吐出 ~ 开头的路径时用） */
  home: string;
  /** 临时目录放在哪（默认系统临时目录） */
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

  /** 读出 target 的主机密钥与指纹；本机已经记着这个名字的任何钥就是 changed */
  async scan(target: string): Promise<CloudHostKeyScan> {
    // 地址带端口：-G 与读钥的那次都带 -p（sshTargetArgs）。ssh 据此把这一行记成 [主机]:端口，下面按这个名字查、写、核对
    const config = await this.run("ssh", ["-G", ...sshTargetArgs(target)], 15_000);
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
      // 慢线路上一次超时不算数：没读到钥、又是超时，就再读一次（同 patientExecutor 的口径，合起来不超过 45 秒）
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
        // 散列失败就照未散列的写（ssh 读两种都认），不因为这个挡住人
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

  /**
   * 读 target 上亮出来的主机密钥（中转站「试一次」）：同 scan 的那一次连接（临时 known_hosts、所有登录方式都关），
   * 不查、不写本机的 known_hosts，也不留 token
   */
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
      if (match !== null && parsePublicKey(`${type} ${body}`).ok) return { ok: true, type, fingerprint: sshFingerprint(body) };
      const said = (fetched.spawnError ?? fetched.stderr).trim().slice(0, 300);
      return { ok: false, reason: cloudUnreachableOf(fetched), detail: said || (fetched.timedOut ? stoppedWaiting(FETCH_TIMEOUT_MS) : "no host key was offered") };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /**
   * 人确认了（或按邀请核对）：只追加读出来的那一行（不重新连）。再查一遍本机有没有已经记着别的。
   * expected = 邀请里写着的指纹：拿读的时候算出的这一把的指纹逐字比，一个都不等就不写（token 作废），回 mismatch
   */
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
    try {
      await appendKnownHost(entry.userFile, entry.lines);
    } catch (error) {
      return { ok: false, failure: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
    // 写完再核对：用 ssh 自己的工具、按同一个名字在刚写的那个文件里再找一遍。找不到不挡人（ssh 自己可能认得，
    // 核对本身也可能出错），只把原话带回去：接着连还报第一次连时，界面拿它说明写了哪里、按什么名字找的
    const check = await this.lookup(entry.name, entry.userFile);
    if (!check.found) return { ok: true, recheck: notFoundAfterWrite(entry.name, entry.userFile, check.said) };
    return { ok: true };
  }

  /**
   * 贴了带指纹的邀请、本机却早就记着这台主机（2026-12-24）：按 ssh 认这台的名字（ssh -G 的 hostkeyalias，否则 hostname，
   * 非 22 端口是 [主机]:端口——同 known_hosts 里的写法）在用户与系统的 known_hosts 里找记着的每一把（ssh-keygen -F 认散列过的行），
   * 指纹全都在邀请里才算一致；有一把不在就是对不上。只读，什么都不写，也不连主机。
   * 读不出（ssh -G 失败、没有文件、ssh-keygen 跑不起来、只有 @cert-authority / @revoked 那种行）就是 unknown：不说一致。
   * 邀请里一个指纹都没有不是「不核对」：直接对不上
   */
  async recorded(target: string, expected: readonly string[]): Promise<CloudHostKeyRecorded> {
    if (expected.length === 0) return { kind: "mismatch", detail: "the invitation lists no host fingerprint" };
    const config = await this.run("ssh", ["-G", ...sshTargetArgs(target)], 15_000);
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
        // ssh-keygen -F 的输出：「# Host … found: line N」注释 + 那一行原样（散列过的照旧是 |1|…）；@ 开头的是证书颁发者 / 吊销，不是这台的钥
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

  /** 这些 known_hosts 里有没有记着 name 的任何一把钥（ssh-keygen -F 认散列过的行与 [主机]:端口） */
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

  /** ssh-keygen -F name -f file：找到了没有，以及它说了什么（跑不起来 / 报错时的原话） */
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

/** 对不上邀请时的原话（只进「看原话」）：读出来的是哪一把、邀请里写的是哪些 */
export function mismatchDetail(read: string, expected: readonly string[]): string {
  return [`host key read from the server: ${read}`, ...expected.map((fingerprint) => `fingerprint in the invitation: ${fingerprint}`)].join("\n");
}

/** 本机记着的和邀请对不上时的原话（只进「看原话」） */
function recordedMismatchDetail(name: string, strangers: readonly string[], expected: readonly string[]): string {
  return [...strangers.map((fingerprint) => `host key this computer has recorded for ${name}: ${fingerprint}`), ...expected.map((fingerprint) => `fingerprint in the invitation: ${fingerprint}`)].join("\n");
}

/** 写进去了、ssh-keygen 却找不到时的原话（只进「看原话」）：写的是哪个文件、按什么名字找的（ssh-keygen 有话就附上） */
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
 * 追加到用户的 known_hosts（同 ssh 自己记新主机的做法：追加，不重写、不重排；不走临时文件 + rename——
 * 那会把用户软链过去的 known_hosts 换成普通文件、丢掉原有权限）。目录不在就建（700）、文件不在就建（600）；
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
