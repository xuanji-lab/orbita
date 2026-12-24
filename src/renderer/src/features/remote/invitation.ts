/**
 * 读贴进「添加互联电脑」第 1 步那个框里的东西（2026-12-24，React 无关，配测试）：同事发来的一整段邀请，或者只是一个地址。
 *
 * 邀请的格式（邀请同事那一块生成，messages 的 cloud.invite.message）：一两句说明 + 一行一项、「标签：值」——
 *   名称：gpubox / 地址：dev@100.64.0.10:2201 / 主机指纹：SHA256:…（每把主机密钥一行）/ 线路：Tailscale（定了线路才有）
 * 人看得懂（没有编码过的串），也经得起聊天软件的折腾：
 * - 标签中英两套都认（中文的邀请贴进英文界面照样读），冒号全角半角都认（先做 NFKC），行首的「> 」引用、列表符号、
 *   零宽字符、不换行空格、首尾空行都先去掉；前后多出来的话不管；
 * - 一行被折断：标签后面没有值的，取下一行；指纹被折成两截的，下一行恰好补满 43 个字符才接上；
 * - 一段话里只认「一块」邀请：连续的标签行（中间可以有空行，不能有别的话）。指纹只取地址所在那一块里的——
 *   夹在别的话后面的一行「主机指纹：…」不算进来；两个不同的地址一起贴进来：不猜，说清楚；
 * - 改版前的邀请（2026-12-21 那版的几句话：「填上这个 SSH 地址：X」「应该是 SHA256:…」）照样读出地址与那一个指纹，没有名字；
 * - 没有标签、只有一行：当成地址（也认 `ssh 用户@主机`、`ssh -p 2201 用户@主机`、`ssh://用户@主机:2201` 这几种写法）。
 *
 * 指纹只认规范的那种：SHA256:（前缀大小写都行）+ 恰好 43 个标准 base64 字符、后面紧跟的是空白或标点；
 * 本体的大小写原样保留（base64 分大小写）。看着像、其实不是的（西里尔字母、全角字母、base64url 的 - _、44 个、
 * 第 43 个不可能出现的字符）一律读不出来——读不出来的指纹不会悄悄变成「没有指纹」，界面会说一句、改由人自己核对。
 */
import {
  isHostFingerprint,
  parseSshAddress,
  personNameProblem,
  sameSshAddress,
  type CloudRouteKind,
  type SshAddressProblem,
} from "../../../../shared/remote-setup.ts";

export type InvitationRead =
  | { kind: "empty" }
  | {
      kind: "ok";
      ssh: string;
      /** 邀请里带的显示名（合格的才要）；只贴了地址、旧版邀请是 null */
      name: string | null;
      /** 邀请里写着的主机指纹（规范写法、去重）；只贴了地址的是空 */
      fingerprints: string[];
      /** 写了指纹、却有读不出来的（这时候不自动核对，第 2 步请人自己看） */
      unreadableFingerprints: boolean;
      /** 读的是什么：新的邀请 / 改版前的邀请 / 一个地址 / 一条 ssh 命令 */
      source: "invitation" | "legacy" | "address" | "command";
      /** 邀请里写着的线路（认得的值才要）；没写、写了认不得的值：不在 */
      route?: CloudRouteKind;
    }
  | { kind: "address-problem"; problem: SshAddressProblem }
  | { kind: "two-addresses"; addresses: string[] }
  | { kind: "no-address" };

type LabelKind = "name" | "address" | "fingerprint" | "route";

/** 标签（NFKC 之后、小写比）：中英两套 */
const LABEL = /^(名称|名字|name|ssh\s*地址|地址|ssh\s*address|address|ssh|主机指纹|指纹|host\s*key\s*fingerprint|host\s*fingerprint|fingerprint|线路|route)\s*:(?!\/\/)\s*(.*)$/i;

function labelKind(label: string): LabelKind {
  const l = label.toLowerCase();
  if (l === "名称" || l === "名字" || l === "name") return "name";
  if (l.includes("指纹") || l.includes("fingerprint")) return "fingerprint";
  if (l === "线路" || l === "route") return "route";
  return "address";
}

