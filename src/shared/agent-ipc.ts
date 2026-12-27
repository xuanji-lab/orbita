/**
 * agent 域契约 —— IPC 四层的第 1 层。
 *
 * 两条边界共用这一份定义：
 *   主进程 ↔ agent utility 进程（parentPort 信封）
 *   主进程 ↔ renderer（ipcMain / contextBridge）
 * 两边搬运的载荷都是 **pi-protocol 的类型**，我们只定义信封（guideline §三）。
 *
 * sessionId 从第一天就贯穿所有消息：一个 agent runtime 进程要托管 N 个 session，
 * 事后再补这个参数意味着每一处状态读写都要回头改。
 */
import type { SessionPhase, ThinkingLevel as PiThinkingLevel, TranscriptProgress } from "@earendil-works/pi-protocol";
import type { ThinkingLevel } from "./thinking.ts";
import type { McpServer, McpStatus, McpStatusSnapshot } from "./mcp.ts";
import type { ModelDecl } from "./provider.ts";
import type { ChatHandoffSource, CompactedRecord } from "./session.ts";
import type { FileChangePayload, FileChangeView, MediaArtifact } from "./revert.ts";
import type { PromptImage, SentImage } from "./prompt-images.ts";
import type { PromptFileRef, SentFileRef } from "./prompt-attachments.ts";
import type { ReplyLang } from "./reply-language.ts";
import type { AnswerPreferences, AppSettings, CompactionSetting, FeatureId, Language } from "./settings.ts";
import type { BrowserToolOutcome, BrowserToolRequest } from "./browser.ts";
import type { ComputerUseToolOutcome, ComputerUseToolRequest } from "./computer-use.ts";
import type {
  ComputerUseConsentAskCancelledEvent,
  ComputerUseConsentAskEvent,
  ComputerUseConsentStateEvent,
  EmergencyStopBroadcast,
} from "./computer-use.ts";
import type { SlidesAgentRequest, SlidesOutcome } from "./slides-export.ts";
import type { DocAgentRequest, DocOutcome } from "./doc.ts";
import type { DocxAgentEditRequest, DocxEditOutcome } from "./docx.ts";
import type { TerminalToolOutcome, TerminalToolRequest } from "./terminal.ts";
import type { LatexCompileRequest, LatexPackageOutcome, LatexRunOutcome } from "./latex.ts";
import type { OfficeAgentOutcome, OfficeAgentRequest } from "./office.ts";
import type { DocxExportOutcome, DocxExportRequest } from "./docx-export.ts";
import type { HandoffAction, HandoffOutcome } from "./handoff.ts";
import type { LinkedAction, LinkedOutcome } from "./linked-computer.ts";
import type { LinkedPlace } from "./remote-agent.ts";
import type { RunnerSub } from "./linked-sub.ts";
import type {
  ChannelDelivery,
  ChannelKey,
  ChannelMessage,
  ChannelMessageKind,
  ChannelStatus,
} from "./channel.ts";
import type { AutomationToolOutcome, AutomationToolRequest } from "./automation.ts";
import type { SubAgentsChanged, SubAgentToolOutcome, SubAgentToolRequest, SubAgentTurnIdentity } from "./sub-agent.ts";
import type { IntentRecallModels } from "./intent-lab.ts";
import type { IntentAskView, IntentRecallStreamEvent } from "./intent-recall.ts";
import type { IntentConfirmDecision } from "./intent-confirm.ts";
import type { PluginAgentInstallOutcome, PluginAgentListOutcome, PluginAgentPreviewOutcome, PluginAgentScope } from "./plugin.ts";
import type { PluginBoardOutcome } from "./plugin-board.ts";
import type { IntentRecallRecord } from "./session.ts";
import type { QuotaExhaustedHint } from "./quota.ts";
import type {
  MemoryBackfillProgress,
  MemoryDownloadProgress,
  MemoryHistoryStatus,
  MemoryAgentCall,
  MemoryAgentOutcome,
  MemoryRecallOutcome,
} from "./memory.ts";

