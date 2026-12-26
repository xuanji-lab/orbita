import { createContext, useContext } from "react";
import { Icon, type IconName } from "../../shell/Icon";
import { PanelButton, PanelLine } from "../../shell/RightPanel";
import { useT } from "../../locale.ts";

/**
 * 预览里「用默认应用打开」那一类出口的替身：互联电脑上的文件预览的是本机的只读副本，拿默认应用打开它会让人以为
 * 在改那边的文件——在场时这些出口一律换成它给的（下载）。缺席 = 本地文件，照旧用默认应用打开。
 */
export interface PreviewExit {
  label: string;
  icon: IconName;
  run: () => void;
}

export const PreviewExitContext = createContext<PreviewExit | null>(null);

export function usePreviewExit(openDefault: () => void): PreviewExit {
  const t = useT();
  return useContext(PreviewExitContext) ?? { label: t.files.openDefault, icon: "external-link", run: openDefault };
}

/**
 * 空态 / 失败态里的那颗出口键。inToolbar = 摆在表格、演示的工具条上：有替身时不摆，下载已经在面包屑那一行
 */
export function OpenExitButton(props: { onOpenDefault: () => void; inToolbar?: true }) {
  const exit = usePreviewExit(props.onOpenDefault);
  const replaced = useContext(PreviewExitContext) !== null;
  if (props.inToolbar === true && replaced) return null;
  return (
    <PanelButton onClick={exit.run}>
      <Icon name={exit.icon} size={14} />
      {exit.label}
    </PanelButton>
  );
}

/**
 * 预览体上的两种共用外壳：**提示带**（一段说明 + 尾部出口）与**空态**（一句说明 +
 * 主按钮）。它们原来写在 FilePreviewPane.tsx 里，分段预览（RangeTextPreview）也要用
 * 同两条外壳——抽出来不让两处各长一份样式细节。
 */
export interface PreviewNoticeAction {
  label: string;
  icon?: IconName;
  onClick: () => void;
  /** 「用默认应用打开」：有替身时换成替身 */
  openDefault?: true;
}

/**
 * 提示带：左侧若干句说明（可多行、只在列内折行），右侧一组出口钉在行的右血线上
 * （`.row-trailing`）。出口是文字键而不是 PanelButton：它们是提示带里的次级出路，
 * 不该和空态的主按钮争视觉重量。
 */
export function PreviewNotice(props: {
  messages: readonly string[];
  actions: readonly PreviewNoticeAction[];
  /**
   * 钉在滚动容器顶部：分段预览默认落在日志末尾，提示带按普通流排就落在 3 千万像素
   * 之外——“已打开末尾”与“开头 / 50% / 结尾”四个出口用户一个也看不到。
   */
  sticky?: boolean;
}) {
  const exit = useContext(PreviewExitContext);
  const actions = props.actions.map((action) => (action.openDefault === true && exit !== null ? { label: exit.label, icon: exit.icon, onClick: exit.run } : action));
  return (
    <div className="file-preview-notice" data-sticky={props.sticky === true ? "true" : undefined}>
      <div className="file-preview-notice-text">
        {props.messages.map((message) => (
          <PanelLine key={message}>{message}</PanelLine>
        ))}
      </div>
      <div className="file-preview-notice-actions row-trailing">
        {actions.map((action) => (
          <button key={action.label} type="button" className="file-preview-notice-action" onClick={action.onClick}>
            {action.icon !== undefined && <Icon name={action.icon} size={12} strokeWidth={1.8} />}
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** binary / too-large / 空文件的空态：一句说明 + 用默认应用打开 */
export function EmptyPreview(props: { message: string; onOpenDefault: () => void }) {
  return (
    <div className="file-preview-empty">
      <Icon name="file" size={24} style={{ color: "var(--color-text-tertiary)" }} />
      <PanelLine>{props.message}</PanelLine>
      <OpenExitButton onOpenDefault={props.onOpenDefault} />
    </div>
  );
}
