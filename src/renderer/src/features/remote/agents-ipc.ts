/** 「智能体」页向主进程要的几样：版本、更新与它的状态、开始登录。页面只经这里调 */
import { api } from "../../api";
import type {
  AgentSignInStartArgs,
  AgentSignInStartResult,
  AgentUpdateArgs,
  AgentUpdateEntry,
  AgentUpdateResult,
  AgentVersions,
  AgentVersionsArgs,
} from "../../../../shared/remote-cli-agents.ts";

type Off = () => void;

export interface AgentsIpc {
  versions: (args: AgentVersionsArgs) => Promise<AgentVersions>;
  update: (args: AgentUpdateArgs) => Promise<AgentUpdateResult>;
  updateSeen: (args: AgentUpdateArgs) => Promise<void>;
  updateStates: () => Promise<AgentUpdateEntry[]>;
  signInStart: (args: AgentSignInStartArgs) => Promise<AgentSignInStartResult>;
  onVersions: (listener: (versions: AgentVersions) => void) => Off;
  onUpdate: (listener: (entry: AgentUpdateEntry) => void) => Off;
}

export const agentsIpc: AgentsIpc = {
  versions: (args) => api.remoteAgents.versions(args),
  update: (args) => api.remoteAgents.update(args),
  updateSeen: (args) => api.remoteAgents.updateSeen(args),
  updateStates: () => api.remoteAgents.updateStates(),
  signInStart: (args) => api.remoteAgents.signInStart(args),
  onVersions: (listener) => api.remoteAgents.onVersions(listener),
  onUpdate: (listener) => api.remoteAgents.onUpdate(listener),
};