export const ipcChannels = {
  providerList: "provider:list",
  providerUpsert: "provider:upsert",
  providerRemove: "provider:remove",
  /** 拖拽排序的落盘：载荷是全量 id 的新顺序 */
  providerReorder: "provider:reorder",
  /** 开 / 关一家服务商（载荷 ProviderSetDisabledInput）：配置与密钥不动，只是哪里都不用它；返回改完的 ProviderDto，id 不存在返回 null */
  providerSetDisabled: "provider:set-disabled",
  agentSubmit: "agent:submit",
  agentAbort: "agent:abort",
  /** 把排队中的某一条**立即**发出：打断当前轮（含正在跑的工具调用），它成为新一轮 */
  agentInterrupt: "agent:interrupt",
  /** 手动压缩上下文（输入框 `/compact`）。结果走 agent:event 的 compaction 链 */
  agentCompact: "agent:compact",
  /** 会话内改思考档：下一轮生效（同 setModel 的语义）。只落 meta，不经 agent 进程 */
  agentSetThinkingLevel: "agent:set-thinking-level",
  /** 会话内换模型（C-4）：下一轮生效。结果走 agent:event 的 model / failed 事件 */
  agentSetModel: "agent:set-model",
  /** 意图确认卡的应答（实验功能 intent-system）：载荷 requestId + IntentConfirmDecision，回 void */
  agentAnswerIntentConfirm: "agent:answer-intent-confirm",
  /**
   * 此刻不在空闲的会话及其 phase（主进程按 phase 事件记的真值），回 LiveSessionPhases。
   * 给**中途才起来的窗口**用：一轮开头的 phase 事件发给的是别的（或刷新前的）窗口，
   * 这扇窗只收到后半截流式帧，不问一句就会把在跑的会话当成空闲（切液态玻璃要重开窗口，2026-11-26）
   */
  agentLivePhases: "agent:live-phases",
  /**
   * 意图系统（实验）的三条主进程 HTTP 通道：
   * - intent:health —— 探活 intent-lab（GET /health），回 IntentHealth | null
   * - intent:edges —— 某一问的图数据（GET /edges?sessionId=&turnId=），回 IntentEdges | null
   * renderer 不直连 intent-lab（沙盒里的 fetch 也该有四层契约的边界）。
   */
  intentHealth: "intent:health",
  intentEdges: "intent:edges",
  agentEvent: "agent:event",
  workspaceList: "workspace:list",
  /** 打开原生目录选择器并加为工作区 */
  workspaceAdd: "workspace:add",
  workspaceRename: "workspace:rename",
  workspaceRemove: "workspace:remove",
  /** 没有选定工作区时 agent 落在哪儿。渲染层要如实告诉用户这个兜底，不能让它是个隐形默认 */
  workspaceDefault: "workspace:default",
  /**
   * 命名新建：在 `~/Orbita/<name>/` 建文件夹并加为工作区。建完就是普通工作区，
   * 与「选已有文件夹」无差别——只有一种工作区，没有 Proma 那种「托管空白工作区」。
   * 同名文件夹已存在就直接加它（不覆盖、不报错）。
   */
  workspaceCreate: "workspace:create",
  /** 打开原生目录选择器，把选中目录加进工作区的 attachedDirs；重复加不报错、不重复 */
  workspaceAttachDir: "workspace:attach-dir",
  /** 从 attachedDirs 移除一条；不在列表里不报错 */
  workspaceDetachDir: "workspace:detach-dir",
  /**
   * 结成 / 解除联星：请求 (id, partnerId | null)，两边一次改好（同一次原子写），返回更新后的工作区列表。
   * 两边原来各自的伴星一并解除；配自己 / 配不存在的工作区当解除（shared/workspace.ts 的 pairBinary）
   */
  workspaceSetBinary: "workspace:set-binary",
  providerBuiltins: "provider:builtins",
  /**
   * 「添加」页点开一张还没保存的服务商卡片：现拉一次这家的目录（节流内不拉），
   * 拉完的新目录经 `builtins` 事件广播回来。发完即回，不等网络。
   */
  providerRefreshCatalog: "provider:refresh-catalog",
  providerDiscover: "provider:discover",
  providerTest: "provider:test",
  providerReveal: "provider:reveal",
  /**
   * 厂商账号额度（余额 / 套餐窗口）：入参 QuotaQuery，回 QuotaResult。
   * 主进程负责取密钥、打厂商端点、落缓存；密钥不进返回值。
   */
  providerQuota: "provider:quota",
  /**
   * Claude 订阅账号的 OAuth 登录：主进程起回调服务器 + 开系统浏览器，成功后直接
   * 落盘 provider 与凭据，返回 UpsertResult。凭据（access / refresh token）全程
   * 不进 renderer——登录本身就是保存。
   */
  providerOauthLogin: "provider:oauth-login",
  /** 取消进行中的浏览器登录（参数：provider id）。设备码流程要等十几分钟，得能叫停 */
  providerOauthCancel: "provider:oauth-cancel",
  /**
   * 主进程 → renderer 推送：设备码登录（GitHub Copilot / xAI）要用户在浏览器里输入的
   * 验证码。载荷 OauthDeviceCode；登录结束（成功 / 失败 / 取消）不另推，以 oauthLogin 的
   * 返回为准。
   */
  providerOauthDeviceCode: "provider:oauth-device-code",
  settingsGet: "settings:get",
  settingsSet: "settings:set",
  /**
   * 数据目录的绝对路径（`app.getPath("userData")`），无参，回 `string`。
   * 会话、工作区、skills、mcp.json 都以明文文件住在这里——本地优先的应用，数据住哪要能一行说清。
   * 消费者是设置 General 页的 Data directory 行。
   */
  settingsDataDir: "settings:data-dir",
  /**
   * 在 Finder 里打开数据目录本身（`shell.openPath`，同 Skills 面板 footer 的 Reveal），无参，回 `void`。
   * 不复用 `fs:reveal`（白名单只放会话的三类根）也不复用 `provider:reveal`（那条取的是 API key）。
   */
  settingsRevealDataDir: "settings:reveal-data-dir",
  /** 记忆库的四条读写通道。读在主进程（纯模块直读
   * JSONL），写经记忆服务进程（唯一写者），变更经 agent:event 的 memoryChanged 推 */
  memoryScopes: "memory:scopes",
  memoryEntries: "memory:entries",
  memorySession: "memory:session",
  memoryMutate: "memory:mutate",
  /** 向量召回（记忆系统的向量部分）：设置页的三条——状态快照 /
   *  改设置（换模型会触发整库重算，界面前先警告）/ 开始下载模型（进度走事件） */
  memoryVectorStatus: "memory:vector-status",
  memoryVectorSet: "memory:vector-set",
  memoryVectorDownload: "memory:vector-download",
  /** 从历史生成：预估（选中的作用域才读转录）/ 开始 /
   *  暂停·继续·停止 / 状态快照；进度走 agent:event 的 memoryHistory */
  memoryHistoryEstimate: "memory:history-estimate",
  memoryHistoryStart: "memory:history-start",
  memoryHistoryControl: "memory:history-control",
  memoryHistoryStatus: "memory:history-status",
  /**
   * 自动化的六条通道。list 回全部工作区的 `Automation[]`（面板「全部」范围与
   * 侧栏徽标要跨工作区，面板按 target.workspaceId 过滤）；create 载荷 `AutomationCreateInput`
   * （用户在面板里手建，只能是新开会话，直接 active）；update 载荷 `(id, AutomationPatch)`；
   * act 载荷 `(id, AutomationAction)`——面板上的按钮就是状态转移；promote 载荷 sessionId，
   * 把一条自动化新开的会话「转成普通会话」（进左侧栏）。create / update / act 回 `AutomationOutcome`
   * （失败带一句人话，不抛）。变更经 `automationEvent` 推，载荷不带数据，renderer 听到就重拉。
   * 开关关着时 handler 照常注册但写操作拒绝、list 回空。
   */
  automationList: "automation:list",
  automationCreate: "automation:create",
  automationUpdate: "automation:update",
  automationAct: "automation:act",
  automationPromote: "automation:promote",
  /** 主进程 → renderer 推送（`AutomationEvent`）：任何一条自动化变了 */
  automationEvent: "automation:event",
  sessionList: "session:list",
  /**
   * 读**单条**会话的 meta（列表增量刷新用）：载荷是会话 id，回 `SessionMeta | null`。
   * null = 会话不存在 / meta 坏了——与 `list()` 跳过坏记录同口径，调用方据此从列表移除。
   * 不读 transcript、不排序，消费者只拿它替换列表里那一条。
   */
  sessionMeta: "session:meta",
  /**
   * 打开一条会话：只回**首屏尾窗**（SESSION_INITIAL_RECORDS 条，起点对齐到轮边界）+ 窗口信息。
   * 主进程仍全量读盘 + 折叠，切的是 IPC 传输量与 renderer 渲染量（瓶颈所在）。
   */
  sessionLoad: "session:load",
  /** 拉更早的一页（滚动触顶）：载荷 (id, before 记录 id, limit)，回 SessionOlderPage */
  sessionLoadOlder: "session:load-older",
  /**
   * 状态卡摘要（2026-11-27）：载荷会话 id 数组（主会话 + 全部子会话一批），回
   * `Record<string, StatusDigestState | null>`（null = 会话已删）。主进程把每条会话的
   * 记录 fold 成摘要（sessions/<id>.status.json），renderer 取回后只把尾窗里比摘要新的
   * 记录用同一个 fold 叠上去——打开大会话不再逐页拉全量历史。
   */
  sessionStatusDigests: "session:status-digests",
  sessionRename: "session:rename",
  sessionPin: "session:pin",
  /** 星标：价值标记，不参与排序（排序只认 pinned）；消费者是侧栏标识与筛选 chip */
  sessionStar: "session:star",
  /**
   * 意图召回的会话级开关（实验功能 intent-system）：载荷 (sessionId, boolean)，回 void。
   * 只落 meta（intentEnabled），下一轮开轮时主进程现读现装配；输入框旁的小开关用。
   */
  sessionSetIntentEnabled: "session:set-intent-enabled",
  /**
   * 会话级自动压缩开关：载荷 (sessionId, boolean)，回 void。只落 meta（autoCompact），下一轮开轮时主进程现读现装配；
   * 用量环菜单里「为这条会话打开 / 关闭自动压缩」用。
   */
  sessionSetAutoCompact: "session:set-auto-compact",
  /**
   * 电脑使用的会话授权（2026-11-27）：载荷 (sessionId, 任意) —— **只写回 `"unset"`（撤销）**，
   * 第二个参数只为占位（handler 不读它）。落 meta（computerUseConsent）。
   * allowed / denied 只由主进程闸门在用户回答后自己落盘（那一刻只有主进程知道真的发生了
   * 什么）；这条通道故意不能把字段写成 allowed——界面没有授予权。
   */
  sessionSetComputerUseConsent: "session:set-computer-use-consent",
  /**
   * 未读标记（后台跑完还没看）：载荷 `{ at, failed } | null`，null / 缺席即已读。
   * 消费者是侧栏行首竖条与右下角铃铛清单——两处读同一份 meta，重启后仍在。
   * 是否标未读由 renderer 判（没在看才标，planNotice）。
   */
  sessionUnread: "session:unread",
  sessionArchive: "session:archive",
  /**
   * 「留在本地」（2026-12-19）：载荷 (sessionId, boolean)，回 void。true = 这条会话不上传（共享着的工作区里也不），
   * 已在互联电脑上的副本随即删掉；false = 照常共享（整条传上去）。只落 meta（keepLocal），上传服务经 meta 写入钩子当场处理。
   * 侧栏行菜单的「留在本地 / 共享这条」用；新会话的开关不走这条，随首轮 submit 的 keepLocal 落盘
   */
  sessionSetKeepLocal: "session:set-keep-local",
  /**
   * 把一条聊天放进某个共享着的本机工作区共享（只读副本传上去、之后的消息接着同步），或收回本机（null，
   * 互联电脑上的副本随即删掉）。请求 (id, workspaceId: string | null)；只认聊天，工作区必须正共享着，
   * 否则拒（reject）。主进程把那一刻的共享关联记进 meta.sharedTo，上传服务经 meta 写入钩子当场处理
   */
  sessionSetChatShare: "session:set-chat-share",
  /**
   * 迁移会话到另一个工作区（可批量）：归属与 cwd 一起换成目标工作区的（null = 回到 TASKS，
   * cwd 换成 Home）。子会话随母会话一起走；在跑的跳过。请求 (ids: string[], workspaceId)，
   * 回执 SessionMoveResult。cwd 由主进程按工作区 id 查，renderer 不传路径。
   */
  sessionMove: "session:move",
  /**
   * 从某条 agent 回答另起一支（C-2）：保留该回答及之前的全部，开出一条新会话。
   * 返回新会话 id；对不上账（罕见落账漂移）时以错误拒绝——宁可不分支，不切错位置。
   */
  sessionBranch: "session:branch",
  /**
   * 读一张附图的原图（看大图时用）。载荷是转录图块上的 `original` 引用（`SentImage`），
   * 回 `PromptImage`；引用不合格或文件不在（源会话已删）回 null，调用方退回缩放图。
   */
  sessionAttachment: "session:attachment",
  /** 导出成 Markdown，走原生保存对话框；取消返回 null */
  sessionExport: "session:export",
  sessionDelete: "session:delete",
  /**
   * 给导入的会话分配模型（设置 › 服务商的「分配模型」）：还挂着占位 provider 的会话
   * 按原模型名分组统计（回 ModelAssignGroups）。只读，提示行与预览都吃它。
   * 契约与匹配纯函数在 `model-assign.ts`
   */
  modelAssignGroups: "model-assign:groups",
  /**
   * 执行分配（入参 ModelAssignEntry[]，回 ModelAssignRunResult）：主进程写入前再校验
   * 目标仍存在、会话仍是占位——期间被用户改过的跳过，绝不覆盖手选的模型
   */
  modelAssignRun: "model-assign:run",
  /**
   * 会话工作台的现状（文件系统 2026-09-22）：路径、存不存在、里面有几个文件。
   * 消费者是删除确认（「提示后删」：删会话连带删工作台，确认项要把文件数说出来）与文件面板的 Session 根。
   * 按需现算，不进 meta——工作台存不存在是磁盘上的事实，不是会话的状态。
   */
  sessionWorkbenchStat: "session:workbench-stat",
  /** 父会话的通道列表：载荷父 id，回 `ChannelSummary[]`（只含 hasExchange 或 running 的，主进程按账本现算——通道列与右栏 Sub-sessions 面板列表层共用它） */
  channelList: "channel:list",
  /** 读一份通道账本：载荷 `ChannelKey`，回时间正序的 `ChannelMessage[]`（打开通道看全文时拉取） */
  channelLoad: "channel:load",
  /** 用户在通道里代父发言（Speak as parent）：载荷 `ChannelSpeakInput`，回主进程铸好的 `ChannelMessage` */
  channelSpeak: "channel:speak",
  /**
   * 用户终止一个子会话：载荷 `ChannelStopInput`，回 void。三步：在跑就中止这一轮
   * （agent:abort）、挂着的浏览器交接按取消结掉（BrowserSandbox.cancelSessionHandoff）、
   * 通道里落一条 parent 侧的 stop（状态翻 stopped）。stopped 后父模型的发信被拒
   * （applyChannelSend），只有用户代父发言（channel:speak 的 author user reply）能重开
   */
  channelStop: "channel:stop",
  /** 主进程 → renderer 推送（`ChannelEvent`）：新消息落账或通道状态变化 */
  channelEvent: "channel:event",
  /** 文件面板（契约在 `files.ts`）：这条会话的根清单（工作台 / 工作区 / 附加目录），主进程算 */
  fsRoots: "fs:roots",
  /** 列一层目录。root 必须是 fs:roots 回过的，dir 必须在 root 之内，否则拒绝——renderer 不是通用文件浏览器 */
  fsList: "fs:list",
  /** 一个工作区的全部文件，新的在前（`WorkspaceFilesRequest`，files.ts）；根清单主进程按工作区现算 */
  fsWorkspaceFiles: "fs:workspace-files",
  /** 在 Finder 里显示一个路径（同 root/dir 白名单） */
  fsReveal: "fs:reveal",
  /**
   * 读一个文件给面板预览（同 root/dir 白名单，`dir` 就是文件路径，同 fs:reveal）。
   * 回 `FilePreview`（files.ts）：文本截断到 PREVIEW_TEXT_LIMIT、图片过大不读，由主进程判——
   * renderer 在 sandbox 里没有文件系统访问权，也不该自己决定读多少。
   */
  fsRead: "fs:read",
  /**
   * 读一份 `.xlsx` 给面板的结构化预览（同 root/dir 白名单，且 realpath 后须是 `.xlsx`）。
   * 回 `XlsxPreview`（xlsx.ts）：整表计数 + 裁剪到 2000 行 × 50 列的值、合并区间、冻结行列。
   * 解析跑在 worker 线程（main/xlsx/service.ts）：大工作簿的同步解析不能占主进程的事件循环
   */
  fsReadXlsx: "fs:read-xlsx",
  /**
   * 把一批单元格改动写回一份 `.xlsx`（同 root/dir 白名单，且 realpath 后须是 `.xlsx`）。
   * 回 `XlsxWriteResult`（xlsx.ts）：ok / conflict / out-of-window / too-large / unreadable /
   * shared-formula / failed——每种拒绝都是结构化结论，界面按它说人话。
   * 只改目标格的 XML（其它 zip 部件一个字节不动），临时文件 + rename 原子写，写盘跑在同一个
   * worker 线程里（main/xlsx/service.ts）。人的改动会落进与 `edit_office` 同一份改动清单。
   */
  fsWriteXlsx: "fs:write-xlsx",
  /**
   * 读一份 `.pptx` 的只读大纲（同 root/dir 白名单，且 realpath 后须是 `.pptx`）。
   * 回 `PptxPreview`（pptx.ts）：页序、版式名、标题、正文层级、表格、备注——不渲染、
   * 不做缩略图。解析是 jszip 解包 + 自写 XML 读器，只读文本
   */
  fsReadPptx: "fs:read-pptx",
  /**
   * 读一个 PDF 的字节给预览面板渲染（同 root/dir 白名单，回 `PdfFile`，files.ts）。
   * 与 fs:read 分开：fs:read 对二进制只回 kind，不读内容；PDF 要整份字节
   */
  fsReadPdf: "fs:read-pdf",
  /**
   * 编辑器写回一个文本文件（同 root/dir 白名单，回 `FileWriteResult`，files.ts）。
   * 请求带 `expectedHash`：写前重读比对，盘上被外部改过就回 conflict、不动盘——
   * renderer 不能用一个迟到的编辑器覆盖 agent / 用户刚写下的内容。
   */
  fsWrite: "fs:write",
  /**
   * 给音 / 视频文件要一个播放地址（同 root/dir 白名单，且须是媒体扩展名，回 `FileMediaUrl`，files.ts）。
   * 不读字节：主进程发一个映射到 realpath 的随机 token，renderer 的 <audio> / <video> 经
   * `orbita-media://` 协议按 Range 流式读，大文件不过 IPC
   */
  fsMediaUrl: "fs:media-url",
  /**
   * 建一个文件的行索引（同 root/dir 白名单，回 `FileLineIndex`，files.ts）：大于
   * PREVIEW_TEXT_LIMIT 的文本走「按行分段预览」时，renderer 先问这份文件有多少行。
   * 主进程按 8 MB 分块扫换行、逐块让出事件循环；同一个文件同时只扫一遍（在途的请求合并），
   * 文件只是变长时在原索引上接着扫；请求带 `requestId`，换标签时可用 `fs:line-index-cancel` 停掉。
   * 回一个只能读这个文件的 `indexId` 令牌。
   */
  fsLineIndex: "fs:line-index",
  /** 取消一次还在扫的 `fs:line-index`（单向，载荷就是请求里的 `requestId`；没有对应请求就什么都不做） */
  fsLineIndexCancel: "fs:line-index-cancel",
  /**
   * 按行读一段（回 `FileLines`）：载荷只有 `indexId` + `startLine` + `count`，**不接受
   * 路径**——令牌已绑定白名单校验过的文件。文件被改写回 `stale`、令牌过期回 `expired`，
   * 都不猜内容；只是变长则接着扫索引再读。
   */
  fsReadLines: "fs:read-lines",
  /** 用系统默认应用打开一个文件（同 root/dir 白名单）；预览不了或想编辑时的出口 */
  fsOpen: "fs:open",
  /**
   * 在内置浏览器「你的」tab 里打开一个网页文件（同 root/dir 白名单，且须 isWebPageFile）。
   * 网页文件的默认打开方式——系统默认应用（fs:open）退为次要按钮
   */
  fsOpenInBrowser: "fs:open-in-browser",
  /**
   * 网页文件的缩略图（同 root/dir 白名单，且须 isWebPageFile；回 `WebThumb | null`，files.ts）。
   * 主进程开一个隐藏窗口真的把页面跑起来（脚本生成的内容也在）、截一张图；按「路径 + mtime + 大小」缓存，
   * 同时只截一张。超时 / 白名单外 / 加载失败回 null，renderer 落成图标卡。
   */
  fsWebThumb: "fs:web-thumb",
  /**
   * 把一批绝对路径 stat 成盘上事实（回 `FsEntryFact[]`，与路径等长同序：kind 是
   * file / dir 还是 null、size 多大）。消费者是输入框的附件分拣与文件面板的已发送
   * 附件列表：拖入 / 粘贴的 `File` 对象在 renderer 里分不清是文件还是目录，主进程
   * 发送时的 lstat 纠正来得太晚——图标与名字当场就该是对的；面板那侧还要靠它
   * 如实标出已不在盘上的附件。不走面板的根白名单——拖入条目本来就在三根之外
   * （发送时复制或原位置引用），问类型不构成通用文件浏览器：不读内容、不列目录。
   */
  fsStatKind: "fs:stat-kind",
  /**
   * 开系统目录选择器（openDirectory + multiSelections），回选中目录的绝对路径数组，
   * 取消返回 null。给输入框回形针的「添加文件夹」用——Windows 不允许同一个对话框
   * 同时 openFile + openDirectory，文件与文件夹只能分两个入口（文件仍走隐藏 input）。
   */
  fsPickFolders: "fs:pick-folders",
  /**
   * 打开 .docx 给应用内分页编辑器（契约在 `docx.ts`，白名单与 fs:read 同一道）。
   * 超过 DOCX_MAX_BYTES 回 too-large，加密 / 非 zip / 缺正文回 invalid——
   * 解析全在 renderer 的引擎里，主进程只负责判大小、判完整性与读字节。
   */
  docxOpen: "docx:open",
  /**
   * 把引擎序列化出的整份 docx 写回磁盘（同 root/dir 白名单）。expectedHash 与磁盘
   * 现状不一致就回 conflict、一个字节都不写；写入走原子写 + 同路径串行，覆盖前把
   * 上一版复制进应用数据目录的 docx-backups。
   */
  docxSave: "docx:save",
  /**
   * agent 的 `edit_docx`：主进程把请求转给 renderer 里**活的** docx 编辑器（`docx.ts` 的
   * `DocxEditRequestMessage`），由它按锚点写 tracked-changes 修订。renderer 用
   * `docxEditReply` 回执——写入口只能是一个（活的编辑器），agent 不碰磁盘。
   */
  docxEditRequest: "docx:edit-request",
  /** renderer 对 docxEditRequest 的回执（`DocxEditReplyMessage`） */
  docxEditReply: "docx:edit-reply",
  /** 文档 / 演示文稿面板（契约在 `doc.ts`）：读一份 .md，回内容 + 摘要。白名单同文件面板，只认 .md */
  docRead: "doc:read",
  /** 写回（原子写）：带 expectedHash，盘上已被改过就不写、回盘上的现状（比较后交换） */
  docWrite: "doc:write",
  /** 在当前会话的工作区根下新建一份文档 / 演示文稿（重名加序号） */
  docCreate: "doc:create",
  /** 列工作区里的 .md（打开已有文档） */
  docList: "doc:list",
  /** 开始监听一份文档（同一窗口按路径去重）；盘上变化经 docChanged 推回来 */
  docWatch: "doc:watch",
  /** 停止监听 */
  docUnwatch: "doc:unwatch",
  /** 主进程 → renderer 推送（`DocChangedEvent`）：被监听的文档在盘上变了（含自己刚写的，renderer 按摘要去回声） */
  docChanged: "doc:changed",
  /**
   * Office「指哪打哪」（契约在 `office.ts`）：
   *   - officeStatus：OfficeCLI 是否可用（定位 + 验活，主进程缓存）；
   *   - officeRender：`view html` 的自包含 HTML（sandbox iframe 用）；
   *   - officeChanges / officeRevert：这一批改动清单与整批回退；
   *   - officeCapture：把预览区截成位图放进剪贴板（Electron capturePage，不用外部浏览器）；
   *   - officeChanged：主进程 → renderer 推送，agent 改完一份文件后让面板重新渲染。
   */
  officeStatus: "office:status",
  officeRender: "office:render",
  officeChanges: "office:changes",
  officeRevert: "office:revert",
  officeCapture: "office:capture",
  officeChanged: "office:changed",
  /** 另存为：把当前文字存成新文件（先弹保存对话框）；原文件只读 / 被删时的出路 */
  docSaveAs: "doc:save-as",
  /** 导出：演示文稿 → PDF（先弹保存对话框） */
  docExport: "doc:export",
  /** 演示文稿 v2 导出：pdf / html / 当前页 png / pptx（保留字体 · 通用字体）；先弹保存对话框（`SlidesExportRequest`） */
  slidesExport: "slides:export",
  /** 演示文稿 v2：旧 Marp .md → 新格式 .slides.json（图片复制进 assets；原文件不动），回新文件路径 */
  slidesConvertMarp: "slides:convert-marp",
  /** 演示文稿 v2：读一张图（相对路径，白名单：演示文稿所在目录内）回字节，画布 / 缩略图显示用 */
  slidesReadAsset: "slides:read-asset",
  /** 演示文稿 v2：把用户拖入 / 粘贴 / 选择的图片字节复制进 `<名字>.assets/`，回相对路径与尺寸 */
  slidesAddAsset: "slides:add-asset",
  /** 文档导出：docx / pdf / md / 通用 md（先弹保存对话框） */
  docExportDoc: "doc:export-doc",
  /** 解析文档里的双链 / 图片目标（工作区同目录优先、再同名文件） */
  docOfmResolve: "doc:ofm-resolve",
  /** 插图：复制进附件目录，回要插入的 markdown */
  docInsertImage: "doc:insert-image",
  /** 每日 token 用量：最近 7 天（含今天，旧的在前；载荷形状在 shared/usage.ts）。回 `UsageDayTotal[]`，回填还在跑时可能是全 0——跑完会经 usage:event 推一份真值 */
  usageWeek: "usage:week",
  /** 主进程 → renderer 推送：用量账本每次变化（模型调用落账 / 回填完成）推一份新的 7 天快照（`UsageWeekEvent`） */
  usageEvent: "usage:event",
  /** 「价格 · 能力图」的数据（载荷形状在 shared/price-chart.ts）：分数快照 × 已添加型号 × 本地每任务成本，主进程现算。回 `PriceChartData` */
  usagePriceChart: "usage:price-chart",
  /** 自动更新：拉当前快照（`UpdaterSnapshot`，载荷形状在 shared/updater.ts）。之后的状态变化走 updaterState 推送 */
  updaterGet: "updater:get",
  /** 自动更新：手动检查（启动首查与 4h 定时在 main/updater/service.ts） */
  updaterCheck: "updater:check",
  /** 自动更新：用户确认后开始下载（autoDownload=false，库不自己下） */
  updaterDownload: "updater:download",
  /** 自动更新：取消正在进行的下载，退回 available */
  updaterCancel: "updater:cancel",
  /** 自动更新：退出并安装已下载的更新（quitAndInstall，安装前先收掉 agent utility 进程） */
  updaterInstall: "updater:install",
  /** 主进程 → renderer 推送：更新状态每次变化推一份完整快照（`UpdaterSnapshot`） */
  updaterState: "updater:state",
  /** 自动更新：最近几个版本的 Release 列表（`RecentReleasesResult`，主进程打 GitHub API 并缓存 10 分钟） */
  updaterRecentReleases: "updater:recentReleases",
  /** 会话回退：算计划（确认框列清单用），不执行 */
  sessionRevertPlan: "session:revert-plan",
  /** 会话回退：撤回目标消息及之后全部（对话 + pi 本子 + 文件快照） */
  sessionRevert: "session:revert",
  /** 单轮撤销：算计划（确认框列清单用），不执行 */
  sessionUndoPlan: "session:undo-plan",
  /** 单轮撤销：只还原这一轮改过的文件，pi 本子追加一条告知模型 */
  sessionUndo: "session:undo",
  /** 轮尾产物打开方式一：在内置浏览器「你的」tab 打开网页文件（仅会话文件账里的 .html/.htm/.svg） */
  sessionOpenArtifactInBrowser: "session:open-artifact-in-browser",
  /** 轮尾产物打开方式二：在系统文件管理器里定位它（仅会话文件账里记过的文件） */
  sessionRevealArtifact: "session:reveal-artifact",
  /** 编排面板协作图：一批会话的产物摘要（文件账里的文件数与扩展名），id → ArtifactSummary；读不到的 id 不在回执里 */
  sessionArtifactSummary: "session:artifact-summary",
  /** 发件箱（shared/outbox.ts）：发送前落盘、落账后删、启动时列出没落账的 */
  outboxPut: "outbox:put",
  outboxRemove: "outbox:remove",
  outboxList: "outbox:list",
  /** 星系设计稿（shared/planet-design.ts）：读 / 写工作区 planet/ 里的插件设计稿与伴随文件 galaxy.json */
  planetRead: "planet:read",
  planetWrite: "planet:write",
  /**
   * 子智能体档案（shared/sub-agent.ts）：星系设计面板里新建 / 改 / 删一个子智能体，写 planet/agents/<id>/agent.json
   * 与 galaxy.json 的名单。与聊天里 create_sub_agent / update_sub_agent 写的是同一份；写完主进程广播 subAgentsChanged。
   */
  subAgentCreate: "subagent:create",
  subAgentUpdate: "subagent:update",
  subAgentDelete: "subagent:delete",
  /**
   * 「生成形象」（shared/planet-avatar.ts）：给一颗天体出地表候选（幕后会话跑插件 planet-render）、读当前这一轮、
   * 按自然语言要求以旧候选为基础改、挑一张写进 planet/、取消。历史从 planet/ 里的原子写记录与插件账本合并读回。
   * 进度经 planetAvatarEvent 推（载荷 AvatarJobEvent，带整份状态）。
   */
  planetAvatarGenerate: "planet:avatar-generate",
  planetAvatarGet: "planet:avatar-get",
  planetAvatarHistory: "planet:avatar-history",
  planetAvatarSelect: "planet:avatar-select",
  planetAvatarCancel: "planet:avatar-cancel",
  planetAvatarEvent: "planet:avatar-event",
  /** 面板「用生图工具」开关：读 / 拨（真源是插件「行星造物」的策略文件，经它的脚本读写） */
  planetAvatarPolicyGet: "planet:avatar-policy",
  planetAvatarPolicySet: "planet:avatar-policy-set",
  /** 审查面板：列一个来源的全部改动（task / unstaged / staged / branch） */
  reviewList: "review:list",
  /** 审查面板：拉一个文件的 diff 正文（unified diff，按需） */
  reviewDiff: "review:diff",
  /** 专注模式：一个工作区此刻的 U / M 改动（含增删行数与当前分支名，载荷形状在 shared/focus.ts）。git 只读，与审查面板同一套 git-source */
  focusChanges: "focus:changes",
  /** 专注模式：时间到的系统通知（Electron Notification，点按聚焦窗口；载荷 FocusNotifyRequest） */
  focusNotifyDone: "focus:notify-done",
  /**
   * 专注模式：剩 5 分钟起跑的收工小结（载荷 FocusSummaryRequest / FocusSummaryResult）。
   * 主进程归拢素材（时段内有活动的所有会话 + 所选工作区 U/M），家务活模型在 agent
   * 进程里独立调用（不开会话、不落盘，同 classifyGreetings 的通道）。
   */
  focusSummarize: "focus:summarize",
  /**
   * 提示音记账：renderer 每真响一声就报一次（载荷 ChimeLogRequest，见 shared/notify.ts），
   * 主进程追加一行到 `<userData>/chime-log.jsonl`——事后对证「那一声是谁」。
   */
  notifyChimeLog: "notify:chime-log",
  /**
   * 专注模式：系统即将睡眠（powerMonitor 的 suspend，主进程 → renderer 单向广播，
   * 无载荷）。renderer 收到后按「睡眠即结束专注」处理当前一轮（用户 2026-10-28
   * 裁决：不考虑专注时合盖，睡就把这一轮收掉）。
   */
  focusSuspend: "focus:suspend",
  /** 电源状态（shared/power.ts）：renderer 主动问一次，返回 PowerState */
  powerState: "power:state",
  /** 电源状态变了（powerMonitor 的 on-battery / on-ac，主进程 → renderer 单向广播，载荷 PowerState） */
  powerChanged: "power:changed",
  /** 探测迁移来源：只 stat 固定清单里的路径，不读内容（返回 ImportDetectResult） */
  importDetect: "import:detect",
  /** 扫描勾选的来源（dry-run，入参 ImportScanInput）：产出可导入计划与跳过明细 */
  importScan: "import:scan",
  /** 执行导入（入参 ImportRunInput）：主进程重新扫描，按用户的选择与去向落盘（不接收计划，理由见 shared/import.ts） */
  importRun: "import:run",
  /**
   * 迁移的可选检查（入参 ImportGreetingCheckInput）：用子会话模型判断哪些新会话只是随手发的一句
   * hi / test（返回 ImportGreetingCheckResult）。只判断、不落盘
   */
  importCheckGreetings: "import:check-greetings",
  /**
   * 自定义来源路径：添加（入参 ImportCustomRootInput）——目录经该来源 validate 过才落盘，
   * 失败抛稳定错误码 IMPORT_CUSTOM_ROOT_INVALID:*；成功返回更新后的清单（ImportCustomRoot[]）
   */
  importCustomRootsAdd: "import:custom-roots:add",
  /** 自定义来源路径：移除一条（入参 ImportCustomRootInput），返回更新后的清单 */
  importCustomRootsRemove: "import:custom-roots:remove",
  /** 目录选择框（renderer 无文件系统权，主进程开）：选中返回绝对路径，取消返回 null */
  importPickDirectory: "import:pick-directory",
  /** 中心存储里的全部 skill（含没链进任何集合的） */
  skillList: "skill:list",
  /** 把 skill 链进一个集合（global 或某个 workspace）；互斥规则见 SkillScope */
  skillLink: "skill:link",
  /** 把 skill 从一个集合里移出（只删链接，永不碰中心存储） */
  skillUnlink: "skill:unlink",
  /** 清掉一条 skill 的全部断链引用（missing 后的收尾动作） */
  skillClean: "skill:clean",
  /** 导入用户已有目录：主进程开目录选择框，store 条目做成指向真身的 symlink（4-1）。返回 slug，取消返回 null */
  skillImport: "skill:import",
  /** 读详情（已拆成 name / description / 正文）；不存在返回 null */
  skillRead: "skill:read",
  /** 改详情。缺席的字段不动，frontmatter 其它字段原样保留 */
  skillWrite: "skill:write",
  /** 在系统文件管理器里揭示该 skill 目录（新建 / 删除走这里，不自建 UI） */
  skillReveal: "skill:reveal",
  /** 归档一条你自己的技能：文件夹挪到 skills-archive，链接全删，记下原范围（可恢复） */
  skillArchive: "skill:archive",
  /** 已归档的技能列表（能力面板底部的折叠分组） */
  skillArchived: "skill:archived",
  /** 恢复一条归档：挪回原 slug、按记录的范围重建链接；重名以数据返回，不抛 */
  skillRestore: "skill:restore",
  /** 移除一条你自己的技能：文件夹移到系统废纸篓（可找回），链接全删 */
  skillTrash: "skill:trash",
  /** MCP server 列表与它们此刻的连接状态 */
  mcpList: "mcp:list",
  /** 用系统默认编辑器打开 mcp.json（加减 server 走文件，不做表单） */
  mcpOpenConfig: "mcp:open-config",
  /** 重读 mcp.json 并拆掉全部 MCP 连接（下一轮开机按新配置重建；已开任务的工具集不变） */
  mcpReload: "mcp:reload",
  /** 加一台 server（4-2）：写 mcp.json 后自动重连 */
  mcpAdd: "mcp:add",
  /** 删一台 server（4-2）：写盘后自动重连 */
  mcpRemove: "mcp:remove",
  /** 启停一台 server（4-2）：改 disabled 字段后自动重连 */
  mcpSetDisabled: "mcp:set-disabled",
  /**
   * 插件。已装页的一切读写：列表 = 真插件 + 原来的技能 / MCP 显示成的
   * 「一样东西的插件」（PluginView），范围与配置的写入按视图 id 的前缀分派到各自的真源。
   */
  pluginList: "plugin:list",
  /** 开轮之外的技能选取面（右栏 `/` 选取、聊天里的 read SKILL.md 徽标）要认的插件技能，SkillMeta 形状 */
  pluginSkills: "plugin:skills",
  /** 目录选择框（renderer 无文件系统权，主进程开）：选中返回绝对路径，取消返回 null */
  pluginPickFolder: "plugin:pick-folder",
  /** 安装前预览：读出它带了什么、MCP 命令行、冲突；复制 / git 先暂存，确认的就是装上的 */
  pluginPreview: "plugin:preview",
  /** 放弃一次预览：清掉暂存目录 */
  pluginDiscard: "plugin:discard",
  /** 确认安装（入参 PluginInstallRequest）；冲突 / 暂存失效以数据返回，不抛 */
  pluginInstall: "plugin:install",
  /** 改启用范围（入参视图 id + PluginScope）；旧技能 / MCP 映射到 skill link 与 mcp.json */
  pluginSetScope: "plugin:set-scope",
  /** 改一个配置项（入参插件名、键、值或 null=清除）；敏感值进系统密钥库 */
  pluginSetConfig: "plugin:set-config",
  /** 卸载 = 归档不是删除（链接安装只归档记录，绝不碰源文件夹） */
  pluginUninstall: "plugin:uninstall",
  /** 卸载归档的只读清单（plugins-archive/*.json；无入参）：能力面板底部「已归档」按工作区列出，不含恢复 */
  pluginArchived: "plugin:archived",
  /** 在系统文件管理器里打开插件目录 */
  pluginReveal: "plugin:reveal",
  /** 重新读目录（改了源文件夹、清单后）并让 MCP 连接按新配置重建 */
  pluginReload: "plugin:reload",
  /** 读一条插件技能的 SKILL.md 原文（详情页「工作流」里点技能只读查看；入参插件名 + 技能 slug） */
  pluginSkillFile: "plugin:skill-file",
  /** 载入 / 轮询一个插件的看板（契约在 plugin-panel.ts）：每张卡的 iframe 地址 + 数据；stamp 没变回 unchanged（只是几次 stat） */
  pluginBoardLoad: "plugin:board-load",
  /** 草稿预览（一）：工作区里**还没安装**的插件文件夹的扫描结果，与已装页同一形状的 PluginView（入参 PluginDraftLoadRequest；路径必须在该工作区根内） */
  pluginDraftLoad: "plugin:draft-load",
  /** 草稿预览（二）：同一个草稿文件夹的看板，给出与 `plugin:board-load` 同形的快照 */
  pluginDraftBoardLoad: "plugin:draft-board-load",
  /**
   * 「正在做」列表：所有工作区里 `<工作区根>/plugins/*\/` 下有清单、还没安装的插件文件夹（无入参，回 PluginDraftEntry[]）。
   * 用户中途离开、之后回来接着做的入口；每一行还带着最近对它 preview_plugin 的会话。
   */
  pluginDrafts: "plugin:drafts",
  /** 卡里点按钮的回传：校验后原子追加到插件数据目录的 actions.jsonl（带 card 字段），不做别的 */
  pluginPanelAction: "plugin:panel-action",
  /**
   * 全局周看板（契约在 plugin-board.ts）：入参 BoardWeekRequest（当地周一 00:00），回 BoardWeekResponse——
   * 7 天各自的 items（过去的自动化运行 + 那次会话里 show_plugin_board 的卡快照）与 planned（按排期推算、还没到的）。
   */
  boardWeek: "board:week",
  /** 按快照画卡：模板哈希 → 一次性 iframe 地址（入参 BoardFrameRequest，回 BoardFrameResult；哈希不合规 / 仓库里没有回 null） */
  boardFrame: "board:frame",
  /** 截宿主窗口里的一块看板（入参 BoardShotRequest，回 BoardShotResponse；只截 event.sender 自己的页面） */
  boardShot: "board:shot",
  /** 回答里的 ```html-embed 内嵌交互图：包好的文档 → 一次性 iframe 地址（契约在 chat-embed.ts；入参不合规回 null） */
  chatEmbedFrame: "chat:embed-frame",
  /**
   * 对话里「装上插件」那一行的「安装」（入参 PluginRowInstallRequest，回 PluginRowInstallResult）。
   * 那一行是 agent 的 install_plugin 留下的（带 MCP / 范围是所有工作区；旧会话里还有当时在手动档留下的）：主进程重新校验会话、
   * 路径与指纹，对得上才装；不对以数据返回，不抛
   */
  pluginInstallFromRow: "plugin:install-from-row",
} as const;

