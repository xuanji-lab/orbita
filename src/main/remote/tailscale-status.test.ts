import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { LINE_TAILSCALE_TIMEOUT_MS } from "../../shared/remote-line.ts";
import type { LocalRunResult, LocalRunner } from "./local-run.ts";
import { readTailscalePath, tailscaleCandidates, tailscalePathFromStatus } from "./tailscale-status.ts";

/** 形状照 `tailscale status --json`（ipnstate.Status）：Peer 按节点公钥做键；Relay 恒是对方的 DERP 区域 */
function status(peer: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown {
  return {
    Version: "1.90.0",
    BackendState: "Running",
    Self: { DNSName: "laptop.example.ts.net.", TailscaleIPs: ["100.101.102.103"], CurAddr: "", Relay: "fra" },
    MagicDNSSuffix: "example.ts.net",
    Peer: {
      "nodekey:1111": { DNSName: "other.example.ts.net.", TailscaleIPs: ["100.70.0.9", "fd7a:115c:a1e0::9"], CurAddr: "192.168.1.9:41641", Relay: "nyc", Active: true },
      "nodekey:2222": {
        DNSName: "studio.example.ts.net.",
        HostName: "studio",
        TailscaleIPs: ["100.88.1.2", "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240"],
        Relay: "fra",
        Active: true,
        ...peer,
      },
    },
    ...extra,
  };
}

describe("Tailscale 的 JSON（L3）", () => {
  test("CurAddr 有值 = 直连（Relay 照样有值，不能拿它当中转）", () => {
    assert.deepEqual(tailscalePathFromStatus(status({ CurAddr: "203.0.113.7:41641" }), "studio.example.ts.net"), { path: "direct" });
  });

  test("CurAddr、PeerRelay 都空 = 走 DERP，带区域代码；区域读不出是 null", () => {
    assert.deepEqual(tailscalePathFromStatus(status({ CurAddr: "" }), "studio.example.ts.net"), { path: "relayed", via: "derp", region: "fra" });
    assert.deepEqual(tailscalePathFromStatus(status({ CurAddr: "", Relay: "" }), "studio.example.ts.net"), { path: "relayed", via: "derp", region: null });
    assert.deepEqual(tailscalePathFromStatus(status({ Relay: 7 }), "studio.example.ts.net"), { path: "relayed", via: "derp", region: null });
    assert.deepEqual(tailscalePathFromStatus(status({ Relay: "fra; rm -rf" }), "studio.example.ts.net"), { path: "relayed", via: "derp", region: null });
  });

  test("PeerRelay 有值 = 经另一台机器转（没有区域）", () => {
    assert.deepEqual(tailscalePathFromStatus(status({ PeerRelay: "100.70.0.9:7777:vni:3" }), "studio.example.ts.net"), { path: "relayed", via: "peer-relay", region: null });
  });

  test("按 TailscaleIPs（IPv4 / IPv6 展开比）或 DNSName（大小写、结尾的点不论）认这台", () => {
    const relayed = { path: "relayed", via: "derp", region: "fra" };
    assert.deepEqual(tailscalePathFromStatus(status({}), "100.88.1.2"), relayed);
    assert.deepEqual(tailscalePathFromStatus(status({}), "FD7A:115C:A1E0:AB12:4843:CD96:6258:B240"), relayed);
    assert.deepEqual(tailscalePathFromStatus(status({}), "Studio.Example.TS.NET."), relayed);
    assert.deepEqual(tailscalePathFromStatus(status({}), "100.70.0.9"), { path: "direct" });
    assert.deepEqual(tailscalePathFromStatus(status({}), "fd7a:115c:a1e0:0:0:0:0:9"), { path: "direct" });
  });

  test("看不出的一律 unknown：找不到这台、最近没往它发过包、没在跑 / 没登录、形状不对", () => {
    const unknown = { path: "unknown" };
    assert.deepEqual(tailscalePathFromStatus(status({}), "missing.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({}), "100.101.102.103"), unknown, "Self is not a peer");
    assert.deepEqual(tailscalePathFromStatus(status({ Active: false, CurAddr: "" }), "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({ Active: undefined }), "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({}, { BackendState: "NeedsLogin" }), "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({}, { BackendState: "Stopped" }), "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({}, { Peer: null }), "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({}, { Peer: ["x"] }), "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus(status({ TailscaleIPs: "100.88.1.2", DNSName: 5 }), "100.88.1.2"), unknown);
    assert.deepEqual(tailscalePathFromStatus(null, "studio.example.ts.net"), unknown);
    assert.deepEqual(tailscalePathFromStatus("garbage", "studio.example.ts.net"), unknown);
  });
});

function fakeRunner(outcomes: Record<string, Partial<LocalRunResult> | "throw">): { run: LocalRunner; calls: { file: string; args: readonly string[]; timeoutMs: number }[] } {
  const calls: { file: string; args: readonly string[]; timeoutMs: number }[] = [];
  const run: LocalRunner = (file, args, timeoutMs) => {
    calls.push({ file, args, timeoutMs });
    const outcome = outcomes[file];
    if (outcome === "throw") return Promise.reject(new Error("spawn failed"));
    const base: LocalRunResult = { code: null, stdout: "", stderr: "", timedOut: false, spawnError: `spawn ${file} ENOENT` };
    return Promise.resolve(outcome === undefined ? base : { ...base, spawnError: null, code: 0, ...outcome });
  };
  return { run, calls };
}

describe("找本机的 tailscale、只读一次（L3）", () => {
  const json = JSON.stringify(status({ CurAddr: "" }));

  test("候选：先 PATH，再 macOS 的应用包与常见位置、Windows 的 Program Files", () => {
    assert.deepEqual(tailscaleCandidates("darwin", {}), ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]);
    assert.deepEqual(tailscaleCandidates("win32", { ProgramFiles: "D:\\Apps\\" }), ["tailscale", "D:\\Apps\\Tailscale\\tailscale.exe", "C:\\Program Files\\Tailscale\\tailscale.exe"]);
    assert.deepEqual(tailscaleCandidates("win32", {}), ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"]);
    assert.equal(tailscaleCandidates("linux", {})[0], "tailscale");
  });

  test("只跑 status --json；PATH 上没有就试应用包里的，跑起来了就以它为准", async () => {
    const { run, calls } = fakeRunner({ "/Applications/Tailscale.app/Contents/MacOS/Tailscale": { stdout: json } });
    const path = await readTailscalePath("studio.example.ts.net", { run, platform: "darwin", env: {} });
    assert.deepEqual(path, { path: "relayed", via: "derp", region: "fra" });
    assert.deepEqual(calls.map((call) => call.file), ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]);
    assert.ok(calls.every((call) => call.args.join(" ") === "status --json"));
    assert.ok(calls.every((call) => call.timeoutMs <= LINE_TAILSCALE_TIMEOUT_MS && call.timeoutMs > 0));
    assert.equal(LINE_TAILSCALE_TIMEOUT_MS, 3000);
  });

  test("跑起来了但输出看不懂 / 超时：unknown，不再试别的位置", async () => {
    const garbage = fakeRunner({ tailscale: { stdout: "not json at all", code: 1 } });
    assert.deepEqual(await readTailscalePath("studio.example.ts.net", { run: garbage.run, platform: "darwin", env: {} }), { path: "unknown" });
    assert.equal(garbage.calls.length, 1);
    const slow = fakeRunner({ tailscale: { timedOut: true, code: null } });
    assert.deepEqual(await readTailscalePath("studio.example.ts.net", { run: slow.run, platform: "linux", env: {} }), { path: "unknown" });
    assert.equal(slow.calls.length, 1);
  });

  test("哪儿都没有（或起不来）：unknown，不抛", async () => {
    const none = fakeRunner({});
    assert.deepEqual(await readTailscalePath("studio.example.ts.net", { run: none.run, platform: "win32", env: {} }), { path: "unknown" });
    assert.equal(none.calls.length, 2);
    const throws = fakeRunner({ tailscale: "throw" });
    assert.deepEqual(await readTailscalePath("studio.example.ts.net", { run: throws.run, platform: "linux", env: {} }), { path: "unknown" });
  });

  test("3 秒是几个候选合起来的：时间用完就不再试", async () => {
    let now = 0;
    const calls: number[] = [];
    const run: LocalRunner = (_file, _args, timeoutMs) => {
      calls.push(timeoutMs);
      now += 1_600;
      return Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: "ENOENT" });
    };
    assert.deepEqual(await readTailscalePath("studio.example.ts.net", { run, platform: "darwin", env: {}, now: () => now }), { path: "unknown" });
    assert.deepEqual(calls, [3000, 1400]);
  });
});
