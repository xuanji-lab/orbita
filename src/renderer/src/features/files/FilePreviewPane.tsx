import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Icon } from "../../shell/Icon";
import { FileTypeIcon } from "../../shell/FileTypeIcon";
import { Chip } from "../../shell/Chip";
import { PanelButton, PanelIconButton, PanelLine } from "../../shell/RightPanel";
import { api } from "../../api";
import { useFeature } from "../../feature-switches.ts";
import { MarkdownBlock } from "../chat/MarkdownBlock";
import { highlightBlock, highlighterReady, langFromPath } from "../chat/highlight";
import { formatAge, formatSize } from "./tree-view";
import { crumbSegmentsFromRoot, fileTabName } from "./panel-layout.ts";
import { isEditableLatexFile } from "./editor-state.ts";
import { TexEditorPane, type EditorCollabView, type TexEditorHandle } from "./TexEditorPane.tsx";
import { largeTextNotice, textPreviewMode, textRenderKind, truncatedNotice } from "./preview-view";
import { WindowedText } from "./WindowedText";
import { RangeTextPreview } from "./RangeTextPreview";
import { EmptyPreview, OpenExitButton, PreviewExitContext, PreviewNotice } from "./PreviewChrome";
import { DOC_MAX_BYTES } from "@shared/doc";
import {
  EDITOR_WRITE_LIMIT,
  isPdfFile,
  isWebPageFile,
  mediaKindOf,
  type FileListRequest,
  type FilePreview,
} from "@shared/files";
import { isDocxFile } from "@shared/docx";
import { isLegacyXlsFile, isXlsxFile } from "@shared/xlsx";
import { isLegacyPptFile, isPptxFile } from "@shared/pptx";
import type { PromptImage } from "@shared/prompt-images";
import type { CiteEntry } from "@shared/cite";
import type { LatexIssue, LatexNav, LatexProjectIndex, PdfAnnotation } from "@shared/latex";
import { XlsxView } from "../xlsx/XlsxView";
import { PptxView } from "../pptx/PptxView";
import type { TextQuote } from "@shared/quote";
import { DocxView } from "../docx/DocxView";
import { flushDocxForLeave } from "../docx/docx-flush.ts";
import { MediaView } from "./MediaView";
import { DocEditPane } from "../doc-panel/DocEditPane";
import { watchDocMeta } from "./doc-meta-refresh.ts";
import { PdfView, type PdfJump, type PdfSyncJump } from "./PdfView";
import { useLocale, useT } from "../../locale.ts";
import { failMessage } from "../../fail-message.ts";

/** 用文档视图（阅读 / 编辑 / 源码）打开的文件：md / markdown / txt；.slides.json 由 DocEditPane 路由到演示文稿编辑器 */
const DOC_FILE = /\.(?:md|markdown|txt|slides\.json)$/i;

/**
 * 文件预览面板（标签页模型的标签体：激活哪个标签就渲染哪个文件，见 FilesPanel）。
 * 头按原型简化成**面包屑**——路径分段 + size·mtime，没有返回 / 关闭按钮：标签页
 * 模型下关闭由标签 ✕ 与 Esc 承担（FilesPanel 的 escapeRef 契约不变）。头部动作
 * 只留三个：网页文件进内置浏览器（2026-09-29 裁决，没有第二个入口）、复制路径、
 * 重读文件；「用默认应用打开」与「在文件管理器中显示」各有别的落点（空态按钮 /
 * 树行 hover），头部不再重复。体：按 FilePreview 的 kind 与文件名判的排版走
 * markdown 渲染 / 代码高亮 / 等宽原文 / 图片 / 空态。
 *
 * 契约里「怎么排版」不归 shared 管（`shared/files.ts` 顶注释），全部判定逻辑在
 * 这里与 preview-view.ts；这个组件本身不做白名单校验——白名单在主进程，
 * `api.files.read` 传什么 root/dir 都由主进程再核一遍。
 */
