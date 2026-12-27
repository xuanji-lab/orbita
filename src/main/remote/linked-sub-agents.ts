/**
 * 在那台电脑上开 Orbita 的一轮之前，按它最近一次的探测说清：哪些命令行智能体能接子会话（shared/linked-sub.ts）。
 * 能不能用与选模型菜单同一个口径（claudeCodeUsableOf）：登录看不出也算能用，明确过期 / 一个能用的登录目录都没有不算。
 * 起它用的可执行文件与登录目录同应用起 Claude Code 的回合；型号表是那边的 Claude Code 自己报的（问不到用备用表）
 */
import { isLinkedSubModelId, type LinkedSubAgent, type LinkedSubModel } from "../../shared/linked-sub.ts";
import type { AgentModels } from "../../shared/remote-cli-agents.ts";
import { claudeCodeUsableOf } from "../../shared/remote-links.ts";
import type { CloudProbe } from "../../shared/remote-setup.ts";
import { claudeConfigDirOf } from "./cli-agents.ts";
import type { RemoteHostConfig } from "./config.ts";

function modelsOf(models: AgentModels): LinkedSubModel[] {
  return models.models.filter((model) => isLinkedSubModelId(model.id)).map((model) => ({ id: model.id, levels: [...model.levels], isDefault: model.isDefault }));
}

export function linkedSubAgentsOf(input: { probe: CloudProbe | null; host: Pick<RemoteHostConfig, "claudePath" | "claudeConfigDir">; models: AgentModels }): LinkedSubAgent[] {
  const models = modelsOf(input.models);
  const probe = input.probe !== null && input.probe.reachable ? input.probe : null;
  if (probe === null || !probe.python3) return [{ id: "claude-code", state: "unknown", models }];
  if (probe.claudePath === null) return [{ id: "claude-code", state: "not-installed", models }];
  if (!claudeCodeUsableOf(probe)) return [{ id: "claude-code", state: "not-signed-in", models }];
  const configDir = claudeConfigDirOf(input.host, probe);
  const path = input.host.claudePath;
  return [
    {
      id: "claude-code",
      state: "usable",
      ...(path !== null && path.startsWith("/") ? { path } : {}),
      ...(configDir === null ? {} : { configDir }),
      models,
    },
  ];
}
