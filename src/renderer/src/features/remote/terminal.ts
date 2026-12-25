/**
 * 黑绿终端里的每一行。只写真发生过的：命令是应用连过去的那个目标，ssh 的原话照抄，数字是量回来的；
 * 「[n/5]」只从五个环节（computerLinks）来，和行头的格子同一个来源。
 */
import { LINE_ECHO_COUNT, lineWorks, rankLines, sameLine, type JoinLineTry, type LineBand, type LineCheckDone, type LineKind, type LineMeasured, type LineProgressBody } from "../../../../shared/remote-line.ts";
import { parseSshAddress, type CloudHostVerified } from "../../../../shared/remote-setup.ts";
import type { Messages } from "../../messages-en.ts";
import type { ComputerLinks, Link } from "../../../../shared/remote-links.ts";
import { lineViewOf, type LineMessages } from "./line-view.ts";

type RowMessages = Messages["cloud"]["rows"];

export type TermLine =
  | { kind: "command"; text: string }
  | { kind: "words"; text: string; bad: boolean }
  | { kind: "link"; n: number; ok: boolean; text: string }
  /** cells 恰好十格：undefined = 还没回来，null = 丢了；word 在量完之后才有 */
  | { kind: "times"; cells: (number | null | undefined)[]; word: string | null }
  | { kind: "note"; text: string };

export function sshCommandOf(ssh: string): string {
  const parsed = parseSshAddress(ssh);
  if (!parsed.ok) return `ssh ${ssh}`;
  const { user, host, port } = parsed.address;
  return ["ssh", ...(port === null ? [] : ["-p", String(port)]), user === null ? host : `${user}@${host}`].join(" ");
}

/** lineCheck / lineCompare / lineInvitation / addNamed 带着 run 时的进度事件（不含 run） */
export type MeasureEvent = Exclude<LineProgressBody, { type: "tried" }>;

/** lineJoin 带着 run 时：每试一条先 start、试完 tried，最后 end */
export type JoinEvent = Extract<LineProgressBody, { type: "start" | "tried" | "end" }>;

export interface JoinRun {
  tries: { line: number; ssh: string; result: JoinLineTry | null }[];
  ended: boolean;
}

export const NO_JOIN: JoinRun = { tries: [], ended: false };

/** start 打命令（还在等）；tried 换成试出来的那一条；end 之后什么都不改 */
export function joinStep(run: JoinRun, event: JoinEvent): JoinRun {
  if (run.ended) return run;
  if (event.type === "end") return { ...run, ended: true };
  if (event.type === "start") {
    if (run.tries.some((each) => each.line === event.line)) return run;
    return { ...run, tries: [...run.tries, { line: event.line, ssh: event.ssh, result: null }] };
  }
  const at = run.tries.findIndex((each) => each.line === event.line);
  if (at < 0 || run.tries[at]?.result !== null) return run;
  return { ...run, tries: run.tries.map((each, index) => (index === at ? { ...each, result: event.result } : each)) };
}

/**
 * 试过的几条：每条一行命令；跳过的那条接 ssh 的原话（红）与一句为什么换下一条。
 * 最后接着加的那一条（joinedOver）不在这里打：下面的「$ ssh …」就是它
 */
export function joinLines(run: JoinRun, joinedOver: string | null, rows: RowMessages): TermLine[] {
  return run.tries.flatMap((each): TermLine[] => {
    if (joinedOver !== null && each.ssh === joinedOver) return [];
    const command: TermLine = { kind: "command", text: sshCommandOf(each.ssh) };
    const { result } = each;
    if (result === null || result.outcome === "offered") return [command];
    const words = result.outcome === "mismatch" ? (result.fingerprint === null ? "" : rows.joinTry.offered(result.fingerprint)) : result.detail;
    return [command, ...(words === "" ? [] : [{ kind: "words", text: words, bad: true } as const]), { kind: "note", text: rows.joinTry[result.outcome] }];
  });
}

export interface MeasureBlock {
  /** 事件里的线号（邀请里的位置）：跳过的不来，所以不一定连着 */
  line: number;
  ssh: string;
  kind: LineKind;
  cells: (number | null | undefined)[];
  result: LineCheckDone | null;
}

export interface MeasureRun {
  blocks: MeasureBlock[];
  ended: boolean;
}

