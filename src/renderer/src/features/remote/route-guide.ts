/**
 * 线路的纯逻辑（React 无关，配测试）：卡上「线路」一行、邀请里那一句、添加第 1 步连不上时那一句该说什么；
 * 线路页上给人复制的每一条命令与那段要问中转站主人的话。
 *
 * 拼进命令的只有校验过的东西：中转站的地址 / 账号 / 端口（shared 的白名单），互联电脑与同事用的地址再收窄到
 * ASCII 字母数字与少数符号（同 setup-guide.ts 的口径）。校验不过就不出命令（回 null），不靠转义兜底。
 */
import {
  isRelayAccount,
  isRelayHost,
  parseSshAddress,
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

// ———————————— 地址看起来是什么 ————————————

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

/** 内网地址：字面的 10/8、172.16/12、192.168/16、169.254/16、127/8，或以 .local / .lan 结尾的名字 */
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

/** 看起来是 Tailscale 给的地址：100.64.0.0/10 里的 IPv4，或以 .ts.net 结尾的名字 */
export function looksTailscale(ssh: string): boolean {
  const host = hostOf(ssh);
  if (host === null) return false;
  if (host.toLowerCase().endsWith(".ts.net")) return true;
  const ip = ipv4Of(host);
  return ip !== null && ip[0] === 100 && (ip[1] ?? 0) >= 64 && (ip[1] ?? 0) <= 127;
}

// ———————————— 线路此刻是什么、谁看到什么 ————————————

/** 卡上用哪份线路：连上了（有 python3）用这次读到的；否则本机记着的那份。null = 还没定（或从没读到过） */
export function routeOf(computer: Pick<CloudComputer, "roster">, probe: CloudProbe | undefined): CloudRoute | null {
  if (probe !== undefined && probe.reachable && probe.python3) return probe.route ?? null;
  return computer.roster?.route ?? null;
}

/** 状态那一块里「线路」一行：定了写名字 + 链接（管理员「同事怎么连」、成员「我这边要做什么」）；没定：管理员能选、成员只说没定 */
type RouteRow = { kind: "set"; route: CloudRouteKind; link: "team" | "mine" } | { kind: "unset"; pick: boolean };

export function routeRowOf(route: CloudRoute | null, viewer: CloudViewer): RouteRow {
  if (route !== null) return { kind: "set", route: route.kind, link: viewer === "manager" ? "team" : "mine" };
  return { kind: "unset", pick: viewer === "manager" };
}

/** 邀请里写的地址：定了线路写同事用的那个，没定写我自己的 */
export function inviteAddressOf(ownSsh: string, route: CloudRoute | null): string {
  return route === null ? ownSsh : route.address;
}

/**
 * 邀请正文下面那一句：Tailscale / 中转站各一句；直接连什么都不说；没定而邀请里的地址是内网地址：提醒一句，
 * 管理员给「选一条线路」，可以邀请的成员请管理员先定（pick = false）
 */
export type InviteRouteNote = { kind: "tailscale" } | { kind: "relay" } | { kind: "private"; address: string; pick: boolean } | null;

export function inviteRouteNoteOf(route: CloudRoute | null, address: string, viewer: CloudViewer): InviteRouteNote {
  if (route !== null) return route.kind === "direct" ? null : { kind: route.kind };
  return isPrivateAddress(address) ? { kind: "private", address, pick: viewer === "manager" } : null;
}

/** 管理员页上展开的是哪一行：存下的那条；没存过就都收着。looks = 没存过、自己的地址又像 Tailscale：那一行带一句「地址看起来是这条」 */
export function managerRowsOf(route: CloudRoute | null, ownSsh: string): { open: CloudRouteKind | null; looks: CloudRouteKind | null } {
  if (route !== null) return { open: route.kind, looks: null };
  return { open: null, looks: looksTailscale(ownSsh) ? "tailscale" : null };
}

/** 线路页是哪一种：管理员（能改）、成员（只有自己那几步）、连不上（本机记着的那份，只读） */
type GuideMode = "manager" | "member" | "offline";

export function guideModeOf(viewer: CloudViewer, connected: boolean): GuideMode {
  if (!connected) return "offline";
  return viewer;
}

/** 成员页（与添加第 1 步连不上时）开头那一句 */
export function memberStatementOf(m: RouteMessages, kind: CloudRouteKind, computer: string): string {
  if (kind === "relay") return m.memberRelay(computer);
  if (kind === "tailscale") return m.memberTailscale(computer);
  return m.memberDirect(computer);
}

/** 添加第 1 步连不上、邀请里写着线路时补的那一句（Tailscale 后面接着前 3 步：人已经在添加这一屏了）；没写线路：null，照旧 */
export function joinRouteSentenceOf(m: RouteMessages, kind: CloudRouteKind | undefined, computer: string): string | null {
  if (kind === undefined) return null;
  if (kind === "relay") return m.joinRelay(computer);
  if (kind === "tailscale") return m.joinTailscale(computer);
  return m.joinDirect(computer);
}

// ———————————— 中转站那几格 ————————————

interface RelayFields {
  /** 地址、给我们开的端口、账号都合格才有（试一次用它） */
  relay: CloudRelay | null;
  /** 中转站自己的 ssh 端口：空着是 22；填了不合格是 null（常驻转发的命令不出） */
  sshPort: number | null;
  /** 填了、但不合格的那几格（空着的不算） */
  bad: { host: boolean; port: boolean; account: boolean; sshPort: boolean };
}

function portOf(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[0-9]{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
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

/** 这台互联电脑的 sshd 端口：我自己的地址里写了端口就是它，否则 22 */
export function sshdPortOf(ownSsh: string): number {
  const parsed = parseSshAddress(ownSsh);
  return (parsed.ok ? parsed.address.port : null) ?? 22;
}

// ———————————— 给人复制的命令 ————————————

const COMMAND_HOST = /^[A-Za-z0-9._-]+$/;
const COMMAND_USER = /^[A-Za-z0-9._-]+$/;

/** 地址能不能原样拼进命令：过 parseSshAddress，再收窄到 ASCII 字母数字与 . _ -（不收 IPv6 字面量） */
function commandAddress(ssh: string): { user: string | null; host: string; port: number | null } | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  const { user, host, port } = parsed.address;
  if (!COMMAND_HOST.test(host) || host.startsWith("-") || (user !== null && !COMMAND_USER.test(user))) return null;
  return { user, host, port };
}

/** 同事检查 Tailscale 通不通：tailscale ping <同事用的地址里的主机> */
export function tailscalePingCommand(address: string): string | null {
  const parsed = commandAddress(address);
  return parsed === null ? null : `tailscale ping ${parsed.host}`;
}

/** 同事要做的 4 步（复制出去的那段话）：第 3 步带着检查的命令 */
export function tailscaleStepsText(m: RouteMessages, computer: string, address: string): string {
  const ping = tailscalePingCommand(address);
  const steps = [m.tsSteps.install, m.tsSteps.accept, ping === null ? m.tsSteps.ping : `${m.tsSteps.ping}${m.tsStepCommandJoin}${ping}`, m.tsSteps.paste];
  return [m.memberTailscale(computer), ...steps.map((step, index) => `${String(index + 1)}. ${step}`)].join("\n");
}

const DROP_IN = "/etc/ssh/sshd_config.d/00-orbita-no-password.conf";

/** 关掉密码登录（在互联电脑上，要管理员权限）：一个排在最前的 drop-in（sshd 取第一次出现的值），然后检查配置、重载 */
export function passwordOffCommands(): { write: string; reload: string } {
  return {
    write: `printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' | sudo tee ${DROP_IN} >/dev/null`,
    reload: "sudo sshd -t && { sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd; }",
  };
}

/** 自己查一次密码登录关了没有（在这台电脑上）：只问不登录 */
export function authCheckCommand(ownSsh: string): string | null {
  const parsed = commandAddress(ownSsh);
  if (parsed === null) return null;
  const target = parsed.user === null ? parsed.host : `${parsed.user}@${parsed.host}`;
  const port = parsed.port === null ? "" : ` -p ${String(parsed.port)}`;
  return `ssh${port} -o PreferredAuthentications=none -o BatchMode=yes -o ControlPath=none ${target}`;
}

const RELAY_KEY = "~/.ssh/orbita_relay";

/** 在互联电脑上生成一把只给转发用的钥匙（单独的文件；已经有了就不动），打印公钥 */
export function relayKeyCommand(): string {
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && { test -e ${RELAY_KEY} || ssh-keygen -q -t ed25519 -N '' -C orbita-relay -f ${RELAY_KEY}; } && cat ${RELAY_KEY}.pub`;
}

function isPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** relaySshPort：中转站自己的 ssh 端口，不是 22 才写 -p；sshdPort：这台互联电脑的 sshd 端口 */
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

/** 常驻转发的核心那一行（页面上显示它） */
export function relayTunnelCommand(relay: CloudRelay, relaySshPort: number, sshdPort: number): string | null {
  const args = tunnelArgs(relay, relaySshPort, sshdPort, RELAY_KEY);
  return args === null ? null : `ssh ${args}`;
}

/**
 * 复制出去的完整版：Linux 上是一个 systemd 用户服务（断了 10 秒后重连、开机自己起），启用它，再让它在没人登录时也跑；
 * 别的系统只有那一行（自动启动要人自己设）
 */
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

/** 要问中转站主人的话里那段 sshd_config（账号没填好用占位） */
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

/** authorized_keys 里那一行的选项：只许转发，只许监听这个端口 */
function relayKeyOptions(port: string): string {
  return `restrict,port-forwarding,permitlisten="${port}"`;
}

/** 要问中转站主人的话（界面的语言）：地址、端口、账号里合格的照填，其余用占位 */
export function relayOwnerMessage(m: RouteMessages, draft: CloudRelayDraft): string {
  const host = draft.host.trim();
  const account = draft.account.trim();
  const portNumber = portOf(draft.port);
  const port = portNumber === null ? m.ownerPortPlaceholder : String(portNumber);
  const shownAccount = isRelayAccount(account) ? account : m.ownerAccountPlaceholder;
  return m.ownerMessage(isRelayHost(host) ? host : null, port, shownAccount, relaySshdSnippet(shownAccount), `${relayKeyOptions(port)} ${m.ownerKeyPlaceholder}`);
}
