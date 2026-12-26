/**
 * 邀请要经得起聊天软件的折腾（引用、列表符号、零宽字符、全角冒号、折行），所以先清理再读，折断的行能接上。
 * 指纹只认规范写法；读不出来的指纹不会悄悄变成「没有指纹」，界面会说一句、改由人自己核对。
 *
 * 邀请码那一行先单独读走（它可能被折成几行、夹在代码块里），读走的行当空行，剩下的照旧按块读。
 * 旧版读不认得这个标签，把它当一句别的话：它在最后一行，断开的只是它自己。
 *
 * 「另一条线路：」同样先读走。它排在指纹之后、邀请码之前；旧版的标签只认行首的「线路：」，
 * 这一行在旧版眼里是一句别的话，断开的是已经读完的那一块，旧版照第一条地址加入。
 */
import { decodeInviteCode, encodeInviteCode, INVITE_CODE_CHARS, normalizeInviteCode, TEAM_INVITE_CODE_CHARS } from "../../../../shared/invite-code.ts";
import {
  isHostFingerprint,
  parseSshAddress,
  personNameProblem,
  sameSshAddress,
  type CloudRouteKind,
  type SshAddressProblem,
} from "../../../../shared/remote-setup.ts";
import { LINES_MAX, type InvitationLine } from "../../../../shared/remote-line.ts";

export type InvitationRead =
  | { kind: "empty" }
  | {
      kind: "ok";
      ssh: string;
      /** 合格的才要；只贴了地址、旧版邀请是 null */
      name: string | null;
      /** 规范写法、去重；只贴了地址的是空 */
      fingerprints: string[];
      /** 有读不出来的指纹时不自动核对，第 2 步请人自己看 */
      unreadableFingerprints: boolean;
      source: "invitation" | "legacy" | "address" | "command";
      /** 没写、写了认不得的值：不在 */
      route?: CloudRouteKind;
      /** 规范写法；只在 source 为 invitation 时可能有 */
      code?: string;
      /** 写了「邀请码：」却读不出一个完整的码，或者读出了两个不同的 */
      badCode?: true;
      /** 不含第一条（ssh） */
      lines?: InvitationLine[];
      /** 写了「另一条线路：」却读不出种类或合格的地址 */
      badLines?: true;
    }
  | { kind: "address-problem"; problem: SshAddressProblem }
  | { kind: "two-addresses"; addresses: string[] }
  | { kind: "no-address" };

type LabelKind = "name" | "address" | "fingerprint" | "route";

/** NFKC 之后、小写比 */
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
const QUOTED = /^(?:\s*[>＞|│┃]\s?)+/;
const BULLET = /^(?:[-*•·・]|\d{1,2}[.)、])\s+/;
/** agent 的回答常把标签写成 **名称：**；指纹与地址里不会有 ** */
const BOLD = /\*\*/g;

function cleanLine(raw: string): string {
  return raw.replace(INVISIBLE, "").replace(ODD_SPACE, " ").replace(QUOTED, "").trim().replace(BULLET, "").replace(BOLD, "").trim();
}

const FINGERPRINT_END = /^(?:$|[\s.,;:!?。，、；：！？)）」』"'`>\]])/;
const FINGERPRINT_TOKEN = /(^|[^A-Za-z0-9])sha256[:：]([A-Za-z0-9+/]*)(=?)/gi;
const BODY_LENGTH = 43;

/** cut：本体不到 43 个就到了行尾时，回已有的那截 */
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

function completes(cut: string, line: string): string | null {
  const rest = /^([A-Za-z0-9+/]+)=?$/.exec(line)?.[1];
  if (rest === undefined) return null;
  const canonical = `SHA256:${cut}${rest}`;
  return isHostFingerprint(canonical) ? canonical : null;
}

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

/** 别的选项不认（不猜它们带不带值），回空串；不是 ssh 命令回 null */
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
  /** 已清理，合不合格之后再看 */
  addresses: string[];
  fingerprints: string[];
  badFingerprints: number;
}

function emptyBlock(): Block {
  return { names: [], routes: [], addresses: [], fingerprints: [], badFingerprints: 0 };
}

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
    // 写了「主机指纹：」却一个像指纹的都没有，也算读不出来
    if (read.found.length === 0 && read.bad === 0 && read.cut === null) block.badFingerprints += 1;
  }
}

