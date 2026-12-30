/**
 * 线路体检：一条 ssh 会话里来回十次，量出丢了几次、每次多少毫秒；Tailscale 地址再读一下本机 tailscale，看走的是直连还是它的中转。
 * 一台互联电脑可以有几条线路（本机记的地址、记下的 Tailscale 地址、中转站），每个人在自己的设备上量、自己选；
 * 结果只在本机内存里给界面读，不存、不发出去。句子由 renderer 按语言拼，这里只给枚举与数字。
 */
import {
  isCloudComputerId,
  isCloudRelay,
  isHostFingerprint,
  isProgressRunId,
  isSshTarget,
  parseCloudRoute,
  parseSshAddress,
  type CloudRelay,
  type CloudRoute,
  type CloudLineReport,
  type CloudUnreachable,
} from "./remote-setup.ts";

export const LINE_ECHO_COUNT = 10;
/** 中位数不超过它是好 */
export const LINE_GOOD_MS = 100;
/** 中位数不超过它还能用，超过就是慢 */
export const LINE_OK_MS = 200;
/** 一次来回等这么久没回来就算丢了 */
export const LINE_ECHO_TIMEOUT_MS = 2000;
/** 丢了这么多次及以上是很不稳 */
export const LINE_SEVERE_FAILURES = 3;
/** 会话要在这么久里准备好；十次来回最多再占 LINE_ECHO_COUNT × LINE_ECHO_TIMEOUT_MS，合起来不超过 LINE_CHECK_BUDGET_MS */
export const LINE_READY_TIMEOUT_MS = 10_000;
export const LINE_CHECK_BUDGET_MS = 30_000;
/** 本机 tailscale status 的总时限（几个候选位置合起来） */
export const LINE_TAILSCALE_TIMEOUT_MS = 3000;

/** relay = Orbita 的中转站（互联电脑开着到中转站的 ssh -R），不是 Tailscale 自己的中转 */
export type LineKind = "direct" | "tailscale" | "relay";

/**
 * 只对 Tailscale 地址读。relayed 的 via：derp 是 Tailscale 的中转服务器（region 是它的区域代码，如 fra；读不出是 null），
 * peer-relay 是经 tailnet 里另一台机器转（没有区域）
 */
export type TailscalePath = { path: "direct" } | { path: "relayed"; via: "derp" | "peer-relay"; region: string | null } | { path: "unknown" };

export type LineBand = "good" | "ok" | "slow" | "unstable";

export type LineCause = "tailscale-relayed";

export type LineSuggestion = "try-another-network" | "use-relay";

export interface LineVerdict {
  band: LineBand;
  /** 只有 unstable 才可能是 true */
  severe: boolean;
  cause: LineCause | null;
  /** 按先后排好的；good / ok 与中转站线路恒为空 */
  suggestions: LineSuggestion[];
}

export interface LineVerdictInput {
  kind: LineKind;
  sent: number;
  failed: number;
  /** 一次都没回来是 null */
  medianMs: number | null;
  slowestMs: number | null;
  tailscale: TailscalePath | null;
}

export function lineVerdict(input: LineVerdictInput): LineVerdict {
  const band: LineBand =
    input.failed > 0 || input.medianMs === null ? "unstable" : input.medianMs <= LINE_GOOD_MS ? "good" : input.medianMs <= LINE_OK_MS ? "ok" : "slow";
  const severe = band === "unstable" && (input.failed >= LINE_SEVERE_FAILURES || input.medianMs === null);
  const relayed = input.kind === "tailscale" && input.tailscale?.path === "relayed";
  const cause: LineCause | null = relayed && band !== "good" ? "tailscale-relayed" : null;
  let suggestions: LineSuggestion[] = [];
  if ((band === "slow" || band === "unstable") && input.kind !== "relay") {
    suggestions = cause === "tailscale-relayed" ? ["try-another-network", "use-relay"] : ["use-relay"];
  }
  return { band, severe, cause, suggestions };
}

