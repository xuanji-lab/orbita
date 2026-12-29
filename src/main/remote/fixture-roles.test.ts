/** 名册是模块里的一份（FIXTURE_IDENTITIES），各个测试共用：改名册的放在后面，移除的放在最后。 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import type { CloudComputer, CloudMember, CloudProbe } from "../../shared/remote-setup.ts";
import { remoteFixture, RemoteSetupFixture } from "./fixture.ts";
import { childEnv } from "../../shared/test-env.test-util.ts";

function computer(fixture: RemoteSetupFixture, id: string): CloudComputer {
  const found = fixture.get().computers.find((c) => c.id === id);
  assert.ok(found !== undefined, id);
  return found;
}

function reachable(probe: CloudProbe): Extract<CloudProbe, { reachable: true }> {
  assert.ok(probe.reachable);
  return probe;
}

/** gpubox 上「论文写作」那一群人（同伴面板的多页签）：这里只核原来三个人的标记 */
const PAPER_TEAM = new Set(["Kai", "Lena", "Theo", "Rui", "阿宁", "一个名字特别长的合成测试队友", "Ines", "Noor"]);
function core<T extends { name: string }>(people: readonly T[]): T[] {
  return people.filter((p) => !PAPER_TEAM.has(p.name));
}

function marks(people: CloudMember[]): string[] {
  return people.map((p) => `${p.name}${p.manager ? " 管理员" : ""}${p.mayInvite ? " 可以邀请" : ""}${p.hasKey ? " 有钥" : ""}`);
}

test("几种互联电脑：管理员、成员（登录过期）、可以邀请的成员、还没起名；连不上的那台有上次看到的名单", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  const gpubox = reachable(fixture.probe({ id: "gpubox" }));
  assert.equal(gpubox.me?.name, "Alex Lin");
  assert.deepEqual(marks(core(gpubox.people)), ["Alex Lin 管理员 有钥", "jordan", "Sam Lee 可以邀请 有钥"]);
  assert.deepEqual(gpubox.people.filter((p) => PAPER_TEAM.has(p.name)).length, PAPER_TEAM.size);

  const mac = reachable(fixture.probe({ id: "mac-mini" }));
  assert.equal(mac.me?.name, "Alex Lin");
  assert.deepEqual(marks(mac.people), ["Alex Lin", "周航 管理员"]);
  assert.equal(mac.loginDir, null);

  const studio = reachable(fixture.probe({ id: "studio" }));
  assert.equal(studio.me?.name, "Alex Lin");
  assert.deepEqual(marks(studio.people), ["Alex Lin 可以邀请", "jordan", "Sam Lee 管理员"]);
  assert.equal(studio.claudePath, null);

  const labbox = reachable(fixture.probe({ id: "labbox" }));
  assert.equal(labbox.me, null);
  assert.deepEqual(labbox.people.filter((p) => p.manager).map((p) => p.name), ["周航"]);
  const renderBox = reachable(fixture.probe({ id: "render-box" }));
  assert.equal(renderBox.me, null);
  assert.equal(renderBox.people.length, 10);
  assert.deepEqual(renderBox.people.filter((p) => p.manager).map((p) => p.name), ["Kai"]);
  assert.ok(renderBox.people.some((p) => p.name === "一个名字特别长的合成测试队友"));

  const gpuLab = computer(fixture, "gpu-lab");
  assert.equal(fixture.probe({ id: "gpu-lab" }).reachable, false);
  assert.deepEqual(gpuLab.roster?.people.map((p) => [p.name, p.manager]), [["Alex Lin", false], ["Sam Lee", true]]);
  assert.deepEqual([gpubox.os, mac.os, studio.os, labbox.os, renderBox.os, reachable(fixture.probe({ id: "nas" })).os], ["linux", "macos", "linux", "linux", "unknown", "unknown"]);
  assert.equal(gpuLab.roster?.os, "linux");
});

