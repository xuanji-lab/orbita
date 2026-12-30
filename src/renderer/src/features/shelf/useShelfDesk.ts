import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rootSessions, type SessionMeta } from "@shared/session";
import type { Workspace } from "@shared/workspace";
import { EMPTY_FILE_SHELF_MEMORY, type FileShelfMemory } from "@shared/file-shelf";
import type { Messages } from "../../messages-en.ts";
import type { IconName } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import { runStateLabel, type SessionRunState } from "../notify/completion-notice.ts";
import {
  FLIP_SETTLE_MS,
  TURN_FAST_MS,
  TURN_MS,
  TURN_REDUCED_MS,
  closeFromShelf,
  flipCard,
  flipShelf,
  rememberSwap,
  settleFlip,
  shelfOrder,
  spineMark,
  startFlip,
  stepFlip,
  wheelSteps,
  workspaceTagColor,
  type ShelfFlip,
} from "../chat/file-shelf.ts";
import { finishTurns, prefersReducedMotion, revealSpineAfter, snapshotCard, turnIn, turnOut } from "./page-turn.ts";
import { shelfWidth, type ShelfBook } from "./Shelf";
import type { CardEar } from "./CardFrame";

export type DeskCard = "main" | "side";

export interface ShelfDeskInput {
  sessions: readonly SessionMeta[];
  workspaces: readonly Workspace[];
  runState: (meta: SessionMeta) => SessionRunState;
  /** 主卡上的会话；null = 空的新任务（首页） */
  mainId: string | null;
  /** 辅助对话卡开着时它上面的会话；卡没开 / 选择器里 = null */
  sideId: string | null;
  sideOpen: boolean;
  openMain: (id: string) => void;
  /** 主卡换成空的新任务（收起 / 关闭主卡之后） */
  homeMain: () => void;
  openSide: (id: string) => void;
  /** 收起辅助对话卡；forget = 「关闭」（连它的停靠一起拿掉） */
  closeSide: (forget: boolean) => void;
  renameSession: (id: string, title: string) => void;
  t: Messages;
}

export interface ShelfDesk {
  books: ShelfBook[];
  /** 书架占的宽（0 = 没有书）：工具栏按它给右端让位 */
  shelfWidth: number;
  focused: DeskCard;
  focus: (card: DeskCard) => void;
  openFromShelf: (id: string, spine: HTMLElement | null) => void;
  collapse: (card: DeskCard) => void;
  close: (card: DeskCard) => void;
  earOf: (id: string | null, fallbackTitle: string) => CardEar;
  /** TurnBoundary 的两个回调 */
  snapshot: (card: HTMLElement) => HTMLElement | null;
  onTurn: (turn: { ghost: HTMLElement | null; card: HTMLElement; from: string; to: string }) => void;
}

interface PendingTurn {
  id: string | null;
  from: DOMRect | null;
  fast: boolean;
}

function kindIcon(meta: SessionMeta | undefined): IconName {
  if (meta?.parentId !== undefined) return FEATURE_ICON.subsessions;
  if (meta?.automationId !== undefined && meta.promoted !== true) return FEATURE_ICON.automation;
  return FEATURE_ICON.taskRef;
}

/** Shift + 滚轮落在能横向滚的东西上（代码块、产物缩略图条）时让给它，不翻页 */
function scrollsSideways(target: Element, zone: Element): boolean {
  for (let node: Element | null = target; node !== null && node !== zone; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const overflow = getComputedStyle(node).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
  }
  return false;
}

