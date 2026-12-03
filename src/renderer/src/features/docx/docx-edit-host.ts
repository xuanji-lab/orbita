/**
 * docx 编辑宿主登记表：**谁在这台窗口里开着那份文档，由谁去写**。
 *
 * 主进程把 agent 的 `edit_docx` 请求推过来（`api.docx.onEditRequest`），这里按路径找到
 * 当前挂着的 docx 编辑器，把请求交给它（`applyDocxEdit`），再用 `replyEdit` 把结论送回去。
 * 没开着的文档一律回 `not-open`——**没有任何兜底写盘**：docx 的权威副本在编辑器内存里。
 *
 * 只登记当前可见的那一个（文件面板同一时刻只渲染激活标签的预览），所以这里是一张
 * 「路径 → 宿主」的小表，不做多窗口 / 多实例调度。
 *
 * **订阅是常驻的**（`listenForDocxEditRequests`，由 `main.tsx` 在首帧之前挂上）：
 * 以前订阅跟着第一份 docx 打开才建立，本次运行还没开过文档时主进程的请求没有收件人，
 * 只能等满 10 s 回 `busy`——第一次用 `edit_docx` 的用户就是这么白等的。常驻之后，
 * 没有宿主的那条路（最常见：文档还没在面板里打开）当场回 `not-open`。
 * 10 s 超时只留给「宿主已登记但不回执」的病态情况（判定在主进程，见 main/docx/ipc.ts）。
 */
import { docxEditFailure, sameDocxPath, type DocxAgentEditRequest, type DocxEditOutcome } from "../../../../shared/docx.ts";
import type { DocxEditReplyMessage, DocxEditRequestMessage } from "../../../../shared/docx.ts";
import { api } from "../../api.ts";

export interface DocxEditHost {
  /** 宿主开着的那份文档（与 `request.dir` 同一个字符串） */
  path: string;
  /**
   * 把一条请求写进活编辑器；抛错由这里兜成 `engine` 失败，别让主进程等到超时。
   * `author` 是主进程给的修订署名（用户本人，模型不能选）。
   */
  apply: (request: DocxAgentEditRequest, author: string) => DocxEditOutcome | Promise<DocxEditOutcome>;
}

const hosts: DocxEditHost[] = [];
let listening = false;

function hostFor(path: string): DocxEditHost | null {
  // 后登记的优先（同一个路径重挂时旧的退订回调可能还没跑完）
  for (let i = hosts.length - 1; i >= 0; i -= 1) {
    const host = hosts[i] as DocxEditHost;
    if (sameDocxPath(host.path, path)) return host;
  }
  return null;
}

/**
 * 处理一条编辑请求。**纯核**（查宿主与回执由调用方注入）：`node --test` 直接验
 * 「没有宿主时立刻回 not-open、带上路径、不排任何等待」。
 */
export async function handleDocxEditRequest(
  message: DocxEditRequestMessage,
  deps: { find: (path: string) => DocxEditHost | null; reply: (message: DocxEditReplyMessage) => void },
): Promise<void> {
  const host = deps.find(message.request.path);
  if (host === null) {
    deps.reply({
      requestId: message.requestId,
      outcome: docxEditFailure("not-open", { path: message.request.path }),
    });
    return;
  }
  let outcome: DocxEditOutcome;
  try {
    outcome = await host.apply(message.request, message.author);
  } catch (cause) {
    outcome = docxEditFailure("engine", { path: message.request.path, detail: cause instanceof Error ? cause.message : String(cause) });
  }
  deps.reply({ requestId: message.requestId, outcome });
}

/**
 * 挂上常驻订阅。**窗口启动时调一次**（main.tsx）；重复调用是幂等的。
 * 刻意不在模块加载时自动执行：模块级副作用会让 `node --test` 里一 import 就去碰桥。
 */
export function listenForDocxEditRequests(): void {
  if (listening) return;
  listening = true;
  api.docx.onEditRequest((message) => {
    void handleDocxEditRequest(message, {
      find: hostFor,
      reply: (reply) => {
        api.docx.replyEdit(reply);
      },
    });
  });
}

/** 登记一个 host；返回值必须在该编辑器卸载时调用（否则请求会投给已经卸掉的视图） */
export function registerDocxEditHost(host: DocxEditHost): () => void {
  // 正常路径由 main.tsx 已经挂过；这里兜住「模块被单独 import」的路径（幂等）
  listenForDocxEditRequests();
  const entry: DocxEditHost = host;
  hosts.push(entry);
  return () => {
    const at = hosts.indexOf(entry);
    if (at !== -1) hosts.splice(at, 1);
  };
}
