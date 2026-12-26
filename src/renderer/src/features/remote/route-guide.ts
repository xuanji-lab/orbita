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
import { relayTunnelArgs, relayTunnelUnit } from "../../../../shared/remote-relay.ts";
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
  bad: { host: boolean; port: boolean; account: boolean; sshPort: boolean; login: boolean };
  /** 端口是个数、但转发用不了它 */
  portRefused: RelayPortRefusal | null;
}

const LOGIN_ACCOUNT = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

/** 人自己在中转站上登录用的「账号@地址」；地址同中转站地址的白名单 */
export function parseRelayLogin(text: string): { account: string; host: string } | null {
  const trimmed = text.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  const account = trimmed.slice(0, at);
  const host = trimmed.slice(at + 1);
  return LOGIN_ACCOUNT.test(account) && isRelayHost(host) ? { account, host } : null;
}

/** 「账号@」后面那一截就是中转站的地址：后面几步都用它，不用再填一次 */
export function hostOfLogin(text: string): string {
  const trimmed = text.trim();
  const at = trimmed.lastIndexOf("@");
  return at < 0 ? "" : trimmed.slice(at + 1);
}

function portOf(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[0-9]{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

export type RelayPortRefusal = "own" | "low";

/** 转发账号不是 root，绑不了 1024 以下；和中转站自己的 ssh 端口相同就撞上它的 sshd */
export function relayPortRefusal(port: number, sshPort: number | null): RelayPortRefusal | null {
  if (sshPort !== null && port === sshPort) return "own";
  return port < 1024 ? "low" : null;
}

export function relayFieldsOf(draft: CloudRelayDraft): RelayFields {
  const host = draft.host.trim();
  const account = draft.account.trim();
  const port = portOf(draft.port);
  const sshPortText = (draft.sshPort ?? "").trim();
  const sshPort = sshPortText === "" ? 22 : portOf(sshPortText);
  const portRefused = port === null ? null : relayPortRefusal(port, sshPort);
  const bad = {
    host: host !== "" && !isRelayHost(host),
    port: (draft.port.trim() !== "" && port === null) || portRefused !== null,
    account: account !== "" && !isRelayAccount(account),
    sshPort: sshPort === null,
    login: (draft.login ?? "").trim() !== "" && parseRelayLogin(draft.login ?? "") === null,
  };
  return { relay: isRelayHost(host) && port !== null && portRefused === null && isRelayAccount(account) ? { host, port, account } : null, sshPort, bad, portRefused };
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

/** drop-in 要排在最前：sshd 取第一次出现的值 */
export const PASSWORD_OFF_PATH = "/etc/ssh/sshd_config.d/00-orbita-no-password.conf";

/**
 * 经中转站进来的连接，sshd 看到的来源是本机（转发连的是 localhost），所以只对本机来的连接关密码；
 * 局域网、Tailscale、直接连的照旧。Match 写在 Include 进来的文件里，到文件末尾就结束
 */
export const PASSWORD_OFF_FILE = ["Match Address 127.0.0.1,::1", "    PasswordAuthentication no", "    KbdInteractiveAuthentication no"].join("\n") + "\n";

/** 在互联电脑上跑：从本机问本机的 sshd，只问登录方式不登录，不读不写 ssh 配置与 known_hosts（同助手的 relay-auth） */
export function loopbackAuthCommand(sshdPort: number): string {
  return [
    "ssh -F /dev/null",
    "-o PreferredAuthentications=none -o BatchMode=yes",
    "-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o GlobalKnownHostsFile=/dev/null -o LogLevel=ERROR",
    `-p ${String(sshdPort)} localhost true`,
  ].join(" ");
}

const RELAY_KEY = "~/.ssh/orbita_relay";

/** 单独的文件；已经有了就不动 */
export function relayKeyCommand(): string {
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && { test -e ${RELAY_KEY} || ssh-keygen -q -t ed25519 -N '' -C orbita-relay -f ${RELAY_KEY}; } && cat ${RELAY_KEY}.pub`;
}

export function relayTunnelCommand(relay: CloudRelay, relaySshPort: number, sshdPort: number): string | null {
  const args = relayTunnelArgs(relay, relaySshPort, sshdPort, RELAY_KEY);
  return args === null ? null : `ssh ${args}`;
}

/** 别的系统只有那一行，自动启动要人自己设 */
export function relayTunnelFull(relay: CloudRelay, relaySshPort: number, sshdPort: number, os: CloudOs): string | null {
  const core = relayTunnelCommand(relay, relaySshPort, sshdPort);
  const unit = relayTunnelUnit({ relay, relaySshPort, sshdPort });
  if (core === null || unit === null) return null;
  if (os !== "linux") return core;
  return [
    "mkdir -p ~/.config/systemd/user",
    `cat > ~/.config/systemd/user/orbita-relay.service <<'EOF'\n${unit}\nEOF`,
    "systemctl --user daemon-reload",
    "systemctl --user enable --now orbita-relay.service",
    "loginctl enable-linger",
  ].join("\n");
}

export function relaySshdSnippet(account: string): string {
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

export function relayKeyOptions(port: string): string {
  return `restrict,port-forwarding,permitlisten="${port}"`;
}
