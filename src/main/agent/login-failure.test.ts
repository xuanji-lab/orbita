import { deepStrictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { uiFailure } from "../../shared/failure.ts";
import { agentLoginExpired } from "./login-failure.ts";

/**
 * `resolveProviderSecrets` 的续期失败只回原因码 + 事实。
 * 以前这里写的是中文句子（`${provider} 登录已失效，…`），renderer 又把 `cause.message`
 * 原样画到英文界面上。
 */
describe("登录失效 → agent-login-expired（句子在 renderer 拼）", () => {
  test("普通 Error：服务商名 + 技术原话", () => {
    deepStrictEqual(agentLoginExpired("Claude", new Error("HTTP 401 invalid_grant")), {
      code: "agent-login-expired",
      provider: "Claude",
      detail: "HTTP 401 invalid_grant",
    });
  });

  test("嵌套的结构化失败：翻成「码 + 参数」，不把 ui-failure: JSON 带进句子", () => {
    const nested = uiFailure({ code: "provider-oauth-token-http", status: 401, detail: "invalid_grant" });
    deepStrictEqual(agentLoginExpired("Claude", nested), {
      code: "agent-login-expired",
      provider: "Claude",
      detail: "provider-oauth-token-http (status=401, detail=invalid_grant)",
    });
  });

  test("不是 Error 的抛出物：String() 兜底，仍然只有码 + 事实", () => {
    deepStrictEqual(agentLoginExpired("Kimi Code", "boom"), {
      code: "agent-login-expired",
      provider: "Kimi Code",
      detail: "boom",
    });
  });
});