const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u00ad]/g;
const ODD_SPACE = /[\t\u00a0\u2000-\u200a\u202f\u205f　]/g;
/** 行首的引用（> ＞ |）可以叠几层 */
const QUOTED = /^(?:\s*[>＞|│┃]\s?)+/;
/** 行首的列表符号与编号（「- 」「• 」「2. 」「3、」） */
const BULLET = /^(?:[-*•·・]|\d{1,2}[.)、])\s+/;

function cleanLine(raw: string): string {
  return raw.replace(INVISIBLE, "").replace(ODD_SPACE, " ").replace(QUOTED, "").trim().replace(BULLET, "");
}

/** 指纹后面能紧跟的：空白、行尾、标点（中英） */
const FINGERPRINT_END = /^(?:$|[\s.,;:!?。，、；：！？)）」』"'`>\]])/;
const FINGERPRINT_TOKEN = /(^|[^A-Za-z0-9])sha256[:：]([A-Za-z0-9+/]*)(=?)/gi;
const BODY_LENGTH = 43;

/** 一行里的指纹：规范写法的、读不出来的个数，以及行尾那一个是不是被折断了（本体不到 43 个就到了行尾：回已有的那截） */
function fingerprintsIn(text: string): { found: string[]; bad: number; cut: string | null } {
  const found: string[] = [];
  let bad = 0;
  let cut: string | null = null;
  for (const match of text.matchAll(FINGERPRINT_TOKEN)) {
    const body = match[2] ?? "";
    const end = (match.index ?? 0) + match[0].length;
    const after = text.slice(end);
    if (!FINGERPRINT_END.test(after)) {
      bad += 1;
      continue;
    }
    const canonical = `SHA256:${body}`;
    if (isHostFingerprint(canonical)) found.push(canonical);
    else if (body.length < BODY_LENGTH && match[3] === "" && after.trim() === "") cut = body;
    else bad += 1;
  }
  return { found, bad, cut };
}

/** 被折断的指纹的下半截：这一行整行就是一串 base64，接上之后恰好 43 个 */
function completes(cut: string, line: string): string | null {
  const rest = /^([A-Za-z0-9+/]+)=?$/.exec(line)?.[1];
  if (rest === undefined) return null;
  const canonical = `SHA256:${cut}${rest}`;
  return isHostFingerprint(canonical) ? canonical : null;
}

/** 地址的值：去掉包着的引号 / 括号、末尾的标点；是 ssh 命令就拆出地址；还有空格就取第一段 */
function addressValue(raw: string): string {
  let value = raw.normalize("NFKC").trim();
  const pairs: [string, string][] = [["「", "」"], ["『", "』"], ["“", "”"], ["‘", "’"], ['"', '"'], ["'", "'"], ["`", "`"], ["<", ">"], ["《", "》"], ["(", ")"]];
  for (let changed = true; changed; ) {
    changed = false;
    value = value.replace(/[。,、;]+$/, "").trim();
    for (const [open, close] of pairs) {
      if (value.length >= 2 && value.startsWith(open) && value.endsWith(close)) {
        value = value.slice(open.length, value.length - close.length).trim();
        changed = true;
      }
    }
  }
  const command = fromSshCommand(value);
  if (command !== null) return command;
  return value.split(/\s+/)[0] ?? "";
}

/**
 * 一条 ssh 命令里的地址：`ssh 用户@主机`、`ssh -p 端口 用户@主机`（-p 在前在后、-p2201 都行）、`ssh -l 用户 主机`、
 * `ssh://用户@主机:端口`。别的选项不认（不猜它们带不带值）：回空串（之后按地址不合格说）。不是 ssh 命令回 null
 */
function fromSshCommand(value: string): string | null {
  const url = /^ssh:\/\/([^/\s]+)\/?$/i.exec(value);
  if (url !== null) return url[1] ?? "";
  const words = value.split(/\s+/);
  if (words[0]?.toLowerCase() !== "ssh" || words.length < 2) return null;
  let port: string | null = null;
  let user: string | null = null;
  const rest: string[] = [];
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word === "-p" || word === "-l") {
      const next = words[i + 1];
      if (next === undefined) return "";
      if (word === "-p") port = next;
      else user = next;
      i += 1;
    } else if (/^-p\d+$/.test(word)) port = word.slice(2);
    else if (word.startsWith("-")) return "";
    else rest.push(word);
  }
  if (rest.length !== 1) return "";
  let dest = rest[0] ?? "";
  if (user !== null) {
    if (dest.includes("@")) return "";
    dest = `${user}@${dest}`;
  }
  if (port !== null) {
    if (/:\d+$/.test(dest) && dest.split(":").length === 2) return "";
    dest = `${dest}:${port}`;
  }
  return dest;
}

