/**
 * 会话的 contextBridge 面 —— 四层契约的第 3 层。
 * 界面上叫 task，代码里叫 session（docs/ubiquitous-language.md）。
 */
import { ipcRenderer } from "electron";
import { ipcChannels, type SessionWorkbenchStat } from "../../shared/agent-ipc.ts";
import type { ArtifactOpenResult } from "../../shared/browser.ts";
import type { PromptImage } from "../../shared/prompt-images.ts";
import type { ArtifactSummary, RevertPlan, UndoPlan } from "../../shared/revert.ts";
import type { OutboxEntry } from "../../shared/outbox.ts";
import type {
  ModelAssignEntry,
  ModelAssignGroups,
  ModelAssignRunResult,
} from "../../shared/model-assign.ts";
import type {
  SessionMeta,
  SessionMoveResult,
  SessionOlderPage,
  SessionWindowDetail,
} from "../../shared/session.ts";
import type { StatusDigestState } from "../../shared/status-digest.ts";

export const sessionApi = {
  /** 会话列表，新的在前 */
  list: (): Promise<SessionMeta[]> => ipcRenderer.invoke(ipcChannels.sessionList),
  /**
   * 读单条会话的 meta（列表增量刷新：只替换这一条）。null = 不存在 / meta 坏了，
   * 与 `list()` 跳过坏记录同口径
   */
  meta: (id: string): Promise<SessionMeta | null> =>
    ipcRenderer.invoke(ipcChannels.sessionMeta, id),
  /** 读一条会话的元数据与 transcript；不存在返回 null */
  load: (id: string): Promise<SessionWindowDetail | null> =>
    ipcRenderer.invoke(ipcChannels.sessionLoad, id),
  /**
   * 已加载窗口之前的一页（滚动触顶时拉）。before = 窗口第一条记录的 id（缺了 / 对不上
   * 盘上的世界就回空页），limit = 想要的条数，主进程会夹在有效区间
   */
  loadOlder: (id: string, before: string, limit: number): Promise<SessionOlderPage> =>
    ipcRenderer.invoke(ipcChannels.sessionLoadOlder, id, before, limit),
  /**
   * 状态卡摘要（2026-11-27）：一批会话 id（主会话 + 全部子会话）一次取回，
   * 回 `Record<id, StatusDigestState | null>`（null = 会话已删）。renderer 取回后只把
   * 尾窗里比摘要新的记录用同一个 fold 叠上去，不再为状态卡逐页拉全量历史。
   */
  statusDigests: (ids: readonly string[]): Promise<Record<string, StatusDigestState | null>> =>
    ipcRenderer.invoke(ipcChannels.sessionStatusDigests, ids),
  /** 改名；空名字会退回从第一条用户消息推导 */
  rename: (id: string, title: string): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionRename, id, title),
  remove: (id: string): Promise<void> => ipcRenderer.invoke(ipcChannels.sessionDelete, id),
  // —— 给导入的会话分配模型（设置 › 服务商） ——
  /** 还挂着占位 provider 的会话按原模型名分组（只读）；提示行与预览都吃它 */
  modelAssignGroups: (): Promise<ModelAssignGroups> => ipcRenderer.invoke(ipcChannels.modelAssignGroups),
  /** 按「原模型名 → 目标」清单执行；目标失效以错误 reject（稳定错误码），期间被改过的会话跳过 */
  modelAssignRun: (entries: ModelAssignEntry[]): Promise<ModelAssignRunResult> =>
    ipcRenderer.invoke(ipcChannels.modelAssignRun, entries),
  /** 工作台现状（路径 / 存不存在 / 递归文件数）。删除确认项吃它——先把后果说出来再删 */
  workbenchStat: (id: string): Promise<SessionWorkbenchStat> =>
    ipcRenderer.invoke(ipcChannels.sessionWorkbenchStat, id),
  /** 按转录图块上的 original 引用读原图；null = 没有原图可看，退回缩放图 */
  attachment: (ref: string): Promise<PromptImage | null> =>
    ipcRenderer.invoke(ipcChannels.sessionAttachment, ref),
  pin: (id: string, pinned: boolean): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionPin, id, pinned),
  /** 星标：价值标记，与置顶正交——不置顶，只给侧栏标识与筛选 */
  star: (id: string, starred: boolean): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionStar, id, starred),
  /** 意图召回的会话级开关（实验功能 intent-system）：只落 meta，下一轮生效 */
  setIntentEnabled: (id: string, enabled: boolean): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionSetIntentEnabled, id, enabled),
  /** 会话级自动压缩开关：只落 meta，下一轮生效（false = 只认手动 /compact） */
  setAutoCompact: (id: string, enabled: boolean): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionSetAutoCompact, id, enabled),
  /**
   * 电脑使用的会话授权：**只用于撤销**（写回 unset，下一次电脑操作重新问）。
   * 授权（allowed / denied）只能由主进程栅门在用户回答后落盘——renderer 没有第二条写通路，
   * 模型更没有（它只能发工具请求）。撤销后主进程广播 `computerUseConsentState`。
   */
  setComputerUseConsent: (id: string): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionSetComputerUseConsent, id, "unset"),
  /**
   * 未读标记（后台跑完还没看）：标 `{ at, failed }`，null 清。落盘后重启仍在；
   * 侧栏竖条与铃铛清单都读 meta 上的它，不各存一份
   */
  setUnread: (id: string, unread: { at: number; failed: boolean } | null): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionUnread, id, unread),
  /** 归档：从主列表移走，**不是删除** */
  archive: (id: string, archived: boolean): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionArchive, id, archived),
  /** 留在本地（true，云端副本随即删掉）/ 照常共享（false，整条传上去）。只对共享着的工作区里的会话有意义 */
  setKeepLocal: (id: string, keepLocal: boolean): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionSetKeepLocal, id, keepLocal),
  /** 聊天放进某个共享着的工作区共享（workspaceId）/ 收回本机（null，云端副本随即删掉）；工作区没在共享时拒 */
  setChatShare: (id: string, workspaceId: string | null): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionSetChatShare, id, workspaceId),
  /** 迁移到另一个工作区（可批量；归属与 cwd 一起换，子会话跟着走，在跑的跳过）；null = 回到 TASKS */
  move: (ids: readonly string[], workspaceId: string | null): Promise<SessionMoveResult> =>
    ipcRenderer.invoke(ipcChannels.sessionMove, ids, workspaceId),
  /**
   * 从某条 agent 回答另起一支（C-2）：新会话 = 该回答及之前的全部，原会话不动。
   * 返回新会话 id；两本账对不上时以错误拒绝（宁可不分支，不切错位置）。
   */
  branch: (id: string, anchorItemId: string): Promise<string> =>
    ipcRenderer.invoke(ipcChannels.sessionBranch, id, anchorItemId),
  /** 导出成 Markdown，走原生保存对话框；取消返回 null，否则返回落盘路径 */
  exportMarkdown: (id: string): Promise<string | null> =>
    ipcRenderer.invoke(ipcChannels.sessionExport, id),
  // —— 会话回退 / 单轮撤销（revert.ts）四通道 + 轮尾产物打开两通道 ——
  /** 回退计划（确认框列清单用）：目标消息及之后会被撤回什么 */
  revertPlan: (id: string, targetMessageId: string): Promise<RevertPlan> =>
    ipcRenderer.invoke(ipcChannels.sessionRevertPlan, id, targetMessageId),
  /** 执行回退：对话撤回、pi 本子裁枝、文件还原到快照；返回后重读会话即得新画面 */
  revert: (id: string, targetMessageId: string): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionRevert, id, targetMessageId),
  /** 撤销计划（确认框列清单用）：这一轮的文件会被还原成什么 */
  undoPlan: (id: string, turnId: string): Promise<UndoPlan> =>
    ipcRenderer.invoke(ipcChannels.sessionUndoPlan, id, turnId),
  /** 执行单轮撤销：只还原这一轮的文件，pi 本子追加一条告知模型 */
  undo: (id: string, turnId: string): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionUndo, id, turnId),
  /**
   * 轮尾产物在内置浏览器打开：文件账上有、realpath 后在本会话的目录里、是网页文件，才打开。
   * 不放行时回原因码（卡片照着说），不抛错
   */
  openArtifactInBrowser: (id: string, path: string): Promise<ArtifactOpenResult> =>
    ipcRenderer.invoke(ipcChannels.sessionOpenArtifactInBrowser, id, path),
  /** 轮尾产物在系统文件管理器里定位（仅会话文件账里记过的文件） */
  revealArtifact: (id: string, path: string): Promise<void> =>
    ipcRenderer.invoke(ipcChannels.sessionRevealArtifact, id, path),
  /** 编排面板协作图：一批会话的产物摘要（文件账里的文件数与扩展名）；读不到的 id 不在回执里 */
  artifactSummary: (ids: readonly string[]): Promise<Record<string, ArtifactSummary>> =>
    ipcRenderer.invoke(ipcChannels.sessionArtifactSummary, ids),
  /** 发件箱：发送前落盘（等写完才回）、落账后删、启动时列出 */
  outboxPut: (entry: OutboxEntry): Promise<void> => ipcRenderer.invoke(ipcChannels.outboxPut, entry),
  outboxRemove: (id: string): Promise<void> => ipcRenderer.invoke(ipcChannels.outboxRemove, id),
  outboxList: (): Promise<OutboxEntry[]> => ipcRenderer.invoke(ipcChannels.outboxList),
};
