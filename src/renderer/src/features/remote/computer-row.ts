import type { CloudOs, CloudProbe } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import type { InviteEnd } from "./ask-orbita.ts";
import type { StepId } from "./join-flow.ts";
import type { ComputerLinks } from "../../../../shared/remote-links.ts";
import { lineAddressKey } from "../../../../shared/remote-line.ts";

type RowMessages = Messages["cloud"]["rows"];

/**
 * 加一台时下面那一件事：
 * connect = 输入框与「连接」；connect-again = 还没找到它就没连成，框里留着刚才那一份，再连一次；
 * confirm-host = 核对主机指纹（邀请里带着指纹时由应用自己比，比不上才要人重新贴）；send-key = 把本机的公钥发过去（它自己接着看）；name = 起名字；
 * retry = 再试一次（与「问璇玑」并排）；repaste = 这份邀请用不了，重新贴一份；none = 正在做，没有要人做的
 */
export type JoinAction = "connect" | "connect-again" | "confirm-host" | "send-key" | "name" | "retry" | "repaste" | "none";

export interface JoinActionInput {
  hasTarget: boolean;
  busy: boolean;
  current: StepId;
  outcome: CloudProbe | null;
  mismatch: boolean;
  inviteEnd: InviteEnd | null;
  /** 带着邀请码：让它认识本机由应用自己做 */
  invite: boolean;
  /** 正在量线路：量完才轮到起名字 */
  measuring: boolean;
}

export function joinActionOf(input: JoinActionInput): JoinAction {
  if (input.busy) return "none";
  const { outcome } = input;
  if (!input.hasTarget) return outcome !== null && !outcome.reachable ? "connect-again" : "connect";
  if (input.mismatch) return "repaste";
  if (input.inviteEnd === "used" || input.inviteEnd === "expired" || input.inviteEnd === "withdrawn") return "repaste";
  if (input.inviteEnd === "offline" || input.inviteEnd === "failed") return "retry";
  if (outcome === null) return "none";
  if (input.current === "verify") {
    if (!outcome.reachable && outcome.reason === "host-key") return "confirm-host";
    return outcome.reachable ? "none" : "retry";
  }
  if (input.current === "admit") {
    if (!outcome.reachable && outcome.reason !== "no-key") return "retry";
    return input.invite ? "none" : "send-key";
  }
  if (!outcome.reachable || !outcome.python3) return "retry";
  return input.measuring ? "none" : "name";
}

/** 「问璇玑」只在出了错、停在那里的时候出现 */
export function askShownOf(action: JoinAction): boolean {
  return action === "retry" || action === "connect-again";
}

/**
 * 点开一台存下的：broken = 有一格红（终端里是那一次检查，下面「再试一次」「问璇玑」）；
 * name = 名册里没有我了，只差起名字；healthy = 成员、线路、详情三行
 */
export type SavedBody = "broken" | "name" | "healthy";

export function savedBodyOf(links: ComputerLinks, probe: CloudProbe | undefined): SavedBody {
  if (links.links.some((link) => link.state === "broken")) return "broken";
  if (links.links[3]?.state === "todo" && probe !== undefined && probe.reachable && probe.python3) return "name";
  return "healthy";
}

export function linksLabelOf(links: ComputerLinks, rows: RowMessages): string {
  const parts = links.links.map((link) => rows.linkPair(rows.linkName[link.id], rows.linkState[link.state])).join(rows.linkSeparator);
  return rows.linksLabel(links.okCount, parts);
}

/** 行头的名字：还没加完、连名字都还没有的新一行写「新的互联电脑」 */
export function rowNameOf(name: string | null, rows: RowMessages): { text: string; placeholder: boolean } {
  return name === null || name.trim() === "" ? { text: rows.newName, placeholder: true } : { text: name, placeholder: false };
}

/** 一行的 key 按地址：同一台换个写法（端口、大小写）还是同一行 */
export function addressKey(ssh: string): string {
  return `addr:${lineAddressKey(ssh) ?? ssh}`;
}

/**
 * 没加完的那台换了一条线路接着加（地址变了）：行还用第一次画它时的那个 key，终端不重来。
 * moved：新地址的 key → 最初的 key
 */
export function keyAfterMove(moved: ReadonlyMap<string, string>, key: string): string {
  return moved.get(key) ?? key;
}

