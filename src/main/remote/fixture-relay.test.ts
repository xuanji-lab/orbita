/** 线路表是模块里的一份：这里只给 lab-pc 加、删线路 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRelayPublicKey } from "../../shared/remote-relay.ts";
import { fixtureMeasure, fixtureLinesDeps } from "./line-fixture.ts";
import { LinePins } from "./line-pins.ts";
import { LineCheckService } from "./line-service.ts";
import { LineStore } from "./line-store.ts";
import { RemoteSetupFixture } from "./fixture.ts";

const RELAY = { host: "relay.example.net", port: 2240, account: "tunnel" };

/** lab-pc 第一轮还收密码登录，过一会再问就关了 */
function passwordOff(fixture: RemoteSetupFixture): void {
  mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
  fixture.authMethods("lab-pc");
  mock.timers.tick(5000);
  assert.equal(fixture.authMethods("lab-pc").state, "off");
  mock.timers.reset();
}

test("钥匙：第一次生成（规范的一行公钥），再要还是那一把；旧助手 unavailable、不是管理员 not-manager", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  const first = fixture.relayKey("lab-pc");
  assert.ok(first.ok && first.created);
  assert.equal(parseRelayPublicKey(first.publicKey), first.publicKey);
  assert.match(first.publicKey, / orbita-relay$/);
  assert.deepEqual(fixture.relayKey("lab-pc"), { ok: true, publicKey: first.publicKey, created: false });
  const old = fixture.relayKey("studio");
  assert.equal(old.ok ? "ok" : old.failure, "unavailable");
  const nuc = fixture.relayKey("nuc");
  assert.equal(nuc.ok ? "ok" : nuc.failure, "not-manager");
});

test("edge-box 是我管的旧助手：钥匙、转发都 unavailable，草稿照样能存能读", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  passwordOff(fixture);
  for (const result of [fixture.relayKey("edge-box"), fixture.relayTunnelInstall("edge-box", RELAY, 22), fixture.relayTunnelStatus("edge-box")]) {
    assert.equal(result.ok ? "ok" : result.failure, "unavailable");
  }
  fixture.saveRelayDraft("edge-box", { host: "relay.example.net", port: "2222", account: "orbita", sshPort: "", marks: { sent: true } });
  assert.deepEqual(fixture.relayDrafts()["edge-box"], { host: "relay.example.net", port: "2222", account: "orbita", sshPort: "", marks: { sent: true } });
});

test("转发：还收密码不装；问不出来不装；没钥匙 no-key；装上了在跑；同样再装不算改动", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  mock.timers.enable({ apis: ["Date"], now: 6_000_000 });
  const blocked = fixture.relayTunnelInstall("lab-pc", RELAY, 22);
  assert.equal(blocked.ok ? "ok" : blocked.failure, "password-on");
  mock.timers.reset();
  const unknown = fixture.relayTunnelInstall("gpubox", RELAY, 22);
  assert.equal(unknown.ok ? "ok" : unknown.failure, "password-unknown");
  passwordOff(fixture);
  const noKey = fixture.relayTunnelInstall("lab-pc", RELAY, 22);
  assert.equal(noKey.ok ? "ok" : noKey.failure, "no-key");
  assert.ok(fixture.relayKey("lab-pc").ok);
  const target = { relay: RELAY, relaySshPort: 22, sshdPort: 22 };
  assert.deepEqual(fixture.relayTunnelInstall("lab-pc", RELAY, 22), { ok: true, changed: true, tunnel: { state: "running", target, atBoot: true } });
  assert.deepEqual(fixture.relayTunnelInstall("lab-pc", RELAY, 22), { ok: true, changed: false, tunnel: { state: "running", target, atBoot: true } });
  const otherAccount = fixture.relayTunnelInstall("lab-pc", { ...RELAY, account: "fwd" }, 22);
  assert.equal(otherAccount.ok && otherAccount.changed, true, "同一个中转站与端口、换了账号，不是装着的那一个");
  assert.ok(fixture.relayTunnelInstall("lab-pc", RELAY, 22).ok);
  assert.deepEqual(fixture.relayTunnelStatus("lab-pc"), { ok: true, tunnel: { state: "running", target, atBoot: true } });
});

test("转发：中转站不让连（denied / refuse / busy）是 not-connected 带原话；nosystemd 是 unsupported、什么都不装", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  passwordOff(fixture);
  assert.ok(fixture.relayKey("lab-pc").ok);
  const denied = fixture.relayTunnelInstall("lab-pc", { ...RELAY, host: "denied.example.net" }, 22);
  assert.ok(denied.ok && denied.tunnel.state === "not-connected");
  assert.equal(denied.tunnel.detail, "tunnel@denied.example.net: Permission denied (publickey).");
  const busy = fixture.relayTunnelInstall("lab-pc", { ...RELAY, host: "busy.example.net" }, 22);
  assert.ok(busy.ok && busy.tunnel.state === "not-connected" && busy.tunnel.detail.includes("remote port forwarding failed for listen port 2240"));
  const unsupported = fixture.relayTunnelInstall("lab-pc", { ...RELAY, host: "nosystemd.example.net" }, 22);
  assert.deepEqual(unsupported, { ok: true, changed: false, tunnel: { state: "unsupported", reason: "no-user-manager", detail: "Failed to connect to bus: No medium found" } });
  const status = fixture.relayTunnelStatus("lab-pc");
  assert.ok(status.ok && status.tunnel.state === "not-connected", "装不了的那一次没有换掉已经装着的");
});

test("删中转站那条线路：连带删掉指向它的转发，钥匙留着；删别的线路不碰转发", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-fixture-relay-"));
  try {
    const fixture = new RemoteSetupFixture("full", "full");
    passwordOff(fixture);
    const deps = fixtureLinesDeps({
      setup: fixture,
      checks: new LineCheckService({ computer: async () => null, measure: fixtureMeasure(0) }),
      store: new LineStore({ path: null }),
      pins: new LinePins({ dir: join(dir, "pins") }),
      onSwitched: () => undefined,
      testDelayMs: 1,
    });
    const key = fixture.relayKey("lab-pc");
    assert.ok(key.ok);
    assert.ok((await deps.add("lab-pc", { kind: "direct", address: "dev@192.168.1.20" })).ok);
    assert.ok((await deps.add("lab-pc", { kind: "relay", relay: RELAY })).ok);
    assert.ok((await deps.add("lab-pc", { kind: "tailscale", address: "dev@lab-pc.example.ts.net" })).ok);
    assert.ok(fixture.relayTunnelInstall("lab-pc", RELAY, 22).ok);
    assert.ok((await deps.remove("lab-pc", "dev@lab-pc.example.ts.net")).ok);
    const kept = fixture.relayTunnelStatus("lab-pc");
    assert.equal(kept.ok ? kept.tunnel.state : kept.failure, "running");
    assert.ok((await deps.remove("lab-pc", "dev@relay.example.net:2240")).ok);
    assert.deepEqual(fixture.relayTunnelStatus("lab-pc"), { ok: true, tunnel: { state: "absent" } });
    assert.deepEqual(fixture.relayKey("lab-pc"), { ok: true, publicKey: key.publicKey, created: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
