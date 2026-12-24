/** 会话 id 不摆在任何标题栏上，要用时（报问题、手动告诉智能体）从这里拿整串。 */
import type { MenuItem } from "./Menu";
import type { Messages } from "../messages-en.ts";

export const COPIED_FEEDBACK_MS = 1200;

export function copySessionIdItem(id: string, copied: boolean, t: Messages, onCopy: (id: string) => void): MenuItem {
  return {
    id: "copy-id",
    label: copied ? t.sidebar.copiedSessionId : t.sidebar.copySessionId,
    icon: copied ? "check" : "copy",
    keepOpen: true,
    onSelect: () => onCopy(id),
  };
}
