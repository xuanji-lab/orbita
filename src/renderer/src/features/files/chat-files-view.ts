import type { FileRoot } from "@shared/files";

/**
 * 聊天的文件面板只摆聊天自己的文件夹：聊天不在工作区里干活、不读 AGENTS.md、用不上工作区挂的目录，
 * 所以工作区根、挂上的目录、左栏的预览根在聊天里一个不出（新聊天还没 id 时主进程回的是 Home 那一套，也在这里拿掉）。
 */
export function treeRootsFor(visible: readonly FileRoot[], chat: boolean): FileRoot[] {
  return chat ? visible.filter((root) => root.kind === "session") : [...visible];
}

/** 面板头与树顶的工作区级控件：挂目录的「+」与「这条 / 整个工作区」切换，聊天里都不给 */
export function workspaceControlsShown(chat: boolean): boolean {
  return !chat;
}
