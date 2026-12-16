# 第三方 patch 清单

适用精确锁版本：`@earendil-works/*` **0.84.3**、`@stll/folio-core` **0.62.0**、
`@stll/folio-react` **0.30.0**。依赖升级后 patch 打不上时 `bun install` 会当场报错——按下面的
意图在新版本上重打；重打前先确认新版是否已原生支持该行为，支持了就直接删 patch。

## @earendil-works/pi-ai — api.kimi.com 认作 Moonshot 端点

`dist/api/openai-completions.js`（`detectCompat` 的 `isMoonshot`）：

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

`dist/utils/retry.js`（`isRetryableAssistantError`）：在额度名单之后、可重试正则之前插一道
`hasNonRetryableClientStatus`——错误文本里能确定的 HTTP 状态码（`API error (403):`、开头的
`403 Forbidden`、`HTTP 403` / `status 403`）全是 4xx 且不是 408 / 429 时判为不可重试。
认不出状态码、混有非 4xx 状态码、或文本说的是限流 / 过载时不改原判。

**为什么（2026-10-24）**：原判只看正则，`server.?error` 命中 OpenCode 写在永久错误体里的
`"type":"server_error"`——403「Model access is disabled」、400「Model is unavailable.」被当临时故障，
按 retry-policy 的 8 次指数退避重试约 4 分钟，前 5 次界面不显示，用户看到一直「回应中」。
patch 在 pi-ai 而不在 Orbita 侧：AgentSession 的 `_isRetryableError` 是私有方法、没有注入点；
订阅 `auto_retry_start` 再 `abortRetry()` 会把真错误换成 "Retry cancelled"，且盖不住压缩的
`retryAssistantCall`。这一个函数是两条重试路径的共同判据。

**行为守卫**：`src/agent/retry-4xx-patch.test.ts`（纯判定 + 真 AgentSession 走 faux provider，
含 502 仍重试的对照组）。pi 升级后若原生按状态码判，删掉这段 patch。

## @earendil-works/pi-coding-agent — 公开入口导出 `resolveToCwd`

`dist/index.js` / `dist/index.d.ts`：追加一行 `export { resolveToCwd } from "./core/tools/path-utils.js"`。

**为什么（2026-10-01）**：会话回退的文件账（`src/agent/file-tracker.ts` 的 `resolveToolPath`）必须与
pi 的 write / edit 工具算出**同一个**绝对路径，而工具内部用的就是 `resolveToCwd`。它不在包的公开入口，
deep import 又被 `exports` 拦下（`ERR_PACKAGE_PATH_NOT_EXPORTED`）。此前手抄的一份漏了 win32 的
MSYS 路径折算（`/c/Users/x` → `C:\Users\x`）、`~\` 展开与 `file://` 转换，工具写 A、账记 B，回退静默失效。

**行为守卫**：`src/agent/file-tracker.test.ts`（断言 `resolveToolPath === resolveToCwd`，并逐形态比对）。
pi 升级后若原生导出了它，删掉这两行 patch。

## @stll/folio-core — HistoryManager.trim（历史条数可收缩）

`dist/managers/HistoryManager.js` / `.d.ts`：`clear()` 之后加一个 `trim(keep)`——每侧栈只保留
最近 `keep` 条（0 = 只留当前状态），**当前状态一个字节都不动**（不 reset、不 emit 当前文档），
返回 `{ undoCount, redoCount }`；确实删了条目才发通知。

**为什么（2026-12-15）**：`DocxEditor` 的 `useDocumentHistory` 每 push 一条就把**整份 Document
模型**留在 undo 栈里，默认上限 100。8,000 段的样本一条约 14 MB，持续共改 3 分钟 JS 堆从约
76 MB 涨到 1.46 GB，界面开始卡死。引擎只有 `clear()` / `transformAll()`，`transformAll` 会把
历史里的文档也改掉（undo 回去的不是原内容），所以必须新增「只淘汰旧条目」这一个动作。

## @stll/folio-react — 历史条数上限与 trim 入口

`dist/renderAsync-*.js` / `dist/renderAsync-*.d.ts`：

- `DocxEditorProps.historyMaxEntries?: number`：建历史时的条数上限（缺省仍是 100，保持库的
  既有语义）；`useHistory` 的 api 增加 `trim: (keep) => manager.trim(keep)`。
- `DocxEditorRef.getHistoryStats()` / `trimHistory(keep)`：把 `useDocumentHistory` 的条数与
  trim 暴露给宿主。`getHistoryStats` 读的是 manager 的实时栈（不是 React 快照），trim 之后
  立刻读也准。

**为什么（2026-12-15）**：`DocxEditor` 里 `maxEntries: 100` 是写死的，历史管理器又是组件
内部的 hook，宿主拿不到；公开的 `DocxEditorRef` 也没有 clear / trim。改 `useHistory` 这条
React 绑定时顺手补 api，是改动面最小、又不把业务时机塞进库里的位置（什么时候收由宿主按
保存 / 空闲决定，见 `src/renderer/src/features/docx/docx-history.ts`）。

### 同一 patch：PagedEditor 的布局回调改读 ref（防止每次渲染留一整份 layout）

`PagedEditor` 把 `layout` / `blocks` / `measures` 三个 useState 值直接闭包进了十余个回调
（`updateSelectionOverlay`、`getPositionFromMouse`、`handlePagesClick` 等）。每次排版都换新数组，
回调随之重建；但 React / React Compiler 的 memo 缓存会让新一代回调继续引用上一代的回调，
每个回调又带着自己那帧渲染的 V8 闭包上下文，于是 `folio-root` 的 `onFocus` 链上挂着全部历史
渲染帧的上下文，每一帧都握着那一帧的 `layout`（~150 页的 fragments）与 `measures`。

**为什么（2026-12-16 真机堆取证）**：8,000 段文档、每秒 1 次输入 × 60，强制 GC 后 94 → 376 MB，
即使 HistoryManager 已被 trim 到 3 条仍线性增长。堆快照里 70 个 `DocxEditor` / 49 个 `PagedEditor` 渲染上下文
经 `folio-root.paged-editor` 的 `__reactProps.onFocus` → 闭包链全部可达；每帧上下文握着
一份 `layout`（151 页的 fragments）与 `measures`（8000 段的行高对象树）、以及 `blocks`，
每帧约 2–6 MB 活堆。失效的根因不是 HistoryManager，而是这些回调把大状态关进了闭包链。

修法：`blocks` / `measures` 加 ref（`layoutRef` 已有），排版结束时同步；上述回调在函数体开头
`const layout = layoutRef.current, blocks = blocksRef.current, measures = measuresRef.current;`
并遮蔽同名局部变量，依赖数组里去掉三个大状态。回调读到的仍是最新一帧，行为不变；闭包上下文
里只留 ref 对象，不再留整份布局。修后同一 60 次曲线：94 → 184 MB（GC 后停在 123 MB），
后 20 次不再增长。

**行为守卫**：`src/renderer/src/features/docx/folio-history-patch.test.ts`（直接加载装好的
`HistoryManager`：上限、trim 只淘汰旧条目、当前文档同一引用、trim 后近期 undo/redo 仍可用、
8,000 段 × 360 条的留存字节；对 folio-react bundle / d.ts 做文本守卫，并断言上述布局回调从 ref 读状态、依赖里不再挂整份布局；真机 60 次输入 GC 曲线见会话报告）与
`src/renderer/src/features/docx/docx-history.test.ts`（保存成功才收、失败 / 冲突不动、空闲阈值）。
上游原生支持 `historyMaxEntries` / `trimHistory` 后删掉这两个 patch。
