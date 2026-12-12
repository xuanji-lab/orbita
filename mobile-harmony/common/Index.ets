/**
 * `@orbita/common` 的公开出口（HAR 的入口文件，oh-package.json5 的 `main` 指向这里）。
 *
 * 只列**真的被 entry 侧（shell / ui / pages）引用**的符号：HAR 的出口面就是它的对外契约，
 * 多导一个就多一份别人会依赖上的东西。模块内部的互相引用仍走相对路径，不进这里。
 *
 * 目录分工：
 * - `protocol/` 线格式与握手（Bytes / Crypto / Wire / Channel / Pair / Socket / Link / Vectors）
 * - `store/` 状态机与启动装配（Controller / Credentials / Boot）
 * - `attend/` 任务提醒的纯策略（快照差分，不碰平台通知）
 * - `model/` 文案与时间格式（Copy / Time；Fixture 是历史假数据，界面已不引用，故不导出）
 * - `theme/` 设计 token（Tokens）
 *
 * 为什么不用 `export *`：ArkTS 对 barrel 的约束比 TS 严（隐式再导出会丢类型信息、
 * 混淆后符号名也会漂），这里按显式清单导出，新增符号要在这里登记一行。
 */

// 协议：清单与尾部的线格式（界面直接渲染这两类结构）；能力位名（入口按它显示）
export { Feature, ArtifactInfo, AttachmentInfo, SearchHit, SearchMatch, SessionSummary, SessionUsage, TailEntry, TailPlan, TailPlanItem, TailToolSummary, WorkspaceOption } from './src/main/ets/protocol/Wire';
// 协议探针：Probe 页跑的那组已知答案
export { runVectors, VectorResult } from './src/main/ets/protocol/Vectors';

// 状态：界面只读 AppState、只发动作给 Controller
export { AppState, ArtifactBlob, ArtifactState, AttachmentImage, AttachmentState, CancelOutcome, ChatSlot, Controller, CreatedUpload, PendingReply, RefreshOutcome, SearchState, SendProblem, StartResult, UploadedChunk } from './src/main/ets/store/Controller';
// 启动装配：new Boot(...) 拿到唯一的 Controller
export { Boot } from './src/main/ets/store/Boot';

// 文案：四屏的静态字符串
export { Copy } from './src/main/ets/model/Copy';
// 时间：清单的相对时间、对话的钟点
export { ageLabel, clockOf } from './src/main/ets/model/Time';
// 只读可观测字段的派生：型号、上下文用量、最近计划
export { latestPlan, modelLabel, usageLabel } from './src/main/ets/model/Observe';

// 任务提醒：纯策略，entry 负责平台通知
export { AttendKind, AttendNotice, AttendSnapshot, diffAttend } from './src/main/ets/attend/Policy';

// 设计 token：色板、字号/间距/圆角、触控边长、行高换算、等宽字体名
export { Metrics, Palette, paletteOf, LIGHT, TOUCH, lineHeight, MONO } from './src/main/ets/theme/Tokens';
