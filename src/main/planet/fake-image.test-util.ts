/**
 * 测试里顶替真读图（ipc.ts 的 nativeImage 裁球转 data URL）的替身：回 `data:<文件名>`。
 * 文件名按路径规则取，不按 `/` 切：产品给的是本机的完整路径，Windows 上是反斜杠。
 */
import path, { type PlatformPath } from "node:path";

export function fakeImageData(file: string, paths: Pick<PlatformPath, "basename"> = path): string {
  return `data:${paths.basename(file)}`;
}
