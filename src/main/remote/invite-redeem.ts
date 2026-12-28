/**
 * 被邀请方用邀请码登记自己的公钥：拿临时钥匙连一次，那边 authorized_keys 里这一行只许跑登记命令（见 helper.ts 的邀请码一节），
 * 命令从 stdin 读一行公钥、回一行 JSON。
 *
 * ssh 只用这一把：IdentitiesOnly + 不问 agent + 不用连接复用（复用一条别人开好的连接就等于没用临时钥匙）；主机密钥严格检查
 * （第 2 步已经记进 known_hosts，这里绝不 accept-new）；登录方式只开公钥；不转发、不要 tty、不跑本地命令。
 * ~/.ssh/config 里给这台写了 IdentityFile 的，那几把还是会被试：它们刚被拒过（探测说 no-key 才走到这里），而 -F none 会丢掉别名与
 * known_hosts 的设置。
 *
 * 认证被拒 = 临时钥那一行不在了：用过、撤回、过期之后都会这样，ssh 分不出是哪一种。没到期的说成用过了，到了期的说成过期了。
 */
import { sameSshAddress, type CloudInviteHoldResult, type CloudInviteRedeemResult, type CloudPendingAddition } from "../../shared/remote-setup.ts";
import type { InviteKeyStore } from "./invite-keys.ts";
import type { LocalInputRunner, LocalRunResult } from "./local-run.ts";
import type { PendingAdditionsStore } from "./pending-additions.ts";
import { sshConfigPath } from "./host-key.ts";
import { cloudUnreachableOf, isConnectTimeout, PATIENT_BUDGET_MS, PATIENT_CONNECT_TIMEOUT_S, retryOnceOnTimeout, sshTargetArgs } from "./ssh-exec.ts";

const PER_TRY_MS = 30_000;

/** null：路径放不进 ssh 的配置值（带双引号） */
export function inviteSshArgs(target: string, keyPath: string, platform: NodeJS.Platform = process.platform): string[] | null {
  const identity = sshConfigPath(keyPath, platform);
  if (identity === null) return null;
  const options = [
    "BatchMode=yes",
    `ConnectTimeout=${String(PATIENT_CONNECT_TIMEOUT_S)}`,
    `IdentityFile=${identity}`,
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "PubkeyAuthentication=yes",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "HostbasedAuthentication=no",
    "GSSAPIAuthentication=no",
    "StrictHostKeyChecking=yes",
    "UpdateHostKeys=no",
    "ControlMaster=no",
    "ControlPath=none",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "ForwardX11=no",
    "PermitLocalCommand=no",
    "RequestTTY=no",
  ];
  // 远端命令会被那一行的固定命令顶掉；万一是别的钥匙进去了，跑的也只是 true
  return [...options.flatMap((option) => ["-o", option]), "-T", ...sshTargetArgs(target), "true"];
}

function lastJson(stdout: string): unknown {
  const line = stdout.split("\n").filter((each) => each.trim() !== "").at(-1);
  if (line === undefined) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function said(result: LocalRunResult): string {
  return (result.spawnError ?? result.stderr).trim().slice(0, 300);
}

export function redeemOutcome(result: LocalRunResult, expiresAt: number, now: number): CloudInviteRedeemResult {
  const gone = (detail: string): CloudInviteRedeemResult => ({ ok: false, failure: now >= expiresAt ? "expired" : "used", detail });
  if (result.spawnError !== null) return { ok: false, failure: "failed", detail: said(result) };
  if (result.timedOut) return { ok: false, failure: "offline", detail: said(result) || "ssh did not finish in time" };
  const reply = lastJson(result.stdout);
  if (typeof reply === "object" && reply !== null) {
    if (Reflect.get(reply, "ok") === true) {
      const data: unknown = Reflect.get(reply, "data");
      const added = typeof data === "object" && data !== null ? Reflect.get(data, "added") : undefined;
      if (typeof data === "object" && data !== null && Reflect.get(data, "enrolled") === true) return { ok: true, added: added === true };
      return { ok: false, failure: "failed", detail: "the linked computer replied without enrolling" };
    }
    const error: unknown = Reflect.get(reply, "error");
    const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    const message: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "message") : undefined;
    const detail = typeof message === "string" ? message.slice(0, 300) : "";
    if (code === "used" || code === "expired" || code === "withdrawn") return { ok: false, failure: code, detail };
    if (code === "not-found") return gone(detail);
    return { ok: false, failure: "failed", detail: `${typeof code === "string" ? code : "error"}: ${detail}` };
  }
  if (result.code === 0) return { ok: true, added: false };
  if (result.code === 255) {
    const reason = cloudUnreachableOf(result);
    if (reason === "no-key") return gone(said(result));
    if (reason === "host-key" || reason === "host-key-changed") return { ok: false, failure: "host-key", detail: said(result) };
    if (reason === "timeout" || reason === "refused" || reason === "not-found") return { ok: false, failure: "offline", detail: said(result) };
  }
  return { ok: false, failure: "failed", detail: said(result) || `exit ${String(result.code)}` };
}

export interface InviteRedeemDeps {
  run: LocalInputRunner;
  now?: () => number;
  platform?: NodeJS.Platform;
}

