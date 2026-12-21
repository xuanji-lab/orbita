/**
 * 专注模式的 IPC —— 四层契约的第 2 层。
 *
 * 三个通道：U / M 走 git-source 的同一套只读 runner（不另起一套 git 调用），
 * 系统通知是 Electron 的 Notification（renderer sandbox 里没有），收工小结把
 * 主进程归拢的素材交给 agent 进程里的家务活模型（独立小调用，同
 * classifyGreetings 的通道）。路径策略在主进程：renderer 只传 workspaceId，
 * 路径由 WorkspaceStore 解——不信 renderer 传来的任何路径。
 * 另有一条单向广播：powerMonitor 的 suspend → focus:suspend（睡眠即结束专注）。
 */
import { Notification, ipcMain, powerMonitor } from "electron";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import { uiFailurePayload } from "../../shared/failure.ts";
import type {
  FocusChangeEntry,
  FocusChanges,
  FocusSummaryRequest,
  FocusSummaryResult,
} from "../../shared/focus.ts";
import type { SessionStore } from "../session/store.ts";
import type { WorkspaceStore } from "../workspace/store.ts";
import type { ProviderStore } from "../provider/store.ts";
import type { SettingsStore } from "../settings/store.ts";
import type { AgentHost } from "../agent/host.ts";
import { resolveProviderSecrets } from "../agent/ipc.ts";
import { gitWorkdirChanges, realGitRunner } from "../review/git-source.ts";
import { ExcerptStore } from "../excerpt/store.ts";
import { buildSummaryMaterial, buildSummaryPrompt, pickActiveSessions } from "./summary-source.ts";
import { normalizeFocusNotify } from "./notify.ts";
import { mainWindows } from "../window/main-windows.ts";

