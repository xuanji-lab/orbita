import { ipcRenderer } from "electron";
import {
  remoteCliAgentChannels,
  remoteCliAgentPushChannels,
  type AgentModelsArgs,
  type AgentModelsResult,
  type AgentSignInStartArgs,
  type AgentSignInStartResult,
  type AgentUpdateArgs,
  type AgentUpdateEntry,
  type AgentUpdateResult,
  type AgentVersions,
  type AgentVersionsArgs,
} from "../../shared/remote-cli-agents.ts";

function on<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T): void => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

export const remoteAgentsApi = {
  /** 回已经知道的版本，同时在后台再问一次；问完经 onVersions 给一份整的 */
  versions: (args: AgentVersionsArgs): Promise<AgentVersions> => ipcRenderer.invoke(remoteCliAgentChannels.versions, args),
  /** 开始了就回 running，结果经 onUpdate 推；这一台这一个已经在更新时回那一次 */
  update: (args: AgentUpdateArgs): Promise<AgentUpdateResult> => ipcRenderer.invoke(remoteCliAgentChannels.update, args),
  /** 跑完的结果看过了：回 idle */
  updateSeen: (args: AgentUpdateArgs): Promise<void> => ipcRenderer.invoke(remoteCliAgentChannels.updateSeen, args),
  /** 不是 idle 的那些（页面打开时读一次，之后跟着 onUpdate） */
  updateStates: (): Promise<AgentUpdateEntry[]> => ipcRenderer.invoke(remoteCliAgentChannels.updateStates),
  models: (args: AgentModelsArgs): Promise<AgentModelsResult> => ipcRenderer.invoke(remoteCliAgentChannels.models, args),
  /** 为某个智能体开登录终端时说一声；说不上不挡终端 */
  signInStart: (args: AgentSignInStartArgs): Promise<AgentSignInStartResult> => ipcRenderer.invoke(remoteCliAgentChannels.signInStart, args),
  onVersions: (listener: (versions: AgentVersions) => void): (() => void) => on(remoteCliAgentPushChannels.versions, listener),
  onUpdate: (listener: (entry: AgentUpdateEntry) => void): (() => void) => on(remoteCliAgentPushChannels.update, listener),
  onModels: (listener: (models: AgentModelsResult) => void): (() => void) => on(remoteCliAgentPushChannels.models, listener),
};
