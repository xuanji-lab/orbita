import { useEffect, useRef, useState } from "react";
import { Icon } from "../../shell/Icon";
import { SplitHandle } from "../../shell/SplitHandle";
import { clampPptxPagesWidth } from "../../shell/split-limits.ts";
import { PPTX_PAGES_WIDTH } from "@shared/settings";
import { PanelButton, PanelLine } from "../../shell/RightPanel";
import { api } from "../../api";
import { useLocale, useT } from "../../locale.ts";
import { failMessage } from "../../fail-message.ts";
import { formatSize } from "../files/tree-view";
import type { FileListRequest } from "@shared/files";
import { PPTX_SLIDE_TEXT_LIMIT, type PptxParagraph, type PptxPreview, type PptxSlide } from "@shared/pptx";
import type { TextQuote } from "@shared/quote";
import {
  OfficeChangesPanel,
  OfficeModeChips,
  OfficePreview,
  OfficeUnavailableNotice,
  useOfficeChanged,
  useOfficeStatus,
} from "../office/OfficePreview.tsx";
import { bumpOfficeReload, OFFICE_RELOAD_INITIAL, type OfficeReloadState } from "../office/reload.ts";

/**
 * `.pptx` 只读大纲（契约在 `shared/pptx.ts`）。
 *
 * **不画幻灯片**：没有可靠的纯 JS 渲染器，照 HTML 硬画一版（版式错、字体错、图没有）
 * 用户会以为原文件坏了。这里只回答「这份演示文稿有哪几页、每页讲了什么」：左边页列表
 * （第 N 页 · 版式名），右边该页的大纲（标题 / 多级要点 / 表格 / 备注）。真正的排版
 * 交给 PowerPoint / WPS —— 顶部那个「用默认应用打开」。
 *
 * 没有任何编辑入口：主进程那条通道只有读，这里也没有输入控件。
 */
