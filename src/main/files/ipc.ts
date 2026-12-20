/**
 * 文件面板的 IPC —— 四层契约的第 2 层。
 * Finder 定位与目录读取都走主进程：renderer 在 sandbox 里没有文件系统访问权。
 */
import { BrowserWindow, dialog, ipcMain, shell } from "electron";
import { stat } from "node:fs/promises";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import {
  isPdfFile,
  type FileMediaUrl,
  isWebPageFile,
  type FileLineIndex,
  type FileLineIndexRequest,
  type FileLines,
  type FileLinesRequest,
  type FileListRequest,
  type FilePreview,
  type PdfFile,
  type WebThumb,
  type FileRootsRequest,
  type FileWriteRequest,
  type FileWriteResult,
  type FsEntryFact,
} from "../../shared/files.ts";
import {
  isXlsxFile,
  type XlsxPreview,
  type XlsxReadRequest,
  type XlsxWriteRequest,
  type XlsxWriteResult,
} from "../../shared/xlsx.ts";
import { isPptxFile, type PptxPreview, type PptxReadRequest } from "../../shared/pptx.ts";
import type { SessionStore } from "../session/store.ts";
import type { WorkspaceStore } from "../workspace/store.ts";
import { resolveFileRoots } from "./roots.ts";
import { listDirectory, whitelistedPath } from "./list.ts";
import { buildLineIndex, readLines } from "./lines.ts";
import { readPdfFile, readPreview } from "./read.ts";
import { officeChangesFromCellEdits } from "../../shared/office.ts";
import type { OfficeService } from "../office/service.ts";
import { writeEditedFile } from "./write.ts";
import { readXlsxInWorker, writeXlsxInWorker } from "../xlsx/service.ts";
import { readPptxInWorker } from "../pptx/service.ts";
import { localPageRoots } from "../browser/local-file.ts";
import { webThumbOf } from "./web-thumb.ts";
import { issueMediaUrl, type MediaTokens } from "./media-stream.ts";
/**
 * @param openInBrowser 在内置浏览器「你的」tab 打开一个本地网页（BrowserSandbox.openLocalFile）。
 * 传函数不传沙盒：文件面板只需要这一个动作；页面可读根由浏览器按网页真实路径收窄。
 */
/** 在途的行索引请求：`<窗口 id>:<requestId>` → 它的取消控制器 */
const pendingIndexes = new Map<string, AbortController>();
/** 在途的 xlsx 预览请求（同一条纪律）：取消只结自己 */
const pendingXlsx = new Map<string, AbortController>();

const pendingKey = (senderId: number, requestId: string): string => `${senderId}:${requestId}`;