/** 线路那一行的值（NFKC 之后、小写比）：中英两套 */
function routeKindOf(raw: string): CloudRouteKind | null {
  const value = raw.normalize("NFKC").trim().replace(/[。.]+$/, "").trim().toLowerCase();
  if (value === "直接连" || value === "direct") return "direct";
  if (value === "tailscale") return "tailscale";
  if (value === "中转站" || value === "relay") return "relay";
  return null;
}

interface Block {
  names: string[];
  routes: CloudRouteKind[];
  /** 地址的原值（已清理）；合不合格之后再看 */
  addresses: string[];
  fingerprints: string[];
  badFingerprints: number;
}

function emptyBlock(): Block {
  return { names: [], routes: [], addresses: [], fingerprints: [], badFingerprints: 0 };
}

/** 切块时的进行状态：上一项是哪一种；标签后面没值、等下一行的；行尾被折断的指纹（已有的那截） */
interface Reading {
  block: Block | null;
  last: LabelKind | null;
  awaiting: LabelKind | null;
  cut: string | null;
}

function takeValue(state: Reading, block: Block, kind: LabelKind, rawValue: string): void {
  state.last = kind;
  state.awaiting = null;
  state.cut = null;
  if (kind === "name") {
    const name = rawValue.trim().replace(/[。]+$/, "").trim();
    if (name !== "") block.names.push(name);
  } else if (kind === "route") {
    const route = routeKindOf(rawValue);
    if (route !== null) block.routes.push(route);
  } else if (kind === "address") {
    const address = addressValue(rawValue);
    // 拆不出来（比如带了别的 ssh 选项）：留原文，之后按地址不合格说
    block.addresses.push(address === "" ? rawValue.trim() : address);
  } else {
    const read = fingerprintsIn(rawValue);
    block.fingerprints.push(...read.found);
    block.badFingerprints += read.bad;
    state.cut = read.cut;
    // 写了「主机指纹：」、后面却一个像指纹的都没有：也算读不出来
    if (read.found.length === 0 && read.bad === 0 && read.cut === null) block.badFingerprints += 1;
  }
}

/** 把一段话切成一块一块的邀请（连续的标签行；空行不断开，别的话断开） */
function blocksOf(lines: readonly string[]): Block[] {
  const blocks: Block[] = [];
  const state: Reading = { block: null, last: null, awaiting: null, cut: null };
  const close = (): void => {
    if (state.block !== null && state.cut !== null) state.block.badFingerprints += 1;
    state.block = null;
    state.last = null;
    state.awaiting = null;
    state.cut = null;
  };
  for (const line of lines) {
    if (line === "") continue;
    const label = LABEL.exec(line.normalize("NFKC"));
    if (label !== null) {
      if (state.block === null) {
        state.block = emptyBlock();
        blocks.push(state.block);
      } else if (state.cut !== null) state.block.badFingerprints += 1;
      const kind = labelKind(label[1] ?? "");
      // 值取原文（指纹不做 NFKC：全角字母不该被「修」成合格的指纹）：第一个冒号后面的那段
      const colon = line.search(/[:：]/);
      const rawValue = colon < 0 ? "" : line.slice(colon + 1);
      if (rawValue.trim() === "") {
        state.awaiting = kind;
        state.last = kind;
        state.cut = null;
      } else takeValue(state, state.block, kind, rawValue);
      continue;
    }
    const block = state.block;
    if (block === null) continue;
    if (state.awaiting !== null) {
      takeValue(state, block, state.awaiting, line);
      continue;
    }
    if (state.cut !== null) {
      const joined = completes(state.cut, line);
      if (joined !== null) {
        block.fingerprints.push(joined);
        state.cut = null;
        continue;
      }
    }
    if (state.last === "fingerprint" && /^sha256[:：]/i.test(line)) {
      takeValue(state, block, "fingerprint", line);
      continue;
    }
    // 别的话：这一块到此为止（被折断的指纹没接上，算读不出来）
    close();
  }
  close();
  return blocks;
}