/** 空行不断开，别的话断开 */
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
      // 指纹不做 NFKC：全角字母不该被「修」成合格的指纹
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
    // 被折断的指纹没接上，算读不出来
    close();
  }
  close();
  return blocks;
}

const CODE_LABEL = /^(?:邀请码|invite\s*code)\s*:\s*(.*)$/i;
const FENCE = /^`{3,}[A-Za-z]*$/;
const CODE_TOKEN = /^[0-9A-Za-z_-]+$/;
/** 码最多被折成几行 */
const CODE_LINES = 6;

interface CodeRead {
  /** 读走的行已换成空行 */
  lines: string[];
  code: string | null;
  bad: boolean;
}

function codeWords(line: string): string[] {
  return line.normalize("NFKC").replaceAll("`", " ").split(/\s+/).filter((word) => word !== "");
}

/**
 * 一个词一个词地接，够 40 个字符就看校验；同一行里码后面跟着的话不算进去。
 * 往下接的行只能全是码的字符（或者空行、代码块的围栏），碰到标签、别的话就停，那一行不读走。
 */
function codeFrom(lines: readonly string[], start: number, first: string): { code: string | null; used: number } {
  let text = "";
  for (let at = start; at < lines.length && at < start + CODE_LINES; at += 1) {
    const line = at === start ? first : (lines[at] ?? "");
    if (at > start) {
      if (line === "" || FENCE.test(line)) continue;
      const plain = line.normalize("NFKC");
      if (LABEL.test(plain) || CODE_LABEL.test(plain) || !codeWords(line).every((word) => CODE_TOKEN.test(word))) return { code: null, used: at - start };
    }
    for (const word of codeWords(line)) {
      // 码后面紧贴着的括号、标点（「…（24 小时内有效）」）到此为止
      const head = /^[0-9A-Za-z_-]+/.exec(word)?.[0];
      if (head === undefined) return { code: null, used: at - start + 1 };
      text += head;
      const normalized = normalizeInviteCode(text);
      if (normalized.length === INVITE_CODE_CHARS || normalized.length === TEAM_INVITE_CODE_CHARS) {
        const decoded = decodeInviteCode(normalized);
        // 团队的码更长：读到 40 个字符解不出来、后面还连着码的字符，接着读
        if (decoded !== null || normalized.length === TEAM_INVITE_CODE_CHARS || head !== word) return { code: decoded === null ? null : encodeInviteCode(decoded), used: at - start + 1 };
        continue;
      }
      if (normalized.length > TEAM_INVITE_CODE_CHARS || head !== word) return { code: null, used: at - start + 1 };
    }
  }
  return { code: null, used: 1 };
}

function readCode(lines: readonly string[]): CodeRead {
  const out = [...lines];
  const codes = new Set<string>();
  let bad = false;
  for (let at = 0; at < out.length; at += 1) {
    const label = CODE_LABEL.exec((out[at] ?? "").normalize("NFKC"));
    if (label === null) continue;
    const { code, used } = codeFrom(out, at, label[1] ?? "");
    for (let each = at; each < at + used; each += 1) out[each] = "";
    if (code === null) bad = true;
    else codes.add(code);
    at += used - 1;
  }
  const only = codes.size === 1 ? ([...codes][0] ?? null) : null;
  return { lines: out, code: only, bad: bad || codes.size > 1 };
}

const OTHER_LINE_LABEL = /^(?:另一条线路|其他线路|other\s*route|another\s*route)\s*:\s*(.*)$/i;

interface OtherLinesRead {
  /** 读走的行已换成空行 */
  lines: string[];
  found: InvitationLine[];
  bad: boolean;
}

function otherLineOf(value: string): InvitationLine | null {
  const words = value.normalize("NFKC").trim().split(/\s+/);
  const kindWord = words[0] ?? "";
  const kind = routeKindOf(kindWord);
  if (kind === null) return null;
  const ssh = addressValue(value.normalize("NFKC").trim().slice(kindWord.length));
  return parseSshAddress(ssh).ok ? { kind, ssh } : null;
}

