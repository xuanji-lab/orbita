import { parseSshAddress, sshLogin, type CloudAuthMethods, type CloudHostVerified } from "../../../../shared/remote-setup.ts";
import type { ComputerLinks, LinkId, LinkReason } from "../../../../shared/remote-links.ts";
import { LINK_IDS } from "../../../../shared/remote-links.ts";
import type { Messages } from "../../messages-en.ts";

type RowMessages = Messages["cloud"]["rows"];
type CardMessages = Messages["cloud"]["cards"];

export type StepState = "done" | "current" | "todo";

export interface StepRow {
  id: LinkId;
  state: StepState;
  reason: LinkReason | null;
}

/** 后面已知坏了的一步先修：比如那边缺 python3 时起名字也做不成 */
function currentAt(links: ComputerLinks): number | null {
  const at = links.firstNotOk;
  if (at === null) return null;
  const broken = links.links.findIndex((link, index) => index >= at && link.state === "broken");
  return broken < 0 ? at : broken;
}

/** 上次连上时好的不算做完：那是旧的 */
export function stepRowsOf(links: ComputerLinks | null): StepRow[] {
  const first = links === null ? 0 : links.firstNotOk;
  const at = links === null ? 0 : currentAt(links);
  return LINK_IDS.map((id, index): StepRow => {
    const link = links?.links[index];
    if (first === null || index < first) return { id, state: "done", reason: null };
    if (index !== at) return { id, state: "todo", reason: null };
    return { id, state: "current", reason: link !== undefined && link.state === "broken" ? link.reason : null };
  });
}

export interface StepFacts {
  ssh: string | null;
  verified: CloudHostVerified | null;
  codeUsed: boolean;
  name: string | null;
  loginUnknown: boolean;
  /** 智能体那一环是靠这台设备自己的模型服务成立的 */
  ownModel?: boolean;
}

export function stepFactOf(id: LinkId, facts: StepFacts, w: CardMessages, rows: RowMessages): string {
  if (id === "reachable") {
    const parsed = facts.ssh === null ? null : parseSshAddress(facts.ssh);
    if (parsed === null || !parsed.ok) return facts.ssh ?? "";
    return w.fact.reachable(sshLogin(parsed.address), parsed.address.port ?? 22);
  }
  if (id === "host") return facts.verified === null ? w.fact.host : rows.hostHow[facts.verified];
  if (id === "admitted") return facts.codeUsed ? w.fact.admittedCode : w.fact.admitted;
  if (id === "named") return facts.name ?? "";
  if (facts.ownModel === true) return w.fact.agentOwnModel;
  return facts.loginUnknown ? w.fact.agentUnknown : w.fact.agent;
}

export function stepRightOf(row: StepRow, facts: StepFacts, busy: string | null, w: CardMessages, rows: RowMessages): string {
  if (row.state === "done") return stepFactOf(row.id, facts, w, rows);
  if (row.state === "todo") return w.need[row.id];
  if (busy !== null) return busy;
  if (row.reason !== null && row.reason !== "login-unknown") return rows.linkBroken[row.reason];
  return "";
}

/** 那边只收密钥时输密码也没用，只能请管这台的人加公钥 */
export type AdmitOffer = "checking" | "terminal" | "ask-manager";

export function admitOfferOf(auth: { state: "checking" } | CloudAuthMethods): AdmitOffer {
  if (auth.state === "checking") return "checking";
  return auth.state === "off" ? "ask-manager" : "terminal";
}

/** 登录要在浏览器里点，只有人能做，所以只教不代办 */
export type AgentTeach = { kind: "install"; missing: "python3" | "claude" } | { kind: "login" };

export function agentTeachOf(reason: LinkReason | null): AgentTeach | null {
  if (reason === "no-python3") return { kind: "install", missing: "python3" };
  if (reason === "no-claude") return { kind: "install", missing: "claude" };
  if (reason === "login-expired") return { kind: "login" };
  return null;
}

export type ClosedLine =
  | { kind: "working"; people: number | null; line: { kind: string; ms: number } | "measuring" | null }
  | { kind: "broken"; reason: LinkReason }
  | { kind: "unfinished"; step: LinkId; reason: LinkReason | null }
  /** 存下的那台、名册里没有我了：只差起名字 */
  | { kind: "name" }
  | { kind: "checking" };

export function closedLineOf(input: {
  links: ComputerLinks;
  saved: boolean;
  checking: boolean;
  people: number | null;
  line: { kind: string; ms: number } | "measuring" | null;
}): ClosedLine {
  const { links } = input;
  const at = currentAt(links);
  const link = at === null ? undefined : links.links[at];
  const reason = link !== undefined && link.state === "broken" ? link.reason : null;
  if (!input.saved) return { kind: "unfinished", step: link?.id ?? "reachable", reason };
  if (reason !== null && reason !== "login-unknown") return { kind: "broken", reason };
  if (link !== undefined && link.state === "todo") {
    if (input.checking) return { kind: "checking" };
    if (link.id === "named") return { kind: "name" };
  }
  return { kind: "working", people: input.people, line: input.line };
}

export function closedLineText(line: ClosedLine, w: CardMessages, rows: RowMessages, peopleCount: (n: number) => string): string {
  if (line.kind === "checking") return w.checking;
  if (line.kind === "name") return w.needsName;
  if (line.kind === "broken") return rows.linkBroken[line.reason === "login-unknown" ? "unknown" : line.reason];
  if (line.kind === "unfinished") {
    const what = line.reason !== null && line.reason !== "login-unknown" ? rows.linkBroken[line.reason] : w.need[line.step];
    return w.unfinished(what);
  }
  const parts = [line.people === null ? null : peopleCount(line.people), line.line === null ? null : line.line === "measuring" ? w.measuringLine : w.through(line.line.kind, line.line.ms)];
  return parts.filter((part): part is string => part !== null).join(w.separator);
}
