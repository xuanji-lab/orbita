import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { computerFacts } from "./linked-computers.ts";
import { linkedAgentFacts, linkedPlaceOf } from "./linked-place.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const probe: Reachable = {
  reachable: true,
  me: null,
  people: [],
  home: "/home/dev",
  claudePath: "/home/dev/.local/bin/claude",
  python3: true,
  os: "linux",
  loginDirs: [{ dir: "/home/dev/.claude", state: "usable", expiresAt: null }],
  loginDir: { dir: "/home/dev/.claude", state: "usable", expiresAt: null },
  agents: { tools: ["codex", "kimi"], runner: false, paths: { codex: "/home/dev/.local/bin/codex" } },
};

describe("linkedPlaceOf：按最近一次探测说那台电脑", () => {
  test("名字、系统、地址里的账号、家目录，四种智能体各一行，按固定顺序", () => {
    assert.deepEqual(linkedPlaceOf({ name: "gpubox", ssh: "dev@gpubox:2222" }, probe), {
      computer: "gpubox",
      os: "linux",
      account: "dev",
      home: "/home/dev",
      agents: [
        { id: "claude-code", present: true, path: "/home/dev/.local/bin/claude", loggedIn: true },
        { id: "codex", present: true, path: "/home/dev/.local/bin/codex" },
        { id: "kimi", present: true },
        { id: "antigravity", present: false },
      ],
    });
  });

  test("地址没写登录名：账号是 null，不从家目录猜", () => {
    assert.equal(linkedPlaceOf({ name: "gpubox", ssh: "gpubox" }, probe).account, null);
  });

  test("没探过、连不上：四种全是「不知道」，系统 unknown，没有家目录", () => {
    for (const unknown of [null, { reachable: false, reason: "timeout", detail: "" } as const]) {
      const place = linkedPlaceOf({ name: "gpubox", ssh: "dev@gpubox" }, unknown);
      assert.equal(place.os, "unknown");
      assert.equal(place.home, null);
      assert.deepEqual(
        place.agents.map((fact) => fact.present),
        [null, null, null, null],
      );
      assert.equal(place.agents[0]?.loggedIn, null);
    }
  });

  test("Claude Code 的登录：候选全过期 = 没登录；看不出 / 没有候选 / 没有 python3 = 不知道；没装（有 python3 才确知）", () => {
    const expired = { dir: "/home/dev/.claude", state: "expired", expiresAt: 1 } as const;
    assert.deepEqual(linkedAgentFacts({ ...probe, loginDirs: [expired], loginDir: null })[0], { id: "claude-code", present: true, path: "/home/dev/.local/bin/claude", loggedIn: false });
    assert.equal(linkedAgentFacts({ ...probe, loginDir: { ...expired } })[0]?.loggedIn, false);
    assert.equal(linkedAgentFacts({ ...probe, loginDir: { dir: "/x", state: "unknown", expiresAt: null } })[0]?.loggedIn, null);
    assert.equal(linkedAgentFacts({ ...probe, loginDirs: [], loginDir: null })[0]?.loggedIn, null);
    assert.equal(linkedAgentFacts({ ...probe, python3: false })[0]?.loggedIn, null);
    assert.deepEqual(linkedAgentFacts({ ...probe, claudePath: null })[0], { id: "claude-code", present: false, loggedIn: null });
    assert.deepEqual(linkedAgentFacts({ ...probe, claudePath: null, python3: false })[0], { id: "claude-code", present: null, loggedIn: null });
  });

  test("探测没看智能体（旧的、合成数据里没写）：另三种是「不知道」，不是「没装」", () => {
    const { agents: _agents, ...without } = probe;
    assert.deepEqual(
      linkedAgentFacts(without).slice(1).map((fact) => fact.present),
      [null, null, null],
    );
  });
});

describe("linked_computers 每台带同一份智能体事实", () => {
  const computer = { id: "c1", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, me: null, roster: null };
  test("这次连不上：用上一次连上时看到的", () => {
    const facts = computerFacts({ computer, probe: { reachable: false, reason: "timeout", detail: "" }, lastReachable: probe, teams: null, snapshot: null, ownModel: false });
    assert.deepEqual(facts.agents, linkedAgentFacts(probe));
    assert.equal(facts.agents?.[1]?.path, "/home/dev/.local/bin/codex");
  });
  test("从没探到过：全是不知道", () => {
    const facts = computerFacts({ computer, probe: null, teams: null, snapshot: null, ownModel: false });
    assert.deepEqual(facts.agents?.map((fact) => fact.present), [null, null, null, null]);
  });
});
