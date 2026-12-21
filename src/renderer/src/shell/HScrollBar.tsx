import { useRef, useState } from "react";
import {
  scrollBarGeometry,
  scrollLeftForTrackPosition,
  type HScrollMetrics,
} from "./h-scroll.ts";

/**
 * useHScroll 的可见底部滑块。必须是 `.h-scroll` 的兄弟节点：放在滚动层里会被淡出
 * mask 一起裁掉。宿主用 position: relative，滑块便钉在自己的视口底部，不随内容横移。
 */
export function HScrollBar(props: {
  target: HTMLDivElement | null;
  view: HScrollMetrics;
  label: string;
}) {
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startThumbLeft: number;
  } | null>(null);
  const [track, setTrack] = useState<HTMLDivElement | null>(null);
  const trackWidth = track?.clientWidth ?? props.view.clientWidth;
  const thumb = scrollBarGeometry(props.view, trackWidth);
  if (props.target === null || !thumb.visible) return null;

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const target = props.target;
    if (target === null) return;
    const step = Math.max(40, target.clientWidth / 10);
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      target.scrollLeft += event.key === "ArrowLeft" ? -step : step;
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      target.scrollLeft = event.key === "Home" ? 0 : thumb.maxScrollLeft;
    }
  };

  return (
    <div
      ref={setTrack}
      className="h-scroll-bar"
      role="scrollbar"
      aria-label={props.label}
      aria-orientation="horizontal"
      aria-controls={props.target.id || undefined}
      aria-valuemin={0}
      aria-valuemax={Math.round(thumb.maxScrollLeft)}
      aria-valuenow={Math.round(props.view.scrollLeft)}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onClick={(event) => {
        if (props.target === null) return;
        const rect = event.currentTarget.getBoundingClientRect();
        props.target.scrollLeft = scrollLeftForTrackPosition(
          props.view,
          event.currentTarget.clientWidth,
          event.clientX - rect.left - thumb.thumbWidth / 2,
        );
      }}
    >
      <div
        className="h-scroll-thumb"
        data-testid="h-scroll-thumb"
        style={{ left: thumb.thumbLeft, width: thumb.thumbWidth }}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => {
          if (props.target === null) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startThumbLeft: thumb.thumbLeft };
          event.currentTarget.dataset.dragging = "true";
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (drag === null || drag.pointerId !== event.pointerId || props.target === null) return;
          const width = track?.clientWidth ?? 0;
          props.target.scrollLeft = scrollLeftForTrackPosition(
            props.view,
            width,
            drag.startThumbLeft + event.clientX - drag.startX,
          );
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          delete event.currentTarget.dataset.dragging;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onPointerCancel={(event) => {
          dragRef.current = null;
          delete event.currentTarget.dataset.dragging;
        }}
      />
    </div>
  );
}