/** 聊天软件会把地址折到下一行 */
function readOtherLines(lines: readonly string[]): OtherLinesRead {
  const out = [...lines];
  const found: InvitationLine[] = [];
  let bad = false;
  for (let at = 0; at < out.length; at += 1) {
    const label = OTHER_LINE_LABEL.exec((out[at] ?? "").normalize("NFKC"));
    if (label === null) continue;
    out[at] = "";
    const value = (label[1] ?? "").trim();
    let line = otherLineOf(value);
    const next = out[at + 1] ?? "";
    if (line === null && routeKindOf(value) !== null && next !== "" && !LABEL.test(next.normalize("NFKC")) && !CODE_LABEL.test(next.normalize("NFKC"))) {
      line = otherLineOf(`${value} ${next}`);
      if (line !== null) {
        out[at + 1] = "";
        at += 1;
      }
    }
    if (line === null) bad = true;
    else found.push(line);
  }
  return { lines: out, found, bad };
}

function otherLines(found: readonly InvitationLine[], first: string): InvitationLine[] {
  const out: InvitationLine[] = [];
  for (const line of found) {
    if (sameSshAddress(line.ssh, first) || out.some((seen) => sameSshAddress(seen.ssh, line.ssh))) continue;
    if (out.length < LINES_MAX - 1) out.push(line);
  }
  return out;
}

/** 旧版邀请里地址与指纹在句子中间，不是「标签：值」的一行 */
const LEGACY_ADDRESS = /ssh\s*(?:地址|address)\s*:\s*([^\s,。、「」]+)/gi;
const LEGACY_FINGERPRINT = /(?:应该是|should be)\s*(sha256[:：]\S*)/gi;

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** 22 与不写算同一个；不合格的按原样比 */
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

  const coded = readCode(lines);
  const others = readOtherLines(coded.lines);
  const blocks = blocksOf(others.lines);
  const addressed = blocks.filter((block) => block.addresses.length > 0);
  // 前后的话里顺手写了一行「地址：」（agent 说它先用哪个账号连过）不算第二份邀请：有名字或指纹的那一块才是邀请
  const complete = addressed.filter((block) => block.names.length > 0 || block.fingerprints.length > 0 || block.badFingerprints > 0);
  const withAddress = complete.length > 0 ? complete : addressed;
  if (withAddress.length > 0) {
    const chosen = chooseAddress(withAddress.flatMap((block) => block.addresses));
    if (!("ok" in chosen)) return chosen;
    const names = withAddress.flatMap((block) => block.names);
    const name = names.find((candidate) => personNameProblem(candidate) === null) ?? null;
    const routes = unique(withAddress.flatMap((block) => block.routes));
    const extra = otherLines(others.found, chosen.ssh);
    return {
      kind: "ok",
      ssh: chosen.ssh,
      name,
      fingerprints: unique(withAddress.flatMap((block) => block.fingerprints)),
      unreadableFingerprints: withAddress.some((block) => block.badFingerprints > 0),
      source: "invitation",
      ...(routes.length === 1 && routes[0] !== undefined ? { route: routes[0] } : {}),
      ...(coded.code !== null && !coded.bad ? { code: coded.code } : {}),
      ...(coded.bad ? { badCode: true as const } : {}),
      ...(extra.length > 0 ? { lines: extra } : {}),
      ...(others.bad ? { badLines: true as const } : {}),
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

  // 多行的话、带空格的一句里不去猜哪个词是地址（邮箱、网址都像）
  if (content.length !== 1 || blocks.length > 0) return { kind: "no-address" };
  const only = (content[0] ?? "").normalize("NFKC").trim();
  const command = fromSshCommand(only);
  if (command === null && /\s/.test(only)) return { kind: "no-address" };
  const ssh = addressValue(only);
  if (command === null && ssh.includes("://")) return { kind: "address-problem", problem: "invalid" };
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return { kind: "address-problem", problem: parsed.problem };
  return { kind: "ok", ssh, name: null, fingerprints: [], unreadableFingerprints: false, source: command === null ? "address" : "command" };
}

/** 逐字比规范写法，不做「差不多」的比；不是规范写法的一律不算对上 */
export function fingerprintMatches(read: string, expected: readonly string[]): boolean {
  return isHostFingerprint(read) && expected.some((candidate) => candidate === read);
}