test("名单的先后同助手（按名字的码位、再按 id）：换成中文环境的机器也一样，不按本机语言排", () => {
  const script = `import { RemoteSetupFixture } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "fixture.ts")).href)};
const fixture = new RemoteSetupFixture("full", "full");
const names = (id) => fixture.probe({ id }).people.map((p) => p.name);
process.stdout.write(JSON.stringify({ locale: Intl.Collator().resolvedOptions().locale, mac: names("mac-mini"), studio: names("studio") }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...childEnv(), LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8" } });
  assert.equal(run.status, 0, run.stderr);
  const seen = JSON.parse(run.stdout) as { locale: string; mac: string[]; studio: string[] };
  assert.deepEqual(seen.mac, ["Alex Lin", "周航"], seen.locale);
  assert.deepEqual(seen.studio, ["Alex Lin", "jordan", "Sam Lee"], seen.locale);
});

test("新加的互联电脑上第一个起名的人是管理员", () => {
  const fixture = new RemoteSetupFixture("full", "empty");
  const id = fixture.add({ name: "fresh", ssh: "dev@fresh-box", claudeConfigDir: null }).computers[0]?.id ?? "";
  assert.equal(computer(fixture, id).roster, null);
  const named = fixture.setName({ computerId: id, name: "Alex Lin" });
  assert.ok(named.ok);
  assert.deepEqual(reachable(fixture.probe({ id })).people.map((p) => [p.name, p.manager]), [["Alex Lin", true]]);
});

test("设上 / 去掉标记；最后一位管理员取消不了；两个标记互不牵连；没起名、连不上的拒", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  const sam = reachable(fixture.probe({ id: "gpubox" })).people.find((p) => p.name === "Sam Lee")?.id ?? "";
  const me = reachable(fixture.probe({ id: "gpubox" })).me?.id ?? "";
  const promoted = fixture.setMark({ computerId: "gpubox", personId: sam, mark: "manager", value: true });
  assert.ok(promoted.ok);
  assert.deepEqual(marks(core(promoted.people)), ["Alex Lin 管理员 有钥", "jordan", "Sam Lee 管理员 可以邀请 有钥"]);
  const demoted = fixture.setMark({ computerId: "gpubox", personId: sam, mark: "manager", value: false });
  assert.ok(demoted.ok);
  assert.deepEqual(marks(core(demoted.people)), ["Alex Lin 管理员 有钥", "jordan", "Sam Lee 可以邀请 有钥"]);
  const last = fixture.setMark({ computerId: "gpubox", personId: me, mark: "manager", value: false });
  assert.ok(!last.ok && last.failure === "last-manager");
  const revoked = fixture.setMark({ computerId: "gpubox", personId: sam, mark: "invite", value: false });
  assert.ok(revoked.ok);
  assert.deepEqual(marks(core(revoked.people)), ["Alex Lin 管理员 有钥", "jordan", "Sam Lee 有钥"]);
  assert.ok(fixture.setMark({ computerId: "gpubox", personId: sam, mark: "invite", value: true }).ok);
  const labboxPerson = reachable(fixture.probe({ id: "labbox" })).people[0]?.id ?? "";
  const unnamed = fixture.setMark({ computerId: "labbox", personId: labboxPerson, mark: "manager", value: true });
  assert.ok(!unnamed.ok && unnamed.failure === "no-name");
  const offline = fixture.setMark({ computerId: "gpu-lab", personId: me, mark: "invite", value: true });
  assert.ok(!offline.ok && offline.failure === "offline");
  const macPeople = reachable(fixture.probe({ id: "mac-mini" })).people;
  const zhou = macPeople.find((p) => p.name === "周航")?.id ?? "";
  const stale = fixture.setMark({ computerId: "mac-mini", personId: zhou, mark: "manager", value: false });
  assert.ok(!stale.ok && stale.failure === "not-manager", JSON.stringify(stale));
  const staleRemove = fixture.removePerson({ computerId: "mac-mini", personId: zhou });
  assert.ok(!staleRemove.ok && staleRemove.failure === "not-manager", JSON.stringify(staleRemove));
  assert.deepEqual(marks(reachable(fixture.probe({ id: "mac-mini" })).people), marks(macPeople));
});

test("移除：Sam Lee 记着公钥 → 删了钥匙；jordan 没记 → 只去掉名字；人数跟着少；不能移除自己；过去的会话照样署名", () => {
  const fixture = new RemoteSetupFixture("full", "full");
  const people = reachable(fixture.probe({ id: "gpubox" })).people;
  const sam = people.find((p) => p.name === "Sam Lee")?.id ?? "";
  const jordan = people.find((p) => p.name === "jordan")?.id ?? "";
  const me = reachable(fixture.probe({ id: "gpubox" })).me?.id ?? "";
  const self = fixture.removePerson({ computerId: "gpubox", personId: me });
  assert.ok(!self.ok && self.failure === "self");
  const notePeople = (): string[][] =>
    remoteFixture("full", Date.now())
      .workspaces.filter((w) => w.host === "gpubox")
      .map((w) => (w.notes?.people ?? []).map((p) => p.name));
  assert.ok(notePeople().some((names) => names.includes("Sam Lee")));
  const removedSam = fixture.removePerson({ computerId: "gpubox", personId: sam });
  assert.ok(removedSam.ok);
  assert.deepEqual(removedSam.keys, { state: "deleted", count: 1 });
  assert.deepEqual(core(computer(fixture, "gpubox").roster?.people ?? []).map((p) => p.name), ["Alex Lin", "jordan"]);
  // 工作区那边的名单也跟着少了他（留言只能给名单上的人：他的会话只剩那一行）
  assert.ok(notePeople().every((names) => !names.includes("Sam Lee")), JSON.stringify(notePeople()));
  const removedJordan = fixture.removePerson({ computerId: "gpubox", personId: jordan });
  assert.ok(removedJordan.ok);
  assert.deepEqual(removedJordan.keys, { state: "none-recorded" });
  assert.deepEqual(core(removedJordan.people).map((p) => p.name), ["Alex Lin"]);
  const again = fixture.removePerson({ computerId: "gpubox", personId: sam });
  assert.ok(!again.ok && again.failure === "not-found");
  const authors = remoteFixture("full", Date.now())
    .workspaces.filter((w) => w.host === "gpubox")
    .flatMap((w) => w.sessions)
    .map((s) => s.author?.name ?? null);
  assert.ok(authors.includes("Sam Lee"), JSON.stringify(authors));
});