export type IpcChannel = (typeof ipcChannels)[keyof typeof ipcChannels];

/** agent:live-phases 的回执：只列不在 idle 的会话（sessionId → phase） */
export type LiveSessionPhases = Readonly<Record<string, Exclude<SessionPhase, "idle">>>;

/**
 * 主进程交给 agent 进程的环境变量：pi.dev 目录覆盖层的缓存文件（Orbita 自己的数据目录里）。
 * 缺席（单测、裸跑 runtime）时目录缓存只留在内存，不落盘——绝不退回 pi CLI 的 ~/.pi/agent。
 */
export const CATALOG_CACHE_ENV = "ORBITA_MODEL_CATALOG_CACHE";

/**
 * pi 内建 provider 目录里的一条。目录由 pi 维护，我们零维护——用户选中名字就拿到官方
 * baseUrl / 协议 / 模型清单。内建快照随 pi 版本发布；agent 进程启动时与之后每 4 小时，
 * 再为预置服务商用到的那几份目录向 pi.dev 拉一次覆盖层（src/agent/model-catalog.ts），
 * 所以新型号不必等 pi 发版。
 */
export interface BuiltinProvider {
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  models: BuiltinModel[];
}

/**
 * 目录模型自带的官方参数（费率单位 $ 每百万 token；pi 的分段计价 tiers 剥掉——无消费者）。
 * 只服务设置面的展示与占位：真正建会话时 runtime 直接从 pi 注册表取活值。
 */
