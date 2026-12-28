/**
 * 测试读仓库里的源码、样式、文档时都走这里：行尾一律给 LF。
 * Windows 上 core.autocrlf=true 的检出是 CRLF，测试里写的 `\n`、`^…$` 正则不该跟着检出方式变。
 * 只给测试用（文件名里的 `.test-util`），不进任何打包入口。
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const lf = (text: string): string => text.replace(/\r\n/g, "\n");

export function readSource(path: string | URL): string {
  return lf(readFileSync(path, "utf8"));
}

export async function readSourceAsync(path: string | URL): Promise<string> {
  return lf(await readFile(path, "utf8"));
}
