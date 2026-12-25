/**
 * 会话的 IPC —— 四层契约的第 2 层。
 * 落盘那一半在 `recorder.ts`：它是纯模块，抽出去是为了能被 `node --test` 直接测。
 */
import { isProviderEnabled } from "../../shared/provider.ts";
import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import { writeFile } from "node:fs/promises";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import {
  parseSessionUnread,
  transcriptToMarkdown,
  type SessionMoveResult,
  type SessionOlderPage,
} from "../../shared/session.ts";
import {
  MODEL_ASSIGN_TARGET_GONE_CODE,
  findDeadTarget,
  groupUnassignedModels,
  parseModelAssignEntries,
  planAssignments,
  type ModelAssignGroups,
  type ModelAssignRunResult,
} from "../../shared/model-assign.ts";
import type { AgentHost } from "../agent/host.ts";
import { executeRevert, executeUndo, fileTurnsIn, planRevert, planUndo, revertFromTurn } from "./revert.ts";
import type { RevertFileOutcome } from "../../shared/revert.ts";
import { artifactSummaries } from "./artifact-summary.ts";
import type { ArtifactOpenResult } from "../../shared/browser.ts";
import type { SessionRecord } from "../../shared/session.ts";
import type { ProviderStore } from "../provider/store.ts";
import { isSessionId, type SessionStore } from "./store.ts";
import { setChatShare } from "./chat-share.ts";
import type { StatusDigestStore } from "./status-digest.ts";
import type { StatusDigestState } from "../../shared/status-digest.ts";
import { broadcastAgentEvent } from "../agent/ipc.ts";

