import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  getDocument,
  GlobalWorkerOptions,
  RenderingCancelledException,
  TextLayer,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Icon } from "../../shell/Icon";
import { PanelLine } from "../../shell/RightPanel";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { formatSize } from "./tree-view";
import {
  clampPercent,
  clickToPdfPoint,
  currentPageOf,
  DEFAULT_PDF_PREFS,
  fitPageScale,
  findQueryOnOpen,
  fitScale,
  fitTextScale,
  textBlockOf,
  firstMatchFrom,
  jumpAction,
  nextSyncAnchor,
  scrollCause,
  scrollTopForAnchor,
  locateCitation,
  locateMatch,
  matchCounts,
  mergeLineRects,
  parsePdfPrefs,
  PDF_PAGE_GAP,
  PDF_PERCENT_MAX,
  PDF_PERCENT_MIN,
  PDF_PREFS_KEY,
  percentOfScale,
  scaleOfPercent,
  scrollTopForPage,
  searchIndex,
  serializePdfPrefs,
  stepMatch,
  stepPercent,
  syncRectStyle,
  type PageBox,
  type PageRect,
  type PdfSyncAnchor,
  type PdfViewPrefs,
  type ScrollSnapshot,
  type TextBlock,
  type PdfZoomMode,
} from "./pdf-view.ts";
import {
  indexPageText,
  sourceSpan,
  type PageTextIndex,
  type SourceSpan,
} from "../../../../shared/pdf-quote.ts";
import type { FileListRequest } from "@shared/files";
import type { PdfAnnotation } from "@shared/latex";
import { PdfAnnotationRail, PdfAnnotations } from "./PdfAnnotations";
import type { PdfCitation } from "@shared/pdf-quote";
import type { LatexSyncRect } from "@shared/latex";

// pdf.js 的解析跑在 worker 里（大文档的解析不和 UI 抢主线程）。vite 把 worker 当静态
// 资源发出，dev 是 http、打包后是 file://——两种都由 pdf.js 自己起 module worker
GlobalWorkerOptions.workerSrc = workerUrl;

/** 一次跳转请求：引用 + 单调递增的 token（同一引用连点两次也要重新滚过去） */
export interface PdfJump {
  citation: PdfCitation;
  token: number;
}

/**
 * SyncTeX 正向查找的落点（源码 → PDF）。矩形是 PDF 点、左上原点（shared/latex.ts
 * 的 LatexSyncRect），这里只负责滚过去 + 闪一个框；token 让同一行连查两次也重放动画。
 */
export interface PdfSyncJump {
  rect: LatexSyncRect;
  token: number;
}

type DocState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "too-large"; size: number; limit: number }
  | { status: "ready"; doc: PDFDocumentProxy; sizes: { width: number; height: number }[] };

/** 一次搜索的状态。`active` 是**全局**命中序号（-1 = 还没有选中的） */
interface FindState {
  /** 生效的查询（去抖之后；输入框里可能还在改） */
  query: string;
  /** 每页命中数，下标 = 页码 - 1 */
  counts: number[];
  active: number;
  /** 还在建语料 / 还在数 */
  busy: boolean;
  /** 文本抽取失败（坏页、加密页）：如实说，不假装「没有命中」 */
  failed: boolean;
}

const EMPTY_FIND: FindState = { query: "", counts: [], active: -1, busy: false, failed: false };

/** 搜索输入的防抖：每敲一个字就去抽全文是白烧 CPU */
const FIND_DEBOUNCE_MS = 300;

/** 缩略图宽度（px）。侧栏宽 136，留两侧内边距 */
const THUMB_WIDTH = 104;

/** 本地的预览偏好（localStorage）。读不出来就当没存过——偏好不值得让预览打不开 */
function readPrefs(): PdfViewPrefs {
  try {
    return parsePdfPrefs(window.localStorage.getItem(PDF_PREFS_KEY));
  } catch {
    // 存储不可用：默认档照常能读
    return { ...DEFAULT_PDF_PREFS };
  }
}

function writePrefs(prefs: PdfViewPrefs): void {
  try {
    window.localStorage.setItem(PDF_PREFS_KEY, serializePdfPrefs(prefs));
  } catch {
    // 存储不可用（隐私模式 / 配额满）：偏好记不住不是错误，本次会话照常生效
  }
}

/**
 * PDF 预览：逐页 canvas + pdf.js 文本层，只渲染视口附近（离开视口即释放 canvas）。
 *
 * 除了阅读本身，这一层还负责四件「长论文才会痛」的事，全部在同一个滚动几何上算：
 * 缩放（适宽 / 适页 / 50–400%，Ctrl+滚轮）、翻页（页码输入与上一页/下一页）、
 * 页内搜索（大小写与空白不敏感，命中高亮 + n/m）、缩略图侧栏。
 *
 * 不用 pdfjs-dist 自带的 PDFViewer：它把文本层的条目↔DOM 映射（TextLayer.textDivs）
 * 关在私有字段里，而引用高亮与搜索高亮恰恰要拿这张映射把区间落到 span 上。
 * 这里直接用 TextLayer，映射是公开的 getter。
 *
 * `jump` 变化（点了正文里的引用）：滚到那一页 → 等那页的文本层出来 → 定位原文、
 * 画高亮 → 把高亮滚到视口上部三分之一处。
 */
/** 改动对照视图下的一版 PDF：缩放由外层统一给，滚动层与状态报给外层 */
export interface PdfCompareView {
  /** 两版共用的缩放：按正文版心适宽，或自定义百分比 */
  zoom: { mode: "fit-text" } | { mode: "custom"; percent: number };
  /** 当前页 / 总页数 / 实际缩放百分比（共用工具条显示） */
  onStatus: (status: { page: number; pages: number; percent: number }) => void;
  /** 滚动层挂上（ready）/ 卸下（null）：外层用它联动两版滚动 */
  onScroller: (node: HTMLDivElement | null) => void;
  /** 开始程序化摆位（搜索命中、缩放后重摆）：外层先停联动，摆好（onMatchShown）再开 */
  onPlacing: () => void;
  /** 被改那一句已经摆到视口上部三分之一（缩放后会再摆一次、再报一次） */
  onMatchShown: () => void;
}