export function PptxView(props: {
  request: FileListRequest;
  /** 面板头部的刷新按钮：同一个文件重读（agent 可能刚改过它） */
  reloadToken: number;
  /** 用系统默认应用打开（与空态那个按钮同一个动作，由 FilePreviewPane 给） */
  onOpenDefault: () => void;
  /** 点形状 / 表格 / 图表出的标注进输入框（Office 渲染视图里；缺席 = 只显示、不引用） */
  onQuote?: (quote: TextQuote) => void;
  /** 页列表宽度（settings.pptxPagesWidth）；缺席 = 184 */
  pagesWidth?: number;
  /** 页列表拖动结束落盘（拖动中只改本地） */
  onPagesWidthCommit?: (width: number) => void;
}) {
  const t = useT();
  const { request } = props;
  // Office 渲染（OfficeCLI）可用时默认看图；不可用 / 渲染失败 → 大纲
  const office = useOfficeStatus();
  const canRender = office?.available === true;
  const [mode, setMode] = useState<"render" | "outline">("render");
  /** 渲染与大纲各一个刷新令牌：编辑 / 回退 / 手动刷新都两边 +1（见 office/reload.ts） */
  const [reload, setReload] = useState<OfficeReloadState>(OFFICE_RELOAD_INITIAL);
  const shownMode = canRender && mode === "render" ? "render" : "outline";
  const state = usePptxPreview(request, props.reloadToken + reload.data);
  // agent 改了一份文件（edit_office / 回退）：大纲也重读（同 XlsxView）
  useOfficeChanged(request.dir, () => setReload(bumpOfficeReload));
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLElement | null>(null);

  // 换文件：回到第一页（页号对另一份演示文稿没有意义）
  useEffect(() => setActive(0), [request.root, request.dir]);

  const deck = state.data?.kind === "deck" ? state.data : null;
  const index = deck === null ? 0 : Math.min(active, deck.slides.length - 1);
  const slide = deck?.slides[index];

  /**
   * 页列表宽（只有大纲视图才有这一栏）：拖动中只改本地，松手才落 settings；
   * 容器 <420 时 CSS 转上下堆叠、把手隐藏，这里不需要知道宽度。
   */
  const [livePagesWidth, setLivePagesWidth] = useState<number | null>(null);
  const committedPagesWidth = props.pagesWidth;
  useEffect(() => {
    setLivePagesWidth(null);
  }, [committedPagesWidth]);
  const pagesWidth = clampPptxPagesWidth(livePagesWidth ?? committedPagesWidth ?? PPTX_PAGES_WIDTH.default);
  /** 拖动起点：此刻实际的列表宽 */
  const pagesDragFrom = useRef<number>(pagesWidth);
  const commitPagesWidth = props.onPagesWidthCommit;

  // roving tabindex：300 个分页键不该全在 Tab 序里。Tab 只停在当前页，
  // ↑↓ / Home / End 在列表内移动选中并带着焦点走（与常见 tablist 一致）
  const moveTo = (target: number): void => {
    if (deck === null) return;
    const next = Math.max(0, Math.min(deck.slides.length - 1, target));
    setActive(next);
    listRef.current?.querySelectorAll<HTMLButtonElement>(".pptx-slide-row")[next]?.focus();
  };
  const onSlideKey = (event: React.KeyboardEvent<HTMLButtonElement>, current: number): void => {
    if (deck === null) return;
    const target =
      event.key === "ArrowDown" ? current + 1 :
      event.key === "ArrowUp" ? current - 1 :
      event.key === "Home" ? 0 :
      event.key === "End" ? deck.slides.length - 1 :
      null;
    if (target === null) return;
    event.preventDefault();
    moveTo(target);
  };

  /**
   * 大纲视图（数据半边）。**不再 early-return 整个组件**：渲染视图由外层单独持有，
   * 大纲读一次文件不该把正在显示的 iframe 一起卸载（2026-11-17 验收：回退后空白）。
   */
  const outline = (): React.ReactNode => {
    if (state.error !== null) {
      return (
        <div className="file-preview-error">
          <PanelLine danger>{state.error}</PanelLine>
        </div>
      );
    }
    const data = state.data;
    if (data === null) {
      return (
        <div className="file-preview-loading">
          <Icon name="loader-circle" size={14} spin />
          {t.common.loading}
        </div>
      );
    }
    if (data.kind === "too-large") {
      return (
        <div className="file-preview-empty">
          <Icon name="presentation" size={24} style={{ color: "var(--color-text-tertiary)" }} />
          <PanelLine>{t.files.tooLarge(formatSize(data.size), formatSize(data.limit))}</PanelLine>
          <OpenDefaultButton onClick={props.onOpenDefault} />
        </div>
      );
    }
    if (data.kind === "unreadable") {
      const message =
        data.reason === "password"
          ? t.files.pptxPassword
          : data.reason === "timeout"
            ? t.files.pptxTimeout
            : data.reason === "complex"
              ? t.files.pptxComplex
              : t.files.pptxBroken;
      return (
        <div className="file-preview-empty">
          <Icon name="presentation" size={24} style={{ color: "var(--color-text-tertiary)" }} />
          <PanelLine>{message}</PanelLine>
          {/* 技术副行：解压 / 解析失败的原文，读得懂的人据此判断是不是文件本身坏了 */}
          <p className="pptx-detail" title={data.detail}>
            {data.detail}
          </p>
          <OpenDefaultButton onClick={props.onOpenDefault} />
        </div>
      );
    }
    if (data.slides.length === 0) {
      // 0 页有两种：真空演示文稿 / 第一页就超出解析成本（构造包）。
      // 后者不能说「没有幻灯片」——文件里有页，只是大纲读不动。
      const budgetBlocked = data.budgetLimited && data.slideCount > 0;
      return (
        <div className="file-preview-empty">
          <Icon name="presentation" size={24} style={{ color: "var(--color-text-tertiary)" }} />
          <PanelLine>
            {budgetBlocked ? t.files.pptxBudgetLimited(0, data.slideCount) : t.files.pptxEmpty}
          </PanelLine>
          <OpenDefaultButton onClick={props.onOpenDefault} />
        </div>
      );
    }
    if (slide === undefined) return null;
    return (
      <div className="pptx-split">
        {/* 页列表：页码 + 版式名是定位用的坐标，标题是「这页在讲什么」 */}
        <nav
          className="pptx-slide-list"
          aria-label={t.files.pptxSlides}
          ref={listRef}
          style={{ "--pptx-pages-w": `${pagesWidth}px` } as React.CSSProperties}
        >
          {data.slides.map((item, itemIndex) => (
            <button
              key={`${item.number}:${itemIndex}`}
              type="button"
              className="option-row pptx-slide-row"
              aria-pressed={itemIndex === index}
              tabIndex={itemIndex === index ? 0 : -1}
              onClick={() => setActive(itemIndex)}
              onKeyDown={(event) => onSlideKey(event, itemIndex)}
            >
              <span className="pptx-slide-label">
                {t.files.pptxSlideLabel(item.number, item.layoutName)}
                {item.hidden && <span className="pptx-slide-hidden">{t.files.pptxHidden}</span>}
              </span>
              <span className="pptx-slide-title">{item.title === "" ? t.files.pptxUntitled : item.title}</span>
            </button>
          ))}
        </nav>
        {/* 页列表 ↔ 大纲的拆分条：容器 <420 转上下堆叠时由 CSS 隐藏（.pptx-pages-handle） */}
        {commitPagesWidth !== undefined && (
          <SplitHandle
            orientation="vertical"
            className="pptx-pages-handle"
            label={t.files.pptxPagesHandle}
            onDragStart={() => {
              pagesDragFrom.current = pagesWidth;
            }}
            onDrag={(delta) =>
              setLivePagesWidth(clampPptxPagesWidth(pagesDragFrom.current + delta))
            }
            onDragEnd={(delta) => {
              const next = clampPptxPagesWidth(pagesDragFrom.current + delta);
              setLivePagesWidth(next);
              commitPagesWidth(next);
            }}
            onStep={(delta) => {
              const next = clampPptxPagesWidth(pagesWidth + delta);
              setLivePagesWidth(next);
              commitPagesWidth(next);
            }}
            onEdge={(edge) => {
              const next = edge === "min" ? PPTX_PAGES_WIDTH.min : PPTX_PAGES_WIDTH.max;
              setLivePagesWidth(next);
              commitPagesWidth(next);
            }}
            onReset={() => {
              setLivePagesWidth(null);
              commitPagesWidth(PPTX_PAGES_WIDTH.default);
            }}
          />
        )}
        <section className="pptx-outline" aria-label={t.files.pptxOutline}>
          <h2 className="pptx-outline-title">
            {slide.title === "" ? t.files.pptxUntitled : slide.title}
          </h2>
          <OutlineBody slide={slide} />
          {slide.pictureCount > 0 && (
            <p className="pptx-note">
              <Icon name="image" size={12} />
              {t.files.pptxPictures(slide.pictureCount)}
            </p>
          )}
          {slide.truncated && (
            <p className="pptx-note">
              <Icon name="info" size={12} />
              {t.files.pptxTextTruncated(PPTX_SLIDE_TEXT_LIMIT)}
            </p>
          )}
        </section>
      </div>
    );
  };

  return (
    <div className="pptx-view">
      <div className="pptx-toolbar">
        {canRender && (
          <OfficeModeChips
            mode={mode === "render" ? "render" : "data"}
            onChange={(next) => setMode(next === "render" ? "render" : "outline")}
            dataLabel={t.office.modeOutline}
          />
        )}
        <span className="pptx-toolbar-title">
          {t.files.pptxSlides}
          {deck !== null && <span className="pptx-count">{deck.slideCount}</span>}
        </span>
        <div className="pptx-toolbar-actions">
          <PanelButton onClick={props.onOpenDefault}>
            <Icon name="external-link" size={14} />
            {t.files.openDefault}
          </PanelButton>
        </div>
      </div>
      {canRender && (
        <OfficeChangesPanel
          request={request}
          reloadToken={props.reloadToken + reload.render}
          onReverted={() => {
            // 回退 = 一次文件变化：两边令牌 +1，模式不动（正看着渲染视图就原地重渲染）
            setReload(bumpOfficeReload);
          }}
        />
      )}
      {shownMode === "render" ? (
        <OfficePreview
          request={request}
          format="pptx"
          reloadToken={props.reloadToken + reload.render}
          onFallback={() => setMode("outline")}
          {...(props.onQuote === undefined ? {} : { onQuote: props.onQuote })}
        />
      ) : (
        outline()
      )}
      <div className="pptx-footer">
        <span className="pptx-notice">
          <Icon name="lock" size={11} />
          {t.files.pptxReadOnly}
        </span>
        {deck !== null && deck.truncated && (
          <span className="pptx-notice">
            {deck.budgetLimited
              ? t.files.pptxBudgetLimited(deck.slides.length, deck.slideCount)
              : t.files.pptxDeckTruncated(deck.slides.length, deck.slideCount)}
          </span>
        )}
      </div>
      {office !== null && !canRender && <OfficeUnavailableNotice status={office} fallback="outline" />}
    </div>
  );
}