export interface BuiltinModel {
  id: string;
  /**
   * 目录里的显示名（「Kimi K3」「Claude Opus 4.6」）。菜单与设置页的主文字按「声明里的名字 >
   * 白名单 > 这里 > id」取（model-defaults 的 modelDisplayName）。目录名就是 id 本身时不带
   * （pi.dev 的 kimi-for-coding 就是这样）——那不是名字。
   */
  name?: string;
  contextWindow: number;
  maxTokens: number;
  /**
   * 目录声明的输入模态。**要过 IPC 到 renderer**：模型行的图片徽标与弹窗的
   * 「Inherit」档位都得知道这个 id 到底能不能吃图，否则用户只能靠手动开关猜。
   */
  input: ("text" | "image")[];
  /** 能不能思考（目录 / 白名单口径）。可选：不认识就缺席，消费方兑 false——「不确定就不发」 */
  reasoning?: boolean;
  /**
   * 这个模型真实支持的思考档（pi 的 getSupportedThinkingLevels 在 agent 进程算好，
   * 只以数据过 IPC——派生结论不建第二份真源）。缺席 = 未知：菜单按全量显示，
   * 开轮后由 thinking 事件纠真。
   */
  supportedThinkingLevels?: ThinkingLevel[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/**
 * 一次自动重试的等待态。对话主链路（auto_retry）与压缩/摘要的 LLM 调用
 * （summarization_retry）共用同一份形状。startedAt 由 agent 进程盖时间戳——
 * renderer 据此算活倒数，切走再切回不重启；事件不落盘，旧会话没有历史重试。
 */
export interface RetryStatus {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  /** 等待开始的时刻（epoch ms，agent 进程时钟） */
  startedAt: number;
  errorMessage: string;
}

/**
 * 一条会话到此刻的用量。**pi 的 `SessionStats` 只搬界面要显示的那几项**（D1，2026-09-03）。
 *
 * 为什么不直接透传 pi 的类型：
 * 1. 透传会把 `@earendil-works/pi-coding-agent` 漏进 shared 契约，而 AGENTS.md 的架构边界
 *    写的是「适配层吸收内核差异，换内核时 renderer 不动」。
 * 2. 它要**落盘**（`SessionMeta.stats`）。落盘的形状必须是我们自己拥有、能逐字段校验的，
 *    不能是 pi 随时可能加字段的结构。
 * 3. pi 的 `SessionStats` 里我们只用 3/10 个字段（sessionFile / sessionId / 四个计数都无消费者）。
 *
 * 口径随 pi：跨整条 session 累计，**包含已经被压缩掉的那些历史**——那些 token 是真花了钱的。
 */
export interface AgentStats {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  /** 累计花费（美元）。provider 没有价目表时是 0——**0 不是免费，是不知道** */
  cost: number;
  /**
   * 上下文占用。**压缩刚做完、下一次模型响应之前 pi 自己也不知道**，那时 `tokens` 是 null，
   * 界面要如实留白而不是显示 0（显示 0 会让人以为上下文被清空了）。
   * `null` 本体 = 连窗口都不知道（pi 的 `contextUsage` 缺席）。
   */
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null;
}

/**
 * create / setModel 共用的 provider 装配载荷。**明文密钥只在主进程 → agent 进程
 * 这一跳出现，永不进 renderer**——renderer 侧只报 id，主进程负责装配。
 * 内建 id（zai / deepseek…）只靠 apiKey 就够，自建网关必须带 baseUrl / api / models，
 * 否则 pi 不知道往哪发。models 上的可选参数字段是用户覆盖声明（用户 > pi 目录 > 兜底）。
 */
export interface ProviderSecrets {
  id: string;
  api: string;
  baseUrl: string;
  /** api_key 的明文，或 OAuth 的访问令牌（sk-ant-oat…，pi 端自动切换 Bearer 头） */
  apiKey: string;
  headers?: Record<string, string>;
  models: ModelDecl[];
  /**
   * pi 目录里这家叫什么（`KnownProvider.catalogId`，如 zhipu-coding ↔ zai-coding-cn）。
   * 官方参数按它去查；缺席 = 目录里没这家（自建网关）。以前靠展开运算符夹带过线，没进契约。
   */
  catalogId?: string;
  /**
   * 这家的目录说了算（`KnownProvider.catalogAuthoritative`）：本家目录收录了的型号，
   * 白名单不覆盖——聚合网关会收窄型号能力（OpenCode Go 的 kimi-k3 只开 max 一档），
   * 型号的通用口径在它那里不成立。目录没收录的型号仍由白名单补。
   */
  catalogAuthoritative?: boolean;
  /**
   * 多协议网关（`KnownProvider.protocolPerModel`）：本家目录收录的型号各走目录给它的协议。
   * 只在实例地址属于这家某组官方端点时为 true（known-providers 的 endpointHintsOf）。
   */
  protocolPerModel?: boolean;
  /**
   * 实例地址所在那一组官方端点，按协议各一个地址（存的是旧写法 zen/go，这里就是 zen/go 那组）。
   * 与 protocolPerModel 同进同出：型号的协议与条目不同时，地址从这里取。
   */
  access?: { api: string; baseUrl: string }[];
}

/**
 * `provider:oauth-login` 的入参。登录即保存：主进程成功后 upsert 这条 provider
 * （scheme oauth）并落盘凭据。重登录（create=false）时模型清单沿用盘上的——
 * 换令牌不该把用户配好的模型一并抹掉。
 */
export interface OauthLoginInput {
  id: string;
  /**
   * 走哪家的登录流程 = 目录条目 id（`claude` / `openai-codex` / `github-copilot` / `xai`）。
   * 也决定新建时落盘的 kind 与默认 endpoint。
   */
  kind: string;
  displayName: string;
  /** 新建时 true（id 撞名拒绝）；已有 provider 重登录时缺省 */
  create?: boolean;
  /** 仅 create 时生效：登录后启用的模型清单（一般空，登录后用 Fetch 拉取） */
  models?: ModelDecl[];
}

/** 设备码登录要用户在浏览器里输入的码（providerOauthDeviceCode 的载荷） */
export interface OauthDeviceCode {
  /** 哪个 provider 的登录（OauthLoginInput.id） */
  id: string;
  userCode: string;
  /** 输入验证码的页面（主进程已经替用户打开过一次） */
  verificationUri: string;
}

/**
 * 一轮 agent 调用的完整开工上下文（runtime 无状态化后每次都要带）：
 * pi 只当无状态循环，每轮开 → 跑 → 销毁，「建会话」不再是独立的一步——
 * 原本 create 需要的全部上下文，随每次 submit / interrupt / compact 一起给。
 * renderer 只报 providerId，明文密钥由主进程装配（ProviderSecrets）后发给 agent 进程。
 */
export interface AgentTurnContext {
  sessionId: string;
  cwd: string;
  /** 这条会话属于哪个工作区；null = 不属于任何工作区（侧栏 TASKS 节点下那些）。首次 submit 时主进程用它建 meta */
  workspaceId: string | null;
  /**
   * 续跑 pi 的本子：把它自己的 session 文件路径还给 pi（`SessionManager.open`）；
   * null = 开新本子（`.create`）。
   */
  resume: { piSessionFile: string } | null;
  providerId: string;
  modelId: string;
  /**
   * 这轮跑在哪一档思考上。**必填**：可选就会静默退到
   * pi 解析链的用户全局配置——正是这一刀要修的病。真源是 SessionMeta，
   * 主进程与 renderer 都从它读；模型 clamp 后的真值经 `thinking` 事件回传。
   */
  thinkingLevel: ThinkingLevel;
}

/** 发一轮（renderer → 主进程的载荷） */
export interface SubmitAgentInput extends AgentTurnContext {
  text: string;
  /**
   * 随这条消息发的图片（原图 base64，缩放在 agent 进程做）。缺席 / 空 = 纯文本。
   * 有图时 text 可以为空串——只发一张截图也是一句完整的话。
   */
  images?: PromptImage[];
  /**
   * 随消息引用的文件（**纯路径，不携内容**，模型用 read 工具自己读）。
   * external 的由主进程在发送前复制进会话附件目录并改写指向；落盘与组装的语义
   * 见 `shared/prompt-attachments.ts`。
   */
  files?: PromptFileRef[];
  /** 随消息发的粘贴文本块（全文、永不截断），按加入顺序；agent 进程组装进正文之后 */
  pasted?: string[];
  /**
   * 只在**开新会话的那一轮**有意义：false = 这条会话不自动压缩（编排入口页「新开专门的会话」）。
   * 主进程这一轮就按它装配压缩参数，并在建 meta 时把它落成 meta.autoCompact；之后的轮次读 meta，不再看它。
   * 缺席 = 跟随全局设置。
   */
  autoCompact?: false;
  /**
   * 只在**开新会话的那一轮**有意义：true = 这条会话留在本地（输入框旁的「这条先不共享」）。主进程建 meta 时
   * 把它落成 meta.keepLocal——在第一条记录落盘之前，所以首条消息、标题、这条会话存在与否都不会上传。
   * 缺席 = 照常（在共享着的工作区里就共享）
   */
  keepLocal?: true;
  /**
   * 只在**开新会话的那一轮**有意义：这条是聊天探索（主进程建 meta 时落 meta.kind）。之后的轮次只看 meta，
   * 不看载荷——一条已有的智能体会话不会因为载荷里多一个字段就变成聊天，反过来也一样
   */
  kind?: "chat";
  /** 只在开新会话的那一轮有意义：这条智能体会话是从哪条聊天转交出来的（建 meta 时落 meta.fromChat） */
  fromChat?: ChatHandoffSource;
  /** 只在开新聊天的那一轮有意义：这段是「问璇玑」开的（建 meta 时落 meta.askOrbita）。之后的轮次只看 meta */
  askOrbita?: true;
  /**
   * 输入框上方那几行里用户留着「开给队友」的本机会话 id（只有输入框发的带）。主进程按 openableOnSend 再判一次，
   * 过了的才记进这条会话的 meta.openedRefs；消息正文里引用标签的 share 只是给读者看的，上传侧从不据它开任何会话
   */
  openRefs?: string[];
}

/** 手动压缩（renderer → 主进程）。压缩是一次真实的 LLM 调用，同样要带全套开工上下文 */
export interface CompactAgentInput extends AgentTurnContext {
  instructions?: string;
}

/** `session:workbench-stat` 的回执。目录不存在时 exists=false、fileCount=0；fileCount 递归计文件不计目录 */
export interface SessionWorkbenchStat {
  path: string;
  exists: boolean;
  fileCount: number;
}

/**
 * 开轮目录清单（文件系统 2026-09-22 裁决）。一个工作区就是一个用户能在 Finder 里打开的文件夹（cwd）；
 * 附加目录挂在工作区上；工作台属于会话、住在 userData。三者都只是告知模型「可以去哪」。
 */
export interface TurnDirectories {
  /** 工作区的附加目录（`Workspace.attachedDirs`），绝对路径，按用户挂上的顺序。Home 会话恒为空 */
  attached: string[];
  /**
   * 本会话的工作台 `<userData>/workbenches/<sessionId>/`：plan / handoff / 草稿的落点。
   * **目录可能还不存在**（首次写入才建，空会话不占目录），模型用时自己 mkdir。
   * 不套在 sessions/ 里：protectedPaths 把整个 sessions/ 设为工具面只读，工作台必须可写。
   */
  workbench: string;
  /**
   * 父子会话关系与会话内工作台事实。`relation` 是**对方**相对本会话的角色：
   * runtime 靠父那一项判断本会话是不是子会话，决定注册哪些通道工具、讲哪段角色指引。
   * 这些行**不直接进系统提示词**（派出 / 删除子会话会改清单、打断提示缓存）；对方工作台
   * 改由 delegate 回执与每条通道信封告知模型。只告知不硬拦（同 attached）。
   *
   * 缺席 = 没有父子关系（绝大多数会话）。
   */
  related?: { sessionId: string; relation: "parent" | "child"; label: string; path: string }[];
  /**
   * 受管浏览器「你的」tab 的下载目录（设置 › 浏览器，缺席 = 系统下载文件夹）。用户在浏览器里
   * 下载的论文、导出文件落在这里；agent 可读写，帮用户按对话整理。只告知不硬拦（同 attached）。
   */
  browserDownloads?: string;
  /**
   * 聊天探索的一轮才有：用户在这条聊天里附上、按原位置引用的文件与文件夹（没复制进附件目录的那些：文件夹、
   * 超过复制上限的文件），绝对路径。聊天的读工具只认它、附件目录与工作台（agent/chat-tools.ts 的路径闸）。
   * 缺席 = 没有按原位置附上的东西。
   */
  granted?: string[];
}

/** `channel:speak` 的载荷：用户在通道 composer 里代父发的那句话 */
export interface ChannelSpeakInput {
  parentId: string;
  childId: string;
  text: string;
  /** 投递方式（默认 steer，可切 turn end = followUp）：子在跑时注入不断轮，子空闲退化普通开轮 */
  delivery: ChannelDelivery;
}

/** `channel:stop` 的载荷：用户终止这个子会话（语义见 ipcChannels.channelStop 的注释） */
export type ChannelStopInput = ChannelKey;

/**
 * 电脑使用（computer use）的开轮现场（submit / interrupt / compact 共用）。**主进程从设置
 * 现读装配**（同其它每轮现读字段的纪律）：agent 进程不读设置文件，只收数据。
 *
 * 由原来的 `computerUse: boolean` 长成对象，是因为模型还需要知道**沙箱这次有没有出网**：
 * 设置里关掉出网后任何网页都打不开，而模型只能从 Chromium 的
 * `ERR_INTERNET_DISCONNECTED` 里猜原因，于是反复重试导航。这个事实只有主进程知道
 * （settings.computerUse.allowNetwork，经 effectiveAllowNetwork 兑缺省），所以随开轮命令
 * 带过来——**同一个设置、同一次读取**，不另开一套设置通道。
 */
export interface ComputerUseTurnContext {
  /** 实验开关 settings.experimentalFeatures["computer-use"]：开着才注册沙箱工具组 */
  enabled: boolean;
  /**
   * 这台机器是不是 Windows（`computerUsePlatformSupport(process.platform).supported`，
   * 唯一的平台判定在 shared/computer-use-platform.ts）。非 Windows 上**工具组不注册**：
   * 拒绝文案在那里只能给出「去设置里启动沙箱」，一句永远做不到的建议，模型会反复重试。
   * 与 enabled 分开两个字段：设置页仍要保留入口与说明（它读的是同一个谓词）。
   */
  platformSupported: boolean;
  /**
   * 沙箱是否允许出网（`effectiveAllowNetwork`，**缺席即允许**）。false = 宿主渲染的 .wsb
   * 带 `<Networking>Disable</Networking>`，网页打不开是设置造成的，不是网站的问题。
   * 只在 enabled 为 true 时有意义（开关关着时沙箱工具根本不注册）。
   *
   * **它只说用户选了什么，不说这个后端做不做得到**——两件事分开两个字段。
   */
  allowNetwork: boolean;
  /**
   * 这个后端能不能真的把出网关掉（`backendNetworkControl`，见 shared/computer-use.ts）：
   * wsb / qemu 能，isolation-session 不能（它就在用户这台机器的另一个登录会话里）。
   *
   * 只有 `allowNetwork === false && networkControlled === true` 时「没有出网」才是事实；
   * 少了这一格，L2b 上的模型会被通知一件不存在的事（它其实在用户本机的网络上）。
   * 由主进程用「设置里的 backend + allowNetwork」算好，agent 进程不自己读设置。
   */
  networkControlled: boolean;
  /**
   * 界面语言（`effectiveLanguage(settings.language)`，2026-11-28）。工具回执的正文要跟它走：
   * 回执是给用户看的（「已在沙箱浏览器里打开…」「已输入 12 个字符」），中文界面里出现整句英文
   * 就是夹生字。**缺席按 `en`**（与界面缺省一致，也与这些句子改动前的样子一致）。
   */
  uiLanguage?: "zh" | "en";
}

/**
 * 意图系统（实验功能 intent-system）的开轮装配（submit / interrupt 共用）。
 * **主进程装配**（同 skillsDirs / directories 的纪律）：开关状态、intent-lab 地址、
 * 渠道与模型选择、会话标题都从设置与 meta 现算，agent 进程只收数据。
 * 缺席 = 开关关闭或这一轮不召回，runtime 走与 main 完全一致的路径。
 */
export interface IntentTurnContext {
  /** intent-lab 服务地址（settings.intent.baseUrl，缺省 http://127.0.0.1:8723） */
  baseUrl: string;
  /** 会话标题（meta.title；没生成就空串，契约允许） */
  title: string;
  /** 按渠道解析好的 /recall models 覆盖（INTENT_MODELS_BY_CHANNEL）；缺席 = 不带字段 */
  models?: IntentRecallModels;
}

/** `channel:event` 的推送载荷。status 是派生值（channelStatus），主进程算好推——
renderer 不必为更新通道列的状态徽标拉一份全量账本 */
export type ChannelEvent =
  | {
      type: "message";
      parentId: string;
      childId: string;
      message: ChannelMessage;
      /** 子会话工作台的绝对路径：renderer 组子→父信封时随每条回报重新告知模型 */
      childWorkbench: string;
    }
  | { type: "status"; parentId: string; childId: string; status: ChannelStatus };

/** 主进程 → agent 进程 */
export type AgentCommand =
  | {
      /**
       * 开一轮：open（piSessionFile 有值就续，没有就新建）→ prompt → 跑完销毁。
       * 同一会话已在跑时 agent 进程抛 already running。
       */
      type: "submit";
      sessionId: string;
      text: string;
      /** 随消息发的图片（原图 + 主进程铸的原图引用），语义见 SentImage */
      images?: SentImage[];
      /** 随消息引用的文件（external 的已复制进会话目录、path 已指向副本），语义见 SentFileRef */
      files?: SentFileRef[];
      /** 随消息发的粘贴文本块，语义见 SubmitAgentInput.pasted */
      pasted?: string[];
      cwd: string;
      /**
       * 这条会话属于哪个工作区；null = 不属于任何工作区。
       * **MCP 连接按它分片**（同一工作区共用一份，不同工作区各一份实例），
       * 工具描述里的工作区绑定也用它——agent 进程不认工作区，只收这个 id。
       */
      workspaceId: string | null;
      /**
       * 所属工作区的名字（workspaceId 翻译过来的那份，给模型的提示词用：
       * store-tools 的 scope 指引要告诉模型这条会话属不属于工作区）。
       * **可选，缺席 = 有工作区但翻不出名字**（旧夹具 / 工作区已删）——提示词里
       * 如实说「未知」，不猜。workspaceId 为 null 时省略。
       */
      workspaceName?: string;
      provider: ProviderSecrets;
      modelId: string;
      /** 这轮的思考档（同 AgentTurnContext.thinkingLevel；开轮命令必带，不退 pi 全局配置） */
      thinkingLevel: ThinkingLevel;
      /**
       * pi 把自己的 session 文件放在哪。**由主进程给**——runtime 不做路径策略决定。
       */
      piSessionDir: string;
      /**
       * 本会话的附图原图目录（`sessions/<会话id>.attachments/` 的绝对路径）。
       * 图片字节预算把早期图片换成占位时要给出可 read 回来的原图绝对路径
       * （image-byte-budget.ts），而 `original` 引用是相对的、目录布局是主进程的
       * 路径策略——同 `piSessionDir` 的纪律，由主进程铸好随轮发。
       */
      attachmentsDir: string;
      /**
       * 工具永不许写的目录（会话账本 sessions/ 与 pi 的本子 pi-sessions/）。
       * **主进程定，agent 进程只收数据**（同 piSessionDir 的纪律）：工具闸门拦——「会话记录不可变」是不变量。
       */
      protectedPaths: string[];
      /**
       * skill 的链接集合目录（2-1 起是数组：global 恒在，当前工作区再加一条）。
       * **路径由主进程给**（同 `piSessionDir`）：哪个集合对该会话生效是主进程的策略，
       * agent 进程只收数据。目录里是指向中心存储的 symlink，pi 的加载器跟符号链接。
       *
       * 目录不存在不是错，当作一个 skill 都没链（pi 内部先 existsSync 拦一道）。
       */
      skillsDirs: string[];
      /**
       * 开轮目录清单（2026-09-22 裁决）：除 cwd 外这条会话的 agent 还能去哪。
       * **只告知不硬拦**：runtime 把它拼进 systemPrompt，工具面仍是 cwd 加 protectedPaths 黑名单——
       * pi 的 read/write 只把相对路径 resolve 到 cwd，不做包含性校验，白名单硬拦是新功能不是这个字段的事。
       * **主进程装配**（同 skillsDirs / protectedPaths 的纪律）：附加目录来自工作区记录，
       * 工作台路径由 session id 派生，agent 进程只收数据。缺席 = 不注入这段（旧测试夹具）。
       */
      directories?: TurnDirectories;
      /**
       * MCP server 配置。**传解析好的而不是文件路径**：读文件与讲错误是主进程的事
       * （跟 skillsDir 同一条纪律），而且 env 里往往有密钥，路径传过去等于让
       * agent 进程自己去读一份我们已经读过的敏感文件。
       *
       * **每轮送的是「这一轮那个工作区该看到的那一份」**：主进程已经按工作区白名单
       * 筛过、把 `${workspaceFolder}` 换成了那个工作区的根。连接按 (工作区, server)
       * 建：同一个 server 名在不同工作区是不同实例，同一工作区的多条会话共用一份
       * （每条会话各拉起一份 `npx some-server` 会让子进程随会话数线性增长）。
       */
      mcpServers: Record<string, McpServer>;
      /** 有值就让 pi 打开这份它自己的 session 文件（续），没有就新建（`SessionManager.open` vs `.create`） */
      piSessionFile?: string;
      /**
       * 自动压缩偏好（A-1）。**主进程从设置装配**，renderer 的开轮载荷不携带；
       * runtime 开轮时按本轮模型的窗口换算成 pi 的 reserveTokens / keepRecentTokens
       * 覆盖进去。缺席（理论上不发生，主进程兜 COMPACTION_DEFAULT）= pi 出厂默认。
       */
      compaction?: CompactionSetting;
      /**
       * commit / PR 的 Orbita 标识开关。**主进程从设置装配**（同 compaction）：
       * runtime 不读设置文件，只收数据，每轮拼进 system prompt。
       * 缺席 = 开启（与设置契约同一口径）。
       */
      gitAttribution?: boolean;
      /**
       * 署名用哪门语言（PR 描述里那一行）。**主进程按设置算好**（`effectiveLanguage`：
       * 单语主题说了算，双语主题听语言设置），runtime 只收数据。缺席 = "en"。
       */
      attributionLanguage?: Language;
      /** 「先给我看计划」偏好（settings.planFirst）：主进程每轮现读；缺席 = 关 */
      planFirst?: boolean;
      /** 回答偏好（全局 + 本会话工作区那一层）：主进程每轮现读；两层都空时不带。runtime 只给根会话用 */
      answerPreferences?: AnswerPreferences;
      /**
       * 插件工具的注册开关。用户开轮时主进程恒带 true（插件 2026-11-06 转正）；runtime 据此注册
       * install_plugin / list_plugins / preview_plugin（只给根会话）。缺席 = 不注册（不经 submitTurn 的开轮）
       */
      pluginTools?: boolean;
      featuresOff?: FeatureId[];
      /**
       * 「互联」这一组工具（read_others、交接、linked_*）的注册开关：主进程每轮现算——ORBITA_REMOTE_FIXTURE 开着，或 remote.json
       * 里至少配了一台互联电脑，且能力页上的「互联」对这条会话的工作区开着，才带 true。缺席 = 不注册（模型看不到这些工具，而不是调了再说「没配」）。
       * 聊天只认 linked_*，且只有「问璇玑」开的那段（meta.askOrbita）才可能带 true
       */
      cloudSessions?: boolean;
      /**
       * 意图系统（实验功能 intent-system）：开关开且这是根会话的用户原话时主进程
       * 装配（intentTurnEnv 的纯推导）。缺席 = 不召回，runtime 走与 main 完全
       * 一致的路径（不调 recall、不发卡片事件）。
       */
      intent?: IntentTurnContext;
      /**
       * pi 本子还没消化的 user 原话（此前召回失败 / 取消轮留下的尾巴，旧→新）。
       * 主进程从转录尾部推导（pendingBackfillFromRecords），**与 intent 开关无关**
       * 地随开轮命令带——prompt 之前逐条 appendMessage 补记，两本账对齐。
       * 开关全关时不装配（与 main 行为一致的边界代价，见主进程装配处注释）。
       */
      backfill?: string[];
      /**
       * 实验功能「电脑使用」的开关（settings.experimentalFeatures["computer-use"]）。
       * **主进程从设置装配**（同 pdfCitations）。enabled 为 true 时 runtime 才注册沙箱工具组
       * （computer_* / sandbox_*）；缺席 = 关——关着时模型根本看不到这些工具（不是执行时才拦）。
       * allowNetwork 决定提示词里要不要讲「这次沙箱不能上网」。沙箱本身由用户在设置页启停。
       */
      computerUse?: ComputerUseTurnContext;
      /**
       * 记忆系统的轮前召回开关。用户开轮时主进程恒带 true（记忆系统 2026-11-06 转正）——召回对根会话与子会话都生效
       * （子会话读不写，写入门禁在主进程的轮后路径）。缺席 = runtime 不问记忆。
       */
      sessionMemory?: boolean;
      /**
       * 自动化工具的注册开关。**主进程装配**：这条会话
       * 既不是子会话也不是自动化自己跑出来的（防递归）才带 true；runtime 据此注册
       * automation_create / list / cancel。缺席 = 不注册，命令形状与 main 一字不差。
       */
      automationTools?: boolean;
      /**
       * 子智能体工具（create_sub_agent / update_sub_agent / revise_sub_agent_avatar / list_sub_agents）的注册开关。**主进程装配**：
       * 编排形态、会话属于某个工作区、且是根会话（主智能体）才带 true——星际空间没有主星，不能建行星。缺席 = 不注册。
       */
      subAgentTools?: boolean;
      /**
       * 这条会话是替哪个子智能体干活（attributionOf(meta)，指名派活时记下）：主进程每轮按它现读档案，
       * runtime 把职能讲进系统提示。缺席 = 普通会话 / 档案读不到（降级成普通子会话，不拦开轮）。
       */
      subAgent?: SubAgentTurnIdentity;
      /**
       * 聊天探索的一轮（主进程按 meta.kind 判）：工具面换成聊天的显式白名单（读用户给的文件、写进工作台、内置浏览器，
       * 见 agent/chat-tools.ts；featuresOff 里关着的组同样拿掉），cwd 是这条聊天的工作台，系统提示词整份换成聊天那份。缺席 = 智能体的一轮
       */
      chat?: true;
      /**
       * 在互联电脑上由执行器跑的一轮（shared/remote-agent.ts）：没有主进程可问，工具面换成 LINKED_AGENT_TOOLS 这份显式白名单，
       * 不连 MCP、不召回记忆、不注册任何要回主进程答的工具。缺席 = 本机的一轮
       */
      linked?: true;
      /** linked 那一轮在哪台电脑、以谁的身份、那边有哪些命令行智能体：讲进系统提示的开头。缺席 = 应用没说（老助手） */
      linkedPlace?: LinkedPlace;
      /** linked 那一轮能把活交给哪些命令行智能体（子会话，shared/linked-sub.ts）。缺席 = 老助手，没有这件工具 */
      linkedSub?: RunnerSub;
    }
  /**
   * 用 text（一条用户消息）异步生成会话标题（C-3）。**结果不当场返回**：标题
   * 生成是一次独立的小 LLM 调用，成功经 `title` 事件回传；失败/模型拒答不发事件，
   * 门禁（meta 的 titleSource 仍是 derived）不变，下一条用户消息自然重试。
   */
  | {
      type: "generateTitle";
      sessionId: string;
      text: string;
      /**
       * 家务活模型（设置里的 choreModel，给任务起名等小活用）。**主进程解好密钥面再发**：
       * runtime 不读设置也不读密钥库，只收数据（同开轮命令的 provider）。
       * 缺席 = 用会话当前的模型（原有行为）；指的 provider 已删或解析失败时
       * 主进程同样不带，标题不因此停掉。
       */
      model?: { provider: ProviderSecrets; modelId: string };
    }
  | {
      /**
       * 迁移的「只说了句 hi / test」检查：messages 是一批会话各自唯一的那条用户消息（主进程已截短），
       * 结果经 `greetingsClassified` 事件按 requestId 回传。独立的小调用，不开会话、不落盘。
       * 模型与密钥面由主进程解好再发（同 generateTitle 的 model）。
       */
      type: "classifyGreetings";
      requestId: string;
      provider: ProviderSecrets;
      modelId: string;
      messages: string[];
    }
  | {
      /**
       * 专注模式的收工小结：prompt 是主进程归拢好的素材正文（时段内会话流水 + 工作区
       * U/M），结果经 `focusSummarized` 事件按 requestId 回传。独立小调用，不开会话、
       * 不落盘；模型与密钥面由主进程解好再发（同 classifyGreetings）。
       */
      type: "summarizeFocus";
      requestId: string;
      provider: ProviderSecrets;
      modelId: string;
      prompt: string;
    }
  | {
      /**
       * 连接探测（设置 › 模型服务的 Test，OAuth 令牌专用路由）：主进程的裸 fetch
       * 补齐身份头后仍被 429（实测 2026-10），官方 SDK 客户端自带的遥测指纹补不了——
       * 干脆让探测走 agent 进程里 pi 的同一个客户端，与真会话完全同源。
       * 结果经 `providerProbed` 事件按 requestId 回传。独立小调用，不开会话、不落盘。
       */
      type: "probeProvider";
      requestId: string;
      provider: ProviderSecrets;
      modelId: string;
    }
  | { type: "abort"; sessionId: string }
  | {
      /** 立即发送排队中的某一条：abort 当前轮（含正在跑的工具调用）→ 这条作为新一轮 submit */
      type: "interrupt";
      sessionId: string;
      /** 要发的文本。**队列在 renderer 一侧**，这里只负责「停下当前这一轮、发这句话」 */
      text: string;
      /** 记忆系统的轮前召回开关（submit.sessionMemory 的同款字段，interrupt
       * 是「立即发送」分支，同一轮语义） */
      sessionMemory?: boolean;
      /** 自动化工具的注册开关，语义同 submit.automationTools */
      automationTools?: boolean;
      /** 子智能体工具的注册开关，语义同 submit.subAgentTools */
      subAgentTools?: boolean;
      /** 替哪个子智能体干活，语义同 submit.subAgent */
      subAgent?: SubAgentTurnIdentity;
      /** 随消息发的图片，语义同 submit */
      images?: SentImage[];
      /** 随消息引用的文件，语义同 submit */
      files?: SentFileRef[];
      /** 随消息发的粘贴文本块，语义同 submit */
      pasted?: string[];
      cwd: string;
      /** 这条会话属于哪个工作区，语义同 submit（MCP 连接按它分片） */
      workspaceId: string | null;
      /** 所属工作区名字，语义同 submit（scope 指引用；缺席 = 翻不出名字，说未知） */
      workspaceName?: string;
      provider: ProviderSecrets;
      modelId: string;
      /** 这轮的思考档，语义同 submit */
      thinkingLevel: ThinkingLevel;
      piSessionDir: string;
      /** 本会话的附图原图目录（图片字节预算占位用），语义同 submit */
      attachmentsDir: string;
      /** 会话文件不可变（2026-09-18）：主进程定的工具禁区，全档拦截，语义同 submit */
      protectedPaths: string[];
      /** 开轮环境，语义同 submit（skill 集合目录 + 目录清单 + MCP 配置）——无状态化后每轮开机都要带全 */
      skillsDirs: string[];
      directories?: TurnDirectories;
      mcpServers: Record<string, McpServer>;
      piSessionFile?: string;
      /** 自动压缩偏好（A-1），语义同 submit */
      compaction?: CompactionSetting;
      /** commit / PR 的 Orbita 标识开关，语义同 submit */
      gitAttribution?: boolean;
      /** 署名语言，语义同 submit */
      attributionLanguage?: Language;
      /** 「先给我看计划」偏好（settings.planFirst）：主进程每轮现读；缺席 = 关 */
      planFirst?: boolean;
      /** 回答偏好，语义同 submit */
      answerPreferences?: AnswerPreferences;
      /** 插件工具的注册开关，语义同 submit */
      pluginTools?: boolean;
      /** 「互联」这一组工具的注册开关，语义同 submit */
      cloudSessions?: boolean;
      featuresOff?: FeatureId[];
      /** 意图系统（实验），语义同 submit：开关开时主进程装配；缺席 = 走与 main 一致的路径 */
      intent?: IntentTurnContext;
      /** 待补记的 user 原话尾巴，语义同 submit */
      backfill?: string[];
      /** 电脑使用：实验开关 + 沙箱出网，语义同 submit */
      computerUse?: ComputerUseTurnContext;
      /** 聊天探索的一轮，语义同 submit */
      chat?: true;
    }
  | {
      /**
       * 父→子注入（Q2' 裁决）：目标会话正在跑时，把 text 注入进去。**目标空闲时
       * 主进程不发这条**（退化成普通 submit），所以 runtime 收到它会话却不在跑
       * 就是状态失步，回 failed 事件说明、不静默丢。
       *
       * `delivery`（缺席 = `"steer"`）决定注入方式，两者都是 pi 的
       * `prompt(text, { streamingBehavior })` 原生行为：
       *   `"steer"` —— 下一个工具调用边界生效，**不断当前轮**（干活的线跟着调整而不断）。
       *   `"followUp"` —— 等目标这轮本来要停时再处理，**同一个 run 里接着跑**、不开新轮
       *     （子会话通道 2026-09-23：`ChannelSpeakInput.delivery` / `reply_subsession`
       *     允许「等这轮收尾」时用这个，pi 原生就有，不必在主进程另起队列）。
       *
       * 2026-09-06 的「不碰 steering」收回的是**队列所有权**——排队状态属于 renderer
       * 的会话槽，不是否定 steer 本身；队列所有权至今仍在 renderer。这条命令因此
       * 不带开轮上下文（provider / directories 等）：它不开新轮，只是往正在跑的
       * 那一轮里加话。
       */
      type: "steer";
      sessionId: string;
      text: string;
      delivery?: ChannelDelivery;
    }
  /**
   * 手动压缩。**结果不当场返回**：压缩是一次真实的 LLM 调用，
   * 忙碌态与界碑都走 `compaction_start` / `compaction` 事件那一条链。
   */
  | {
      /** 手动压缩：开（或续）本子 → compact → 销毁。忙碌态与界碑走事件链，不当场返回 */
      type: "compact";
      sessionId: string;
      instructions?: string;
      cwd: string;
      /** 这条会话属于哪个工作区，语义同 submit（MCP 连接按它分片） */
      workspaceId: string | null;
      /** 所属工作区名字，语义同 submit（scope 指引用；缺席 = 翻不出名字，说未知） */
      workspaceName?: string;
      provider: ProviderSecrets;
      modelId: string;
      /** 这轮的思考档，语义同 submit（压缩轮内部照旧强制 off，这里传的是会话意图档） */
      thinkingLevel: ThinkingLevel;
      piSessionDir: string;
      /** 本会话的附图原图目录（图片字节预算占位用；压缩轮不开主链路，随开轮装配统一携带） */
      attachmentsDir: string;
      /** 会话文件不可变（2026-09-18）：主进程定的工具禁区，全档拦截，语义同 submit */
      protectedPaths: string[];
      /** 开轮环境，语义同 submit（skill 集合目录 + 目录清单 + MCP 配置）——无状态化后每轮开机都要带全 */
      skillsDirs: string[];
      directories?: TurnDirectories;
      mcpServers: Record<string, McpServer>;
      piSessionFile?: string;
      /** 手动压缩轮不走阈值，但轮内的自动压缩（threshold/overflow）照此生效 */
      compaction?: CompactionSetting;
      /** 压缩轮自己不提交，但开轮装配是同一份（turnFields），语义同 submit */
      gitAttribution?: boolean;
      /** 署名语言，语义同 submit */
      attributionLanguage?: Language;
      /** 电脑使用：实验开关 + 沙箱出网，语义同 submit */
      computerUse?: ComputerUseTurnContext;
      /** 「先给我看计划」偏好（settings.planFirst）：主进程每轮现读；缺席 = 关 */
      planFirst?: boolean;
      /** 插件工具的注册开关，语义同 submit */
      pluginTools?: boolean;
      /** 「互联」这一组工具的注册开关，语义同 submit */
      cloudSessions?: boolean;
      /** 聊天探索的压缩，语义同 submit（压缩本身不用工具；带上它是为了按聊天那份装配、不替聊天去连 MCP） */
      chat?: true;
      featuresOff?: FeatureId[];
    }
  | { type: "listBuiltins" }
  /**
   * 目录联网刷新（pi.dev 覆盖层 + 基元律动自家目录）**只针对给出的目录 id**——
   * agent 进程自己不知道用户添加了哪些服务商，没收到 `added` 之前一份也不拉。
   * - `added`：已添加服务商用到的全部目录（主进程每次拉起 agent 进程、服务商列表变了都送一份全量）；
   *   替换后台 4 小时循环的刷新范围，并当场按节流补刷一次；
   * - `peek`：设置页点开一张还没保存的卡片，只刷这几份、不进 4 小时循环。
   * 每份目录各自节流（4 小时内拉过就不拉）；有刷新动作就重报一次 `builtins`。
   */
  | { type: "refreshCatalogs"; scope: "added" | "peek"; catalogIds: string[] }
  /**
   * 热重载（1-1）：把现有 MCP 连接全拆，下一轮开机按新配置重建。**不送 servers**——
   * 配置本来就每轮由主进程现读现解析（开轮命令里的 `mcpServers`），这里再送一份
   * 等于把同一份真相说两遍，而且说不了「哪个工作区看哪一份」。
   * 已开会话的 customTools 在开机时已定格，不受影响；下一轮开机拿新工具集。
   */
  | { type: "mcpReload" }
  /** 4-3：主进程对 skillWriteRequest 的回执（按 requestId 对回去） */
  | {
      type: "skillWriteResult";
      requestId: string;
      ok: boolean;
      /** 成功时的中心存储路径 */
      path?: string;
      error?: string;
    }
  /** 主进程对 preferenceWriteRequest 的回执 */
  | ({ type: "preferenceWriteResult"; requestId: string } & PreferenceWriteOutcome)
  /** 4-3：主进程对 mcpWriteRequest 的回执 */
  | {
      type: "mcpWriteResult";
      requestId: string;
      ok: boolean;
      /** 重连后这台 server 的状态（ready / failed …），给模型看连接结果 */
      status?: McpStatus;
      error?: string;
    }
  /** B-1：主进程对 readTaskRequest 的回执（requestId 问答的第三对） */
  | ({ type: "readTaskResult"; requestId: string } & ReadTaskOutcome)
  /** read_others：主进程对 readOthersRequest 的回执（readTaskResult 同款 ok 双分支） */
  | ({ type: "readOthersResult"; requestId: string } & ReadOthersOutcome)
  /** 交给互联电脑：主进程对 handoffRequest 的回执（readOthersResult 同款 ok 双分支） */
  | ({ type: "handoffResult"; requestId: string } & HandoffOutcome)
  /** 在互联电脑上动手：主进程对 linkedRequest 的回执（ok 双分支） */
  | ({ type: "linkedResult"; requestId: string } & LinkedOutcome)
  /** 插件：主进程对 pluginInstallRequest 的回执（立即回，不等用户；ok 双分支） */
  | ({ type: "pluginInstallResult"; requestId: string } & PluginAgentInstallOutcome)
  /** 插件：主进程对 pluginPreviewRequest 的回执 */
  | ({ type: "pluginPreviewResult"; requestId: string } & PluginAgentPreviewOutcome)
  /** 插件：主进程对 pluginListRequest 的回执 */
  | ({ type: "pluginListResult"; requestId: string } & PluginAgentListOutcome)
  /** 插件：主进程对 pluginBoardRequest 的回执（show_plugin_board 的卡快照） */
  | ({ type: "pluginBoardResult"; requestId: string } & PluginBoardOutcome)
  /**
   * 记忆系统：主进程对 memoryRecallRequest 的回执
   * （readTaskResult 同款 ok 双分支）。服务不在 / 超时 / 出错都回 ok:false——
   * 调用方（轮前召回）对任何失败按「不注入、照常开轮」处理，记忆的失败不拦对话。
   */
  | ({ type: "memoryRecallResult"; requestId: string } & MemoryRecallOutcome)
  /**
   * 记忆系统：主进程对 memoryToolRequest 的回执（同款 ok 双分支）。失败的 error
   * 原样成为工具失败原因给模型看（找不到 / 歧义 / 服务不在）。
   */
  | ({ type: "memoryToolResult"; requestId: string } & MemoryAgentOutcome)
  /** 受管浏览器：主进程对 browserRequest 的回执（readTaskResult 同款） */
  | ({ type: "browserResult"; requestId: string } & BrowserToolOutcome)
  /** 演示文稿：主进程对 slidesRequest 的回执（browserResult 同款 ok 双分支） */
  | ({ type: "slidesResult"; requestId: string } & SlidesOutcome)
  /** 文档导出：主进程对 docRequest 的回执（browserResult 同款 ok 双分支） */
  | ({ type: "docResult"; requestId: string } & DocOutcome)
  /**
   * docx 指哪打哪：主进程对 docxEditRequest 的回执。**经 renderer 的活编辑器**写入，
   * 所以这里多一层值型失败（不在应用内打开 / 选中的字已被改 / 编辑器没就绪）。
   */
  | ({ type: "docxEditResult"; requestId: string } & DocxEditOutcome)
  /** 终端：主进程对 terminalRequest 的回执（browserResult 同款） */
  | ({ type: "terminalResult"; requestId: string } & TerminalToolOutcome)
  /** computer use：主进程对 computerUseRequest 的回执（browserResult 同款） */
  | ({ type: "computerUseResult"; requestId: string } & ComputerUseToolOutcome)
  /** LaTeX：主进程对 latexRequest 的回执（terminalResult 同款） */
  | ({ type: "latexResult"; requestId: string } & LatexRunOutcome)
  /** LaTeX：主进程对 latexPackageRequest 的回执（缺包反查，ok 双分支） */
  | ({ type: "latexPackageResult"; requestId: string } & LatexPackageOutcome)
  /** Office：主进程对 officeRequest 的回执（ok 双分支，形状见 shared/office.ts） */
  | ({ type: "officeResult"; requestId: string } & OfficeAgentOutcome)
  /** Word 导出：主进程对 docxExportRequest 的回执（ok 双分支，形状见 shared/docx-export.ts） */
  | ({ type: "docxExportResult"; requestId: string } & DocxExportOutcome)
  /** 子会话：主进程对 delegateRequest 的回执（requestId 问答，readTaskResult 同款） */
  | ({ type: "delegateResult"; requestId: string } & DelegateOutcome)
  /** 派发参考：主进程对 modelCostsRequest 的回执（readTaskResult 同款 ok 双分支） */
  | ({ type: "modelCostsResult"; requestId: string } & ModelCostsOutcome)
  /** 子会话：主进程对 channelSendRequest 的回执；kind 与方向不匹配等错误走 ok: false */
  | ({ type: "channelSendResult"; requestId: string } & ChannelSendOutcome)
  /** 自动化：主进程对 automationRequest 的回执（delegateResult 同款） */
  | ({ type: "automationResult"; requestId: string } & AutomationToolOutcome)
  /** 子智能体：主进程对 subAgentRequest 的回执（automationResult 同款 ok 双分支） */
  | ({ type: "subAgentResult"; requestId: string } & SubAgentToolOutcome)
  | {
      /**
       * 会话回退的 pi 侧一刀（不依赖任何表，直接裁文件）：打开源本子 →
       * 按 getBranch()（当前叶子路径）对账 → 裁到 roles 前缀之后（roles 为空 =
       * 回退到开头，resetLeaf）→ 追加一条 `orbita-revert` custom 条目把新叶子落盘。
       * 不开新文件、不碰活 manager——回退后下一次开轮自然从新叶子继续。
       * 完成（或拒绝）经 `piBookEdited` / `failed` 事件回传。
       */
      type: "revertPiBook";
      sessionId: string;
      sourcePiSessionFile: string;
      cwd: string;
      /** 生效列表里目标消息之前的 user/assistant 角色序列；空 = 回退到首条消息之前 */
      roles: readonly ("user" | "assistant")[];
      /** 回退目标（我们转录里的 user 消息 id）——写进界碑 details，排障用 */
      targetMessageId: string;
    }
  | {
      /**
       * 单轮撤销的 pi 侧一刀：打开源本子，在当前叶子追加一条 custom_message
       * （进上下文，告知模型用户撤销了那轮文件改动）。会话必须不在跑——
       * 在跑由 runtime 拒绝（宁拒不切错）。完成经 `piBookEdited` / `failed` 回传。
       */
      type: "undoPiBook";
      sessionId: string;
      sourcePiSessionFile: string;
      cwd: string;
      /** 告知模型的那句通知（含文件清单） */
      notice: string;
    }
  | {
      /**
       * 会话迁移的 pi 侧一刀（undoPiBook 同构）：在当前叶子追加一条 custom_message，
       * 告诉模型工作目录换了、历史里的相对路径指的是旧目录。会话必须不在跑。
       * cwd 是**新**目录。完成经 `piBookEdited` / `failed` 回传。
       */
      type: "movePiBook";
      sessionId: string;
      sourcePiSessionFile: string;
      cwd: string;
      notice: string;
    }
  /**
   * 会话内换模型（C-4）。provider 是主进程装配好的完整载荷（create 同款）。
   * **对正在跑的轮无效**：pi 在轮启动时快照模型，当前轮用旧模型跑完，
   * 下一次 prompt 起新模型。结果不当场返回：成功经 `model` 事件、失败经 `failed` 事件。
   */
  | { type: "setModel"; sessionId: string; provider: ProviderSecrets; modelId: string }
  /**
   * pi 侧分支（C-2）：把源 pi 本子裁一份只含「锚点回答及之前」的新文件。
   * sessionId 是主进程先生成好的**新会话 id**（此刻 record/meta 都还没落盘）。
   * roles 是我们这本账前缀（含锚点）的 user/assistant 角色序列——两本账没有
   * id 映射（pi-ai 的 Message 没有 id），按位对账是唯一桥梁；对不上 runtime
   * 直接抛错。成功经 `created` 事件回传新 pi 文件路径。
   */
  | {
      type: "branch";
      sessionId: string;
      sourcePiSessionFile: string;
      cwd: string;
      roles: readonly ("user" | "assistant")[];
    }
  /** 意图确认卡的回答（实验功能 intent-system），按 requestId 对回去；停止 / 抢跑时 runtime 侧按取消结掉 */
  | { type: "intentConfirmResult"; requestId: string; decision: IntentConfirmDecision }
  | { type: "dispose"; sessionId: string };

/**
 * B-1：read_task 读到的「这是一条什么 task」。**只给 UI、不入模型上下文**——
 * 走 pi ToolResult 的 `details` 通路（adapter 对它明写「不入模型上下文，只给
 * UI 与日志」，edit 的 diff 是同款先例）：模型拿 text 全文，renderer 拿它
 * 渲染任务卡与点击跳转（openSession）。
 */
export interface ReadTaskCard {
  /** 被读 task 的 session id。renderer 跳转就跳它 */
  sessionId: string;
  /** 被读 task 的标题；空标题（一条消息都没发过）由调用方填占位 */
  title: string;
  /**
   * briefing = 默认那次调用：头部 + 目录 + 最近轮全文；读子会话时是它的状态与回报
   * （不给过程，见 read-task.ts 的 buildSubSessionOutput）。rounds = 指定轮全文
   */
  mode: "briefing" | "rounds";
  /** rounds 模式下模型给的轮号串（原样回显，卡片副标用） */
  rounds?: string;
  /** 目标 task 的 user 轮总数 */
  roundCount: number;
}

/**
 * readTaskRequest 的回执载荷：主进程组装，agent 进程翻成工具结果。
 * `task` 缺席 = 目录模式（列当前工作区的兄弟 task）：没有单一跳转目标，card 为 null。
 */
export type ReadTaskOutcome =
  /** cloud = 读的是我在互联电脑上的一条（card 恒为 null）：卡的形状同 read_others，点开在主对话区打开 */
  | { ok: true; card: ReadTaskCard | null; text: string; cloud?: ReadOthersCard }
  | { ok: false; error: string };

/**
 * read_others 读到的「互联电脑上的哪一条、谁的」。**只给 UI、不入模型上下文**（同 ReadTaskCard 走 pi ToolResult 的
 * `details`）：renderer 拿它画「谁的 · 标题」卡，点开在只读的远程对话区里打开那条会话（字段够拼 RemoteChatTarget，
 * 不用再查侧栏快照）。只在读了某一条时有；列目录没有卡。
 */
export interface ReadOthersCard {
  /** 快照里的互联电脑名（RemoteSessionRef.host） */
  host: string;
  /** 互联电脑上共享工作区的目录（RemoteSessionRef.dir） */
  dir: string;
  /** 会话 id（RemoteSessionRef.sessionId） */
  sessionId: string;
  /** 共享工作区的显示名 */
  workspaceName: string;
  title: string;
  /** 署名：名册里的名字；null = 未署名（经 Orca / 命令行开的） */
  author: string | null;
  /** 是我开的（或我另一台电脑共享上来的） */
  mine: boolean;
  /** 读的那一刻这台互联电脑上「我」的身份 id（快照的 me；没起名是空串）：打开对话区时署名比对用 */
  me: string;
  /**
   * 在场 = 镜像会话（某人本机会话的只读副本）：打开时读互联电脑上的副本。同步状态是读的那一刻的，
   * 对话区打开后自己会刷新
   */
  mirror?: { linkId: string; readable: boolean; ownerOnline: boolean; syncedAt: number };
  /** 开发用合成数据（ORBITA_REMOTE_FIXTURE） */
  fixture?: true;
  /** briefing = 概览（头部 + 目录 + 最近几轮）；rounds = 指定轮 */
  mode: "briefing" | "rounds";
  /** rounds 模式下模型给的轮号串（原样回显） */
  rounds?: string;
  roundCount: number;
}

/**
 * readOthersRequest 的回执载荷：主进程组装，agent 进程翻成工具结果。
 * `session` 缺席 = 目录模式（列各台互联电脑上的会话），card 为 null。
 */
export type ReadOthersOutcome =
  | { ok: true; card: ReadOthersCard | null; text: string }
  | { ok: false; error: string };

/**
 * 派出卡（delegate 工具的结果卡，同 ReadTaskCard 通路：走 pi ToolResult 的
 * `details` 给 UI 画「DELEGATED · 标题 · 状态」、**不进模型上下文**）。
 * 活状态不在这里——跟子会话的 phase 事件走，卡只是「派出去那一刻」的快照。
 */
export interface DelegateCard {
  /** 新建子会话的 id：右栏 Sub-sessions 面板 / 通道列都以它对账 */
  childId: string;
  /** 模型起的子会话标题（用户可改，同会话标题的 rename 通路） */
  title: string;
  /** 子会话落在哪个模型上（解析顺序：delegate 参数 > settings.subSessionModel > 同父） */
  modelId: string;
  /** 子会话的思考档（解析顺序同上：delegate 参数 > settings.subSessionThinking > 同父） */
  thinkingLevel: ThinkingLevel;
  /** 子会话的工作台路径——从派出卡跳到子会话的产出目录 */
  workbench: string;
  /** 指名派给了哪个子智能体（delegate 的 subAgentId）；缺席 = 临时子会话 */
  subAgentId?: string;
}

/** delegateRequest 的回执载荷：childId / title 供 runtime 拼给模型看的正文，card 给 UI */
export type DelegateOutcome =
  | { ok: true; childId: string; title: string; card: DelegateCard }
  | { ok: false; error: string };

/**
 * modelCostsRequest 的回执载荷：主进程把「价格 · 能力图」的数据压成一张给模型读的紧凑表
 * （main/usage/model-costs.ts），agent 进程原样当工具结果。没有卡：这张表只给模型，UI 走通用工具卡。
 */
export type ModelCostsOutcome = { ok: true; text: string } | { ok: false; error: string };

/** channelSendRequest 的回执载荷：成功回落进通道的那条消息 id（供对账与测试断言） */
export type ChannelSendOutcome =
  | { ok: true; messageId: string }
  | { ok: false; error: string };

/** agent 进程 → 主进程 → renderer（同一份形状，主进程只做转发） */
/**
 * 系统提示注入清单（右栏「上下文」面板「规则与说明」组的数据源）。
 *
 * agent 进程在 before_agent_start（每轮首个 LLM 调用前）现场组装、每轮推一次：
 * 规则文件与技能索引每轮重注入、**永不被压缩**，所以面板只关心「最近一轮注入了什么」，
 * 不落盘、不补算——未开过轮的会话（纯浏览历史）没有这份清单，面板如实显示未知。
 *
 * token 全部是估算（`context-inventory.ts` 的 estimateContextTokens 口径，误差约 ±30%），
 * 只服务面板的占比展示，不用于计费或压缩判定。
 */
export interface ContextRulesInventory {
  /** pi 的 project_context 规则文件（AGENTS.md / CLAUDE.md 等：全局 agentDir 一份 + cwd 祖先链各一份） */
  files: { path: string; tokens: number; scope: "global" | "project" }[];
  /**
   * pi 基底估算：内置说明 + 工具清单 + 上述规则文件正文 + 技能索引 + cwd 行。
   * **已包含 files 与 skillsIndex 的量**——组内合计 = baseTokens + segments，
   * 各行只是它的拆解视图，加总时不要把 base 再加一遍。
   */
  baseTokens: number;
  /** 系统提示里的技能索引（渐进披露：只有 name + description 进上下文，正文按需 read） */
  skillsIndex: { names: string[]; tokens: number };
  /**
   * Orbita 逐轮追加的说明段（权限说明、目录清单、引用规则等）。id 稳定供 UI 配文案，
   * 本轮为空串的段不出现。pi 基底不在里面（它有自己的 baseTokens）。
   */
  segments: { id: string; tokens: number }[];
}

export type PreferenceWriteOutcome = { ok: true } | { ok: false; error: string };

export type AgentEvent =
  | { type: "ready" }
  | { type: "builtins"; providers: BuiltinProvider[] }
  /**
   * MCP 连接结果。**没有 sessionId**：连接是进程级的，不属于哪一条会话。
   * 主进程接住它当缓存，管理面查的就是这份快照（连接状态是运行时事实，不落盘）。
   */
  | { type: "mcp"; servers: McpStatusSnapshot }
  /**
   * 4-3：agent 工具 create_skill 的写盘请求。**写盘在主进程**（agent 进程
   * 不碰 userData）——主进程调 SkillStore 后回 skillWriteResult。
   * scope 的 workspace 一侧由主进程按会话归属解析（agent 不知道 workspaceId）。
   */
  | {
      type: "skillWriteRequest";
      requestId: string;
      sessionId: string;
      slug: string;
      name: string;
      description: string;
      body: string;
      scope: "global" | "workspace";
    }
  /** agent 工具 update_preferences：改回答偏好的一层（写设置在主进程）。text 为空串 = 清掉这一层 */
  | ({ type: "preferenceWriteRequest"; requestId: string; text: string } & (
      | { scope: "global" }
      | { scope: "workspace"; workspaceId: string }
    ))
  /** 4-3：agent 工具 add_mcp_server 的写盘请求（MCP 无 workspace 语义） */
  | {
      type: "mcpWriteRequest";
      requestId: string;
      name: string;
      server: McpServer;
    }
  /**
   * 插件：agent 工具 install_plugin 的请求。**预览与安装都在主进程**
   * （PluginStore）：主进程校验路径（必须在这条会话的工作区 / 工作目录之内）、读出它带了什么，
   * 然后**立即**回 pluginInstallResult，不等用户：低风险直接装；其余在对话里留一行带「安装」的行
   * （数据在工具结果的 details 里，随会话落盘），用户点了走 pluginInstallFromRow。
   * scope 的 workspace 一侧由主进程按会话归属解析（agent 不知道 workspaceId，同 skillWriteRequest）。
   */
  | {
      type: "pluginInstallRequest";
      requestId: string;
      sessionId: string;
      path: string;
      scope: PluginAgentScope | null;
    }
  /**
   * 已装的插件变了（agent 的 install_plugin 装好了一个、用户点了对话里那一行的「安装」；
   * 主进程 → renderer，不进 agent 进程、不落盘）。插件页与对话里那一行听它重读已装列表。
   * `installed`：这次变化是**装上了某个插件**（哪条会话里装的）——正看着那条会话的窗口据此把右栏切到插件页
   * 并选中它；缺席 = 别的变化（卸载、改范围……）。
   */
  | { type: "pluginsChanged"; installed?: { name: string; sessionId: string } }
  /** 插件：agent 工具 list_plugins 的读请求（回 pluginListResult） */
  | { type: "pluginListRequest"; requestId: string; sessionId: string }
  /**
   * 插件：agent 工具 preview_plugin 的请求（回 pluginPreviewResult）。主进程校验路径在这条会话的工作区内、
   * 只扫描不安装；成功后广播 pluginDraft，然后回执。
   */
  | { type: "pluginPreviewRequest"; requestId: string; sessionId: string; path: string }
  /**
   * 插件：agent 工具 show_plugin_board 的请求（回 pluginBoardResult）。`plugin` 是已装插件名，或本会话工作区里
   * 草稿文件夹的路径 / 名字（主进程解析并校验在工作区内）；`cards` 缺席 = 全部卡。主进程读模板与数据、
   * 模板按哈希存进 board-templates/，数据快照回执——随工具结果的 details 落盘。
   */
  | { type: "pluginBoardRequest"; requestId: string; sessionId: string; plugin: string; cards: string[] | null }
  /**
   * 草稿插件（还没装的文件夹）做出了能看的东西：右栏打开插件页的「正在做」视图（主进程 → renderer，
   * 不进 agent 进程、不落盘）。`path` 已是主进程校验过的真实路径；renderer 只在正看着 `sessionId` 这条会话时响应。
   */
  | { type: "pluginDraft"; sessionId: string; path: string }
  /**
   * B-1：agent 工具 read_task 的读盘请求。**读在主进程**（agent 进程不碰
   * userData，skillWriteRequest 的同一条边界）：主进程解析引用 → 读
   * SessionStore → 组简报 → 回 readTaskResult。rounds 缺席 = 简报
   * （目录 + 最近轮全文）；有值 = 只取目录里那些轮号的全文。
   * task 缺席 = **目录模式**：列当前会话所在工作区的兄弟 task（按更新时间倒序）。
   * 范围是工作区而不是整仓——「之前两个会话」这类关系式指称只有拿着工作区
   * 索引才能解析（2026-09-21 复验：模型没有索引就靠前缀探测摸标题，12 次调用
   * 读错了组）。
   * 读的是**我的**会话：本机的 task，加上我在互联电脑上的会话（目录另列一段，task 可以是 `cloud:` ref 或
   * 其会话 id 的唯一前缀）；队友的会话归 readOthersRequest。
   */
  | { type: "readTaskRequest"; requestId: string; sessionId: string; task?: string; rounds?: string }
  /**
   * agent 工具 read_others 的读请求：读互联电脑上**队友的**会话（云端跑的 + 别人本机共享上去的只读副本；我自己的归 read_task），**读在主进程**
   * （ssh 与快照都在那里）。session 缺席 = 目录模式（按互联电脑 → 共享工作区列出，带每条的 ref）；有值 = 读那一条，
   * rounds 语法同 readTaskRequest。person 只对目录模式有效：只列署名里含这个名字的（不分大小写），太多时用它收窄。
   * 主进程只拿只读的那几个方法（main/remote/read-others.ts 的 CloudSessionsReader），这条路径发不了话、停不了回合。
   */
  | { type: "readOthersRequest"; requestId: string; sessionId: string; session?: string; rounds?: string; person?: string }
  /**
   * 交给互联电脑（handoff_to_cloud / check_handoff / stop_handoff，shared/handoff.ts）：起一条互联电脑会话、查它、停它。
   * **都在主进程**（ssh、快照与「还没交回的活」的账都在那里）；只有根会话能发（子会话不注册这几件工具，主进程也拒）。
   * 续同一条互联电脑会话不走这里：reply_subsession 带交接 id（同一条通道，见 main/channel/requests.ts）
   */
  | ({ type: "handoffRequest"; requestId: string; sessionId: string } & HandoffAction)
  /**
   * 在互联电脑上直接动手（linked_computers / linked_run / linked_read_file / linked_write_file，shared/linked-computer.ts）：
   * **都在主进程**，经应用已经在用的那条 ssh 线路与执行器，以团队账号的身份
   */
  | ({ type: "linkedRequest"; requestId: string; sessionId: string } & LinkedAction)
  /**
   * 记忆系统：轮前召回的问答（readTaskRequest 同一条
   * requestId 边界）。agent 进程不碰 userData——存储在记忆服务进程，主进程转发。
   * 查询是本轮用户原话，回执 memoryRecallResult；agent 侧 5 秒硬超时，超时 /
   * 出错 / 无命中都不注入（记忆的失败不拦开轮）。
   */
  | {
      type: "memoryRecallRequest";
      requestId: string;
      sessionId: string;
      /** 本轮用户原话（词法打分的 query） */
      query: string;
      /** 第几轮（按用户消息计，1 起）——注入账本按它记账 */
      turn: number;
      /** 会话归属（主进程按它解析作用域：workspaceId ?? cwd） */
      scope: { workspaceId: string | null; cwd: string };
    }
  /**
   * 记忆系统：agent 的记忆工具（memory_search / memory_revise / memory_retire）。
   * 只有根会话注册这组工具；主进程另按会话 meta 再判一次（子会话的写一律拒——
   * 「子会话读不写」不只靠 agent 侧不注册）。作用域同 memoryRecallRequest 在主进程解析。
   * 回 memoryToolResult。
   */
  | {
      type: "memoryToolRequest";
      requestId: string;
      sessionId: string;
      /** 调用发生在第几轮（revise 新条的出处轮号） */
      turn: number;
      scope: { workspaceId: string | null; cwd: string };
      call: MemoryAgentCall;
    }
  /**
   * 受管浏览器：agent 的浏览器工具请求。**浏览器实例在主进程**（WebContentsView 只能在
   * 主进程建），agent 进程只剩「工具定义 → requestId 问答」一层薄包装——换内核只重写那层。
   * 作用于该会话自己的 agent tab（没有就建）。回 browserResult。
   */
  | { type: "browserRequest"; requestId: string; sessionId: string; request: BrowserToolRequest }
  /**
   * computer use：agent 的沙箱像素工具请求（screenshot / click / type / key / scroll，
   * 形状见 shared/computer-use.ts 的 ComputerUseToolRequest）。**沙箱在主进程**
   * （SandboxController，browserRequest 同一条边界）：agent 进程只剩「工具定义 →
   * requestId 问答」一层薄包装。沙箱是应用级一份（不按会话分），sessionId 只为信封一致。
   * 回 computerUseResult。
   */
  | { type: "computerUseRequest"; requestId: string; sessionId: string; request: ComputerUseToolRequest }
  /**
   * 演示文稿：agent 的 slides_export。PDF / PNG 要主进程开隐藏窗口，所以导出整体在主进程
   * （菜单点导出走同一个实现），agent 进程只剩工具定义 → requestId 问答。回 slidesResult。
   */
  | { type: "slidesRequest"; requestId: string; sessionId: string; workspaceId: string | null; request: SlidesAgentRequest }
  /**
   * 终端：agent 的终端工具请求（terminal_open / execute / read / list /
   * interrupt / close，形状见 shared/terminal.ts 的 TerminalToolRequest）。
   * **PTY 在主进程**（TerminalService，browserRequest 同一条边界）：agent 进程
   * 不碰 node-pty、不碰 userData，只剩「工具定义 → requestId 问答」一层薄包装。
   * 终端是**可见**的：主进程另广播 terminal:agent-open，renderer 自动点亮面板。
   * 回 terminalResult。
   */
  | { type: "terminalRequest"; requestId: string; sessionId: string; request: TerminalToolRequest }
  /**
   * LaTeX：agent 的 compile_latex 请求（形状见 shared/latex.ts 的 LatexCompileRequest）。
   * **编译在主进程**（latex/run.ts，terminalRequest 同一条边界）：latexmk 是外部进程、
   * 产物落在项目目录、并发状态按项目记账——这些都只该有一份，在 agent 进程里再做一遍
   * 就是第二个真源。回 latexResult
   */
  | { type: "latexRequest"; requestId: string; sessionId: string; request: LatexCompileRequest }
  /**
   * LaTeX：agent 的 latex_packages 请求（缺的文件名 → 发行版包名 → 安装命令）。
   * **反查在主进程**（latex/packages.ts，起 kpsewhich / tlmgr / mpm）：renderer 没有起
   * 外部进程的授权，agent 进程也不该自己拼一条装包命令。回 latexPackageResult。
   */
  | { type: "latexPackageRequest"; requestId: string; sessionId: string; missing: string[] }
  /**
   * Office：agent 的 read_office / edit_office 请求（形状见 shared/office.ts 的
   * OfficeAgentRequest）。**OfficeCLI 子进程、备份与改动清单都在主进程**（terminalRequest
   * 同一条边界）：二进制路径 / 验活缓存 / 会话工作台的备份目录都只该有一份。回 officeResult。
   */
  | { type: "officeRequest"; requestId: string; sessionId: string; request: OfficeAgentRequest }
  /**
   * Word 导出：agent 的 export_docx 请求（形状见 shared/docx-export.ts）。
   * pandoc 进程、模板体检、OOXML 后处理与原子写都在主进程（latexRequest 同一条边界：
   * 外部进程 + 机器级模板 + 文件授权只该有一份）。回 docxExportResult。
   */
  | { type: "docxExportRequest"; requestId: string; sessionId: string; request: DocxExportRequest }
  /**
   * 文档导出：agent 的 `doc_export` 请求（形状见 shared/doc.ts 的 DocAgentRequest）。
   * 导出在主进程（PDF 要隐藏窗口，agent 进程不碰 electron）；路径白名单按会话的根现算。回 docResult。
   */
  | { type: "docRequest"; requestId: string; sessionId: string; workspaceId: string | null; request: DocAgentRequest }
  /**
   * docx 指哪打哪：agent 的 `edit_docx` 请求（形状见 shared/docx.ts 的 DocxAgentEditRequest）。
   * **写入必须经过 renderer 里活的编辑器**（applyAIEditOperations）：agent 直接改磁盘会
   * 撞 #308 的 hash 冲突并丢用户未存的改动。主进程只做白名单、找窗口与回执中转。
   */
  | {
      type: "docxEditRequest";
      requestId: string;
      sessionId: string;
      workspaceId: string | null;
      request: DocxAgentEditRequest;
    }
  /**
   * 子会话：父模型的 delegate 工具请求。**建会话在主进程**（agent 进程不碰
   * userData，readTaskRequest 同一条边界）：主进程建子会话（parentId = sessionId、
   * cwd / workspaceId 同父）、解析模型（delegate 参数 > settings.subSessionModel > 同父）
   * 与思考档（**跟着模型走**：delegate 显式给的档最优先；否则模型来自 delegate 参数 →
   * 该模型默认档，来自设置 → subSessionThinking ?? 该模型默认档，同父 → 父的档）、
   * 把 task 写进通道（通道的第一条
   * 消息，from parent · kind task）、submit 子的首轮，然后回 delegateResult。
   * 只有模型能开子会话（Q1 裁决）：用户手开的「多条互通会话」是 multi-agent 的
   * 概念，等 composer 引用系统落地后再看。
   */
  | {
      type: "delegateRequest";
      requestId: string;
      sessionId: string;
      /** 子会话标题：模型起的 */
      title: string;
      /** 任务说明：写进通道的第一条消息，也是子会话首轮的输入 */
      task: string;
      /** 可选的模型指定（裸 id，主进程在已装配的 provider 里解析）；缺席走 settings > 同父 */
      modelId?: string;
      /** 可选的思考档；缺席时跟着解析出的模型走（见上方 delegateRequest 的说明） */
      thinkingLevel?: ThinkingLevel;
      /**
       * 此刻用户的语言（agent 按父会话历史里「用户亲手打的字」算好，shared/reply-language.ts）：
       * 主进程写进 task 通道消息的 lang，子会话据此写可见文字与汇报。缺席 = 没算出来。
       */
      replyLang?: ReplyLang;
      /**
       * 指名派给哪个持久子智能体（planet/agents/<id>/agent.json；编排线第一次出现「归属」字段）。
       * 主进程按父会话所在工作区读档案：读不到就拒（不静默退化成临时子会话），读到就记进子会话 meta.attribution（source assigned）、
       * 职能讲进子会话的系统提示；档案里有默认模型且 delegate 没给 modelId 时用它。缺席 = 临时子会话（与以前一致）。
       */
      subAgentId?: string;
    }
  /**
   * 派发参考：agent 的 model_costs 工具请求。**数据在主进程**（任务账本 usage-tasks.json、
   * 服务商声明与 pi 目录都不在 agent 进程），复用设置页「价格 · 能力图」同一份算好的结果
   * （同一个 memo），压成一张表回 modelCostsResult。只根会话注册（子会话不能再派）。
   */
  | { type: "modelCostsRequest"; requestId: string; sessionId: string }
  /**
   * 自动化：agent 的 automation_create / list / cancel / update 请求。
   * **存盘在主进程**（agent 进程不碰 userData，delegateRequest 同一条边界）：主进程校验入参、
   * 按这条会话所在的工作区落 `automations.json`（只能管当前工作区的）、回 automationResult。
   * 建出来**直接生效**（2026-10-31 用户裁决，不再有待启用）：默认绑定这条会话（this_session），
   * 到点把指令送回来。自动化新开的会话与子会话的请求主进程直接拒（防递归，不只靠不注册工具）。
   */
  | { type: "automationRequest"; requestId: string; sessionId: string; request: AutomationToolRequest }
  /**
   * 子智能体：agent 的 create_sub_agent / update_sub_agent / revise_sub_agent_avatar / list_sub_agents。**存盘在主进程**（同 automationRequest）：
   * 主进程再核一遍「编排形态 + 有工作区 + 根会话」、校验入参、写工作区 planet/，回 subAgentResult；
   * 建完 / 改完广播 subAgentsChanged（建完 renderer 弹出星系设计面板停在新行星上）。
   */
  | { type: "subAgentRequest"; requestId: string; sessionId: string; request: SubAgentToolRequest }
  /**
   * 子会话：通道发信请求，主进程写账本并回 channelSendResult。父的 reply_subsession
   * （to = { childId }，kind 恒 reply）与子的 report_to_parent（to = "parent"，
   * kind ∈ question / progress / done / failed）共用这一条。**kind 与方向不匹配
   * 主进程拒**（allowedKinds 是硬约束，不是建议）——它只能来自工具描述被无视或
   * 手改文件，两种都不该被静默容忍。delivery 缺席按方向定：父→子 steer（子空闲
   * 退化 submit）、子→父恒 followUp。
   */
  | {
      type: "channelSendRequest";
      requestId: string;
      sessionId: string;
      to: { childId: string } | "parent";
      kind: ChannelMessageKind;
      text: string;
      delivery?: ChannelDelivery;
      /** 父→子 reply 才带：同 delegateRequest.replyLang，写进这条 reply 通道消息的 lang */
      replyLang?: ReplyLang;
    }
/**
 * 4-3：skills 磁盘状态变了（主进程写完广播）。Skills 面板开着就刷新——
 * 没有 sessionId：归属是全局事实，不属于哪条会话（同 mcp 事件）。
 */
| { type: "skillsChanged" }
/** 设置被 renderer 以外的人写了（agent 的 update_preferences）：窗口拿这份替换手里的设置 */
| { type: "settingsChanged"; settings: AppSettings }
/**
 * 子智能体档案变了（主进程写完广播，聊天里的工具与面板都走这里）：renderer 重读这座星系的 planet/；
 * 聊天里新建的、且正看着那条会话时，弹出右栏星系设计面板停在新行星上。
 */
| ({ type: "subAgentsChanged" } & SubAgentsChanged)
/**
 * 记忆系统：记忆服务进程写盘后经主进程广播（提取落
 * 条目、事件段收尾 / 归档、记忆库写操作）。无载荷、无 sessionId——界面听到就
 * 重拉（skillsChanged 同款）；谁变了由拉取方自己看。
 */
| { type: "memoryChanged" }
/**
 * 记忆系统：模型下载进度（服务 → 主进程转发）。
 * 载荷 MemoryDownloadProgress（phase: downloading/verifying/done/failed）。
 */
| { type: "vectorDownload"; progress: MemoryDownloadProgress }
/**
 * 记忆系统：后台补算进度（running / deferred-battery /
 * idle 收尾）。载荷 MemoryBackfillProgress。
 */
| { type: "vectorBackfill"; progress: MemoryBackfillProgress }
/**
 * 记忆系统：「从历史生成」的进度快照（每喂完一轮、状态变化时推）。
 */
| { type: "memoryHistory"; status: MemoryHistoryStatus }
  /** piSessionFile：pi 这一次用的那份 session 文件，主进程要把它记进会话 meta 里 */
  | { type: "created"; sessionId: string; piSessionFile: string | null }
  /**
   * 一轮落定时的文件账（agent 进程的快照跟踪器报来）：正文内联，主进程写 blob
   * 后落 FileTurnRecord。没有改动的轮不发（不落空记录）。webArtifacts 是旁路
   * 网页产物（脚本生成的 .html / .htm / .svg，不在 changes 里、不参与撤销）；
   * 只有它、没有 changes 的轮也发（卡片要出）。webArtifactsBatch 是批量折叠：
   * 本轮网页文件变动超过上限时不逐个列（webArtifacts 缺席），只报计数——
   * git checkout / 解压归档这类批量操作不该被当成「本轮生成了 N 个网页」。
   * 与 webArtifacts 互斥：折叠时不给列表。
   */
  | {
      type: "fileTurn";
      sessionId: string;
      changes: readonly FileChangePayload[];
      webArtifacts?: readonly string[];
      webArtifactsBatch?: number;
      /**
       * 音视频产物候选（脚本生成的 mp3 / mp4 等，同样走旁路扫描与时间窗；只有它、没有 changes 的轮也发）。
       * 不参与撤销；卡片只显示回答里点了名的。
       */
      mediaArtifacts?: readonly MediaArtifact[];
    }
  /**
   * 轮尾账的渲染视图（主进程收到 fileTurn 落盘后广播）：剥掉快照正文，只留路径
   * 与统计——renderer 的轮尾卡片不吃正文，1MB 的文件内容没有理由过这道 IPC。
   */
  | {
      type: "fileTurnView";
      sessionId: string;
      turnId: string;
      changes: readonly FileChangeView[];
      webArtifacts?: readonly string[];
      /** 批量折叠计数：本轮网页文件变动超过上限，不逐个列（与 webArtifacts 互斥） */
      webArtifactsBatch?: number;
      /** 音视频产物候选（与 fileTurn 同字段） */
      mediaArtifacts?: readonly MediaArtifact[];
    }
  /**
   * pi 本子的回退 / 撤销一刀完成（revertPiBook / undoPiBook 的回执）。主进程的
   * pending 等待者吃掉它——renderer 不消费，不广播。
   */
  | { type: "piBookEdited"; sessionId: string; edit: "revert" | "undo" | "move" }
  | { type: "progress"; sessionId: string; progress: TranscriptProgress }
  /**
   * 模型生成的会话标题（C-3 的 `generateTitle` 命令翻译而来）。**只在成功时发**：
   * 主进程落 meta（title + titleSource = auto）并转给 renderer 刷新侧栏；失败静默，
   * 侧栏保留首句截断。
   */
  | { type: "title"; sessionId: string; title: string }
  /**
   * `classifyGreetings` 的回执：throwaway 是判为随手一句的消息下标（对应命令里的 messages）；
   * 调用失败或回复读不懂时 throwaway 为 null、error 写原因。
   */
  | { type: "greetingsClassified"; requestId: string; throwaway: number[] | null; error?: string }
  | { type: "focusSummarized"; requestId: string; bullets: string[] | null; error?: string }
  /** `probeProvider` 的回执：ok = 真会话同源客户端拿到了模型响应；message 直接进 Test 的状态行 */
  | { type: "providerProbed"; requestId: string; ok: boolean; message: string }
  /**
   * 会话内模型切换成功（C-4 的 `setModel` 命令翻译而来）。主进程落 meta
   * （providerId / modelId——分支继承与重开恢复都读它）并转给 renderer 对齐
   * 模型显示与新任务默认。失败不发本事件（`failed` 事件说明原因），meta 不动。
   */
  | { type: "model"; sessionId: string; providerId: string; modelId: string }
  /**
   * 思考档真值（开轮时必推一次；pi 内部改档时再推）。**level 是 clamp 后的事实**：
   * 我们传的意图档可能被模型能力裁剪（不支持的就近落档），芯片必须显示这个值
   * 而不是用户点的那一档。supported 是 pi 算的支持集（可能含我们菜单外的 xhigh /
   * max——菜单只放 5 档，这不矛盾：菜单管「能选什么」，supported 管「它支持什么」）。
   *
   * providerId / modelId 是**报这组真值的型号**（与 `model` 事件同口径：pi 的
   * model.provider / model.id）。supported 只对这个型号成立——会话切到别的型号
   * （含同名型号换服务商：kimi-coding/k3 → opencode-go/kimi-k3）后，renderer 必须
   * 按它判出这份真值已过期、回落目录，而不是拿上一个型号的集合画菜单。
   */
  | {
      type: "thinking";
      sessionId: string;
      providerId: string;
      modelId: string;
      level: PiThinkingLevel;
      supported: readonly PiThinkingLevel[];
    }
  | { type: "phase"; sessionId: string; phase: SessionPhase }
  /**
   * 一份会话用量快照（token 分项 / 花费 / 上下文余量）。推送粒度与 pi 的数据粒度对齐
   * ——usage 跟着每次 LLM 响应落地，所以每条 assistant 消息完成（message_end）推一次；
   * 建会话后、每轮落定、压缩结束再各兜一次。单条消息流式期间 usage 还没回来，不推。
   * contextUsage.tokens 压缩后到下一次 LLM 响应前是 null，UI 如实显示未知。
   */
  | {
      type: "stats";
      sessionId: string;
      stats: AgentStats;
      /**
       * 这一帧该不该落盘（A1-Q1）。
       *
       * **推送很密、落盘很稀是故意的**：界面要跟着每条消息走（`message_end`），
       * 而磁盘只需要「上一次跑完时的快照」。不分的话，一轮 30 个工具就是 30 次原子写。
       * 缺席 = 只给界面看，recorder 不落盘。
       */
      persist?: true;
    }
/**
 * 上下文压缩完成，附边界记录（摘要 + tokensBefore）。pi 只经 `compaction_end`
 * 事件暴露压缩，摘要不在任何 TranscriptItem 里——我们在这里把它变成一条落盘的界碑。
 */
  | { type: "compaction"; sessionId: string; record: CompactedRecord }
  /**
   * 自动重试进行态（pi 的 auto_retry_* / summarization_retry_* 翻译而来）。
   * status 非 null = 正在等下一次重试；null = 清除。纯 ephemeral，不落盘。
   * 清除信号**不依赖本事件**：重试尝试真正开跑时 pi 会再发一次 agent_start，
   * runtime 翻成 phase 事件，renderer 的重试槽随任何 phase 事件一并清空（自愈）。
   */
  | { type: "retry"; sessionId: string; status: RetryStatus | null }
  /**
   * 回合级失败的标记（如重试耗尽）：true = 这一轮没跑成，renderer 把文案标注进
   * 该会话的槽、挂在这轮没送出去的消息下面（转录末尾）；缺省 = 操作级失败
   * （建会话 / 压缩 / 分支对账拒绝），仍报在输入框上方的全局红字里。
   */
  | {
      type: "failed";
      sessionId: string | null;
      message: string;
      turn?: true;
      /**
       * 这一轮是不是因为某个额度窗口用尽而失败。**主进程按额度缓存判定并补上**，
       * 不是按厂商文案猜（判据见 `shared/quota.ts` 的 `quotaHintOf`）。缺席 = 不知道
       * 或不该解释；厂商原文照旧在 `message` 里，不丢排障信息。
       * 只在主进程补：缓存（`<userData>/quota-cache.json`）只有它读得到。
       */
      quota?: QuotaExhaustedHint;
    }
  /**
   * 急停（`Control+Alt+Shift+Escape`）：主进程广播，不是 agent 进程发的（`skillsChanged`
   * 同款：主进程借同一条广播通道）。
   *
   * 语义 = 停轮 + **撤销电脑使用授权**（2026-11-27 起：所有非 unset 的会话 `computerUseConsent`
   * 复位成 `unset`，下一次电脑操作会重新问一次用户；挂起中的提问按 **cancelled** 结掉——
   * 不写盘，用户没有表态，那不是拒绝）。
   * **沙箱不关**——现场留着给用户看。
   */
  | ({ type: "computerUseEmergencyStop" } & EmergencyStopBroadcast)
  /* ---------- 电脑使用的会话授权（2026-11-27）：提问与状态两条广播 ---------- */
  /**
   * 主进程 → renderer：电脑工具被授权闸门挡住，等用户回答。挂起态不落盘；
   * 回答走 `computer-use:consent-answer`，状态变化由 `computerUseConsentState` 跟上。
   */
  | ComputerUseConsentAskEvent
  /**
   * 主进程 → renderer：这一轮结束了，挂起的提问作废（**不是拒绝**，没有写 meta）。
   * 界面上把确认行撤掉；用户之后再也没机会回答它。
   */
  | ComputerUseConsentAskCancelledEvent
  /**
   * 主进程 → renderer：某条会话的授权状态变了（回答 / 超时按拒绝 / 撤销 / 急停复位）。
   * 带着 requestId 时，renderer 按它清掉那张挂起的确认行。
   */
  | ComputerUseConsentStateEvent
  /* ---------- 意图系统（实验功能 intent-system）的三条事件 ---------- */
  /**
   * /recall 流式事件的原样透传（心跳除外）：renderer 用 applyRecallEvent 归约成
   * 流水线卡片。纯 ephemeral，不落盘——终态由 intentRecallRecord 承载。
   */
  | {
      type: "intentRecall";
      sessionId: string;
      /** 本轮回显 user item 的 id（与 /recall 的 turnId 同一个值） */
      turnId: string;
      event: IntentRecallStreamEvent;
    }
  /**
   * 一轮召回的终态记录：主进程落盘（会话 JSONL）并广播。带 usage 时同步进日账本。
   */
  | { type: "intentRecallRecord"; sessionId: string; record: IntentRecallRecord }
  /**
   * 回答前确认：recall 判定有「拿不准」的边要问用户，卡片浮在输入框上方。
   * 应答走 agentAnswerIntentConfirm；runtime 侧无超时，停止 / 抢跑时按取消结掉。
   */
  | {
      type: "intentAsk";
      sessionId: string;
      requestId: string;
      runId: string;
      turnId: string;
      ask: IntentAskView[];
    }
  /**
   * 系统提示注入清单（上下文面板「规则与说明」组）：before_agent_start 现场组装、
   * 每轮推一次。纯 ephemeral，不落盘——规则每轮重注入，最新一份就是当前事实；
   * 纯浏览的旧会话收不到，面板按「未知」显示。
   */
  | { type: "contextInventory"; sessionId: string; inventory: ContextRulesInventory }
  /**
   * agent 工具 `preview_plugin` 扫过了一个还没安装的插件文件夹：renderer 正看着该会话时，
   * 右栏打开插件页的「正在做」视图（详情长页，经 `plugin:draft-load` / `plugin:draft-board-load` 轮询）。
   * `path` 是工作区内的插件文件夹（绝对路径或相对工作区根）；纯 ephemeral，不落盘。
   */
  | { type: "pluginDraft"; sessionId: string; path: string };
