import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileTypeIcon } from "../../shell/FileTypeIcon";
import { Icon, type IconName } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { useFeature } from "../../feature-switches.ts";
import { SplitHandle } from "../../shell/SplitHandle";
import {
  PAPER_PDF_MIN_WIDTH,
  PAPER_SOURCE_MIN_WIDTH,
  paperPdfRatioFromLeftWidth,
} from "../../shell/split-limits.ts";
import { PAPER_PDF_RATIO, type AppSettings, type SettingsPatch } from "@shared/settings";
import { RowHoverAction } from "../../shell/RowHoverAction";
import { ContextMenu } from "../../shell/ContextMenu";
import type { MenuItem } from "../../shell/Menu";
import { Menu } from "../../shell/Menu";
import { PanelFilter, PanelGroupHead, PanelIconButton, PanelLine, PanelTitle, RightPanelFrame } from "../../shell/RightPanel";
import { IconButton } from "../../shell/IconButton";
import { api } from "../../api";
import { ipcErrorText } from "../../utils/ipc-error.ts";
import type { ChatSession } from "../chat/useChatSession";
import {
  countLoadedEntries,
  countVisibleEntries,
  fileIcon,
  filterCountText,
  filterEntries,
  formatSize,
  hasAgentsMd,
  orderEntries,
  orderEntriesByType,
} from "./tree-view";
import { useFileTree } from "./useFileTree";
import { useWorkspaceFiles } from "./useWorkspaceFiles.ts";
import { WorkspaceFileList } from "./WorkspaceFileList";
import { effectiveScope, filterWorkspaceFiles, scopeAvailable, sourceTitle, type FilesScope } from "./workspace-files-view.ts";
import { docRootFor, workspaceControlsShown } from "./chat-files-view.ts";
import { Segmented } from "../settings/SettingControls";
import { flushAllDocxForLeave, flushDocxForLeave } from "../docx/docx-flush.ts";
import {
  attachmentName,
  collectSentAttachments,
  type SentAttachment,
  type SentFileRef,
} from "./sent-attachments.ts";
import { FilePreviewPane } from "./FilePreviewPane";
import { LatexBuildBar } from "./LatexBuildBar";
import { LatexProblems, type ProblemItem } from "./LatexProblems";
import { LatexSetupCard } from "./LatexSetupCard";
import {
  groupLatexIssues,
  isFailedStatus,
  issueLocation,
  latexBarState,
  pdfStale,
} from "./latex-workbench.ts";
import { useLatexWorkbench } from "./useLatexWorkbench.ts";
import {
  closePdfTab,
  pdfPaneModeOf,
  pdfPanePathOf,
  pdfTabFacts,
  reconcilePdfTabs,
  recallPdfCollapsed,
  rememberPdfCollapsed,
  withoutOpenPdfTabs,
} from "./pdf-tab.ts";
import { latexContextOf } from "./latex-context.ts";
import { useCiteLibrary } from "./useCiteLibrary.ts";
import { useLatexIndex } from "./useLatexIndex.ts";
import { useLatexNav } from "./useLatexNav.ts";
import { useLatexPackageNames } from "./useLatexPackageNames.ts";
import { useLatexLint } from "./useLatexLint.ts";
import { issueAbsolutePath } from "./latex-diagnostics.ts";
import type { CiteVerification } from "@shared/cite";
import { closeDecision, isEditableLatexFile } from "./editor-state.ts";
import { useEditorCollab } from "./useEditorCollab.ts";
import type { EditorHunk } from "./editor-collab.ts";
import type { FlushOutcome, TexEditorHandle } from "./TexEditorPane.tsx";
import {
  closeTab,
  decideFocusDrop,
  dropTabsAtRoot,
  fileTabName,
  openTab,
  panelLayoutAttrs,
  shouldCollapseOnNarrow,
  tabRevealTarget,
  tabScrollTarget,
  toggleGroupCollapsed,
  TREE_BREAKPOINT,
  type FileTab,
} from "./panel-layout.ts";
import { decideCiteFocus, type CiteFocusRequest } from "./cite-focus.ts";
import type { PdfJump, PdfSyncJump } from "./PdfView";
import { DirMarkName } from "../../shell/DirMarkName.tsx";
import type { FileEntryKind, FileListRequest, FileRoot, FileRootKind, FsEntryFact, WorkspaceFile } from "@shared/files";
import type {
  LatexFileContext,
  LatexIssue,
  LatexLabelRef,
  LatexResolvedPackage,
  LatexSyncFailure,
  PdfAnnotation,
} from "@shared/latex";
import type { DocKind } from "@shared/doc";
import { pathTail, pathWithin, samePath } from "../../../../shared/path.ts";
import { isDocumentName } from "@shared/ofm/syntax";
import { isDeckPath } from "@shared/slides";
import { useLocale, useT } from "../../locale.ts";
import { failMessage } from "../../fail-message.ts";

/** 放在模块里：打开别的会话会换掉右栏、卸载面板，回来时仍停在上次拨的那一档 */
const scopeMemory: { current: FilesScope } = { current: "session" };

/** 占位 Session 组（还没有会话）的折叠键：真实根的键是绝对路径，常量撞不上 */
const PLACEHOLDER_SESSION_GROUP = "session";

/** 没有改动块时的常量：`[]` 每次新建会让编辑器的效果每帧跑一遍 */
const EMPTY_HUNKS: readonly EditorHunk[] = [];

/** 两份路径表是不是同一组文件（PDF 标签的轮询去抖：内容没变就不 setState 重渲染） */
function samePathList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((path, index) => {
    const other = b[index];
    return other !== undefined && samePath(path, other);
  });
}

/** 同步请求按 samePath 取（树里拼的 `/` 与主进程给的 `\` 是同一个文件） */
function syncFor(
  sync: ReadonlyMap<string, { token: number; text: string }>,
  path: string,
  same: (a: string, b: string) => boolean,
): { token: number; text: string } | null {
  for (const [key, value] of sync) {
    if (same(key, path)) return value;
  }
  return null;
}

/**
 * 文件面板（设计稿 files-panel (b) 形态）：三组根——Session（本会话工作台，唯一随
 * 会话变的根，用户最常来找 plan / handoff）→ Workspace → Attached，往下每层
 * 30px 树行懒加载。attach / detach 就地做（工作区级、可增可减，不进设置页）。
 *
 * 交互模型（2026-10-10 改版，HTML 原型 files-panel-prototype.html，用户逐条裁决）：
 * 打开的文件以标签页列在头部「文件」标题旁，单击文件行即打开 / 激活标签；
 * 「文件」标题本身是文件树开关——有打开文件时可切树的显隐（宽容器并排窄列，
 * 窄容器浮层），没有打开文件时树就是整个面板、开关禁用。树开着时面板被拉窄
 * 就自动折叠（任何幅度），拉宽永不反向展开。布局裁决纯函数在 panel-layout.ts，
 * 显示形态的 container query 在 styles.css——这里不量宽度做显示判定。
 *
 * 头部没有 ×：关文件是标签 ✕ / Esc，关面板是右侧栏的面板按钮（同一个入口不必
 * 在面板里再长一个）——2026-10-10 用户裁决。
 */