/** 连上之前超时的再试一次（还没认证，什么都没发生）；认证之后的不重试 */
function runWithKey(deps: InviteRedeemDeps, target: string, keyPath: string, publicKey: string): Promise<LocalRunResult> | null {
  const args = inviteSshArgs(target, keyPath, deps.platform);
  if (args === null) return null;
  return retryOnceOnTimeout((timeoutMs) => deps.run("ssh", args, `${publicKey}\n`, timeoutMs), {
    perTryMs: PER_TRY_MS,
    budgetMs: PATIENT_BUDGET_MS,
    isTimeout: (each) => isConnectTimeout(each) && lastJson(each.stdout) === undefined,
  });
}

export async function redeemWithKey(deps: InviteRedeemDeps, target: string, keyPath: string, publicKey: string, expiresAt: number): Promise<CloudInviteRedeemResult> {
  const running = runWithKey(deps, target, keyPath, publicKey);
  if (running === null) return { ok: false, failure: "failed", detail: "the invitation key path cannot be passed to ssh" };
  return redeemOutcome(await running, expiresAt, (deps.now ?? Date.now)());
}

/**
 * 那边明说这份码被另一把钥先用掉了（新助手回 used 并带 taken）。连不上、临时钥那一行不在、老助手只说 used、登记成了，都不算：
 * 加入时刚登记上的钥被拒，只有这个回答才说成「用过了」，别的照原来的连不上处理
 */
export function takenByAnother(result: LocalRunResult): boolean {
  const reply = lastJson(result.stdout);
  if (typeof reply !== "object" || reply === null || Reflect.get(reply, "ok") !== false) return false;
  const error: unknown = Reflect.get(reply, "error");
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "used" && Reflect.get(error, "taken") === true;
}

export async function askTakenWithKey(deps: InviteRedeemDeps, target: string, keyPath: string, publicKey: string): Promise<boolean> {
  const running = runWithKey(deps, target, keyPath, publicKey);
  return running === null ? false : takenByAnother(await running);
}

/** 用过了 / 撤回了 / 过期了 / 成了：这份临时钥匙再也没用，删 */
export function isFinalRedeem(result: CloudInviteRedeemResult): boolean {
  return result.ok || result.failure === "used" || result.failure === "expired" || result.failure === "withdrawn";
}

/**
 * 被邀请方这一头的全部出入口：存码、用码、记录存 / 忘、起好名字。临时钥匙文件只在这里删，删的时机都在这里：
 * 登记成了、那边说用过了 / 过期了 / 撤回了、这一条不加了、起好了名字、存了一条不带码的同地址记录、启动时没有记录指着它
 */
export class HeldInvites {
  private readonly keys: InviteKeyStore;
  private readonly pending: PendingAdditionsStore;
  private readonly ownPublicKey: () => Promise<string | null>;
  private readonly attempt: (ssh: string, keyPath: string, publicKey: string, expiresAt: number) => Promise<CloudInviteRedeemResult>;

  constructor(deps: {
    keys: InviteKeyStore;
    pending: PendingAdditionsStore;
    ownPublicKey: () => Promise<string | null>;
    attempt: (ssh: string, keyPath: string, publicKey: string, expiresAt: number) => Promise<CloudInviteRedeemResult>;
  }) {
    this.keys = deps.keys;
    this.pending = deps.pending;
    this.ownPublicKey = deps.ownPublicKey;
    this.attempt = deps.attempt;
  }

  hold(ssh: string, code: string): Promise<CloudInviteHoldResult> {
    return this.keys.hold(ssh, code);
  }

  async redeem(ssh: string): Promise<CloudInviteRedeemResult> {
    const record = (await this.pending.list()).find((item) => sameSshAddress(item.ssh, ssh));
    const keyPath = await this.keys.pathIfHeld(ssh);
    if (record?.invite === undefined || keyPath === null) return { ok: false, failure: "no-code", detail: "this computer no longer holds the invitation key" };
    const publicKey = await this.ownPublicKey();
    if (publicKey === null) return { ok: false, failure: "no-key", detail: "this computer has no SSH public key and could not make one" };
    const result = await this.attempt(ssh, keyPath, publicKey, record.invite.expiresAt);
    if (isFinalRedeem(result)) {
      await this.keys.drop(ssh);
      await this.pending.clearInvite(ssh);
    }
    return result;
  }

  /**
   * 换了一条线路来加：为原来那条存着的未完成记录与临时钥匙挪到这一条，码还是那一份、还没用过。
   * 先存新的、再挪钥匙、最后忘掉旧的：中途断了最多是新记录缺钥匙（退回人手让它认识你），码不会因此被用掉
   */
  async rehome(from: string, to: string): Promise<void> {
    if (sameSshAddress(from, to)) return;
    const record = (await this.pending.list()).find((item) => sameSshAddress(item.ssh, from));
    if (record !== undefined) await this.pending.save({ ...record, ssh: to });
    await this.keys.move(from, to);
    if (record !== undefined) await this.pending.forget(from);
  }

  async save(addition: CloudPendingAddition): Promise<CloudPendingAddition[]> {
    if (addition.invite === undefined) await this.keys.drop(addition.ssh);
    return this.pending.save(addition);
  }

  async forget(ssh: string): Promise<CloudPendingAddition[]> {
    await this.keys.drop(ssh);
    return this.pending.forget(ssh);
  }

  async named(ssh: string): Promise<void> {
    await this.keys.drop(ssh);
    await this.pending.forget(ssh);
  }

  async prune(): Promise<void> {
    const list = await this.pending.list();
    await this.keys.prune(list.filter((item) => item.invite !== undefined).map((item) => item.ssh));
  }
}
