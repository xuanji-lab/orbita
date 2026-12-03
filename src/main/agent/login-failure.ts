/**
 * OAuth 续期失败（登录失效）→ 结构化失败。**纯函数**，不 import electron，
 * 所以「给界面的到底是什么」能被 `node --test` 直接盯住。
 *
 * 句子不在这里写（界面文案只由 renderer 的 messages 表拼）；这里只给：
 * - `provider`：目录里的服务商名（Claude / Kimi Code…）；
 * - `detail`：技术原话。嵌套失败（Claude token 端点）自己也是结构化失败
 *   （`provider-oauth-token-*`），翻成「码 + 参数」——不能把 `ui-failure:{…}`
 *   这串 JSON 带进界面句子。
 *
 * 唯一的调用点是 `agent/ipc.ts` 的 `resolveProviderSecrets`：那一个出口之后的
 * 每个消费者（开轮 / 换模型 / 专注 / 家务活 / 迁移的招呼检查）都拿到同一个码。
 */
import { uiFailureOf, uiFailureText, type UiFailure } from "../../shared/failure.ts";

export function agentLoginExpired(provider: string, cause: unknown): UiFailure {
  const nested = uiFailureOf(cause);
  return {
    code: "agent-login-expired",
    provider,
    detail: nested !== null ? uiFailureText(nested) : cause instanceof Error ? cause.message : String(cause),
  };
}
