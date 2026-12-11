/**
 * 划选浮条收起时，替「摘抄」收尾（纯逻辑，node:test 直接测）。
 *
 * 规矩只有一条：**这次划选点过「摘抄」，浮条一收，选区就清。**
 *
 * 为什么需要它：「摘抄」存好之后浮条原地变「已摘抄」，停一拍半才收起并清掉选区——
 * 那一步是挂在浮条组件上的定时器。而划选层的规定是在别处一按下 / 一滚动就把浮条收起，
 * 浮条一卸载定时器跟着没了，清选区那一步永远不会来，选区就留在页面上（实测：摘抄后
 * 0.7 秒点右栏图标即复现）。留在页面上的划选不只是看着别扭：浏览器在处理鼠标松开时，
 * 只要页面上有一段没折叠的文字选区，就会走「提交选区绘制 → 判断选区是否有焦点 →
 * 强制重算样式与布局」这条路；那一刻文档若恰好还没干净，浏览器进程会直接被一条内部
 * 断言打死——整个窗口灰掉，只能重启应用（2026-12-11 实机崩溃报告）。
 *
 * 所以收尾不能只靠浮条活着：划选层常驻，由它在浮条收起的那一刻补上这一步。
 * - 没点过「摘抄」的划选（只看了一眼 / 点了复制）照旧：收起不清选区；
 * - 浮条自己走完收尾（「已摘抄」停一拍半后清了选区）之后，再收起不重复清——
 *   更不能误清用户已经重新划的下一段；
 * - 没有浮条挂着时，任何按下 / 滚动都不清。
 */

/** 一次划选从头到尾里，划选层会告诉它的四件事 */
export interface ExcerptGuard {
  /** 捕获到一次新的划选（浮条即将出现）：上一次的账清零 */
  captured(): void;
  /** 用户点了「摘抄」，请求已发出（结果还没回来） */
  excerptStarted(): void;
  /** 浮条自己清掉了选区（「已摘抄」停一拍半后，或点了「引用」）：这笔账销掉 */
  excerptClearedByToolbar(): void;
  /** 浮条收起（在别处按下 / 滚动 / 复制后收起 / 任何原因） */
  dismissed(): void;
}

export function createExcerptGuard(clearSelection: () => void): ExcerptGuard {
  /** 此刻有浮条挂着（没有浮条时收起是空操作，更不能清选区） */
  let toolbarOpen = false;
  /** 这次划选点过「摘抄」且还没人清过选区 */
  let pendingClear = false;
  return {
    captured() {
      toolbarOpen = true;
      pendingClear = false;
    },
    excerptStarted() {
      pendingClear = true;
    },
    excerptClearedByToolbar() {
      pendingClear = false;
    },
    dismissed() {
      if (!toolbarOpen) return;
      toolbarOpen = false;
      if (!pendingClear) return;
      pendingClear = false;
      clearSelection();
    },
  };
}