export const NO_MEASURE: MeasureRun = { blocks: [], ended: false };

function emptyCells(): undefined[] {
  return Array.from({ length: LINE_ECHO_COUNT }, () => undefined);
}

/** 不认得的线号、重复的 start、end 之后的事件都不改什么 */
export function measureStep(run: MeasureRun, event: MeasureEvent): MeasureRun {
  if (run.ended) return run;
  if (event.type === "end") return { ...run, ended: true };
  if (event.type === "start") {
    const last = run.blocks.at(-1);
    if (last !== undefined && event.line <= last.line) return run;
    return { ...run, blocks: [...run.blocks, { line: event.line, ssh: event.ssh, kind: event.kind, cells: emptyCells(), result: null }] };
  }
  const at = run.blocks.findIndex((each) => each.line === event.line);
  const block = run.blocks[at];
  if (block === undefined || block.result !== null) return run;
  if (event.type === "echo" && !(event.n >= 1 && event.n <= LINE_ECHO_COUNT)) return run;
  const next: MeasureBlock =
    event.type === "echo"
      ? { ...block, cells: block.cells.map((cell, index) => (index === event.n - 1 ? event.ms : cell)) }
      : { ...block, result: event.result, cells: event.result.outcome === "measured" ? [...event.result.timesMs] : block.cells };
  return { ...run, blocks: run.blocks.map((each, index) => (index === at ? next : each)) };
}

/** 一次 invoke 回来的结果按量的先后排成事件：每条一个 start 一个 done，没有逐次的来回 */
export function eventsOfResults(results: readonly LineCheckDone[]): MeasureEvent[] {
  return [
    ...results.flatMap((result, line): MeasureEvent[] => [
      { type: "start", line, lines: results.length, ssh: result.ssh, kind: result.kind },
      { type: "done", line, result },
    ]),
    { type: "end", cancelled: results.some((result) => result.outcome === "cancelled") },
  ];
}

function kindWord(result: LineCheckDone, m: LineMessages): string {
  if (result.kind !== "tailscale" || result.outcome !== "measured") return m.kind[result.kind];
  const path = result.tailscale?.path;
  return m.kind[path === "direct" ? "tailscale-direct" : path === "relayed" ? "tailscale-relayed" : "tailscale"];
}

function msWord(result: LineMeasured, m: LineMessages): string {
  return result.medianMs === null ? m.noneBack(LINE_ECHO_COUNT) : m.ms(Math.round(result.medianMs));
}

function lossWord(result: LineMeasured, m: LineMessages): string {
  return result.failed === 0 ? m.allThrough(LINE_ECHO_COUNT) : m.lost(result.failed);
}

/**
 * 固定规则：能用的线里按 rankLines 排第一的（或主进程已经选好的那条）；只有一条能用时说它自己，
 * 有两条以上时和第二条比快多少毫秒。一条都不能用时说没量成。
 */
export function adviceOf(results: readonly LineCheckDone[], chosen: string | null, rows: RowMessages, m: LineMessages): string | null {
  if (results.length === 0) return null;
  const working = rankLines(results).filter((line): line is LineMeasured & { rank: number } => line.outcome === "measured" && lineWorks(line));
  if (working.length === 0) return rows.advice.none;
  const best = working.find((line) => chosen !== null && line.ssh === chosen) ?? working[0];
  if (best === undefined) return rows.advice.none;
  const other = working.find((line) => line !== best);
  const view = lineViewOf(best, m);
  const remedy = view?.remedy ?? null;
  if (other === undefined || best.medianMs === null || other.medianMs === null || Math.round(other.medianMs - best.medianMs) < 1) {
    const one = rows.advice.one(kindWord(best, m), msWord(best, m), lossWord(best, m));
    return remedy === null ? one : rows.advice.withRemedy(one, remedy);
  }
  return rows.advice.best(kindWord(best, m), msWord(best, m), lossWord(best, m), kindWord(other, m), Math.round(other.medianMs - best.medianMs));
}

const BAND_ORDER: Record<LineBand, number> = { good: 0, ok: 1, slow: 2, unstable: 3 };

