/**
 * ORBITA_REMOTE_FIXTURE 开着时的体检：按地址照表给结果（每个档位、每个原因都有一条），不连 ssh、不读本机 tailscale。
 * 来回按表里的毫秒数一个一个给；能停。数字经 summarizeEchoes / lineVerdict 算，同真实一支。
 */
import { LINE_ECHO_TIMEOUT_MS, lineVerdict, sameLine, summarizeEchoes, type LineCheckDone, type LineSwitchedEvent, type TailscalePath } from "../../shared/remote-line.ts";
import type { CloudUnreachable } from "../../shared/remote-setup.ts";
import { fixtureHostKeyLine, fixtureLines, fixtureOfferedHostKey, machineOf, type RemoteSetupFixture } from "./fixture.ts";
import type { OfferedHostKey } from "./host-key.ts";
import type { LineEcho, LineTestResult, MeasureTarget } from "./line-check.ts";
import type { LinePins } from "./line-pins.ts";
import { lineKey, type LineCheckService } from "./line-service.ts";
import type { LineStore } from "./line-store.ts";
import type { LinesDeps } from "./lines.ts";
import { removeLineAndTunnel } from "./route.ts";

export const FIXTURE_LINE_DELAY_MS = 1000;

export type FixtureLineScript =
  | { kind: "measured"; readyMs: number; timesMs: (number | null)[]; tailscale?: TailscalePath }
  | { kind: "unreachable"; reason: CloudUnreachable; detail: string }
  | { kind: "no-echo"; detail: string };

/** 键是 ssh 地址；没列的地址当一条好的线路 */
export const FIXTURE_LINES: ReadonlyArray<readonly [string, FixtureLineScript]> = [
  ["dev@labbox", { kind: "measured", readyMs: 380, timesMs: [38, 41, 35, 44, 40, 39, 42, 37, 43, 40] }],
  ["dev@nuc.lan", { kind: "measured", readyMs: 450, timesMs: [140, 152, 148, 160, 155, 149, 151, 158, 146, 150] }],
  ["dev@slowlink", { kind: "measured", readyMs: 2600, timesMs: [310, 325, 298, 340, 330, 315, 322, 305, 318, 335] }],
  ["dev@deadlink", { kind: "unreachable", reason: "timeout", detail: "Connection timed out during banner exchange\nConnection to deadlink port 22 timed out" }],
  ["dev@gpu-lab", { kind: "unreachable", reason: "timeout", detail: "ssh: connect to host gpu-lab port 22: Operation timed out" }],
  [
    "dev@studio.example.ts.net",
    { kind: "measured", readyMs: 1900, timesMs: [255, 262, 248, 270, 258, 265, 251, 268, 260, 257], tailscale: { path: "relayed", via: "derp", region: "fra" } },
  ],
  ["dev@100.64.0.10", { kind: "measured", readyMs: 310, timesMs: [22, 25, 24, 21, 26, 23, 25, 24, 22, 27], tailscale: { path: "direct" } }],
  ["dev@studio", { kind: "measured", readyMs: 700, timesMs: [60, null, 72, 65, null, 70, 68, 66, 71, 64] }],
  ["alex@mac-mini", { kind: "measured", readyMs: 1200, timesMs: [90, null, null, 110, 95, null, 105, null, 100, 98] }],
  ["alex@relay.example.net:2222", { kind: "measured", readyMs: 900, timesMs: [170, 182, 176, 190, 185, 178, 181, 188, 175, 179] }],
  ["admin@nas.local", { kind: "no-echo", detail: "sh: 1: python3: not found" }],
  ["dev@relay.example.net:2223", { kind: "measured", readyMs: 950, timesMs: [176, 184, 171, 190, 179, 182, 175, 188, 177, 181] }],
  [
    "dev@labbox.example.ts.net",
    { kind: "measured", readyMs: 1700, timesMs: [248, 259, 251, 266, 255, 262, 249, 270, 257, 253], tailscale: { path: "relayed", via: "derp", region: "fra" } },
  ],
  ["dev@relay.example.net:2224", { kind: "measured", readyMs: 880, timesMs: [161, 168, 159, 172, 166, 163, 170, 158, 165, 167] }],
  ["dev@inviteteam-deadlink", { kind: "unreachable", reason: "timeout", detail: "Connection timed out during banner exchange\nConnection to inviteteam-deadlink port 22 timed out" }],
  ["dev@invite-relay.example.net:2231", { kind: "measured", readyMs: 920, timesMs: [168, 175, 171, 183, 177, 169, 180, 174, 172, 178] }],
  [
    "dev@inviteteam.example.ts.net",
    {
      kind: "unreachable",
      reason: "host-key-changed",
      detail: "Host key for orbita-line-teamhost has changed and you have requested strict checking.\nHost key verification failed.",
    },
  ],
  [
    "alex@mac-mini.example.ts.net",
    {
      kind: "unreachable",
      reason: "host-key-changed",
      detail:
        "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nHost key for orbita-line-mac-mini has changed and you have requested strict checking.\nHost key verification failed.",
    },
  ],
];

const DEFAULT_SCRIPT: FixtureLineScript = { kind: "measured", readyMs: 400, timesMs: [48, 52, 50, 55, 47, 51, 49, 53, 50, 52] };

export function fixtureLineScript(ssh: string): FixtureLineScript {
  const key = lineKey(ssh);
  return FIXTURE_LINES.find(([address]) => lineKey(address) === key)?.[1] ?? DEFAULT_SCRIPT;
}

