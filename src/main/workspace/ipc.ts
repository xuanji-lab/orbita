/**
 * 工作区的 IPC —— 四层契约的第 2 层。
 * 选目录必须走主进程的原生对话框：renderer 在 sandbox 里没有文件系统访问权。
 */
import { BrowserWindow, dialog, ipcMain } from "electron";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import { uiFailureOf, type UiFailure } from "../../shared/failure.ts";
import type {
  Workspace,
  WorkspaceAttachOutcome,
  WorkspaceDetachOutcome,
} from "../../shared/workspace.ts";
import { WorkspaceStore } from "./store.ts";

/**
 * 结构化失败在 **IPC 边界**转成返回值。
 *
 * Electron 的 invoke 拒绝只保留 `message`，自定义字段过不来——所以 store 抛的
 * `UiFailureError` 必须在这里认出来、当作 `{ ok:false, failure }` 回去；认不出来
 * （真正的系统错误）照旧抛。句子的拼装全在 renderer 的 failMessage，这里不拼句子。
 */
function asFailure(cause: unknown): { ok: false; failure: UiFailure } | null {
  const failure = uiFailureOf(cause);
  return failure === null ? null : { ok: false, failure };
}

export function registerWorkspaceIpc(
  store: WorkspaceStore,
  /** 工作区被移除时的连带清理（2-1b：删它的 skill 集合目录，只删链接不伤存储） */
  onRemove: (id: string) => Promise<void> | void,
): void {
  ipcMain.handle(ipcChannels.workspaceList, () => store.list());
  ipcMain.handle(ipcChannels.workspaceDefault, () => store.defaultPath());

  ipcMain.handle(ipcChannels.workspaceAdd, async (event): Promise<Workspace | null> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = {
      properties: ["openDirectory", "createDirectory"] as const,
      defaultPath: store.defaultPath(),
    };
    const result = await (window
      ? dialog.showOpenDialog(window, { ...options, properties: [...options.properties] })
      : dialog.showOpenDialog({ ...options, properties: [...options.properties] }));
    const picked = result.canceled ? undefined : result.filePaths[0];
    if (picked === undefined) return null;
    return store.add(picked);
  });

  ipcMain.handle(ipcChannels.workspaceRename, (_event, id: string, name: string) =>
    store.rename(id, name),
  );
  // 命名新建：目录选择器帮不上忙——用户要的是「在 ~/Orbita 里开一个新家」而不是挑一个已有的
  ipcMain.handle(ipcChannels.workspaceCreate, (_event, name: string) => store.create(name));
  // 挂附加目录：选择器在主进程开（同 workspaceAdd 的纪律），校验（存在 / 是目录 / 去重）在 store。
  // id null = Home（Home 也是工作区，同样能挂）；取消返回 null，成功返回更新后的 attachedDirs
  ipcMain.handle(
    ipcChannels.workspaceAttachDir,
    async (event, id: string | null): Promise<WorkspaceAttachOutcome> => {
      const window = BrowserWindow.fromWebContents(event.sender);
      const result = await (window
        ? dialog.showOpenDialog(window, { properties: ["openDirectory", "createDirectory"] })
        : dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] }));
      const picked = result.canceled ? undefined : result.filePaths[0];
      if (picked === undefined) return null;
      try {
        return { ok: true, dirs: await store.attachDir(id, picked) };
      } catch (cause) {
        const failed = asFailure(cause);
        if (failed === null) throw cause;
        return failed;
      }
    },
  );
  // 摘附加目录：幂等（不在列表里不报错），返回更新后的 attachedDirs——面板拿它刷新根清单
  ipcMain.handle(
    ipcChannels.workspaceDetachDir,
    async (_event, id: string | null, dir: string): Promise<WorkspaceDetachOutcome> => {
      try {
        return { ok: true, dirs: await store.detachDir(id, dir) };
      } catch (cause) {
        const failed = asFailure(cause);
        if (failed === null) throw cause;
        return failed;
      }
    },
  );
  // 联星：id 与 partner 必须是字符串（partner 可为 null = 解除）；别的形状一律拒绝，不写盘
  ipcMain.handle(ipcChannels.workspaceSetBinary, (_event, id: unknown, partner: unknown): Promise<Workspace[]> => {
    if (typeof id !== "string" || id === "" || (partner !== null && typeof partner !== "string")) {
      return Promise.reject(new Error("workspace:set-binary 参数要是 (id: string, partner: string | null)"));
    }
    return store.setBinary(id, partner);
  });
  ipcMain.handle(ipcChannels.workspaceRemove, async (_event, id: string) => {
    await store.remove(id);
    // 连带清理失败不拦工作区移除（那是一件更主要的事），但必须留日志——
    // 悬空的集合目录会让 skill 多出一个看不见的归属面
    await Promise.resolve(onRemove(id)).catch((cause: unknown) => {
      console.error(`[main] 工作区 ${id} 的 skill 集合目录没删掉`, cause);
    });
  });
}
