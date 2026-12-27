/**
 * Google AI Ultra 的 Orbita 装配口。只读取 Orbita 自己未来获批的 Desktop app client，
 * 不读取 Pi 的配置，也不在仓库里保存 client secret。
 *
 * 主进程登录可用 createGoogleAiUltraRuntimeProvider(...).auth.oauth；agent 建
 * ModelRuntime 时调 registerGoogleAiUltraRuntime。未配置 client 时 runtime 跳过注册，
 * 只有真正发起登录 / 创建 provider 才报清晰的未配置错误。
 */
import type { Provider } from "@earendil-works/pi-ai";
import { googleAiUltraProvider, type GoogleAiUltraClient } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const GOOGLE_AI_ULTRA_CLIENT_ID_ENV = "ORBITA_GOOGLE_AI_ULTRA_CLIENT_ID";
export const GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV = "ORBITA_GOOGLE_AI_ULTRA_CLIENT_SECRET";

type Env = Readonly<Record<string, string | undefined>>;

/** 只从 Orbita 专用环境变量取 client；错误信息不包含 client 值。 */
export function googleAiUltraClientFromEnv(env: Env = process.env): GoogleAiUltraClient {
  const clientId = env[GOOGLE_AI_ULTRA_CLIENT_ID_ENV]?.trim();
  const clientSecret = env[GOOGLE_AI_ULTRA_CLIENT_SECRET_ENV]?.trim();
  if (!clientId || !clientSecret) {
    throw new Error("GOOGLE_AI_ULTRA_CLIENT_NOT_CONFIGURED");
  }
  return { clientId, clientSecret };
}

/** 给主进程 OAuth 登录与 agent 原生 provider 注册共用的唯一工厂。 */
export function createGoogleAiUltraRuntimeProvider(env: Env = process.env): Provider<"google-interactions"> {
  return googleAiUltraProvider(googleAiUltraClientFromEnv(env));
}

/**
 * 未配置时不影响其它 provider 的 ModelRuntime；配置后注册固定 Ultra 目录。
 * 返回是否注册，供调用方记录或测试，不返回 client / 凭据。
 */
export function registerGoogleAiUltraRuntime(
  runtime: Pick<ModelRuntime, "registerNativeProvider">,
  env: Env = process.env,
): boolean {
  try {
    googleAiUltraClientFromEnv(env);
  } catch {
    return false;
  }
  runtime.registerNativeProvider(createGoogleAiUltraRuntimeProvider(env));
  return true;
}
