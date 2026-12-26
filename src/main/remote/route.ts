/**
 * 中转站「试一次」：读 中转站:端口 上亮出来的主机密钥（不认证、不写 known_hosts），和这台互联电脑自己的指纹比，
 * 一致才存成中转站。Orbita 从不登录中转站。
 */
import { readFile } from "node:fs/promises";
import { sameLine } from "../../shared/remote-line.ts";
import type { RelayTunnelInstallResult, RelayTunnelRemoveResult, RelayTunnelTarget } from "../../shared/remote-relay.ts";
import {
  copyCloudRelayDraft,
  isCloudRelayDraft,
  parseSshAddress,
  type CloudAuthMethods,
  type CloudHostFingerprints,
  type CloudRelay,
  type CloudRelayDraft,
  type CloudRelayDrafts,
  type CloudRelayTestResult,
  type CloudRoute,
  type CloudRouteSetResult,
} from "../../shared/remote-setup.ts";
import { writeJsonAtomic } from "../atomic-write.ts";
import type { OfferedHostKey } from "./host-key.ts";
import type { LocalRunner } from "./local-run.ts";
import { sshIdentityArgs } from "./ssh-identity.ts";
import { PATIENT_CONNECT_TIMEOUT_S, sshTargetArgs } from "./ssh-exec.ts";

/** 问登录方式的那一次 ssh：不认证、不复用别的连接、不转发；主机密钥照用户平时的 known_hosts 严格查 */
export function authMethodsArgs(target: string): string[] {
  const options = [
    "BatchMode=yes",
    "PreferredAuthentications=none",
    `ConnectTimeout=${String(PATIENT_CONNECT_TIMEOUT_S)}`,
    "ControlMaster=no",
    "ControlPath=none",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "PermitLocalCommand=no",
  ];
  return [...options.flatMap((option) => ["-o", option]), "-T", ...sshIdentityArgs(), ...sshTargetArgs(target), "true"];
}

/**
 * ssh 的原话 → 登录方式。认的是 OpenSSH 的「Permission denied (publickey,password).」（取最后一处）；
 * password 或 keyboard-interactive 在里面就是还开着密码登录。没有这一句（连不上、竟然进去了）是 unknown
 */
export function parseAuthMethods(stderr: string): CloudAuthMethods {
  const found = [...stderr.matchAll(/Permission denied \(([^)]*)\)/g)].at(-1);
  if (found === undefined) return { state: "unknown", detail: stderr.trim().slice(0, 300) };
  const methods = (found[1] ?? "")
    .split(",")
    .map((method) => method.trim())
    .filter((method) => /^[a-z0-9@.-]{1,64}$/.test(method));
  if (methods.length === 0) return { state: "unknown", detail: stderr.trim().slice(0, 300) };
  return { state: methods.includes("password") || methods.includes("keyboard-interactive") ? "on" : "off", methods };
}

export interface RouteServiceDeps {
  computer: (computerId: string) => Promise<{ ssh: string } | null>;
  /** 经已有的连接读；读不到是空 */
  fingerprints: (computerId: string) => Promise<CloudHostFingerprints>;
  saveRelay: (computerId: string, relay: CloudRelay) => Promise<CloudRouteSetResult>;
  offered: (target: string) => Promise<OfferedHostKey>;
  run: LocalRunner;
  draftsPath: string;
  /** 不再问密码登录：tunnelInstall 先问过 */
  installTunnel: (computerId: string, target: RelayTunnelTarget) => Promise<RelayTunnelInstallResult>;
  /** 在互联电脑上问本机 sshd 的那一次 ssh：退出码与原话 */
  loopbackAuth: (computerId: string, sshdPort: number) => Promise<{ ok: true; exit: number; stderr: string } | { ok: false; detail: string }>;
}

const AUTH_TIMEOUT_MS = 27_000;

export class RouteService {
  private readonly deps: RouteServiceDeps;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(deps: RouteServiceDeps) {
    this.deps = deps;
  }