export function PdfView(props: {
  request: FileListRequest;
  jump: PdfJump | null;
  reloadToken: number;
  /** SyncTeX 正向查找的落点；null = 没有 */
  syncJump?: PdfSyncJump | null;
  /**
   * 页面被双击 / Ctrl+单击：把点击处换回 PDF 点交给外层反查源码。
   * 缺席 = 这份 PDF 不属于 LaTeX 项目（不接反查，双击保持选中文字的本意）。
   */
  onLocate?: (point: { page: number; x: number; y: number }) => void;
  /** 选中文字引用到对话（复用会话的 quote chip） */
  onQuote?: (text: string) => void;
  /**
   * 工具条上的外来动作键（论文工作台里文件头部那几颗：复制路径 / 刷新），放在批注键之前。
   * 进工具条而不是另起一行：头部那一整行因此可以不画；窄栏折行时跟缩放组一起走。
   */
  toolbarEnd?: ReactNode;
  /**
   * 批注（选区 → 浮条 → 草稿；列表是 PDF 右侧一条可开合的竖栏）。
   * null / 缺席 = 这份 PDF 不接批注（不是 LaTeX 项目）。
   *
   * 为什么是「右侧竖栏 + 工具栏开关键」而不是底部一条：批注一多，底部横条会把
   * PDF 高度吃掉（2026-11-27 用户判断）；与 tex 的「大纲」同一套形态——按钮开、
   * 按钮关，竖着排，信息密度高，关掉时 PDF 拿回整块宽度。
   */
  pdfAnnotations?: {
    items: readonly PdfAnnotation[];
    onSave: (annotation: PdfAnnotation) => void;
    onRemove: (id: string) => void;
    /** 点一条：滚到那一页并高亮原文（外层走与引用跳转同一条 jump 通道） */
    onJump: (item: PdfAnnotation) => void;
    /** 拉开竖栏时调一次：写盘的另一方（agent / 另一扇窗）没有事件通知这一侧 */
    onOpen: () => void;
    /** 把全部批注交给智能体（放进输入框的引用，发不发由用户决定） */
    onHandAll: () => void;
    /** 只把这一条交给智能体 */
    onHand: (item: PdfAnnotation) => void;
  } | null;
  /** 搜索高亮的色调：red = 改前（删除）、green = 改后（新增）；缺省 accent */
  highlightTone?: "red" | "green";
  /** 打开时就带着的搜索词（改动对照：备份视图搜旧文本、当前视图搜新文本） */
  initialQuery?: string;
  /**
   * 改动对照里的一版（PdfDiffReview 给）。有它时：不画自己的工具条与缩略图（两版共用对照的
   * 一行工具条）、缩放由外层给且**不写**用户的全局缩放偏好、按正文版心适宽并横向对齐版心、
   * 被改那一句落到视口上部三分之一后报给外层（外层据此开始联动两版滚动）。
   */
  compare?: PdfCompareView;
}) {
  const t = useT();
  const { request, jump } = props;
  const [state, setState] = useState<DocState>({ status: "loading" });
  const [prefs, setPrefs] = useState<PdfViewPrefs>(readPrefs);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = useState<ReadonlySet<number>>(new Set());
  /** 跳转未完成（等页渲染）时的 token；完成滚动后清空，后续的重渲染不再抢滚动条 */
  const pendingJumpRef = useRef<number | null>(null);
  /** 已经报回落点（高亮算完）的跳转 token：之后再重排（缩放 / 改窗口）不再把人从原文甩到页首 */
  const appliedJumpRef = useRef<number | null>(null);
  /** 已经滚过去的 SyncTeX 落点 token：与引用跳转同一条规则，落地后重排不再抢滚动条 */
  const appliedSyncRef = useRef<number | null>(null);
  /**
   * 落点之后「重排停在落点那里」的锚：落点页 + 页内比例（pdf-view.ts 的 PdfSyncAnchor）。
   * 落点把目标滚到视口上部三分之一，页顶落在视口 1/4 参考线之下——onScroll 会把当前页
   * 算回上一页，重排再按「当前页」走就一屁股退回上一页页首。
   * 用户自己滚走就作废；程序化滚动与容器尺寸变化引起的滚动不清它——两者靠 onScroll 里的
   * scrollCause 区分，不靠枚举输入事件（见 markProgrammaticScroll）。
   */
  const syncAnchorRef = useRef<PdfSyncAnchor | null>(null);
  /** 最近一次程序化设置 scrollTop 之后的快照；被一次 scroll 事件认领后清空 */
  const expectedScrollRef = useRef<ScrollSnapshot | null>(null);
  /** 最近一次 scroll 事件 / 程序化设置时的快照：判断「滚动层尺寸变没变」的基准 */
  const lastScrollRef = useRef<ScrollSnapshot | null>(null);
  const [missing, setMissing] = useState<number | null>(null);
  const compare = props.compare ?? null;
  /** 对照视图：正文版心（前几页文字条目的水平并集）；算出来之前按整页适宽 */
  const [textBlock, setTextBlock] = useState<TextBlock | null>(null);
  const syncJump = props.syncJump ?? null;
  const [page, setPage] = useState(1);
  /** 页码输入框里正在编辑的内容；null = 没在编辑（显示当前页） */
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const pageRef = useRef(1);
  pageRef.current = page;
  const [findQuery, setFindQuery] = useState("");
  // 查找框平时收成一颗放大镜键：150px 的输入框是 PDF 工具条在窄栏里折成两行的主因
  const [findOpen, setFindOpen] = useState(false);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [find, setFind] = useState<FindState>(props.initialQuery != null ? { ...EMPTY_FIND, query: props.initialQuery } : EMPTY_FIND);
  /** 搜索语料（惰性建一次；换文件 / 重载时作废） */
  const corpusRef = useRef<PageTextIndex[] | null>(null);
  /** 当前命中的 token：rect 算完后按它精调滚动，旧 token 的回报丢掉 */
  const findTokenRef = useRef(0);
  const [findToken, setFindToken] = useState(0);
  /** 右侧批注栏开着没有。默认关：看稿优先（与 tex 大纲同一套交互） */
  const [annotationsOpen, setAnnotationsOpen] = useState(false);

  const updatePrefs = (patch: Partial<PdfViewPrefs>): void => {
    setPrefs((current) => {
      const next = { ...current, ...patch };
      writePrefs(next);
      return next;
    });
  };
  // 读字节 + 解析。换文件 / 刷新整份重来；卸载或被新请求顶掉时销毁旧文档（释放 worker 里的内存）
  useEffect(() => {
    let alive = true;
    let loading: ReturnType<typeof getDocument> | null = null;
    setState({ status: "loading" });
    corpusRef.current = null;
    syncAnchorRef.current = null;
    setFind(EMPTY_FIND);
    // 带着查询打开（改动对照）：查询进查找框，就绪后跳到第一处命中（findQueryOnOpen）
    setFindQuery(findQueryOnOpen(props.initialQuery));
    setFindOpen(false);
    setPage(1);
    void (async () => {
      try {
        const file = await api.files.readPdf(request);
        if (!alive) return;
        if (file.kind === "too-large") {
          setState({ status: "too-large", size: file.size, limit: file.limit });
          return;
        }
        loading = getDocument({ data: file.data });
        const doc = await loading.promise;
        const sizes: { width: number; height: number }[] = [];
        for (let number = 1; number <= doc.numPages; number++) {
          const viewport = (await doc.getPage(number)).getViewport({ scale: 1 });
          sizes.push({ width: viewport.width, height: viewport.height });
        }
        if (!alive) return;
        setState({ status: "ready", doc, sizes });
      } catch (cause: unknown) {
        if (!alive) return;
        const name = cause instanceof Error ? cause.name : "";
        setState({
          status: "error",
          message: name === "PasswordException" ? t.files.pdfPassword : `${t.files.pdfFailed} ${failMessage(cause)}`,
        });
      }
    })();
    return () => {
      alive = false;
      void loading?.destroy();
    };
    // request 每次渲染都是新对象：按它的字段判变化
  }, [request.sessionId, request.workspaceId, request.root, request.dir, props.reloadToken]);

  // 滚动层的可用尺寸（拖分栏、窄屏切换）→ 重算适宽 / 适页
  useEffect(() => {
    const node = scrollRef.current;
    if (node === null) return;
    const measure = (): void => {
      setSize((prev) => {
        const next = { width: Math.floor(node.clientWidth), height: Math.floor(node.clientHeight) };
        return Math.abs(prev.width - next.width) < 2 && Math.abs(prev.height - next.height) < 2 ? prev : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [state.status]);

  /** 每一页的缩放比例：适宽逐页算（页宽可能不同），适页与自定义全篇同一个 */
  const scales = useMemo(() => {
    if (state.status !== "ready") return [];
    if (compare !== null) {
      if (compare.zoom.mode === "custom") {
        const scale = scaleOfPercent(compare.zoom.percent);
        return state.sizes.map(() => scale);
      }
      // 按版心适宽：全篇同一个比例（版心宽是同一个），页面比滚动层宽，横向对齐到版心
      const maxWidth = Math.max(...state.sizes.map((item) => item.width));
      const scale = fitTextScale(size.width, textBlock, maxWidth);
      return state.sizes.map(() => scale);
    }
    if (prefs.zoom === "custom") {
      const scale = scaleOfPercent(prefs.percent);
      return state.sizes.map(() => scale);
    }
    if (prefs.zoom === "fit-page") {
      const maxWidth = Math.max(...state.sizes.map((item) => item.width));
      const maxHeight = Math.max(...state.sizes.map((item) => item.height));
      const scale = fitPageScale(size.width, size.height, maxWidth, maxHeight);
      return state.sizes.map(() => scale);
    }
    return state.sizes.map((item) => fitScale(size.width, item.width));
  }, [state, size, prefs.zoom, prefs.percent, compare?.zoom.mode, compare?.zoom.mode === "custom" ? compare.zoom.percent : null, textBlock]);

  /**
   * 各页在滚动内容里的真实位置（第一页顶端 = 0）。**读 DOM 而不是按缩放比例算**：
   * fit-width 的比例是逐页实数，页高乘出来带小数，累加八十多页就差出几十像素，
   * 跳页会落到上一页末尾（实测 88 → 87）。浏览器排完的 offsetTop 才是最终事实。
   */
  const measureBoxes = (): PageBox[] => {
    const scroller = scrollRef.current;
    if (scroller === null) return [];
    const nodes = [...scroller.querySelectorAll<HTMLElement>(".pdf-page")];
    const first = nodes[0];
    if (first === undefined) return [];
    const base = first.offsetTop;
    return nodes.map((node) => ({ top: node.offsetTop - base, height: node.offsetHeight }));
  };

  /**
   * 我们自己刚设过 scrollTop：记下设完的位置与尺寸，随后那次 scroll 事件据此认成程序化的，
   * 不作废落点锚。每一处程序化滚动之后都要调它——漏调的那一处会被当成用户滚动，代价是
   * 落点锚提前作废（重排退回当前页），不会把人拉错地方。
   */
  const markProgrammaticScroll = (node: HTMLElement): void => {
    const now = snapshotScroll(node);
    expectedScrollRef.current = now;
    lastScrollRef.current = now;
  };

  // 缩放 / 适页重排之后停在原来那一页：否则 Ctrl+滚轮一下就把人甩到别处
  // （SyncTeX 刚落过点的那一页优先：见 syncAnchorRef）
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node === null) return;
    const anchor = syncAnchorRef.current;
    const boxes = measureBoxes();
    node.scrollTop =
      anchor !== null ? scrollTopForAnchor(boxes, anchor, node.clientHeight) : scrollTopForPage(boxes, pageRef.current);
    markProgrammaticScroll(node);
    // 只跟着「页尺寸变了」走：state/size 变 → scales 变 → 重排完成
  }, [state, scales]);

  // 哪些页在视口附近（上下各多算一屏）：只有它们挂 canvas 与文本层
  useEffect(() => {
    const root = scrollRef.current;
    if (root === null || state.status !== "ready") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const number = Number((entry.target as HTMLElement).dataset["page"]);
            if (entry.isIntersecting) next.add(number);
            else next.delete(number);
          }
          return next;
        });
      },
      { root, rootMargin: "100% 0px" },
    );
    for (const node of root.querySelectorAll<HTMLElement>(".pdf-page")) observer.observe(node);
    return () => observer.disconnect();
  }, [state, scales]);

  // 新的跳转：先把目标页滚进视口（页还没渲染，高亮出来后再精调到原文处）。
  // **layout effect**：子组件的 passive effect 先于父组件跑——目标页已渲染时，它的高亮
  // 回调会抢在这里登记 pending 之前到达而被丢掉；layout effect 全部先于 passive effect
  //
  // 依赖里必须有 size / scales：从「PDF 标签没开」点引用时，这一块面板是**这次点击**
  // 才建出来的，跳转到达时文档还没解析、块还没量到宽度，页面是 0 高，scrollIntoView
  // 什么也不做且不会重试（真机：第一次点停在页 1，第二次才好）。跳转因此被挂在
  // pendingJumpRef 里，排版就绪后这一 effect 会再进来把它滚过去（jumpAction 裁决）。
  useLayoutEffect(() => {
    if (jump === null) return;
    const scroller = scrollRef.current;
    const node = scroller?.querySelector<HTMLElement>(`.pdf-page[data-page="${jump.citation.page}"]`) ?? null;
    const ready =
      state.status === "ready" &&
      scroller !== null &&
      scroller.clientHeight > 0 &&
      node !== null &&
      node.getBoundingClientRect().height > 0;
    const action = jumpAction({ jumpToken: jump.token, appliedToken: appliedJumpRef.current, ready });
    if (action === "idle") return;
    pendingJumpRef.current = jump.token;
    if (action === "wait") return;
    setMissing(null);
    // 引用跳转也是一次显式导航：落点页锚作废，重排跟着这次引用走
    syncAnchorRef.current = nextSyncAnchor({ kind: "navigated" });
    node?.scrollIntoView({ block: "start" });
    if (scroller !== null) markProgrammaticScroll(scroller);
  }, [jump?.token, state.status, size, scales]);

  /**
   * SyncTeX 落点：复用「把页内矩形滚到视口上部三分之一」这同一条几何。矩形是 PDF 点，
   * 页面按该页实际的渲染比例缩放（从页元素实测，不依赖 scales 的派生顺序）——比例算错
   * 就会滚到页首附近然后停住。
   *
   * 与引用跳转共用一条裁决（jumpAction）：源码右键定位时这块面板可能刚被这一下建出来
   * （项目 PDF 原本没开），状态还是 loading、滚动层 0 高、页元素 0 宽——这一拍算不出
   * 比例，也不能算完，先挂着等尺寸 / 缩放到来。旧 effect 只依赖 token+status，页排好
   * 之后不再重跑：目标在第 2 页时落点框画在 y=1328 / 795px 视口外，scrollTop 恒为 0
   * （2026-11 验收）。落地后把 token 记成 applied，之后的重排不再抢滚动条。
   */
  useLayoutEffect(() => {
    if (syncJump === null) return;
    const scroller = scrollRef.current;
    const node = scroller?.querySelector<HTMLElement>(`.pdf-page[data-page="${syncJump.rect.page}"]`) ?? null;
    const pageSize = state.status === "ready" ? state.sizes[syncJump.rect.page - 1] : undefined;
    const nodeWidth = node?.getBoundingClientRect().width ?? 0;
    // 量到的尺寸必须是**当下**的：源码右键定位会同时把面板切到「PDF 单独铺满」，
    // 容器已经变宽、页元素还是按上一拍量到的宽度排的（ResizeObserver 还没回来）。
    // 拿这一拍的宽度算比例，落点是按旧比例算的（实测 409/612 → 滚到 300），
    // 下一拍重排再把人拉回页首。等测量追上容器（size 变了 effect 会重跑）再滚。
    const measuredNow = scroller !== null && Math.abs(scroller.clientWidth - size.width) <= 2;
    const ready =
      scroller !== null &&
      scroller.clientHeight > 0 &&
      measuredNow &&
      node !== null &&
      nodeWidth > 0 &&
      pageSize !== undefined &&
      pageSize.width > 0;
    if (jumpAction({ jumpToken: syncJump.token, appliedToken: appliedSyncRef.current, ready }) !== "scroll") return;
    if (scroller === null || node === null || pageSize === undefined) return;
    appliedSyncRef.current = syncJump.token;
    // 页码立刻记成落点那一页：程序化滚动的 onScroll 要等下一拍才回来，而这一拍之后
    // 还可能再来一次尺寸测量（容器收尾），「重排停在当前页」会拿还停在上一页的页码
    // 把人拉回页首。落点页先定下来，后续重排就停在落点那一页的页首。
    setPage(syncJump.rect.page);
    const scale = nodeWidth / pageSize.width;
    const rect = syncRectStyle(syncJump.rect, scale);
    const pageHeight = node.getBoundingClientRect().height;
    syncAnchorRef.current = nextSyncAnchor({
      kind: "landed",
      page: syncJump.rect.page,
      at: pageHeight > 0 ? rect.top / pageHeight : 0,
    });
    scrollPageRectIntoView(scroller, node, rect);
    markProgrammaticScroll(scroller);
  }, [syncJump?.token, state.status, size, scales]);

  /*
   * 搜索：输入去抖 → 建一次全文语料（惰性）→ 每页命中数 → 默认选中当前页之后的第一处。
   * 语料与页面文本层用的是同一组 getTextContent 选项（见 shared/pdf-quote.ts 顶注释），
   * 所以「计数」与「已渲染页上的高亮」不会各说各话。
   */
  useEffect(() => {
    const trimmed = findQuery.trim();
    if (state.status !== "ready" || trimmed === "") {
      setFind(EMPTY_FIND);
      return;
    }
    let alive = true;
    // 换查询先清空计数：新结果到达前不该拿着上一轮的 counts 决定「跳到哪一页」
    setFind({ query: trimmed, counts: [], active: -1, busy: true, failed: false });
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          let corpus = corpusRef.current;
          if (corpus === null) {
            corpus = await buildSearchCorpus(state.doc);
            if (!alive) return;
            corpusRef.current = corpus;
          }
          const counts = matchCounts(corpus.map((index) => searchIndex(index, trimmed)));
          if (!alive) return;
          const active = firstMatchFrom(counts, pageRef.current);
          setFind({ query: trimmed, counts, active, busy: false, failed: false });
        } catch (cause) {
          if (!alive) return;
          console.error("[pdf] search corpus extraction failed", cause);
          setFind({ query: trimmed, counts: [], active: -1, busy: false, failed: true });
        }
      })();
    }, FIND_DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [findQuery, state]);

  const totalMatches = find.counts.reduce((sum, count) => sum + count, 0);
  const activeMatch = locateMatch(find.counts, find.active);
  /** 当前命中在哪一页。**它是跳转的唯一依据**——只看 find.active 会在「新查询 + 旧计数」
   * 那一拍拿着上一轮的页码滚过去（真机：搜 Chapter 99 停在第 89 页，因为旧计数里
   * 唯一一处在第 89 页）；计数落定后 active 序号没变，那个 effect 也不会再跑。 */
  const activePage = activeMatch === null ? null : activeMatch.page;

  // 选中命中变化：跳到那一页，并把 token 交给页面——rect 算完后精调滚动
  useEffect(() => {
    if (activePage === null) return;
    props.compare?.onPlacing();
    scrollToPage(activePage);
    findTokenRef.current += 1;
    setFindToken(findTokenRef.current);
  }, [activePage, find.active]);

  /**
   * 对照视图：页面比滚动层宽（按版心适宽），横向对齐到版心左缘——否则一屏看到的是左页边距。
   * 只在对照里做；普通阅读的适宽 / 适页页面不比滚动层宽，用不着。
   */
  const alignTextBlock = (scroller: HTMLElement): void => {
    if (compare === null || textBlock === null) return;
    const pageNode = scroller.querySelector<HTMLElement>(".pdf-page");
    const scale = scales[0];
    if (pageNode === null || scale === undefined) return;
    const pageLeft = pageNode.getBoundingClientRect().left - scroller.getBoundingClientRect().left + scroller.scrollLeft;
    // 版心比滚动层窄（宽面板里封顶 100%）时把它放在中间，否则贴左、留一道间隙
    const inset = Math.max(PDF_PAGE_GAP, (scroller.clientWidth - textBlock.width * scale) / 2);
    scroller.scrollLeft = Math.max(0, pageLeft + textBlock.left * scale - inset);
  };

  // 对照视图：缩放变了（含版心算出来、改窗口）之后，把被改那一句重新摆回视口上部三分之一
  useEffect(() => {
    if (compare === null || activePage === null) return;
    compare.onPlacing();
    scrollToPage(activePage);
    findTokenRef.current += 1;
    setFindToken(findTokenRef.current);
  }, [scales]);

  // 对照视图：算正文版心（前四页文字条目的水平并集；论文的版心逐页相同，标题页也在版心里）
  useEffect(() => {
    if (compare === null || state.status !== "ready") {
      setTextBlock(null);
      return;
    }
    let alive = true;
    const doc = state.doc;
    void (async () => {
      const items: { x: number; width: number }[] = [];
      let pageWidth = 0;
      for (let number = 1; number <= Math.min(doc.numPages, 4); number += 1) {
        const page = await doc.getPage(number);
        const [x0 = 0, , x1 = 0] = page.view;
        pageWidth = Math.max(pageWidth, x1 - x0);
        const content = await page.getTextContent();
        for (const item of content.items) {
          if ("str" in item && item.str.trim() !== "") items.push({ x: (item.transform[4] ?? 0) - x0, width: item.width });
        }
      }
      if (alive) setTextBlock(textBlockOf(items, pageWidth));
    })().catch((cause: unknown) => {
      // 算不出版心不是错误：按整页适宽照样能看
      console.warn("[pdf] text block failed", cause);
    });
    return () => {
      alive = false;
    };
  }, [state, compare === null]);

  // 对照视图：滚动层交给外层联动；页码与实际缩放报给共用工具条
  const compareOnScroller = compare?.onScroller;
  useEffect(() => {
    if (compareOnScroller === undefined) return;
    compareOnScroller(state.status === "ready" ? scrollRef.current : null);
    return () => compareOnScroller(null);
  }, [state.status, compareOnScroller]);
  const compareOnStatus = compare?.onStatus;
  useEffect(() => {
    if (compareOnStatus === undefined || state.status !== "ready") return;
    compareOnStatus({ page, pages: state.sizes.length, percent: percentOfScale(scales[page - 1] ?? 1) });
  }, [page, scales, state, compareOnStatus]);

  /**
   * 显式跳页的唯一入口：页码输入、上一页 / 下一页、缩略图、搜索命中都走这里。
   * 跳页是用户表达的新位置——落点页锚随之作废，否则下一次重排会把人拉回落点页
   * （2026-12 独立验收 P3：落点在第 2 页 → 页码改 1 → 改窗口 → 被拉回第 2 页）。
   */
  const scrollToPage = (target: number): void => {
    const node = scrollRef.current;
    if (node === null) return;
    syncAnchorRef.current = nextSyncAnchor({ kind: "navigated" });
    const boxes = measureBoxes();
    node.scrollTop = scrollTopForPage(boxes, target);
    markProgrammaticScroll(node);
    setPage(Math.min(Math.max(1, target), Math.max(1, boxes.length)));
  };

  /**
   * 滚动时更新当前页。**不节流**：一次比较就是 121 次的数组扫描，比一个被浏览器
   * 节流/挂起的 rAF 可靠——窗口被遮挡时 rAF 可能整段时间不跑，而一旦「排队标记」
   * 卡在非零，之后的滚动就再也不更新页码（真机踩过：滚到第 88 页，输入框还停在 120）。
   */
  const onScroll = (): void => {
    const node = scrollRef.current;
    if (node === null) return;
    // 用户自己滚走（任何输入方式）：落点锚作废，重排停在他最后看的那一页
    const now = snapshotScroll(node);
    if (scrollCause(now, expectedScrollRef.current, lastScrollRef.current) === "user") {
      syncAnchorRef.current = nextSyncAnchor({ kind: "user-scrolled" });
    }
    expectedScrollRef.current = null;
    lastScrollRef.current = now;
    // 页码只表示「现在在哪一页」；落点页锚另存（见 syncAnchorRef），不在这里动
    // 参考线在视口 1/4 处：搜索/引用把目标滚到上部三分之一，按上沿判会显示成上一页
    const next = currentPageOf(measureBoxes(), node.scrollTop, node.clientHeight * 0.25);
    setPage((current) => (current === next ? current : next));
  };

  /** 页码输入：回车 / 失焦提交，Esc 放弃；越界夹到 1..N（不弹错，夹一下最省事） */
  const commitPageDraft = (): void => {
    if (pageDraft === null) return;
    const typed = Number.parseInt(pageDraft, 10);
    setPageDraft(null);
    if (!Number.isFinite(typed)) return;
    scrollToPage(typed);
  };

  /** Ctrl+滚轮缩放（触控板捏合也是这条：wheel + ctrlKey）。锚点保持当前阅读位置 */
  useEffect(() => {
    const node = scrollRef.current;
    if (node === null) return;
    const onWheel = (event: WheelEvent): void => {
      // 对照视图的缩放归共用工具条管（两版联动），不写全局偏好
      if (!event.ctrlKey || compare !== null) return;
      event.preventDefault();
      const direction = event.deltaY < 0 ? 1 : -1;
      const base = prefs.zoom === "custom" ? prefs.percent : percentOfScale(scales[pageRef.current - 1] ?? 1);
      updatePrefs({ zoom: "custom", percent: stepPercent(base, direction) });
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [prefs.zoom, prefs.percent, scales]);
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
      </div>
    );
  }
  if (state.status === "too-large") {
    return (
      <div className="file-preview-error">
        <PanelLine>{t.files.tooLarge(formatSize(state.size), formatSize(state.limit))}</PanelLine>
      </div>
    );
  }

  const target = jump?.citation ?? null;
  const totalPages = state.sizes.length;
  const zoomPercent =
    prefs.zoom === "custom" ? clampPercent(prefs.percent) : percentOfScale(scales[page - 1] ?? 1);

  /** n/m 导航：不再手算边界（stepMatch 已把折回与未选中两种情形定死） */
  const moveMatch = (direction: 1 | -1): void => {
    const total = find.counts.reduce((sum, count) => sum + count, 0);
    const next = stepMatch(find.active, total, direction);
    if (next !== find.active) setFind((current) => ({ ...current, active: next }));
  };

  /** 切回适宽 / 适页时把眼前实际比例记进 percent：再按 + 就是从现在的尺寸开始 */
  const setZoomMode = (zoom: PdfZoomMode): void => {
    updatePrefs({ zoom, percent: prefs.zoom === "custom" ? prefs.percent : zoomPercent });
  };


  return (
    <div className="pdf-shell">
      {compare === null && (
      <div className="pdf-toolbar" role="toolbar" aria-label={t.files.pdfAria}>
        {/* 缩略图侧栏开合 */}
        <button
          type="button"
          className="quiet-control pdf-tool"
          aria-pressed={prefs.thumbnails}
          title={t.files.pdfThumbnails}
          aria-label={t.files.pdfThumbnails}
          onClick={() => updatePrefs({ thumbnails: !prefs.thumbnails })}
        >
          <Icon name="list" size={14} />
        </button>

        {/* 翻页 */}
        <div className="pdf-tool-group">
          <button
            type="button"
            className="quiet-control pdf-tool"
            title={t.files.pdfPrevPage}
            aria-label={t.files.pdfPrevPage}
            disabled={page <= 1}
            onClick={() => scrollToPage(page - 1)}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <input
            className="pdf-page-input"
            value={pageDraft ?? String(page)}
            aria-label={t.files.pdfPage(page, totalPages)}
            inputMode="numeric"
            onChange={(event) => setPageDraft(event.target.value)}
            onFocus={(event) => {
              setPageDraft(String(page));
              event.target.select();
            }}
            onBlur={commitPageDraft}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitPageDraft();
              else if (event.key === "Escape") setPageDraft(null);
            }}
          />
          <span className="pdf-page-total">/ {totalPages}</span>
          <button
            type="button"
            className="quiet-control pdf-tool"
            title={t.files.pdfNextPage}
            aria-label={t.files.pdfNextPage}
            disabled={page >= totalPages}
            onClick={() => scrollToPage(page + 1)}
          >
            <Icon name="chevron-right" size={14} />
          </button>
        </div>

        {/* 页内搜索 */}
        <div className="pdf-tool-group pdf-find">
          {!findOpen && findQuery === "" && find.query === "" ? (
            <button
              type="button"
              className="quiet-control pdf-tool"
              title={t.files.pdfFindPlaceholder}
              aria-label={t.files.pdfFindPlaceholder}
              onClick={() => {
                setFindOpen(true);
                requestAnimationFrame(() => findInputRef.current?.focus());
              }}
            >
              <Icon name="search" size={14} />
            </button>
          ) : (
          <>
          <Icon name="search" size={13} className="pdf-find-icon" />
          <input
            ref={findInputRef}
            className="pdf-find-input"
            value={findQuery}
            onBlur={() => {
              if (findQuery === "") setFindOpen(false);
            }}
            placeholder={t.files.pdfFindPlaceholder}
            aria-label={t.files.pdfFindPlaceholder}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                moveMatch(event.shiftKey ? -1 : 1);
              } else if (event.key === "Escape") {
                setFindQuery("");
                setFindOpen(false);
              }
            }}
          />
          {find.busy ? (
            <Icon name="loader-circle" size={12} spin />
          ) : find.failed ? (
            <span className="pdf-find-count danger">{t.files.pdfFindFailed}</span>
          ) : find.query === "" ? null : totalMatches === 0 ? (
            <span className="pdf-find-count">{t.files.pdfFindNone}</span>
          ) : (
            <span className="pdf-find-count">
              {t.files.pdfFindCount((find.active < 0 ? 0 : find.active) + 1, totalMatches)}
            </span>
          )}
          {totalMatches > 0 && (
            <>
              <button
                type="button"
                className="quiet-control pdf-tool"
                title={t.files.pdfFindPrev}
                aria-label={t.files.pdfFindPrev}
                onClick={() => moveMatch(-1)}
              >
                <Icon name="chevron-up" size={13} />
              </button>
              <button
                type="button"
                className="quiet-control pdf-tool"
                title={t.files.pdfFindNext}
                aria-label={t.files.pdfFindNext}
                onClick={() => moveMatch(1)}
              >
                <Icon name="chevron-down" size={13} />
              </button>
            </>
          )}
          </>
          )}
        </div>

        {/* 缩放：± 与适宽 / 适页。百分比永远显示「真正画出来的比例」 */}
        <div className="pdf-tool-group pdf-zoom">
          <button
            type="button"
            className="quiet-control pdf-tool"
            title={t.files.pdfZoomOut}
            aria-label={t.files.pdfZoomOut}
            disabled={prefs.zoom === "custom" && prefs.percent <= PDF_PERCENT_MIN}
            onClick={() => updatePrefs({ zoom: "custom", percent: stepPercent(zoomPercent, -1) })}
          >
            <Icon name="zoom-out" size={14} />
          </button>
          <span className="pdf-zoom-percent">{zoomPercent}%</span>
          <button
            type="button"
            className="quiet-control pdf-tool"
            title={t.files.pdfZoomIn}
            aria-label={t.files.pdfZoomIn}
            disabled={prefs.zoom === "custom" && prefs.percent >= PDF_PERCENT_MAX}
            onClick={() => updatePrefs({ zoom: "custom", percent: stepPercent(zoomPercent, 1) })}
          >
            <Icon name="zoom-in" size={14} />
          </button>
          <button
            type="button"
            className="quiet-control pdf-tool"
            aria-pressed={prefs.zoom === "fit-width"}
            title={t.files.pdfFitWidth}
            aria-label={t.files.pdfFitWidth}
            onClick={() => setZoomMode("fit-width")}
          >
            <Icon name="maximize" size={14} />
          </button>
          <button
            type="button"
            className="quiet-control pdf-tool"
            aria-pressed={prefs.zoom === "fit-page"}
            title={t.files.pdfFitPage}
            aria-label={t.files.pdfFitPage}
            onClick={() => setZoomMode("fit-page")}
          >
            <Icon name="file" size={14} />
          </button>
        </div>

        {props.toolbarEnd !== undefined && (
          <div className="pdf-tool-group pdf-file-actions">{props.toolbarEnd}</div>
        )}

        {/* 批注：与 tex 的大纲同一个形态——按钮开、按钮关，列表是右侧一条竖栏。
            有批注时按钮上带条数；一条都没有也留着（先看空态说明，再决定写不写） */}
        {props.pdfAnnotations != null && (
          <div className="pdf-tool-group">
            <button
              type="button"
              className="quiet-control pdf-tool pdf-annot-toggle"
              aria-expanded={annotationsOpen}
              title={
                props.pdfAnnotations.items.length === 0
                  ? t.pdfAnnotations.toggleTip
                  : `${t.pdfAnnotations.toggleTip} · ${t.pdfAnnotations.count(props.pdfAnnotations.items.length)}`
              }
              aria-label={t.pdfAnnotations.toggleTip}
              onClick={() => {
                if (!annotationsOpen) props.pdfAnnotations?.onOpen();
                setAnnotationsOpen((open) => !open);
              }}
            >
              {/* 角标而不是「图标后面跟个数字」：工具条按钮是方形图标位，数字写在外面
                  会把键挤宽、两三位数还会跟相邻按钮贴住；角标形状与右栏未读角标同一套
                  （.rail-badge 的语法），宽度随位数长、99 以上收成「99+」 */}
              <span className="pdf-annot-toggle-icon">
                <Icon name="message-square" size={14} />
                {props.pdfAnnotations.items.length > 0 && (
                  <span className="pdf-annot-badge" aria-hidden="true">
                    {props.pdfAnnotations.items.length > 99 ? "99+" : props.pdfAnnotations.items.length}
                  </span>
                )}
              </span>
            </button>
          </div>
        )}
      </div>
      )}

      <div className="pdf-body">
        {prefs.thumbnails && compare === null && (
          <PdfThumbnails
            doc={state.doc}
            sizes={state.sizes}
            current={page}
            label={t.files.pdfThumbnails}
            onSelect={(target) => scrollToPage(target)}
          />
        )}

        <div
          className="pdf-view"
          ref={scrollRef}
          onScroll={onScroll}
          data-compare-zoom={compare?.zoom.mode}
        >
          {missing !== null && (
            <div className="pdf-view-notice">
              <PanelLine>{t.files.citeNotFound(missing)}</PanelLine>
            </div>
          )}
          {state.sizes.map((item, i) => {
            const number = i + 1;
            const scale = scales[i] ?? 1;
            const activeMatchOnPage =
              activeMatch !== null && activeMatch.page === number ? activeMatch.ordinal : null;
            return (
              <PdfPage
                key={number}
                doc={state.doc}
                number={number}
                scale={scale}
                width={item.width * scale}
                height={item.height * scale}
                active={visible.has(number) && size.width > 0}
                highlight={target !== null && target.page === number ? target : null}
                highlightToken={target !== null && target.page === number ? (jump?.token ?? null) : null}
                sync={syncJump !== null && syncJump.rect.page === number ? syncJump : null}
                {...(props.onLocate === undefined ? {} : { onLocate: props.onLocate })}
                findQuery={find.query}
                findOrdinal={activeMatchOnPage}
                findToken={findToken}
                highlightTone={props.highlightTone}
                onFindRect={(token, rect) => {
                  if (token !== findTokenRef.current || activeMatch === null) return;
                  const scroller = scrollRef.current;
                  const pageNode = scroller?.querySelector<HTMLElement>(`.pdf-page[data-page="${activeMatch.page}"]`);
                  if (scroller == null || pageNode == null) return;
                  if (rect === null) {
                    // 文本层里找不到这一处（语料与页面内容不同步）：留在页顶，不猜位置
                    scroller.scrollTop = scrollTopForPage(measureBoxes(), activeMatch.page);
                    markProgrammaticScroll(scroller);
                    compare?.onMatchShown();
                    return;
                  }
                  scrollPageRectIntoView(scroller, pageNode, rect);
                  alignTextBlock(scroller);
                  markProgrammaticScroll(scroller);
                  compare?.onMatchShown();
                }}
                onHighlight={(rects) => {
                  const token = pendingJumpRef.current;
                  if (token === null || jump === null || token !== jump.token) return;
                  pendingJumpRef.current = null;
                  // 落点定案：这一跳之后不再跟重排（缩放 / 拖分栏）抢滚动条
                  appliedJumpRef.current = jump.token;
                  if (rects === null) {
                    setMissing(number);
                    return;
                  }
                  const first = rects[0];
                  const scroller = scrollRef.current;
                  const page = scroller?.querySelector<HTMLElement>(`.pdf-page[data-page="${number}"]`);
                  if (first === undefined || scroller == null || page == null) return;
                  // 高亮落到视口上部三分之一：上方留一点上下文，下方留出读完整段的空间
                  scrollPageRectIntoView(scroller, page, first);
                  markProgrammaticScroll(scroller);
                }}
              />
            );
          })}
        </div>
        {props.pdfAnnotations != null && (
          <PdfAnnotations containerRef={scrollRef} onSave={props.pdfAnnotations.onSave} onQuote={props.onQuote} />
        )}
        {props.pdfAnnotations != null && annotationsOpen && (
          <PdfAnnotationRail
            items={props.pdfAnnotations.items}
            onJump={props.pdfAnnotations.onJump}
            onRemove={props.pdfAnnotations.onRemove}
            onClose={() => setAnnotationsOpen(false)}
            onHandAll={props.pdfAnnotations.onHandAll}
            onHand={props.pdfAnnotations.onHand}
          />
        )}
      </div>
    </div>
  );
}

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** 全文语料：每页一份索引。只在第一次搜索时建，之后换查询只重数不重建 */
async function buildSearchCorpus(doc: PDFDocumentProxy): Promise<PageTextIndex[]> {
  const out: PageTextIndex[] = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number);
    // 与 TextLayer 同一组选项（shared/pdf-quote.ts 顶注释）：不开 normalization，
    // 条目串与渲染出来的 span 一一对应
    const content = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
    const items = content.items.flatMap((item) => ("str" in item ? [item.str] : []));
    out.push(indexPageText(items.map((str) => ({ str }))));
  }
  return out;
}

