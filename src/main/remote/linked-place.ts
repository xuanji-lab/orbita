/**
 * 在那台电脑上开一轮之前，按它最近一次的探测说清它在哪、以谁的身份、那个账号下有哪些命令行智能体。
 * 只读探测结果，不为它另连一次；探测没看过的一律是 null（不知道）
 */
import { LINKED_AGENT_IDS, type LinkedAgentFact, type LinkedAgentId, type LinkedPlace } from "../../shared/remote-agent.ts";
import { parseSshAddress, type CloudAgentTool, type CloudProbe } from "../../shared/remote-setup.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const TOOL_OF: Readonly<Record<Exclude<LinkedAgentId, "claude-code">, CloudAgentTool>> = { codex: "codex", kimi: "kimi", antigravity: "antigravity" };

function claudeLoggedIn(probe: Reachable): boolean | null {
  if (!probe.python3) return null;
  const login = probe.loginDir;
  if (login === null) return probe.loginDirs.length > 0 ? false : null;
  return login.state === "usable" ? true : login.state === "expired" ? false : null;
}

function claudeFact(probe: Reachable | null): LinkedAgentFact {
  if (probe === null) return { id: "claude-code", present: null, loggedIn: null };
  if (probe.claudePath === null) return { id: "claude-code", present: probe.python3 ? false : null, loggedIn: null };
  return { id: "claude-code", present: true, ...(probe.claudePath.startsWith("/") ? { path: probe.claudePath } : {}), loggedIn: claudeLoggedIn(probe) };
}

export function linkedAgentFacts(probe: CloudProbe | null): LinkedAgentFact[] {
  const reached = probe !== null && probe.reachable ? probe : null;
  return LINKED_AGENT_IDS.map((id): LinkedAgentFact => {
    if (id === "claude-code") return claudeFact(reached);
    const found = reached?.agents;
    if (found === undefined) return { id, present: null };
    const tool = TOOL_OF[id];
    const path = found.paths?.[tool];
    return { id, present: found.tools.includes(tool), ...(path === undefined ? {} : { path }) };
  });
}

export function linkedPlaceOf(computer: { name: string; ssh: string }, probe: CloudProbe | null): LinkedPlace {
  const parsed = parseSshAddress(computer.ssh);
  const reached = probe !== null && probe.reachable ? probe : null;
  return {
    computer: computer.name,
    os: reached?.os ?? "unknown",
    account: parsed.ok ? parsed.address.user : null,
    home: reached !== null && reached.home.startsWith("/") ? reached.home : null,
    agents: linkedAgentFacts(probe),
  };
}