/** 改版前那版邀请（2026-12-21）里的地址与指纹：在句子中间，不是「标签：值」的一行 */
const LEGACY_ADDRESS = /ssh\s*(?:地址|address)\s*:\s*([^\s,。、「」]+)/gi;
const LEGACY_FINGERPRINT = /(?:应该是|should be)\s*(sha256[:：]\S*)/gi;

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** 不同的地址（22 与不写算同一个；不合格的按原样比） */
function distinctAddresses(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) if (!out.some((seen) => sameSshAddress(seen, value))) out.push(value);
  return out;
}

function chooseAddress(addresses: readonly string[]): { ok: true; ssh: string } | Exclude<InvitationRead, { kind: "ok" } | { kind: "empty" }> {
  const distinct = distinctAddresses(addresses);
  if (distinct.length === 0) return { kind: "no-address" };
  if (distinct.length > 1) return { kind: "two-addresses", addresses: distinct };
  const ssh = distinct[0] ?? "";
  const parsed = parseSshAddress(ssh);
  return parsed.ok ? { ok: true, ssh } : { kind: "address-problem", problem: parsed.problem };
}

export function readInvitation(text: string): InvitationRead {
  const lines = text.split(/\r\n|\r|\n|\u2028|\u2029/).map(cleanLine);
  const content = lines.filter((line) => line !== "");
  if (content.length === 0) return { kind: "empty" };

  const blocks = blocksOf(lines);
  const withAddress = blocks.filter((block) => block.addresses.length > 0);
  if (withAddress.length > 0) {
    const chosen = chooseAddress(withAddress.flatMap((block) => block.addresses));
    if (!("ok" in chosen)) return chosen;
    const names = withAddress.flatMap((block) => block.names);
    const name = names.find((candidate) => personNameProblem(candidate) === null) ?? null;
    const routes = unique(withAddress.flatMap((block) => block.routes));
    return {
      kind: "ok",
      ssh: chosen.ssh,
      name,
      fingerprints: unique(withAddress.flatMap((block) => block.fingerprints)),
      unreadableFingerprints: withAddress.some((block) => block.badFingerprints > 0),
      source: "invitation",
      ...(routes.length === 1 && routes[0] !== undefined ? { route: routes[0] } : {}),
    };
  }

  const legacyAddresses: string[] = [];
  const legacyFingerprints: string[] = [];
  let legacyBad = 0;
  for (const line of content) {
    for (const match of line.normalize("NFKC").matchAll(LEGACY_ADDRESS)) legacyAddresses.push(addressValue(match[1] ?? ""));
    for (const match of line.matchAll(LEGACY_FINGERPRINT)) {
      const read = fingerprintsIn(match[1] ?? "");
      legacyFingerprints.push(...read.found);
      if (read.found.length === 0) legacyBad += 1;
    }
  }
  if (legacyAddresses.length > 0) {
    const chosen = chooseAddress(legacyAddresses);
    if (!("ok" in chosen)) return chosen;
    return { kind: "ok", ssh: chosen.ssh, name: null, fingerprints: unique(legacyFingerprints), unreadableFingerprints: legacyBad > 0, source: "legacy" };
  }

  // 没有标签：只有一行时当成地址（或一条 ssh 命令）；多行的话、一句带空格的话里不去猜哪个词是地址（邮箱、网址都像）
  if (content.length !== 1 || blocks.length > 0) return { kind: "no-address" };
  const only = (content[0] ?? "").normalize("NFKC").trim();
  const command = fromSshCommand(only);
  if (command === null && /\s/.test(only)) return { kind: "no-address" };
  const ssh = addressValue(only);
  // 别的网址（https://…）：不是 ssh 地址
  if (command === null && ssh.includes("://")) return { kind: "address-problem", problem: "invalid" };
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return { kind: "address-problem", problem: parsed.problem };
  return { kind: "ok", ssh, name: null, fingerprints: [], unreadableFingerprints: false, source: command === null ? "address" : "command" };
}

/**
 * 读出来的指纹在不在邀请里：逐字比规范写法（不比前缀、不分大小写之类的「差不多」）。
 * read 是主进程这一次从服务器上读出来的那一把；不是规范写法的一律不算对上
 */
export function fingerprintMatches(read: string, expected: readonly string[]): boolean {
  return isHostFingerprint(read) && expected.some((candidate) => candidate === read);
}
