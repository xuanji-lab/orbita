/**
 * 一个命令行智能体「更新」的状态 → 页面上的字。电脑卡的「智能体」页与选模型那张卡共用这一份，
 * 所以只给字和按钮能不能按，不管放在哪一行、哪个位置。
 */
import type { LinkedAgentId } from "../../../../shared/remote-agent.ts";
import type { AgentUpdateRefusal, AgentUpdateState } from "../../../../shared/remote-cli-agents.ts";
import type { Messages } from "../../messages-en.ts";

/** 没有自己的非交互更新命令：按「更新」开终端跑安装那一行 */
const MANUAL_AGENTS: readonly LinkedAgentId[] = ["kimi", "antigravity"];

export interface AgentUpdateInput {
  agent: LinkedAgentId;
  state: AgentUpdateState;
  /** 最近一次按下去被拒的原因；再按一次、或状态变了，调用方清掉 */
  refusal: AgentUpdateRefusal | null;
  /** 会话快照里这台电脑上有会话正在跑一轮 */
  busy: boolean;
}

export type AgentUpdateAction = "update" | "terminal";

export interface AgentUpdateWords {
  /** 关于更新的那一句；null = 没什么要说，照常只说版本 */
  status: string | null;
  /** true = 这一句顶替版本号：它自己带着版本（已更新到、已是最新），或此刻不该说版本（有会话在跑） */
  replacesVersion: boolean;
  button: { label: string; enabled: boolean; action: AgentUpdateAction };
  /** 没更新成：一整句，和那边的原话（可能为空） */
  failure: { sentence: string; detail: string } | null;
}

export function agentUpdateManual(agent: LinkedAgentId, refusal: AgentUpdateRefusal | null): boolean {
  return MANUAL_AGENTS.includes(agent) || refusal === "manual";
}

/** 按钮从一开始就按最宽的那个字排：字换了，键不挪 */
export function agentUpdateLabels(t: Messages): string[] {
  const u = t.cloud.agentUpdate;
  return [u.update, u.running, u.retry];
}

export function agentUpdateWords(input: AgentUpdateInput, t: Messages): AgentUpdateWords {
  const u = t.cloud.agentUpdate;
  const { state, refusal } = input;
  const action: AgentUpdateAction = agentUpdateManual(input.agent, refusal) ? "terminal" : "update";
  const idle = (enabled: boolean, status: string | null, replacesVersion: boolean): AgentUpdateWords => ({
    status,
    replacesVersion,
    button: { label: u.update, enabled, action },
    failure: null,
  });
  if (state.state === "running") return { status: null, replacesVersion: false, button: { label: u.running, enabled: false, action }, failure: null };
  if (state.state === "updated") return idle(false, state.to === null ? u.updatedNoVersion : u.updated(state.to), true);
  if (state.state === "current") return idle(false, state.version === null ? u.currentNoVersion : u.current(state.version), true);
  const busy = input.busy || refusal === "busy";
  if (state.state === "failed") {
    return {
      status: busy ? u.busy : u.failed,
      replacesVersion: busy,
      button: { label: u.retry, enabled: !busy, action },
      failure: { sentence: u.failedSentence(t.cloud.cards.agentPick.name[input.agent]), detail: state.detail },
    };
  }
  if (busy) return idle(false, u.busy, true);
  if (refusal === "unreachable" || refusal === "not-found") return idle(true, u.unreachable, false);
  if (refusal === "not-installed") return idle(true, u.notInstalled, false);
  return idle(true, null, false);
}
