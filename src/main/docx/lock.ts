/**
 * Word 的 `~$` 占用文件（owner file）检测。
 *
 * Word 打开一份文档时会在同一目录留下一个 `~$…` 文件，关掉文档才删。它的命名规则
 * 随文件名长度而变（实测与微软文档口径不完全一致），所以这里按候选名逐个探：
 *
 *   1. `~$<完整文件名>`     —— 短文件名（`~$a.docx`）与部分版本用这一种；
 *   2. `~$<去掉首字符>`     —— 长文件名常见形态（`paper.docx` → `~$aper.docx`）；
 *   3. `~$<去掉前两字符>`   —— 微软文档描述的另一形态（`paper.docx` → `~$per.docx`）。
 *
 * 只探**这一份文档自己的**候选名，不扫目录里的所有 `~$` 文件：同一目录下别的文档的
 * 占用文件不该拦住这份。三个名字都只取 basename 再拼回同目录，路径不会越界。
 *
 * 这里只回「锁在不在、叫什么」这个事实；「先在 Word 里关闭它」那句话在 renderer 的
 * messages 表里拼（主进程不回句子）。
 */
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isNotFound } from "../fs-errors.ts";

/** 这份 docx 可能对应的 `~$` 文件名（不含目录），按从完整名到截短名排列、去重 */
export function docxLockNames(path: string): string[] {
  const name = basename(path);
  const names = new Set<string>([`~$${name}`]);
  if (name.length > 1) names.add(`~$${name.slice(1)}`);
  if (name.length > 2) names.add(`~$${name.slice(2)}`);
  return [...names];
}

/** 同目录里是否存在这份文档的 Word 占用文件；在就回它的文件名，不在回 null */
export async function findDocxLock(path: string): Promise<string | null> {
  const dir = dirname(path);
  for (const name of docxLockNames(path)) {
    try {
      const stats = await stat(join(dir, name));
      if (stats.isFile()) return name;
    } catch (error) {
      // 「这里没有」是正常结果；读不出来（权限 / 目录没了）不能当成「没锁」，
      // 否则下一次保存会绕过检测去覆盖一份正被 Word 打开的文件
      if (!isNotFound(error)) throw error;
    }
  }
  return null;
}