/**
 * 「线路」里那一句：说留着还是换。正在用的能用、别的能用的线档位都不比它好：就行；有档位更好的：说更好的那条
 * （按 rankLines 的先后挑）；正在用的不能用、别的能用：说走哪条；一条都不能用：没量成。同一档里差几毫秒不叫人换。
 * 正在用的那条不在结果里：照加电脑时的说法
 */
export function panelAdviceOf(results: readonly LineCheckDone[], inUse: string | null, rows: RowMessages, m: LineMessages): string | null {
  if (results.length === 0) return null;
  const working = rankLines(results).filter((line): line is LineMeasured & { rank: number } => line.outcome === "measured" && lineWorks(line));
  const used = inUse === null ? undefined : results.find((result) => sameLine(result.ssh, inUse));
  if (used === undefined) return adviceOf(results, null, rows, m);
  if (used.outcome !== "measured" || !lineWorks(used)) {
    const best = working[0];
    if (best === undefined) return rows.advice.none;
    return rows.advice.broken(kindWord(used, m), kindWord(best, m), msWord(best, m), lossWord(best, m));
  }
  const better = working.find((line) => BAND_ORDER[line.verdict.band] < BAND_ORDER[used.verdict.band]);
  if (better === undefined) {
    const stay = rows.advice.stay(kindWord(used, m), msWord(used, m), lossWord(used, m));
    const remedy = lineViewOf(used, m)?.remedy ?? null;
    return remedy === null ? stay : rows.advice.withRemedy(stay, remedy);
  }
  return rows.advice.better(kindWord(better, m), msWord(better, m), lossWord(better, m), kindWord(used, m), msWord(used, m));
}

/**
 * omitCommand：第一条正是上面刚打出来的那条命令时不再打一遍。
 * notInvited：量邀请里的几条时，别的那条出示的钥不在邀请里（host-key-changed）说这一句，不说本机记着的变了
 */
export function measureLines(run: MeasureRun, omitCommand: string | null, m: LineMessages, notInvited: string | null = null): TermLine[] {
  return run.blocks.flatMap((block, index): TermLine[] => {
    const command: TermLine[] = index === 0 && omitCommand !== null && block.ssh === omitCommand ? [] : [{ kind: "command", text: sshCommandOf(block.ssh) }];
    const { result } = block;
    if (result === null || result.outcome === "measured") {
      const view = result === null ? null : lineViewOf(result, m);
      return [...command, { kind: "times", cells: block.cells, word: view === null ? null : m.tone[view.tone] }];
    }
    if (result.outcome === "unreachable" || result.outcome === "no-echo") {
      const words: TermLine[] = result.detail === "" ? [] : [{ kind: "words", text: result.detail, bad: true }];
      const foreign = notInvited !== null && result.outcome === "unreachable" && result.reason === "host-key-changed" && block.ssh !== omitCommand;
      return [...command, ...words, { kind: "note", text: foreign ? notInvited : (lineViewOf(result, m)?.fact ?? m.failed.unknown) }];
    }
    return command;
  });
}

export interface LinkLog {
  links: ComputerLinks;
  /** 最近一次没连成时 ssh 的原话，印在红的那一行之前 */
  words: string | null;
  verified: CloudHostVerified | null;
  codeUsed: boolean;
  name: string | null;
  invited: boolean;
  /** 第 2 格空着、按邀请里的指纹自己核对时没有要人做的事：不写那一句 */
  hostChecking: boolean;
  /** 停在要人做的那一环时要人看的那一行：读出的主机指纹，或要发出去的公钥 */
  shown: string | null;
}

function okText(link: Link, log: LinkLog, rows: RowMessages): string {
  const base = link.id === "named" ? rows.linkOk.named(log.name ?? "") : rows.linkOk[link.id];
  if (link.id === "host" && log.verified !== null) return `${base}　${rows.hostHow[log.verified]}`;
  if (link.id === "admitted" && log.codeUsed) return `${base}　${rows.codeUsed}`;
  return base;
}

function todoNote(link: Link, log: LinkLog, rows: RowMessages): string | null {
  if (link.id === "host") return log.hostChecking ? null : rows.todo.host;
  if (link.id === "admitted") return rows.todo.admitted(log.invited);
  if (link.id === "named") return rows.todo.named;
  return null;
}