export function FilePreviewPane(props: {
  sessionId: string | null;
  workspaceId: string | null;
  /** 专注 / 浏览态的额外预览根（FilesPanel 递进来，read / open 全带上） */
  extraWorkspaceId?: string | null;
  root: string;
  /** 文件绝对路径（标签的 path，同 fs:list 的 dir 语义）；附图模式下是原图引用 */
  path: string;
  /** 发送附图模式：path 是原图引用，读走 session.attachment（不过 fs:read 白名单），
   * root 不再有意义（标签存的是空串）；name 是合成显示名（image-1.png） */
  sentImage?: { name: string };
  /** 所在根的显示名（面包屑第一段：workspace / attached 的名字、session 的标题） */
  rootLabel: string;
  /**
   * 论文工作台的垂直空间：面包屑那一整行不画（文件名在标签上、完整路径在标签的悬停提示里，
   * 项目与产物状态在编译条上）。剩下的几颗动作键：PDF 并进 PDF 工具条，其余浮在这一栏右上角。
   */
  compactHeader?: boolean;
  /** PDF 引用跳转（点了正文里的引用编号）：滚到原文处并高亮。非 PDF / 没有跳转时 null */
  jump?: PdfJump | null;
  /**
   * 强制走 PDF 预览（论文工作台）：项目里刚编出来的 PDF 是编译条的直接产物，
   * 不受「PDF 引用」实验开关管。开关管理的只是引用编号，不是「能不能看 PDF」。
   */
  pdfPreview?: boolean;
  /** 外部要求重载 PDF（编译成功后自增）：按 mtime 重读，失败时不增、保留旧 PDF */
  pdfReloadToken?: number;
  /** SyncTeX 正向查找的落点（源码右键「在 PDF 中定位」）；只在项目 PDF 上生效 */
  syncJump?: PdfSyncJump | null;
  /** PDF 双击 / Ctrl+单击 → 外层反查源码。缺席 = 这份 PDF 不接反查 */
  onLocatePdf?: (point: { page: number; x: number; y: number }) => void;
  /**
   * 批注：浮条写入 + 右侧竖栏的列表（住 PdfView 内部，工具条按键开合）。
   * 缺席 = 这份 PDF 不接批注。
   */
  pdfAnnotations?: {
    items: readonly PdfAnnotation[];
    onSave: (annotation: PdfAnnotation) => void;
    onRemove: (id: string) => void;
    onJump: (item: PdfAnnotation) => void;
    onOpen: () => void;
    onHandAll: () => void;
    onHand: (item: PdfAnnotation) => void;
  } | null;
  /**
   * 论文工作台：把编辑器的把手 / 脏状态交给 FilesPanel（编译前保存、标签圆点都靠它）。
   * 缺席时编辑器照常能改能自动保存，只是外层拿不到把手。
   */
  editor?: {
    register: (path: string, handle: TexEditorHandle | null) => void;
    onDirtyChange: (path: string, dirty: boolean) => void;
    onSaved?: () => void;
    onError: (path: string, message: string) => void;
    /** 大纲开合变了（编辑器 → 上一层） */
    onOutlineChange?: (path: string, open: boolean) => void;
    /**
     * 标签页头部右上角的大纲键（与 PDF 工具条上的批注键对称）：
     * 开合状态与动作都在编辑器里，这里只画键。
     */
    outline?: { open: boolean; onToggle: () => void };
    /** agent 与本文件同改一个文件的边界（只读 / 重载 / 按块撤销） */
    collab?: EditorCollabView;
    /** 右键「在 PDF 中定位」（SyncTeX 正向查找）；缺席 = 不出这一项 */
    onForwardSync?: (line: number) => void;
    /** 右键「引用到对话」：把这一行 / 选区放进输入框 */
    onQuote?: (text: string, line: number) => void;
    /** PDF 反查回来的落点：滚到这一行并短暂高亮 */
    reveal?: { line: number; token: number } | null;
    /** 项目文献库：`\cite{` 的候选（不在 LaTeX 项目里时缺席） */
    cite?: readonly CiteEntry[];
    /** 项目符号索引：`\\ref` / 自定义命令 / 路径补全的候选（不在项目里时缺席） */
    latexIndex?: LatexProjectIndex | null;
    /** 本机 TeX 树里的宏包名（`\usepackage{` 的候选）；空 / 缺席 = 没有 TeX，只补已加载的 */
    packageNames?: readonly string[];
    /** 多文件导航（包含图 + 章节）：Ctrl/Cmd+单击 跳转与跨文件大纲读它 */
    nav?: LatexNav | null;
    /** 打开项目里的另一个源码文件（可带行号）；\input 跳转与跨文件大纲共用 */
    onOpenSource?: (path: string, line: number | null) => void;
    /** 这次编译的问题（行内波浪线）；不在 LaTeX 项目里时缺席 */
    diagnostics?: { issues: readonly LatexIssue[]; projectDir: string } | null;
    /** 编辑器状态行搬到哪（论文工作台：并进问题条）；缺席 = 留在编辑器底下 */
    statusHost?: HTMLElement | null;
  };
  /** 一打开就进「编辑」模式（刚新建的文档 / 演示文稿） */
  openInEdit?: boolean;
  /** 编辑模式里划选后「引用」进输入框；缺席 = 工具栏只剩复制 */
  onQuote?: (quote: TextQuote) => void;
  /** PDF 选区「引用到对话」（与 docx 选区 chip 同一套） */
  onPdfQuote?: (text: string) => void;
  /** 文档里点双链 / 嵌入：在文件面板里开解析到的文件（root = 它所在的根，path = 文件绝对路径） */
  onOpenTarget?: (root: string, path: string) => void;
  /** 文档文件被移走时横幅上的「关闭」：关掉这个标签 */
  onCloseTab?: () => void;
  /** `.pptx` 大纲页列表的宽度（settings.pptxPagesWidth）；缺席 = 184 */
  pptxPagesWidth?: number;
  /** 页列表拖动结束落盘（与另三条拆分同一个 settings 通道） */
  onPptxPagesWidth?: (width: number) => void;
  /**
   * 互联电脑上的文件：root/path 指向本机的只读预览副本。只看不改——没有编辑、没有引用、
   * 没有复制路径（那是副本的路径）；面包屑用互联电脑上的路径，出口是「下载」
   */
  remote?: { crumbs: readonly string[]; onDownload: () => void };
}) {
  const t = useT();
  const { sessionId, workspaceId, root, path } = props;
  const extraWorkspaceId = props.extraWorkspaceId ?? null;
  const extra = extraWorkspaceId === null ? {} : { extraWorkspaceId };
  const sentImage = props.sentImage;
  const remote = props.remote ?? null;
  const onQuote = remote === null ? props.onQuote : undefined;
  // 附图走 session.attachment，不会是 PDF
  const pdf = sentImage === undefined && isPdfFile(path);
  /**
   * .tex 走编辑器（PR4）：只读预览换成 CodeMirror；仍要等 fs:read 回一份完整的文本
   * （截断到 2 MB 的文件不编辑——写回会丢后半截）。二进制 / 图片不会走到这里。
   */
  const editableLatex = sentImage === undefined && remote === null && isEditableLatexFile(path);
  const [pdfReload, setPdfReload] = useState(0);
  // 音视频走播放器（流式读，不过 fs:read）；附图不是媒体文件
  const mediaKind = sentImage === undefined ? mediaKindOf(path) : null;
  // .docx 走应用内的分页编辑器（issue #273）：它不需要实验开关，也不再是「不支持的类型」
  const docx = sentImage === undefined && isDocxFile(path);
  const [docxReload, setDocxReload] = useState(0);
  // .xlsx 走自己的结构化预览（只读 + 外部打开）；旧版 .xls 靠 EmptyPreview 明说不支持
  const xlsx = sentImage === undefined && isXlsxFile(path);
  const legacyXls = sentImage === undefined && isLegacyXlsFile(path);
  const [xlsxReload, setXlsxReload] = useState(0);
  // .pptx 走只读大纲（页序 / 标题 / 要点 / 表格 / 备注，不渲染）；旧版 .ppt 明说不支持
  const pptx = sentImage === undefined && isPptxFile(path);
  const legacyPpt = sentImage === undefined && isLegacyPptFile(path);
  const [pptxReload, setPptxReload] = useState(0);
  const name = sentImage?.name ?? fileTabName(path);
  // 面包屑从所在的根开始（绝对路径放不下时截掉的总是末尾的文件名）；完整路径进 tooltip
  const segments =
    remote !== null ? remote.crumbs : sentImage === undefined ? crumbSegmentsFromRoot(root, props.rootLabel, path) : [name];
  const previewMode = sentImage === undefined ? textPreviewMode(name) : "plain";
  const { state, refreshing, refresh } = usePreviewData(
    sentImage === undefined && mediaKind === null,
    sessionId,
    workspaceId,
    extraWorkspaceId,
    root,
    path,
  );
  const imageState = useSentImage(sentImage !== undefined, path);
  const loading =
    sentImage !== undefined
      ? imageState.status === "loading"
      : mediaKind === null && (state.status === "loading" || refreshing);
  // 可以进编辑器的只有「完整读回来的文本」：main 之后「text」就是整份内容（超大的走
  // large-text / 分段预览，进不到这里），所以这里只需再挡一道写盘上限——盘上超过
  // EDITOR_WRITE_LIMIT 的 .tex 能打开却一定存不回去（fs:write 回 too-large），
  // 与其给个假的「已保存」按钮，不如退成只读预览
  const editorInitial =
    editableLatex &&
    state.status === "ready" &&
    state.data.kind === "text" &&
    state.data.size <= EDITOR_WRITE_LIMIT
      ? state.data.text
      : null;
  const editorRequest = useMemo<FileListRequest>(
    () => ({ sessionId, workspaceId, ...extra, root, dir: path }),
    // extra 由 extraWorkspaceId 派生；这里列的是它的来源
    [sessionId, workspaceId, extraWorkspaceId, root, path],
  );

  const [mode, setMode] = useState<"rendered" | "source" | "edit">(props.openInEdit === true ? "edit" : "rendered");
  // 切文件（标签重挂载或换 path）：Source / 编辑模式不带过去，新文件一律先看 Rendered（刚新建的直接进编辑）
  useEffect(() => setMode(props.openInEdit === true ? "edit" : "rendered"), [root, path, props.openInEdit]);

  const [copied, setCopied] = useState(false);
  // 分段预览（>16 MB）也要能被「刷新」顶一下：文件没变时 mtime 不变，光靠 props 看不出来
  const [textReload, setTextReload] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // 面包屑放不下时从左边裁（保住末尾的文件段）：容器 overflow:hidden 仍可程序滚动，
  // 挂载时一把滚到最右；面板随后拖宽 / 拖窄由浏览器自动夹取 scrollLeft，无需跟踪
  const crumbRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = crumbRef.current;
    if (el !== null) el.scrollLeft = el.scrollWidth;
  }, [segments]);

  // 预览体的滚动容器：窗口化渲染（大文件）要按它的 scrollTop / clientHeight 算窗口
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const copyPath = (): void => {
    navigator.clipboard
      .writeText(path)
      .then(() => setCopied(true))
      .catch(() => {
        // 复制失败静默：不是核心路径，剪贴板权限被拒时系统自己会提示
      });
  };

  const openDefault = (): void => {
    void api.files.open({ sessionId, workspaceId, ...extra, root, dir: path }).catch(() => {
      // 打开失败不单开一条面板错误态——系统对话框已经在说这件事
    });
  };

  // 网页文件的默认打开方式是内置浏览器（2026-09-29 裁决）；附图不是网页文件，
  // 也没有复制路径 / 重读可给（引用不是路径、原图不可变）
  const webPage = sentImage === undefined && isWebPageFile(path);
  const browserOn = useFeature("browser");
  const openInBrowser = (): void => {
    void api.files.openInBrowser({ sessionId, workspaceId, ...extra, root, dir: path }).catch(() => {
      // 同 openDefault：失败时浏览器窗口自己显示错误页，面板不另开错误态
    });
  };

  // md 文件才有 Rendered/Source；一旦知道读回来的不是文本（binary / too-large）或是
  // 空文件，没有源文本可切，藏起来——避免切换器亮着但切了没反应；附图没有这一排
  // 文档（.md / .markdown / .txt，且小到能整份读进来）整个交给文档视图：阅读 / 编辑 / 源码三视图都在它里面，
  // 这里不再画「渲染 / 源码 / 编辑」那一排
  const asDocument =
    sentImage === undefined &&
    remote === null &&
    DOC_FILE.test(name) &&
    state.status === "ready" &&
    state.data.kind === "text" &&
    state.data.size <= DOC_MAX_BYTES;
  // 文档视图自己读盘、自己监听；头部的「大小 · 修改时间」来自这里的预览读数，盘上变了（agent / 插图 / 自己存盘）要跟着重读
  useEffect(() => {
    if (!asDocument) return undefined;
    return watchDocMeta(api.docs.onChanged, path, refresh);
  }, [asDocument, sessionId, workspaceId, extraWorkspaceId, root, path]);
  const showModeToggle =
    sentImage === undefined &&
    !asDocument &&
    previewMode === "markdown" &&
    (state.status !== "ready" || (state.data.kind === "text" && state.data.text !== ""));
  // 编辑：只给读得出文本的 .md（小到能整份读进来的）；新建的空文档也要能进，所以不看 text 是否为空
  const canEdit =
    sentImage === undefined &&
    remote === null &&
    !asDocument &&
    previewMode === "markdown" &&
    state.status === "ready" &&
    state.data.kind === "text";
  const editing = mode === "edit" && canEdit;
  // 离开编辑回到渲染：agent 或用户刚改过盘，预览重读一次
  const pickMode = (next: "rendered" | "source" | "edit"): void => {
    if (mode === "edit" && next !== "edit") refresh();
    setMode(next);
  };

  // 重读：docx 先把待存改动落盘（失败就不重读，提示由 docx 视图自己挂；评审 2c：
  // 这里原本直接换 key，屏幕上的字和未落盘的改动一起消失），其余按类型换各自的重载号
  const reloadPreview = (): void => {
    if (docx) {
      void flushDocxForLeave(path).then((outcome) => {
        if (!outcome.ok) return;
        refresh();
        setDocxReload((n) => n + 1);
      });
      return;
    }
    refresh();
    if (pdf || mediaKind !== null) setPdfReload((n) => n + 1);
    else if (xlsx) setXlsxReload((n) => n + 1);
    else if (pptx) setPptxReload((n) => n + 1);
    else setTextReload((n) => n + 1);
  };
  /* .tex 打开后是编辑器：头部刷新只换预览数据、碰不到编辑器里的文本，
     会让人以为「刷新就能丢弃本地改动」。重载盘上版本在冲突条里（带抉择）。
     读不全的文件（>2 MB 截断）没有编辑器，刷新照旧给。 */
  const showRefresh = docx || editorInitial === null;
  const compact = props.compactHeader === true;
  /**
   * 论文工作台里看 PDF：复制路径 / 刷新并进 PDF 工具条（放在批注键之前，批注键仍钉最右，
   * 与源码栏右上角的大纲键对称），头部整行不画。浮在 PDF 右上角会盖住窄栏里工具条的
   * 搜索框与批注键（#573 在 389px 宽实测过）。
   */
  const pdfActionsInToolbar = compact && pdf && mediaKind === null && sentImage === undefined;
  const pdfToolbarActions = pdfActionsInToolbar ? (
    <>
      <button
        type="button"
        className="quiet-control pdf-tool"
        title={copied ? t.chat.copied : t.files.copyPath}
        aria-label={t.files.copyPath}
        onClick={copyPath}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
      </button>
      <button
        type="button"
        className="quiet-control pdf-tool"
        title={t.files.refreshPreview}
        aria-label={t.files.refreshPreview}
        onClick={reloadPreview}
      >
        <Icon name="refresh-cw" size={14} spin={loading} />
      </button>
    </>
  ) : null;

  /** 头部右端的动作键：常规头部的行尾；论文工作台（compact）里浮在这一栏右上角 */
  const headerActions =
    remote !== null ? (
      <div className="file-preview-actions">
        <PanelIconButton title={t.remoteFiles.download} onClick={remote.onDownload}>
          <Icon name="download" size={16} strokeWidth={1.8} />
        </PanelIconButton>
      </div>
    ) : sentImage === undefined ? (
      <div className="file-preview-actions">
        {webPage && (
          <PanelIconButton title={browserOn ? t.files.openInBrowser : t.files.openInSystemBrowser} onClick={openInBrowser}>
            <Icon name="globe" size={16} strokeWidth={1.8} />
          </PanelIconButton>
        )}
        <PanelIconButton title={copied ? t.chat.copied : t.files.copyPath} onClick={copyPath}>
          <Icon name={copied ? "check" : "copy"} size={16} strokeWidth={1.8} />
        </PanelIconButton>
        {showRefresh && (
          <PanelIconButton title={t.files.refreshPreview} onClick={reloadPreview}>
            <Icon name="refresh-cw" size={16} strokeWidth={1.8} spin={loading} />
          </PanelIconButton>
        )}
        {/* 大纲：只对 .tex 的编辑器出现，钉在行尾（与 PDF 工具条最右的批注键同一个位置感）。
            视图开关住在这一栏的右上角，状态条只留光标与保存结果 */}
        {props.editor?.outline !== undefined && editorInitial !== null && (
          <PanelIconButton
            title={t.editor.outlineTip}
            onClick={props.editor.outline.onToggle}
          >
            <Icon
              name="list-tree"
              size={16}
              strokeWidth={1.8}
              style={props.editor.outline.open ? { color: "var(--color-text-primary)" } : undefined}
            />
          </PanelIconButton>
        )}
      </div>
    ) : null;

  return (
    <div className={compact ? "files-panel-preview compact-header" : "files-panel-preview"}>
      {compact ? (
        // 论文工作台：面包屑一行不画；剩下的动作键浮在右上角（PDF 的已并进工具条）
        !pdfActionsInToolbar && headerActions !== null && (
          <header className="file-preview-header compact">{headerActions}</header>
        )
      ) : (
      <header className="file-preview-header">
        <FileTypeIcon name={name} size={16} />
        {/* 面包屑：从所在的根开始的路径分段 + chevron 分隔；太长时在自身容器里
            **从左边裁**（保住末尾的文件段，激活标签上始终有文件名），完整绝对路径
            在本容器的 title 里；meta 在容器外不受挤 */}
        <div className="file-preview-crumb" ref={crumbRef} title={remote === null ? path : remote.crumbs.join("/")}>
          {segments.map((segment, index) => (
            <Fragment key={`${index}:${segment}`}>
              {index > 0 && (
                <Icon
                  name="chevron-right"
                  size={9}
                  strokeWidth={2.4}
                  className="file-preview-crumb-sep"
                />
              )}
              <span
                className={
                  index === segments.length - 1
                    ? "file-preview-crumb-seg cur"
                    : "file-preview-crumb-seg"
                }
              >
                {segment}
              </span>
            </Fragment>
          ))}
        </div>
        {state.status === "ready" && sentImage === undefined && (
          <span
            className="file-preview-meta"
            title={t.time.dateTime(state.data.modifiedAt)}
          >
            {formatSize(state.data.size)} · {formatAge(state.data.modifiedAt, Date.now(), t)}
          </span>
        )}
        {headerActions}
      </header>
      )}
      {(showModeToggle || canEdit) && (
        <div className="file-preview-mode-row">
          {showModeToggle && (
            <>
              <Chip active={mode === "rendered"} onClick={() => pickMode("rendered")}>
                {t.files.rendered}
              </Chip>
              <Chip active={mode === "source"} onClick={() => pickMode("source")}>
                {t.files.source}
              </Chip>
            </>
          )}
          {canEdit && (
            <Chip active={editing} onClick={() => pickMode("edit")}>
              {t.doc.edit}
            </Chip>
          )}
        </div>
      )}
      <PreviewExitContext.Provider value={remote === null ? null : { label: t.remoteFiles.download, icon: "download", run: remote.onDownload }}>
      <div
        className="file-preview-body"
        data-kind={
          docx
            ? "docx"
            : pdf
              ? "pdf"
              : mediaKind !== null
                ? "media"
                : xlsx
                  ? "xlsx"
                  : pptx
                    ? "pptx"
                    : editorInitial !== null
                      ? "tex"
                      : editing || asDocument
                        ? "edit"
                        : undefined
        }
        ref={bodyRef}
      >
        {asDocument ? (
          <DocEditPane
            sessionId={sessionId}
            workspaceId={workspaceId}
            path={path}
            startInEdit={props.openInEdit === true}
            {...(props.onCloseTab === undefined ? {} : { onClose: props.onCloseTab })}
            {...(props.onOpenTarget === undefined
              ? {}
              : { onOpenFile: (target: { root: string; path: string }) => props.onOpenTarget?.(target.root, target.path) })}
            {...(onQuote === undefined ? {} : { onQuote })}
          />
        ) : editing ? (
          <DocEditPane
            sessionId={sessionId}
            workspaceId={workspaceId}
            path={path}
            onClose={() => pickMode("rendered")}
            {...(onQuote === undefined ? {} : { onQuote })}
          />
        ) : docx ? (
          <DocxView
            request={{ sessionId, workspaceId, ...extra, root, dir: path }}
            reloadToken={docxReload}
            readOnly={remote !== null}
            {...(onQuote === undefined ? {} : { onQuote })}
          />
        ) : mediaKind !== null ? (
          <MediaView
            request={{ sessionId, workspaceId, ...extra, root, dir: path }}
            name={name}
            kind={mediaKind}
            reloadToken={pdfReload}
            onOpenDefault={openDefault}
          />
        ) : pdf ? (
          <PdfView
            request={{ sessionId, workspaceId, ...extra, root, dir: path }}
            jump={props.jump ?? null}
            reloadToken={pdfReload + (props.pdfReloadToken ?? 0)}
            syncJump={props.syncJump ?? null}
            {...(props.onLocatePdf === undefined ? {} : { onLocate: props.onLocatePdf })}
            onQuote={remote === null ? props.onPdfQuote : undefined}
            pdfAnnotations={props.pdfPreview === true ? (props.pdfAnnotations ?? null) : null}
            {...(pdfToolbarActions === null ? {} : { toolbarEnd: pdfToolbarActions })}
          />
        ) : editorInitial !== null ? (
          <TexEditorPane
            request={editorRequest}
            initialText={editorInitial}
            register={props.editor?.register ?? noopRegister}
            onDirtyChange={props.editor?.onDirtyChange ?? noopDirty}
            // 保存后顺手重读预览数据：头部的大小・mtime 与磁盘同步；外层借这次回调
            // 让编译条立刻看到「源码比 PDF 新」
            onSaved={() => {
              refresh();
              props.editor?.onSaved?.();
            }}
            onError={props.editor?.onError ?? noopError}
            {...(props.editor?.collab === undefined ? {} : { collab: props.editor.collab })}
            {...(props.editor?.onForwardSync === undefined ? {} : { onForwardSync: props.editor.onForwardSync })}
            {...(props.editor?.onQuote === undefined ? {} : { onQuote: props.editor.onQuote })}
            reveal={props.editor?.reveal ?? null}
            {...(props.editor?.cite === undefined ? {} : { cite: props.editor.cite })}
            latexIndex={props.editor?.latexIndex ?? null}
            {...(props.editor?.packageNames === undefined ? {} : { packageNames: props.editor.packageNames })}
            nav={props.editor?.nav ?? null}
            {...(props.editor?.onOpenSource === undefined ? {} : { onOpenSource: props.editor.onOpenSource })}
            diagnostics={props.editor?.diagnostics ?? null}
            {...(props.editor?.statusHost === undefined ? {} : { statusHost: props.editor.statusHost })}
          />
        ) : xlsx ? (
          <XlsxView
            // 换文件按路径重挂载：表号回到第一张，也不会拿旧表号先发一次多余请求
            key={path}
            request={{ sessionId, workspaceId, ...extra, root, dir: path }}
            reloadToken={xlsxReload}
            readOnly={remote !== null}
            onOpenDefault={openDefault}
            {...(onQuote === undefined ? {} : { onQuote })}
          />
        ) : pptx ? (
          <PptxView
            // 与 XlsxView 同一条纪律：换文件按路径重挂载，页号回到第 1 页
            key={path}
            request={{ sessionId, workspaceId, ...extra, root, dir: path }}
            reloadToken={pptxReload}
            onOpenDefault={openDefault}
            {...(props.pptxPagesWidth === undefined ? {} : { pagesWidth: props.pptxPagesWidth })}
            {...(props.onPptxPagesWidth === undefined ? {} : { onPagesWidthCommit: props.onPptxPagesWidth })}
            {...(onQuote === undefined ? {} : { onQuote })}
          />
        ) : legacyPpt ? (
          <LegacyPptPreview onOpenDefault={openDefault} />
        ) : legacyXls ? (
          <LegacyXlsPreview onOpenDefault={openDefault} />
        ) : sentImage === undefined ? (
          <PreviewBody
            name={name}
            resetKey={path}
            sessionId={sessionId}
            workspaceId={workspaceId}
            extraWorkspaceId={extraWorkspaceId}
            root={root}
            path={path}
            reloadKey={textReload}
            scroller={bodyRef}
            mode={mode === "source" ? "source" : "rendered"}
            previewMode={previewMode}
            state={state}
            onRetry={refresh}
            onOpenDefault={openDefault}
          />
        ) : imageState.status === "loading" ? (
          <div className="file-preview-loading">
            <Icon name="loader-circle" size={14} spin />
            {t.common.loading}
          </div>
        ) : imageState.status === "gone" ? (
          // 原图不在了（会话目录被清 / 引用落地之前发的图）：转录里还有缩放图可看，
          // 这里不假装能打开——没有可用路径，也不给「用默认应用打开」
          <div className="file-preview-empty">
            <Icon name="image" size={24} style={{ color: "var(--color-text-tertiary)" }} />
            <PanelLine>{t.files.attachmentMissing}</PanelLine>
          </div>
        ) : imageState.status === "ready" ? (
          <div className="file-preview-image-wrap">
            <img
              className="file-preview-image"
              src={`data:${imageState.data.mimeType};base64,${imageState.data.data}`}
              alt={name}
            />
          </div>
        ) : null}
      </div>
      </PreviewExitContext.Provider>
    </div>
  );
}

