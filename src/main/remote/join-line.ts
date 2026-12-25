/**
 * 加一台之前挑一条走：第一条连不上（timeout / refused / not-found）才按邀请里的先后试别的，用第一条出示的主机密钥在邀请指纹里的。
 * 每一条只读它出示的主机密钥（同 HostKeyService.offered：不认证、不记进任何 known_hosts、不用邀请码），所以试过的线路既不接受
 * 主机密钥，也不消耗邀请码。选中的那条之后照旧走第 2 步，按邀请里的指纹记进 known_hosts
 */
import { lineAddressKey, type JoinLineArgs, type JoinLineResult, type JoinLineTry } from "../../shared/remote-line.ts";
import type { CloudUnreachable } from "../../shared/remote-setup.ts";
import type { OfferedHostKey } from "./host-key.ts";
import { guardedSink, type LineProgressSink } from "./line-service.ts";

const FALLBACK_REASONS: readonly CloudUnreachable[] = ["timeout", "refused", "not-found"];

export interface JoinLineDeps {
  /** 自己有时限 */
  offered: (ssh: string) => Promise<OfferedHostKey>;
  /** 换到了别的线路：把为第一条存着的邀请码与未完成记录挪过去 */
  rehome?: (from: string, to: string) => Promise<void>;
}

async function tryLine(deps: JoinLineDeps, args: JoinLineArgs, index: number, sink: LineProgressSink | undefined): Promise<JoinLineTry | null> {
  const line = args.lines[index];
  if (line === undefined) return null;
  sink?.({ type: "start", line: index, lines: args.lines.length, ssh: line.ssh, kind: line.kind });
  const tried = await offeredTry(deps, args.fingerprints, { line: index, ssh: line.ssh, kind: line.kind });
  sink?.({ type: "tried", line: index, result: tried });
  return tried;
}

async function offeredTry(deps: JoinLineDeps, fingerprints: readonly string[], base: Pick<JoinLineTry, "line" | "ssh" | "kind">): Promise<JoinLineTry> {
  let offered: OfferedHostKey;
  try {
    offered = await deps.offered(base.ssh);
  } catch (error) {
    offered = { ok: false, reason: "unknown", detail: error instanceof Error ? error.message : String(error) };
  }
  if (!offered.ok) return { ...base, outcome: "unreachable", reason: offered.reason, fingerprint: null, detail: offered.detail.slice(0, 300) };
  const known = fingerprints.includes(offered.fingerprint);
  return { ...base, outcome: known ? "offered" : "mismatch", reason: null, fingerprint: offered.fingerprint, detail: "" };
}

/** sink：每试一条先 start、试完 tried，最后一个 end（什么都没试、或出错时也有） */
export async function pickJoinLine(args: JoinLineArgs, deps: JoinLineDeps, sink?: LineProgressSink): Promise<JoinLineResult> {
  const emit = guardedSink(sink);
  try {
    const result = await chooseLine(args, deps, emit);
    const first = args.lines[0];
    if (first !== undefined && result.line !== 0) await deps.rehome?.(first.ssh, result.ssh);
    return result;
  } finally {
    emit?.({ type: "end", cancelled: false });
  }
}

async function chooseLine(args: JoinLineArgs, deps: JoinLineDeps, sink: LineProgressSink | undefined): Promise<JoinLineResult> {
  const first = args.lines[0];
  if (first === undefined) throw new Error("an invitation has at least one line");
  const stay = (tries: JoinLineTry[]): JoinLineResult => ({ ssh: first.ssh, line: 0, tries });
  if (args.lines.length < 2 || args.fingerprints.length === 0) return stay([]);
  const head = await tryLine(deps, args, 0, sink);
  if (head === null) return stay([]);
  if (head.outcome !== "unreachable" || head.reason === null || !FALLBACK_REASONS.includes(head.reason)) return stay([head]);
  const tries = [head];
  const seen = new Set<string | null>([lineAddressKey(first.ssh)]);
  for (let index = 1; index < args.lines.length; index += 1) {
    const key = lineAddressKey(args.lines[index]?.ssh ?? "");
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    const tried = await tryLine(deps, args, index, sink);
    if (tried === null) continue;
    tries.push(tried);
    if (tried.outcome === "offered") return { ssh: tried.ssh, line: index, tries };
  }
  return stay(tries);
}