function spineOf(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.shelf [data-spine-id="${CSS.escape(id)}"]`);
}

/**
 * 书架原型的接线（容器）：卡与书架的状态都在这里——最近使用的记忆、Shift + 滚轮的冻结顺序、选中哪张卡、
 * 翻页动效的编排。CardFrame / Shelf 只摆样子，数据与动作从这里拿。
 *
 * - 卡上的会话换了（不论从哪个入口）：换下来的插回书架最前面，换上去的算用过（rememberSwap）。
 * - Shift + 滚轮：开始翻的那一刻冻住「卡上这本 + 书架」，之后只挪游标；停下 FLIP_SETTLE_MS 才记一次用过并重排。
 * - 书架顺序与「关闭过」只活在内存里（落盘是下一步）。
 */
export function useShelfDesk(input: ShelfDeskInput): ShelfDesk {
  const [memory, setMemory] = useState<FileShelfMemory>(EMPTY_FILE_SHELF_MEMORY);
  const [flip, setFlip] = useState<ShelfFlip | null>(null);
  const flipRef = useRef<ShelfFlip | null>(null);
  const [focused, setFocused] = useState<DeskCard>("main");
  const pendingRef = useRef<PendingTurn | null>(null);
  const closingRef = useRef<string | null>(null);
  const wheelRest = useRef(0);
  const settleTimer = useRef<number | null>(null);

  const candidates = useMemo(() => rootSessions(input.sessions).filter((meta) => !meta.archived), [input.sessions]);
  const byId = useMemo(() => new Map(input.sessions.map((meta) => [meta.id, meta])), [input.sessions]);
  const sideId = input.sideOpen ? input.sideId : null;
  const openIds = useMemo(() => [input.mainId, sideId].filter((id): id is string => id !== null), [input.mainId, sideId]);
  const order = useMemo(
    () => shelfOrder({ sessions: candidates, open: new Set(openIds), memory }),
    [candidates, openIds, memory],
  );
  const shownIds = flip === null ? order : flipShelf(flip).filter((id) => byId.has(id) && !openIds.includes(id));

  const { t, runState, workspaces } = input;
  const books = useMemo<ShelfBook[]>(
    () =>
      shownIds.flatMap((id) => {
        const meta = byId.get(id);
        if (meta === undefined) return [];
        const state = runState(meta);
        const mark = spineMark({
          waiting: state === "waiting",
          failed: state === "failed",
          running: state === "running",
          unread: state === "done",
        });
        const workspace = workspaces.find((item) => item.id === meta.workspaceId);
        return [
          {
            id,
            title: meta.title,
            icon: kindIcon(meta),
            workspace: workspace?.name ?? null,
            color: workspaceTagColor(workspaces, meta.workspaceId),
            mark,
            markLabel: state === null ? null : runStateLabel(state, t),
            activeAt: meta.updatedAt,
            activeText: relativeTime(meta.updatedAt, t),
          },
        ];
      }),
    // shownIds 每次渲染是新数组：按内容比
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownIds.join("\n"), byId, runState, workspaces, t],
  );

  // 卡上的会话换了：换下来的插回书架最前面，换上去的算用过。翻页中不记（停下时 settleFlip 一次记）
  const prevOpen = useRef<string[]>([]);
  useEffect(() => {
    const before = prevOpen.current;
    prevOpen.current = openIds;
    if (flipRef.current !== null) return;
    const left = before.filter((id) => !openIds.includes(id));
    const entered = openIds.filter((id) => !before.includes(id));
    if (left.length === 0 && entered.length === 0) return;
    setMemory((current) => rememberSwap(current, { left, entered }, Date.now()));
  }, [openIds]);

  // 辅助对话卡收了：选中回到主卡
  useEffect(() => {
    if (!input.sideOpen) setFocused("main");
  }, [input.sideOpen]);

  const latest = useRef(input);
  latest.current = input;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const orderRef = useRef(order);
  orderRef.current = order;

  const cardOf = (): DeskCard => (focusedRef.current === "side" && latest.current.sideOpen ? "side" : "main");
  const currentOn = (card: DeskCard): string | null => (card === "side" ? latest.current.sideId : latest.current.mainId);
  const openOn = (card: DeskCard, id: string | null): void => {
    const now = latest.current;
    if (id === null) {
      if (card === "main") now.homeMain();
      return;
    }
    if (card === "side") now.openSide(id);
    else now.openMain(id);
  };

  const settle = useCallback((): void => {
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = null;
    const done = flipRef.current;
    flipRef.current = null;
    setFlip(null);
    wheelRest.current = 0;
    if (done !== null) setMemory((current) => settleFlip(current, done, Date.now()));
  }, []);

  const step = useCallback((direction: 1 | -1): void => {
    const card = cardOf();
    const current = currentOn(card);
    const base = flipRef.current ?? startFlip(current, orderRef.current);
    const next = stepFlip(base, direction);
    flipRef.current = next;
    setFlip(next);
    const target = flipCard(next);
    if (target !== current) {
      finishTurns();
      pendingRef.current = { id: target, from: target === null ? null : (spineOf(target)?.getBoundingClientRect() ?? null), fast: true };
      openOn(card, target);
    }
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(settle, FLIP_SETTLE_MS);
    // cardOf / currentOn / openOn 读 ref，不进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settle]);

  useEffect(() => {
    const onWheel = (event: WheelEvent): void => {
      if (!event.shiftKey || !(event.target instanceof Element)) return;
      const zone = event.target.closest("[data-flip-zone]");
      if (zone === null || scrollsSideways(event.target, zone)) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      event.preventDefault();
      const { steps, rest } = wheelSteps(wheelRest.current, delta);
      wheelRest.current = rest;
      if (steps !== 0) step(steps > 0 ? 1 : -1);
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [step]);

  useEffect(
    () => () => {
      if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    },
    [],
  );

  const openFromShelf = (id: string, spine: HTMLElement | null): void => {
    if (flipRef.current !== null) settle();
    finishTurns();
    const card = cardOf();
    pendingRef.current = { id, from: spine?.getBoundingClientRect() ?? null, fast: false };
    openOn(card, id);
  };

  const collapse = (card: DeskCard): void => {
    finishTurns();
    pendingRef.current = null;
    if (card === "side") input.closeSide(false);
    else input.homeMain();
  };

  const close = (card: DeskCard): void => {
    const id = card === "side" ? sideId : input.mainId;
    if (id === null) return;
    finishTurns();
    pendingRef.current = null;
    closingRef.current = id;
    setMemory((current) => closeFromShelf(current, id));
    if (card === "side") input.closeSide(true);
    else input.homeMain();
  };

  const earOf = (id: string | null, fallbackTitle: string): CardEar => {
    const meta = id === null ? undefined : byId.get(id);
    return {
      icon: kindIcon(meta),
      title: meta?.title ?? fallbackTitle,
      color: workspaceTagColor(workspaces, meta?.workspaceId),
      shortId: id === null ? null : id.slice(0, 6),
      onRename: id === null ? undefined : (title) => input.renameSession(id, title),
    };
  };

  const snapshot = (card: HTMLElement): HTMLElement | null => {
    finishTurns();
    const host = card.closest<HTMLElement>(".layer");
    return host === null ? null : snapshotCard(card, host);
  };

  const onTurn = ({ ghost, card, from, to }: { ghost: HTMLElement | null; card: HTMLElement; from: string; to: string }): void => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    const reduced = prefersReducedMotion();
    const timing = { ms: reduced ? TURN_REDUCED_MS : pending?.fast === true ? TURN_FAST_MS : TURN_MS, reduced };
    const closing = closingRef.current !== null && closingRef.current === from;
    closingRef.current = null;
    if (ghost !== null) {
      const spine = from === "" || closing ? null : spineOf(from);
      turnOut(ghost, spine?.getBoundingClientRect() ?? null, timing);
      if (spine !== null && !reduced) revealSpineAfter(spine, timing);
    }
    const fromSpine = pending !== null && (pending.id ?? "") === to ? pending.from : null;
    turnIn(card, fromSpine, timing);
  };

  return {
    books,
    shelfWidth: shelfWidth(books.length),
    focused: input.sideOpen ? focused : "main",
    focus: setFocused,
    openFromShelf,
    collapse,
    close,
    earOf,
    snapshot,
    onTurn,
  };
}
