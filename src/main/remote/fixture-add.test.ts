/** 每一种状态都能按 SSH 地址确定地走到，不连网、不碰本机 ~/.ssh。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isCanonicalPublicKey, isHostFingerprint, parsePublicKey, type CloudProbe } from "../../shared/remote-setup.ts";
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

test("Mac 上的两种：没装命令行工具（没有能用的 python3）、登录在钥匙串里（看不出）；系统都是 macos", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const got = ["dev@macnopython-box", "dev@macunknown-box"].map((ssh) => {
    const probe = fixture.probe(draft(ssh));
    return probe.reachable ? `${summary(probe)} os=${probe.os}` : probe.reason;
  });
  assert.deepEqual(got, ["ok python3=false claude=true login=none os=macos", "ok python3=true claude=true login=unknown os=macos"]);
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
  const keys = fixture.hostFingerprints(id);
  assert.deepEqual(keys.map((k) => k.type), ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"]);
  assert.equal(keys[0]?.fingerprint, scan.key.fingerprint);
  assert.ok(keys.every((k) => isHostFingerprint(k.fingerprint)));
  assert.equal(new Set(keys.map((k) => k.fingerprint)).size, 3);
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

test("trustfails：指纹读得出，确认时写不进 known_hosts（failed，原话是那个错误）；接着连还是第一次连", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.equal(summary(fixture.probe(draft("dev@trustfails"))), "host-key");
  const scan = fixture.hostKeyScan("dev@trustfails");
  assert.ok(scan.ok);
  assert.deepEqual(fixture.hostKeyTrust(scan.key.token), {
    ok: false,
    failure: "failed",
    detail: "EACCES: permission denied, open '/Users/alex/.ssh/known_hosts'",
  });
  assert.equal(summary(fixture.probe(draft("dev@trustfails"))), "host-key");
});

test("truststuck：写进去了、核对没找到（recheck 写明文件与名字），接着连却还是第一次连", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.equal(summary(fixture.probe(draft("dev@truststuck"))), "host-key");
  const scan = fixture.hostKeyScan("dev@truststuck");
  assert.ok(scan.ok);
  const trust = fixture.hostKeyTrust(scan.key.token);
  assert.ok(trust.ok);
  assert.match(trust.recheck ?? "", /^wrote the host key for truststuck to \/Users\/alex\/\.ssh\/known_hosts, but ssh-keygen -F truststuck -f .* did not find it there afterwards$/);
  const again = fixture.probe(draft("dev@truststuck"));
  assert.equal(summary(again), "host-key");
  assert.ok(!again.reachable && again.detail.includes("Host key verification failed."));
});

test("recheckmiss：写进去了、核对没找到（带 recheck），接着连却通了", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.equal(summary(fixture.probe(draft("dev@recheckmiss"))), "host-key");
  const scan = fixture.hostKeyScan("dev@recheckmiss");
  assert.ok(scan.ok);
  const trust = fixture.hostKeyTrust(scan.key.token);
  assert.ok(trust.ok && trust.recheck !== undefined);
  assert.equal(summary(fixture.probe(draft("dev@recheckmiss"))), "ok python3=true claude=true login=usable");
});

test("newhost：确认之后记下了、核对找得到（不带 recheck），接着连就通了", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const scan = fixture.hostKeyScan("dev@newhost");
  assert.ok(scan.ok);
  assert.deepEqual(fixture.hostKeyTrust(scan.key.token), { ok: true });
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "ok python3=true claude=true login=usable");
});

test("slowlink：第一条 ssh 交换版本串时超时，自动再试的那条通了；newhost-slowlink 再试之后是第一次连", async () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.equal(summary(await fixture.userProbe(draft("dev@slowlink"), 0)), "ok python3=true claude=true login=usable");
  assert.equal(summary(await fixture.userProbe(draft("dev@newhost-slowlink"), 0)), "host-key");
});

test("deadlink：每条都交换版本串时超时，报 timeout，原话是那两行", async () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const probe = await fixture.userProbe(draft("dev@deadlink"), 0);
  assert.deepEqual(probe, {
    reachable: false,
    reason: "timeout",
    detail: "Connection timed out during banner exchange\nConnection to deadlink port 22 timed out",
  });
  assert.equal(summary(fixture.probe(draft("dev@deadlink"))), "timeout");
});

test("打开页面时自己测的那一次（automatic）：只跑一条、不再试——slowlink 的卡说连不上（线路慢），deadlink 也是；人手点的再试才通", async () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const idOf = (ssh: string) => fixture.add({ name: ssh, ssh, claudeConfigDir: null }).computers.find((c) => c.ssh === ssh)?.id ?? "";
  const slowId = idOf("dev@slowlink");
  const deadId = idOf("dev@deadlink");
  const banner = (host: string) => ({ reachable: false, reason: "timeout", detail: `Connection timed out during banner exchange\nConnection to ${host} port 22 timed out` });
  assert.deepEqual(await fixture.userProbe({ id: slowId, automatic: true }, 0), banner("slowlink"));
  assert.deepEqual(await fixture.userProbe({ id: deadId, automatic: true }, 0), banner("deadlink"));
  assert.equal(summary(await fixture.userProbe({ id: slowId }, 0)), "ok python3=true claude=true login=usable");
  assert.deepEqual(await fixture.userProbe({ id: deadId }, 0), banner("deadlink"));
  assert.deepEqual(await fixture.userProbe({ ...draft("dev@slowlink"), automatic: true }, 0), banner("slowlink"));
});

test("打开页面时自己测的那一次只停一条的工夫，人手点的停两条", async () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const id = fixture.add({ name: "dead", ssh: "dev@deadlink", claudeConfigDir: null }).computers.find((c) => c.ssh === "dev@deadlink")?.id ?? "";
  let started = Date.now();
  await fixture.userProbe({ id, automatic: true }, 100);
  const automatic = Date.now() - started;
  started = Date.now();
  await fixture.userProbe({ id }, 100);
  const clicked = Date.now() - started;
  assert.ok(automatic >= 95 && automatic < 190, String(automatic));
  assert.ok(clicked >= 195, String(clicked));
});

test("别的地址与已有的互联电脑：userProbe 同 probe，不停", async () => {
  const fixture = new RemoteSetupFixture("full", null);
  const started = Date.now();
  assert.equal(summary(await fixture.userProbe(draft("dev@team-server"))), "ok python3=true claude=true login=usable");
  assert.deepEqual(await fixture.userProbe({ id: "gpu-lab" }), fixture.probe({ id: "gpu-lab" }));
  assert.ok(Date.now() - started < 1_000);
});

test("地址带端口（2026-12-24）：每种状态带上 :2201 走的是同一屏（portbox 以外）", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const addresses = ["dev@nokey-box", "alice@labbox", "dev@newhost", "dev@changedhost", "dev@noclaude-box", "dev@nopython-box", "dev@nohost", "dev@old-box", "dev@team-server"];
  assert.deepEqual(
    addresses.map((ssh) => summary(fixture.probe(draft(`${ssh}:2201`)))),
    addresses.map((ssh) => summary(fixture.probe(draft(ssh)))),
  );
  const timeout = fixture.probe(draft("dev@old-box:2201"));
  assert.ok(!timeout.reachable && timeout.detail.includes("port 2201"), JSON.stringify(timeout));
});

test("地址带端口：确认过的指纹按 [主机]:端口 记——确认 newhost:2201 之后它通了，newhost 与 newhost:2202 还要确认；指纹只看主机", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const scan = fixture.hostKeyScan("dev@newhost:2201");
  assert.ok(scan.ok);
  const plain = fixture.hostKeyScan("dev@newhost");
  assert.ok(plain.ok);
  assert.equal(scan.key.fingerprint, plain.key.fingerprint);
  assert.deepEqual(fixture.hostKeyTrust(scan.key.token), { ok: true });
  assert.equal(summary(fixture.probe(draft("dev@newhost:2201"))), "ok python3=true claude=true login=usable");
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "host-key");
  assert.equal(summary(fixture.probe(draft("dev@newhost:2202"))), "host-key");
});

test("portbox：只在 2201 上有 ssh——dev@portbox:2201 通了，不写端口与别的端口拒绝连接，原话里是那个端口", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  assert.equal(summary(fixture.probe(draft("dev@portbox:2201"))), "ok python3=true claude=true login=usable");
  const plain = fixture.probe(draft("dev@portbox"));
  assert.deepEqual(plain, { reachable: false, reason: "refused", detail: "ssh: connect to host portbox port 22: Connection refused" });
  const other = fixture.probe(draft("dev@portbox:2202"));
  assert.deepEqual(other, { reachable: false, reason: "refused", detail: "ssh: connect to host portbox port 2202: Connection refused" });
});

test("贴邀请（2026-12-24）：确认时带上邀请里的指纹——三把里有读出来的那把就记下；都不是就 mismatch、不记，接着连还是第一次连", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const other = fixture.hostKeyScan("dev@otherhost");
  assert.ok(other.ok);
  const wrong = fixture.hostKeyScan("dev@newhost");
  assert.ok(wrong.ok);
  const refused = fixture.hostKeyTrust(wrong.key.token, [other.key.fingerprint]);
  assert.equal(refused.ok ? "ok" : refused.failure, "mismatch");
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "host-key");
  const right = fixture.hostKeyScan("dev@newhost");
  assert.ok(right.ok);
  assert.deepEqual(fixture.hostKeyTrust(right.key.token, [other.key.fingerprint, right.key.fingerprint]), { ok: true });
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "ok python3=true claude=true login=usable");
});

test("贴邀请：空的指纹列表不是「不核对」——mismatch、不记", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const scan = fixture.hostKeyScan("dev@newhost");
  assert.ok(scan.ok);
  const refused = fixture.hostKeyTrust(scan.key.token, []);
  assert.equal(refused.ok ? "ok" : refused.failure, "mismatch");
  assert.equal(summary(fixture.probe(draft("dev@newhost"))), "host-key");
});

test("本机早就记着的主机按邀请核对：写的是它自己的指纹才一致；别人的 → mismatch；norecord / 没确认过的 → unknown；空列表 → mismatch", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const own = fixture.hostKeyScan("dev@labserver");
  const stranger = fixture.hostKeyScan("dev@otherhost");
  assert.ok(own.ok && stranger.ok);
  assert.deepEqual(fixture.hostKeyRecorded("dev@labserver", [stranger.key.fingerprint, own.key.fingerprint]), { kind: "match" });
  assert.equal(fixture.hostKeyRecorded("dev@labserver", [stranger.key.fingerprint]).kind, "mismatch");
  assert.equal(fixture.hostKeyRecorded("dev@labserver", []).kind, "mismatch");
  assert.equal(fixture.hostKeyRecorded("dev@norecord", [own.key.fingerprint]).kind, "unknown");
  assert.equal(fixture.hostKeyRecorded("dev@newhost", [own.key.fingerprint]).kind, "unknown");
});

test("waitkey：过了主机指纹之后 20 秒内是 no-key，之后通了；newhost-waitkey 先是第一次连", () => {
  let now = 1_000_000;
  const fixture = new RemoteSetupFixture("full", "empty", () => undefined, () => now);
  assert.equal(summary(fixture.probe(draft("dev@waitkey"))), "no-key");
  now += 19_000;
  assert.equal(summary(fixture.probe(draft("dev@waitkey"))), "no-key");
  now += 1_000;
  assert.equal(summary(fixture.probe(draft("dev@waitkey"))), "ok python3=true claude=true login=usable");
  assert.equal(summary(fixture.probe(draft("dev@newhost-waitkey"))), "host-key");
  now += 60_000; // 卡在第一次连的时候不算等钥的时间
  const scan = fixture.hostKeyScan("dev@newhost-waitkey");
  assert.ok(scan.ok);
  fixture.hostKeyTrust(scan.key.token);
  assert.equal(summary(fixture.probe(draft("dev@newhost-waitkey"))), "no-key");
  now += 20_000;
  assert.equal(summary(fixture.probe(draft("dev@newhost-waitkey"))), "ok python3=true claude=true login=usable");
});

test("起好名字才加上（addNamed）：之前名单里没有它；名字被占不加；teambox 的草稿就带着名册、可以认领；加过的地址不重复加", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const teambox = { name: "teambox", ssh: "dev@teambox", claudeConfigDir: null };
  const probe = fixture.probe({ draft: teambox });
  assert.ok(probe.reachable);
  assert.deepEqual(probe.people.map((p) => p.name), ["Alex Lin", "Sam Lee"]);
  assert.deepEqual(fixture.get().computers, []);
  const taken = fixture.addNamed({ draft: teambox, identity: { name: "SAM LEE" } });
  assert.equal(taken.ok ? "ok" : taken.failure, "taken");
  assert.deepEqual(fixture.get().computers, []);
  const alex = probe.people.find((p) => p.name === "Alex Lin");
  assert.ok(alex !== undefined);
  const adopted = fixture.addNamed({ draft: teambox, identity: { personId: alex.id } });
  assert.ok(adopted.ok);
  assert.deepEqual(adopted.settings.computers.map((c) => [c.name, c.ssh, c.me?.name]), [["teambox", "dev@teambox", "Alex Lin"]]);
  const again = fixture.addNamed({ draft: { ...teambox, ssh: "dev@teambox:22" }, identity: { name: "x" } });
  assert.equal(again.ok ? "ok" : again.failure, "invalid");
  const fresh = fixture.addNamed({ draft: { name: "teambox", ssh: "dev@team-server", claudeConfigDir: null }, identity: { name: "小林" } });
  assert.ok(fresh.ok);
  assert.deepEqual(fresh.settings.computers.map((c) => [c.name, c.me?.name]), [["teambox", "Alex Lin"], ["teambox-2", "小林"]]);
  const offline = fixture.addNamed({ draft: { name: "x", ssh: "dev@nokey-box", claudeConfigDir: null }, identity: { name: "小林" } });
  assert.equal(offline.ok ? "ok" : offline.failure, "offline");
});

test("团队账号：刚建好的（orbita- 开头）没有 Claude Code、没登录过、名册是空的", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const fresh = fixture.probe(draft("orbita-0123abcd@newteam-box"));
  assert.ok(fresh.reachable);
  assert.equal(fresh.claudePath, null);
  assert.deepEqual(fresh.loginDirs, []);
  assert.deepEqual(fresh.people, []);
});
