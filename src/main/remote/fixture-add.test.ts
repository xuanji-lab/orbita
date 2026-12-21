/**
 * 一条路添加云电脑的 fixture（2026-12-21）：每一种状态都能按 SSH 地址确定地走到，不连网、不碰本机 ~/.ssh；
 * 回的形状与真实一支相同（契约里的 CloudProbe / CloudHostKeyScan / …）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isCanonicalPublicKey, parsePublicKey, type CloudProbe } from "../../shared/remote-setup.ts";
import { RemoteSetupFixture } from "./fixture.ts";

const draft = (ssh: string) => ({ draft: { name: ssh, ssh, claudeConfigDir: null } });
const summary = (probe: CloudProbe): string =>
  probe.reachable
    ? `ok python3=${String(probe.python3)} claude=${String(probe.claudePath !== null)} login=${probe.loginDir?.state ?? "none"}`
    : probe.reason;

test("每种状态都有一个地址：不接受钥、第一次连、钥变了、缺 Claude Code / python3、登录过期 / 看不出、找不到、超时、通了", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.deepEqual(
    ["dev@nokey-box", "alice@labbox", "dev@nolocalkey-box", "dev@newhost", "dev@changedhost", "dev@noclaude-box", "dev@nopython-box", "dev@expired-box", "dev@unknownlogin-box", "dev@nohost", "dev@old-box", "dev@team-server"].map((ssh) => summary(fixture.probe(draft(ssh)))),
    [
      "no-key",
      "no-key",
      "no-key",
      "host-key",
      "host-key-changed",
      "ok python3=true claude=false login=usable",
      "ok python3=false claude=true login=none",
      "ok python3=true claude=true login=none",
      "ok python3=true claude=true login=unknown",
      "not-found",
      "timeout",
      "ok python3=true claude=true login=usable",
    ],
  );
});

test("本机没有密钥（连过 nolocalkey）：公钥为空，生成一把之后才有；已有时生成回 exists", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.equal(fixture.localKeys().length, 1);
  const exists = fixture.generateKey();
  assert.equal(exists.ok ? "ok" : exists.failure, "exists");
  fixture.probe(draft("dev@nolocalkey-box"));
  assert.deepEqual(fixture.localKeys(), []);
  const made = fixture.generateKey();
  assert.ok(made.ok);
  assert.ok(parsePublicKey(made.key.line).ok);
  assert.deepEqual(fixture.localKeys(), [made.key]);
});

test("第一次连：读出指纹，确认之后再连就通了；token 只能用一次；钥变了的不给 token", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const scan = fixture.hostKeyScan("dev@newhost");
  assert.ok(scan.ok);
  assert.match(scan.key.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "host-key");
  assert.deepEqual(fixture.hostKeyTrust(scan.key.token), { ok: true });
  assert.equal(fixture.hostKeyTrust(scan.key.token).ok, false);
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "ok python3=true claude=true login=usable");
  const changed = fixture.hostKeyScan("dev@changedhost");
  assert.equal(changed.ok ? "ok" : changed.failure, "changed");
});

test("邀请消息里的指纹 = 同事第一次连那台主机时看到的指纹（同一台 fixture 主机）", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const scan = fixture.hostKeyScan("dev@newhost");
  assert.ok(scan.ok);
  fixture.hostKeyTrust(scan.key.token);
  const settings = fixture.add({ name: "newhost", ssh: "dev@newhost", claudeConfigDir: null });
  const id = settings.computers.find((c) => c.ssh === "dev@newhost")?.id ?? "";
  assert.deepEqual(fixture.hostFingerprints(id), [{ type: "ssh-ed25519", fingerprint: scan.key.fingerprint }]);
  // 不同主机，指纹不同
  const other = fixture.hostKeyScan("dev@newhost-2");
  assert.ok(other.ok);
  assert.notEqual(other.key.fingerprint, scan.key.fingerprint);
});

test("邀请同事：第一次 added，再加同一把（别的注释）是 already；连不上的、没有 python3 的不加", () => {
  const fixture = new RemoteSetupFixture("full", null);
  const key = fixture.localKeys()[0]?.line ?? "";
  assert.ok(isCanonicalPublicKey(key));
  assert.deepEqual(fixture.authorizeKey({ computerId: "labbox", key }), { ok: true, added: true });
  assert.deepEqual(fixture.authorizeKey({ computerId: "labbox", key: key.replace(/ alex@laptop$/, " sam@laptop") }), { ok: true, added: false });
  const offline = fixture.authorizeKey({ computerId: "gpu-lab", key });
  assert.equal(offline.ok ? "ok" : offline.failure, "offline");
  const noPython = fixture.authorizeKey({ computerId: "nas", key });
  assert.equal(noPython.ok ? "ok" : noPython.failure, "invalid");
  assert.deepEqual(fixture.hostFingerprints("gpu-lab"), []);
});

test("teambox：名册里已经有 Alex Lin 与 Sam Lee（演查重与「这是我」）", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const settings = fixture.add({ name: "teambox", ssh: "dev@teambox", claudeConfigDir: null });
  const id = settings.computers[0]?.id ?? "";
  const probe = fixture.probe({ id });
  assert.ok(probe.reachable);
  assert.deepEqual(probe.people.map((p) => p.name).sort(), ["Alex Lin", "Sam Lee"]);
  assert.equal(probe.me, null);
  const taken = fixture.setName({ computerId: id, name: "sam lee" });
  assert.equal(taken.ok ? "ok" : taken.failure, "taken");
});