function snapshotScroll(node: HTMLElement): ScrollSnapshot {
  return {
    top: node.scrollTop,
    scrollHeight: node.scrollHeight,
    clientHeight: node.clientHeight,
    clientWidth: node.clientWidth,
  };
}

/**
 * 把页内的一块矩形滚到视口上部三分之一。**用 getBoundingClientRect 的差值算**：
 * `page.offsetTop` 是相对最近的定位祖先（这里是 .files-panel-layout），不是滚动层，
 * 直接拿它当 scrollTop 会差掉工具栏与页头那一截。
 */
function scrollPageRectIntoView(
  scroller: HTMLElement,
  page: HTMLElement,
  rect: { top: number },
): void {
  const pageTop = page.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTop = pageTop + rect.top - scroller.clientHeight / 3;
}

/** 文本层上的一段源区间 → 页面内的矩形（按行合并）。引用高亮与搜索高亮共用 */
function rectsForSpan(layer: TextLayer, page: HTMLElement, span: SourceSpan): PageRect[] {
  const origin = page.getBoundingClientRect();
  const raw: PageRect[] = [];
  const range = document.createRange();
  for (let run = span.startRun; run <= span.endRun; run++) {
    const node = layer.textDivs[run]?.firstChild;
    // 空条目（hasText false）不进 DOM，没有文本节点
    if (node == null || node.nodeType !== Node.TEXT_NODE) continue;
    const length = node.textContent?.length ?? 0;
    range.setStart(node, run === span.startRun ? Math.min(span.startOffset, length) : 0);
    range.setEnd(node, run === span.endRun ? Math.min(span.endOffset, length) : length);
    for (const rect of range.getClientRects()) {
      raw.push({ left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height });
    }
  }
  return mergeLineRects(raw);
}