export function withMove(moved: ReadonlyMap<string, string>, from: string, to: string): ReadonlyMap<string, string> {
  const fromKey = addressKey(from);
  const toKey = addressKey(to);
  if (fromKey === toKey) return moved;
  return new Map(moved).set(toKey, keyAfterMove(moved, fromKey));
}

/** 第一次画出来的先后：新来的接在后面，已经在的不动 */
export function withSeen(seen: readonly string[], keys: readonly string[]): readonly string[] {
  const fresh = keys.filter((key, index) => !seen.includes(key) && keys.indexOf(key) === index);
  return fresh.length === 0 ? seen : [...seen, ...fresh];
}

/** 行按第一次画出来的先后排：换了线路的那台、刚加完的那台都留在原处，下次打开页面再按平常的顺序 */
export function bySeen<T>(items: readonly T[], keyOf: (item: T) => string, seen: readonly string[]): T[] {
  const at = new Map(seen.map((key, index) => [key, index]));
  return items
    .map((item, index) => ({ item, rank: at.get(keyOf(item)) ?? seen.length + index }))
    .sort((a, b) => a.rank - b.rank)
    .map((each) => each.item);
}

/** 加的那一屏走完了：五环都成立，加时量线路的那一遍和起名后的那一遍都停了 */
export function joinFinishedOf(links: ComputerLinks | null, measuring: boolean, choosing: boolean): boolean {
  return links !== null && links.okCount === 5 && !measuring && !choosing;
}

/**
 * 点开的那一行画什么。加完的那一刻不用收起再点开：有了存下的那台就换成配好的样子，「线路」开着；
 * 收起之后再点开就是平常配好的样子，三行都收着
 */
export type RowBody = { kind: "join" } | { kind: "saved"; opened: "line" | null };

export function rowBodyOf(input: { savedRow: boolean; stored: boolean; joining: boolean; finished: boolean }): RowBody {
  if (input.stored && input.finished) return { kind: "saved", opened: "line" };
  if (input.savedRow && !input.joining) return { kind: "saved", opened: null };
  return { kind: "join" };
}

/** 名字那一行的「保存」：要是一个能用的名字、和现在的不一样 */
export function nameSaveOf(draft: string, current: string, valid: (name: string) => boolean): { enabled: boolean; invalid: boolean } {
  const invalid = !valid(draft);
  return { enabled: !invalid && draft.trim() !== current, invalid };
}

/**
 * 详情里摆哪几行。只有名字能就地改；账号与地址只读：手改地址能把这台指到同一台电脑上的另一个账号，
 * 线路由「线路」那一页管
 */
export type DetailRowId = "name" | "account" | "address" | "os" | "agents" | "login-dir" | "retention" | "remove";

/** agents = 这次连上了（那边有什么、装一个都在这一行）；loginDirs = Claude Code 在、登录目录不止一个 */
export function detailRowsOf(input: { account: string | null; os: CloudOs; agents: boolean; loginDirs: boolean; retention: boolean; removal: boolean }): DetailRowId[] {
  const rows: DetailRowId[] = ["name"];
  if (input.account !== null) rows.push("account");
  rows.push("address");
  if (input.os !== "unknown") rows.push("os");
  if (input.agents) rows.push("agents");
  if (input.agents && input.loginDirs) rows.push("login-dir");
  if (input.retention) rows.push("retention");
  if (input.removal) rows.push("remove");
  return rows;
}

/** 「Claude Code 登录目录」那一行的下拉：只有一个登录目录时没有这一行；有就是「自动」加每一个目录 */
export function loginChoicesOf<D extends { dir: string }>(dirs: readonly D[]): ({ dir: null } | D)[] | null {
  if (dirs.length <= 1) return null;
  return [{ dir: null }, ...dirs];
}

/** 「Claude Code 登录目录」那一行的下拉：和改版前「Claude Code 登录」行里出下拉的条件一样，连得上、有 python3、找得到 Claude Code、不止一个登录目录 */
export function loginDirChoicesOf<D extends { dir: string }>(probe: { python3: boolean; claudePath: string | null; loginDirs: readonly D[] } | null): ({ dir: null } | D)[] | null {
  if (probe === null || !probe.python3 || probe.claudePath === null) return null;
  return loginChoicesOf(probe.loginDirs);
}

/** 「智能体」那一行带不带「装智能体」键：卡上方那一块已经摆着同一个选择时不带，免得一张卡上有两个入口 */
export function agentsRowHasButton(input: { pickerAbove: boolean }): boolean {
  return !input.pickerAbove;
}
