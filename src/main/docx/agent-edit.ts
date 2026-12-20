/**
 * agent 的 `edit_docx`：主进程这一层（白名单 + 找窗口 + 回执中转）。
 *
 * **docx 的唯一写入口是 renderer 里活着的那个编辑器**（`applyAIEditOperations`）。agent
 * 直接改磁盘会从两头发作：文件面板里那份文档带着用户未保存的改动，磁盘上的 hash 早过时了；
 * 写盘再撞 #308 的 `expectedHash` 冲突，用户改了半天的段落就没了。所以这里什么都不写，
 * 只把请求送进窗口（`dispatchDocxEdit`），等 renderer 回执。
 *
 * 白名单与 `fs:read` 同一道：路径必须落在这条会话的根之内（realpath 之后判，改名的
 * 软链接一样被拒），且只认 `.docx`。
 */
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { systemUserName } from "./metadata.ts";
import {
  isDocxFile,
  type DocxAgentEditRequest,
  type DocxEditOutcome,
  type DocxEditRequestMessage,
} from "../../shared/docx.ts";
import type { FileRoot } from "../../shared/files.ts";
import { isInside } from "../path-boundary.ts";
import { docxIdentity, type DocxLease, type DocxLeaseRegistry } from "./lease.ts";

export interface DocxEditDeps {
  /** 这条会话允许的根（主进程现算，见 resolveFileRoots） */
  roots: readonly FileRoot[];
  /** 写权租约表：只认持有写权的那个窗口，不按「第一个主窗口」猜 */
  leases: Pick<DocxLeaseRegistry, "findByIdentity">;
  /** 把请求交给持有写权的窗口（测试注入一个假的）；第二个参数是那条租约 */
  dispatch: (message: DocxEditRequestMessage, lease: DocxLease) => Promise<DocxEditOutcome>;
}

/** 路径 → 白名单内的真实路径；不在根内 / 不是 docx / 不存在都回一句人话 */
async function resolveTarget(roots: readonly FileRoot[], path: string): Promise<{ path: string } | { error: string }> {
  if (!isAbsolute(path)) return { error: `需要一个绝对路径：${path}` };
  if (!isDocxFile(path)) return { error: `只能编辑 Word 文档（.docx）：${path}` };
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return { error: `这份文档不在磁盘上了（或无权读取）：${path}` };
  }
  const allowed = await Promise.all(
    roots.map(async (root) => {
      if (!root.exists) return null;
      try {
        return await realpath(root.path);
      } catch {
        return null;
      }
    }),
  );
  if (!allowed.some((root) => root !== null && isInside(root, real))) {
    return { error: `这份文档不在当前会话的可写目录里：${path}` };
  }
  return { path: real };
}

/**
 * 一条 `edit_docx` 请求的完整处理（任何路径都回值、不抛——抛出去 agent 进程里那次
 * 工具调用就只能拿到一句 Electron 的原始报错）。
 */
export async function applyDocxEditRequest(
  deps: DocxEditDeps,
  event: { sessionId: string; workspaceId: string | null; request: DocxAgentEditRequest },
): Promise<DocxEditOutcome> {
  const target = await resolveTarget(deps.roots, event.request.path);
  if ("error" in target) return { ok: false, reason: "invalid", error: target.error };
  /*
   * 写权按文件身份找（realpath + dev/ino）：路径的大小写变体、软链接、硬链接都落到
   * 同一条租约。没有租约 = 这份文档没在任何窗口里打开，回 not-open（绝不兑底写盘）。
   */
  const identity = await docxIdentity(target.path);
  // 按身份找；保存刚换过 inode / 文件在外部被换掉时退回路径（见 lease.findByIdentity）
  const lease = identity === null ? undefined : deps.leases.findByIdentity(identity);
  if (identity === null || lease === undefined) {
    return {
      ok: false,
      reason: "not-open",
      error: `这份文档现在没有在应用内打开：${target.path}。请让用户在文件面板里打开它再改。`,
    };
  }
  /*
   * 会话 / 工作区对不上就不是「这条会话的文档」：另一条会话的 agent 只能看到自己的
   * 会话上下文，改这里会让修订落在用户没在看的那个窗口里。只读拒绝，不改内容。
   */
  if (lease.owner.sessionId !== event.sessionId || lease.owner.workspaceId !== (event.workspaceId ?? null)) {
    return {
      ok: false,
      reason: "readonly",
      error: `这份文档正在另一个会话或工作区里打开（持有写权的不是当前会话）：${target.path}。请到那个会话的窗口里改，或先在那里关掉这份文档。`,
    };
  }
  const message: DocxEditRequestMessage = {
    requestId: `docx-edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: event.sessionId,
    // 修订署名是用户本人（与保存时的作者戳同一口径，见 metadata.ts）；模型不能指定
    author: systemUserName(),
    // 路径已在主进程核准（realpath 之后），renderer 拿它去认「是不是我这份文档」
    request: { ...event.request, path: target.path, sessionId: event.sessionId, workspaceId: event.workspaceId },
  };
  return deps.dispatch(message, lease);
}
