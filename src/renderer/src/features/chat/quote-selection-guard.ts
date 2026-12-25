/**
 * 转录划选「什么时候清」（纯逻辑，node:test 直接测）。
 *
 * 规矩：**对话里的划选只在划选浮条挂着的时候有效。** 浮条一收，或者鼠标左键在浮条以外的
 * 任何地方按下，选区当刻清掉——不等界面下一拍，也不看这次划选有没有点过「摘抄」。
 *
 * 为什么这么急（2026-12-11 实机崩溃，同一条路径复现 5 次）：浏览器处理鼠标松开时，只要页面上
 * 还留着一段没折叠的文字选区，就会走「提交选区绘制 → 判断选区是否有焦点 → 强制重算样式与
 * 布局」这条路；那一刻文档若恰好不干净（实测要一次样式过渡与常驻动画同时在场，概率性出现），
 * 渲染进程会被一条内部断言打死——窗口全灰，只能重启应用。
 * 实测（隔离实例，Electron 43.7.9）：带着划选去点右栏页签 10 次崩 5 次；改成左键按下的
 * 那一刻就清，6 次 0 崩；页面上没有划选从不崩。
 *
 * - 归不归这里管看选区的两端（见 {@link isTranscriptSelection}）：焦点在输入框 / 编辑器里，
 *   或选区牵扯到输入框 / 编辑器的，都不碰；否则只要有一端落在对话面板里就管，
 *   跨消息的划选、端点落在块外层的也算；
 * - 右键 / 中键不清：右键菜单里的「复制」还要用这段选区；
 * - 浮条自己收起（复制后约一秒、滚动）同样清——浮条都没了，复制 / 引用 / 摘抄的入口
 *   也就没了，留着选区只是给浏览器留一个崩溃条件。
 */

/**
 * 这段选区归不归转录划选管。两种情况不归：
 * - 焦点在输入框 / 编辑器里（focusEditable）——此时页面的选区就是它自己的选区；
 * - 选区的某一端在输入框 / 编辑器里——那是用户正在编辑的东西，点工具栏加粗之类全靠它。
 * 否则只要有一端落在对话面板里就归。
 */
export function isTranscriptSelection(
  ends: readonly { inPane: boolean; editable: boolean }[],
  focusEditable = false,
): boolean {
  if (focusEditable || ends.some((end) => end.editable)) return false;
  return ends.some((end) => end.inPane);
}

export interface QuoteSelectionGuard {
  /** 捕获到一次新的划选（浮条即将出现） */
  captured(): void;
  /** 浮条收起（复制后约一秒 / 滚动 / 选区已不成立）。开着才清选区。返回有没有清 */
  dismiss(): boolean;
  /** 鼠标在浮条以外的地方按下（button = PointerEvent.button）。返回有没有清选区 */
  pressedElsewhere(button: number): boolean;
  /**
   * 浮条上的键要开自己的界面（引用卡、评论框）：先收起、清掉选区，再 open。
   * open 里拿到的只能是调用方事先拷下的文字与位置，那一刻页面上已经没有选区了
   */
  handOff(open: () => void): void;
}

export function createQuoteSelectionGuard(deps: {
  clearSelection: () => void;
  /** 转录正文里此刻有没有留着一段没折叠的划选 */
  hasTranscriptSelection: () => boolean;
}): QuoteSelectionGuard {
  /** 此刻有浮条挂着 */
  let toolbarOpen = false;
  const clear = (): boolean => {
    deps.clearSelection();
    return true;
  };
  return {
    captured() {
      toolbarOpen = true;
    },
    dismiss() {
      if (!toolbarOpen) return false;
      toolbarOpen = false;
      return clear();
    },
    handOff(open) {
      toolbarOpen = false;
      clear();
      open();
    },
    pressedElsewhere(button) {
      if (button !== 0) return false;
      if (toolbarOpen) {
        toolbarOpen = false;
        return clear();
      }
      // 浮条没开着：跨消息的划选不出浮条、或之前没收干净——正文里只要还留着划选就清
      if (deps.hasTranscriptSelection()) return clear();
      return false;
    },
  };
}