  /**
   * 经中转站进来的连接收不收密码：在互联电脑上问本机。从人这台问，答案会跟着人当下走的线路变
   * （步骤 1 只对本机来的连接关密码）
   */
  async authMethods(computerId: string): Promise<CloudAuthMethods> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) return { state: "unknown", detail: `no linked computer with id ${computerId}` };
    const asked = await this.deps.loopbackAuth(computerId, sshdPortOfAddress(computer.ssh));
    if (!asked.ok) return { state: "unknown", detail: asked.detail };
    if (asked.exit === 0) return { state: "unknown", detail: "the server let this connection in without any authentication" };
    return parseAuthMethods(asked.stderr);
  }

  async authMethodsAt(ssh: string): Promise<CloudAuthMethods> {
    const result = await this.deps.run("ssh", authMethodsArgs(ssh), AUTH_TIMEOUT_MS);
    if (result.spawnError !== null) return { state: "unknown", detail: result.spawnError };
    if (result.code === 0) return { state: "unknown", detail: "the server let this connection in without any authentication" };
    return parseAuthMethods(result.stderr);
  }

  /** 还收密码登录时不试；问不出照试 */
  async relayTest(computerId: string, relay: CloudRelay): Promise<CloudRelayTestResult> {
    const checked = await this.relayCheck(computerId, relay);
    if (checked.outcome !== "match") return checked;
    const saved = await this.deps.saveRelay(computerId, relay);
    if (!saved.ok) return { outcome: "save-failed", detail: `${saved.failure}: ${saved.detail}` };
    await this.forgetDraft(computerId);
    return { outcome: "match", settings: saved.settings, route: saved.route };
  }

  /** 对上了也不存 */
  async relayCheck(computerId: string, relay: CloudRelay): Promise<{ outcome: "match" } | Exclude<CloudRelayTestResult, { outcome: "match" }>> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) return { outcome: "failed", detail: `no linked computer with id ${computerId}` };
    const auth = await this.authMethods(computerId);
    if (auth.state === "on") return { outcome: "password-on", detail: `this linked computer still accepts: ${auth.methods.join(", ")}` };
    const own = await this.deps.fingerprints(computerId);
    if (own.length === 0) return { outcome: "no-fingerprints", detail: "could not read this linked computer's own host fingerprints" };
    const offered = await this.deps.offered(`${relay.host}:${String(relay.port)}`);
    if (!offered.ok) {
      const reason = offered.reason;
      return { outcome: reason === "refused" || reason === "timeout" || reason === "not-found" ? reason : "failed", detail: offered.detail };
    }
    if (!own.some((key) => key.fingerprint === offered.fingerprint)) {
      return {
        outcome: "mismatch",
        detail: [`host key at ${relay.host}:${String(relay.port)}: ${offered.fingerprint} (${offered.type})`, ...own.map((key) => `host key of this linked computer: ${key.fingerprint} (${key.type})`)].join("\n"),
      };
    }
    return { outcome: "match" };
  }

  /** 问不出来也不装：端口一开就对着整个互联网，看不清就不替人开 */
  async tunnelInstall(computerId: string, relay: CloudRelay, relaySshPort: number): Promise<RelayTunnelInstallResult> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) return { ok: false, failure: "not-found", detail: `no linked computer with id ${computerId}` };
    const auth = await this.authMethods(computerId);
    if (auth.state === "on") return { ok: false, failure: "password-on", detail: `this linked computer still accepts: ${auth.methods.join(", ")}` };
    if (auth.state === "unknown") return { ok: false, failure: "password-unknown", detail: auth.detail };
    return this.deps.installTunnel(computerId, { relay, relaySshPort, sshdPort: sshdPortOfAddress(computer.ssh) });
  }

  async relaySaved(computerId: string): Promise<void> {
    await this.forgetDraft(computerId);
  }

  async drafts(): Promise<CloudRelayDrafts> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.deps.draftsPath, "utf8"));
    } catch {
      return {};
    }
    const entries: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "drafts") : null;
    const out: CloudRelayDrafts = {};
    if (typeof entries !== "object" || entries === null) return out;
    for (const [id, draft] of Object.entries(entries)) {
      if (/^[A-Za-z0-9_-]{1,64}$/.test(id) && isCloudRelayDraft(draft)) out[id] = copyCloudRelayDraft(draft);
    }
    return out;
  }

  saveDraft(computerId: string, draft: CloudRelayDraft): Promise<CloudRelayDrafts> {
    return this.mutate((drafts) => ({ ...drafts, [computerId]: copyCloudRelayDraft(draft) }));
  }

  private async forgetDraft(computerId: string): Promise<void> {
    await this.mutate((drafts) => Object.fromEntries(Object.entries(drafts).filter(([id]) => id !== computerId)));
  }

  private mutate(change: (drafts: CloudRelayDrafts) => CloudRelayDrafts): Promise<CloudRelayDrafts> {
    const task = this.writing.then(async () => {
      const next = change(await this.drafts());
      await writeJsonAtomic(this.deps.draftsPath, { drafts: next });
      return next;
    });
    this.writing = task.catch(() => undefined);
    return task;
  }
}

function sshdPortOfAddress(ssh: string): number {
  const parsed = parseSshAddress(ssh);
  return (parsed.ok ? parsed.address.port : null) ?? 22;
}

export interface RelayLineRemoval<T extends { ok: boolean }> {
  lines: (computerId: string) => Promise<readonly CloudRoute[]>;
  remove: (computerId: string, address: string) => Promise<T>;
  removeTunnel: (computerId: string, relay: { host: string; port: number }) => Promise<RelayTunnelRemoveResult>;
}

/** 删转发没成、那边的助手旧不认，都不影响删线路的结果 */
export async function removeLineAndTunnel<T extends { ok: boolean }>(deps: RelayLineRemoval<T>, computerId: string, address: string): Promise<T> {
  const before = await deps.lines(computerId).catch((): readonly CloudRoute[] => []);
  const removed = await deps.remove(computerId, address);
  if (!removed.ok) return removed;
  const line = before.find((each) => each.kind === "relay" && sameLine(each.address, address));
  if (line !== undefined && line.kind === "relay") await deps.removeTunnel(computerId, { host: line.relay.host, port: line.relay.port }).catch(() => null);
  return removed;
}