export function registerFilesIpc(
  workspaces: WorkspaceStore,
  sessions: SessionStore,
  openInBrowser: (path: string) => Promise<void>,
  mediaTokens: MediaTokens,
  /** 网格写回后把人的改动记进**与 agent 同一份**改动清单（office/service.ts） */
  office?: OfficeService,
): void {
  ipcMain.handle(ipcChannels.fsRoots, (_event, req: FileRootsRequest) =>
    resolveFileRoots(workspaces, sessions, req),
  );

  // 根每次现算（同 fs:reveal）：工作台刚建、目录刚挂，下一次展开就要看得到，
  // 缓存只会把面板变成一份过期的地图
  ipcMain.handle(ipcChannels.fsList, async (_event, req: FileListRequest) => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    return listDirectory(roots, req);
  });

  /**
   * 在 Finder 里显示 `dir`（root/dir 白名单与 fs:list 同一道）。路径本身是目录就
   * `openPath`——「揭示」一个目录的意图是进去看，showItemInFolder 会停在父目录
   * 选中它，多一步；文件 / 链接则 showItemInFolder 定位选中。坏链接 stat 失败也
   * 走 showItemInFolder：链接本身还在，能定位就能看出来它坏了。
   */
  ipcMain.handle(ipcChannels.fsReveal, async (_event, req: FileListRequest): Promise<void> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    let isDirectory = false;
    try {
      isDirectory = (await stat(path)).isDirectory();
    } catch {
      // 坏链接：落在 showItemInFolder 一支
    }
    if (isDirectory) await shell.openPath(path);
    else shell.showItemInFolder(path);
  });

  /** 读一个文件给面板预览（root/dir 白名单与 fs:list 同一道） */
  ipcMain.handle(ipcChannels.fsRead, async (_event, req: FileListRequest): Promise<FilePreview> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    return readPreview(path);
  });

  /**
   * 行索引（分段预览的第一步）：先过与 fs:list 同一道的 root/dir 白名单，再扫文件建
   * 检查点。令牌 `indexId` 只回给这份文件——`fs:read-lines` 只认令牌、不收路径，
   * 所以白名单只在这里过一遍就够，不存在绕过它的第二条路。
   *
   * 取消：`requestId` 在**任何 await 之前**登记（`fs:line-index-cancel` 与本请求从同一个窗口
   * 按序到达，若等白名单解析完再登记，取消会比登记先到而被丢掉）。键带上发起窗口的 id——
   * 一个窗口取消不了另一个窗口的请求。
   */
  ipcMain.handle(
    ipcChannels.fsLineIndex,
    async (event, req: FileLineIndexRequest): Promise<FileLineIndex> => {
      const key = pendingKey(event.sender.id, req.requestId);
      const controller = new AbortController();
      pendingIndexes.set(key, controller);
      try {
        const roots = await resolveFileRoots(workspaces, sessions, req);
        const path = await whitelistedPath(roots, req);
        return await buildLineIndex(path, controller.signal);
      } finally {
        // 同一个 requestId 被重用（renderer 的 bug）时不删别人的登记
        if (pendingIndexes.get(key) === controller) pendingIndexes.delete(key);
      }
    },
  );

  /** 取消一次还在扫的行索引：没有对应请求（已完成 / 从没发过）就什么都不做 */
  ipcMain.on(ipcChannels.fsLineIndexCancel, (event, requestId: unknown) => {
    if (typeof requestId !== "string") return;
    pendingIndexes.get(pendingKey(event.sender.id, requestId))?.abort();
  });

  /** 按行读一段（令牌来自 fs:line-index，不信任 renderer 传的任何路径） */
  ipcMain.handle(
    ipcChannels.fsReadLines,
    (_event, req: FileLinesRequest): Promise<FileLines> => readLines(req),
  );

  /**
   * 读 PDF 字节给预览面板（同白名单，外加只认 .pdf——判定用 realpath 之后的路径，
   * 改名成 foo.pdf 的软链接指向别的文件同样被拒；这条通道不能变成「整份读任意文件」）
   */
  ipcMain.handle(ipcChannels.fsReadPdf, async (_event, req: FileListRequest): Promise<PdfFile> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    if (!isPdfFile(path)) throw new Error(`Not a PDF file: ${path}`);
    return readPdfFile(path);
  });

  /**
   * 编辑器写回（同白名单，契约见 files.ts 的 FileWriteRequest）。写前重读比对指纹：
   * 编辑期间被外部改过就回 conflict、不动盘。「保留我的」用 expectedHash=null 强制写。
   */
  ipcMain.handle(ipcChannels.fsWrite, async (_event, req: FileWriteRequest): Promise<FileWriteResult> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    return writeEditedFile(path, req.text, req.expectedHash);
  });

  /**
   * 读一份 .xlsx 的结构化预览（同白名单，外加只认 .xlsx）。**解析在 worker 线程里**：
   * 大工作簿的解压 + 建模型有一段秒级的同步计算，主进程直接读会把窗口卡住（见
   * main/xlsx/service.ts 顶注释）。扩展名判定同样用 realpath 之后的路径。
   *
   * 取消：`requestId` 在**任何 await 之前**登记（与行索引同一条纪律）。取消只结这一条：
   * 同一条线程上别的在途请求照常回执；线程本身不杀（解析没法中途中断，也没必要）。
   */
  ipcMain.handle(ipcChannels.fsReadXlsx, async (event, req: XlsxReadRequest): Promise<XlsxPreview> => {
    const key = req.requestId === undefined ? null : pendingKey(event.sender.id, req.requestId);
    const controller = key === null ? null : new AbortController();
    if (key !== null && controller !== null) pendingXlsx.set(key, controller);
    try {
      const roots = await resolveFileRoots(workspaces, sessions, req);
      const path = await whitelistedPath(roots, req);
      if (!isXlsxFile(path)) throw new Error(`Not an .xlsx file: ${path}`);
      return await readXlsxInWorker(path, req.sheet ?? 0, undefined, controller?.signal);
    } finally {
      // 同一个 requestId 被重用（renderer 的 bug）时不删别人的登记
      if (key !== null && controller !== null && pendingXlsx.get(key) === controller) pendingXlsx.delete(key);
    }
  });

  /** 取消一次还在解析的 .xlsx 预览：没有对应请求（已完成 / 从没发过）就什么都不做 */
  ipcMain.on(ipcChannels.fsXlsxCancel, (event, requestId: unknown) => {
    if (typeof requestId !== "string") return;
    pendingXlsx.get(pendingKey(event.sender.id, requestId))?.abort();
  });

  /**
   * 把一批单元格改动写回 .xlsx（同白名单，外加只认 .xlsx）。契约见 shared/xlsx.ts，
   * 内核见 main/xlsx/edit.ts：只改目标格的 XML，原子写，带冲突闸与窗口闸。
   *
   * 写盘在同一个 worker 线程里（同一个文件天然串行）。人的改动是「这一批文档改动」的
   * 一部分，所以写成功后记进 OfficeService 的同一份清单（作者「你」）——面板上人的改动
   * 与 agent 的 `edit_office` 共用一份口径、同一个「回退这批改动」。
   */
  ipcMain.handle(ipcChannels.fsWriteXlsx, async (_event, req: XlsxWriteRequest): Promise<XlsxWriteResult> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    if (!isXlsxFile(path)) throw new Error(`Not an .xlsx file: ${path}`);
    const run = (): Promise<XlsxWriteResult> => writeXlsxInWorker(path, req.edits, req.expected);
    if (office === undefined || req.sessionId === null) return run();
    // 清单条目现在就算好（写回是全有全无，成功的条目就是这一批）；旧值由面板带上
    const changes = officeChangesFromCellEdits(req.edits, Date.now());
    return office.saveGridEdits(req.sessionId, path, run, changes);
  });

  /**
   * 读一份 .pptx 的只读大纲（同白名单，外加只认 .pptx）。扩展名判定同样用 realpath
   * 之后的路径——改名成 foo.pptx 的软链接指向别的文件一样被拒。
   *
   * **解析在一次性 worker 线程里**（含堆上限与总超时，见 main/pptx/service.ts 顶注释）：
   * 解压成本由文件内容决定，0.9 MB 的构造包能解出几百 MB XML，留在主进程就是
   * 卡顿 / OOM。
   */
  ipcMain.handle(ipcChannels.fsReadPptx, async (_event, req: PptxReadRequest): Promise<PptxPreview> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    if (!isPptxFile(path)) throw new Error(`Not a .pptx file: ${path}`);
    return readPptxInWorker(path);
  });

  /**
   * 给音 / 视频文件发播放地址：同 fs:read 的白名单（root 白名单 + realpath 后在根内），外加只认媒体扩展名
   * ——判定用 realpath 之后的路径，改名成 foo.mp3 的符号链接指向别的文件同样被拒；这条通道不能变成
   * 「流式读任意文件」。token 映射到这个真实路径，`orbita-media://` 协议只认 token（media-stream.ts）。
   */
  ipcMain.handle(ipcChannels.fsMediaUrl, async (_event, req: FileListRequest): Promise<FileMediaUrl> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    return issueMediaUrl(mediaTokens, roots, req);
  });

  /**
   * 用系统默认应用打开 dir（同白名单）。`shell.openPath` 失败时回一个非空字符串
   * 而不是抛错——这里统一成异常，让 renderer 一条 catch 处理到底。
   */
  ipcMain.handle(ipcChannels.fsOpen, async (_event, req: FileListRequest): Promise<void> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    const failure = await shell.openPath(path);
    if (failure !== "") {
      throw new Error(`Couldn't open ${path}: ${failure}`);
    }
  });

  /**
   * 网页文件的默认打开方式：内置浏览器（2026-09-29 裁决「全都默认用内置」）。同一道白名单，
   * 外加只认网页文件——这条通道不能变成「让浏览器加载任意本地文件」。判定用 realpath 之后的
   * 路径：指向别的类型的 foo.html 软链接同样被拒。
   *
   * 入口闸只管第一个地址；页面打开之后它自己还能 fetch / iframe / 跳转到任意 file://（#365）。
   * 这里只交出已 realpath 的网页本身，由浏览器把页面可读根收窄到它所在的目录，而不是整条会话白名单。
   */
  ipcMain.handle(ipcChannels.fsOpenInBrowser, async (_event, req: FileListRequest): Promise<void> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    const path = await whitelistedPath(roots, req);
    if (!isWebPageFile(path)) throw new Error(`Only web pages open in the built-in browser; ${path} is not one.`);
    await openInBrowser(path);
  });

  /**
   * 网页缩略图：同一道白名单，且须是网页文件（realpath 后判，与 fs:open-in-browser 同口径）。
   * 页面里的 file:// 子资源只在页面所在目录内放行（同 fs:open-in-browser 的页面闸）。
   * 截不出来（超时 / 加载失败）回 null——renderer 落成图标卡，不当错误处理。
   */
  ipcMain.handle(ipcChannels.fsWebThumb, async (_event, req: FileListRequest): Promise<WebThumb | null> => {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    let path: string;
    try {
      path = await whitelistedPath(roots, req);
    } catch {
      return null;
    }
    if (!isWebPageFile(path)) return null;
    // 缩略图窗口里的页面同样只读自己所在目录（与内置浏览器的页面闸同一规则，见 local-file.ts 的 localPageRoots）
    return webThumbOf(path, localPageRoots(path));
  });

  /**
   * 输入框附件分拣与文件面板已发送附件列表共用的类型 / 存在性问询（不上面板的
   * 白名单）：拖入 / 粘贴的条目本来就在三根之外（发送时复制进会话或原位置引用），
   * 问它是什么类型不构成「通用文件浏览器」——不读内容、不列目录。用 stat
   * （跟 symlink）：软链接指向目录就报 dir，与发送侧 realpath 后 lstat 的判定
   * 一致，两边不各说各话。stat 不到回 { kind: null, size: null }——分拣自己
   * 兑底成 file（不拦附件），面板据此标「不在盘上」。
   */
  ipcMain.handle(ipcChannels.fsStatKind, (_event, paths: string[]): Promise<FsEntryFact[]> =>
    Promise.all(
      paths.map(async (path): Promise<FsEntryFact> => {
        try {
          const stats = await stat(path);
          return stats.isDirectory()
            ? { kind: "dir", size: null }
            : { kind: "file", size: stats.size };
        } catch {
          return { kind: null, size: null };
        }
      }),
    ),
  );

  /**
   * 回形针「添加文件夹」的系统目录选择器（多选；Windows 不允许 openFile+
   * openDirectory 同框，文件仍走 renderer 的隐藏 input）。取消返回 null。
   */
  ipcMain.handle(ipcChannels.fsPickFolders, async (event): Promise<string[] | null> => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = await (window
      ? dialog.showOpenDialog(window, { properties: ["openDirectory", "multiSelections"] })
      : dialog.showOpenDialog({ properties: ["openDirectory", "multiSelections"] }));
    return result.canceled ? null : result.filePaths;
  });
}
