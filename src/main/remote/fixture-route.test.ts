/** 线路表是模块里的一份，改线路的测试放在最后。 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { RemoteSetupFixture } from "./fixture.ts";

function reachable(probe: CloudProbe): Extract<CloudProbe, { reachable: true }> {
  assert.ok(probe.reachable);
  return probe;
}

const RELAY = { host: "relay.example.net", port: 2222, account: "tunnel" };

test("各台读回来的线路；连不上的那台用本机记着的那份", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  assert.deepEqual(reachable(fixture.probe({ id: "studio" })).route, { kind: "tailscale", address: "dev@studio.example.ts.net" });
  assert.equal(reachable(fixture.probe({ id: "mac-mini" })).route?.kind, "relay");
  assert.equal(reachable(fixture.probe({ id: "gpubox" })).route, null);
  assert.equal(reachable(fixture.probe({ id: "lab-pc" })).route, null);
  assert.equal(reachable(fixture.probe({ id: "nuc" })).route, null);
  assert.equal(fixture.probe({ id: "gpu-lab" }).reachable, false);
  assert.deepEqual(fixture.get().computers.find((c) => c.id === "gpu-lab")?.roster?.route, { kind: "direct", address: "dev@gpu-lab" });
});

test("密码登录：lab-pc 第一轮还开着（一秒内连问两遍也是）、过一会再查一次就关了；gpubox 问不出来；其余只收密钥", () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const fixture = new RemoteSetupFixture("full", "full");
  assert.deepEqual(fixture.authMethods("lab-pc"), { state: "on", methods: ["publickey", "password"] });
  mock.timers.tick(200);
  assert.deepEqual(fixture.authMethods("lab-pc"), { state: "on", methods: ["publickey", "password"] });
  mock.timers.tick(5000);
  assert.deepEqual(fixture.authMethods("lab-pc"), { state: "off", methods: ["publickey"] });
  mock.timers.reset();
  assert.equal(fixture.authMethods("gpubox").state, "unknown");
  assert.deepEqual(fixture.authMethods("studio"), { state: "off", methods: ["publickey"] });
  assert.equal(fixture.authMethods("gpu-lab").state, "unknown");
});

test("还没存下的地址问登录方式：只收密钥的、还收密码的、问不出来的", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  assert.deepEqual(fixture.authMethodsAt("dev@nokey-nopassword"), { state: "off", methods: ["publickey"] });
  assert.deepEqual(fixture.authMethodsAt("dev@nokey-box"), { state: "on", methods: ["publickey", "password"] });
  assert.deepEqual(fixture.authMethodsAt("alice@127.0.0.1:9"), { state: "on", methods: ["publickey", "password"] });
  assert.equal(fixture.authMethodsAt("dev@studio").state, "unknown");
});

test("不是管理员定不了线路", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  const result = fixture.setRoute("nuc", { kind: "direct", address: "dev@nuc.lan" });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? null : result.failure, "not-manager");
  assert.equal(reachable(fixture.probe({ id: "nuc" })).route, null);
});

test("试一次：lab-pc 还收密码登录时不试（password-on），不存；查过一轮、关掉之后才试", () => {
  mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  const fixture = new RemoteSetupFixture("full", "full");
  assert.equal(fixture.relayTest("lab-pc", RELAY).outcome, "password-on");
  assert.equal(reachable(fixture.probe({ id: "lab-pc" })).route, null);
  assert.equal(fixture.authMethods("lab-pc").state, "on");
  mock.timers.tick(5000);
  assert.equal(fixture.authMethods("lab-pc").state, "off");
  assert.equal(fixture.relayTest("lab-pc", { ...RELAY, host: "refuse.example.net" }).outcome, "refused");
  mock.timers.reset();
});

test("试一次：拒绝、没回应、解析不了、对面不是它，都不存线路；草稿还在", () => {
  mock.timers.enable({ apis: ["Date"], now: 3_000_000 });
  const fixture = new RemoteSetupFixture("full", "full");
  fixture.authMethods("lab-pc");
  mock.timers.tick(5000);
  fixture.authMethods("lab-pc");
  mock.timers.reset();
  fixture.saveRelayDraft("lab-pc", { host: "refuse.example.net", port: "2222", account: "tunnel" });
  const outcomes = ["refuse", "silent", "nohost", "other"].map((name) => fixture.relayTest("lab-pc", { ...RELAY, host: `${name}.example.net` }).outcome);
  assert.deepEqual(outcomes, ["refused", "timeout", "not-found", "mismatch"]);
  assert.equal(reachable(fixture.probe({ id: "lab-pc" })).route, null);
  assert.deepEqual(fixture.relayDrafts(), { "lab-pc": { host: "refuse.example.net", port: "2222", account: "tunnel", sshPort: "" } });
});

test("试一次对上了才存成中转站（地址是 <登录用户>@<中转站>:<端口>），草稿删掉；直接连 / Tailscale 选了就存", () => {
  mock.timers.enable({ apis: ["Date"], now: 4_000_000 });
  const fixture = new RemoteSetupFixture("full", "full");
  fixture.authMethods("lab-pc");
  mock.timers.tick(5000);
  fixture.authMethods("lab-pc");
  mock.timers.reset();
  fixture.saveRelayDraft("lab-pc", { host: "relay.example.net", port: "2222", account: "tunnel" });
  const result = fixture.relayTest("lab-pc", RELAY);
  assert.equal(result.outcome, "match");
  const route = { kind: "relay", address: "dev@relay.example.net:2222", relay: RELAY };
  assert.deepEqual(result.outcome === "match" ? result.route : null, route);
  assert.deepEqual(reachable(fixture.probe({ id: "lab-pc" })).route, route);
  assert.deepEqual(fixture.relayDrafts(), {});

  const set = fixture.setRoute("gpubox", { kind: "tailscale", address: "dev@100.64.0.10" });
  assert.equal(set.ok, true);
  assert.deepEqual(reachable(fixture.probe({ id: "gpubox" })).route, { kind: "tailscale", address: "dev@100.64.0.10" });
});