/**
 * 一页：固定尺寸的占位（滚动条长度从一开始就是对的），active 时挂 canvas 与文本层。
 * 高亮在文本层渲染完成后算：用 DOM Range 量出原文在各 span 里的矩形（span 被 pdf.js
 * 用 scaleX 拉到与 canvas 上的字形等宽，Range 的矩形已含变换），按行合并后画成覆盖层。
 */
function PdfPage(props: {
  doc: PDFDocumentProxy;
  number: number;
  scale: number;
  width: number;
  height: number;
  active: boolean;
  highlight: PdfCitation | null;
  /** 跳转 token：同一条引用再点一次，高亮要重新算一遍、重新回报（父组件据此再滚一次） */
  highlightToken: number | null;
  /** 生效的搜索查询（空 = 没在搜）。本页的命中按自己的文本层重搜，与计数同参数 */
  findQuery: string;
  /** 本页上「当前那一处」的序号（0 基）；不在本页 / 没有选中时为 null */
  findOrdinal: number | null;
  findToken: number;
  /** 当前命中的矩形算完（null = 本页文本层里找不到）；token 用来丢掉旧回报 */
  /** 搜索高亮色调：red = 改前、green = 改后（见 PdfView） */
  highlightTone?: "red" | "green";
  onFindRect: (token: number, rect: PageRect | null) => void;
  /** 高亮算完（null = 本页文本层里找不到这段） */
  onHighlight: (rects: { left: number; top: number; width: number; height: number }[] | null) => void;  /** SyncTeX 落点（本页才有值）：画一个短暂的框 */
  sync: PdfSyncJump | null;
  /** 双击 / Ctrl+单击反查源码；缺席 = 这份 PDF 不接反查 */
  onLocate?: (point: { page: number; x: number; y: number }) => void;
}) {
  const { doc, number, scale, active, highlight, findQuery } = props;
  const pageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const [layer, setLayer] = useState<TextLayer | null>(null);
  const [rects, setRects] = useState<PageRect[]>([]);
  const [findRects, setFindRects] = useState<{ rect: PageRect; active: boolean }[]>([]);
  const onHighlightRef = useRef(props.onHighlight);
  onHighlightRef.current = props.onHighlight;
  const onFindRectRef = useRef(props.onFindRect);
  onFindRectRef.current = props.onFindRect;

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    const text = textRef.current;
    if (canvas === null || text === null) return;
    let cancelled = false;
    let renderTask: { cancel: () => void } | null = null;
    let textLayer: TextLayer | null = null;
    void (async () => {
      const page = await doc.getPage(number);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      const task = page.render({
        canvas,
        viewport,
        ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
      });
      renderTask = task;
      text.replaceChildren();
      textLayer = new TextLayer({
        // 与 agent 侧 cite_pdf 同一组参数（shared/pdf-quote.ts 顶注释）
        textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
        container: text,
        viewport,
      });
      await Promise.all([task.promise, textLayer.render()]);
      if (!cancelled) setLayer(textLayer);
    })().catch((cause: unknown) => {
      if (cause instanceof RenderingCancelledException || cancelled) return;
      // 单页渲染失败不掀翻整份预览：这一页留白，其余页照常
      console.error(`[pdf] page ${number} failed to render`, cause);
    });
    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      setLayer(null);
      setRects([]);
      setFindRects([]);
      // 释放位图：离开视口的页不该继续占着几 MB 的 canvas 内存
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [active, doc, number, scale]);

  // 引用高亮
  useEffect(() => {
    if (layer === null || highlight === null) {
      setRects([]);
      return;
    }
    const page = pageRef.current;
    if (page === null) return;
    const span = locateCitation(layer.textContentItemsStr, highlight);
    if (span === null) {
      setRects([]);
      onHighlightRef.current(null);
      return;
    }
    const merged = rectsForSpan(layer, page, span);
    setRects(merged);
    onHighlightRef.current(merged.length > 0 ? merged : null);
  }, [layer, highlight, props.highlightToken]);

  /** 双击或 Ctrl/Cmd+单击：点击处（CSS px）→ PDF 点。普通单击不拦，文字照常选 */
  const locate = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (props.onLocate === undefined) return;
    const doubleClick = event.type === "dblclick";
    if (!doubleClick && !(event.ctrlKey || event.metaKey)) return;
    const box = pageRef.current?.getBoundingClientRect();
    if (box === undefined) return;
    const point = clickToPdfPoint(
      { left: box.left, top: box.top, width: box.width, height: box.height },
      scale,
      event.clientX,
      event.clientY,
    );
    if (point === null) return;
    props.onLocate({ page: props.number, x: point.x, y: point.y });
  };
  // 搜索高亮：本页所有命中都画，当前那一处颜色更重
  useEffect(() => {
    const page = pageRef.current;
    if (layer === null || findQuery === "" || page === null) {
      setFindRects([]);
      if (findQuery === "") return;
      return;
    }
    // 本页只建一次索引：计数与高亮用同一把尺子，也省掉重复的归一化
    const index = indexPageText(layer.textContentItemsStr.map((str) => ({ str })));
    const matches = searchIndex(index, findQuery);
    const painted: { rect: PageRect; active: boolean }[] = [];
    let activeRect: PageRect | null = null;
    matches.forEach((match, ordinal) => {
      const span = sourceSpan(index, match.start, match.end);
      if (span === null) return;
      const merged = rectsForSpan(layer, page, span);
      const isActive = props.findOrdinal === ordinal;
      if (isActive) activeRect = merged[0] ?? null;
      for (const rect of merged) painted.push({ rect, active: isActive });
    });
    setFindRects(painted);
    if (props.findOrdinal !== null) onFindRectRef.current(props.findToken, activeRect);
  }, [layer, findQuery, props.findOrdinal, props.findToken]);

  return (
    <div
      ref={pageRef}
      className="pdf-page"
      data-page={number}
      data-synctex={props.onLocate === undefined ? undefined : "on"}
      onClick={locate}
      onDoubleClick={locate}
      style={{
        width: props.width,
        height: props.height,
        marginBottom: PDF_PAGE_GAP,
        // 文本层按这个系数排版（pdf.js 的 TextLayer 用 CSS 变量算字号与尺寸）
        "--total-scale-factor": String(scale),
      } as CSSProperties}
    >
      {active && (
        <>
          <canvas ref={canvasRef} className="pdf-page-canvas" />
          <div ref={textRef} className="textLayer" />
          {findRects.map((mark, i) => (
            <div
              key={`find-${i}`}
              className={`pdf-find-mark${mark.active ? " active" : ""}`}
              data-tone={props.highlightTone ?? null}
              style={{
                left: mark.rect.left,
                top: mark.rect.top,
                width: mark.rect.width,
                height: mark.rect.height,
              }}
            />
          ))}
          {rects.map((rect, i) => (
            <div
              key={`cite-${i}`}
              className="pdf-cite-mark"
              style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
            />
          ))}
          {/* SyncTeX 落点：key 绑 token，同一行再查一次也重放淡出动画 */}
          {props.sync !== null && (
            <div
              key={`sync:${props.sync.token}`}
              className="pdf-sync-mark"
              style={syncRectStyle(props.sync.rect, scale)}
            />
          )}
        </>
      )}
    </div>
  );
}