export function registerFocusIpc(
  workspaces: WorkspaceStore,
  sessions: SessionStore,
  providers: ProviderStore,
  settings: SettingsStore,
  host: AgentHost,
  excerpts: ExcerptStore,
): void {
  ipcMain.handle(ipcChannels.focusChanges, async (_event, raw: unknown): Promise<FocusChanges> => {
    if (typeof raw !== "string") return { kind: "error", message: "invalid focus changes request" };
    const workspace = (await workspaces.list()).find((item) => item.id === raw);
    if (workspace === undefined) {
      return { kind: "error", message: uiFailurePayload({ code: "focus-workspace-missing", workspaceId: raw }) };
    }
    try {
      return await gitWorkdirChanges(realGitRunner, workspace.path);
    } catch (cause) {
      return { kind: "error", message: cause instanceof Error ? cause.message : String(cause) };
    }
  });

  ipcMain.handle(ipcChannels.focusNotifyDone, async (_event, raw: unknown): Promise<void> => {
    // renderer 传什么都不可信：非对象 / 空标题 / 空正文直接不发（超长截断）
    const req = normalizeFocusNotify(raw);
    if (req === null) return;
    // Windows 上打包版的系统通知要 AUMID（index.ts 启动时已 setAppUserModelId）；
    // isSupported 为假（个别 Linux / 无通知环境）就静默跳过，不把到点埋进异常里
    if (!Notification.isSupported()) return;
    // 时间到的提醒是「把人叫回来」：点通知聚焦主窗口（多窗口时聚焦最近使用的那张——
    // 专注是单窗口里的事，第一张就是我们自己的）。持有引用问 mainWindows，
    // 不间 getAllWindows（沙盒浏览器窗口会插队）
    const notice = new Notification({ title: req.title, body: req.body });
    notice.on("click", () => {
      const [first] = mainWindows.list();
      first?.focus();
    });
    notice.show();
  });

  // 睡眠即结束专注（用户 2026-10-28 裁决）：系统 suspend（锁屏不算）时广播给主窗口，
  // renderer 那一侧把在跑的一轮按提前结束收掉（不发到点通知、不跑小结、醒来不弹浮层）。
  // 只管 suspend 不管 resume：醒来后的界面状态就是结束时留下的那一份。
  powerMonitor.on("suspend", () => {
    for (const window of mainWindows.list()) {
      if (!window.webContents.isDestroyed()) window.webContents.send(ipcChannels.focusSuspend);
    }
  });

  ipcMain.handle(ipcChannels.focusSummarize, async (_event, raw: unknown): Promise<FocusSummaryResult> => {
    if (
      typeof raw !== "object" ||
      raw === null ||
      typeof (raw as FocusSummaryRequest).startedAt !== "number" ||
      typeof (raw as FocusSummaryRequest).until !== "number" ||
      typeof (raw as FocusSummaryRequest).workspaceId !== "string"
    ) {
      return { kind: "error", message: "invalid focus summary request" };
    }
    const req = raw as FocusSummaryRequest;
    try {
      // 素材一：时段内有活动的会话（用户裁决：所有会话，不限所选工作区）
      const active = pickActiveSessions(await sessions.list(), req.startedAt);
      const workspaceList = await workspaces.list();
      const workspace = workspaceList.find((item) => item.id === req.workspaceId) ?? null;
      const inputs = await Promise.all(
        active.map(async (meta) => ({
          meta,
          records: (await sessions.load(meta.id))?.transcript ?? [],
        })),
      );
      // 素材二：所选工作区此刻的 U / M（git 只读；拿不到就当没有，不拦小结）
      let changeEntries: FocusChangeEntry[] = [];
      let branch: string | null = null;
      if (workspace !== null) {
        // git 超时会抛（GitTimeoutError）：按上面说的「拿不到就当没有」，不让它拦下整份小结
        const changes = await gitWorkdirChanges(realGitRunner, workspace.path).catch(() => null);
        if (changes?.kind === "ok") {
          changeEntries = changes.entries;
          branch = changes.branch;
        }
      }
      const material = buildSummaryMaterial(inputs, {
        workspaceNames: new Map(workspaceList.map((item) => [item.id, item.name])),
        workspaceName: workspace?.name ?? null,
        branch,
        changeEntries,
        startedAt: req.startedAt,
        until: req.until,
        // 摘抄不在会话记录里（独立存储），拼回素材：只取活动会话里的、窗口内摘的
        excerpts: (await excerpts.list())
          .filter((excerpt) => active.some((meta) => meta.id === excerpt.sessionId))
          .map((excerpt) => ({ sessionId: excerpt.sessionId, text: excerpt.text, createdAt: excerpt.createdAt })),
      });
      if (!material.hasActivity) return { kind: "empty", reason: "no-activity" };

      // 模型：家务活模型，缺席回退到上次使用的（lastUsed）——都没有就诚实说没有
      const appSettings = await settings.read();
      const lastUsed =
        appSettings.lastUsed?.providerId !== undefined && appSettings.lastUsed?.modelId !== undefined
          ? { providerId: appSettings.lastUsed.providerId, modelId: appSettings.lastUsed.modelId }
          : undefined;
      const choice = appSettings.choreModel ?? lastUsed;
      if (choice === undefined) return { kind: "empty", reason: "no-model" };

      const provider = await resolveProviderSecrets(providers, choice.providerId);
      const bullets = await host.summarizeFocus(provider, choice.modelId, buildSummaryPrompt(material, req.startedAt, req.until));
      return {
        kind: "ok",
        bullets,
        sessionsRead: material.sessions.length,
        modelLabel: `${choice.providerId}/${choice.modelId}`,
      };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // agent 侧失败已有 warn（带 requestId / 模型）；这里接住的是素材、密钥、回执超时这类
      // 主进程自己的失败——不落一条，卡上那句失败就无法归因
      console.warn(`[focus-summary] 工作区 ${req.workspaceId} 的小结没做成：${message}`);
      return { kind: "error", message };
    }
  });
}