/** from..to（含）之间的环节：成立的一行一行打；断了的先印原话、再印红的那一行和一句说明；空着的停下，写要人做的那一句 */
export function linkLines(log: LinkLog, from: number, to: number, rows: RowMessages): { lines: TermLine[]; stopped: boolean } {
  const lines: TermLine[] = [];
  for (let index = from; index <= to; index += 1) {
    const link = log.links.links[index];
    if (link === undefined) break;
    const n = index + 1;
    if (link.state === "ok") {
      lines.push({ kind: "link", n, ok: true, text: `[${n}/5] ${okText(link, log, rows)}` });
      continue;
    }
    if (link.state === "broken") {
      const reason = link.reason === null || link.reason === "login-unknown" ? "unknown" : link.reason;
      if (log.words !== null && log.words !== "") lines.push({ kind: "words", text: log.words, bad: true });
      lines.push({ kind: "link", n, ok: false, text: `[${n}/5] ${rows.linkBroken[reason]}` });
      lines.push({ kind: "note", text: rows.explain[reason] });
      return { lines, stopped: true };
    }
    const note = todoNote(link, log, rows);
    if (note !== null && log.shown !== null && log.shown !== "") lines.push({ kind: "words", text: log.shown, bad: false });
    if (note !== null) lines.push({ kind: "note", text: note });
    return { lines, stopped: true };
  }
  return { lines, stopped: false };
}

export interface TerminalInput {
  ssh: string;
  /** 第一条连不上、从邀请的另一条加入时试过的几条；没有试别的是 null */
  join?: JoinRun | null;
  log: LinkLog | null;
  measure: MeasureRun | null;
  /** 量的是邀请里的几条（lineInvitation） */
  invitedMeasure?: boolean;
  advice: string | null;
  /** 链路之外停下的原因（邀请对不上、邀请用过了……），一句说明 */
  stopNote: string | null;
  /** 存下之后默认选最好那条时量的（addNamed 带着 run）；接在第 5 环后面 */
  after?: MeasureRun | null;
  afterAdvice?: string | null;
}

/**
 * 加一台、坏了的那一次检查共用：命令；前三环；量线路的几条与建议；后两环。
 * 前三环没成就不往下打；量线路接在第 3 环后面（第一条就是上面那条命令，不重打），没量完不往下打。
 */
export function terminalLines(input: TerminalInput, rows: RowMessages, m: LineMessages): TermLine[] {
  const tried = input.join === undefined || input.join === null ? [] : joinLines(input.join, input.join.ended ? input.ssh : null, rows);
  if (input.join !== undefined && input.join !== null && !input.join.ended) return tried;
  const lines: TermLine[] = [...tried, { kind: "command", text: sshCommandOf(input.ssh) }];
  const stop = (): TermLine[] => (input.stopNote === null ? lines : [...lines, { kind: "note", text: input.stopNote }]);
  if (input.log === null) return stop();
  const head = linkLines(input.log, 0, 2, rows);
  lines.push(...head.lines);
  if (head.stopped) return stop();
  if (input.measure !== null) {
    lines.push(...measureLines(input.measure, input.ssh, m, input.invitedMeasure === true ? rows.joinTry.notInvited : null));
    if (!input.measure.ended) return lines;
    if (input.advice !== null) lines.push({ kind: "note", text: input.advice });
  }
  const tail = linkLines(input.log, 3, 4, rows);
  lines.push(...tail.lines);
  if (!tail.stopped && input.after !== undefined && input.after !== null) {
    lines.push(...measureLines(input.after, null, m));
    if (input.after.ended && input.afterAdvice !== undefined && input.afterAdvice !== null) lines.push({ kind: "note", text: input.afterAdvice });
  }
  return stop();
}

/** 量一条线：命令、十个数（随到随出）、建议 */
export function measureTerminal(run: MeasureRun, advice: string | null, m: LineMessages): TermLine[] {
  const lines = measureLines(run, null, m);
  return advice !== null && run.ended ? [...lines, { kind: "note", text: advice }] : lines;
}

/** 十格对齐：每格五个字符宽，靠右 */
export function cellText(cell: number | null | undefined, rows: RowMessages): string {
  if (cell === undefined) return "";
  return (cell === null ? rows.lostCell : String(Math.round(cell))).padStart(5, " ");
}