/**
 * 缩略图侧栏：每页一张小 canvas，按侧栏内的可见性懒渲染（100 页的文档不能一开
 * 就画 100 张位图）。点击滚到那一页；当前页有 accent 描边。
 */
function PdfThumbnails(props: {
  doc: PDFDocumentProxy;
  sizes: { width: number; height: number }[];
  current: number;
  label: string;
  onSelect: (page: number) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    const root = listRef.current;
    if (root === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const number = Number((entry.target as HTMLElement).dataset["page"]);
            if (entry.isIntersecting) next.add(number);
            else next.delete(number);
          }
          return next;
        });
      },
      { root, rootMargin: "200% 0px" },
    );
    for (const node of root.querySelectorAll<HTMLElement>(".pdf-thumb")) observer.observe(node);
    return () => observer.disconnect();
  }, [props.doc]);

  // 当前页滚到侧栏可见处（翻页之后缩略图跟着走）
  useEffect(() => {
    const list = listRef.current;
    const node = list?.querySelector<HTMLElement>(`.pdf-thumb[data-page="${props.current}"]`);
    if (list == null || node == null) return;
    // 自己算滚动量而不是 scrollIntoView：后者会把面板外层也一起滚一段
    const top = node.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + node.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + node.offsetHeight - list.clientHeight;
    }
  }, [props.current]);

  return (
    <div className="pdf-thumbs" ref={listRef} aria-label={props.label}>
      {props.sizes.map((size, i) => {
        const number = i + 1;
        return (
          <PdfThumb
            key={number}
            doc={props.doc}
            number={number}
            width={size.width}
            height={size.height}
            active={props.current === number}
            render={visible.has(number)}
            onSelect={() => props.onSelect(number)}
          />
        );
      })}
    </div>
  );
}

