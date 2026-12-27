import { BrowserWindow, ipcMain } from "electron";
import {
  isAgentModelsArgs,
  isAgentSignInStartArgs,
  isAgentUpdateArgs,
  isAgentVersionsArgs,
  remoteCliAgentChannels,
  remoteCliAgentPushChannels,
  type AgentModelsResult,
  type AgentSignInStartResult,
  type AgentUpdateEntry,
  type AgentUpdateResult,
  type AgentVersions,
} from "../../shared/remote-cli-agents.ts";
import type { CliAgentsBackend, CliAgentsPush } from "./cli-agents.ts";

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

export const cliAgentsBroadcast: CliAgentsPush = {
  versions: (versions) => broadcast(remoteCliAgentPushChannels.versions, versions),
  update: (entry) => broadcast(remoteCliAgentPushChannels.update, entry),
  models: (models) => broadcast(remoteCliAgentPushChannels.models, models),
};

export function registerCliAgentsIpc(backend: CliAgentsBackend): void {
  ipcMain.handle(remoteCliAgentChannels.versions, (_event, raw: unknown): Promise<AgentVersions> => {
    if (!isAgentVersionsArgs(raw)) throw new Error("invalid agent-versions args");
    return backend.versions(raw);
  });
  ipcMain.handle(remoteCliAgentChannels.update, (_event, raw: unknown): Promise<AgentUpdateResult> => {
    if (!isAgentUpdateArgs(raw)) throw new Error("invalid agent-update args");
    return backend.update(raw);
  });
  ipcMain.handle(remoteCliAgentChannels.updateSeen, (_event, raw: unknown): void => {
    if (!isAgentUpdateArgs(raw)) throw new Error("invalid agent-update-seen args");
    backend.updateSeen(raw);
  });
  ipcMain.handle(remoteCliAgentChannels.updateStates, (): AgentUpdateEntry[] => backend.updateStates());
  ipcMain.handle(remoteCliAgentChannels.models, (_event, raw: unknown): Promise<AgentModelsResult> => {
    if (!isAgentModelsArgs(raw)) throw new Error("invalid agent-models args");
    return backend.models(raw);
  });
  ipcMain.handle(remoteCliAgentChannels.signInStart, (_event, raw: unknown): Promise<AgentSignInStartResult> => {
    if (!isAgentSignInStartArgs(raw)) throw new Error("invalid sign-in-start args");
    return backend.signInStart(raw);
  });
}
