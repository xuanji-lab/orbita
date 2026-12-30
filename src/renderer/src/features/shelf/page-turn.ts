/**
 * 翻页的动效（书架原型）：只用 transform / opacity，交给合成器（Web Animations）。
 *
 * - 抽出：卡从书脊的位置、侧面朝向（rotateY 90°，只剩一条边）转平到正面，滑到自己的位置；附页等卡转平再展开。
 * - 插回：换下来的卡先把附页收回卡下，再往右滑、转成侧面，落到书架最前面那本书脊上。
 *   换下来的卡此刻在 DOM 里已经是新的那条了，所以插回动的是换之前克隆的一份（snapshotCard）。
 * - 动画进行中再翻：手上的动画立刻跳到终点（finishTurns），再开始新的。
 * - 减少动态效果：150 ms 交叉淡入淡出，没有旋转、没有位移。
 */

/** 透视距离：卡转平 / 转成侧面时近大远小的程度。只是原型的取值，视觉数值待定 */
const PERSPECTIVE = "perspective(1600px)";

const running = new Set<Animation>();
const ghosts = new Set<HTMLElement>();

function track(animation: Animation): Animation {
  running.add(animation);
  void animation.finished.then(
    () => running.delete(animation),
    () => running.delete(animation),
  );
  return animation;
}

/** 手上所有翻页动画跳到终点，残留的克隆卡拿掉 */
export function finishTurns(): void {
  for (const animation of [...running]) {
    try {
      animation.finish();
    } catch {
      animation.cancel();
    }
  }
  running.clear();
  for (const ghost of ghosts) ghost.remove();
  ghosts.clear();
}

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 换之前把卡克隆一份钉在原位（position: fixed，不吃指针）：插回的动画动它。挂在 `host` 里（壳的 .layer），
 * 挂在 body 下的话样式表里带祖先的选择器（主题、壳）配不上，克隆卡长得不一样。
 * 克隆不带滚动位置，按原件逐个补上，否则对话一闪回到顶上。
 */
export function snapshotCard(card: HTMLElement, host: HTMLElement): HTMLElement {
  const rect = card.getBoundingClientRect();
  const ghost = card.cloneNode(true) as HTMLElement;
  ghost.classList.add("turn-ghost");
  ghost.removeAttribute("id");
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: "0",
    pointerEvents: "none",
  });
  const from = card.querySelectorAll<HTMLElement>("*");
  const to = ghost.querySelectorAll<HTMLElement>("*");
  const scrolled: [HTMLElement, number, number][] = [];
  from.forEach((element, index) => {
    if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
      const twin = to[index];
      if (twin !== undefined) scrolled.push([twin, element.scrollTop, element.scrollLeft]);
    }
  });
  host.appendChild(ghost);
  for (const [twin, top, left] of scrolled) {
    twin.scrollTop = top;
    twin.scrollLeft = left;
  }
  ghosts.add(ghost);
  return ghost;
}

function dropGhost(ghost: HTMLElement): void {
  ghost.remove();
  ghosts.delete(ghost);
}

export interface TurnTiming {
  ms: number;
  reduced: boolean;
}

/**
 * 换下来的卡插回书架：`to` = 它在书架最前面那本书脊的位置；null = 不回书架（关闭、或原来是空的新任务），
 * 就地淡出。附页在前 40% 收回卡下。
 */
export function turnOut(ghost: HTMLElement, to: DOMRect | null, timing: TurnTiming): void {
  if (timing.reduced || to === null) {
    const fade = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: timing.reduced ? timing.ms : Math.round(timing.ms * 0.7),
      easing: "ease-out",
      fill: "forwards",
    });
    track(fade);
    void fade.finished.then(() => dropGhost(ghost), () => dropGhost(ghost));
    return;
  }
  const from = ghost.getBoundingClientRect();
  ghost.style.transformOrigin = "left center";
  const paper = ghost.querySelector<HTMLElement>(".card-paper");
  if (paper !== null) {
    track(
      paper.animate([{ transform: "translateX(0)", opacity: 1 }, { transform: "translateX(-100%)", opacity: 0 }], {
        duration: Math.round(timing.ms * 0.4),
        easing: "ease-in",
        fill: "forwards",
      }),
    );
  }
  const dx = to.left - from.left;
  const turn = ghost.animate(
    [
      { transform: `${PERSPECTIVE} translateX(0) rotateY(0deg)`, opacity: 1 },
      { transform: `${PERSPECTIVE} translateX(${dx}px) rotateY(90deg)`, opacity: 0.6 },
    ],
    { duration: timing.ms, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" },
  );
  track(turn);
  void turn.finished.then(() => dropGhost(ghost), () => dropGhost(ghost));
}

/**
 * 抽出：卡从 `from`（被点的书脊）转平滑到原位；from = null（不是从书脊来的：侧栏、新任务）就地淡入。
 * 附页在卡转平之后展开。
 */
export function turnIn(card: HTMLElement, from: DOMRect | null, timing: TurnTiming): void {
  if (timing.reduced || from === null) {
    track(
      card.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: timing.reduced ? timing.ms : Math.round(timing.ms * 0.7),
        easing: "ease-out",
      }),
    );
    return;
  }
  const to = card.getBoundingClientRect();
  const dx = from.left - to.left;
  const turn = card.animate(
    [
      { transformOrigin: "left center", transform: `${PERSPECTIVE} translateX(${dx}px) rotateY(-90deg)`, opacity: 0.4 },
      { transformOrigin: "left center", transform: `${PERSPECTIVE} translateX(0) rotateY(0deg)`, opacity: 1 },
    ],
    { duration: timing.ms, easing: "cubic-bezier(0.2, 0, 0, 1)" },
  );
  track(turn);
  const paper = card.querySelector<HTMLElement>(".card-paper");
  if (paper !== null) {
    track(
      paper.animate(
        [
          { transform: "translateX(-100%)", opacity: 0 },
          { transform: "translateX(-100%)", opacity: 0, offset: 0.55 },
          { transform: "translateX(0)", opacity: 1 },
        ],
        { duration: Math.round(timing.ms * 1.5), easing: "ease-out" },
      ),
    );
  }
}

/** 书架最前面那本（刚插回的）先藏着，等卡落到它身上再现出来 */
export function revealSpineAfter(spine: HTMLElement, timing: TurnTiming): void {
  track(
    spine.animate([{ opacity: 0 }, { opacity: 0, offset: 0.85 }, { opacity: 1 }], {
      duration: timing.ms,
      easing: "linear",
    }),
  );
}