function PdfThumb(props: {
  doc: PDFDocumentProxy;
  number: number;
  width: number;
  height: number;
  active: boolean;
  render: boolean;
  onSelect: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scale = THUMB_WIDTH / props.width;
  const height = Math.round(props.height * scale);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!props.render || canvas === null) return;
    let cancelled = false;
    let task: { cancel: () => void } | null = null;
    void (async () => {
      const page = await props.doc.getPage(props.number);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      const renderTask = page.render({
        canvas,
        viewport,
        ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
      });
      task = renderTask;
      await renderTask.promise;
    })().catch((cause: unknown) => {
      if (cause instanceof RenderingCancelledException || cancelled) return;
      console.error(`[pdf] page ${props.number} failed to render its thumbnail`, cause);
    });
    return () => {
      cancelled = true;
      task?.cancel();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [props.doc, props.number, props.render, scale]);

  return (
    <button
      type="button"
      className={`pdf-thumb${props.active ? " active" : ""}`}
      data-page={props.number}
      aria-current={props.active ? "page" : undefined}
      title={String(props.number)}
      onClick={props.onSelect}
    >
      <span className="pdf-thumb-frame" style={{ height }}>
        {props.render && <canvas ref={canvasRef} className="pdf-thumb-canvas" />}
      </span>
      <span className="pdf-thumb-number">{props.number}</span>
    </button>
  );
}
