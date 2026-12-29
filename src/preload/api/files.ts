/**
 * 文件面板的 contextBridge 面 —— 四层契约的第 3 层。
 * 白名单在主进程（shared/files.ts 顶注释）：renderer 传什么都不信，列出来的
 * 一定落在根之内。
 */
import { ipcRenderer } from "electron";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import type {
  FileLineIndex,
  FileLineIndexRequest,
  FileLines,
  FileLinesRequest,
  FileListRequest,
  FileListResponse,
  FileMediaUrl,
  FilePreview,
  FileRoot,
  FileRootsRequest,
  FileSearchRequest,
  FileSearchResponse,
  FileWriteRequest,
  FileWriteResult,
  FsEntryFact,
  PdfFile,
  WebThumb,
} from "../../shared/files.ts";
import type { XlsxPreview, XlsxReadRequest, XlsxWriteRequest, XlsxWriteResult } from "../../shared/xlsx.ts";
import type { PptxPreview, PptxReadRequest } from "../../shared/pptx.ts";

export const filesApi = {
  /** 这条会话的根清单（工作台 / 工作区 / 附加目录），顺序固定、每次现算 */
  roots: (req: FileRootsRequest): Promise<FileRoot[]> => ipcRenderer.invoke(ipcChannels.fsRoots, req),
  /** 列一层目录；目录在前、同类按名字。root/dir 越出白名单由主进程拒绝 */
  list: (req: FileListRequest): Promise<FileListResponse> => ipcRenderer.invoke(ipcChannels.fsList, req),
  /** 在一个白名单根内按相对路径找文件（不读正文、不跟随 symlink） */
  search: (req: FileSearchRequest): Promise<FileSearchResponse> => ipcRenderer.invoke(ipcChannels.fsSearch, req),
  /** 取消一次还在扫的 search（换查询 / 关弹层时调；已完成的请求什么都不会发生） */
  cancelSearch: (requestId: string): void => ipcRenderer.send(ipcChannels.fsSearchCancel, requestId),
  /** 在系统文件管理器里显示 dir（同 root/dir 白名单） */
  reveal: (req: FileListRequest): Promise<void> => ipcRenderer.invoke(ipcChannels.fsReveal, req),
  /** 读一个文件给面板预览（同 root/dir 白名单，`dir` 就是文件路径） */
  read: (req: FileListRequest): Promise<FilePreview> => ipcRenderer.invoke(ipcChannels.fsRead, req),
  /** 读 PDF 整份字节给预览面板渲染（同白名单，且须是 .pdf） */
  readPdf: (req: FileListRequest): Promise<PdfFile> => ipcRenderer.invoke(ipcChannels.fsReadPdf, req),
  /**
   * 编辑器写回一个文本文件（同白名单）。`expectedHash` 对不上盘上内容时回 conflict、
   * 不动盘；null = 用户选了「保留我的」，强制写。
   */
  write: (req: FileWriteRequest): Promise<FileWriteResult> => ipcRenderer.invoke(ipcChannels.fsWrite, req),
  /** 读一份 .xlsx 的结构化预览（同白名单，且须是 .xlsx） */
  readXlsx: (req: XlsxReadRequest): Promise<XlsxPreview> => ipcRenderer.invoke(ipcChannels.fsReadXlsx, req),
  /**
   * 把一批单元格改动写回 .xlsx（同白名单，且须是 .xlsx）。`expected` 是预览回执里的
   * 指纹：盘上被外部改过就回 conflict、不动盘。只支持窗口内的格（见 shared/xlsx.ts）。
   */
  writeXlsx: (req: XlsxWriteRequest): Promise<XlsxWriteResult> =>
    ipcRenderer.invoke(ipcChannels.fsWriteXlsx, req),
  /** 读一份 .pptx 的只读大纲（同白名单，且须是 .pptx；只读，不含任何写入口） */
  readPptx: (req: PptxReadRequest): Promise<PptxPreview> => ipcRenderer.invoke(ipcChannels.fsReadPptx, req),
  /** 给音 / 视频文件要播放地址（同白名单，且须是媒体扩展名）；<audio> / <video> 拿它按 Range 流式读 */
  mediaUrl: (req: FileListRequest): Promise<FileMediaUrl> => ipcRenderer.invoke(ipcChannels.fsMediaUrl, req),
  /** 建行索引（同 root/dir 白名单）：>16 MB 的文本走分段预览时先问这个文件有多少行 */
  lineIndex: (req: FileLineIndexRequest): Promise<FileLineIndex> =>
    ipcRenderer.invoke(ipcChannels.fsLineIndex, req),
  /** 取消一次还在扫的 lineIndex（换标签 / 卸载时调；已完成的请求什么都不会发生） */
  cancelLineIndex: (requestId: string): void => ipcRenderer.send(ipcChannels.fsLineIndexCancel, requestId),
  /** 按行读一段：只认 lineIndex 回的令牌，不传路径（白名单已在建索引时过完） */
  readLines: (req: FileLinesRequest): Promise<FileLines> =>
    ipcRenderer.invoke(ipcChannels.fsReadLines, req),
  /** 用系统默认应用打开 dir（同白名单） */
  open: (req: FileListRequest): Promise<void> => ipcRenderer.invoke(ipcChannels.fsOpen, req),
  /** 在内置浏览器「你的」tab 打开网页文件（同白名单，且须是网页文件） */
  openInBrowser: (req: FileListRequest): Promise<void> => ipcRenderer.invoke(ipcChannels.fsOpenInBrowser, req),
  /** 网页文件的缩略图：主进程隐藏窗口截一张真图（同白名单）；截不出来 = null */
  webThumb: (req: FileListRequest): Promise<WebThumb | null> => ipcRenderer.invoke(ipcChannels.fsWebThumb, req),
  /** 把一批绝对路径 stat 成盘上事实（输入框附件分拣与面板已发送附件列表用；不在面板白名单内）。stat 不到两个字段都是 null */
  statKind: (paths: readonly string[]): Promise<FsEntryFact[]> => ipcRenderer.invoke(ipcChannels.fsStatKind, paths),
  /** 开系统目录选择器挑文件夹（多选，给回形针的「添加文件夹」）；取消返回 null */
  pickFolders: (): Promise<string[] | null> => ipcRenderer.invoke(ipcChannels.fsPickFolders),
} as const;
