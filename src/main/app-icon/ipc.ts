/**
 * 应用图标的 IPC —— 四层契约的第 2 层，外加把图标交给系统的那几行。
 *
 * - macOS：`app.dock.setIcon(image)`——只换运行中的 Dock 图标；应用没开时 Finder / 启动台显示的仍是
 *   .app 包里的打包图标（系统限制，设置页写了这句话）。恢复默认 = 交一张空图，Cocoa 回到包里的图标。
 * - Windows / Linux：每个主窗口 `setIcon`（任务栏图标）；之后新建的窗口建窗时就带上（windowIconOption）。
 *   恢复默认 = 取可执行文件自己的图标（app.getFileIcon）再 setIcon 一遍。
 * - 托盘图标 `build/tray.png` 不动。
 *
 * 图画在 renderer（canvas → PNG），主进程不碰任何绘制逻辑：只校验 PNG、原子落盘、交给系统。
 */
import { app, ipcMain, nativeImage, type NativeImage } from "electron";
import {
  appIconChannels,
  type AppIconResult,
  type AppIconUploadReadResult,
} from "../../shared/app-icon.ts";
import { mainWindows } from "../window/main-windows.ts";
import { AppIconStore, validateAppIconPng, validateUploadPng } from "./store.ts";

/** 当前生效的 DIY 图标；null = 打包图标 */
let current: NativeImage | null = null;

function present(image: NativeImage): void {
  current = image;
  if (process.platform === "darwin") {
    app.dock?.setIcon(image);
    return;
  }
  for (const window of mainWindows.list()) window.setIcon(image);
}

async function presentPackaged(): Promise<void> {
  current = null;
  if (process.platform === "darwin") {
    // 空图 → setApplicationIconImage:nil，Dock 回到 .app 包里的图标（开发态是 Electron 的图标）
    app.dock?.setIcon(nativeImage.createEmpty());
    return;
  }
  try {
    const packaged = await app.getFileIcon(process.execPath, { size: "large" });
    if (!packaged.isEmpty()) for (const window of mainWindows.list()) window.setIcon(packaged);
  } catch (error) {
    // 取不到可执行文件的图标（个别 Linux 桌面）：已开的窗口保持现状，下次启动就是打包图标
    console.warn("[app-icon] 取打包图标失败，已开窗口下次启动才换回：", error);
  }
}

/** 把字节解成图像；解不出 / 尺寸对不上回 null */
function decode(bytes: Uint8Array): NativeImage | null {
  const image = nativeImage.createFromBuffer(Buffer.from(bytes));
  return image.isEmpty() ? null : image;
}

function payloadPng(request: unknown): unknown {
  return typeof request === "object" && request !== null ? (request as { png?: unknown }).png : undefined;
}

const failure = (error: unknown): AppIconResult => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

/**
 * 启动时读缓存应用。在 ready 之后、第一扇窗口创建之前调用：Dock 一出现就是用户的图标。
 * 没缓存 / 缓存坏了 = 什么都不做，停在打包图标上。
 */
export async function applyCachedAppIcon(store: AppIconStore): Promise<void> {
  const bytes = await store.read();
  if (bytes === null) return;
  const image = decode(bytes);
  if (image === null) return;
  present(image);
  console.info(`[app-icon] 启动时读缓存应用（${bytes.byteLength} 字节，${process.platform}）`);
}

export function registerAppIconIpc(store: AppIconStore): void {
  ipcMain.handle(appIconChannels.apply, async (_event, request: unknown): Promise<AppIconResult> => {
    const png = payloadPng(request);
    const invalid = validateAppIconPng(png);
    if (invalid !== null) return { ok: false, error: invalid };
    const bytes = png as Uint8Array;
    const image = decode(bytes);
    if (image === null) return { ok: false, error: "PNG 解不出图像" };
    try {
      // 先落盘再换：落盘失败就不换，设置页据此不记这次应用（盘上与界面不分叉）
      await store.write(bytes);
    } catch (error) {
      return failure(error);
    }
    present(image);
    console.info(`[app-icon] 已应用 DIY 图标（${bytes.byteLength} 字节，${process.platform}）`);
    return { ok: true };
  });

  ipcMain.handle(appIconChannels.reset, async (): Promise<AppIconResult> => {
    try {
      await store.clear();
    } catch (error) {
      return failure(error);
    }
    await presentPackaged();
    console.info(`[app-icon] 已恢复打包图标（${process.platform}）`);
    return { ok: true };
  });

  ipcMain.handle(appIconChannels.saveUpload, async (_event, request: unknown): Promise<AppIconResult> => {
    const png = payloadPng(request);
    const invalid = validateUploadPng(png);
    if (invalid !== null) return { ok: false, error: invalid };
    const bytes = png as Uint8Array;
    if (decode(bytes) === null) return { ok: false, error: "PNG 解不出图像" };
    try {
      await store.writeUpload(bytes);
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(appIconChannels.readUpload, async (): Promise<AppIconUploadReadResult> => {
    try {
      const bytes = await store.readUpload();
      return { ok: true, dataUrl: bytes === null ? null : `data:image/png;base64,${Buffer.from(bytes).toString("base64")}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** 新建主窗口时的图标选项（Windows / Linux 才有意义；没应用过就不传，用打包图标） */
export function windowIconOption(): { icon: NativeImage } | Record<string, never> {
  const image = current;
  return process.platform !== "darwin" && image !== null ? { icon: image } : {};
}
