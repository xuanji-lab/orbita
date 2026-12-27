/**
 * preload：IPC 四层契约的第 3 层（AGENTS.md「IPC 是四层契约」）。
 * 只允许依赖 electron / node 内建 / src/shared —— 不得 import 主进程模块或渲染层模块。
 */
import { contextBridge } from "electron";
import { agentApi } from "./api/agent.ts";
import { automationApi } from "./api/automation.ts";
import { boardApi } from "./api/board.ts";
import { browserApi } from "./api/browser.ts";
import { computerUseApi } from "./api/computer-use.ts";
import { channelApi } from "./api/channel.ts";
import { chatEmbedApi } from "./api/chat-embed.ts";
import { citeApi } from "./api/cite.ts";
import { docxApi } from "./api/docx.ts";
import { docxExportApi } from "./api/docx-export.ts";
import { docsApi } from "./api/docs.ts";
import { excerptApi } from "./api/excerpt.ts";
import { localCommentsApi } from "./api/local-comments.ts";
import { keptCommentsApi } from "./api/kept-comments.ts";
import { filesApi } from "./api/files.ts";
import { focusApi } from "./api/focus.ts";
import { handoffApi } from "./api/handoff.ts";
import { latexApi } from "./api/latex.ts";
import { officeApi } from "./api/office.ts";
import { powerApi } from "./api/power.ts";
import { importApi } from "./api/import.ts";
import { intentApi } from "./api/intent.ts";
import { notifyApi } from "./api/notify.ts";
import { planetApi } from "./api/planet.ts";
import { pluginApi } from "./api/plugin.ts";
import { providerApi } from "./api/provider.ts";
import { reviewApi } from "./api/review.ts";
import { sessionApi } from "./api/session.ts";
import { settingsApi } from "./api/settings.ts";
import { terminalApi } from "./api/terminal.ts";
import { usageApi } from "./api/usage.ts";
import { updaterApi } from "./api/updater.ts";
import { voiceApi } from "./api/voice.ts";
import { mcpApi, skillApi } from "./api/skill.ts";
import { memoryApi } from "./api/memory.ts";
import { panelUsageApi } from "./api/panel-usage.ts";
import { remoteApi } from "./api/remote.ts";
import { remoteSetupApi } from "./api/remote-setup.ts";
import { remoteAgentsApi } from "./api/remote-agents.ts";
import { remotePicturesApi } from "./api/remote-pictures.ts";
import { remoteTeamApi } from "./api/remote-team.ts";
import { meProfileApi } from "./api/me-profile.ts";
import { remoteOutputsApi } from "./api/remote-outputs.ts";
import { remoteReviewApi } from "./api/remote-review.ts";
import { remoteFilesApi } from "./api/remote-files.ts";
import { rightPanelMemoryApi } from "./api/right-panel-memory.ts";
import { windowApi } from "./api/window.ts";
import { workspaceApi } from "./api/workspace.ts";
import { readInitialLanguage, readInitialTheme } from "./initial-theme.ts";
import { readOwnSshKeyArg } from "../shared/remote-ssh-identity.ts";

const api = {
  agent: agentApi,
  automation: automationApi,
  board: boardApi,
  channel: channelApi,
  chatEmbed: chatEmbedApi,
  excerpt: excerptApi,
  localComments: localCommentsApi,
  keptComments: keptCommentsApi,
  provider: providerApi,
  session: sessionApi,
  review: reviewApi,
  settings: settingsApi,
  skill: skillApi,
  plugin: pluginApi,
  planet: planetApi,
  memory: memoryApi,
  mcp: mcpApi,
  window: windowApi,
  workspace: workspaceApi,
  files: filesApi,
  docx: docxApi,
  docxExport: docxExportApi,
  docs: docsApi,
  focus: focusApi,
  handoff: handoffApi,
  power: powerApi,
  notify: notifyApi,
  terminal: terminalApi,
  latex: latexApi,
  office: officeApi,
  cite: citeApi,
  usage: usageApi,
  updater: updaterApi,
  import: importApi,
  intent: intentApi,
  browser: browserApi,
  voice: voiceApi,
  computerUse: computerUseApi,
  panelUsage: panelUsageApi,
  remote: remoteApi,
  remoteSetup: remoteSetupApi,
  remoteAgents: remoteAgentsApi,
  remotePictures: remotePicturesApi,
  remoteTeam: remoteTeamApi,
  meProfile: meProfileApi,
  remoteOutputs: remoteOutputsApi,
  remoteReview: remoteReviewApi,
  remoteFiles: remoteFilesApi,
  rightPanelMemory: rightPanelMemoryApi,
  /**
   * 宿主平台。**不是 IPC 通道**，是个同步常量——渲染层需要它，因为
   * 「红黄绿三个键落在边界卡里」只在 macOS 成立，别的平台要给自己画圆角。
   */
  platform: process.platform,
  /**
   * 冷启动第一帧要用的主题偏好。**同样不是 IPC 通道**，是个同步常量——从主进程
   * 建窗口时传入的 `--orbita-theme=` 命令行参数原样解出（initial-theme.ts）。
   * 渲染层 main.tsx 用它在 createRoot 之前把 data-theme 写对，跳过首帧再套一层
   * 交叉淡入。参数缺席或非法都是 null，退回旧路径。
   */
  initialTheme: readInitialTheme(process.argv),
  /** 冷启动第一帧的语言偏好（`--orbita-language=`），同 initialTheme；没选过语言是 null */
  initialLanguage: readInitialLanguage(process.argv),
  /** 开发版 ORBITA_DEV_OWN_KEY=1 时这个实例自己那把私钥的路径（`--orbita-own-ssh-key=`），否则 null；同 initialTheme 是同步常量 */
  ownSshKey: readOwnSshKeyArg(process.argv),
} as const;

export type OrbitaApi = typeof api;

contextBridge.exposeInMainWorld("orbita", api);
