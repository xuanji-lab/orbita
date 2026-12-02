/**
 * 改动裁决的双 diff 对照（C2）：同一处改动，TeX 源码红绿 + 两版 PDF 并排。
 *
 * 打开时先把当前项目 PDF 备份成「改前」，重编得「改后」：
 * 左 = 改前 PDF（旧文本标红），右 = 改后 PDF（新文本标绿）。
 * 接受 = 改动留下；拒绝 = 现有按块撤销；评论 = 把意见带回 agent 下一轮。
 *
 * 文字全部走 `t`（`latex.diff` / 复用 `review` 的接受与拒绝）：这里是整块浮层，
 * 写死一句中文，英文界面里就整块只有中文。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { Icon } from "../../shell/Icon";
import { IconButton } from "../../shell/IconButton";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { PdfView, type PdfCompareView } from "./PdfView";
import { linkedScrollTop, PDF_PERCENT_MAX, PDF_PERCENT_MIN, stepPercent } from "./pdf-view.ts";
import { diffPrepKey } from "./diff-review.ts";
import type { EditorHunk } from "./editor-collab";
import type { LatexFileContext } from "@shared/latex";

export function PdfDiffReview(props: {
  hunk: EditorHunk;
  ctx: LatexFileContext;
  onAccept: () => void;
  onReject: () => void;
  onComment: (text: string) => void;
  /** 这一块在本轮改动块里的位置（0 基）与总数：面板头上的「第 n / 共 m 处」 */
  index: number;
  total: number;
  /** 上一处 / 下一处；缺席 = 已在头 / 尾（按钮置灰） */
  onPrev: (() => void) | null;
  onNext: (() => void) | null;
  /** 关掉对照，不裁决（改动块原样留在清单里） */
  onClose: () => void;
}) {
  const t = useT();
  const [backup, setBackup] = useState<string | null>(null);
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  /**
   * 错误只存「哪一步失败 + 引擎给的原话」，不存拼好的句子：这个 effect 只在换改动块时跑，
   * 而语言可以在面板开着的时候切——文案必须在渲染时取 `t`，否则会把挂载那一刻的
   * 语言冻在错误条里。
   */
  const [error, setError] = useState<{ step: "backupFailed" | "compileFailed"; detail: string | null } | null>(null);
  /** 两版共用的缩放：默认按正文版心适宽；只活在这块面板里，不写用户的全局缩放偏好 */
  const [zoom, setZoom] = useState<PdfCompareView["zoom"]>({ mode: "fit-text" });
  /** 共用工具条显示的页码与实际比例：取改后那一版（两版联动，缩放相同） */
  const [status, setStatus] = useState<{ page: number; pages: number; percent: number } | null>(null);

  /*
   * 两版联动滚动：两版各自把被改那一句摆到视口上部三分之一之后（onMatchShown），任一版被
   * 滚动就让另一版跟着滚同样的距离（linkedScrollTop）。我们替另一版设的位置会再触发一次
   * 它的 scroll 事件，按「回声」认出来丢掉，不再反传。换块 / 缩放时两版重新摆位，联动先停，
   * 两边都摆好再开。
   */
  const scrollers = useRef<[HTMLDivElement | null, HTMLDivElement | null]>([null, null]);
  const shown = useRef<[boolean, boolean]>([false, false]);
  const last = useRef<[{ top: number; left: number }, { top: number; left: number }]>([
    { top: 0, left: 0 },
    { top: 0, left: 0 },
  ]);
  const echo = useRef<[{ top: number; left: number } | null, { top: number; left: number } | null]>([null, null]);
  const listeners = useRef<[(() => void) | null, (() => void) | null]>([null, null]);

  const onScrolled = useCallback((side: 0 | 1): void => {
    const node = scrollers.current[side];
    if (node === null) return;
    const now = { top: node.scrollTop, left: node.scrollLeft };
    const prev = last.current[side];
    last.current[side] = now;
    const expected = echo.current[side];
    if (expected !== null && Math.abs(expected.top - now.top) <= 1 && Math.abs(expected.left - now.left) <= 1) {
      echo.current[side] = null;
      return;
    }
    if (!shown.current[0] || !shown.current[1]) return;
    const other: 0 | 1 = side === 0 ? 1 : 0;
    const target = scrollers.current[other];
    if (target === null) return;
    target.scrollTop = linkedScrollTop(now.top, prev.top, target.scrollTop);
    target.scrollLeft = linkedScrollTop(now.left, prev.left, target.scrollLeft);
    const placed = { top: target.scrollTop, left: target.scrollLeft };
    echo.current[other] = placed;
    last.current[other] = placed;
  }, []);

  const attach = useCallback(
    (side: 0 | 1, node: HTMLDivElement | null): void => {
      const old = scrollers.current[side];
      const listener = listeners.current[side];
      if (old !== null && listener !== null) old.removeEventListener("scroll", listener);
      scrollers.current[side] = node;
      shown.current[side] = false;
      echo.current[side] = null;
      if (node === null) {
        listeners.current[side] = null;
        return;
      }
      last.current[side] = { top: node.scrollTop, left: node.scrollLeft };
      const next = (): void => onScrolled(side);
      listeners.current[side] = next;
      node.addEventListener("scroll", next, { passive: true });
    },
    [onScrolled],
  );

  const compareFor = useCallback(
    (side: 0 | 1): PdfCompareView => ({
      zoom,
      onStatus: side === 1 ? setStatus : () => undefined,
      onScroller: (node) => attach(side, node),
      onPlacing: () => {
        shown.current[side] = false;
      },
      onMatchShown: () => {
        const node = scrollers.current[side];
        if (node !== null) last.current[side] = { top: node.scrollTop, left: node.scrollLeft };
        echo.current[side] = null;
        shown.current[side] = true;
      },
    }),
    [zoom, attach],
  );
  // 回调要稳定（PdfView 的 effect 依赖 onScroller / onStatus）：按缩放与边记忆
  const beforeView = useMemo(() => compareFor(0), [compareFor]);
  const afterView = useMemo(() => compareFor(1), [compareFor]);

  // 缩放变了：两版重新摆位，摆好之前不联动
  useEffect(() => {
    shown.current = [false, false];
  }, [zoom]);

  const zoomTo = (direction: 1 | -1): void => {
    const base = zoom.mode === "custom" ? zoom.percent : (status?.percent ?? 100);
    setZoom({ mode: "custom", percent: stepPercent(base, direction) });
  };

  /** 面板里的键盘：Alt+↑ / Alt+↓ 换上一处 / 下一处（焦点在面板任何位置都行，输入框除外） */
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "ArrowUp" && props.onPrev !== null) {
      event.preventDefault();
      props.onPrev();
    } else if (event.key === "ArrowDown" && props.onNext !== null) {
      event.preventDefault();
      props.onNext();
    }
  };

  useEffect(() => {
    let cancelled = false;
    document.body.dataset.diffMount = "mounted";
    void (async () => {
      try {
        const backup = await api.latex.pdfBackup(props.ctx);
        if (cancelled) return;
        if (!backup.ok || backup.path == null) {
          setError({ step: "backupFailed", detail: backup.error ?? null });
          return;
        }
        setBackup(backup.path);
        document.body.dataset.diffStage = "backup-done";
        const outcome = await api.latex.compile(props.ctx);
        if (cancelled) return;
        if (outcome.ok === false) {
          setError({ step: "compileFailed", detail: outcome.error ?? null });
          return;
        }
        document.body.dataset.diffStage = "compile-done";
        // 改后视图要开的是**编译产物 PDF**，不是 main.tex（.tex 当 PDF 开会一直 loading）
        const project = await api.latex.project(props.ctx);
        if (project.found && project.project.pdf !== null) setPdfPath(project.project.pdf.path);
        setReady(true);
      } catch (cause) {
        if (!cancelled) setError({ step: "compileFailed", detail: String(cause) });
      }
    })();
    return () => {
      cancelled = true;
      document.body.dataset.diffMount = "unmounted";
    };
    // 键只看文件（diffPrepKey）：换块不重做备份与重编，只换下面两版 PdfView 的查询（按块 id 重挂）
  }, [diffPrepKey(props.ctx, props.hunk)]);

  const beforeSet = new Set(props.hunk.before);
  const afterSet = new Set(props.hunk.after);
  const oldText = props.hunk.before.filter((l) => !afterSet.has(l)).join("\n");
  const newText = props.hunk.after.filter((l) => !beforeSet.has(l)).join("\n");

  return (
    <div className="pdf-diff-review" role="region" aria-label={t.latex.diff.region} onKeyDown={onKeyDown}>
      <div className="diff-head">
        <Icon name={FEATURE_ICON.review} size={13} className="diff-head-icon" />
        <span className="diff-head-title">{t.latex.diff.position(props.index + 1, props.total)}</span>
        <span className="row-trailing diff-head-acts">
          <IconButton
            label={t.latex.diff.prev}
            title={t.latex.diff.prevTip}
            size={24}
            disabled={props.onPrev === null}
            {...(props.onPrev === null ? {} : { onClick: props.onPrev })}
          >
            <Icon name="chevron-up" size={13} strokeWidth={2} />
          </IconButton>
          <IconButton
            label={t.latex.diff.next}
            title={t.latex.diff.nextTip}
            size={24}
            disabled={props.onNext === null}
            {...(props.onNext === null ? {} : { onClick: props.onNext })}
          >
            <Icon name="chevron-down" size={13} strokeWidth={2} />
          </IconButton>
          <IconButton label={t.latex.diff.close} size={24} onClick={props.onClose}>
            <Icon name="x" size={13} />
          </IconButton>
        </span>
      </div>
      <div className="diff-src">
        <div className="diff-title">{t.latex.diff.titleSrc}</div>
        {/* 只列改掉的行与新写的行：上下文行就在上面那条编辑器窄条里（已滚到这一块），
            这里再列一遍会把红绿挤出这块有上限的区域 */}
        {props.hunk.before.map((line, i) =>
          afterSet.has(line) ? null : (
            <div key={`b${i}`} className="diff-del">
              {"− "}
              {line}
            </div>
          ),
        )}
        {props.hunk.after.map((line, i) =>
          beforeSet.has(line) ? null : (
            <div key={`a${i}`} className="diff-add">
              {"+ "}
              {line}
            </div>
          ),
        )}
      </div>
      {error !== null ? (
        <div className="diff-error">{error.detail ?? t.latex.diff[error.step]}</div>
      ) : (
        <>
        {/* 两版共用的一行工具条：页码（改后那一版）+ 缩放。两版联动，所以只要一份；查找框不出现——
            查询是系统给的被改那一句，用户不用改 */}
        <div className="pdf-toolbar diff-toolbar" role="toolbar" aria-label={t.files.pdfAria}>
          <span className="pdf-page-total diff-page" aria-label={status === null ? undefined : t.files.pdfPage(status.page, status.pages)}>
            {status === null ? "" : `${status.page} / ${status.pages}`}
          </span>
          <div className="pdf-tool-group pdf-zoom">
            <button
              type="button"
              className="quiet-control pdf-tool"
              title={t.files.pdfZoomOut}
              aria-label={t.files.pdfZoomOut}
              disabled={zoom.mode === "custom" && zoom.percent <= PDF_PERCENT_MIN}
              onClick={() => zoomTo(-1)}
            >
              <Icon name="zoom-out" size={14} />
            </button>
            <span className="pdf-zoom-percent">{status === null ? "" : `${status.percent}%`}</span>
            <button
              type="button"
              className="quiet-control pdf-tool"
              title={t.files.pdfZoomIn}
              aria-label={t.files.pdfZoomIn}
              disabled={zoom.mode === "custom" && zoom.percent >= PDF_PERCENT_MAX}
              onClick={() => zoomTo(1)}
            >
              <Icon name="zoom-in" size={14} />
            </button>
            <button
              type="button"
              className="quiet-control pdf-tool"
              aria-pressed={zoom.mode === "fit-text"}
              title={t.files.pdfFitWidth}
              aria-label={t.files.pdfFitWidth}
              onClick={() => setZoom({ mode: "fit-text" })}
            >
              <Icon name="maximize" size={14} />
            </button>
          </div>
        </div>
        <div className="diff-pdfs">
          <div className="diff-pdf-col">
            <div className="diff-title">{t.latex.diff.titleBefore}</div>
            {backup !== null && (
              <PdfView
                key={props.hunk.id}
                request={{ ...props.ctx, dir: backup }}
                jump={null}
                reloadToken={0}
                initialQuery={oldText}
                highlightTone="red"
                compare={beforeView}
              />
            )}
          </div>
          <div className="diff-pdf-col">
            <div className="diff-title">{t.latex.diff.titleAfter}</div>
            {ready && pdfPath !== null && (
              <PdfView
                key={props.hunk.id}
                request={{ ...props.ctx, dir: pdfPath }}
                jump={null}
                reloadToken={0}
                initialQuery={newText}
                highlightTone="green"
                compare={afterView}
              />
            )}
          </div>
        </div>
        </>
      )}
      <div className="diff-actions">
        <button type="button" className="quiet-control diff-accept" onClick={props.onAccept}>
          {t.docx.reviewAccept}
        </button>
        <button type="button" className="quiet-control diff-reject" onClick={props.onReject}>
          {t.docx.reviewReject}
        </button>
        <button
          type="button"
          className="quiet-control"
          onClick={() => props.onComment(t.latex.diff.commentPreset)}
        >
          {t.latex.diff.comment}
        </button>
      </div>
    </div>
  );
}