export function registerSessionIpc(
  store: SessionStore,
  onSessionRemoved: ((id: string) => void) | undefined,
  agentHost: AgentHost,
  /** 给导入的会话分配模型：执行前校验目标 provider / 模型仍存在（model-assign.ts） */
  providers: ProviderStore,
  /**
   * 轮尾产物在内置浏览器「你的」tab 打开（BrowserSandbox.openSessionArtifact：本会话目录那道入口闸，
   * realpath 后判）。不放行时回原因码，不抛错
   */
  openArtifactInBrowser: (sessionId: string, path: string) => Promise<ArtifactOpenResult>,
  /** 迁移会话（session/move.ts 的 moveSessions，index.ts 绑好工作区表与 phase 表） */
  moveSessions: (ids: readonly string[], workspaceId: string | null) => Promise<SessionMoveResult>,
  /** 状态卡摘要（status-digest.ts）：session:status-digests 的数据面 */
  statusDigests: StatusDigestStore,
  /**
   * 会话回退成功后的钩子（index.ts 注入：意图系统作废 + 记忆系统停用 / 截段；undefined = 不启用）。
   * turnIds = 被撤回轮次的 user 记录 id；fromTurn = 回退点那条用户消息的轮号（按用户消息计、
   * 1 起，与记忆 turn-tracker 的 turnNumberOf 同口径）——它及之后的轮被撤回，下一条消息
   * 的轮号就是它
   */
  onReverted?: (sessionId: string, reverted: { turnIds: readonly string[]; fromTurn: number }) => Promise<void>,
  /** 本机工作区此刻的共享关联 id；没在共享（或正在停止共享）= null。聊天放进共享工作区时记下它 */
  currentLinkId: (localWorkspaceId: string) => Promise<string | null> = async () => null,
  /** 改「留在本地」前后各调一次（评论跟着会话走：main/comments/carry.ts）；它失败不拦改动 */
  onKeepLocal?: (id: string, keepLocal: boolean, phase: "before" | "after") => Promise<void>,
  /** 聊天放进 / 拿出共享工作区前后各调一次，同 onKeepLocal */
  onChatShare?: (id: string, workspaceId: string | null, phase: "before" | "after") => Promise<void>,
): void {
  ipcMain.handle(ipcChannels.sessionList, () => store.list());
  // 单条 meta（列表增量刷新）：只读这一条的 `.meta.json`，不读 transcript。
  // 坏 meta / 不存在回 null——与 list() 跳过坏记录一个口径，renderer 据此从列表移除
  ipcMain.handle(ipcChannels.sessionMeta, (_event, id: string) => store.readMeta(id));
  // 打开会话：**只回首屏尾窗**（主进程仍全量读 + 折叠，见 store.loadWindow 的注释）——
  // 25MB / 2948 条的会话一次过 IPC 是瓶颈所在，renderer 也无力一次渲染完
  ipcMain.handle(ipcChannels.sessionLoad, (_event, id: string) => store.loadWindow(id));
  // 更早的一页：滚动触顶时 renderer 拿窗口第一条记录的 id 来拉（before 就是它）
  ipcMain.handle(
    ipcChannels.sessionLoadOlder,
    (_event, id: string, before: string, limit: number): Promise<SessionOlderPage> =>
      store.loadOlder(id, before, limit),
  );
  // 状态卡摘要：一批会话 id（主会话 + 子会话）一次取回；id 在入口洗过白名单
  ipcMain.handle(ipcChannels.sessionStatusDigests, (_event, ids: unknown): Promise<Record<string, StatusDigestState | null>> => {
    const clean = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && isSessionId(id)) : [];
    return statusDigests.digests(clean);
  });

  // —— 给导入的会话分配模型（设置 › 服务商，契约在 shared/model-assign.ts） ——
  ipcMain.handle(ipcChannels.modelAssignGroups, async (): Promise<ModelAssignGroups> =>
    groupUnassignedModels(await store.list()),
  );
  ipcMain.handle(
    ipcChannels.modelAssignRun,
    async (_event, raw: unknown): Promise<ModelAssignRunResult> => {
      const entries = parseModelAssignEntries(raw);
      // 写入前再校验一次：目标 provider 与模型仍存在（预览到确认之间可能被删）。
      // 整批拒绝而不是跳过那一条——半截结果会让人以为全配上了
      const dead = findDeadTarget(
        entries,
        (await providers.list()).flatMap((provider) =>
          isProviderEnabled(provider)
            ? provider.models.declared.map((model) => ({ providerId: provider.id, modelId: model.id }))
            : [],
        ),
      );
      if (dead !== null) throw new Error(MODEL_ASSIGN_TARGET_GONE_CODE + dead.model);
      // 会话侧按当下的盘算：还是占位且原模型名在清单里的才分配；写入时 store
      // 再核一次占位——期间被用户改过的自然跳过（skipped）
      let assigned = 0;
      let skipped = 0;
      for (const plan of planAssignments(await store.list(), entries)) {
        if (await store.assignModel(plan.id, plan.providerId, plan.modelId)) assigned += 1;
        else skipped += 1;
      }
      return { assigned, skipped };
    },
  );

  ipcMain.handle(ipcChannels.sessionRename, (_event, id: string, title: string) =>
    store.rename(id, title),
  );
  ipcMain.handle(ipcChannels.sessionDelete, async (_event, id: string) => {
    // 先停事件源再删文件：顺序反了的话，runtime 里还活着的会话会继续喷事件，
    // record() 虽有 meta 守卫不会重建文件，但那一轮里事件还是白跑。
    // 级联删（子会话 2026-09-22）：子会话是母会话的附属物，删母连带删子——
    // 先停全部后代 + 自己在 runtime 里的活跑轮（onSessionRemoved = disposeSession，
    // 它的 dispose 会 abort 在跑的轮），store.remove 自己再级联删文件。
    for (const descendantId of await store.descendants(id)) {
      onSessionRemoved?.(descendantId);
    }
    onSessionRemoved?.(id);
    await store.remove(id);
  });
  // 工作台现状：删除确认项要把「里面有几个文件」说出来（提示后删）。
  // 按需现算，见 store.workbenchStat
  // 看大图读原图：引用的格式校验在 store.readOriginal（它拼路径，校验挨着拼的地方）
  ipcMain.handle(ipcChannels.sessionAttachment, (_event, ref: unknown) => store.readOriginal(ref));
  ipcMain.handle(ipcChannels.sessionWorkbenchStat, (_event, id: string) =>
    store.workbenchStat(id),
  );
  ipcMain.handle(ipcChannels.sessionPin, (_event, id: string, pinned: boolean) =>
    store.setPinned(id, pinned),
  );
  ipcMain.handle(ipcChannels.sessionStar, (_event, id: string, starred: boolean) =>
    store.setStarred(id, starred),
  );
  // 意图召回的会话级开关（实验功能 intent-system）：只落 meta，下一轮生效
  ipcMain.handle(
    ipcChannels.sessionSetIntentEnabled,
    (_event, id: string, enabled: boolean) => store.setIntentEnabled(id, enabled),
  );
  ipcMain.handle(ipcChannels.sessionSetAutoCompact, (_event, id: string, enabled: unknown) =>
    // 载荷在入口就洗：只认布尔，坏形状拒绝（不裸存进 meta）
    typeof enabled === "boolean" ? store.setAutoCompact(id, enabled) : Promise.reject(new Error("autoCompact 只认布尔")),
  );
  /**
   * 电脑使用的会话授权（2026-11-27）：界面只用它**撤销**（写回 unset）。
   *
   * 为什么只收 unset：allowed / denied 的真相只有主进程闸门知道（用户在哪一张确认行上
   * 点的、有没有超时），renderer 这条通路故意不能把字段写成 allowed——它只是
   * 「我不想要这个授权了」的收回口。坏载荷当 unset（撤销总是安全的：下一次会重新问）。
   * 落盘后广播状态，所有窗口的确认行 / 状态行同步。
   */
  ipcMain.handle(ipcChannels.sessionSetComputerUseConsent, async (_event, id: string, _raw: unknown): Promise<void> => {
    await store.setComputerUseConsent(id, "unset");
    broadcastAgentEvent({ type: "computerUseConsentState", sessionId: id, state: "unset", source: "revoked" });
  });
  ipcMain.handle(ipcChannels.sessionUnread, (_event, id: string, unread: unknown) =>
    // 载荷在入口就洗：坏形状当已读（null）写回，不裸存进 meta
    store.setUnread(id, parseSessionUnread(unread)),
  );
  ipcMain.handle(ipcChannels.sessionArchive, (_event, id: string, archived: boolean) =>
    store.setArchived(id, archived),
  );
  ipcMain.handle(ipcChannels.sessionSetKeepLocal, async (_event, id: unknown, keepLocal: unknown): Promise<void> => {
    // 入口就洗：只认布尔——坏载荷不动 meta（既不悄悄共享出去，也不替用户改成不共享）
    if (typeof id !== "string" || id === "" || typeof keepLocal !== "boolean") {
      throw new Error("session:set-keep-local expects (id: string, keepLocal: boolean)");
    }
    await onKeepLocal?.(id, keepLocal, "before").catch(() => undefined);
    await store.setKeepLocal(id, keepLocal);
    await onKeepLocal?.(id, keepLocal, "after").catch(() => undefined);
  });
  ipcMain.handle(ipcChannels.sessionSetChatShare, async (_event, id: unknown, workspaceId: unknown): Promise<void> => {
    const valid = typeof id === "string" && id !== "" && (workspaceId === null || (typeof workspaceId === "string" && workspaceId !== ""));
    if (valid) await onChatShare?.(id, workspaceId, "before").catch(() => undefined);
    await setChatShare(store, currentLinkId, id, workspaceId);
    if (valid) await onChatShare?.(id, workspaceId, "after").catch(() => undefined);
  });
  ipcMain.handle(
    ipcChannels.sessionMove,
    (_event, ids: unknown, workspaceId: unknown): Promise<SessionMoveResult> => {
      // 入口就洗：ids 只收字符串，workspaceId 只收字符串或 null
      if (!Array.isArray(ids)) throw new Error("session:move 需要 ids 数组");
      const clean = ids.filter((id): id is string => typeof id === "string" && id !== "");
      const target = typeof workspaceId === "string" && workspaceId !== "" ? workspaceId : null;
      return moveSessions(clean, target);
    },
  );

  /**
   * 从某条 agent 回答另起一支（C-2）。三步有序：先在本地算前缀与角色序列（store），
   * 再让 pi 把它的本子裁一份新文件（agent 进程，对账守卫在那边），最后才把新会话
   * 落盘——中途失败最多留一个孤儿 pi 文件，不出现「看得见历史但 pi 没有前文」的
   * 半残会话。
   */
  ipcMain.handle(
    ipcChannels.sessionBranch,
    async (_event, id: string, anchorItemId: string): Promise<string> => {
      const plan = await store.prepareBranch(id, anchorItemId);
      const piSessionFile = await agentHost.branchSession(
        {
          sourcePiSessionFile: plan.sourcePiSessionFile,
          cwd: plan.meta.cwd,
          roles: plan.roles,
        },
        plan.newId,
      );
      await store.commitBranch(plan, piSessionFile);
      return plan.newId;
    },
  );

  // —— 会话回退 / 单轮撤销（revert.ts）：计划与执行分两条通道，确认框只读计划 ——
  ipcMain.handle(ipcChannels.sessionRevertPlan, (_event, id: string, targetMessageId: string) =>
    planRevert(store, id, targetMessageId),
  );
  ipcMain.handle(
    ipcChannels.sessionRevert,
    async (_event, id: string, targetMessageId: string): Promise<RevertFileOutcome[]> => {
      // 被回退轮次的 user 记录 id（intent-lab /invalidate 要作度的 turnId 就是它们）。
      // 回退前先取——executeRevert 落 RevertRecord 后 readLog 就是折叠后的新世界
      // 同一次读顺带取回退点的轮号（记忆系统截段 / 停用按轮号对账）
      let invalidatedTurnIds: string[] = [];
      let fromTurn = 0;
      try {
        const detail = await store.load(id);
        if (detail !== null) {
          const index = detail.transcript.findIndex(
            (record) => record.id === targetMessageId && record.role === "user",
          );
          if (index >= 0) {
            invalidatedTurnIds = detail.transcript
              .slice(index)
              .filter((record): record is Extract<SessionRecord, { role: "user" }> => record.role === "user")
              .map((record) => record.id);
            fromTurn = revertFromTurn(detail.transcript, index);
          }
        }
      } catch {
        invalidatedTurnIds = [];
      }
      const outcomes = await executeRevert({ store, host: agentHost }, id, targetMessageId);
      // 意图系统 / 记忆系统（实验）：fire-and-forget，绝不动回退本身；开关关 / 连不上
      // 都只记日志。回调由 index.ts 注入
      if (onReverted !== undefined && invalidatedTurnIds.length > 0) {
        void onReverted(id, { turnIds: invalidatedTurnIds, fromTurn });
      }
      return outcomes;
    },
  );
  ipcMain.handle(ipcChannels.sessionUndoPlan, (_event, id: string, turnId: string) =>
    planUndo(store, id, turnId),
  );
  ipcMain.handle(ipcChannels.sessionUndo, (_event, id: string, turnId: string) =>
    executeUndo({ store, host: agentHost }, id, turnId),
  );

  /**
   * 轮尾产物的两个打开方式。白名单是「这条会话的文件账里记过的路径」
   * （changes 或旁路 webArtifacts 都算——后者也是本轮产出的网页，只是不经
   * write / edit）——面板/卡片不是通用文件浏览器，账上没有的路径一概不碰
   * （同 fs:open 的纪律，但根不是目录树而是会话自己的账本）。内置浏览器再叠加
   * isWebPageFile。
   */
  const isKnownArtifact = async (id: string, path: string): Promise<boolean> => {
    const turns = fileTurnsIn(await store.readRawLog(id));
    return turns.some(
      (turn) =>
        turn.changes.some((change) => change.path === path) ||
        (turn.webArtifacts?.includes(path) ?? false),
    );
  };
  const knownArtifact = async (id: string, path: string): Promise<void> => {
    if (!(await isKnownArtifact(id, path))) throw new Error(`That file is not in this task's change record: ${path}`);
  };
  /**
   * 账上有这个路径只是第一道；第二道在 openArtifactInBrowser 里（realpath 后必须在本会话的目录里、
   * 是网页文件）——以前只有第一道，账上的路径被换成指向外面的链接，打开的就是外面的文件。
   * 两道都回原因码，卡片照着说（以前抛错只进 console）。
   */
  ipcMain.handle(
    ipcChannels.sessionOpenArtifactInBrowser,
    async (_event, id: string, path: string): Promise<ArtifactOpenResult> => {
      if (!(await isKnownArtifact(id, path))) return { ok: false, reason: "not-in-record" };
      return openArtifactInBrowser(id, path);
    },
  );
  // 第二个出口是「打开文件所在位置」而不是「默认浏览器」（用户 2026-10-01 裁决）：
  // 默认浏览器与内置浏览器是同一件事的两个版本，定位文件才是另一种需要（拷走、拖进别的应用）
  // 编排面板协作图：一批会话的产物摘要（只读文件账，不碰文件本身）
  ipcMain.handle(ipcChannels.sessionArtifactSummary, (_event, ids: unknown) => artifactSummaries(store, ids));
  ipcMain.handle(ipcChannels.sessionRevealArtifact, async (_event, id: string, path: string) => {
    await knownArtifact(id, path);
    shell.showItemInFolder(path);
  });

  /**
   * 导出成 Markdown。**渲染在主进程做**：`transcriptToMarkdown` 在 shared，
   * 与「复制整条对话」是同一份实现；写文件必须在主进程（renderer 在 sandbox 里）。
   */
  ipcMain.handle(ipcChannels.sessionExport, async (event, id: string): Promise<string | null> => {
    const detail = await store.load(id);
    if (detail === null) return null;
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = { defaultPath: `${safeFileName(detail.meta.title || id)}.md` };
    const result = await (window
      ? dialog.showSaveDialog(window, options)
      : dialog.showSaveDialog(options));
    if (result.canceled || result.filePath === undefined) return null;
    await writeFile(result.filePath, transcriptToMarkdown(detail.transcript, detail.meta), "utf8");
    return result.filePath;
  });
}

/**
 * 标题 → 能当文件名的东西。**这是安全检查，不是美观**：标题是用户输入的，
 * 里面的 `/` 会被当成路径分隔符，`..` 会往上跳一级。
 */
function safeFileName(title: string): string {
  return title.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-").replace(/^\.+/, "").slice(0, 80) || "task";
}