/** 外部没接编辑器回调时的空实现（组件照常可编辑可保存，只是外层拿不到把手） */
const noopRegister = (): void => undefined;
const noopDirty = (): void => undefined;
const noopError = (): void => undefined;

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: FilePreview };

/**
 * 预览的数据半边：root/path 变就重拉；`refresh` 重拉同一个。附图模式（enabled=
 * false）不拉也不转——读走 useSentImage，这里静默待命。**竞态**：每次发起
 * 请求都领一个递增的 token，回来时比对——快速切两个文件，后发的先回也只有它
 * 的结果会落地，晚到的过期响应被丢弃。
 *
 * 换文件是「硬」加载（正文先换成 Loading…）；refresh 是「软」加载：旧正文留在屏上，
 * 只让头上的刷新图标转，新内容回来原地替换——正文不经过 Loading… 就不会被卸载，
 * 滚动位置得以保留（刷新多半是 agent 刚改了文件、用户正盯着某一段）。
 */
function usePreviewData(
  enabled: boolean,
  sessionId: string | null,
  workspaceId: string | null,
  extraWorkspaceId: string | null,
  root: string,
  path: string,
): { state: LoadState; refreshing: boolean; refresh: () => void } {
  const t = useT();
  const locale = useLocale();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const requestRef = useRef(0);

  const load = (soft: boolean): void => {
    if (!enabled) return;
    const id = ++requestRef.current;
    if (soft) {
      setRefreshing(true);
    } else {
      // 硬加载顶掉在途的软加载：它的响应会被 token 丢弃，转圈得在这里停
      setRefreshing(false);
      setState({ status: "loading" });
    }
    api.files
      .read({ sessionId, workspaceId, ...(extraWorkspaceId === null ? {} : { extraWorkspaceId }), root, dir: path })
      .then((data) => {
        if (requestRef.current !== id) return;
        setState({ status: "ready", data });
        setRefreshing(false);
      })
      .catch((cause: unknown) => {
        if (requestRef.current !== id) return;
        setState({ status: "error", message: failMessage(cause, t, locale) });
        setRefreshing(false);
      });
  };

  useEffect(() => load(false), [enabled, sessionId, workspaceId, extraWorkspaceId, root, path]);

  return { state, refreshing, refresh: () => load(true) };
}

