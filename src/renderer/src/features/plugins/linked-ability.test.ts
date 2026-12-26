import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PluginView } from "../../../../shared/plugin.ts";
import type { CloudComputer } from "../../../../shared/remote-setup.ts";
import type { CloudTeam, CloudTeams } from "../../../../shared/remote-team.ts";
import { isInterconnectView, linkedAbilityState } from "./linked-ability.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";

function view(over: Partial<PluginView> = {}): PluginView {
  return {
    id: "plugin:interconnect",
    name: "互联",
    origin: "plugin",
    description: "",
    author: null,
    version: null,
    license: null,
    scope: { kind: "global" },
    placement: { kind: "global" },
    contents: { skills: 1, mcp: 0, scripts: false },
    skills: [],
    workflow: [],
    io: { reads: [], writes: [] },
    external: [],
    board: null,
    tuned: false,
    mcp: [],
    unsupported: [],
    config: [],
    conflicts: [],
    problems: [],
    install: { source: { kind: "builtin" }, root: "/r", dataDir: "/d", installedAt: 0, updatedAt: 0 },
    location: null,
    ...over,
  };
}

const computer = (id: string, name: string): CloudComputer => ({ id, name, ssh: `lab@${name}.example`, claudeConfigDir: null, me: null, roster: null });

function teams(): CloudTeams {
  const team: CloudTeam = {
    id: "t1",
    name: "Lab",
    members: [],
    computers: [{ id: "tc1", name: "gpu-box", account: "lab", addresses: ["lab@gpu-box.example"], localId: "c1", contact: { state: "not-set-up" } }],
    removals: [],
    conflicts: [],
    invites: [],
    me: null,
    seenAt: null,
  };
  return { teams: [team] };
}

describe("能力页上「互联」那一条", () => {
  test("认得出是内置的「互联」；同名的外来插件、别的内置条目不算", () => {
    assert.equal(isInterconnectView(view()), true);
    assert.equal(isInterconnectView(view({ install: { source: { kind: "folder", path: "/x" }, root: "/r", dataDir: "/d", installedAt: 0, updatedAt: 0 } as never })), false);
    assert.equal(isInterconnectView(view({ id: "plugin:terminal" })), false);
  });

  test("停用（范围 off，或工作区名单是空的）：说停用了，不管有没有电脑", () => {
    assert.deepEqual(linkedAbilityState(view({ scope: { kind: "off" } }), [computer("c1", "gpu-box")], teams()), { kind: "off" });
    assert.deepEqual(linkedAbilityState(view({ scope: { kind: "workspaces", ids: [] } }), [], null), { kind: "off" });
  });

  test("开着：还在读、一台都没有、一台一行（名字 · 团队；认不出团队是 null）", () => {
    assert.deepEqual(linkedAbilityState(view(), null, null), { kind: "loading" });
    assert.deepEqual(linkedAbilityState(view({ scope: { kind: "workspaces", ids: ["w1"] } }), [], teams()), { kind: "none" });
    assert.deepEqual(linkedAbilityState(view(), [computer("c1", "gpu-box"), computer("c2", "mini")], teams()), {
      kind: "list",
      rows: [
        { id: "c1", name: "gpu-box", team: "Lab" },
        { id: "c2", name: "mini", team: null },
      ],
    });
  });

  test("两种语言的文案都有：停用时说工具不注册、没有电脑指到 设置 › 互联", () => {
    for (const t of [zh, en]) {
      const p = t.plugins;
      for (const text of [p.linkedTitle, p.linkedHint, p.linkedNoTeam, p.linkedOff, p.linkedNone, p.linkedOpen, p.linkedLoading, p.linkedTeam("Lab")]) assert.notEqual(text, "");
      assert.ok(p.linkedTeam("Lab").includes("Lab"));
    }
    assert.match(zh.plugins.linkedNone, /设置 › 互联/);
    assert.match(en.plugins.linkedNone, /Settings › Interconnect/);
    assert.match(zh.plugins.linkedOff, /不/);
  });
});
