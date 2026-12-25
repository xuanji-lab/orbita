import { isCanonicalPublicKey, isCloudComputerId, isCloudRelay, isRelayAccount, isRelayHost, isRelayPort, type CloudRelay } from "./remote-setup.ts";

/** unavailable：那边的助手旧，不认这几个命令 */
export type RelayOpFailure = "unavailable" | "offline" | "no-name" | "not-manager" | "not-found" | "invalid" | "failed";

/** conflict：只有 .pub 没有私钥，生成会盖掉它，所以不做 */
export type RelayKeyResult = { ok: true; publicKey: string; created: boolean } | { ok: false; failure: RelayOpFailure | "conflict"; detail: string };

/** relaySshPort：中转站自己的 ssh 端口；sshdPort：这台互联电脑的 sshd 端口 */
export interface RelayTunnelTarget {
  relay: CloudRelay;
  relaySshPort: number;
  sshdPort: number;
}

export type RelayUnsupportedReason = "not-linux" | "no-systemd" | "no-user-manager" | "no-ssh";

/** target = null：服务文件不是 Orbita 写的样子，读不出指向哪里；atBoot = loginctl linger，null 是看不出 */
export type RelayTunnelReport =
  | { state: "absent" }
  | { state: "running"; target: RelayTunnelTarget | null; atBoot: boolean | null }
  | { state: "not-connected"; target: RelayTunnelTarget | null; atBoot: boolean | null; detail: string }
  | { state: "unsupported"; reason: RelayUnsupportedReason; detail: string };

export interface RelayTunnelInstallArgs {
  computerId: string;
  relay: CloudRelay;
  relaySshPort: number;
}

/** password-unknown 也不装：端口一开就对着整个互联网，看不清就不替人开 */
export type RelayTunnelInstallResult =
  | { ok: true; changed: boolean; tunnel: Exclude<RelayTunnelReport, { state: "absent" }> }
  | { ok: false; failure: RelayOpFailure | "password-on" | "password-unknown" | "no-key"; detail: string };

export type RelayTunnelStatusResult = { ok: true; tunnel: RelayTunnelReport } | { ok: false; failure: RelayOpFailure; detail: string };

/** 不给 relay：装着的那个不管指向哪里都删 */
export interface RelayTunnelRemoveArgs {
  computerId: string;
  relay?: { host: string; port: number };
}

export type RelayTunnelRemoveResult = { ok: true; removed: boolean; tunnel: RelayTunnelReport } | { ok: false; failure: RelayOpFailure; detail: string };

export function isRelayTunnelInstallArgs(value: unknown): value is RelayTunnelInstallArgs {
  if (typeof value !== "object" || value === null) return false;
  return isCloudComputerId(Reflect.get(value, "computerId")) && isCloudRelay(Reflect.get(value, "relay")) && isRelayPort(Reflect.get(value, "relaySshPort"));
}

function isRelayEndpoint(value: unknown): value is { host: string; port: number } {
  if (typeof value !== "object" || value === null) return false;
  return isRelayHost(Reflect.get(value, "host")) && isRelayPort(Reflect.get(value, "port"));
}

export function isRelayTunnelRemoveArgs(value: unknown): value is RelayTunnelRemoveArgs {
  if (typeof value !== "object" || value === null) return false;
  const relay: unknown = Reflect.get(value, "relay");
  return isCloudComputerId(Reflect.get(value, "computerId")) && (relay === undefined || isRelayEndpoint(relay));
}

const UNSUPPORTED: readonly RelayUnsupportedReason[] = ["not-linux", "no-systemd", "no-user-manager", "no-ssh"];

const DETAIL_MAX = 300;

function detailOf(value: unknown): string {
  return typeof value === "string" ? value.slice(0, DETAIL_MAX) : "";
}

function parseTarget(value: unknown): RelayTunnelTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const relay: unknown = Reflect.get(value, "relay");
  const relaySshPort: unknown = Reflect.get(value, "relaySshPort");
  const sshdPort: unknown = Reflect.get(value, "sshdPort");
  if (!isCloudRelay(relay) || !isRelayPort(relaySshPort) || !isRelayPort(sshdPort)) return null;
  return { relay: { host: relay.host, port: relay.port, account: relay.account }, relaySshPort, sshdPort };
}

function parseAtBoot(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function parseRelayTunnelReport(value: unknown): RelayTunnelReport | null {
  if (typeof value !== "object" || value === null) return null;
  const state: unknown = Reflect.get(value, "state");
  if (state === "absent") return { state };
  if (state === "running") return { state, target: parseTarget(Reflect.get(value, "target")), atBoot: parseAtBoot(Reflect.get(value, "atBoot")) };
  if (state === "not-connected") {
    return { state, target: parseTarget(Reflect.get(value, "target")), atBoot: parseAtBoot(Reflect.get(value, "atBoot")), detail: detailOf(Reflect.get(value, "detail")) };
  }
  if (state === "unsupported") {
    const reason: unknown = Reflect.get(value, "reason");
    const known = UNSUPPORTED.find((each) => each === reason);
    return known === undefined ? null : { state, reason: known, detail: detailOf(Reflect.get(value, "detail")) };
  }
  return null;
}

export function parseRelayPublicKey(value: unknown): string | null {
  return isCanonicalPublicKey(value) ? value : null;
}

export function sameRelayTarget(a: RelayTunnelTarget, b: RelayTunnelTarget): boolean {
  return a.relay.host === b.relay.host && a.relay.port === b.relay.port && a.relay.account === b.relay.account && a.relaySshPort === b.relaySshPort && a.sshdPort === b.sshdPort;
}


/** key：给人复制的用 ~，服务文件里要写 %h */
export function relayTunnelArgs(relay: CloudRelay, relaySshPort: number, sshdPort: number, key: string): string | null {
  if (!isRelayHost(relay.host) || !isRelayAccount(relay.account) || !isRelayPort(relay.port) || !isRelayPort(relaySshPort) || !isRelayPort(sshdPort)) return null;
  return [
    `-N -R 0.0.0.0:${String(relay.port)}:localhost:${String(sshdPort)}`,
    `-i ${key} -o IdentitiesOnly=yes`,
    "-o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3",
    "-o StrictHostKeyChecking=accept-new",
    ...(relaySshPort === 22 ? [] : [`-p ${String(relaySshPort)}`]),
    `${relay.account}@${relay.host}`,
  ].join(" ");
}

/** 给人复制的命令与助手写的是同一份字节：手装过的那个才认得成同一个服务 */
export function relayTunnelUnit(target: RelayTunnelTarget): string | null {
  const args = relayTunnelArgs(target.relay, target.relaySshPort, target.sshdPort, "%h/.ssh/orbita_relay");
  if (args === null) return null;
  return [
    "[Unit]",
    "Description=Orbita relay forward",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=/usr/bin/ssh ${args}`,
    "Restart=always",
    "RestartSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n");
}
