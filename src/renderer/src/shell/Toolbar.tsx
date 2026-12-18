import { createContext, useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { api } from "../api";
import { useT } from "../locale.ts";
import appIcon from "../../../../design-system/assets/app-icon.svg?raw";
import "./toolbar.css";
import {
  /**
   * 左胶囊宽度（三格圆位 36×3 + 两侧 padding 2×2），也是量宽的地板：
   * 专注中第三格变成「zap + 倒计时」，胶囊随内容变宽（Toolbar 实测 scrollWidth）。
   */
  LEFT_CAPSULE_W,
  PANEL_CAPSULE_INSET,
  TOGGLE_CAP_W,
  toggleCapsuleLeft,
  SESSION_GAP,
  conversationColumn,
  leftCapsuleX,
  paperColumns,
  rightEdge,
  sessionCapsule,
  type ToolbarPlatform,
} from "./window-tools.ts";

/** 右栏胶囊的宿主（各面板的页头内容 portal 进来；面板没开时胶囊不存在 = null） */
export const ToolbarPanelSlotContext = createContext<HTMLDivElement | null>(null);

/**
 * 顶部工具栏（2026-10-19 方案 B v2）：窗口最顶一整条 52，整条拖拽区，里面只有胶囊——
 * 左胶囊（侧栏开关 · 新任务 · 专注）、会话胶囊（居中于对话列，内容由 App 注入）、
 * 右栏胶囊（左缘钉右栏分隔线、宽 = 右栏宽，各面板页头 portal 进来）、右栏开关。
 * Windows / Linux 没有红绿灯：自绘窗口键住最右，右端胶囊整体左让；左胶囊从 x=12 起。
 *
 * 胶囊位置全部由 window-tools.ts 的纯函数按布局量算（侧栏宽 / 右栏宽都是拖拽中的
 * 实时 state，胶囊与卡片同一帧走）。
 */
export function Toolbar(props: {
  platform: ToolbarPlatform;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  onToggleSidebar: () => void;
  onNewTask: () => void;
  windowWidth: number;
  panelOpen: boolean;
  panelWidth: number;
  /** 窄窗（<960）：右栏转右侧锚定覆盖层，胶囊跟着锚右、用默认宽 */
  narrow: boolean;
  /**
   * 论文工作台的布局 B（稿件为主）：工作台的页头住在卡里（不占右栏胶囊），工具栏
   * 换成「会话胶囊居中于工作台 + 右侧一栏顶上写「对话」」。栏宽常量在
   * features/files/paper-layout.ts，坐标由 paperColumns 算。
   */
  paper: boolean;
  /** 会话胶囊内容（SessionCapsule / 设置标题）；null = 不渲染（首页） */
  sessionSlot: React.ReactNode;
  /** 多标签原型：会话区不再封顶 480，顶部与下方工作面共用右限。 */
  sessionExpanded: boolean;
  showSessionCapsule: boolean;
  onSessionSlot: (el: HTMLDivElement | null) => void;
  /** 右栏胶囊宿主挂好时回填（portal 目标） */
  onPanelSlot: (el: HTMLDivElement | null) => void;
  /** 右栏开关的开关（点亮 = 任意面板开着，见 App 的接线） */
  onToggleDrawer: () => void;
  /**
   * 专注键 / 倒计时格（FocusControl 的实例，App 注入）：不开专注时不存在时
   * 退回 planned 占位（显示 + 禁用 + 说明），槽位不塌。
   */
  focus?: React.ReactNode;
}) {
  const t = useT();
  const darwin = props.platform === "darwin";
  const left = leftCapsuleX(props.platform);
  /**
   * 左胶囊的实际宽度：第三格在专注中变成「zap + 倒计时」（比 36 的圆格宽），
   * 胶囊右缘要包住内容（验收实测：定宽 112 时倒计时伸出右边界）。量的是内层
   * wrapper（.toolbar-capsule-in）的自然宽——胶囊自己定宽，内容溢出不会改变它
   * 的尺寸，ResizeObserver 盯它永远不触发；wrapper 随内容涨缩，一变就量。
   * 地板是三格圆位的 LEFT_CAPSULE_W；会话胶囊的左边界用同一个实测值。
   */
  const leftInnerRef = useRef<HTMLDivElement | null>(null);
  const [leftW, setLeftW] = useState(LEFT_CAPSULE_W);
  useEffect(() => {
    const el = leftInnerRef.current;
    if (el === null) return;
    const PAD = 4; // 胶囊两侧内边距 2 + 2（toolbar.css 的 .toolbar-capsule）
    const measure = (): void => {
      const w = Math.ceil(el.getBoundingClientRect().width) + PAD;
      setLeftW((current) => (current === Math.max(LEFT_CAPSULE_W, w) ? current : Math.max(LEFT_CAPSULE_W, w)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
    // 只挂一次：胶囊的三个格都是常驻 / 受控替换，量的是同一颗胶囊的内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 右栏开关胶囊：居中在右图标条里，与条上的图标同一条竖线（Windows 时三键已上行，不再左让）
  const toggleLeft = toggleCapsuleLeft(props.windowWidth);
  // 右栏胶囊：左缘 = 分隔线 + 内缩（与右栏内容左缘对齐），宽 = 右栏宽 − 两侧内缩；
  // 窄窗覆盖层锚右、默认宽（右缘同样让 8）
  const panelW =
    props.panelWidth - 2 * PANEL_CAPSULE_INSET;
  /** 布局 B 的工作台 / 对话栏分区；null = 布局 A 的常态 */
  const paperCols = props.paper
    ? paperColumns({
        windowWidth: props.windowWidth,
        sidebarCollapsed: props.sidebarCollapsed,
        sidebarWidth: props.sidebarWidth,
      })
    : null;
  // 窄窗覆盖层不占布局宽（conversationColumn 不扣它），但它的胶囊仍在工具栏右端。
  // 会话胶囊必须停在这颗胶囊左边，否则侧栏一收起（<960）胶囊就突然长到 476、压住右栏胶囊
  // （2026-10-22 验收：940/900/820 下重叠 102/122/162px）
  // 布局 B 里没有这颗胶囊（右栏位置让给「对话」栏），所以只在布局 A 里让位。
  const narrowPanelLeft =
    props.narrow && props.panelOpen && paperCols === null
      ? toggleLeft - PANEL_CAPSULE_INSET - panelW
      : null;
  const narrowLimit = narrowPanelLeft === null ? null : narrowPanelLeft - SESSION_GAP;
  const col =
    paperCols === null
      ? conversationColumn({
          windowWidth: props.windowWidth,
          sidebarCollapsed: props.sidebarCollapsed,
          sidebarWidth: props.sidebarWidth,
          panelOpen: props.panelOpen && !props.narrow,
          panelWidth: props.panelWidth,
        })
      : paperCols.workbench;
  // 会话胶囊右缘收在工作台右缘（再往右就是「对话」胶囊，两颗不叠）
  const limit =
    paperCols === null
      ? rightEdge({
          windowWidth: props.windowWidth,
          panelOpen: props.panelOpen && !props.narrow,
          panelWidth: props.panelWidth,
        })
      : paperCols.chat.left;
  const sess = sessionCapsule({
    colLeft: col.left,
    leftCapRight: left + leftW,
    rightLimit: narrowLimit === null ? limit : Math.min(limit, narrowLimit),
    fill: props.sessionExpanded,
  });
  const panelLeft = narrowPanelLeft ?? col.right + PANEL_CAPSULE_INSET;
  /** 布局 B：「对话」胶囊盖住右侧一栏（左缘 = 分栏线 + 内缩，同右栏胶囊的配方） */
  const paperChat =
    paperCols === null
      ? null
      : {
          left: paperCols.chat.left + PANEL_CAPSULE_INSET,
          width: paperCols.chat.right - paperCols.chat.left - 2 * PANEL_CAPSULE_INSET,
        };

  return (
    <div className="titlebar toolbar" data-platform={props.platform}>
      {/* Windows / Linux：brand row（商标 + 软件名 + 自绘三键，整行拖拽）；macOS 无此行 */}
      {!darwin && (
        <div className="brand-row">
          <span className="brand-mark">
            <span className="brand-icon" dangerouslySetInnerHTML={{ __html: appIcon }} />
            orbita
          </span>
          <WindowControls />
        </div>
      )}

      {/* 左胶囊：侧栏开关 · 新任务 · 专注。开合侧栏不换容器——开关坐标天然不变；
          宽随内容（专注中的倒计时格比圆格宽，量内层 wrapper，见上） */}
      <div className="toolbar-capsule" style={{ left, width: leftW }}>
        <div ref={leftInnerRef} className="toolbar-capsule-in">
        <button
          type="button"
          className="quiet-control cap-seg"
          title={props.sidebarCollapsed ? t.sidebar.expand : t.sidebar.collapse}
          aria-label={props.sidebarCollapsed ? t.sidebar.expand : t.sidebar.collapse}
          onClick={props.onToggleSidebar}
        >
          <Icon name="panel-left" size={16} strokeWidth={1.9} />
        </button>
        <span className="cap-accent" title={t.common.newTask}>
          <button
            type="button"
            className="cap-dot"
            aria-label={t.common.newTask}
            onClick={props.onNewTask}
          >
            <Icon name="plus" size={16} strokeWidth={2.2} />
          </button>
        </span>
        {/* 专注模式：专注键 / 倒计时格（App 注入的 FocusControl）；没注入时退回
            planned 占位，槽位不塌 */}
        {props.focus ?? (
          <button
            type="button"
            className="quiet-control cap-seg"
            title={t.toolbar.focusPlanned}
            aria-label={t.toolbar.focusPlanned}
            disabled
            aria-disabled
          >
            <Icon name="zap" size={16} strokeWidth={1.9} />
          </button>
        )}
        </div>
      </div>

      {/* 会话胶囊 / 设置标题：几何在这里（居中于对话列），内容 App 注入 */}
      {props.showSessionCapsule && sess.width > 0 && (
        <div className="toolbar-capsule" style={{ left: sess.x, width: sess.width }}
          ref={props.onSessionSlot}
          data-session-expanded={props.sessionExpanded || undefined}
        >
          {props.sessionExpanded ? null : props.sessionSlot}
        </div>
      )}

      {/* 右栏胶囊：各面板的页头内容 portal 进这个宿主；切面板外框不动、内容淡入。
          布局 B 里没有这颗胶囊：工作台占的是主位，它的页头画在卡里（见 RightPanelFrame
          的 inline） */}
      {props.panelOpen && paperChat === null && (
        <div className="toolbar-capsule cap-panel" style={{ left: panelLeft, width: panelW }}>
          <div ref={props.onPanelSlot} className="cap-panel-slot" />
        </div>
      )}

      {/* 布局 B：右侧 340 一栏顶上的「对话」胶囊（原型：这一栏的标题写「对话」） */}
      {paperChat !== null && (
        <div className="toolbar-capsule cap-panel" style={{ left: paperChat.left, width: paperChat.width }}>
          <div className="cap-panel-content">
            <span className="cap-pt">
              <Icon name="message-square" size={16} strokeWidth={1.8} />
              <strong>{t.paper.chatTitle}</strong>
            </span>
          </div>
        </div>
      )}

      {/* 右栏开关（辅助对话）：单格胶囊，点亮 = mode 色（右图标条选中同款） */}
      <div className="toolbar-capsule" style={{ left: toggleLeft, width: TOGGLE_CAP_W }}>
        <button
          type="button"
          className="quiet-control cap-seg solo"
          title={t.rail.sideChat}
          aria-label={t.rail.sideChat}
          aria-pressed={props.panelOpen || undefined}
          onClick={props.onToggleDrawer}
        >
          <Icon name="panel-right" size={16} strokeWidth={1.9} />
        </button>
      </div>

    </div>
  );
}

/** 自绘三键（原 Titlebar 的窗口键迁入工具栏；macOS 的红绿灯是系统的） */
function WindowControls() {
  const t = useT();
  const [isMaximized, setIsMaximized] = useState(false);
  return (
    <div className="win-ctl">
      <button className="win-ctl-btn" title={t.titlebar.minimize} onClick={() => void api.window.minimize()}>
        <Icon name="minus" size={14} />
      </button>
      <button
        className="win-ctl-btn"
        title={isMaximized ? t.titlebar.restore : t.titlebar.maximize}
        onClick={() => {
          setIsMaximized((maximized) => !maximized);
          void api.window.toggleMaximize();
        }}
      >
        <Icon name={isMaximized ? "copy" : "square"} size={13} />
      </button>
      <button className="win-ctl-btn close" title={t.common.close} onClick={() => void api.window.close()}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}
