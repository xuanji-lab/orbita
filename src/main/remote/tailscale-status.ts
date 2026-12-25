/**
 * 只读本机 `tailscale status --json`，看到某台 Tailscale 机器走的是直连还是 Tailscale 的中转。不改任何设置、不连谁，输出不出本机。
 * 读不出（没装、没登录、没跑、找不到这台、输出看不懂）一律 unknown，不报错。
 *
 * 字段口径照 Tailscale 源码（ipn/ipnstate、wgengine/magicsock 的 populatePeerStatus、cmd/tailscale/cli/status.go）：
 * Relay 恒是对方的 DERP 区域，直连时也有值；CurAddr / PeerRelay 只在最近往它发过包时才填；
 * 命令行自己的判法是 Active 时：Relay 非空且另两个都空 = 走 DERP，CurAddr 非空 = 直连，PeerRelay 非空 = 经另一台机器转。
 */
import { LINE_TAILSCALE_TIMEOUT_MS, canonicalHost, type TailscalePath } from "../../shared/remote-line.ts";
import type { LocalRunResult, LocalRunner } from "./local-run.ts";

const UNKNOWN: TailscalePath = { path: "unknown" };

/** 先 PATH，再各平台的常见安装位置（从 Finder / 开始菜单起的应用 PATH 很短） */
export function tailscaleCandidates(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): string[] {
  if (platform === "darwin") {
    return ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"];
  }
  if (platform === "win32") {
    const roots = [env["ProgramFiles"], env["ProgramW6432"], "C:\\Program Files"].filter((root): root is string => typeof root === "string" && root !== "");
    return ["tailscale", ...[...new Set(roots)].map((root) => `${root.replace(/\\+$/, "")}\\Tailscale\\tailscale.exe`)];
  }
  return ["tailscale", "/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function matchesPeer(peer: object, wanted: string): boolean {
  const ips: unknown = Reflect.get(peer, "TailscaleIPs");
  if (Array.isArray(ips) && ips.some((ip) => typeof ip === "string" && canonicalHost(ip) === wanted)) return true;
  const dns = text(Reflect.get(peer, "DNSName"));
  return dns !== "" && canonicalHost(dns) === wanted;
}

/** 纯函数：status 是 JSON.parse 过的整份输出，host 是 ssh 地址里的主机（IP 或 .ts.net 名字） */
export function tailscalePathFromStatus(status: unknown, host: string): TailscalePath {
  if (typeof status !== "object" || status === null) return UNKNOWN;
  const backend: unknown = Reflect.get(status, "BackendState");
  if (backend !== undefined && backend !== "Running") return UNKNOWN;
  const peers: unknown = Reflect.get(status, "Peer");
  if (typeof peers !== "object" || peers === null) return UNKNOWN;
  const wanted = canonicalHost(host);
  const peer = Object.values(peers).find((candidate): candidate is object => typeof candidate === "object" && candidate !== null && matchesPeer(candidate, wanted));
  if (peer === undefined) return UNKNOWN;
  if (Reflect.get(peer, "Active") !== true) return UNKNOWN;
  const curAddr = text(Reflect.get(peer, "CurAddr"));
  const peerRelay = text(Reflect.get(peer, "PeerRelay"));
  const relay = text(Reflect.get(peer, "Relay"));
  if (curAddr !== "") return { path: "direct" };
  if (peerRelay !== "") return { path: "relayed", via: "peer-relay", region: null };
  return { path: "relayed", via: "derp", region: /^[A-Za-z0-9-]{1,32}$/.test(relay) ? relay : null };
}

export interface TailscaleReadOptions {
  run: LocalRunner;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  now?: () => number;
}

/** 一个候选没跑起来（没有这个文件）才试下一个；跑起来了就以它的输出为准 */
export async function readTailscalePath(host: string, options: TailscaleReadOptions): Promise<TailscalePath> {
  const now = options.now ?? (() => Date.now());
  const deadline = now() + (options.timeoutMs ?? LINE_TAILSCALE_TIMEOUT_MS);
  for (const file of tailscaleCandidates(options.platform ?? process.platform, options.env ?? process.env)) {
    const left = deadline - now();
    if (left <= 0) return UNKNOWN;
    let result: LocalRunResult;
    try {
      result = await options.run(file, ["status", "--json"], left);
    } catch {
      continue;
    }
    if (result.spawnError !== null) continue;
    if (result.timedOut) return UNKNOWN;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return UNKNOWN;
    }
    return tailscalePathFromStatus(parsed, host);
  }
  return UNKNOWN;
}
