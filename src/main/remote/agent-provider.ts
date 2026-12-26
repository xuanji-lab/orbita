/**
 * 用自己的模型往互联电脑上发话时，主进程按 id 装配那家服务：菜单（remotePickerPlan）不列的这里同样拒——
 * 订阅登录的（令牌不该离开这台电脑）、地址指着本机回环的（在互联电脑上指的是它自己）、关着的、没有这个型号的。
 */
import type { ProviderSecrets } from "../../shared/agent-ipc.ts";
import { knownProviderOf } from "../../shared/known-providers.ts";
import { isProviderEnabled, type ProviderDto } from "../../shared/provider.ts";
import { isLoopbackUrl } from "../../shared/remote-agent.ts";
import type { AgentProviderResolution } from "./chat-service.ts";

/** 不能带去互联电脑的原因；null = 能 */
export function agentProviderRefusal(dto: ProviderDto | undefined, modelId: string): string | null {
  if (dto === undefined) return "this model service is no longer configured";
  if (!isProviderEnabled(dto)) return `${dto.displayName} is turned off in Model services`;
  if (dto.auth.scheme === "oauth") return `${dto.displayName} signs in with a subscription, which stays on this computer`;
  if (isLoopbackUrl(dto.endpoint.baseUrl)) return `${dto.displayName} points at this computer itself`;
  if (!dto.models.declared.some((model) => model.id === modelId)) return `${dto.displayName} has no model ${modelId}`;
  return null;
}

export async function resolveAgentProvider(
  list: () => Promise<ProviderDto[]>,
  resolveSecrets: (providerId: string) => Promise<ProviderSecrets>,
  providerId: string,
  modelId: string,
): Promise<AgentProviderResolution> {
  const dto = (await list()).find((provider) => provider.id === providerId);
  const refusal = agentProviderRefusal(dto, modelId);
  if (refusal !== null || dto === undefined) return { ok: false, detail: refusal ?? "unknown model service" };
  try {
    const secrets = await resolveSecrets(providerId);
    return { ok: true, secrets, label: { name: dto.displayName, kind: knownProviderOf(dto).id } };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