type SentImageState =
  | { status: "off" }
  | { status: "loading" }
  | { status: "ready"; data: PromptImage }
  | { status: "gone" };

/**
 * 附图预览的数据半边：按原图引用走 `session.attachment`（已有的读原图 IPC，
 * 灯箱同源），不过 fs:read 的白名单。null = 原图不在（目录被清 / 引用落地
 * 之前发的图）→ gone；组件按 key=引用挂载，ref 变 = 换了标签重拉。
 */
function useSentImage(enabled: boolean, ref: string): SentImageState {
  const [state, setState] = useState<SentImageState>({ status: "off" });
  useEffect(() => {
    if (!enabled) {
      setState({ status: "off" });
      return;
    }
    setState({ status: "loading" });
    let alive = true;
    api.session
      .attachment(ref)
      .then((image) => {
        if (!alive) return;
        setState(image === null ? { status: "gone" } : { status: "ready", data: image });
      })
      .catch(() => {
        // 读失败与读不到同样处理：不假装能看
        if (alive) setState({ status: "gone" });
      });
    return () => {
      alive = false;
    };
  }, [enabled, ref]);
  return state;
}

/** 体：读取中 / 失败 / 按 kind 与文本形态分派的正文 */
function PreviewBody(props: {
  name: string;
  /** 换文件时窗口化渲染要重置滚动与窗口（软刷新同文件不重置） */
  resetKey: string;
  sessionId: string | null;
  workspaceId: string | null;
  extraWorkspaceId: string | null;
  root: string;
  path: string;
  /** 「刷新」计数器：分段预览靠它重新索引 */
  reloadKey: number;
  scroller: RefObject<HTMLDivElement | null>;
  mode: "rendered" | "source";
  previewMode: "markdown" | "code" | "plain";
  state: LoadState;
  onRetry: () => void;
  onOpenDefault: () => void;
}) {
  const t = useT();
  const { state } = props;
  if (state.status === "loading") {
    return (
      <div className="file-preview-loading">
        <Icon name="loader-circle" size={14} spin />
        {t.common.loading}
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="file-preview-error">
        <PanelLine danger>{state.message}</PanelLine>
        <PanelButton onClick={props.onRetry}>{t.common.retry}</PanelButton>
      </div>
    );
  }

  const data = state.data;
  if (data.kind === "binary") {
    return <EmptyPreview message={t.files.noPreview} onOpenDefault={props.onOpenDefault} />;
  }
  if (data.kind === "too-large") {
    return (
      <EmptyPreview
        message={t.files.tooLarge(formatSize(data.size), formatSize(data.limit))}
        onOpenDefault={props.onOpenDefault}
      />
    );
  }
  if (data.kind === "image") {
    return (
      <div className="file-preview-image-wrap">
        <img
          className="file-preview-image"
          src={`data:${data.mime};base64,${data.base64}`}
          alt={props.name}
        />
      </div>
    );
  }

  // > PREVIEW_TEXT_LIMIT：正文一个字节都没过 IPC（fs:read 只回 large-text），改成按行向主进程
  // 要窗口；主进程按文件大小与内容自己决定能不能分段，分段不了会回超长行 / 过大的明确结果，
  // 由 RangeTextPreview 退回去
  if (data.kind === "large-text") {
    return (
      <RangeTextPreview
        sessionId={props.sessionId}
        workspaceId={props.workspaceId}
        extraWorkspaceId={props.extraWorkspaceId}
        root={props.root}
        path={props.path}
        name={props.name}
        size={data.size}
        modifiedAt={data.modifiedAt}
        scroller={props.scroller}
        resetKey={props.resetKey}
        reloadKey={props.reloadKey}
        onOpenDefault={props.onOpenDefault}
      />
    );
  }
  // kind === "text"。空文件（`__init__.py` 这类）不进正文：高亮会画出一张空代码卡，
  // 像是没加载出来——给一句明确的空态
  if (data.text === "") {
    return <EmptyPreview message={t.files.emptyFile} onOpenDefault={props.onOpenDefault} />;
  }
  return (
    <>
      <TextBody
        name={props.name}
        mode={props.mode}
        previewMode={props.previewMode}
        text={data.text}
        size={data.size}
        scroller={props.scroller}
        resetKey={props.resetKey}
        onOpenDefault={props.onOpenDefault}
      />
    </>
  );
}

