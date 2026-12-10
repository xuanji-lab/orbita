/**
 * 把「当前已加载的对谈」拼成 Markdown（导出 / 分享用），以及把一条回答变成引用块。
 *
 * 纯函数、不碰界面也不碰平台：两种出口（系统分享 / 复制到剪贴板）拿的是同一段字，
 * 不会出现「分享出去的和复制出来的不一样」。文案走 `Copy`（`model/Copy.ets`），这里只管结构。
 *
 * 三条口径：
 * 1. **只写调用方给的 entries**——也就是界面上已经载入的那一段；更早的在电脑上，导出不假装有；
 *    范围那句由 `Copy.exportScope` 写在开头，收件人一眼知道这不是全量。
 * 2. **过程与图片只记数量**（`[过程 3 步]` / `[图片 2 张]`）：步骤细节和图片本身都没随尾部下来，
 *    编不出来也不该编。
 * 3. **有长度上限**：系统分享走 IPC（超大有上限），一段几千条的长对话不该把分享面板卡死；
 *    超了就截断并明确写「已按长度截断」，不静默少一段。
 */
import { Copy, TailEntry } from 'common';

/** 契约值：用户说的话（见 `protocol/Wire.ets` 的 `TailEntry.kind`） */
const KIND_USER: string = 'user';
/** 契约值：过程（工具步数） */
const KIND_PROCESS: string = 'process';
/** 引用最多取原文多少字（UTF-16），超了截断加省略号 */
const MAX_QUOTE: number = 800;
/** 导出 / 分享的 Markdown 总长上限（字形数），超了截断并标注 */
const MAX_MARKDOWN: number = 60000;

/**
 * 一条回答 → 引用块：`> ` + 原文。
 * 多行的原文逐行加 `>`——只给第一行加的话，Markdown 里第二行起会掉出引用块，
 * 引到别人那儿就变成「他说的」和正文混在一起。超长先截再分行（截断点不落半行之外也无所谓，
 * 反正后面补了省略号）。
 */
export function quoteOf(text: string): string {
  if (text === '') {
    return '';
  }
  let body: string = text;
  if (body.length > MAX_QUOTE) {
    body = `${body.slice(0, MAX_QUOTE)}…`;
  }
  const lines: string[] = body.split('\n');
  const quoted: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    quoted.push(`> ${lines[i]}`);
  }
  return quoted.join('\n');
}

/** 已加载的对谈 → Markdown：标题、工作区、范围说明，然后逐条（用户 / 助手 / 过程 / 图片） */
export function chatMarkdown(title: string, workspace: string, entries: TailEntry[]): string {
  const lines: string[] = [];
  lines.push(`# ${title === '' ? Copy.exportUntitled : title}`);
  if (workspace !== '') {
    lines.push('', `${Copy.exportWorkspace}${workspace}`);
  }
  lines.push('', Copy.exportScope(entries.length));
  for (let i = 0; i < entries.length; i += 1) {
    const item: TailEntry = entries[i];
    if (item.kind === KIND_PROCESS) {
      lines.push('', Copy.exportProcess(item.steps));
      continue;
    }
    const text: string = item.text === null ? '' : item.text;
    if (text !== '') {
      lines.push('', `## ${item.kind === KIND_USER ? Copy.exportRoleUser : Copy.exportRoleAssistant}`, '', text);
    }
    if (item.images > 0) {
      lines.push('', Copy.exportImages(item.images));
    }
  }
  const markdown: string = lines.join('\n');
  if (markdown.length <= MAX_MARKDOWN) {
    return markdown;
  }
  return `${markdown.slice(0, MAX_MARKDOWN)}\n\n${Copy.exportTruncated}`;
}
