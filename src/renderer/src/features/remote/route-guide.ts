/**
 * 拼进命令的只有校验过的东西：中转站的地址 / 账号 / 端口（shared 的白名单），互联电脑与同事用的地址再收窄到
 * ASCII 字母数字与少数符号（同 setup-guide.ts 的口径）。校验不过就不出命令（回 null），不靠转义兜底。
 */
import {
  isRelayAccount,
  isRelayHost,
  parseSshAddress,
  sameSshAddress,
  type CloudComputer,
  type CloudOs,
  type CloudProbe,
  type CloudRelay,
  type CloudRelayDraft,
  type CloudRoute,
  type CloudRouteKind,
} from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import type { CloudViewer } from "./cloud-view.ts";

type RouteMessages = Messages["cloud"]["route"];

function ipv4Of(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => n <= 255) ? numbers : null;
}

function hostOf(ssh: string): string | null {
  const parsed = parseSshAddress(ssh);
  return parsed.ok ? parsed.address.host : null;
}

export function isPrivateAddress(ssh: string): boolean {
  const host = hostOf(ssh);
  if (host === null) return false;
  const lower = host.toLowerCase();
  if (lower.endsWith(".local") || lower.endsWith(".lan")) return true;
  const ip = ipv4Of(host);
  if (ip === null) return false;
  const [a = 0, b = 0] = ip;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function looksTailscale(ssh: string): boolean {
  const host = hostOf(ssh);
  if (host === null) return false;
  if (host.toLowerCase().endsWith(".ts.net")) return true;
  const ip = ipv4Of(host);
  return ip !== null && ip[0] === 100 && (ip[1] ?? 0) >= 64 && (ip[1] ?? 0) <= 127;
}

/** 连上了（有 python3）用这次读到的，否则本机记着的那份；null = 还没定或从没读到过 */
export function routeOf(computer: Pick<CloudComputer, "roster">, probe: CloudProbe | undefined): CloudRoute | null {
  if (probe !== undefined && probe.reachable && probe.python3) return probe.route ?? null;
  return computer.roster?.route ?? null;
}

type RouteRow = { kind: "set"; route: CloudRouteKind; link: "team" | "mine" } | { kind: "unset"; pick: boolean };

export function routeRowOf(route: CloudRoute | null, viewer: CloudViewer): RouteRow {
  if (route !== null) return { kind: "set", route: route.kind, link: viewer === "manager" ? "team" : "mine" };
  return { kind: "unset", pick: viewer === "manager" };
}

export function inviteAddressOf(ownSsh: string, route: CloudRoute | null): string {
  return route === null ? ownSsh : route.address;
}

export function inviteOtherLinesOf(lines: readonly CloudRoute[] | undefined, first: string): { kind: CloudRoute["kind"]; ssh: string }[] {
  return (lines ?? []).filter((line) => !sameSshAddress(line.address, first)).map((line) => ({ kind: line.kind, ssh: line.address }));
}

/** pick = false：可以邀请的成员只能请管理员先定 */
export type InviteRouteNote = { kind: "tailscale" } | { kind: "relay" } | { kind: "private"; address: string; pick: boolean } | null;

export function inviteRouteNoteOf(route: CloudRoute | null, address: string, viewer: CloudViewer): InviteRouteNote {
  if (route !== null) return route.kind === "direct" ? null : { kind: route.kind };
  return isPrivateAddress(address) ? { kind: "private", address, pick: viewer === "manager" } : null;
}

/** 没存过就都收着；looks = 没存过、自己的地址又像 Tailscale */
export function managerRowsOf(route: CloudRoute | null, ownSsh: string): { open: CloudRouteKind | null; looks: CloudRouteKind | null } {
  if (route !== null) return { open: route.kind, looks: null };
  return { open: null, looks: looksTailscale(ownSsh) ? "tailscale" : null };
}

type GuideMode = "manager" | "member" | "offline";

export function guideModeOf(viewer: CloudViewer, connected: boolean): GuideMode {
  if (!connected) return "offline";
  return viewer;
}

export function memberStatementOf(m: RouteMessages, kind: CloudRouteKind, computer: string): string {
  if (kind === "relay") return m.memberRelay(computer);
  if (kind === "tailscale") return m.memberTailscale(computer);
  return m.memberDirect(computer);
}

/** Tailscale 后面接着前 3 步：人已经在添加这一屏了；没写线路是 null */
export function joinRouteSentenceOf(m: RouteMessages, kind: CloudRouteKind | undefined, computer: string): string | null {
  if (kind === undefined) return null;
  if (kind === "relay") return m.joinRelay(computer);
  if (kind === "tailscale") return m.joinTailscale(computer);
  return m.joinDirect(computer);
}

interface RelayFields {
  /** 地址、端口、账号都合格才有 */
  relay: CloudRelay | null;
  /** 空着是 22；填了不合格是 null（常驻转发的命令不出） */
  sshPort: number | null;
  /** 空着的不算 */
  bad: { host: boolean; port: boolean; account: boolean; sshPort: boolean };
}

function portOf(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[0-9]{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

export const RELAY_FIELDS = ["host", "port", "account", "sshPort"] as const satisfies readonly (keyof CloudRelayDraft)[];

export function relayAskTitle(m: RouteMessages): string {
  return m.relayStep.ask(RELAY_FIELDS.length);
}

export function relayFieldsOf(draft: CloudRelayDraft): RelayFields {
  const host = draft.host.trim();
  const account = draft.account.trim();
  const port = portOf(draft.port);
  const sshPortText = (draft.sshPort ?? "").trim();
  const sshPort = sshPortText === "" ? 22 : portOf(sshPortText);
  const bad = {
    host: host !== "" && !isRelayHost(host),
    port: draft.port.trim() !== "" && port === null,
    account: account !== "" && !isRelayAccount(account),
    sshPort: sshPort === null,
  };
  return { relay: isRelayHost(host) && port !== null && isRelayAccount(account) ? { host, port, account } : null, sshPort, bad };
}

export function sshdPortOf(ownSsh: string): number {
  const parsed = parseSshAddress(ownSsh);
  return (parsed.ok ? parsed.address.port : null) ?? 22;
}

const COMMAND_HOST = /^[A-Za-z0-9._-]+$/;
const COMMAND_USER = /^[A-Za-z0-9._-]+$/;

function commandAddress(ssh: string): { user: string | null; host: string; port: number | null } | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  const { user, host, port } = parsed.address;
  if (!COMMAND_HOST.test(host) || host.startsWith("-") || (user !== null && !COMMAND_USER.test(user))) return null;
  return { user, host, port };
}

export function tailscalePingCommand(address: string): string | null {
  const parsed = commandAddress(address);
  return parsed === null ? null : `tailscale ping ${parsed.host}`;
}

export function tailscaleStepsText(m: RouteMessages, computer: string, address: string): string {
  const ping = tailscalePingCommand(address);
  const steps = [m.tsSteps.install, m.tsSteps.accept, ping === null ? m.tsSteps.ping : `${m.tsSteps.ping}${m.tsStepCommandJoin}${ping}`, m.tsSteps.paste];
  return [m.memberTailscale(computer), ...steps.map((step, index) => `${String(index + 1)}. ${step}`)].join("\n");
}

const DROP_IN = "/etc/ssh/sshd_config.d/00-orbita-no-password.conf";

/** drop-in 要排在最前：sshd 取第一次出现的值 */
export function passwordOffCommands(): { write: string; reload: string } {
  return {
    write: `printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' | sudo tee ${DROP_IN} >/dev/null`,
    reload: "sudo sshd -t && { sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd; }",
  };
}

/** 只问不登录 */
export function authCheckCommand(ownSsh: string): string | null {
  const parsed = commandAddress(ownSsh);
  if (parsed === null) return null;
  const target = parsed.user === null ? parsed.host : `${parsed.user}@${parsed.host}`;
  const port = parsed.port === null ? "" : ` -p ${String(parsed.port)}`;
  return `ssh${port} -o PreferredAuthentications=none -o BatchMode=yes -o ControlPath=none ${target}`;
}

const RELAY_KEY = "~/.ssh/orbita_relay";

/** 单独的文件；已经有了就不动 */
export function relayKeyCommand(): string {
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && { test -e ${RELAY_KEY} || ssh-keygen -q -t ed25519 -N '' -C orbita-relay -f ${RELAY_KEY}; } && cat ${RELAY_KEY}.pub`;
}

function isPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** relaySshPort：中转站自己的 ssh 端口；sshdPort：这台互联电脑的 sshd 端口 */
function tunnelArgs(relay: CloudRelay, relaySshPort: number, sshdPort: number, key: string): string | null {
  if (!isRelayHost(relay.host) || !isRelayAccount(relay.account) || !isPort(relay.port) || !isPort(relaySshPort) || !isPort(sshdPort)) return null;
  return [
    `-N -R 0.0.0.0:${String(relay.port)}:localhost:${String(sshdPort)}`,
    `-i ${key} -o IdentitiesOnly=yes`,
    "-o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3",
    "-o StrictHostKeyChecking=accept-new",
    ...(relaySshPort === 22 ? [] : [`-p ${String(relaySshPort)}`]),
    `${relay.account}@${relay.host}`,
  ].join(" ");
}

export function relayTunnelCommand(relay: CloudRelay, relaySshPort: number, sshdPort: number): string | null {
  const args = tunnelArgs(relay, relaySshPort, sshdPort, RELAY_KEY);
  return args === null ? null : `ssh ${args}`;
}

/** 别的系统只有那一行，自动启动要人自己设 */
export function relayTunnelFull(relay: CloudRelay, relaySshPort: number, sshdPort: number, os: CloudOs): string | null {
  const core = relayTunnelCommand(relay, relaySshPort, sshdPort);
  const unitArgs = tunnelArgs(relay, relaySshPort, sshdPort, "%h/.ssh/orbita_relay");
  if (core === null || unitArgs === null) return null;
  if (os !== "linux") return core;
  const unit = [
    "[Unit]",
    "Description=Orbita relay forward",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=/usr/bin/ssh ${unitArgs}`,
    "Restart=always",
    "RestartSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n");
  return [
    "mkdir -p ~/.config/systemd/user",
    `cat > ~/.config/systemd/user/orbita-relay.service <<'EOF'\n${unit}\nEOF`,
    "systemctl --user daemon-reload",
    "systemctl --user enable --now orbita-relay.service",
    "loginctl enable-linger",
  ].join("\n");
}

/** 账号没填好用占位 */
function relaySshdSnippet(account: string): string {
  return [
    `Match User ${account}`,
    "    AllowTcpForwarding remote",
    "    GatewayPorts yes",
    "    PermitTTY no",
    "    X11Forwarding no",
    "    AllowAgentForwarding no",
    "    ForceCommand /bin/false",
  ].join("\n");
}

function relayKeyOptions(port: string): string {
  return `restrict,port-forwarding,permitlisten="${port}"`;
}

/** 合格的照填，其余用占位 */
export function relayOwnerMessage(m: RouteMessages, draft: CloudRelayDraft): string {
  const host = draft.host.trim();
  const account = draft.account.trim();
  const portNumber = portOf(draft.port);
  const port = portNumber === null ? m.ownerPortPlaceholder : String(portNumber);
  const shownAccount = isRelayAccount(account) ? account : m.ownerAccountPlaceholder;
  return m.ownerMessage(isRelayHost(host) ? host : null, port, shownAccount, relaySshdSnippet(shownAccount), `${relayKeyOptions(port)} ${m.ownerKeyPlaceholder}`);
}