/**
 * 文本正文的四条路径（判定在 preview-view.ts 的 textRenderKind）：markdown 渲染 /
 * 代码高亮 / 等宽原文 / 窗口化大文本。md 的 Source、超限代码与大文件都落等宽原文。
 *
 * 大文件窗口化时一律不折行、横向滚动——行高必须固定，窗口才算得准（见 WindowedText）。
 */
function TextBody(props: {
  name: string;
  mode: "rendered" | "source";
  previewMode: "markdown" | "code" | "plain";
  text: string;
  /** 文件字节数（提示条上显示的体积要用真实字节，不是字符数） */
  size: number;
  scroller: RefObject<HTMLDivElement | null>;
  resetKey: string;
  /** 大文本提示带尾部的出口（用默认应用打开，与空态同一条 IPC） */
  onOpenDefault: () => void;
}) {
  const t = useT();
  const kind = textRenderKind(props.previewMode, props.mode, props.text.length);
  if (kind === "markdown") {
    return <MarkdownBlock text={props.text} variant="full" />;
  }
  if (kind === "highlight") {
    return <HighlightedCode name={props.name} text={props.text} />;
  }
  // 大文本要说明一声、并给出口（出口与空态那条同一条 IPC）。两条退化路径
  // （小一些的整篇 `<pre>`、大一些的窗口化）共用同一条提示；txt / 代码被窗口化
  // 时排版没变、只是只渲染可见区，也说一句（大文件里看到的可能不是全部）。
  const notice = largeTextNotice(
    props.previewMode,
    props.mode,
    props.text.length,
    props.size,
    t,
  );
  const noticeBar =
    notice === null ? null : (
      <PreviewNotice
        messages={[notice]}
        actions={[{ label: t.files.openDefault, icon: "external-link", onClick: props.onOpenDefault, openDefault: true }]}
      />
    );
  if (kind === "windowed") {
    return (
      <>
        {noticeBar}
        <WindowedText text={props.text} scroller={props.scroller} resetKey={props.resetKey} />
      </>
    );
  }
  // 超过高亮上限的代码仍按代码排：不折行（与高亮卡片一致，横向滚动），
  // 折行只给 txt / md 源码这类散文式文本
  return (
    <>
      {noticeBar}
      <pre className="file-preview-source" data-wrap={props.previewMode === "code" ? "off" : undefined}>
        {props.text}
      </pre>
    </>
  );
}