export function fixtureLineResult(target: MeasureTarget, measuredAt: number): LineCheckDone {
  const script = fixtureLineScript(target.ssh);
  const base = { ssh: target.ssh, kind: target.kind, measuredAt };
  if (script.kind === "unreachable") return { ...base, outcome: "unreachable", reason: script.reason, detail: script.detail };
  if (script.kind === "no-echo") return { ...base, outcome: "no-echo", detail: script.detail };
  const summary = summarizeEchoes(script.timesMs);
  const tailscale = target.kind === "tailscale" ? (script.tailscale ?? { path: "unknown" }) : null;
  const sent = script.timesMs.length;
  return {
    ...base,
    outcome: "measured",
    readyMs: script.readyMs,
    sent,
    failed: summary.failed,
    timesMs: [...script.timesMs],
    medianMs: summary.medianMs,
    slowestMs: summary.slowestMs,
    end: "complete",
    tailscale,
    verdict: lineVerdict({ kind: target.kind, sent, failed: summary.failed, medianMs: summary.medianMs, slowestMs: summary.slowestMs, tailscale }),
  };
}

/** 连上之前至多停这么久（真的可能是好几秒，fixture 不让人干等） */
const FIXTURE_READY_CAP_MS = 1200;
/** 回得很快的也至少隔这么久出一个，看得出是一个一个来的 */
const FIXTURE_ECHO_MIN_MS = 90;

/**
 * 按表里的数一个一个给：先停「准备好」那么久（有上限），每次来回停它自己的毫秒数，丢了的停满一次的时限；
 * 连不上的停一会儿再说连不上。scale 把所有等待按比例缩放（测试用 0）
 */
export function fixtureMeasure(scale: number = 1): (target: MeasureTarget, signal: AbortSignal, onEcho?: (echo: LineEcho) => void) => Promise<LineCheckDone> {
  return (target, signal, onEcho) =>
    new Promise((resolve) => {
      const measuredAt = Date.now();
      const cancelled: LineCheckDone = { ssh: target.ssh, kind: target.kind, measuredAt, outcome: "cancelled" };
      if (signal.aborted) {
        resolve(cancelled);
        return;
      }
      const script = fixtureLineScript(target.ssh);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: LineCheckDone): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = (): void => {
        if (timer !== null) clearTimeout(timer);
        resolve(cancelled);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (script.kind !== "measured") {
        timer = setTimeout(() => finish(fixtureLineResult(target, measuredAt)), FIXTURE_LINE_DELAY_MS * scale);
        return;
      }
      const echo = (n: number): void => {
        if (n > script.timesMs.length) {
          finish(fixtureLineResult(target, measuredAt));
          return;
        }
        const ms = script.timesMs[n - 1] ?? null;
        timer = setTimeout(() => {
          onEcho?.({ n, ms });
          echo(n + 1);
        }, Math.max(ms ?? LINE_ECHO_TIMEOUT_MS, FIXTURE_ECHO_MIN_MS) * scale);
      };
      timer = setTimeout(() => echo(1), Math.min(script.readyMs, FIXTURE_READY_CAP_MS) * scale);
    });
}

export function fixtureLineTest(delayMs: number = FIXTURE_LINE_DELAY_MS / 2): (target: MeasureTarget) => Promise<LineTestResult> {
  return (target) =>
    new Promise((resolve) => {
      setTimeout(() => {
        const script = fixtureLineScript(target.ssh);
        resolve(script.kind === "unreachable" ? { ok: false, reason: script.reason, detail: script.detail } : { ok: true });
      }, delayMs).unref();
    });
}

export const FIXTURE_FAILOVER_AFTER_MS = 4000;

export function fixtureLinesDeps(options: {
  setup: RemoteSetupFixture;
  checks: LineCheckService;
  store: LineStore;
  pins: LinePins;
  onSwitched: (event: LineSwitchedEvent) => void;
  testDelayMs?: number;
}): LinesDeps {
  const { setup } = options;
  const computerOf = (address: string): string | null => {
    const found = setup.get().computers.find((computer) => sameLine(computer.ssh, address) || fixtureLines(computer.name).some((line) => sameLine(line.address, address)));
    return found === undefined ? null : machineOf(found.ssh);
  };
  return {
    computers: async () =>
      setup.get().computers.map((computer) => ({
        id: computer.id,
        home: computer.ssh,
        lines: fixtureLines(computer.name),
        helper: computer.roster !== null && computer.roster.lines === undefined && computer.roster.route !== undefined ? "route-only" : "lines",
      })),
    checks: options.checks,
    test: fixtureLineTest(options.testDelayMs),
    hostKeys: async (computerId) => {
      const computer = setup.get().computers.find((each) => each.id === computerId);
      return computer === undefined ? [] : [fixtureHostKeyLine(machineOf(computer.ssh))];
    },
    homeMatches: async () => true,
    offered: async (target): Promise<OfferedHostKey> => fixtureOfferedHostKey(target, computerOf(target) ?? undefined),
    add: async (computerId, choice) => {
      if (choice.kind === "relay") {
        const checked = setup.relayCheck(computerId, choice.relay);
        if (!checked.ok) return checked;
      }
      return setup.lineAdd(computerId, choice);
    },
    remove: (computerId, address) =>
      removeLineAndTunnel(
        {
          lines: async (id) => {
            const computer = setup.get().computers.find((each) => each.id === id);
            return computer === undefined ? [] : fixtureLines(computer.name);
          },
          remove: async (id, at) => setup.lineRemove(id, at),
          removeTunnel: async (id, relay) => setup.relayTunnelRemove(id, relay),
        },
        computerId,
        address,
      ),
    refresh: async () => undefined,
    store: options.store,
    pins: options.pins,
    onSwitched: (event) => {
      setup.lineSwitched(event.computerId);
      options.onSwitched(event);
    },
  };
}