/** 偶数个取中间两个的平均 */
export function medianMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** timesMs 恰好 LINE_ECHO_COUNT 项，没回来的（含会话断了、没来得及发的）是 null */
export function summarizeEchoes(timesMs: readonly (number | null)[]): { failed: number; medianMs: number | null; slowestMs: number | null } {
  const ok = timesMs.filter((time): time is number => time !== null);
  return { failed: timesMs.length - ok.length, medianMs: medianMs(ok), slowestMs: ok.length === 0 ? null : Math.max(...ok) };
}

function parseIPv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    // 前导零有的解析器当八进制：不认，当名字
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** 八组 16 位；认 :: 压缩与结尾的点分 IPv4，不认 zone（%eth0） */
export function parseIPv6(host: string): number[] | null {
  if (!host.includes(":") || !/^[0-9A-Fa-f:.]+$/.test(host)) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (text: string): number[] | null => {
    if (text === "") return [];
    const out: number[] = [];
    const parts = text.split(":");
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? "";
      if (index === parts.length - 1 && part.includes(".")) {
        const v4 = parseIPv4(part);
        if (v4 === null) return null;
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
        continue;
      }
      if (!/^[0-9A-Fa-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };
  const head = groupsOf(halves[0] ?? "");
  const tail = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/** 比较用：名字小写、去掉结尾的点；IPv6 展开成八组 */
export function canonicalHost(host: string): string {
  const v6 = parseIPv6(host);
  if (v6 !== null) return v6.map((group) => group.toString(16)).join(":");
  return host.toLowerCase().replace(/\.$/, "");
}

/** 100.64.0.0/10（CGNAT 段，Tailscale 从这里发地址）、fd7a:115c:a1e0::/48、以 .ts.net 结尾的名字 */
export function isTailscaleHost(host: string): boolean {
  const v4 = parseIPv4(host);
  if (v4 !== null) return v4[0] === 100 && (v4[1] ?? 0) >= 64 && (v4[1] ?? 0) <= 127;
  const v6 = parseIPv6(host);
  if (v6 !== null) return v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0;
  const name = host.toLowerCase().replace(/\.$/, "");
  return name.endsWith(".ts.net") && name.length > ".ts.net".length;
}

/**
 * 地址本身是 Tailscale 的就是 tailscale（这是地址的事实）；否则调用方说这台记的线路 / 邀请是中转站就是 relay；其余 direct。
 * 地址不合格回 null
 */
export function classifyLine(ssh: string, recordedRelay: boolean): LineKind | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  if (isTailscaleHost(parsed.address.host)) return "tailscale";
  return recordedRelay ? "relay" : "direct";
}

/**
 * 以后记「这个人上次量的结果」要的都在这里：线路的种类、地址、什么时候量的（本机钟，毫秒）；
 * measured 另有中位数与「十次里丢了几次」
 */
export interface LineTarget {
  ssh: string;
  kind: LineKind;
  measuredAt: number;
}

/**
 * - end：complete = 十次都发了；dropped = 会话中途断了；budget = 到了 30 秒的总时限。后两种没来得及发的都算丢
 * - sent = 真发出去的次数；failed 按 LINE_ECHO_COUNT 次算；timesMs 恰好 LINE_ECHO_COUNT 项，丢了的是 null
 * - readyMs = 从起 ssh 到能来回（含连接、认证、远端起回声程序）；复用着已有的 ssh 连接时会很短
 */
export interface LineMeasured extends LineTarget {
  outcome: "measured";
  readyMs: number;
  sent: number;
  failed: number;
  timesMs: (number | null)[];
  medianMs: number | null;
  slowestMs: number | null;
  end: "complete" | "dropped" | "budget";
  /** 不是 Tailscale 地址为 null */
  tailscale: TailscalePath | null;
  verdict: LineVerdict;
}

/**
 * - unreachable：会话没准备好就没了 / 没在时限里准备好，reason 同设置页「测试连接」的原因码
 * - no-echo：连上了，远端的回声程序没起来（多半是没有 python3），detail 是原话
 */
export type LineCheckDone =
  | LineMeasured
  | (LineTarget & { outcome: "unreachable"; reason: CloudUnreachable; detail: string })
  | (LineTarget & { outcome: "no-echo"; detail: string })
  | (LineTarget & { outcome: "cancelled" });

/** invalid：电脑 id 不认识或地址不合格 */
export type LineCheckResult = LineCheckDone | { outcome: "invalid"; detail: string };

/**
 * 已加的电脑按 id（量本机记着的那个地址）；还没加的按地址（加电脑第一步在主机密钥定下之后调——体检从不接受主机密钥，
 * 没记过的就是 unreachable host-key）。relay：这个地址是邀请 / 记下的线路里的中转站
 */
export type LineCheckArgs = ({ computerId: string } | { ssh: string; relay?: boolean }) & { run?: string };

export interface LineCompareArgs {
  computerId: string;
  run?: string;
}

/** rank 从 1 起，见 rankLines */
export type RankedLine = LineCheckDone & { rank: number };

/** 一台电脑记着的每条线路一条接一条量完，排好序一起给；应用从不自己换地址 */
export type LineCompareResult = { outcome: "compared"; computerId: string; lines: RankedLine[] } | { outcome: "invalid"; detail: string };

function rankGroup(line: LineCheckDone): number {
  return line.outcome === "measured" ? 0 : 1;
}

/**
 * 量成了的在前：丢得少的在前，再比中位数小的在前（一次都没回来的中位数当无穷大）；
 * 连不上、没回声、停下了的排最后。其余一样的保持传进来的先后（本机记着的地址在前）
 */
export function rankLines(lines: readonly LineCheckDone[]): RankedLine[] {
  const order = lines.map((line, index) => ({ line, index }));
  order.sort((a, b) => {
    const group = rankGroup(a.line) - rankGroup(b.line);
    if (group !== 0) return group;
    if (a.line.outcome === "measured" && b.line.outcome === "measured") {
      if (a.line.failed !== b.line.failed) return a.line.failed - b.line.failed;
      const am = a.line.medianMs ?? Number.POSITIVE_INFINITY;
      const bm = b.line.medianMs ?? Number.POSITIVE_INFINITY;
      if (am !== bm) return am < bm ? -1 : 1;
    }
    return a.index - b.index;
  });
  return order.map(({ line }, index) => ({ ...line, rank: index + 1 }));
}

export interface LineLast {
  check: LineCheckResult | null;
  /** 只有按电脑 id 问才可能有 */
  compare: LineCompareResult | null;
}

export const remoteLineChannels = {
  /** 同一个目标正在量时再调，拿到的是正在量的那一次 */
  check: "remote:line-check",
  /** 同一台正在比时再调，拿到的是正在比的那一次 */
  compare: "remote:line-compare",
  /** 入参同 check；按 id 时连同这台的对比一起停。回 true = 停下了正在量的 */
  cancel: "remote:line-check-cancel",
  /** 这次运行里最近一次的结果（只在内存里），入参同 check */
  last: "remote:line-check-last",
} as const;

function runOk(value: object): boolean {
  const run: unknown = Reflect.get(value, "run");
  return run === undefined || isProgressRunId(run);
}

export function isLineCheckArgs(value: unknown): value is LineCheckArgs {
  if (typeof value !== "object" || value === null || !runOk(value)) return false;
  const hasId = "computerId" in value;
  const hasSsh = "ssh" in value;
  if (hasId === hasSsh) return false;
  if (hasId) return isCloudComputerId(Reflect.get(value, "computerId"));
  const relay: unknown = Reflect.get(value, "relay");
  return isSshTarget(Reflect.get(value, "ssh")) && (relay === undefined || typeof relay === "boolean");
}

export function isLineCompareArgs(value: unknown): value is LineCompareArgs {
  return typeof value === "object" && value !== null && runOk(value) && isCloudComputerId(Reflect.get(value, "computerId"));
}

export const LINES_MAX = 8;

/** 同一个地址的口径：账号原样、主机按 canonicalHost、不写端口算 22；地址不合格回 null */
export function lineAddressKey(ssh: string): string | null {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return null;
  return `${parsed.address.user ?? ""}@${canonicalHost(parsed.address.host)}:${String(parsed.address.port ?? 22)}`;
}

export function sameLine(a: string, b: string): boolean {
  const x = lineAddressKey(a);
  return x !== null && x === lineAddressKey(b);
}

/** 过了 ssh 边界或读自磁盘：不合格的丢掉，同一个地址只留第一次出现的，至多 LINES_MAX 条；不是数组是 null */
export function parseCloudLines(value: unknown): CloudRoute[] | null {
  if (!Array.isArray(value)) return null;
  const out: CloudRoute[] = [];
  for (const item of value) {
    const line = parseCloudRoute(item);
    if (line === null || out.some((seen) => sameLine(seen.address, line.address))) continue;
    out.push(line);
    if (out.length >= LINES_MAX) break;
  }
  return out;
}

export function lineWorks(line: LineCheckDone): boolean {
  return line.outcome === "measured" && line.medianMs !== null;
}

/** 一条都不能用是 null */
export function bestLine(ranked: readonly RankedLine[]): RankedLine | null {
  return [...ranked].sort((a, b) => a.rank - b.rank).find(lineWorks) ?? null;
}

/** 中转站的地址由互联电脑上的助手拼（<登录名>@<中转站>:<端口>） */
export type LineAddChoice = { kind: "direct" | "tailscale"; address: string } | { kind: "relay"; relay: CloudRelay };

export interface LinesArgs {
  computerId: string;
}

export interface LineAddArgs {
  computerId: string;
  line: LineAddChoice;
}

export interface LineAddressArgs {
  computerId: string;
  address: string;
}

/**
 * best：加好这台之后量了每一条，默认用了最好的那条；person：人自己选的；failover：正在用的那条连不上，本机自己换的；back：换回去的
 */
export type LineSwitchBy = "best" | "person" | "failover" | "back";

export interface LineSwitch {
  from: string;
  to: string;
  /** 本机钟 */
  at: number;
  by: LineSwitchBy;
  /** 只有 failover 有：原来那条为什么连不上（同「测试连接」的原因码），detail 是 ssh 的原话（已截断） */
  cause: { reason: CloudUnreachable; detail: string } | null;
}

/**
 * - own：本机加这台时用的那个地址，主机密钥照本机自己的 known_hosts 核（同以前）；
 * - pinned：本机记着这台的主机公钥（经一条核过的连接从互联电脑上读来的），这条线路出示的必须是其中之一；
 * - unpinned：还没记下这台的主机公钥，这条线路先不用（从不在这条线路上接受新的主机密钥）
 */
export type LineHostKey = "own" | "pinned" | "unpinned";

export interface LineView {
  line: CloudRoute;
  first: boolean;
  /** false = 互联电脑上没有这一条，是本机加这台时用的地址 */
  recorded: boolean;
  inUse: boolean;
  hostKey: LineHostKey;
  /** 最近一次这条线路出示的不是这台的主机密钥：拒了、没用它。detail 只进「看原话」 */
  refused: { at: number; detail: string } | null;
  /** 只在内存里；没量过是 null */
  last: LineCheckDone | null;
}

export interface LinesView {
  computerId: string;
  /** 互联电脑上记着的顺序（第一条在前）；本机加这台时的地址不在其中就补在最后 */
  lines: LineView[];
  inUse: string;
  /** 没换过是 null */
  previous: string | null;
  lastSwitch: LineSwitch | null;
  /** 默认用最好那条时量的结果（按 rank 排好）；不是这样选的是 null */
  basis: RankedLine[] | null;
  /**
   * lines = 互联电脑上的助手记得几条线路；route-only = 那边的助手太旧，只认一条，加不了；unknown = 还没连上读过。
   * 本机连不上时 lines 是上次读到的
   */
  helper: "lines" | "route-only" | "unknown";
}

/**
 * - unsupported：互联电脑上的助手太旧，只认一条线路，什么都没改；
 * - duplicate：已经有这个地址；last-line：只剩这一条；no-line：没有这一条；too-many：已经有 LINES_MAX 条；
 * - password-on / mismatch / refused / timeout / no-fingerprints：加中转站之前从中转站那个端口读主机密钥（同 relayTest），没对上就不存；
 * - config-damaged：本机的 remote.json 读不出来、这台不在读得出来的那部分里，什么都没发
 */
export type LineEditFailure =
  | "config-damaged"
  | "unsupported"
  | "not-manager"
  | "no-name"
  | "offline"
  | "not-found"
  | "invalid"
  | "duplicate"
  | "last-line"
  | "no-line"
  | "too-many"
  | "password-on"
  | "mismatch"
  | "refused"
  | "timeout"
  | "no-fingerprints";

export type LineEditResult = { ok: true; view: LinesView } | { ok: false; failure: LineEditFailure; detail: string };

/**
 * 选之前先在那条线路上连一次（严格核主机密钥、限时）：连不上就不换，reason 同「测试连接」；host-key-changed = 出示了别的主机密钥。
 * no-previous：没有可以换回去的
 */
export type LineChooseResult =
  | { ok: true; view: LinesView }
  | { ok: false; failure: "not-found" | "no-line" | "no-previous"; detail: string }
  | { ok: false; failure: "unreachable"; reason: CloudUnreachable; detail: string };

export interface LineSwitchedEvent {
  computerId: string;
  switch: LineSwitch;
  view: LinesView;
}

export interface InvitationLine {
  kind: LineKind;
  ssh: string;
}

/**
 * 还没加这台时量邀请里的每一条。第一条照本机 known_hosts 核（第 2 步记进去的）；其余几条先读它出示的主机密钥，
 * 指纹在邀请里才量，不在就算 host-key-changed，邀请里没有指纹就算 host-key——都不接受、不记
 */
export interface LineInvitationArgs {
  lines: InvitationLine[];
  fingerprints: string[];
  /** 加这台时走的那条（照本机 known_hosts 核的那条）；不在 = 第一条 */
  joinedOver?: string;
  run?: string;
}

/** chosen = 最好的那条能用的地址；一条都不能用（多半是还没登记公钥：no-key）是 null，加好这台之后再量 */
export type LineInvitationResult = { outcome: "compared"; lines: RankedLine[]; chosen: string | null } | { outcome: "invalid"; detail: string };

export const remoteLinesChannels = {
  list: "remote:lines-list",
  add: "remote:lines-add",
  remove: "remote:lines-remove",
  choose: "remote:lines-choose",
  back: "remote:lines-back",
  invitation: "remote:lines-invitation",
  join: "remote:lines-join",
} as const;

/** 载荷是 LineSwitchedEvent：本机自己换了线路（默认选最好的、正在用的连不上） */
export const remoteLinesPushChannels = {
  switched: "remote:lines-switched",
} as const;

export function isLinesArgs(value: unknown): value is LinesArgs {
  return typeof value === "object" && value !== null && isCloudComputerId(Reflect.get(value, "computerId"));
}

export function isLineAddArgs(value: unknown): value is LineAddArgs {
  if (!isLinesArgs(value)) return false;
  const line: unknown = Reflect.get(value, "line");
  if (typeof line !== "object" || line === null) return false;
  const kind: unknown = Reflect.get(line, "kind");
  if (kind === "relay") return isCloudRelay(Reflect.get(line, "relay"));
  return (kind === "direct" || kind === "tailscale") && isSshTarget(Reflect.get(line, "address"));
}

export function isLineAddressArgs(value: unknown): value is LineAddressArgs {
  return isLinesArgs(value) && isSshTarget(Reflect.get(value, "address"));
}

function isInvitationLineList(lines: unknown): lines is InvitationLine[] {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > LINES_MAX) return false;
  return lines.every((line: unknown) => {
    if (typeof line !== "object" || line === null) return false;
    const kind: unknown = Reflect.get(line, "kind");
    return (kind === "direct" || kind === "tailscale" || kind === "relay") && isSshTarget(Reflect.get(line, "ssh"));
  });
}

function isFingerprints(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 16 && value.every(isHostFingerprint);
}

export function isLineInvitationArgs(value: unknown): value is LineInvitationArgs {
  if (typeof value !== "object" || value === null || !runOk(value)) return false;
  const lines: unknown = Reflect.get(value, "lines");
  if (!isInvitationLineList(lines) || !isFingerprints(Reflect.get(value, "fingerprints"))) return false;
  const joinedOver: unknown = Reflect.get(value, "joinedOver");
  return joinedOver === undefined || (typeof joinedOver === "string" && lines.some((line) => sameLine(line.ssh, joinedOver)));
}

export interface JoinLineArgs {
  lines: InvitationLine[];
  fingerprints: string[];
  run?: string;
}

export function isJoinLineArgs(value: unknown): value is JoinLineArgs {
  return typeof value === "object" && value !== null && runOk(value) && isInvitationLineList(Reflect.get(value, "lines")) && isFingerprints(Reflect.get(value, "fingerprints"));
}

/**
 * 加一台之前，按邀请里的先后找一条能走的：只读每条出示的主机密钥（不认证、不记、不用邀请码）。
 * - offered：连上了，出示了一把钥（fingerprint）；mismatch：出示的不在邀请的指纹里，跳过；
 * - unreachable：连不上，reason 同「测试连接」，detail 是 ssh 的原话（已截断）
 */
export interface JoinLineTry {
  line: number;
  ssh: string;
  kind: LineKind;
  outcome: "offered" | "mismatch" | "unreachable";
  reason: CloudUnreachable | null;
  fingerprint: string | null;
  detail: string;
}

/**
 * ssh / line = 接着用哪一条加（line 是它在邀请里的位置，从 0 起）。第一条连得上（不管钥对不对）、或连不上的原因不是
 * timeout / refused / not-found、或邀请没写指纹、只有一条，都还是第一条（同以前，tries 里没有别的）；
 * 第一条连不上时依次试别的，用第一条连得上且钥在邀请指纹里的；一条都不行也还是第一条。
 * 本机为第一条存着的邀请码与未完成记录，换了线就跟着挪到那一条
 */
export interface JoinLineResult {
  ssh: string;
  line: number;
  tries: JoinLineTry[];
}

/** 一条线路量的进度，只发给发起的那个窗口；run 是发起时给的。line = 这一次要量的几条里的第几条（从 0 起），lines = 共几条 */
export type LineProgressEvent =
  | { run: string; type: "start"; line: number; lines: number; ssh: string; kind: LineKind }
  /** n 从 1 到 LINE_ECHO_COUNT；ms 是 null = 这一次丢了 */
  | { run: string; type: "echo"; line: number; n: number; ms: number | null }
  /** result 同 invoke 回的那一条 */
  | { run: string; type: "done"; line: number; result: LineCheckDone }
  /** 加一台之前试一条线路（lineJoin）：试完这一条；result 同 JoinLineResult.tries 里的那一项 */
  | { run: string; type: "tried"; line: number; result: JoinLineTry }
  /** 每一次都以它收尾，此后这个 run 不再有事件 */
  | { run: string; type: "end"; cancelled: boolean };

type WithoutRun<E> = E extends LineProgressEvent ? Omit<E, "run"> : never;

export type LineProgressBody = WithoutRun<LineProgressEvent>;

export const remoteLinePushChannels = {
  progress: "remote:line-progress",
} as const;

/** 只取种类与数字；没量成的不报 */
export function lineReportOf(result: LineCheckDone): CloudLineReport | null {
  if (result.outcome !== "measured") return null;
  const path = result.kind === "tailscale" ? result.tailscale?.path : undefined;
  return {
    kind: result.kind,
    ...(path === "direct" || path === "relayed" ? { tailscale: path } : {}),
    medianMs: result.medianMs === null ? null : Math.round(result.medianMs),
    lost: result.failed,
    at: result.measuredAt,
  };
}
