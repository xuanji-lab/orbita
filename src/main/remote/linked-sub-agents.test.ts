import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { fallbackModelsOf } from "../../shared/remote-cli-agents.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { linkedSubAgentsOf } from "./linked-sub-agents.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const HOME = "/home/dev";
const host = { claudePath: null, claudeConfigDir: null };
const models = fallbackModelsOf("claude-code");

function probeOf(extra: Partial<Reachable> = {}): Reachable {
  return {
    reachable: true,
    me: null,
    people: [],
    home: HOME,
    claudePath: `${HOME}/.local/bin/claude`,
    python3: true,
    os: "linux",
    loginDirs: [{ dir: `${HOME}/.claude`, state: "usable", expiresAt: null }],
    loginDir: { dir: `${HOME}/.claude`, state: "usable", expiresAt: null },
    ...extra,
  };
}

describe("linkedSubAgentsOf：开那一轮前说清 Claude Code 能不能接子会话（与选模型菜单同一个口径）", () => {
  test("装着、登录能用：usable，带型号；登录看不出也算能用", () => {
    const [agent] = linkedSubAgentsOf({ probe: probeOf(), host, models });
    assert.equal(agent?.state, "usable");
    assert.deepEqual(agent?.models.map((model) => model.id), ["default", "fable", "opus", "sonnet", "haiku"]);
    assert.equal(agent?.configDir, undefined, "the default login folder is not passed");
    const unknown = probeOf({ loginDirs: [{ dir: `${HOME}/.claude`, state: "unknown", expiresAt: null }], loginDir: { dir: `${HOME}/.claude`, state: "unknown", expiresAt: null } });
    assert.equal(linkedSubAgentsOf({ probe: unknown, host, models })[0]?.state, "usable");
  });

  test("登录过期（一个能用的登录目录都没有）：not-signed-in；没装：not-installed；连不上 / 没探过 / 没有 python3：unknown", () => {
    const expired = probeOf({ loginDirs: [{ dir: `${HOME}/.claude`, state: "expired", expiresAt: 1 }], loginDir: null });
    assert.equal(linkedSubAgentsOf({ probe: expired, host, models })[0]?.state, "not-signed-in");
    assert.equal(linkedSubAgentsOf({ probe: probeOf({ claudePath: null }), host, models })[0]?.state, "not-installed");
    assert.equal(linkedSubAgentsOf({ probe: null, host, models })[0]?.state, "unknown");
    assert.equal(linkedSubAgentsOf({ probe: { reachable: false, reason: "timeout", detail: "" }, host, models })[0]?.state, "unknown");
    assert.equal(linkedSubAgentsOf({ probe: probeOf({ python3: false }), host, models })[0]?.state, "unknown");
  });

  test("用户在设置里指定的可执行文件与登录目录照样带去（同应用起 Claude Code 的回合）", () => {
    const [agent] = linkedSubAgentsOf({ probe: probeOf(), host: { claudePath: "/opt/claude/bin/claude", claudeConfigDir: "/srv/claude-team" }, models });
    assert.equal(agent?.path, "/opt/claude/bin/claude");
    assert.equal(agent?.configDir, "/srv/claude-team");
    const [relative] = linkedSubAgentsOf({ probe: probeOf(), host: { claudePath: "bin/claude", claudeConfigDir: null }, models });
    assert.equal(relative?.path, undefined, "a relative path is not passed on");
  });
});
