# pi patch 清单

适用精确锁版本 `@earendil-works/*` **1.5.2**（2026-11-14 从 0.84.3 重打）。pi 升级后 patch 打不上时
`bun install` 会当场报错——按下面的意图在新版本上重打；重打前先确认新版是否已原生支持该行为，
支持了就直接删 patch。重打方法：`bun patch <包>` → 改 `node_modules` 里的文件 → `bun patch --commit <目录>`；
commit 后 bun 可能把 `package.json` 的缩进写乱，用 JSON 重新序列化（2 空格）还原。

已删除的 patch：pi-ai `dist/api/anthropic-messages.js` 的 `claudeCodeVersion` 2.1.75 → 2.1.322——
1.5.2 上游自带 `const claudeCodeVersion = "2.1.322"`，守卫 `src/shared/claude-code-version.test.ts` 照旧把关三处口径一致。

## @earendil-works/pi-ai — api.kimi.com 认作 Moonshot 端点

`dist/api/openai-completions.js`（`detectCompat` 的 `isMoonshot`；1.5.2 上游仍只认 `api.moonshot.`）：

```diff
- const isMoonshot = provider === "moonshotai" || provider === "moonshotai-cn" || baseUrl.includes("api.moonshot.");
+ const isMoonshot = provider === "moonshotai" ||
+     provider === "moonshotai-cn" ||
+     baseUrl.includes("api.moonshot.") ||
+     baseUrl.includes("api.kimi.com");
```

**为什么（2026-10-01）**：Kimi 官方 coding 端点迁到新域名 `api.kimi.com/coding/v1`，pi 0.84.3 的
域名识别表只认 `api.moonshot.*`——以 openai-compatible 自定义网关接入时被当标准 OpenAI 端点，
推理模型（k3 借目录参数 `reasoning:true`）的系统提示词以 `developer` 角色发出，Moonshot 服务端
400「role 'developer' is not allowed」。归入 `isMoonshot` 后一并继承该家族既有适配
（`supportsDeveloperRole:false`、不发 `reasoning_effort`、`max_tokens` 字段名等）。

**行为守卫**：`src/agent/kimi-compat-patch.test.ts`（`stream` + 假 fetch 断言首条消息角色，
同文件另有一条标准 OpenAI 端点仍用 `developer` 的反向断言）。

## @earendil-works/pi-ai — 错误带明确的 4xx 不重试

`dist/utils/retry.js`（`isRetryableAssistantError`；1.5.2 上游仍只按正则判、`server.?error` 仍在可重试名单）：在额度名单之后、可重试正则之前插一道
`hasNonRetryableClientStatus`——错误文本里能确定的 HTTP 状态码（`API error (403):`、开头的
`403 Forbidden`、`HTTP 403` / `status 403`）全是 4xx 且不是 408 / 429 时判为不可重试。
认不出状态码、混有非 4xx 状态码、或文本说的是限流 / 过载时不改原判。

**为什么（2026-10-24）**：原判只看正则，`server.?error` 命中 OpenCode 写在永久错误体里的
`"type":"server_error"`——403「Model access is disabled」、400「Model is unavailable.」被当临时故障，
按 retry-policy 的 8 次指数退避重试约 4 分钟，前 5 次界面不显示，用户看到一直「回应中」。
patch 在 pi-ai 而不在 Orbita 侧：AgentSession 的 `_isRetryableError` 是私有方法、没有注入点；
订阅 `auto_retry_start` 再 `abortRetry()` 会把真错误换成 "Retry cancelled"，且盖不住压缩的
`retryAssistantCall`。这一个函数是两条重试路径的共同判据。

**行为守卫**：`src/agent/retry-4xx-patch.test.ts`（纯判定含 502 仍重试的对照组；另断言 pi-durable 用的正是顶层这份
打过 patch 的 pi-ai，它的对话与压缩两条重试路径都调这个函数）。pi 升级后若原生按状态码判，删掉这段 patch。

## @earendil-works/pi-durable — 迁移来的历史：发送前的压缩判断不把系统提示多算一遍

`dist/harness/generation.js`（`thresholdCompaction`，加 `systemPaidByMeasured`）：

```diff
- const tokens = estimateContext(view, planned.flatMap((entry) => entry.model ?? []));
+ const tokens = estimateContext(view, systemPaidByMeasured(view) ? [] : planned.flatMap((entry) => entry.model ?? []));
```

`systemPaidByMeasured`：`estimateContext` 拿来当基数的那条回答（head 之后最新的、usage > 0 的 assistant）之前，
转录里一条 `pi.system` 都没有 → 它的请求带的系统提示不在转录里（历史是从旧内核的 pi 本子迁来的），
这一轮要写的系统条目对那次请求不是新增，不再加进估算。

**为什么（2026-12-03）**：旧会话迁进 durable 后，最后一次回答的 usage 是旧内核实测的（已含当时的系统提示与工具声明），
而转录里没有系统条目，durable 第一次请求前会把整份系统提示 + 工具声明当新增再加一遍（生产约 2 万 token）。
用户上下文接近窗口的旧会话（正式版 85–95% 的 11 条）换内核后第一句就会被阻塞式压缩一次；旧内核发送前只看
最后一次回答的用量（pi 0.84.3 `agent-session.js` `prompt()` → `_checkCompaction`），不压。durable 原生的会话
在第一次请求前就写了系统条目，判断照旧。

**行为守卫**：`src/agent/kernel-session.test.ts`「迁移来的旧会话：第一句之前的压缩判断与旧内核同口径」（79k 不压、81k 照压）。
