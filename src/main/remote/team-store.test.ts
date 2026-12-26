import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { localTeamRecord, parseTeamStore, provisionalComputerId, renameLocal, sameRecord, serializeTeamStore, teamsView, type TeamStoreFile } from "./team-store.ts";

const ME = { id: "a".repeat(32), name: "Alex" };
const WRITER = "pc-000000000001";

function store(): TeamStoreFile {
  const record = localTeamRecord({ name: "Lab", me: ME, keys: [], writer: WRITER, now: 10, id: "tm-0000000000000001" });
  return { teams: [{ record, me: ME.id, hosts: {}, seenAt: null, writer: WRITER, invites: [] }] };
}

describe("本机的团队缓存", () => {
  test("写出去读回来一样；坏条目丢掉，不认识的版本当空", () => {
    const file = store();
    assert.deepEqual(parseTeamStore(JSON.parse(serializeTeamStore(file))), file);
    assert.deepEqual(parseTeamStore({ v: 2, teams: file.teams }), { teams: [] });
    assert.deepEqual(parseTeamStore({ v: 1, teams: [{ record: { v: 1, id: "nope" } }, ...file.teams] }).teams.length, 1);
  });

  test("还没有电脑的团队在本机改名：计数加一，内容变了", () => {
    const record = store().teams[0]?.record;
    assert.ok(record !== undefined);
    const renamed = renameLocal(record, "Lab 2", WRITER, 20);
    assert.equal(sameRecord(record, renamed), false);
    assert.deepEqual(renamed["clock"], { [WRITER]: 5 });
    assert.equal(sameRecord(record, JSON.parse(JSON.stringify(record)) as typeof record), true);
  });

  test("页面看到的：缓存里的团队 + 还没归到团队的旧互联电脑（provisional，成员取本机记着的名册）", () => {
    const view = teamsView(
      store(),
      [{ id: "cloud-x", name: "gpubox", ssh: "dev@gpubox", me: { id: "b".repeat(32), name: "Sam" } }],
      new Map([["cloud-x", [{ id: "c".repeat(32), name: "Zhou", manager: true, mayInvite: false, hasKey: true }]]]),
      new Map(),
    );
    assert.deepEqual(view.teams.map((team) => [team.name, team.provisional === true]), [
      ["gpubox", true],
      ["Lab", false],
    ]);
    const old = view.teams[0];
    assert.equal(old?.id, "pv-cloud-x");
    assert.deepEqual(old?.members.map((m) => [m.name, m.role]), [
      ["Sam", "member"],
      ["Zhou", "manager"],
    ]);
    assert.equal(old?.computers[0]?.id, provisionalComputerId("cloud-x"));
    assert.equal(view.teams[1]?.me, ME.id);
  });

  test("缓存里指着已经不在 remote.json 里的本机 id：那台当本机还没有（not-set-up）", () => {
    const file = store();
    const team = file.teams[0];
    assert.ok(team !== undefined);
    team.record = { ...team.record, computers: [{ id: "pc-00000000000a", addedAt: 1, name: { v: "gpubox", c: WRITER, n: 9, t: 1 } }] };
    team.hosts = { "pc-00000000000a": "cloud-gone" };
    const view = teamsView(file, [], new Map(), new Map());
    assert.deepEqual(view.teams[0]?.computers.map((c) => [c.localId, c.contact.state]), [[null, "not-set-up"]]);
  });
});