/**
 * 代码高亮：复用聊天 CodeBlock.tsx 的同一套机制（shiki 就绪是异步的，未就绪先
 * 无色渲染；`useMemo` 按 html 字符串稳定 `{ __html }` 对象引用，避免 React 19
 * 按对象身份重写 innerHTML）。包一层 `.chat-md`：`pre.shiki` 的双主题着色
 * （含暗 / 黑主题翻色）就定义在这个作用域下，见 styles.css。
 */
function HighlightedCode(props: { name: string; text: string }) {
  const [, setWarm] = useState(false);
  useEffect(() => {
    void highlighterReady.then(() => setWarm(true));
  }, []);
  const lang = langFromPath(props.name);
  const html = lang === null ? null : highlightBlock(props.text, lang);
  const markup = useMemo(() => (html === null ? null : { __html: html }), [html]);
  if (markup === null) {
    return (
      <pre className="file-preview-source" data-wrap="off">
        {props.text}
      </pre>
    );
  }
  return (
    <div className="chat-md">
      <div dangerouslySetInnerHTML={markup} />
    </div>
  );
}

/**
 * 旧版二进制工作簿（.xls）：fs:read 只给「二进制」，但一句「没法预览」不够——说清
 * 是这个格式不支持（.xls 是 OLE2 复合文档，ExcelJS 与预览通道都不读它），并给
 * 「用默认应用打开」这个出口。
 */
function LegacyXlsPreview(props: { onOpenDefault: () => void }) {
  const t = useT();
  return (
    <div className="file-preview-empty">
      <Icon name="file-spreadsheet" size={24} style={{ color: "var(--color-text-tertiary)" }} />
      <PanelLine>{t.files.xlsUnsupported}</PanelLine>
      <OpenExitButton onOpenDefault={props.onOpenDefault} />
    </div>
  );
}

/**
 * 旧版二进制演示文稿（.ppt）：与 .xls 同理——说清是这个格式不支持（.ppt 是 OLE2
 * 复合文档，不是 zip + OOXML，大纲通道读不了），并给「用默认应用打开」这个出口。
 */
function LegacyPptPreview(props: { onOpenDefault: () => void }) {
  const t = useT();
  return (
    <div className="file-preview-empty">
      <Icon name="presentation" size={24} style={{ color: "var(--color-text-tertiary)" }} />
      <PanelLine>{t.files.pptUnsupported}</PanelLine>
      <OpenExitButton onOpenDefault={props.onOpenDefault} />
    </div>
  );
}