export function FilesPanel(props: {
  session: ChatSession;
  /** 聊天探索：唯一的根是这条聊天自己的文件夹，组头与空态按聊天说 */
  chat?: boolean;
  /**
   * App 的全局 Esc 先问这里：有激活标签就只关它、回报「处理掉了」，面板不关——
   * 与子会话面板「Esc 先退一层」同一个台阶。不自己挂 window 监听：App 的监听注册
   * 更早、先执行，两个都挂的话一下 Esc 会连标签带面板一起关掉。
   */
  escapeRef: { current: (() => boolean) | null };
  /**
   * PDF 引用跳转请求：点了正文里的引用编号，App 打开本面板并
   * 递进来。token 单调递增，同一条引用连点也会重新定位；请求带着出生会话戳，
   * 换会话后由 cite-focus.ts 判作废。null = 没有请求
   */
  citeFocus?: CiteFocusRequest | null;
  /**
   * 专注 / 浏览态正在看的工作区（额外预览根，shared/files.ts 的 extraWorkspaceId）：
   * 当前会话可以不在它里面——左栏（WorkspaceFiles）双击的文件照样能预览。
   * null = 不在专注 / 浏览态，面板根只跟会话走
   */
  focusWorkspaceId?: string | null;
  /**
   * 专注时间已到（useFocus 的 done 相位）：左栏的专注视图还在、额外根也还在，
   * 但这一轮专注结束了——该工作区的预览标签按「结束专注」同一纪律收掉。
   * 与 focusWorkspaceId 分开传：id 不变，光看它分不出 run → done 这一拍
   */
  focusDone?: boolean;
  /**
   * 左栏文件树的双击打开请求（与 citeFocus 同一套消费模式）：token 单调递增，
   * 同一个文件连点两次也重新激活。null = 没有请求
   */
  fileOpen?: { path: string; token: number } | null;
  /**
   * 把一条命令填进可见终端（编译条「在终端安装」）：App 切到终端面板并粘贴，
   * 回车仍由用户按——缺宏包的安装可能需要 sudo / 管理员密码，agent 不替用户提权。
   */
  onRunInTerminal?: (command: string) => void;
  /**
   * 点过「在终端安装」/ 开始编译：安装提示要活过面板切换（点安装会把右栏切到终端，
   * 本面板会被卸载），所以状态住在 App，这里只报事件。
   */
  onPackageInstalled?: () => void;
  onCompileRun?: () => void;
  /** 面板顶部那条「装好后再编译一次」（住 App，见 onPackageInstalled） */
  installNotice?: boolean;
  /**
   * 布局 B（稿件为主）：稿件工作台占主位、对话收进右侧一栏。页头跟着画在卡里
   * （inline），源码与 PDF 并排。由 App 的 paper-layout.ts 裁决后传进来。
   */
  paperLayout?: boolean;
  /**
   * 布局 A 的大屏自动并排（窗口 ≥ 1800、项目有 PDF）：只并排，不改页头位置与侧栏。
   */
  autoSplit?: boolean;
  /** 切换布局的按钮（住在文件页头的右端——两种布局里是同一个位置） */
  onTogglePaperLayout?: () => void;
  /**
   * 项目里有 PDF（可以并排）：报给 App——布局 A 的自动并排与「并排前把右栏拉宽」
   * 都要先知道这一点，而项目事实住在本面板里。
   */
  onPaperReady?: (ready: boolean) => void;
  /**
   * 源码与 PDF 此刻是不是**并排**（tex | pdf 两块）。布局 B 的对话栏上限要知道：
   * 并排时稿件区得留下两块的最小宽，不能被对话栏吃光。
   */
  onPaperSplit?: (split: boolean) => void;
  /** 当前激活的标签是不是一份文档（md / txt）：App 据此给面板「写东西」的宽度（与演示文稿面板同一套规则） */
  onDocShown?: (shown: boolean) => void;
  /**
   * 盘上的设置（这里只读论文工作台的三条拆分记忆：paperPdfRatio / latexProblemsHeight /
   * pptxPagesWidth）。之前面板没有这个入口，那是因为它没有需要跨启动记的尺寸；
   * 拆分条一加就有了。**不加新 IPC**：写走已有的 settings:set 通道。
   */
  settings: AppSettings;
  /** 拆分尺寸落盘（拖动中不写，松手才写——同侧栏 / 右栏的纪律） */
  onSettingsChange: (patch: SettingsPatch) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const session = props.session;
  /** 与 App 的 mainSessionId 同口径：活会话优先，退盘上打开的那条 */
  const sessionId = session.sessionId ?? session.opened?.id ?? null;
  const workspaceId = session.workspaceId;
  const [query, setQuery] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  /** 打开的文件标签（按打开顺序排队）；激活的就是面板正显示的那个 */
  const [tabs, setTabs] = useState<readonly FileTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  /**
   * PDF 标签（pdf-tab.ts）：**项目产物的事实**开成的标签，而不是「有 LaTeX 项目
   * 就长出来的一块面板」。open 是用户开着的那几个（关掉 = 第二栏收掉），
   * activePdfPath 是多产物时右栏显示哪一个。都只在内存里（与布局记忆同一条纪律）。
   */
  const [pdfOpen, setPdfOpen] = useState<readonly string[]>([]);
  const [activePdfPath, setActivePdfPath] = useState<string | null>(null);
  /**
   * 窄窗单栏时看的是 PDF 而不是源码（点了 PDF 标签）。点回文件标签即复位；
   * 宽到容得下并排时这一位不影响任何东西。
   */
  const [pdfFocused, setPdfFocused] = useState(false);
  /** 问题条左段的宿主：编辑器状态行经 portal 挂进来（论文工作台省一行垂直空间） */
  const [problemsStatusHost, setProblemsStatusHost] = useState<HTMLDivElement | null>(null);
  const pdfMemoryRef = useRef<Map<string, boolean>>(new Map());
  /** 刚新建的文档 / 演示文稿：对应标签一打开就进「编辑」模式（用户点标签 / 切走再回来则回到常规预览） */
  const [openInEdit, setOpenInEdit] = useState<ReadonlySet<string>>(new Set());
  /** 文件树显隐（状态，≠显示形态）：只能由「文件」标题开关打开、跨断点缩窄自动折叠 */
  const [treeOn, setTreeOn] = useState(false);
  /** 折叠的根分组（键 = 根的绝对路径，随会话 / 工作区切换重置） */
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());
  /** Session 组的排序：默认按名字，可切按类型（用户 2026-10-11 点名只要 Session；
   * 视图偏好而非会话状态，不随会话 / 工作区切换重置） */
  const [sessionSort, setSessionSort] = useState<"name" | "type">("name");
  const activeTab =
    activePath === null ? null : (tabs.find((tab) => tab.path === activePath) ?? null);
  // 标签栏 / 激活标签的把手：切换或新开标签时把当前标签滚进可视区（见下面的
  // effect）——标签多了以后新开的被截在右沿、连 ✕ 都看不到，是验收实测问题
  const tabsBarRef = useRef<HTMLDivElement | null>(null);
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  /** PDF 标签的 DOM（按路径取）：刚出现的 / 激活的 PDF 标签同样要滚进可视区 */
  const pdfTabRefs = useRef(new Map<string, HTMLDivElement>());
  /** 右键菜单：打开位置 + 被右键的根（目前只有 Session 根接了右键，
   * 只有「添加文件引用」一项——把工作台目录整个递给模型）。条目行不接右键：
   * 行尾 hover 按钮已覆盖引用，打开/复制路径类动作频率不足以撑一张菜单 */
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    root: FileRoot;
    path: string;
    name: string;
    kind: FileEntryKind;
  } | null>(null);
  const focusWorkspaceId = props.focusWorkspaceId ?? null;
  const focusDone = props.focusDone === true;
  const tree = useFileTree(sessionId, workspaceId, session.workspaces, focusWorkspaceId, props.chat === true);
  const [scope, setScopeState] = useState<FilesScope>(scopeMemory.current);
  const setScope = (next: FilesScope): void => {
    scopeMemory.current = next;
    setScopeState(next);
  };
  const wholeWorkspace = workspaceControlsShown(props.chat === true) && effectiveScope(scope, workspaceId) === "workspace";
  const recent = useWorkspaceFiles(workspaceId, wholeWorkspace);
  /** 别的会话的文件夹不在 tree.roots 里，面包屑的根名从列表里取 */
  const recentRootLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const file of recent.data?.files ?? []) {
      labels.set(file.root, file.place.kind === "workbench" && file.source !== null ? sourceTitle(file.source, t) : file.place.label);
    }
    return labels;
  }, [recent.data, t]);
  const rootLabelOf = (root: string): string =>
    tree.roots.find((r) => r.path === root)?.label ?? recentRootLabels.get(root) ?? pathTail(root);
  // 可以当「宿主」的全部根：画进树的根 + 不进树的附件副本根 + 本会话引用过的 PDF（cited，每个文件一根）。
  // 预览白名单、引用跳转、左栏双击打开都认这一份
  const hostRoots = useMemo(
    () => [...tree.roots, ...(tree.attachmentsRoot === null ? [] : [tree.attachmentsRoot]), ...tree.citedRoots, ...tree.subsessionRoots],
    [tree.roots, tree.attachmentsRoot, tree.citedRoots, tree.subsessionRoots],
  );

  // 专注 / 浏览态结束（或换到另一个工作区）、以及专注到点（run → done）：之前那个
  // 额外根失去 fs:read 白名单（roots.ts 只认会话根 + 当前 extraWorkspaceId），留着的
  // 标签会重新读一次、变成常驻「不是这条会话允许的根目录之一」（2026-10-22 发版前
  // 验收实测）。与换会话 / 换工作区清标签同一条纪律，只收掉 root 恰是那个工作区路径
  // 的标签；失去的根仍是白名单里的另一条（会话自己的根 / 会话的工作区 / 附加目录）时
  // 标签仍可读，不动——专注的工作区恰好也是会话附加目录就是这种（#267 C8）。
  //
  // done 这一拍不一样：左栏专注视图与额外根都还在，focusWorkspaceId 一个字节也不变，
  // 原先只看 id 的 effect 不触发——2026-10-23 验收 files.scope.done 实测 done 后
  // tabCount=1，点「结束专注」才归零。但这一轮专注已经结束了，预览标签按「结束专注」
  // 同一纪律收掉：同时盯 focusDone，用 panel-layout 的纯函数裁决该收哪个根——只在
  // 真正的相位变化上给出路径，effect 依赖里有 tabs 也不会反复收。
  //
  // 「收哪个」不只看相位：失去的根若同时是会话附加目录（C8），标签仍读得动，不收。
  const previousFocusRef = useRef<string | null>(focusWorkspaceId);
  const previousFocusDoneRef = useRef(focusDone);
  // 渲染期就读这两只 ref：它们只在下面的 effect 里写，读到的就是「上一次提交的专注
  // 相位」——正是判「这一拍刚失去根」要的那份。判决本身是纯函数，effect 用同一份输入
  // 再算一次，两边不会分叉。
  const focusDrop = decideFocusDrop({
    previousWorkspaceId: previousFocusRef.current,
    nextWorkspaceId: focusWorkspaceId,
    previousDone: previousFocusDoneRef.current,
    nextDone: focusDone,
    sessionWorkspaceId: session.workspaceId,
    workspaces: session.workspaces,
    roots: hostRoots,
  });
  useEffect(() => {
    // 判决用更新前的 ref（与渲染期同一份输入），然后记下这一拍
    const drop = decideFocusDrop({
      previousWorkspaceId: previousFocusRef.current,
      nextWorkspaceId: focusWorkspaceId,
      previousDone: previousFocusDoneRef.current,
      nextDone: focusDone,
      sessionWorkspaceId: session.workspaceId,
      workspaces: session.workspaces,
      roots: hostRoots,
    });
    previousFocusRef.current = focusWorkspaceId;
    previousFocusDoneRef.current = focusDone;
    if (drop.rootPath === null) return;
    const next = dropTabsAtRoot(tabs, activePath, drop.rootPath);
    if (next.tabs.length === tabs.length) return;
    // 掉标签 = 可能卸载正在编辑的 docx：先让它落盘再掉。**落盘失败就不掉**
    // （评审 2d：这里原本不看 outcome.ok，等于替用户扔掉那份标签）；提示由
    // docx 视图自己挂出来，标签留着让用户改完权限再重试。
    void flushDocxForLeave(activePath).then((outcome) => {
      if (!outcome.ok) return;
      setTabs(next.tabs);
      setActivePath(next.activePath);
      if (next.activePath === null) setTreeOn(false);
    });
  }, [
    focusWorkspaceId,
    focusDone,
    session.workspaceId,
    session.workspaces,
    hostRoots,
    tabs,
    activePath,
  ]);

  /**
   * 这一拍要收的标签先不渲染（C9）：读取 effect 是子组件的、先于上面收标签的 effect
   * 跑，渲染出来就会拿刚失效的根再读一次（界面无报错，主进程日志多一条被拒记录）。
   * 挡的是同一个判决、同一个根，effect 在下一拍把状态也收掉。
   */
  const shownTab = activeTab !== null && activeTab.root === focusDrop.rootPath ? null : activeTab;
  // 报给 App：显示的是文档就用宽面板；卸载（切走面板）时还原
  const docShown = shownTab !== null && shownTab.name === undefined && (isDocumentName(shownTab.path) || isDeckPath(shownTab.path));
  const onDocShown = props.onDocShown;
  useEffect(() => {
    onDocShown?.(docShown);
    return () => onDocShown?.(false);
  }, [docShown, onDocShown]);

  /**
   * 论文工作台：当前文件属于 LaTeX 项目时，标签行下方多一条编译条、面板底部多个
   * 问题抽屉；其余文件完全无感（项目探测走主进程，不在这里读盘）。
   *
   * 授权上下文与 fs:read 同形（root + path），所以附图标签（path 是原图引用、
   * root 是空串）直接跳过——它不可能是 LaTeX 项目里的文件。
   */
  const latexContext = useMemo<LatexFileContext | null>(
    () =>
      latexContextOf({
        activeTab,
        sessionId,
        workspaceId,
        focusWorkspaceId,
      }),
    [activeTab, sessionId, workspaceId, focusWorkspaceId],
  );
  const latex = useLatexWorkbench(latexContext);
  /**
   * PDF 选区批注的**唯一持有者**（项目目录的 .orbita/annotations.json）。
   *
   * 2026-11-27 用户裁决：列表搬进底部问题抽屉。原实现把列表画在 PDF 右栏（220px 常驻、
   * 空着也占）——1200 宽的论文工作台里它吃掉 PDF 面板 47%（视口 245px / 26% 缩放）。
   * PDF 栏只负责「选中 → 写一条」，列表 / 删除 / 跳页都从这里发给抽屉。
   */
  const [pdfAnnotations, setPdfAnnotations] = useState<readonly PdfAnnotation[]>([]);
  /** 写盘用当前值的镜像：放进 setState 的更新函数里做副作用会被 StrictMode 跑两遍 */
  const pdfAnnotationsRef = useRef<readonly PdfAnnotation[]>([]);
  const annotationsCtx = latexContext;
  const projectDir = latex.project?.dir ?? null;
  useEffect(() => {
    pdfAnnotationsRef.current = pdfAnnotations;
  }, [pdfAnnotations]);
  /**
   * 从盘上重读批注。什么时候读：打开项目 / 换激活文件 / 编出新 PDF / **抽屉被拉开**。
   * 最后一条是必须的——agent 或另一扇窗写进 .orbita/annotations.json 时，这一侧没有
   * 任何事件会通知它；抽屉是唯一的显示面，拉开那一刻读一次就够（2026-11-27 实测：
   * 只在挂载时读一次，写进去的批注要抖窗口才出现）。
   */
  const reloadAnnotations = useCallback(() => {
    const ctx = annotationsCtx;
    if (ctx === null || projectDir === null) {
      setPdfAnnotations([]);
      return;
    }
    void api.latex
      .annotationsGet(ctx)
      .then((store) => setPdfAnnotations(store.annotations))
      .catch(() => {
        // 读不出来就当没有：批注是辅助信息，不该让 PDF 打不开
        setPdfAnnotations([]);
      });
  }, [annotationsCtx, projectDir]);
  useEffect(() => {
    reloadAnnotations();
    // 编译出新的 PDF 也要重读：批注锚在页上，重编后页码 / 位置都可能变
  }, [reloadAnnotations, latex.project?.pdf?.modifiedAt]);
  const writeAnnotations = useCallback(
    (next: readonly PdfAnnotation[]) => {
      const ctx = annotationsCtx;
      setPdfAnnotations(next);
      pdfAnnotationsRef.current = next;
      if (ctx === null) return;
      void api.latex
        .annotationsPut({ ...ctx, store: { version: 1, annotations: [...next] } })
        .catch((cause: unknown) => {
          setEditorNotice(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [annotationsCtx],
  );
  const addAnnotation = useCallback(
    (annotation: PdfAnnotation) => {
      writeAnnotations([...pdfAnnotationsRef.current, annotation]);
    },
    [writeAnnotations],
  );
  const removeAnnotation = useCallback(
    (id: string) => {
      writeAnnotations(pdfAnnotationsRef.current.filter((item) => item.id !== id));
    },
    [writeAnnotations],
  );
  /**
   * 把批注交给智能体：走与「问题交给智能体」同一条通道——**放进输入框的引用**，
   * 发不发由用户决定（不直接发送）。引用带 PDF 的路径，模型能顺着去读那一页原文。
   *
   * 全部一次给：按页码排，超过 40 条只列前 40 条并写明还剩多少（引用块在输入卡里
   * 是给人看的，太长会把输入卡顶掉）。
   */
  const annotationPdfPath = latex.project?.pdf?.path ?? null;
  const handAnnotation = useCallback(
    (annotation: PdfAnnotation) => {
      session.addQuote({
        text: t.pdfAnnotations.handText(t.pdfAnnotations.page(annotation.page), annotation.quote, annotation.comment),
        messageId: `pdf-annot:${annotation.id}`,
        role: "assistant",
        ...(annotationPdfPath === null ? {} : { filePath: annotationPdfPath }),
      });
      document.querySelector<HTMLTextAreaElement>("textarea.composer-input")?.focus();
    },
    [session, t, annotationPdfPath],
  );
  const handAllAnnotations = useCallback(() => {
    if (pdfAnnotations.length === 0) return;
    const LIMIT = 40;
    const shown = pdfAnnotations.slice(0, LIMIT);
    const lines = shown.map((item, index) =>
      t.pdfAnnotations.handLine(index + 1, t.pdfAnnotations.page(item.page), item.quote, item.comment),
    );
    const rest = pdfAnnotations.length - shown.length;
    session.addQuote({
      text: [
        t.pdfAnnotations.handAllText(pdfAnnotations.length, annotationPdfPath === null ? "" : annotationPdfPath),
        ...lines,
        ...(rest > 0 ? [t.pdfAnnotations.handRest(rest)] : []),
      ].join("\n"),
      messageId: `pdf-annot:all:${pdfAnnotations.length}`,
      role: "assistant",
      ...(annotationPdfPath === null ? {} : { filePath: annotationPdfPath }),
    });
    document.querySelector<HTMLTextAreaElement>("textarea.composer-input")?.focus();
  }, [pdfAnnotations, session, t, annotationPdfPath]);
  const annotationsApiFor = useCallback(
    (onJump: (item: PdfAnnotation) => void) => ({
      items: pdfAnnotations,
      onSave: addAnnotation,
      onRemove: removeAnnotation,
      onJump,
      onOpen: reloadAnnotations,
      onHandAll: handAllAnnotations,
      onHand: handAnnotation,
    }),
    [pdfAnnotations, addAnnotation, removeAnnotation, reloadAnnotations, handAllAnnotations, handAnnotation],
  );
  /** 文献库：`\cite{` 的候选（编辑器）与坏 .bib 的 warning（问题抽屉）都读这一份 */
  const citeState = useCiteLibrary(latexContext, latex.project);
  const citeLibrary = citeState?.library ?? null;
  const citeUnused = citeState?.unused ?? null;
  /** 项目符号索引：`\ref` / 自定义命令 / 路径补全的候选（与编译同一份项目目录） */
  const latexIndex = useLatexIndex(latexContext, latex.project);
  /** 多文件导航：包含图（`\input` 跳转）+ 每个文件的章节（跨文件大纲） */
  const latexNav = useLatexNav(latexContext, latex.project);
  /** 本机宏包名表（`\usepackage{` 的候选）：主进程扫一次 TeX 树，这里只拿名字 */
  const latexPackageNames = useLatexPackageNames(latexContext, latex.project);
  /**
   * chktex 的风格检查（本机装了才有；没装时永远空数组）。**保存成功后触发**（`lintRevision`
   * 每次真写盘加一，去抖 300ms），并进问题抽屉——它和编译错误在同一个位置、同一种行，
   * 但单独成组（图标与文案区分：编译错 / chktex），错误计数不被它撑脏。
   */
  const [lintRevision, setLintRevision] = useState(0);
  const lintIssues = useLatexLint(latexContext, latex.project, lintRevision);
  /**
   * 项目里可编译的 root（绝对路径）。文件树给它们加一个尾注（与 AGENTS.md 的
   * `rules` 同一套语言、同一处位置）：`main.tex` / `appendix.tex` 一眼能看出是根，
   * 其余 .tex 是片段。**只加标记，不动树的形状**。
   */
  const latexRootPaths = useMemo<string[]>(() => {
    const project = latex.project;
    return project === null ? [] : project.roots.map((root) => issueAbsolutePath(project.dir, root.path));
  }, [latex.project]);

  /**
   * 源码编辑器的把手登记表（path → handle）。编辑器只在激活标签里挂载，关标签前
   * 先 ask 它存盘；编译前必须把未落盘的改动写完——否则编的是盘上的旧版。
   * 切标签不靠这里：旧编辑器卸载时会自己把文本抓下来再写（配「切走不丢字」）。
   */
  const editorsRef = useRef(new Map<string, TexEditorHandle>());
  /** 登记表版本号：编辑器挂 / 卸时加一（agent 回合中途新挂上来的文件要补一份快照） */
  const [editorsVersion, setEditorsVersion] = useState(0);
  const [dirtyPaths, setDirtyPaths] = useState<ReadonlySet<string>>(new Set());
  /** 编辑器事件造成的可见提示（关标签撞冲突 / 编译前保存失败），不静默 */
  const [editorNotice, setEditorNotice] = useState<string | null>(null);

  const registerEditor = useCallback((path: string, handle: TexEditorHandle | null): void => {
    if (handle === null) editorsRef.current.delete(path);
    else editorsRef.current.set(path, handle);
    setEditorsVersion((version) => version + 1);
  }, []);

  /** 大纲开着的文件（按钮在标签页头部，状态在编辑器里，这里只做转发） */
  const [outlinePaths, setOutlinePaths] = useState<ReadonlySet<string>>(new Set());
  const handleOutlineChange = useCallback((path: string, open: boolean): void => {
    setOutlinePaths((current) => {
      if (current.has(path) === open) return current;
      const next = new Set(current);
      if (open) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);
  const handleEditorDirty = useCallback((path: string, dirty: boolean): void => {
    setDirtyPaths((current) => {
      if (current.has(path) === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  const handleEditorError = useCallback(
    (path: string, message: string): void => {
      setEditorNotice(t.editor.errorNotice(pathTail(path) || path, message));
    },
    [t],
  );

  /** 保存成功的统一回调：清掉旧提示，并让编译条立刻看到「源码比 PDF 新」 */
  const handleEditorSaved = useCallback((): void => {
    setEditorNotice(null);
    // 保存成功才跑 chktex（取消 / 文本未变不会走到这里）；去抖与「只跑最后一次」
    // 在 useLatexLint 的调度器里
    setLintRevision((revision) => revision + 1);
    latex.refresh();
    // 保存即编译（项目级开关，缺省关）：自动保存落定后触一发。
    // 显式编译前的那次 flush 也要走到这里，由 compileWithSave 的抑制标记挡掉，
    // 否则一次点击会变成「先编一轮、排队再编一轮」。
    if (suppressSaveCompileRef.current) return;
    if (latex.project?.compileOnSave === true) latex.compile();
  }, [latex]);

  /**
   * 按路径拼一份 fs:read 请求（与预览同一个 root / 白名单口径）。
   * 附图标签（root 空串、name 有值）不走 fs:read，返回 null——它不可能是要编辑的 .tex。
   *
   * **不在标签里的文件也要能读**：布局 B / 自动并排的左块是项目主文件（`splitLeftPath`
   * 不进标签队列），只认标签会让那块的落定重载与改动块全部失效（P2）。没有标签时按
   * 根归属拼请求——文件必须落在某个真实存在的根内，白名单口径不变。
   */
  const readRequestFor = useCallback(
    (path: string): FileListRequest | null => {
      const tab = tabs.find((item) => samePath(item.path, path));
      if (tab !== undefined) {
        if (tab.name !== undefined) return null;
        return {
          sessionId,
          workspaceId,
          ...(focusWorkspaceId === null ? {} : { extraWorkspaceId: focusWorkspaceId }),
          root: tab.root,
          dir: tab.path,
        };
      }
      const owner = tree.roots.find((root) => root.exists && pathWithin(root.path, path));
      if (owner === undefined) return null;
      return {
        sessionId,
        workspaceId,
        ...(focusWorkspaceId === null ? {} : { extraWorkspaceId: focusWorkspaceId }),
        root: owner.path,
        dir: path,
      };
    },
    [tabs, tree.roots, sessionId, workspaceId, focusWorkspaceId],
  );

  /**
   * agent 与本面板打开的文件同改一个文件的安全边界：回合进行中只读、回合落定从磁盘重载、
   * 本轮改动按块可撤。数据全从 session 的既有事件来（transcript 的工具调用 + phase）。
   */
  const collab = useEditorCollab({
    sessionId,
    phase: session.phase,
    transcript: session.transcript,
    // agent 的工具路径按真正跑活的那个目录解析：没选工作区时落在 defaultCwd
    cwd: session.cwd ?? session.defaultCwd,
    editors: editorsRef,
    editorsVersion,
    requestFor: readRequestFor,
  });

  /** 问题抽屉的展开态：默认收起（安静）；用户自己点的编译失败时自动展开一次 */
  const [problemsOpen, setProblemsOpen] = useState(false);
  /**
   * 坏 .bib 也是问题：整份读不了、某个条目缺 key / 括号不闭合、或**因上限 / 体积
   * 压根没读**。它**不阻塞编译**（BibTeX 自己也会跳过），但补全里会少条目，用户得
   * 知道为什么。
   *
   * 「没读」那类**不能静默**（评审 F1：`figures/` 放两千张图就能把后面的
   * `refs/ok.bib` 挤掉）：被扫掉的可能是一批文件，逐条列出来只是 N 行同一句话，
   * 所以汇总成一条「N 份没读」；`truncated` 连数都数不出来（预算用完、深度截断），
   * 单独一句。两种都只说事实，不拦编译。
   */
  const bibIssues = useMemo<LatexIssue[]>(() => {
    if (citeLibrary === null) return [];
    const issues: LatexIssue[] = [];
    for (const file of citeLibrary.files) {
      if (file.error !== null) {
        issues.push({ file: file.path, line: null, kind: "warning", message: t.cite.unreadable(file.error) });
      } else if (file.bad > 0) {
        issues.push({ file: file.path, line: null, kind: "warning", message: t.cite.badEntries(file.bad) });
      }
    }
    if (citeLibrary.skipped.length > 0) {
      issues.push({ file: null, line: null, kind: "warning", message: t.cite.skipped(citeLibrary.skipped.length) });
    }
    if (citeLibrary.truncated) {
      issues.push({ file: null, line: null, kind: "warning", message: t.cite.truncated });
    }
    return issues;
  }, [citeLibrary, t]);
  /**
   * 重复 label：索引里同名出现多次时，**从第二处起**各报一条（file + line 都带上，
   * 点一下就能跳到那个重复定义）。`
ef{sec:intro}` 指错对象时，问题抽屉里先说清楚。
   */
  const indexIssues = useMemo<LatexIssue[]>(() => {
    if (latexIndex === null) return [];
    const first = new Map<string, LatexLabelRef>();
    const issues: LatexIssue[] = [];
    for (const label of latexIndex.labels) {
      const original = first.get(label.name);
      if (original === undefined) {
        first.set(label.name, label);
        continue;
      }
      issues.push({
        file: label.file,
        line: label.line,
        kind: "warning",
        message: t.latex.duplicateLabel(label.name, original.file, original.line),
      });
    }
    return issues;
  }, [latexIndex, t]);
  /**
   * 行内标记的问题集合（与问题抽屉同一份来源）。**身份要稳**：每次渲染新建一个数组会
   * 让编辑器的 setDiagnostics 效果每帧重跑；这里只在这一次编译的结局变了才换新。
   */
  const diagnosticIssues = useMemo(
    () => [...(latex.last?.errors ?? []), ...(latex.last?.warnings ?? []), ...lintIssues],
    [latex.last, lintIssues],
  );
  const editorDiagnostics = useMemo(
    () => (latex.project === null ? null : { issues: diagnosticIssues, projectDir: latex.project.dir }),
    [latex.project?.dir, diagnosticIssues],
  );
  /**
   * 引文核验（`cite:verify`）。**只在用户点「开始核验」时联网**；结果里只留需要人看的
   * 那几类（查到另一篇 / 查不到 / 这次没查成），核验通过的不占行。
   * 换项目（目录变了）就清空：上一个项目的核验结论不属于这一篇论文。
   */
  const [verifyState, setVerifyState] = useState<{
    running: boolean;
    rows: CiteVerification[];
    checked: number;
    total: number;
    error: string | null;
  }>({ running: false, rows: [], checked: 0, total: 0, error: null });

  useEffect(() => {
    setVerifyState({ running: false, rows: [], checked: 0, total: 0, error: null });
  }, [latex.project?.dir]);

  const runVerify = useCallback((): void => {
    if (latexContext === null) return;
    setVerifyState((current) => ({ ...current, running: true, error: null }));
    void api.cite
      .verify(latexContext)
      .then((outcome) => {
        if (!outcome.ok) {
          setVerifyState((current) => ({
            ...current,
            running: false,
            error: outcome.reason === "outside-project" ? t.citeVerify.outside : t.citeVerify.failed(outcome.detail),
          }));
          return;
        }
        const rows = outcome.results.filter(
          (row) => row.status === "mismatch" || row.status === "not-found" || row.status === "error",
        );
        setVerifyState({ running: false, rows, checked: outcome.results.length, total: outcome.total, error: null });
        if (rows.length > 0) setProblemsOpen(true);
      })
      .catch((cause: unknown) => {
        setVerifyState((current) => ({ ...current, running: false, error: t.citeVerify.failed(failMessage(cause, t, locale)) }));
      });
  }, [latexContext, t, locale]);

  const latexGroups = useMemo(
    () =>
      groupLatexIssues(latex.last?.errors ?? [], [
        ...(latex.last?.warnings ?? []),
        ...bibIssues,
        ...indexIssues,
      ]),
    [latex.last, bibIssues, indexIssues],
  );

  /**
   * 缺宏包反查：日志只给出文件名（`ctexart.cls`），而安装要的是包名（`ctex`）。
   * 反查在主进程做（要起 kpsewhich / tlmgr / mpm，见 main/latex/packages.ts），
   * 这里只负责把结果贴回那一行。**反查失败不阻塞抽屉**：没结果就显示「正在反查」
   * 或「未知包」，问题本身照常可见。
   *
   * 依赖是「缺哪些文件名」拼成的字符串而不是数组/对象：日志每次解析都是新数组，
   * 拿它当依赖会让抽屉每渲染一次就发一次 IPC。
   */
  const missingKey = latexGroups.packages.map((item) => item.missing).join("\u0000");
  const [resolvedPackages, setResolvedPackages] = useState<ReadonlyMap<string, LatexResolvedPackage>>(
    new Map(),
  );
  useEffect(() => {
    const missing = missingKey === "" ? [] : missingKey.split("\u0000");
    if (missing.length === 0 || latexContext === null) {
      setResolvedPackages((current) => (current.size === 0 ? current : new Map()));
      return;
    }
    let cancelled = false;
    /**
     * 每个名字都要有一条结局——即使是「没查」也要说清楚，**界面不许永远停在
     * 「正在反查包名…」**（主进程只回它查过的那些，通道也可能整个失败）。
     */
    const fill = (
      list: readonly LatexResolvedPackage[],
      reason: LatexResolvedPackage["reason"],
    ): ReadonlyMap<string, LatexResolvedPackage> => {
      const byName = new Map(list.map((entry) => [entry.missing, entry]));
      for (const name of missing) {
        if (byName.has(name)) continue;
        byName.set(name, {
          missing: name,
          packageName: null,
          command: null,
          sudo: false,
          installed: false,
          distro: null,
          reason,
        });
      }
      return byName;
    };
    void api.latex
      .packages({ ...latexContext, missing })
      .then((list) => {
        if (!cancelled) setResolvedPackages(fill(list, "not-looked-up"));
      })
      .catch(() => {
        // 通道失败：行上仍显示文件名 + 一句「这次没查成」，不把抽屉变成错误报告
        if (!cancelled) setResolvedPackages(fill([], "tool-error"));
      });
    return () => {
      cancelled = true;
    };
  }, [missingKey, latexContext]);

  /**
   * 点过「在终端安装」：提醒装完再编一次（我们不会自动重编）。状态在 App——本面板
   * 会被右栏切到终端时卸载，放这里会正好在提示该出现的时候丢掉。
   */
  const installPackage = useCallback(
    (command: string): void => {
      props.onPackageInstalled?.();
      props.onRunInTerminal?.(command);
    },
    [props.onPackageInstalled, props.onRunInTerminal],
  );
  const latexState = latexBarState({
    running: latex.running,
    lastStatus: latex.last?.status ?? null,
    stale: pdfStale(latex.project?.pdf?.modifiedAt ?? null, latex.project?.sourceModifiedAt ?? null),
    hasPdf: latex.project?.pdf !== null && latex.project !== undefined,
  });
  /**
   * 编译条 / 问题行只给**项目里的 LaTeX 文件**（.tex / .bib / .sty / .cls 与这份项目的
   * PDF）。编译与错误都是**项目级**的，但这两块的位置是文件级（编辑器正上方 / 面板
   * 底部）——挂在 docx / xlsx / pptx 上时，读者只能理解成「这是在说这张表」
   * （2026-11-15 验收 P1-1）。
   */
  const paperOn = useFeature("paper");
  const docsSlidesOn = useFeature("docs-slides");
  const latexBarVisible =
    paperOn &&
    latex.project !== null &&
    shownTab !== null &&
    (isEditableLatexFile(shownTab.path) ||
      (latex.project.pdf !== null && samePath(shownTab.path, latex.project.pdf.path)));
  useEffect(() => {
    if (!latexBarVisible) return;
    if (latex.last !== null && isFailedStatus(latex.last.status)) setProblemsOpen(true);
  }, [latex.last, latexBarVisible]);

  // 切文件 / 换项目：抽屉收起（上一份问题不属于新文件）
  useEffect(() => {
    setProblemsOpen(false);
  }, [latexContext?.path]);

  /**
   * PDF 标签（pdf-tab.ts）：产物事实 → 标签。**有 PDF（项目 PDF 或本次产物）就有标签**，
   * 默认打开——窄窗也一样，不需要先去动作菜单里点一次（2026-11-22 验收：1200 宽、布局 A
   * 时标签条里根本没有 PDF）。
   *
   * 标签条里有它不等于一定要分掉半栏：点它时容得下并排才并排（布局 B / 布局 A 大屏，
   * 既有阈值），容不下就单栏占满（见下面的 pdfPaneModeOf）。
   * 并排仍不看布局本身：Word / Excel / PPT 对着非项目文件时不并排，不会被塞一块 PDF。
   * 用户关过之后按会话记住（只存内存），重新编译不会推翻这个意愿。
   */
  const pdfFacts = useMemo(() => {
    // 上一轮产物只在它属于**当前 root** 时才算数：换了 root 的那一拍，旧 root 的
    // PDF 不该继续挂在标签栏里冒充这一次的产物（编译完就会换成新的那份）。
    const outputs =
      latex.last !== null && latex.last.rootPath === (latex.project?.activeRoot ?? null)
        ? latex.last.outputs
        : null;
    return pdfTabFacts({ projectPdf: latex.project?.pdf ?? null, outputs });
  }, [latex.project?.pdf?.path, latex.project?.pdf?.modifiedAt, latex.project?.activeRoot, latex.last]);
  const pdfFactsKey = pdfFacts.map((fact) => fact.path).join("\u0000");
  const pdfMemoryKey = sessionId ?? "";
  useEffect(() => {
    // 没关过 = 打开（默认值在 recallPdfCollapsed 里：没记过就是 false）。
    // 关掉是明确的意愿，重新编译 / 换布局都不推翻它。
    // 已作为文件标签开着的那份 PDF 不再开 PDF 标签（同一个文件不在两处），
    // 否则「项目还没被识别时点了一条引用」会先开文件标签、事实到了再长出一个同名标签。
    const collapsed = recallPdfCollapsed(pdfMemoryRef.current, pdfMemoryKey);
    const fileTabs = tabs.map((tab) => tab.path);
    setPdfOpen((prev) => {
      const next = reconcilePdfTabs({ open: prev, facts: pdfFacts, collapsed, fileTabs });
      return samePathList(prev, next) ? prev : next;
    });
  }, [pdfFactsKey, pdfFacts, pdfMemoryKey, tabs]);

  /**
   * 同一个文件不在两处：PDF 标签一旦开着，同名文件标签就退场。
   *
   * 引用卡的跳转有自己的一条复用规则（先看文件标签，再谈 PDF 标签）；但 PDF 标签还
   * 会从 SyncTeX 定位 / 工具条开关键长出来，那几条路径不查文件标签，于是在「先开了
   * main.pdf 文件标签、再点一次在 PDF 中定位」时会多出一个同名标签（两个都选中、
   * 其中一个 0×0）。统一在标签状态上收口：不管谁开的 PDF 标签，文件标签都让位。
   * 文件标签里的 PDF 没有编辑器（没有未保存内容），直接收不会丢字。
   */
  useEffect(() => {
    if (pdfOpen.length === 0 || tabs.length === 0) return;
    const next = withoutOpenPdfTabs(tabs, pdfOpen);
    if (next.length === tabs.length) return;
    setTabs(next);
    setActivePath((current) =>
      current !== null && next.some((tab) => tab.path === current) ? current : (next[0]?.path ?? null),
    );
  }, [pdfOpen, tabs]);

  const closePdfTabAt = useCallback(
    (path: string): void => {
      const next = closePdfTab(pdfOpen, path);
      // 关掉最后一个 = 用户明确收起了第二栏：这个会话里不再自己长回来
      pdfMemoryRef.current = rememberPdfCollapsed(pdfMemoryRef.current, pdfMemoryKey, next.length === 0);
      setPdfOpen(next);
      setPdfFocused(false);
      setActivePdfPath((current) => (current !== null && samePath(current, path) ? null : current));
    },
    [pdfOpen, pdfMemoryKey],
  );

  const openPdfTab = useCallback(
    (path: string | null): void => {
      const target = path ?? pdfFacts[0]?.path ?? null;
      if (target === null) return;
      pdfMemoryRef.current = rememberPdfCollapsed(pdfMemoryRef.current, pdfMemoryKey, false);
      setPdfOpen((prev) => (prev.some((item) => samePath(item, target)) ? prev : [...prev, target]));
      // 打开 = 要看它：窄窗单栏也直接亮出 PDF
      setActivePdfPath(target);
      setPdfFocused(true);
    },
    [pdfFacts, pdfMemoryKey],
  );

  const closePdfPane = useCallback((): void => {
    pdfMemoryRef.current = rememberPdfCollapsed(pdfMemoryRef.current, pdfMemoryKey, true);
    setPdfOpen([]);
    setActivePdfPath(null);
    setPdfFocused(false);
  }, [pdfMemoryKey]);

  const togglePdf = useCallback((): void => {
    if (pdfOpen.length > 0) closePdfPane();
    else openPdfTab(null);
  }, [pdfOpen.length, closePdfPane, openPdfTab]);

  /**
   * 并排的右半 = 开着的那个 PDF 标签；左半是激活的文件标签。激活标签本身就是项目
   * PDF（引用跳转那条老路径）时，左半换成主文件（原型：左源码右 PDF）。
   */
  const projectPdfPath = latex.project?.pdf?.path ?? null;
  const mainSourcePath =
    latex.project !== null && latex.project.main !== null
      ? `${latex.project.dir}${/[\\/]$/.test(latex.project.dir) ? "" : "/"}${latex.project.main}`
      : null;
  /** 有产物就有 PDF 标签：连非项目文件（docx / xlsx / pptx）也看得见、点得开 */
  const pdfTabsVisible = pdfFacts.length > 0;
  /** 开着的 PDF 标签（多产物时 activePdfPath 优先）——null = 用户把标签关了 */
  const pdfOpenPath = pdfPanePathOf({ open: pdfOpen, facts: pdfFacts, activePdfPath });
  const activeIsPdf =
    activeTab !== null && projectPdfPath !== null && samePath(activeTab.path, projectPdfPath);
  const splitLeftPath = activeIsPdf ? mainSourcePath : (activeTab?.path ?? null);
  /**
   * 并排沿用既有阈值（布局 B / 布局 A 的 ≥1800 自动并排）；**但并排只给排版项目的文件**
   * ——Word / Excel / PPT 不被塞一块 PDF（旧裁决保留）。容不下时点 PDF 标签 = 单栏占满。
   */
  const pdfSplitAllowed = (props.paperLayout === true || props.autoSplit === true) && latexBarVisible;
  const pdfPane = pdfPaneModeOf({
    open: pdfOpen,
    facts: pdfFacts,
    activePdfPath,
    sourcePath: splitLeftPath,
    splitAllowed: pdfSplitAllowed,
    pdfFocused,
  });
  const splitOn = pdfPane.kind === "split";
  /** 并排的右半 / 单栏占满的那一块（none = 不渲染 PDF 那一栏） */
  const pdfSidePath = pdfPane.kind === "none" ? null : pdfPane.path;
  const pdfSolo = pdfPane.kind === "solo";

  /**
   * 源码 ↔ PDF 的宽度比例（存比例不存像素）。拖动中只改本地，松手才落 settings；
   * 盘上的值变了（别处改了 / 重启恢复）再回填。
   */
  const [pdfRatio, setPdfRatio] = useState(props.settings.paperPdfRatio ?? PAPER_PDF_RATIO.default);
  useEffect(() => {
    setPdfRatio(props.settings.paperPdfRatio ?? PAPER_PDF_RATIO.default);
  }, [props.settings.paperPdfRatio]);
  /**
   * 并排宽度的夹取**写在 CSS 里**（`flex-basis: clamp(320px, 比例%, calc(100% - 280px))`），
   * 不靠 ResizeObserver 量容器：窗口被遮挡 / 后台时渲染帧会停，观察器回调跟着停，
   * 量出来的宽会陈旧（真机复现：侧栏展开后源码块仍按旧容器宽，PDF 被挤出面板）。
   * 百分比在每次布局时现算，永远不会旧。拖动 / 键盘要像素换算的场合才在事件里现量。
   */
  const panesRef = useRef<HTMLDivElement | null>(null);
  const pdfDragFrom = useRef<{ pane: number; left: number } | null>(null);
  const measurePanes = (): { pane: number; left: number } => {
    const pane = panesRef.current?.getBoundingClientRect().width ?? 0;
    const left = panesRef.current?.firstElementChild?.getBoundingClientRect().width ?? 0;
    return { pane, left };
  };
  /** 比例落盘：拖动中只改本地，commit 才写（与侧栏 / 右栏同一条纪律） */
  const applyPdfRatio = (left: number, pane: number, commit: boolean): void => {
    const ratio = paperPdfRatioFromLeftWidth(left, pane);
    setPdfRatio(ratio);
    if (commit) props.onSettingsChange({ paperPdfRatio: ratio });
  };
  /** 左栏真正显示的文件：不并排时就是激活标签（含「激活标签是 PDF」那种单栏） */
  const leftPath = splitOn ? splitLeftPath : (activeTab?.path ?? null);
  /** 左栏显示的是不是一份 PDF 产物（决定它要不要走 PDF 预览与编译后重载） */
  const leftIsPdf = leftPath !== null && pdfFacts.some((fact) => samePath(fact.path, leftPath));
  const leftIsProjectPdf =
    leftPath !== null && projectPdfPath !== null && samePath(leftPath, projectPdfPath);

  // 项目里有 PDF 产物 = 并排有意义（App 据此决定 A 的自动并排与右栏宽度）。
  // **不拿 pdfOpenPath 当条件**：那是「用户开着 PDF 标签」的事实，拿它跟并排互为条件就是死锁
  const paperReady = pdfFacts.length > 0;
  const reportPaperReady = props.onPaperReady;
  useEffect(() => {
    reportPaperReady?.(paperReady);
  }, [paperReady, reportPaperReady]);
  const reportPaperSplit = props.onPaperSplit;
  useEffect(() => {
    reportPaperSplit?.(splitOn);
  }, [splitOn, reportPaperSplit]);

  /**
   * 编译前强制保存：未落盘的改动先写盘，编译用的就是你眼前这一版（原型场景 1 第 5 步 / 场景 4）。
   * 冲突或写盘失败时**不编**：编出来的 PDF 会对应一份你不知道内容的源码，比不编更误导。
   * 只 flush 当前挂载的编辑器（其它标签在切走时已经保存过），但保存链是串行的，不会交错。
   */
  const compile = latex.compile;
  /** 显式编译期间的「保存不算一次新触发」标记（见 handleEditorSaved） */
  const suppressSaveCompileRef = useRef(false);
  const compileWithSave = useCallback((): void => {
    props.onCompileRun?.();
    void (async () => {
      suppressSaveCompileRef.current = true;
      try {
        const outcomes: FlushOutcome[] = await Promise.all(
          [...editorsRef.current.values()].map((handle) => handle.flush()),
        );
        if (outcomes.includes("conflict")) {
          setEditorNotice(t.editor.conflictBlocksCompile);
          return;
        }
        if (outcomes.includes("error")) return; // 编辑器自己的错误条已经在说了
        compile();
      } finally {
        suppressSaveCompileRef.current = false;
      }
    })();
  }, [compile, props.onCompileRun, t]);

  /**
   * 编译快捷键（Ctrl/Cmd+B）。**不抢终端与输入框**：终端里的 Ctrl+B 是 readline 的
   * backward-char（vim 里是翻页），在输入框里它也不是编译——那两个场景直接放过。
   */
  useEffect(() => {
    if (latex.project === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "b") return;
      const target = event.target;
      if (target instanceof Element && target.closest(".xterm") !== null) return;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        // 源码编辑器里的 Ctrl+B 不当输入法 / 加粗用：那是 LaTeX 项目，编译才是它该做的事
        if (target.isContentEditable && target.closest(".tex-editor") === null) return;
      }
      event.preventDefault();
      if (latex.running) return;
      compileWithSave();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [latex.project, latex.running, compileWithSave]);

  /**
   * 一条编译问题 → 输入框引用。走现有的引用通道（TextQuote）：用户自己按发送才发。
   * `filePath` 让 chip 的注脚显示文件名（而不是「agent 说的」）——它不是历史消息的
   * 片段，是一条工具事实。
   */
  const handProblemToAgent = (item: ProblemItem): void => {
    const prefix =
      item.level === "pending"
        ? t.latex.quotePending
        : item.level === "error"
          ? t.latex.quoteError
          : item.level === "warning"
            ? t.latex.quoteWarning
            : item.level === "layout"
              ? t.latex.quoteLayout
              : item.level === "verify"
                ? t.latex.quoteVerify
                : item.level === "lint"
                  ? t.latex.quoteLint
                  : t.latex.quoteMissingPackage;
    const loc = issueLocation(item);
    session.addQuote({
      text: `${prefix} · ${loc === "" ? item.message : `${loc} · ${item.message}`}`,
      messageId: `latex:${item.file ?? ""}:${item.line ?? 0}:${item.message}`,
      role: "assistant",
      ...(item.file === null ? {} : { filePath: item.file }),
    });
    document.querySelector<HTMLTextAreaElement>("textarea.composer-input")?.focus();
  };

  // Session · 附件：已发送过的文件引用与附图从已加载转录派生（sent-attachments.ts，
  // 不动盘、不建链接不建副本）；盘上事实（还在不在 / 类型）走已有的 fs:stat-kind 现问，
  // 只问文件引用——附图按原图引用走 session.attachment 读，没有 stat 这回事。
  // 转录每变一次（新发送）重问一次；面板头的刷新也顺带重问
  const sentAttachments = useMemo(() => collectSentAttachments(session.transcript), [session.transcript]);
  const [attachFacts, setAttachFacts] = useState<ReadonlyMap<string, FsEntryFact>>(new Map());
  // 重问一次盘上事实的把手（面板头刷新时一并触发）：effect 的依赖加一个自增的轮次
  const [attachStatRound, setAttachStatRound] = useState(0);
  useEffect(() => {
    const refs = sentAttachments.filter((item): item is SentFileRef => item.kind === "ref");
    if (refs.length === 0) {
      setAttachFacts(new Map());
      return;
    }
    let alive = true;
    void api.files
      .statKind(refs.map((item) => item.path))
      .then((facts) => {
        if (!alive) return;
        setAttachFacts(
          new Map(
            refs.map((item, index) => [
              item.path,
              facts[index] ?? { kind: null, size: null },
            ]),
          ),
        );
      })
      .catch(() => {
        // 问不到就当未知显示（不标不在，也不报错）——列表本身来自转录，不依赖这次 IPC
        if (alive) setAttachFacts(new Map());
      });
    return () => {
      alive = false;
    };
  }, [sentAttachments, attachStatRound]);

  // 会话 / 工作区切换 = 换一棵树：标签与分组折叠跟着清掉，treeOn 一并复位——旧
  // 会话的文件路径在新树里没有意义（同 useFileTree 清缓存 / 展开态的先例），树的
  // 展开理由也随最后一个文件消失；新会话从「树关」起步，点开文件不会突然顶着
  // 浮层 / 并排列（同 closeOne 关最后一个标签的复位逻辑）。顶部的报错与引用跳转
  // 同理清掉：错误属于旧会话里那次点击，带进新会话就是张冠李戴的常驻红字
  // （2026-10-18 修的 citeOutside 跨会话残留）
  useEffect(() => {
    /*
     * 换会话 / 换工作区 = 整片换掉旧面板，打开着的 docx 随之卸载。
     * `openSession` / `newTask` / `newTaskIn` 已经在切换前闸过一次（失败就不切）；
     * 这里再兜一道覆盖不经过它们的路径（删会话、工作区变动…）。
     * **先 await 再清标签**（评审 2b：原来是 `void flush` 后立刻清，flush 还没跑完
     * 组件就卸载了）；清不掉说明还有改动没落盘，那就把标签留着——提示在 docx 视图里，
     * 用户改完权限还能回来接着存。
     */
    let alive = true;
    const clear = (): void => {
      setTabs([]);
      setActivePath(null);
      setActivePdfPath(null);
      setPdfOpen([]);
      setPdfFocused(false);
      setCollapsedGroups(new Set());
      setTreeOn(false);
      setActionError(null);
      setJump(null);
      setPdfSync(null);
      setReveal(null);
      setEditorNotice(null);
    };
    void flushAllDocxForLeave().then((outcome) => {
      if (!alive) return;
      if (!outcome.ok) return;
      clear();
    });
    return () => {
      alive = false;
    };
  }, [sessionId, workspaceId]);

  // 附件列表吃同一条过滤词（按末段名字）；过滤中零命中时整节隐藏（与树的空目录
  // 同一条纪律：安静），不过滤时才出空态文案
  const filteredAttachments = filterAttachments(sentAttachments, query);

  // 面板主体的宽度感知：唯一 allowed 的 JS 宽度事实，来自这只 ResizeObserver——
  // 面板被拉窄（任何幅度）就把 treeOn 折叠（拉宽永不反向展开）；窄侧事实缓存进
  // narrowRef 供「浮层里点了文件 → 收浮层」用。显示形态（并排 / 浮层）仍由
  // styles.css 的 container query 裁决，这里只更新状态
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const narrowRef = useRef(false);
  /** 最近一次量到的面板宽（退出 B 后判断「最终是并排窄列还是浮层」用） */
  const bodyWidthRef = useRef(0);
  useEffect(() => {
    const el = bodyRef.current;
    if (el === null) return;
    let lastWidth: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      // 首帧只记宽、不动作（lastWidth === null）：面板挂载时不该把已经开着的树折掉
      if (shouldCollapseOnNarrow(lastWidth, width)) setTreeOn(false);
      lastWidth = width;
      bodyWidthRef.current = width;
      narrowRef.current = width < TREE_BREAKPOINT;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /**
   * 布局 B 里文件树自动收起：树占掉 224 以后，并排的两块只剩 280–300——正是原型里
   * 判「三块都读不了」的那个形态（B 的原型画面本来也没有树）。退出 B 时恢复**进 B
   * 之前**的开合态（与侧栏同一套记忆纪律）；布局 A 的宽屏自动并排不跟——那里宽度够。
   * B 里要看树随时点「文件」展开。
   *
   * 恢复要等宽度落定：退出 B 的面板宽是 200ms 过渡出来的，期间「拉窄即折叠」会不断
   * 折树（那是布局切换不是用户拉窄，不跟它抢）。过渡结束后再看最终宽度：宽（树是并排
   * 窄列）才放回来，窄（树只能浮层）不自动弹——那是又一层盖在内容上的面，交给用户自己点。
   */
  const treeOnRef = useRef(treeOn);
  treeOnRef.current = treeOn;
  const treeBeforePaperRef = useRef<boolean | null>(null);
  const restoreTreeTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (props.paperLayout === true) {
      if (restoreTreeTimerRef.current !== null) {
        window.clearTimeout(restoreTreeTimerRef.current);
        restoreTreeTimerRef.current = null;
      }
      if (treeBeforePaperRef.current === null) treeBeforePaperRef.current = treeOnRef.current;
      setTreeOn(false);
      return;
    }
    const before = treeBeforePaperRef.current;
    if (before === null) return;
    treeBeforePaperRef.current = null;
    if (!before) return;
    restoreTreeTimerRef.current = window.setTimeout(() => {
      restoreTreeTimerRef.current = null;
      if (bodyWidthRef.current >= TREE_BREAKPOINT) setTreeOn(true);
    }, 520);
    return () => {
      if (restoreTreeTimerRef.current !== null) {
        window.clearTimeout(restoreTreeTimerRef.current);
        restoreTreeTimerRef.current = null;
      }
    };
  }, [props.paperLayout]);

  /**
   * 离开当前标签之前，先让 docx 把待存改动落盘（.tex 编辑器同一道切换闸门纪律）。
   * `outcome.ok === false` 就**原地不动**：提示由 docx 视图自己挂出来
   * （保真闸门 / 冲突 / 保存失败各有文案），这里不另造第二套错误界面。
   *
   * 为什么要这一刀：引擎把字收在文档模型里，卸载组件里只能 clearTimeout；
   * 切标签 / 关标签都会让还没落盘的字无声消失（2026-10-24 评审复现）。
   */
  const leaveActive = (next: () => void): void => {
    void flushDocxForLeave(activePath).then((outcome) => {
      if (outcome.ok) next();
    });
  };

  /** 真的把标签拿掉（保存已确认 / 本来不脏） */
  const applyClose = (path: string): void => {
    const next = closeTab(tabs, activePath, path);
    const apply = (): void => {
      setTabs(next.tabs);
      setActivePath(next.activePath);
      if (next.activePath === null) setTreeOn(false);
    };
    // 只有关的是当前激活的 docx 才需要等它落盘；关后台标签不打断前台
    if (path === activePath) leaveActive(apply);
    else apply();
  };

  /**
   * 关闭一个标签；有未保存内容时**先存再关**（自动保存的 1.5 s 没到就按 ✕ 不该丢字）。
   * 卡在冲突上时不关：替用户选「重载还是保留」是丢改动，停下来让他自己裁。
   * 保存失败也不关，标签留着、错误在编辑器里。
   */
  const closeOne = (path: string): void => {
    const handle = editorsRef.current.get(path);
    const decision = closeDecision({
      dirty: handle?.isDirty() ?? false,
      conflicted: handle?.conflicted() ?? false,
    });
    if (decision === "block") {
      setEditorNotice(t.editor.resolveConflictFirst);
      return;
    }
    if (decision === "save" && handle !== undefined) {
      void handle.flush().then((outcome) => {
        if (outcome === "saved" || outcome === "clean") applyClose(path);
        else setEditorNotice(t.editor.resolveConflictFirst);
      });
      return;
    }
    applyClose(path);
  };

  /**
   * 把某个标签滚进标签条可视区（几何由纯函数 tabScrollTarget 裁决）。
   * 用视口矩形换算成「滚动内容坐标」：标签的 offsetParent 不一定是滚动容器
   * （.cap-tabs 没有 position），offsetLeft 是相对 toolbar 的，直接喂给
   * tabScrollTarget 会把它当成已可见（实测：真正左溢出 91px 时 offsetLeft
   * 恰好等于 scrollLeft，target 被判成 null）。
   */
  const scrollTabIntoView = useCallback((node: HTMLDivElement | null): void => {
    const bar = tabsBarRef.current;
    if (bar === null || node === null) return;
    const barRect = bar.getBoundingClientRect();
    const tabRect = node.getBoundingClientRect();
    const target = tabScrollTarget(
      { scrollLeft: bar.scrollLeft, clientWidth: bar.clientWidth },
      { offsetLeft: tabRect.left - barRect.left + bar.scrollLeft, offsetWidth: tabRect.width },
    );
    if (target !== null) bar.scrollTo({ left: target });
  }, []);

  /**
   * 把当前激活标签滚进可视区。正常切换 / 新开由下面的 effect 管；**被拦下的切换**
   * 不经过 effect（activePath 与 tabs.length 都没变），而浏览器点击已把被点的标签
   * 滚进了视口——必须手动滚回去，否则用户眼前是那个并没切过去的标签，会以为切换成功了。
   */
  const scrollActiveTabIntoView = useCallback((): void => {
    scrollTabIntoView(activeTabRef.current);
  }, [scrollTabIntoView]);

  /**
   * 切换激活标签前的保存闸：当前编辑器脏就先 flush，**冲突 / 写盘失败时不切走**。
   * 切走会让 TexEditorPane 卸载，而卸载时的兜底保存一旦撞上冲突，那份未保存文本
   * 就再也拿不回来了（验收实测的丢字路径）。flush 成功后由这里统一 setActivePath；
   * 本来干净 / 没有编辑器就直接切。
   */
  const switchTo = useCallback(
    (next: string | null): void => {
      // 切回文件标签 = 单栏回到源码（PDF 标签仍在标签条里，点它再切回来）
      setPdfFocused(false);
      if (next === activePath) return;
      const current = activePath === null ? undefined : editorsRef.current.get(activePath);
      if (current === undefined || !current.isDirty()) {
        setActivePath(next);
        setActivePdfPath(null);
        return;
      }
      void current.flush().then((outcome) => {
        if (outcome === "saved" || outcome === "clean") {
          setActivePath(next);
          setActivePdfPath(null);
          return;
        }
        setEditorNotice(t.editor.resolveConflictBeforeSwitch);
        // 点击已经把被点的标签滚进视口（浏览器对聚焦元素的默认行为）；把可视区
        // 拉回真正的激活标签，否则看起来像已经切过去了。
        // 延到下一帧：浏览器的「聚焦滚动」排在点击处理器之后，当场 scrollTo 会被它盖掉
        window.requestAnimationFrame(() => scrollActiveTabIntoView());
      });
    },
    [activePath, scrollActiveTabIntoView, t],
  );

  // 预览打开时 Esc 关当前激活标签（原型同语义）；没有激活标签回报「没处理」，
  // 让 App 继续把 Esc 用在关面板上。由 App 的全局监听派发过来（见 props.escapeRef）
  const escapeRef = props.escapeRef;
  useEffect(() => {
    escapeRef.current = () => {
      if (activePath === null) return false;
      closeOne(activePath);
      return true;
    };
    return () => {
      escapeRef.current = null;
    };
    // closeOne 闭包跟随本轮渲染的 tabs / activePath，依赖要跟着列全
  }, [escapeRef, tabs, activePath]);

  /** 单击文件行 = 打开 / 激活标签（原型裁决，取代旧的「单击选中、双击才开」）；
   * 双击 / Enter 同一动作（标签复用，幂等）。浮层里点了文件 = 挑选完成：浮层
   * 自动收起——窄侧事实来自 ResizeObserver 的缓存，不在这里量宽度做显示判定 */
  const openFile = (root: FileRoot, path: string): void => {
    // 已经是开着的 PDF 标签：点它 = 看那份 PDF（单栏 / 并排由既有的焦点规则管），
    // 不再为它多开一个同名文件标签（同一个文件不在两处；两个标签都标成选中、
    // 其中一个还是 0×0 的隐形预览——2026-11 引用跳转验收抓到的形态）。
    if (pdfOpen.some((item) => samePath(item, path))) {
      openPdfTab(path);
      return;
    }
    if (path === activePath) {
      // 再点已激活的文件 = 从浮层里挑完了：收起树（2026-10-11 的既有行为，
      // 加切走闸门时一度被 `return` 吞掉——评审 R4）；也是从单栏 PDF 点回源码
      setPdfFocused(false);
      if (narrowRef.current) setTreeOn(false);
      return;
    }
    // 两道闸门：docx 先落盘（组件卸载就丢字），再由 switchTo 处理 .tex 的脏改动。
    // **先建/复用标签再切**：switchTo 只改 activePath，标签本身要在这里进 tabs，
    // 否则行变选中而面板里没有标签（2026-11 集成分支的合并回归）。
    leaveActive(() => {
      setTabs((prev) => openTab(prev, root.path, path));
      switchTo(path);
      if (narrowRef.current) setTreeOn(false);
    });
  };

  /** 新建文档 / 演示文稿：在当前工作区根下建好，文件树重拉，开成标签并直接进编辑 */
  const createDocument = (kind: DocKind): void => {
    const root = docRootFor(tree.roots, props.chat === true);
    if (root === undefined) {
      setActionError(t.doc.newFailed(t.files.rootsFailed));
      return;
    }
    setActionError(null);
    void api.docs
      .create({ sessionId, workspaceId, kind })
      .then((created) => {
        tree.refresh();
        setTabs((prev) => openTab(prev, root.path, created.path));
        setActivePath(created.path);
        setOpenInEdit((prev) => new Set(prev).add(created.path));
        if (narrowRef.current) setTreeOn(false);
      })
      .catch((cause: unknown) => {
        setActionError(t.doc.newFailed(ipcErrorText(cause)));
      });
  };

  /** 单击附图行 = 打开 / 激活附图标签：身份用原图引用（同一张图复用同一个标签），
   * 显示名用合成名；root 传空串——附图预览走 session.attachment，不过 fs:read 白名单 */
  const openSentImage = (ref: string, name: string): void => {
    if (ref === activePath) {
      if (narrowRef.current) setTreeOn(false);
      return;
    }
    leaveActive(() => {
      setTabs((prev) => openTab(prev, "", ref, name));
      switchTo(ref);
      if (narrowRef.current) setTreeOn(false);
    });
  };

  /**
   * 主进程给的路径是 Windows 原生反斜杠，树里拼的标签路径是正斜杠：同一个文件按字符串
   * 比会开出第二个标签（验收实测：从 PDF 双击回源码后出现两个 intro.tex）。按 samePath
   * 复用已开的那个标签，别让同文件活在两处。
   */
  const resolveTabPath = useCallback(
    (path: string): string => tabs.find((tab) => samePath(tab.path, path))?.path ?? path,
    [tabs],
  );

  /** 一次定位失败的提示：每种 reason 都要说出下一步该做什么，不静默 */
  const syncFailureText = useCallback(
    (outcome: LatexSyncFailure): string => {
      switch (outcome.reason) {
        case "no-pdf":
          return t.latex.syncNoPdf;
        case "no-synctex":
          return t.latex.syncNoSynctex;
        case "no-result":
          return t.latex.syncNotFound;
        case "outside-project":
          return t.latex.syncOutside;
        case "not-installed":
          return t.latex.syncNotInstalled;
        case "failed":
          return t.latex.syncFailed(outcome.detail ?? "");
      }
    },
    [t],
  );

  /**
   * 源码 → PDF（编辑器右键「在 PDF 中定位」）。
   * 项目 PDF 已经在屏上时**只闪落点、不换标签**：并排布局里切到 PDF 标签会把左半从
   * 正在看的源码换成主文件——用户刚点的行会从眼前消失。
   */
  const locateInPdf = useCallback(
    (sourcePath: string, line: number): void => {
      const pdfPath = latex.project?.pdf?.path ?? null;
      if (pdfPath === null) {
        setEditorNotice(t.latex.syncNoPdf);
        return;
      }
      const context = readRequestFor(sourcePath);
      const root = context?.root ?? activeTab?.root ?? null;
      if (root === null) return;
      setEditorNotice(null);
      void api.latex
        .synctexForward({
          sessionId,
          workspaceId,
          ...(focusWorkspaceId === null ? {} : { extraWorkspaceId: focusWorkspaceId }),
          root,
          path: sourcePath,
          line,
          column: 1,
        })
        .then((outcome) => {
          if (!outcome.ok) {
            setEditorNotice(syncFailureText(outcome));
            return;
          }
          syncTokenRef.current += 1;
          setPdfSync({ rect: outcome.rect, token: syncTokenRef.current });
          // 左栏就是这份 PDF → 只闪落点；它已经作为标签开着 → 窄窗把 PDF 亮出来
          if (leftIsProjectPdf) return;
          if (pdfOpenPath !== null) {
            setActivePdfPath(pdfPath);
            setPdfFocused(true);
            return;
          }
          openPdfTab(pdfPath);
        })
        .catch((cause: unknown) => {
          setEditorNotice(syncFailureText({ ok: false, reason: "failed", detail: failMessage(cause, t, locale) }));
        });
    },
    [activeTab, focusWorkspaceId, latex.project, leftIsProjectPdf, readRequestFor, pdfOpenPath, openPdfTab, sessionId, syncFailureText, t, locale, workspaceId],
  );

  /**
   * PDF → 源码（PDF 双击 / Ctrl+单击）。目标已经在左半 / 已经是激活标签时只定位不换
   * 标签；否则开它的标签再滚过去（对话为主的布局里，这一步先把 PDF 标签换成源码）。
   */
  const locateSource = useCallback(
    (pdfPath: string, point: { page: number; x: number; y: number }): void => {
      const root = activeTab?.root ?? null;
      if (root === null) return;
      setEditorNotice(null);
      void api.latex
        .synctexReverse({
          sessionId,
          workspaceId,
          ...(focusWorkspaceId === null ? {} : { extraWorkspaceId: focusWorkspaceId }),
          root,
          path: pdfPath,
          page: point.page,
          x: point.x,
          y: point.y,
        })
        .then((outcome) => {
          if (!outcome.ok) {
            setEditorNotice(syncFailureText(outcome));
            return;
          }
          syncTokenRef.current += 1;
          const sourceTab = resolveTabPath(outcome.file);
          setReveal({ path: sourceTab, line: outcome.line, token: syncTokenRef.current });
          const showing = splitLeftPath ?? activeTab?.path ?? null;
          // 单栏在看 PDF 时，反查的目标如果就是待切回的那个文件 → 回到源码那一栏
          if (showing !== null && samePath(showing, outcome.file)) {
            setPdfFocused(false);
            return;
          }
          setTabs((prev) => openTab(prev, root, sourceTab));
          switchTo(sourceTab);
        })
        .catch((cause: unknown) => {
          setEditorNotice(syncFailureText({ ok: false, reason: "failed", detail: failMessage(cause, t, locale) }));
        });
    },
    [activeTab, focusWorkspaceId, resolveTabPath, sessionId, splitLeftPath, switchTo, syncFailureText, t, locale, workspaceId],
  );

  /** 编辑器右键「引用到对话」：选中文字优先，没有选区时是那一行（空行不引） */
  const quoteEditorText = useCallback(
    (path: string, text: string, line: number): void => {
      const body = text.trim();
      if (body === "") return;
      session.addQuote({
        text: body,
        messageId: `tex:${path}:${line}:${Date.now()}`,
        role: "assistant",
        filePath: path,
      });
      document.querySelector<HTMLTextAreaElement>("textarea.composer-input")?.focus();
    },
    [session],
  );

  /**
   * 打开项目里的另一个源码文件（可带行号）。
   *
   * 三个调用方共用这一条：问题抽屉点行、跨文件大纲点条目、编辑器 Ctrl/Cmd+单击
   * `\input{…}`。它走的就是本面板既有的「开标签 + reveal」链路（与 SyncTeX 反查同源），
   * 不新开一条文件打开通道——否则分栏 / 窄屏 / 脏标签这些规矩会各写一份。
   */
  const openSourceAt = useCallback(
    (path: string, line: number | null): void => {
      const root = activeTab?.root ?? latexContext?.root ?? null;
      if (root === null) return;
      setEditorNotice(null);
      const tabPath = resolveTabPath(path);
      if (line !== null) {
        syncTokenRef.current += 1;
        setReveal({ path: tabPath, line, token: syncTokenRef.current });
      }
      setTabs((prev) => openTab(prev, root, tabPath));
      switchTo(tabPath);
      if (narrowRef.current) setTreeOn(false);
    },
    [activeTab, latexContext, narrowRef, resolveTabPath, switchTo],
  );

  /**
   * 点问题行 → 打开那个文件并跳到那一行（与 SyncTeX 反查共用 reveal 通道：滚到中间 +
   * 短暂高亮，用户能看见「跳到哪了」）。没有行号时只打开文件。
   *
   * 路径按项目目录拼（日志给的是相对项目目录的路径），再用 samePath 复用已开的标签
   * ——Windows 上反斜杠 / 正斜杠两种写法不能开出两个标签。
   */
  const jumpToProblem = useCallback(
    (item: ProblemItem): void => {
      if (item.file === null || latex.project === null) return;
      openSourceAt(issueAbsolutePath(latex.project.dir, item.file), item.line);
    },
    [latex.project, openSourceAt],
  );

  /**
   * 「打开编译日志」：把这一次构建的 .log 当作普通文本标签打开（它在产物目录里，
   * 通常不在文件树的可达层）。路径来自主进程（LatexResult.logPath），不是拼出来的。
   */
  const openLatexLog = useCallback(
    (path: string): void => {
      const root = activeTab?.root ?? null;
      if (root === null) return;
      const tabPath = resolveTabPath(path);
      setTabs((prev) => openTab(prev, root, tabPath));
      switchTo(tabPath);
      if (narrowRef.current) setTreeOn(false);
    },
    [activeTab, narrowRef, resolveTabPath, switchTo],
  );

  /** 「打开产物目录」：走 fs:reveal（与文件树的行尾动作同一条通道，不新造 shell 调用） */
  const revealLatexDir = useCallback(
    (dir: string): void => {
      const ctx = latexContext;
      if (ctx === null) return;
      void api.files
        .reveal({
          sessionId: ctx.sessionId,
          workspaceId: ctx.workspaceId,
          ...(ctx.extraWorkspaceId === undefined ? {} : { extraWorkspaceId: ctx.extraWorkspaceId }),
          root: ctx.root,
          dir,
        })
        .catch((cause: unknown) => {
          setEditorNotice(cause instanceof Error ? cause.message : String(cause));
        });
    },
    [latexContext],
  );


  // 引用跳转：怎么处理一条请求由 cite-focus.ts 的纯函数
  // 裁决（含「请求属于别的会话 → 作废」——面板重挂后旧会话的请求不会拿新会话的
  // 根重判、报出无关的 citeOutside，2026-10-18 修），这里只按结论改 state；
  // 已消费的 token 不重放（同一条引用连点两次，每次都是新 token）
  const citeFocus = props.citeFocus ?? null;
  const consumedCiteRef = useRef<number | null>(null);
  const [jump, setJump] = useState<PdfJump | null>(null);
  /** 批注跳页的 token：与引用跳转共用同一个 jump 通道（同一页连点两次也要重放高亮） */
  const annotationJumpToken = useRef(0);
  /**
   * 抽屉里点一条批注 → 滚到那一页并高亮原文。
   * 用与引用跳转同一条通道（合成一条 PdfCitation：start/end 故意给 0，让
   * locateCitation 走 quote 重搜——批注存的页内坐标是归一化的，重编后不可靠）。
   */
  const jumpToAnnotation = useCallback(
    (annotation: PdfAnnotation) => {
      const pdfPath = latex.project?.pdf?.path ?? null;
      if (pdfPath === null) return;
      annotationJumpToken.current += 1;
      setJump({
        citation: {
          id: `annot:${annotation.id}`,
          path: pdfPath,
          page: annotation.page,
          start: 0,
          end: 0,
          text: annotation.quote,
        },
        token: annotationJumpToken.current,
      });
    },
    [latex.project?.pdf?.path],
  );
  /** SyncTeX 正向查找的落点（源码右键「在 PDF 中定位」）：交给显示项目 PDF 的那块 */
  const [pdfSync, setPdfSync] = useState<PdfSyncJump | null>(null);
  /** SyncTeX 反向查找的落点（PDF 双击）：要打开 / 滚到的源码行 */
  const [reveal, setReveal] = useState<{ path: string; line: number; token: number } | null>(null);
  /** 两类跳转共用的单调 token：同一行连查两次也要重放高亮 */
  const syncTokenRef = useRef(0);
  useEffect(() => {
    if (citeFocus === null) return;
    const outcome = decideCiteFocus({
      request: citeFocus,
      consumedToken: consumedCiteRef.current,
      session: sessionId,
      roots: hostRoots,
      rootsLoading: tree.rootsLoading,
    });
    if (outcome.kind === "idle" || outcome.kind === "wait") return;
    consumedCiteRef.current = citeFocus.token;
    if (outcome.kind === "drop") return;
    const path = citeFocus.citation.path;
    if (outcome.kind === "outside") {
      setActionError(t.files.citeOutside(pathTail(path) || path));
      return;
    }
    if (outcome.kind === "missing") {
      setActionError(t.files.citeMissing(pathTail(path) || path));
      return;
    }
    setActionError(null);
    // 跳到的是这个项目产出的 PDF：开它的 **PDF 标签**（右栏），而不是再开一个
    // 与 PDF 标签重复的文件标签——同一个文件不在两处。
    // 但它**已经作为文件标签开着**时就复用那个标签（不再长第二个标签：同一个文件
    // 两边各一份、两个都标成选中，其中一个还是 0×0 的隐形预览）。切换用**标签自己的
    // 路径写法**：activeTab 按字面比路径，引用给的写法可能反斜杠 / 正斜杠不同，拿它去
    // 切会切到一个不存在的键（标签全不选中、右栏空白）。
    const asFileTab = tabs.find((tab) => samePath(tab.path, path));
    if (asFileTab !== undefined) {
      switchTo(asFileTab.path);
      setJump(citeFocus);
      return;
    }
    if (pdfFacts.some((fact) => samePath(fact.path, path))) {
      openPdfTab(path);
      setJump(citeFocus);
      return;
    }
    setTabs((prev) => openTab(prev, outcome.root, path));
    switchTo(path);
    if (narrowRef.current) setTreeOn(false);
    setJump(citeFocus);
  }, [citeFocus, sessionId, hostRoots, tree.rootsLoading, t, pdfFacts, openPdfTab, tabs, switchTo]);

  // 左栏（专注 / 浏览态的文件树）双击打开：与 citeFocus 同一套——找到路径所在的根
  // （额外预览根让专注工作区总在清单里），开它的标签；根清单没回来先等
  const focusFileOpen = props.fileOpen ?? null;
  const consumedOpenRef = useRef<number | null>(null);
  useEffect(() => {
    if (focusFileOpen === null || consumedOpenRef.current === focusFileOpen.token) return;
    const candidates = hostRoots;
    const owner = candidates.find((root) => root.exists && pathWithin(root.path, focusFileOpen.path)) ?? null;
    if (owner === null) {
      if (tree.rootsLoading) return;
      consumedOpenRef.current = focusFileOpen.token;
      setActionError(t.files.treeOpenOutside(pathTail(focusFileOpen.path) || focusFileOpen.path));
      return;
    }
    consumedOpenRef.current = focusFileOpen.token;
    setActionError(null);
    openFile(owner, focusFileOpen.path);
  }, [focusFileOpen, hostRoots, tree.rootsLoading, t]);

  // 切换或新开标签：把激活标签滚进标签栏可视区（纯函数 tabScrollTarget 裁决
  // 目标；已完整可见就不动）。关掉非激活标签时 activePath 不变、tabs.length 变，
  // 重跑一次也只是无事发生
  useEffect(() => {
    scrollActiveTabIntoView();
  }, [activePath, tabs.length, scrollActiveTabIntoView]);

  // PDF 标签长在标签条末尾：溢出时整条被推出视口（1200 宽 + 3 个标签，main.pdf
  // 只剩 14px，要先横滚才点得到）。刚出现的那个优先，其次才是激活的那个——
  // 引用跳转 / 点标签会把本来在视口外的标签设为激活。哪一个由纯函数
  // tabRevealTarget 裁决；这里只负责量尺寸与滚。
  const revealedPdfRef = useRef<readonly string[]>([]);
  useEffect(() => {
    const previous = revealedPdfRef.current;
    revealedPdfRef.current = pdfOpen;
    const target = tabRevealTarget({ active: activePdfPath, open: pdfOpen, previous });
    if (target === null) return;
    const node = [...pdfTabRefs.current].find(([path]) => samePath(path, target))?.[1] ?? null;
    scrollTabIntoView(node);
  }, [pdfOpen, activePdfPath, scrollTabIntoView]);

  /**
   * 挂目录。成功后 reloadWorkspaces——workspaces 引用一变，useFileTree 的 roots
   * 跟着重拉，新根自然出现，不在这里手拉第二份。Home（workspaceId null）同一条路：
   * 主进程把 Home 挂的目录也回在 roots 里，不需要单独的刷新逻辑。
   */
  const attach = (): void => {
    void api.workspace
      .attachDir(workspaceId)
      .then((outcome) => {
        // null = 用户在选目录对话框里取消：什么都不做
        if (outcome === null) return;
        // 主进程回的是原因码 + 事实（目录没了 / 不是文件夹 / 工作区刚被删），句子在这里拼
        if (!outcome.ok) {
          setActionError(failMessage(outcome.failure, t, locale));
          return;
        }
        session.reloadWorkspaces();
      })
      .catch((cause: unknown) => setActionError(failMessage(cause, t, locale)));
  };

  /** 摘目录：直接摘（工作区级、可随时再挂回来），不做二次确认；Home 同样 */
  const detach = (dir: string): void => {
    void api.workspace
      .detachDir(workspaceId, dir)
      .then((outcome) => {
        if (!outcome.ok) {
          setActionError(failMessage(outcome.failure, t, locale));
          return;
        }
        session.reloadWorkspaces();
      })
      .catch((cause: unknown) => setActionError(failMessage(cause, t, locale)));
  };

  /** 「添加文件引用」：条目行与会话根行共用——把这一行的路径附进当前输入框（原位置引用） */
  const referenceItem = (entry: { path: string; name: string; kind: FileEntryKind }): MenuItem => ({
    id: "reference",
    label: t.files.reference,
    icon: "paperclip",
    onSelect: () =>
      session.attachFileRef({
        path: entry.path,
        name: entry.name,
        kind: entry.kind === "directory" ? "dir" : "file",
      }),
  });

  /** 一个分组里的整棵子树（递归渲染已展开的层） */
  const rowsOf = (root: FileRoot, dir: string, depth: number): React.ReactNode => {
    const entries = tree.dirs.get(dir);
    if (entries === undefined) {
      // 只有 workspace 根的第一层加载态给 spinner：它是用户打开面板后第一眼
      // 等的那一条，别的嵌套目录 Loading… 不加——加了到处转，反而没有重点。
      const showSpinner = depth === 0 && root.kind === "workspace";
      return (
        <DimRow key={`pending:${dir}`}>
          {showSpinner && <Icon name="loader-circle" size={12} spin style={{ marginRight: 6 }} />}
          {t.common.loading}
        </DimRow>
      );
    }
    const shown = filterEntries(
      root.kind === "session" && sessionSort === "type"
        ? orderEntriesByType(entries)
        : orderEntries(entries),
      query,
    );
    if (shown.length === 0) return null; // 空目录 / 全被过滤：安静，不出空文件夹
    return shown.map((entry) => {
      const child = `${dir}/${entry.name}`;
      const isDir = entry.kind === "directory";
      const open = tree.expanded.has(child);
      return (
        <Fragment key={entry.name}>
          <TreeRow
            name={entry.name}
            kind={entry.kind}
            depth={depth}
            open={open}
            size={entry.size}
            modifiedAt={entry.modifiedAt}
            onToggle={() => tree.toggle(root.path, child)}
            onReveal={() => tree.reveal(root.path, child)}
            selected={!isDir && activePath === child}
            latexRoot={latexRootPaths.some((rootPath) => samePath(rootPath, child))}
            onOpen={() => openFile(root, child)}
            onReference={() =>
              session.attachFileRef({
                path: child,
                name: entry.name,
                kind: entry.kind === "directory" ? "dir" : "file",
              })
            }
          />
          {isDir && open && rowsOf(root, child, depth + 1)}
        </Fragment>
      );
    });
  };

  const workspaceRoot = tree.roots.find((root) => root.kind === "workspace") ?? null;
  /** 提示行只在第一层已加载后判（加载中闪一下「没有 AGENTS.md」是误报） */
  const workspaceEntries =
    workspaceRoot === null ? undefined : tree.dirs.get(workspaceRoot.path);
  const error = actionError ?? tree.actionError;

  /**
   * 过滤行计数：shown 只数当前实际展开会渲染的行（与上面 rowsOf 同一条规则），
   * loaded 是已加载目录的条目总数——过滤不递归拉取，这个口径写进 title。
   */
  const filtering = query.trim() !== "";
  const shownCount = wholeWorkspace
    ? filterWorkspaceFiles(recent.data?.files ?? [], query).length
    : countVisibleEntries(tree.roots, tree.dirs, tree.expanded, query);
  const loadedCount = wholeWorkspace ? (recent.data?.files.length ?? 0) : countLoadedEntries(tree.dirs);
  const openRecent = (file: WorkspaceFile): void => {
    const kind: FileRootKind = file.place.kind === "workbench" ? "peer" : file.place.kind;
    openFile({ kind, label: rootLabelOf(file.root), path: file.root, exists: true }, file.path);
  };

  const fileOpen = activeTab !== null;
  // data-* 属性是 CSS 显示形态的唯一输入（solo / 隐藏 / 浮层 / 并排全在 container
  // query 里裁决）；「无文件时开关禁用」的不变式也压在这里，不靠组件记得清
  const layoutAttrs = panelLayoutAttrs(fileOpen, treeOn);

  const rootGroup = (root: FileRoot): React.ReactNode => {
    const collapsed = collapsedGroups.has(root.path);
    return (
      <div key={root.path}>
        <RootLabel
          kind={root.kind}
          chat={props.chat === true}
          detail={root.label}
          detailTitle={root.path}
          canReveal={root.exists}
          missing={root.kind === "attached" && !root.exists}
          collapsed={collapsed}
          onToggle={() => setCollapsedGroups((prev) => toggleGroupCollapsed(prev, root.path))}
          onReveal={root.exists ? () => tree.reveal(root.path, root.path) : undefined}
          // Session 组的排序切换（2026-10-11 用户裁决：只要 Session）：图标反映当前
          // 档位，tooltip 说点击后的动作；与 Reveal / Detach 同一套行尾 hover 键
          sort={root.kind === "session" ? { mode: sessionSort } : undefined}
          onSort={
            root.kind === "session"
              ? () => setSessionSort((mode) => (mode === "name" ? "type" : "name"))
              : undefined
          }
          // missing 的 attached 根下面有常驻 Detach（见 MissingAttachedRow）——组头
          // 不再重复一个 hover 才出的 Detach，一个状态只留一个处理入口
          onDetach={root.kind === "attached" && root.exists ? () => detach(root.path) : undefined}
          // 会话根行也接右键：只有「添加文件引用」（把工作台目录整个递给模型）。
          // 工作台还没建（exists=false）时引用一条不存在的路径没有意义，不接
          onContextMenu={
            root.kind === "session" && root.exists
              ? (position) => setMenu({ ...position, root, path: root.path, name: root.label, kind: "directory" })
              : undefined
          }
        />
        {/* 「在 Proma 里找不到规则文件」的痛点落点：工作区没有 AGENTS.md 时给一条
            虚线提示行。点击只 reveal 工作区根（打开文件夹让用户手建）——创建动作
            等写文件 IPC 落地，这一版不碰盘。分组折起时整组内容一并藏起 */}
        {!collapsed && (
          <>
            {root.kind === "workspace" &&
              workspaceEntries !== undefined &&
              !hasAgentsMd(workspaceEntries) && (
                <AgentsMdHint onReveal={() => tree.reveal(root.path, root.path)} />
              )}
            {/* Session · 附件（像一个子文件夹，排在会话组最前，同树里目录先于文件）：本会话已发给过模型的引用清单（方案 A——不动盘、不建链接、
                不新增副本），从转录派生；点文件走现有预览（单击 = 开标签），目录走 reveal，
                不在任何根内的（超限未复制的原位置引用等）只展示不可点 */}
            {root.kind === "session" && (query.trim() === "" || filteredAttachments.length > 0) && (
              <AttachmentSection
                attachments={filteredAttachments}
                facts={attachFacts}
                // 附件副本在不进树的 attachments 根里：拼进来当白名单 root，副本才点得开
                roots={hostRoots}
                onSelectPreview={openFile}
                onOpenImage={openSentImage}
                onReveal={tree.reveal}
                onReference={(ref) => session.attachFileRef(ref)}
              />
            )}
            {!root.exists && root.kind === "session" && (
              <DimRow>{props.chat === true ? t.files.emptyChatFolder : t.files.emptyWorkbench}</DimRow>
            )}
            {!root.exists && root.kind === "attached" && (
              <MissingAttachedRow onDetach={() => detach(root.path)} />
            )}
            {root.exists && rowsOf(root, root.path, 0)}
          </>
        )}
      </div>
    );
  };

  return (
    <RightPanelFrame
      inline={props.paperLayout === true}
      header={
        <>
          {/* 「文件」标题本身就是文件树开关（原型裁决）：树开着时呈点亮态（选中行
              的 mode 淡底配方）；没有打开文件时禁用——那时树就是整个面板。
              2026-10-19 走 PanelTitle 的开关形态，住工具栏右栏胶囊（样式见
              shell/toolbar.css 的 .cap-pt） */}
          <PanelTitle
            icon={FEATURE_ICON.files}
            title={t.files.title}
            tip={t.files.treeToggleTip}
            onClick={() => setTreeOn((value) => !value)}
            ariaExpanded={fileOpen && treeOn}
            disabled={!fileOpen}
            // 没打开文件时开关是禁用的，箭头只会让人以为能点——干脆不画（2026-10-19 用户裁决）
            trailing={
              fileOpen ? (
                <Icon
                  name="chevron-right"
                  size={11}
                  strokeWidth={2.2}
                  className="files-title-chev"
                />
              ) : undefined
            }
          />
          {tabs.length === 0 ? (
            // 没打开文件：树就是整个面板，过滤框住在标题行（方案 B）；打开文件后标题行
            // 让给标签页，过滤框挪到树的顶部（树开着时才在场）
            <PanelFilter
              value={query}
              onChange={setQuery}
              placeholder={t.files.filter}
              ariaLabel={t.files.filterAria}
              count={filterCountText(shownCount, loadedCount, filtering)}
            />
          ) : (
            <>
              <div className="cap-tabs cap-grow" role="tablist" aria-label={t.files.tabsAria} ref={tabsBarRef}>
                {tabs.map((tab) => {
                  const name = tab.name ?? fileTabName(tab.path);
                  const active = tab.path === activePath;
                  const dirty = dirtyPaths.has(tab.path);
                  return (
                    <div
                      key={tab.path}
                      ref={active ? activeTabRef : undefined}
                      role="tab"
                      tabIndex={0}
                      aria-selected={active}
                      className="cap-tab no-drag"
                      title={tab.path}
                      onClick={() => {
                        if (active) setPdfFocused(false);
                        else leaveActive(() => switchTo(tab.path));
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        if (active) setPdfFocused(false);
                        else leaveActive(() => switchTo(tab.path));
                      }}
                    >
                      <FileTypeIcon name={name} size={14} />
                      <span className="files-tab-name">{name}</span>
                      {/* 未保存圆点（原型场景 1 第 3 步）：脏的时候占 ✕ 的位置，鼠标
                          悬停标签时让位给 ✕——同一个槽位两个状态，不额外占宽。
                          ✕ 停在标签内（button 不能套 button，标签本体是 div）：点击
                          只关这一个标签，不要顺带触发标签的激活 */}
                      <span className="files-tab-tail">
                        {dirty && (
                          <span className="files-tab-dirty" title={t.editor.unsaved}>
                            <Icon name="circle-dot" size={12} strokeWidth={2} />
                          </span>
                        )}
                        <button
                          type="button"
                          className={`files-tab-close${dirty ? " is-dirty" : ""}`}
                          title={t.files.closeTab}
                          aria-label={`${t.files.closeTab} ${name}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            closeOne(tab.path);
                          }}
                        >
                          <Icon name="x" size={10} strokeWidth={2.4} />
                        </button>
                      </span>
                    </div>
                  );
                })}
                {/* PDF 标签：项目产物的普通标签（同一个 cap-tabs），**有 PDF 就在**。
                    点它 = 看这份 PDF（容得下并排就右半；窄就单栏占满）；
                    ✕ = 关掉（关掉最后一个第二栏就收，再编译也不自己重开）。
                    编译成功后同一个标签刷新（页数 / 时间跟着变），不重开新标签 */}
                {pdfTabsVisible &&
                  pdfOpen.map((path) => {
                    const fact = pdfFacts.find((item) => samePath(item.path, path));
                    if (fact === undefined) return null;
                    const active = activePdfPath !== null && samePath(activePdfPath, path);
                    const stale = pdfStale(fact.modifiedAt, latex.project?.sourceModifiedAt ?? null);
                    const pages = fact.pages;
                    return (
                      <div
                        key={`pdf:${path}`}
                        ref={(node) => {
                          // 回调式 ref：挂上时记进表（按路径取），卸载时删掉
                          if (node === null) pdfTabRefs.current.delete(path);
                          else pdfTabRefs.current.set(path, node);
                        }}
                        role="tab"
                        tabIndex={0}
                        aria-selected={active}
                        className="cap-tab no-drag"
                        title={`${path}\n${t.latex.pdfTabTip(
                          pages,
                          fact.modifiedAt === null ? "" : t.time.dateTime(fact.modifiedAt),
                        )}`}
                        onClick={() => {
                          // 点 PDF 标签 = 看它：宽到容得下就并排，窄就单栏占满
                          setActivePdfPath(path);
                          setPdfFocused(true);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter") return;
                          event.preventDefault();
                          setActivePdfPath(path);
                          setPdfFocused(true);
                        }}
                      >
                        <Icon
                          name="file-text"
                          size={13}
                          style={{ flex: "0 0 auto", color: "var(--color-text-tertiary)" }}
                        />
                        <span className="files-tab-name">{fact.label}</span>
                        <span className="files-tab-tail">
                          {/* PDF 比源码旧：说在一眼能看到的位置，不假装是最新的 */}
                          {stale && (
                            <span className="files-tab-dirty" title={t.latex.pdfTabStale}>
                              <Icon name="circle-dot" size={12} strokeWidth={2} />
                            </span>
                          )}
                          <button
                            type="button"
                            className="files-tab-close"
                            title={t.files.closeTab}
                            aria-label={`${t.files.closeTab} ${fact.label}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              closePdfTabAt(path);
                            }}
                          >
                            <Icon name="x" size={10} strokeWidth={2.4} />
                          </button>
                        </span>
                      </div>
                    );
                  })}
              </div>
            </>
          )}
        </>
      }
      contentKey="files"
      headerExtra={
        <>
          {/* 面板是快照：agent 写了文件、外部改了盘，点这里重拉根与所有展开目录，
              展开态与滚动位置不动。图标用 folder-sync 而不是 refresh-cw：文件预览头上
              的 refresh-cw 是「重读这一个文件」，同屏时同一个图标不能干两件事。
              在途时换成面板里通用的 loader-circle——转一个文件夹不像在加载 */}
          <PanelIconButton
            title={tree.refreshing ? t.files.refreshing : t.files.refresh}
            onClick={() => {
              tree.refresh();
              if (wholeWorkspace) recent.refresh();
              // 附件的存在性也一并重问——树刷了、附件标着旧状态会更误导
              setAttachStatRound((round) => round + 1);
            }}
            disabled={tree.refreshing}
          >
            <Icon name={tree.refreshing ? "loader-circle" : "folder-sync"} size={16} strokeWidth={1.8} spin={tree.refreshing} />
          </PanelIconButton>
          {docsSlidesOn && (props.chat !== true || docRootFor(tree.roots, true) !== undefined) && (
            <Menu
              items={[
                { id: "doc", label: t.doc.newDoc, icon: FEATURE_ICON.doc, onSelect: () => createDocument("doc") },
                { id: "deck", label: t.doc.newDeck, icon: FEATURE_ICON.slides, onSelect: () => createDocument("slides") },
              ]}
              align="end"
              trigger={({ toggle }) => (
                <PanelIconButton title={t.doc.newTitle} onClick={toggle}>
                  <Icon name="file-plus" size={16} strokeWidth={1.8} />
                </PanelIconButton>
              )}
            />
          )}
          {workspaceControlsShown(props.chat === true) && (
            <PanelIconButton title={t.files.attach} onClick={attach}>
              <Icon name="plus" size={16} strokeWidth={2} />
            </PanelIconButton>
          )}
          {/* 两种布局的切换键（同一个位置：页头最右）：布局 A 只在论文项目里出现
              （布局 B 是为稿件工作台做的）；布局 B 里**总是**在——否则在 B 里打开一个
              非项目文件后再也点不回去（只能靠快捷键退出） */}
          {(latex.project !== null || props.paperLayout === true) &&
            props.onTogglePaperLayout !== undefined && (
            <PanelIconButton
              title={props.paperLayout === true ? t.paper.toChat : t.paper.toPaper}
              onClick={props.onTogglePaperLayout}
            >
              <Icon
                name={props.paperLayout === true ? "panel-right" : "maximize"}
                size={16}
                strokeWidth={1.8}
              />
            </PanelIconButton>
          )}
        </>
      }
    >
      {/* 右键菜单（portal 到 body，位置在指针处）。只有 Session 根分组头接了右键，
          仅一项「添加文件引用」——把工作台目录整个递给模型。条目行不接右键：
          引用走行尾 hover 按钮，其余动作不值得一张菜单（2026-09-27 用户裁决） */}
      <ContextMenu
        position={menu === null ? null : { x: menu.x, y: menu.y }}
        onClose={() => setMenu(null)}
        items={menu === null ? [] : [referenceItem(menu)]}
      />
      {/* 论文工作台：编译条（项目内才在）+ 文件内容 + 问题抽屉。三者同住一个
          纵向 flex，抽屉钉在面板底部；非 LaTeX 文件只多一层无副作用的包裹 */}
      <div className="files-workbench">
        {latexBarVisible && latex.project !== null && (
          <LatexBuildBar
            project={latex.project}
            state={latexState}
            last={latex.last}
            error={latex.error}
            startedAt={latex.startedAt}
            progress={latex.progress}
            cleaning={latex.cleaning}
            cleanable={latex.project.cleanable}
            onCompile={compileWithSave}
            onCancel={latex.cancel}
            onClean={latex.clean}
            onToggleCompileOnSave={latex.setCompileOnSave}
            pdfOpen={pdfOpenPath !== null}
            onTogglePdf={togglePdf}
            onSelectRecipe={latex.selectRecipe}
            onSelectRoot={latex.selectRoot}
            onOpenLog={openLatexLog}
            onRevealDir={revealLatexDir}
          />
        )}
        {/* 「这台机器没有 latexmk」引导卡：项目已识别、探测失败时才出现。
            它不遮不拦——用户仍可以看源码、问 agent，装完点「重新检测」即可 */}
        {latexBarVisible && latex.probe !== null && !latex.probe.ok && (
          <LatexSetupCard
            probe={latex.probe}
            busy={latex.probeBusy}
            invalidPath={latex.locateInvalid}
            onRefresh={latex.refreshProbe}
            onLocate={latex.locateLatexmk}
          />
        )}
        {/* 动作回执（清理辅助文件）：一行、几秒后自己消失。它说的是「刚才那件事成了」，
            不是需要处理的问题——那种走下面的 latex-error */}
        {latex.notice !== null && (
          <p className="latex-toast" role="status">
            <Icon
              name={latex.notice.kind === "cleaned" ? "circle-check" : "octagon-x"}
              size={12}
              style={{
                color:
                  latex.notice.kind === "cleaned" ? "var(--color-success)" : "var(--color-danger)",
              }}
            />
            {latex.notice.kind === "cleaned"
              ? latex.notice.result.removed.length === 0
                ? t.latex.cleanedNothing
                : t.latex.cleaned(latex.notice.result.removed.length)
              : t.latex.cleanFailed(latex.notice.message)}
          </p>
        )}
      {/* body 是 container query 的查询容器（styles.css 裁决 solo / 隐藏 / 浮层 /
          并排四种形态），layout 是它的直接内容层——@container 查不到容器自己，
          两层不能合并。遮罩只在「浮层」形态显示（CSS 管），点击收起树 */}
      <div className="files-panel-body" ref={bodyRef}>
        {/* 点过「在终端安装」之后：提醒装完再编一次（我们不自动重编）。住在面板体里而不是
            编译条里——切到终端面板再回来时标签已重置，编译条根本不显示；这条提示要
            在「用户回到文件面板」这一刻仍然在。 */}
        {props.installNotice === true && (
          <p className="latex-install-notice">
            <Icon name="corner-down-left" size={12} />
            {t.latex.installThenRecompile}
          </p>
        )}
        <div
          className="files-panel-layout"
          data-file={layoutAttrs["data-file"]}
          data-tree={layoutAttrs["data-tree"]}
        >
          <div className="files-panel-tree">
            {scopeAvailable(workspaceId) && workspaceControlsShown(props.chat === true) && (
              <div className="files-scope">
                <Segmented
                  className="files-scope-seg"
                  label={t.files.scope.label}
                  value={wholeWorkspace ? "workspace" : "session"}
                  options={[
                    { value: "session", label: t.files.scope.thisSession },
                    { value: "workspace", label: t.files.scope.wholeWorkspace, title: t.files.scope.wholeWorkspaceTip },
                  ]}
                  onChange={(value: FilesScope) => setScope(value)}
                />
              </div>
            )}
            {/* 过滤行钉在面板头顶部不随树滚动（设计稿的位置）：壳的内容区是一个滚动层，
                这里在内部分「固定过滤行 + 滚动树」两块，不动 RightPanelFrame */}
            {fileOpen ? (
              <div className="files-tree-filter">
                <PanelFilter
                  value={query}
                  onChange={setQuery}
                  placeholder={t.files.filter}
                  ariaLabel={t.files.filterAria}
                  count={filterCountText(shownCount, loadedCount, filtering)}
                />
              </div>
            ) : null}
            {/* 列宽钉死在容器宽度（minmax(0,1fr)）：隐式列默认按内容撑开，一条很长的附加目录
                路径（不换行）会把整列撑到几倍宽，整棵树横向溢出、居中的 Attach 文案与行尾的
                Detach 都被推出视野——省略号只有在列宽受约束时才会出现 */}
            <div className="panel-list" style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
              {error !== null && (
                <div style={{ padding: "var(--space-3)" }}>
                  <PanelLine danger>{error}</PanelLine>
                </div>
              )}
              {!wholeWorkspace && tree.rootsError !== null && (
                <div style={{ padding: "var(--space-3)" }}>
                  <PanelLine danger>{t.files.rootsFailed} {tree.rootsError}</PanelLine>
                </div>
              )}
              {!wholeWorkspace && tree.rootsLoading && tree.roots.length === 0 && sessionId !== null && (
                <div style={{ padding: "var(--space-3)" }}>
                  <PanelLine>{t.common.loading}</PanelLine>
                </div>
              )}
              {wholeWorkspace ? (
                <WorkspaceFileList
                  state={recent}
                  query={query}
                  activePath={activePath}
                  onOpen={openRecent}
                  onOpenSession={(id) => void session.openSession(id)}
                />
              ) : (
                tree.roots.map(rootGroup)
              )}
              {/* 还没有会话（新任务没发首条消息）：Session 分组留在最前，但只给一行灰字——
                  此刻工作台既不该请求也不存在，roots 里的 session 根已被 useFileTree 过滤。
                  组头同样可折叠（2026-10-11 用户裁决：Session 组「没东西的时候也应该可以折叠」，
                  不然那行解释词一直顶着）；折叠键用常量——真实根的键是绝对路径，撞不上 */}
              {!wholeWorkspace && sessionId === null && (
                <div>
                  <RootLabel
                    kind="session"
                    chat={props.chat === true}
                    detail=""
                    detailTitle=""
                    canReveal={false}
                    collapsed={collapsedGroups.has(PLACEHOLDER_SESSION_GROUP)}
                    onToggle={() =>
                      setCollapsedGroups((prev) => toggleGroupCollapsed(prev, PLACEHOLDER_SESSION_GROUP))
                    }
                  />
                  {!collapsedGroups.has(PLACEHOLDER_SESSION_GROUP) && (
                    <DimRow>{props.chat === true ? t.files.noChatFolder : t.files.noWorkbench}</DimRow>
                  )}
                </div>
              )}
            </div>
          </div>
          {/* 浮层形态的遮罩：常驻渲染，显隐由 container query 管（与树同源） */}
          <div className="files-panel-backdrop" aria-hidden="true" onClick={() => setTreeOn(false)} />
          {/* 稿件区：单标签，或并排的两块。左块在两种形态下是**同一个组件位置**
              （只外面多一层 flex 容器），切布局不会把编辑器重挂。
              单栏看 PDF（pdf-solo）时左块只藏不卸——编辑器保住自身状态（未保存字 / 滚动），
              点回文件标签立刻回到原处。
              C9：这一拍要收的标签（focusDrop）整块都不渲染——并排的两块请求的是
              同一个根的白名单，只挡左块等于让右块拿刚失效的根再读一次 */}
          {shownTab !== null && (
            <div
              ref={panesRef}
              className={`files-panel-panes${splitOn ? " split" : ""}${pdfSolo ? " pdf-solo" : ""}`}
            >
              {/* key 必须稳定：中间插了拆分条之后，无 key 的兄弟会按 index 重挂，
                  右块（PDF）会丢掉缩放与滚动位置 */}
              <div
                key="source"
                data-pane="source"
                className="files-panel-pane"
                style={
                  splitOn
                    ? {
                        flex: `0 0 clamp(${PAPER_SOURCE_MIN_WIDTH}px, ${(pdfRatio * 100).toFixed(4)}%, calc(100% - ${PAPER_PDF_MIN_WIDTH}px))`,
                      }
                    : undefined
                }
              >
                <FilePreviewPane
                  key={`left:${leftPath ?? shownTab.path}`}
                  sessionId={sessionId}
                  workspaceId={workspaceId}
                  extraWorkspaceId={focusWorkspaceId}
                  root={shownTab.root}
                  path={leftPath ?? shownTab.path}
                  rootLabel={rootLabelOf(shownTab.root)}
                  // 论文工作台：面包屑一行不画（文件名在标签上、项目状态在编译条上）
                  compactHeader={latexBarVisible}
                  {...(leftPath === shownTab.path && shownTab.name !== undefined
                    ? { sentImage: { name: shownTab.name } }
                    : {})}
                  // 跳转只跟着它那份 PDF：用户在树里换了文件，旧跳转不该落到新文件上；
                  // 并排时的左块若换成了主文件，旧跳转也不属于它
                  jump={jump !== null && leftPath !== null && samePath(jump.citation.path, leftPath) ? jump : null}
                  // 论文工作台：项目里的 PDF 走预览（不受「PDF 引用」实验开关管——
                  // 刚编出来的 PDF 是编译条的直接产物）；编译成功后按 mtime 重载。
                  // 比路径要用 samePath：树里拼的是 `/`，主进程给的是 `\`
                  pdfPreview={leftIsPdf}
                  pdfReloadToken={leftIsPdf ? latex.pdfReloadToken : 0}
                  // SyncTeX：左半显示的就是项目 PDF 时，落点框与双击反查都给它
                  syncJump={leftIsProjectPdf ? pdfSync : null}
                  pdfAnnotations={annotationsApiFor(jumpToAnnotation)}
                  {...(leftIsProjectPdf
                    ? { onLocatePdf: (point: { page: number; x: number; y: number }) => locateSource(leftPath ?? shownTab.path, point) }
                    : {})}
                  editor={{
                    register: registerEditor,
                    onDirtyChange: handleEditorDirty,
                    onOutlineChange: handleOutlineChange,
                    // 标签页头部右上角的大纲键：与 PDF 工具条上的批注键对称
                    outline: {
                      open: outlinePaths.has(leftPath ?? shownTab.path),
                      onToggle: () => editorsRef.current.get(leftPath ?? shownTab.path)?.toggleOutline(),
                    },
                    onSaved: handleEditorSaved,
                    onError: handleEditorError,
                    // agent 与本文件同改一个文件：只读 / 重载 / 按块撤销（按左块路径取）。
                    // 写过的文件用 writePhase 定文案；本轮只要出现 shell / 终端 / MCP，
                    // 打开的文件一律按「可能被写」占位（看不见它写了哪个文件）
                    collab: {
                      hold: collab.writePhase(leftPath ?? shownTab.path) ?? (collab.mayWrite ? "possible" : null),
                      turnActive: session.phase === "turn",
                      hunks: collab.hunks.get(leftPath ?? shownTab.path) ?? EMPTY_HUNKS,
                      onUndone: (ids) => collab.dropHunks(leftPath ?? shownTab.path, ids),
                      sync: syncFor(collab.sync, leftPath ?? shownTab.path, samePath),
                    },
                    // 源码 ↔ PDF（SyncTeX）：右键定位（只对 LaTeX 项目出现）+ 反查回来的落点
                    ...(latex.project === null
                      ? {}
                      : { onForwardSync: (line: number) => locateInPdf(leftPath ?? shownTab.path, line) }),
                    onQuote: (text, line) => quoteEditorText(leftPath ?? shownTab.path, text, line),
                    // 补全候选：项目文献库（IPC 还没回来时缺省，编辑器不重挂）
                    ...(citeLibrary === null ? {} : { cite: citeLibrary.entries }),
                    latexIndex,
                    packageNames: latexPackageNames,
                    nav: latexNav,
                    // 跨文件大纲 / `\input` 跳转：走 openSourceAt（与问题抽屉同一条链路）
                    onOpenSource: openSourceAt,
                    diagnostics: editorDiagnostics,
                    // 状态行并进问题条（问题条只在 latexBarVisible 时渲染，宿主跟着它）
                    ...(latexBarVisible ? { statusHost: problemsStatusHost } : {}),
                    reveal:
                      reveal !== null && samePath(reveal.path, leftPath ?? shownTab.path)
                        ? { line: reveal.line, token: reveal.token }
                        : null,
                  }}
                  // 文档视图（main）：新建即编辑 / 划选引用 / 双链跳转 / 文件被移走时关标签。
                  // 这四条跟着**左块实际显示的那个文件**走（并排时左块未必是激活标签）
                  openInEdit={openInEdit.has(leftPath ?? shownTab.path)}
                  onQuote={session.addQuote}
                  onPdfQuote={(text) => session.addQuote({
                    text,
                    messageId: `pdf:${leftPath ?? shownTab.path}`,
                    role: "assistant",
                    filePath: leftPath ?? shownTab.path,
                  })}
                  onCloseTab={() => closeOne(leftPath ?? shownTab.path)}
                  onOpenTarget={(root, path) => {
                    setTabs((prev) => openTab(prev, root, path));
                    setActivePath(path);
                  }}
                  // .pptx 大纲的页列表宽（拖动落在 settings，与另三条拆分同一个通道）
                  pptxPagesWidth={props.settings.pptxPagesWidth}
                  onPptxPagesWidth={(width) => props.onSettingsChange({ pptxPagesWidth: width })}
                />
              </div>
              {/* 源码 ↔ PDF 的拆分条：只在真的并排时渲染（pdf-solo 下没有两块可分） */}
              {splitOn && (
                <SplitHandle
                  orientation="vertical"
                  label={t.paper.sourcePdfHandle}
                  onDragStart={() => {
                    pdfDragFrom.current = measurePanes();
                  }}
                  onDrag={(delta) => {
                    const from = pdfDragFrom.current;
                    if (from === null) return;
                    applyPdfRatio(from.left + delta, from.pane, false);
                  }}
                  onDragEnd={(delta) => {
                    const from = pdfDragFrom.current;
                    pdfDragFrom.current = null;
                    if (from === null) return;
                    applyPdfRatio(from.left + delta, from.pane, true);
                  }}
                  onStep={(delta) => {
                    const now = measurePanes();
                    applyPdfRatio(now.left + delta, now.pane, true);
                  }}
                  onEdge={(edge) => {
                    const now = measurePanes();
                    applyPdfRatio(
                      edge === "min" ? PAPER_SOURCE_MIN_WIDTH : now.pane - PAPER_PDF_MIN_WIDTH,
                      now.pane,
                      true,
                    );
                  }}
                  onReset={() => {
                    const now = measurePanes();
                    applyPdfRatio(now.pane * PAPER_PDF_RATIO.default, now.pane, true);
                  }}
                />
              )}
              {pdfSidePath !== null && (
                <div key="pdf" data-pane="pdf" className="files-panel-pane">
                  {/* 右块：开着的那个 PDF 标签（多产物时是 activePdfPath 那一份）。
                      宽到容得下并排时是右半（split），窄窗时是整块（pdf-solo）。
                      编译成功后按 pdfReloadToken 重载——同一块面板刷新，不重开标签 */}
                  <FilePreviewPane
                    key={`pdf:${pdfSidePath}`}
                    sessionId={sessionId}
                    workspaceId={workspaceId}
                    extraWorkspaceId={focusWorkspaceId}
                    root={shownTab.root}
                    path={pdfSidePath}
                    rootLabel={rootLabelOf(shownTab.root)}
                    compactHeader={latexBarVisible}
                    pdfPreview
                    onPdfQuote={(text) => session.addQuote({
                      text,
                      messageId: `pdf:${pdfSidePath}`,
                      role: "assistant",
                      filePath: pdfSidePath,
                    })}
                    pdfReloadToken={latex.pdfReloadToken}
                    syncJump={pdfSync}
                    pdfAnnotations={annotationsApiFor(jumpToAnnotation)}
                    // 引用跳转只落到它那份 PDF 上（同一条引用连点也重放）
                    jump={jump !== null && samePath(jump.citation.path, pdfSidePath) ? jump : null}
                    onLocatePdf={(point: { page: number; x: number; y: number }) => locateSource(pdfSidePath, point)}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
        {latexBarVisible && (
          <LatexProblems
            groups={latexGroups}
            lintIssues={lintIssues}
            open={problemsOpen}
            onToggle={() => {
              // 拉开时重读一遍：写盘的另一方（agent / 另一扇窗）没有事件通知这一侧
              if (!problemsOpen) reloadAnnotations();
              setProblemsOpen((open) => !open);
            }}
            onHandToAgent={handProblemToAgent}
            onJump={jumpToProblem}
            height={props.settings.latexProblemsHeight ?? null}
            onHeightCommit={(height) => props.onSettingsChange({ latexProblemsHeight: height })}
            statusHostRef={setProblemsStatusHost}
            statusHidden={pdfSolo}
            {...(citeLibrary === null ? {} : { verify: { ...verifyState, onRun: runVerify } })}
            {...(citeUnused === null ? {} : { unused: citeUnused })}
            resolved={resolvedPackages}
            {...(props.onRunInTerminal === undefined ? {} : { onInstall: installPackage })}
          />
        )}
        {latex.error !== null && <p className="latex-error">{latex.error}</p>}
        {editorNotice !== null && <p className="latex-error">{editorNotice}</p>}
      </div>
    </RightPanelFrame>
  );
}

/**
 * 行尾悬停动作键的几何（树行 / 附件行共用）：22px 方块，在 32px 行（--list-item-compact）里上下各 5；
 * 最外一颗的右缘钉在行右内边距（= .file-row 的 padding-right，var(--space-2)）——
 * 血线规则的悬停组合：静止态尾部也钉在同一条线上，悬停时它让位、动作键补位。
 */
const ROW_ACT_SIZE = 22;
const ROW_ACT_TOP = 5;
const ROW_ACT_RIGHT = 8;

/**
 * 根分组头：右栏统一的 PanelGroupHead（小号半粗无衬线 + 浅灰补充，整行可折，组间只靠
 * 留白）。补充一律是根的显示名（会话标题 / 工作区名 / 附加目录末段），完整绝对路径
 * 在 title——原先在这里铺等宽绝对路径，窄栏里只剩 `/Users/guanhongli/Or…`。
 * 三组同样可折，包括还没有会话的 Session 占位组（2026-10-11 用户裁决）；
 * onToggle / collapsed 成对出现，占位组的折叠键用常量 PLACEHOLDER_SESSION_GROUP。
 * 行尾的排序 / Reveal / Detach 是悬停才出现的安静键（平时不占位）。
 */
function RootLabel(props: {
  kind: FileRootKind;
  chat?: boolean;
  detail: string;
  detailTitle: string;
  canReveal: boolean;
  /** 挂了但盘上找不到了：补充文字用 warning 色——颜色不是唯一信号，DimRow 那行的文字还在 */
  missing?: boolean;
  /** 该组当前是否折起；所有组头都可折（含 Session 占位组） */
  collapsed: boolean;
  onToggle: () => void;
  onReveal?: () => void;
  onDetach?: () => void;
  /** 排序切换（只 Session 组接）：当前档位；图标反映当前档、tooltip 说切换动作 */
  sort?: { mode: "name" | "type" };
  onSort?: () => void;
  /** 右键（目前只有 Session 根接）：与条目行同一份 ContextMenu 机制 */
  onContextMenu?: (position: { x: number; y: number }) => void;
}) {
  const t = useT();
  const actions: React.ReactNode[] = [];
  if (props.sort !== undefined && props.onSort !== undefined) {
    actions.push(
      <LabelAction
        key="sort"
        title={props.sort.mode === "name" ? t.files.sortByType : t.files.sortByName}
        onClick={props.onSort}
        icon={props.sort.mode === "name" ? "arrow-down-a-z" : "arrow-down-wide-narrow"}
      />,
    );
  }
  if (props.canReveal && props.onReveal !== undefined) {
    actions.push(
      <LabelAction key="reveal" title={t.files.revealInFileManager} onClick={props.onReveal} icon="folder-open" />,
    );
  }
  if (props.onDetach !== undefined) {
    actions.push(<LabelAction key="detach" title={t.files.detachTip} onClick={props.onDetach} icon="unlink" />);
  }
  return (
    <PanelGroupHead
      label={props.kind === "session" ? (props.chat === true ? t.files.chatFolder : t.files.session) : props.kind === "workspace" ? t.files.workspace : t.files.attached}
      detail={props.detail}
      detailTitle={props.detailTitle}
      detailWarn={props.missing === true}
      collapsed={props.collapsed}
      onToggle={props.onToggle}
      onContextMenu={
        props.onContextMenu === undefined
          ? undefined
          : (event) => {
              event.preventDefault();
              props.onContextMenu?.({ x: event.clientX, y: event.clientY });
            }
      }
      trailing={actions.length > 0 ? actions : undefined}
    />
  );
}

/** 组头行尾的 22px 安静键（悬停组头才出现，显隐在 .panel-group-acts） */
function LabelAction(props: { title: string; onClick: () => void; icon: IconName }) {
  return (
    <IconButton label={props.title} size={22} onClick={props.onClick}>
      <Icon name={props.icon} size={13} />
    </IconButton>
  );
}

/**
 * 30px 树行：chevron + 类型图标 + 名字 +（hover 时的 size · mtime，仅文件行）+
 * （AGENTS.md 的 `rules` 尾注）。目录行点击展开收起；文件行单击即打开 / 激活标签
 * （`aria-selected` + CSS 高亮，双击 / Enter 同一动作），不再单击 reveal——
 * Reveal 按钮是兄弟节点浮在行上（button 不能套 button），两个都 Tab 可达。
 */
function TreeRow(props: {
  name: string;
  kind: FileEntryKind;
  depth: number;
  open: boolean;
  /** 字节数；只有文件行带（目录 / symlink 不带），hover 行尾的 size 就靠它判定要不要出 */
  size?: number;
  modifiedAt: number;
  onToggle: () => void;
  onReveal: () => void;
  /** 非目录行的选中态；目录行恒为 false，不参与选中（目录照旧单击展开收起） */
  selected: boolean;
  /** 这一行是 LaTeX 项目的可编译 root（main.tex / appendix.tex）——行尾多一个「主文件」尾注 */
  latexRoot?: boolean;
  /** 单击 / 双击 / Enter 非目录行：打开（或激活）这个文件的标签 */
  onOpen: () => void;
  /** 行尾 hover 的「添加文件引用」——引用是高频动作，升到与 Reveal 并排的一键入口 */
  onReference: () => void;
}) {
  const t = useT();
  const isDir = props.kind === "directory";
  const isSymlink = props.kind === "symlink";
  // dotfile：照列，但排在同层最后（orderEntries）且名字退灰——见 tree-view 的注释
  const dotted = props.name.startsWith(".");
  const isRules = props.name === "AGENTS.md";
  const iconName = fileIcon(props.name, props.kind, props.open);
  // 彩色文件图标（FileTypeIcon，2026-11-22）；名字文字仍正墨
  const hasMeta = props.size !== undefined;
  const isLatexRoot = props.latexRoot === true;
  // hover 行尾把 size·mtime 缩成 `48 KB · 12m`，省略的完整信息（名字、完整时间戳）
  // 放回 title 里；symlink 没有 size，但契约里连目标路径都没有，title 只能如实说
  // 「这是一条符号链接」，不假装知道更多
  const baseTitle = isSymlink
    ? t.files.symlink
    : hasMeta
      ? `${props.name} · ${props.size !== undefined ? `${formatSize(props.size)} · ` : ""}${t.time.dateTime(props.modifiedAt)}`
      : undefined;
  const title = !isLatexRoot ? baseTitle : baseTitle === undefined ? t.files.latexRootTip : `${baseTitle} · ${t.files.latexRootTip}`;
  return (
    <div className="file-hover-host" style={{ position: "relative" }}>
      <button
        type="button"
        className="file-row"
        aria-expanded={isDir ? props.open : undefined}
        aria-selected={isDir ? undefined : props.selected}
        title={title}
        onClick={isDir ? props.onToggle : props.onOpen}
        onDoubleClick={isDir ? undefined : props.onOpen}
        onKeyDown={
          isDir
            ? undefined
            : (event) => {
                if (event.key !== "Enter") return;
                // button 的 Enter 默认会再触发一次合成 click（= onOpen）——
                // preventDefault 掐掉那次合成 click，标签只由这里打开一次
                event.preventDefault();
                props.onOpen();
              }
        }
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          width: "100%",
          height: "var(--list-item-compact)",
          paddingLeft: `calc(var(--space-2) + ${props.depth} * 16px)`,
          // 右内边距在 .file-row 的 CSS 里（= 行右血线）
          border: 0,
          font: "inherit",
          fontSize: "var(--font-size-base)",
          textAlign: "left",
          cursor: "pointer",
          color: "var(--color-text-primary)",
        }}
      >
        {isDir ? (
          <Icon
            name={props.open ? "chevron-down" : "chevron-right"}
            size={12}
            style={{ color: "var(--color-text-tertiary)", flex: "0 0 auto" }}
          />
        ) : (
          <span style={{ width: 12, flex: "0 0 auto" }} />
        )}
        {isSymlink ? (
          // symlink：契约里没有目标路径、也不知道目标是文件还是目录——中性 file
          // 图标 + 右下角 8px arrow-up-right 角标（真身路径需要 FileEntry 加
          // target 字段，另开 shared PR，这里点到为止）
          <span className="file-icon-badge-wrap">
            <Icon name={iconName} size={14} style={{ color: "var(--color-text-tertiary)" }} />
            <Icon
              name="arrow-up-right"
              size={8}
              strokeWidth={2.6}
              className="file-symlink-badge"
              style={{ color: "var(--color-text-tertiary)" }}
            />
          </span>
        ) : (
          <FileTypeIcon name={props.name} kind={props.kind} open={props.open} size={16} />
        )}
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: dotted ? "var(--color-text-tertiary)" : "var(--color-text-primary)",
          }}
        >
          {props.name}
        </span>
        {/* 行尾静止信息（size，AGENTS.md 再带一个 rules 尾注）：钉在行右血线上
            （.row-trailing），悬停时让位给绝对定位的引用 / Reveal 键（右栏统一） */}
        {(props.size !== undefined || isRules || isLatexRoot) && (
          <span className="row-trailing file-row-meta">
            {isLatexRoot && <span>{t.files.latexRoot}</span>}
            {isRules && <span>{t.files.rules}</span>}
            {props.size !== undefined && <span>{formatSize(props.size)}</span>}
          </span>
        )}
      </button>
      {/* 引用（高频动作）与 Reveal 并排：同一套 hover 浮现语言，形态收进
          shell/RowHoverAction（Skills 行 / MCP 卡的「选用」键其后的两个消费者）。
          外侧 folder-open = 在文件管理器中显示；内侧 paperclip = 添加文件引用。
          图形与动作必须成对（2026-09-26 教训：只换图形不换动作，按钮就说谎了） */}
      <RowHoverAction
        icon="folder-open"
        title={t.files.revealInFileManager}
        onClick={props.onReveal}
        right={ROW_ACT_RIGHT}
        top={ROW_ACT_TOP}
        size={ROW_ACT_SIZE}
        iconSize={13}
        className="file-hover-act file-row-act"
      />
      <RowHoverAction
        icon="paperclip"
        title={t.files.reference}
        onClick={props.onReference}
        right={ROW_ACT_RIGHT + ROW_ACT_SIZE + 2}
        top={ROW_ACT_TOP}
        size={ROW_ACT_SIZE}
        iconSize={13}
        className="file-hover-act file-row-act"
      />
    </div>
  );
}

/** 附件列表吃同一条过滤词（按显示名：文件引用的末段 / 附图的合成名，与树同大小写口径） */
function filterAttachments(attachments: readonly SentAttachment[], query: string): SentAttachment[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...attachments];
  return attachments.filter((item) => attachmentName(item).toLowerCase().includes(q));
}

/**
 * Session 分组下的「附件」小节：标题行 + 已发送清单（文件引用与附图，或空态一句）。
 * 文件引用的存在性由 facts 提供（fs:stat-kind 现问）；还没回来时按未知显示（不标不在）。
 */
function AttachmentSection(props: {
  attachments: readonly SentAttachment[];
  facts: ReadonlyMap<string, FsEntryFact>;
  roots: readonly FileRoot[];
  onSelectPreview: (root: FileRoot, path: string) => void;
  onOpenImage: (ref: string, name: string) => void;
  onReveal: (root: string, dir: string) => void;
  onReference: (ref: { path: string; name: string; kind: "file" | "dir" }) => void;
}) {
  const t = useT();
  // 附件是 Session 里的一个「虚拟子文件夹」（2026-10-11 用户验收：要能折叠、与树对齐）：
  // 头部就是一条深度 0 的目录行（chevron + 文件夹图标 + 名字 + 计数），条目是深度 1 的
  // 文件行——与树里目录及其子项同一几何
  const [open, setOpen] = useState(true);
  return (
    <section aria-label={t.files.attachments}>
      <button
        type="button"
        className="file-row"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          width: "100%",
          height: "var(--list-item-compact)",
          paddingLeft: "var(--space-2)",
          border: 0,
          font: "inherit",
          fontSize: "var(--font-size-base)",
          textAlign: "left",
          cursor: "pointer",
          color: "var(--color-text-primary)",
        }}
      >
        <Icon
          name={open ? "chevron-down" : "chevron-right"}
          size={12}
          style={{ color: "var(--color-text-tertiary)", flex: "0 0 auto" }}
        />
        <Icon name={open ? "folder-open" : "folder"} size={14} style={{ color: "var(--color-text-tertiary)", flex: "0 0 auto" }} />
        <span style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {t.files.attachments}
        </span>
        <span className="row-trailing file-row-meta">{props.attachments.length}</span>
      </button>
      {open &&
        (props.attachments.length === 0 ? (
          <DimRow indent={1}>{t.files.attachmentsEmpty}</DimRow>
        ) : (
          props.attachments.map((item) =>
            item.kind === "image" ? (
              <ImageAttachmentRow key={item.ref} attachment={item} onOpen={props.onOpenImage} />
            ) : (
              <AttachmentRow
                key={item.path}
                path={item.path}
                declaredKind={item.fileKind}
                fact={props.facts.get(item.path)}
                roots={props.roots}
                onSelectPreview={props.onSelectPreview}
                onReveal={props.onReveal}
                onReference={props.onReference}
              />
            ),
          )
        ))}
    </section>
  );
}

/**
 * 一张已发送附图：图标吃 fileIcon（png → image 形状），名字是合成名，title 挂
 * 原图引用。点击走 session.attachment 的附图预览（标签身份 = 引用）。
 * **没有**行尾的 Reveal / 「添加文件引用」：原图只有相对引用、拿不到绝对路径，
 * 做出来就是假按钮（2026-10-11 裁决不给）；等有路径的通道再补。
 */
function ImageAttachmentRow(props: {
  attachment: Extract<SentAttachment, { kind: "image" }>;
  onOpen: (ref: string, name: string) => void;
}) {
  const name = props.attachment.name;
  return (
    <button
      type="button"
      className="file-row"
      title={props.attachment.ref}
      onClick={() => props.onOpen(props.attachment.ref, name)}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        width: "100%",
        height: "var(--list-item-compact)",
        paddingLeft: `calc(var(--space-2) + 1 * 16px)`,
        border: 0,
        font: "inherit",
        fontSize: "var(--font-size-base)",
        textAlign: "left",
        cursor: "pointer",
        color: "var(--color-text-primary)",
      }}
    >
      <span style={{ width: 12, flex: "0 0 auto" }} />
      <FileTypeIcon name={name} size={16} />
      <DirMarkName name={name} dir={false} wrapStyle={{ flex: "1 1 auto" }} />
    </button>
  );
}

/**
 * 一条已发送附件：图标吃 fileIcon（类型以盘上事实优先，转录里的 kind 兑底），
 * 名字是路径末段，title 挂模型实际拿到的那条完整路径。不在盘上的如实标出、
 * 不报错也不可点；文件点击走现有预览、目录点击 reveal——都要求落在某个在盘的
 * 根之内（副本在不进树的 attachments 根、workspace 引用在工作区根；超限未复制的
 * 原位置引用可能在根外，只展示）。行尾 hover 的「添加文件引用」把这条再引回输入框。
 */
function AttachmentRow(props: {
  path: string;
  declaredKind: "file" | "dir";
  fact: FsEntryFact | undefined;
  roots: readonly FileRoot[];
  onSelectPreview: (root: FileRoot, path: string) => void;
  onReveal: (root: string, dir: string) => void;
  onReference: (ref: { path: string; name: string; kind: "file" | "dir" }) => void;
}) {
  const t = useT();
  const name = pathTail(props.path) || props.path;
  // 类型以盘上事实优先；stat 还没回来（fact 未定义）时用转录里记的 kind 兑底
  const statKind = props.fact?.kind;
  const kind: FileEntryKind =
    statKind === "dir" || (statKind === undefined && props.declaredKind === "dir")
      ? "directory"
      : "file";
  const missing = props.fact !== undefined && props.fact.kind === null;
  const owner = props.roots.find((root) => root.exists && pathWithin(root.path, props.path)) ?? null;
  const clickable = !missing && owner !== null;
  return (
    <div className="file-hover-host" style={{ position: "relative" }}>
      <button
        type="button"
        className="file-row"
        title={props.path}
        disabled={!clickable}
        onClick={
          clickable && owner !== null && kind !== "directory"
            ? () => props.onSelectPreview(owner, props.path)
            : clickable && owner !== null
              ? () => props.onReveal(owner.path, props.path)
              : undefined
        }
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          width: "100%",
          height: "var(--list-item-compact)",
          paddingLeft: `calc(var(--space-2) + 1 * 16px)`,
          // 尾部（size / 已不在）是静止态元素：右缘钉在 .file-row 的右内边距（右血线，
          // 验收 M）；悬停动作键绝对定位盖上、尾部让位（styles.css）
          border: 0,
          font: "inherit",
          fontSize: "var(--font-size-base)",
          textAlign: "left",
          cursor: clickable ? "pointer" : "default",
          color: "var(--color-text-primary)",
        }}
      >
        <span style={{ width: 12, flex: "0 0 auto" }} />
        <FileTypeIcon name={name} kind={kind} size={16} />
        {/* 名字 + 目录尾 `/`：共用组件 DirMarkName（胶囊 / 面板行 / 气泡三处同一段
            结构；2026-10 验收 I+K：斜杠紧跟名字，不再挂到行的另一头） */}
        <DirMarkName name={name} dir={kind === "directory"} wrapStyle={{ flex: "1 1 auto" }} />
        {/* 尾部（size / 已不在）：静止态钉在右血线上（.row-trailing，验收 M），
            悬停时让位给绝对定位的引用 / Reveal 动作键 */}
        <span className="row-trailing attachment-row-tail">
          {missing ? (
            <span className="attachment-missing-mark" title={t.files.attachmentMissing}>
              <Icon name="triangle-alert" size={11} strokeWidth={2} />
              {t.files.attachmentMissingShort}
            </span>
          ) : (
            props.fact?.size != null &&
            props.fact.kind === "file" && <span>{formatSize(props.fact.size)}</span>
          )}
        </span>
      </button>
      {clickable && owner !== null && (
        <RowHoverAction
          icon="folder-open"
          title={t.files.revealInFileManager}
          onClick={() => props.onReveal(owner.path, props.path)}
          right={ROW_ACT_RIGHT}
          top={ROW_ACT_TOP}
          size={ROW_ACT_SIZE}
          iconSize={13}
          className="file-hover-act file-row-act"
        />
      )}
      <RowHoverAction
        icon="paperclip"
        title={t.files.reference}
        onClick={() => props.onReference({ path: props.path, name, kind: kind === "directory" ? "dir" : "file" })}
        right={clickable ? ROW_ACT_RIGHT + ROW_ACT_SIZE + 2 : ROW_ACT_RIGHT}
        top={ROW_ACT_TOP}
        size={ROW_ACT_SIZE}
        iconSize={13}
        className="file-hover-act file-row-act"
      />
    </div>
  );
}

/** 灰字占位行（工作台为空 / 目录没了 / 还没有会话 / 加载中）——只占一行，不出空文件夹。
 *  ellipsis 包在内层 span 上：外层是 flex（spinner 行里有图标），flex 容器自己的
 * text-overflow 不作用于匿名子项，省略号根本不出来（树并排窄列实测被硬切） */
function DimRow(props: { children: React.ReactNode; title?: string; indent?: number }) {
  return (
    <p
      title={props.title}
      style={{
        margin: 0,
        height: "var(--list-item-compact)",
        display: "flex",
        alignItems: "center",
        padding: "0 var(--space-2)",
        // indent：挂在某一层目录下时与该层文件名对齐（chevron 12 + 图标 14 + 两个 gap）
        paddingLeft: `calc(var(--space-2) + ${(props.indent ?? 0) * 16}px + ${props.indent ? 32 : 0}px)`,
        fontSize: "var(--font-size-sm)",
        color: "var(--color-text-tertiary)",
      }}
    >
      <span
        style={{
          display: "block",
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {props.children}
      </span>
    </p>
  );
}

/**
 * missing attached 根那一行：DimRow 文字 + 常驻 Detach 按钮同一行。与别处 hover
 * 才浮现的 Detach 不同——这个状态需要用户处理，入口常驻现场（同 Skills 列表
 * missing 行的原则）。颜色（组头路径的 warning）不是唯一信号，这里的文字照旧。
 */
function MissingAttachedRow(props: { onDetach: () => void }) {
  const t = useT();
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, paddingRight: "var(--space-2)" }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <DimRow title={t.files.missingTip}>{t.files.missing}</DimRow>
      </div>
      <button
        type="button"
        className="file-detach-btn"
        title={t.files.detachTip}
        onClick={props.onDetach}
      >
        <Icon name="unlink" size={10} />
        {t.files.detach}
      </button>
    </div>
  );
}

/**
 * 工作区没有 AGENTS.md 时的一行提示（右栏统一：不再是虚线卡，是一行浅灰可点行）：点击 reveal 工作区根（打开文件夹手建）。
 * 创建动作等写文件 IPC 落地，这一版不替用户碰盘。
 */
function AgentsMdHint(props: { onReveal: () => void }) {
  const t = useT();
  return (
    <button type="button" className="file-hint-row" title={t.files.createAgentsMdTip} onClick={props.onReveal}>
      <Icon name="book" size={13} style={{ flex: "0 0 auto" }} />
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {t.files.createAgentsMd}
      </span>
    </button>
  );
}