function OpenDefaultButton(props: { onClick: () => void }) {
  const t = useT();
  return (
    <PanelButton onClick={props.onClick}>
      <Icon name="external-link" size={14} />
      {t.files.openDefault}
    </PanelButton>
  );
}

/**
 * 正文 / 表格 / 备注三个分区。要点按 `level` 缩进（PowerPoint 的九级），项目符号
 * 由 `bullet` 决定——**不替原稿补符号**：纯文本框里的段落本来就没有点。
 */
function OutlineBody(props: { slide: PptxSlide }) {
  const t = useT();
  const { slide } = props;
  const empty =
    slide.title === "" && slide.body.length === 0 && slide.tables.length === 0 && slide.notes === "";
  return (
    <>
      {slide.body.length > 0 && (
        <div className="pptx-body">
          {slide.body.map((paragraph, index) => (
            <BodyLine key={index} paragraph={paragraph} />
          ))}
        </div>
      )}
      {slide.tables.map((table, tableIndex) => (
        <section className="pptx-section" key={tableIndex}>
          <h3 className="pptx-section-label">
            <Icon name="layout-grid" size={12} />
            {t.files.pptxTables}
          </h3>
          <div className="pptx-table-wrap">
            <table className="pptx-table">
              <tbody>
                {table.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {slide.notes !== "" && (
        <section className="pptx-section">
          <h3 className="pptx-section-label">
            <Icon name="notebook-pen" size={12} />
            {t.files.pptxNotes}
          </h3>
          <p className="pptx-notes">{slide.notes}</p>
        </section>
      )}
      {empty && <p className="pptx-empty-line">{t.files.pptxEmptySlide}</p>}
    </>
  );
}

function BodyLine(props: { paragraph: PptxParagraph }) {
  const { paragraph } = props;
  return (
    <div
      className="pptx-line"
      data-level={paragraph.level}
      style={paragraph.level === 0 ? undefined : { paddingLeft: `${paragraph.level * 16}px` }}
    >
      {paragraph.bullet && <span className="pptx-bullet" aria-hidden="true" />}
      <span className="pptx-line-text">{paragraph.text}</span>
    </div>
  );
}

type PptxState = {
  /** 最近一次成功的回执：重拉期间**留着旧的**，不把整个视图换成「正在载入」 */
  data: PptxPreview | null;
  loading: boolean;
  error: string | null;
};

/**
 * 预览的数据半边：文件 / 刷新 token 变就重拉。竞态按 token 丢弃过期响应——切换两个
 * 文件时，先发的晚回也不会盖掉后发的结果。
 *
 * **旧数据不清空**：agent 改完 / 回退会让渲染视图与大纲同时重读；大纲这边一清空，
 * PptxView 的古代码会整块换成「正在载入」，把正在显示的渲染 iframe 一起卸载
 * （2026-11-17 验收：回退后渲染视图空白）。保留旧数据，只有第一次打开才是 loading。
 */
function usePptxPreview(request: FileListRequest, reloadToken: number): PptxState {
  const t = useT();
  const locale = useLocale();
  const [state, setState] = useState<PptxState>({ data: null, loading: true, error: null });
  const token = useRef(0);
  const { sessionId, workspaceId, extraWorkspaceId, root, dir } = request;
  const extra = extraWorkspaceId ?? null;
  useEffect(() => {
    const id = ++token.current;
    setState((prev) => ({ data: prev.data, loading: true, error: null }));
    api.files
      .readPptx({ sessionId, workspaceId, ...(extra === null ? {} : { extraWorkspaceId: extra }), root, dir })
      .then((data) => {
        if (token.current === id) setState({ data, loading: false, error: null });
      })
      .catch((cause: unknown) => {
        if (token.current === id) setState((prev) => ({ data: prev.data, loading: false, error: failMessage(cause, t, locale) }));
      });
  }, [sessionId, workspaceId, extra, root, dir, reloadToken]);
  return state;
}
