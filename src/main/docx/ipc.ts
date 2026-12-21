/**
 * docx 的 IPC —— 四层契约的第 2 层（契约在 `shared/docx.ts`）。
 *
 * 白名单与 `fs:read` 同一道：`resolveFileRoots` 现算 + `whitelistedTargetPath` 做 realpath
 * 之后的前缀校验。写入通道因此比读通道更危险——它同样只允许落在会话的三类根之内，
 * 且只认 `.docx`（realpath 之后判，改名的软链接被拒）。
 *
 * 这里多三件事：
 *   1. **打开时盖章**：段落标识不完整的包进线程补 `w14:paraId`，把盖章后的字节交给
 *      renderer 当编辑基线（磁盘不动，首次保存自然写回）。失败不拦打开。
 *   2. **写权租约**（2026-12-21）：同一份文档（realpath + dev/ino 认身份）只有一个窗口
 *      能写。第一个打开它的窗口拿到 `writable:true` + `leaseId`；后来的窗口只读。
 *      `docx:save` 必须带令牌，非持有者回 `read-only`、一个字节都不写；`docx:release`
 *      还权。窗口导航 / 渲染进程崩溃 / webContents 销毁由租约兜底收掉。
 *      同一窗口的 open 按到达次序串行（`SerialQueue`）；保存落盘后按新 inode 重绑租约。
 *      四轮：保存授权只认令牌 + 窗口 + 文档身份（不比请求的会话 / 工作区）；活跃标签
 *      可用 `docx:lease-update` 更新租约的会话 / 工作区，重读盘用 `reuseLeaseId` 续租。
 *   3. **agent 的 `edit_docx` 中转**：按租约找到持有写权的窗口（`dispatch.ts`），并把
 *      会话 / 工作区对不上的请求拒在门外——另一条会话的 agent 不能改这一份。
 */
import { ipcMain } from "electron";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import {
  isDocxFile,
  type DocxEditReplyMessage,
  type DocxLeaseUpdateRequest,
  type DocxLeaseUpdateResult,
  type DocxOpenRequest,
  type DocxOpenResult,
  type DocxReleaseRequest,
  type DocxReleaseResult,
  type DocxSaveRequest,
  type DocxSaveResult,
} from "../../shared/docx.ts";
import type { SessionStore } from "../session/store.ts";
import type { WorkspaceStore } from "../workspace/store.ts";
import { resolveFileRoots } from "../files/roots.ts";
import { whitelistedTargetPath } from "../files/list.ts";
import { dispatchDocxEdit, settleDocxEditReply } from "./dispatch.ts";
import { DocxLeaseRegistry, docxIdentity, docxPathKey, docxSaveDenial, SerialQueue } from "./lease.ts";
import { readDocxFile } from "./read.ts";
import { ensureParaIdStamp } from "./stamp.ts";
import { saveDocxFile } from "./write.ts";

/**
 * 全应用唯一的一份写权账。`index.ts` 里 agent 的 `edit_docx` 处理也读它（按租约找窗口），
 * 所以从这里导出，不藏在 `registerDocxIpc` 的闭包里。
 */
export const docxLeases = new DocxLeaseRegistry();

/**
 * 同一个窗口对同一份文档的 open 串行化。并发 / StrictMode 的两次 open 若反序落定，
 * 旧那次会给出租约里**最新的**令牌，而它的结果已经被 renderer 丢掉——活令牌没人认。
 * 键在 handler 入口同步取（webContents + 正规化目录），所以入队次序 = IPC 到达次序。
 */
const docxOpenQueue = new SerialQueue();

/**
 * @param backupDir 上一版的备份根（`<userData>/docx-backups`）。备份放应用数据目录，
 * 不进工作区——工作区里多出来的文件会出现在文件面板与 git 状态里。
 */
export function registerDocxIpc(workspaces: WorkspaceStore, sessions: SessionStore, backupDir: string): void {
  ipcMain.handle(ipcChannels.docxOpen, (event, req: DocxOpenRequest): Promise<DocxOpenResult> => {
    const queueKey = `${event.sender.id}\u0000${docxPathKey(req.dir)}`;
    return docxOpenQueue.run(queueKey, () => openDocx(event, req));
  });

  async function openDocx(event: Electron.IpcMainInvokeEvent, req: DocxOpenRequest): Promise<DocxOpenResult> {
    const roots = await resolveFileRoots(workspaces, sessions, req);
    // 打开也走 whitelistedTargetPath：文件在打开这一刻已经被外部删掉时，要回
    // invalid(missing) 让面板说一句人话，而不是把「目录不存在」的原始报错糊上去
    // （编辑器开着、用户在文件管理器里删了它、再点刷新——这是真会发生的顺序）
    const target = await whitelistedTargetPath(roots, req);
    if ("missing" in target) return { kind: "invalid", reason: "missing", size: 0, modifiedAt: 0 };
    if (!isDocxFile(target.path)) throw new Error(`Not a Word document: ${target.path}`);
    const result = await readDocxFile(target.path);
    if (result.kind !== "docx") return result;
    /*
     * 写权在**读成功之后**登记：too-large / 加密 / 坏包都没有可编辑的窗口，不该占着
     * 那份文档的写权（用户可能正要在另一份文件 / Word 里处理它）。身份拿不到 = 文件
     * 在读与登记之间被删了，按 missing 回，不拿假身份占租约。
     */
    const identity = await docxIdentity(target.path);
    if (identity === null) return { kind: "invalid", reason: "missing", size: 0, modifiedAt: 0 };
    docxLeases.watch(event.sender);
    const grant = docxLeases.acquire({
      key: identity.key,
      path: identity.path,
      // 重新读盘：活跃标签带着自己当前那条令牌来，验证通过就续租（更新 owner + 轮换令牌）。
      // 新标签没有令牌、别的标签的令牌对不上文档，都走普通申请（另一会话只读）。
      reuseLeaseId: typeof req.reuseLeaseId === "string" ? req.reuseLeaseId : null,
      owner: {
        webContentsId: event.sender.id,
        sessionId: req.sessionId ?? null,
        workspaceId: req.workspaceId ?? null,
      },
    });
    // 盖章：判据是包里的 paraId 覆盖率（见 stamp.ts）。`hash` 仍是磁盘原始内容的 hash，
    // 保存时的冲突判据不能换成盖章后的字节。
    const stamped = await ensureParaIdStamp(result.data, result.stats);
    return {
      ...result,
      data: stamped.data,
      stamp: stamped.stamp,
      writable: grant.granted,
      leaseId: grant.granted ? grant.lease.leaseId : null,
    };
  }

  ipcMain.handle(ipcChannels.docxSave, async (event, req: DocxSaveRequest): Promise<DocxSaveResult> => {
    /*
     * 写权先判：不是持有者的保存**一个字节都不动**（P0-2）。令牌是主进程发的，要同时
     * 对上窗口与**这一份**文档（另一个标签没令牌、或拿别的文档的令牌写都不算数）；
     * **不比请求的会话 / 工作区**——那两样是 owner 元数据，会随新任务拿到 sessionId、
     * 切工作区而变，拿它们卡保存等于用户换个工作区就把自己挡在门外。
     */
    if (typeof req.leaseId !== "string" || !docxLeases.canWrite(req.leaseId, event.sender.id)) {
      return { kind: "read-only", reason: "not-owner" };
    }
    const roots = await resolveFileRoots(workspaces, sessions, req.target);
    // 写通道用 whitelistedTargetPath：文件被外部删掉时它仍给出合法路径，
    // 「文件没了」于是走到 saveDocxFile 的 conflict(missing)，而不是一句
    // 「目录不存在」的原始 IPC 报错（2026-10-24 评审复现）
    const target = await whitelistedTargetPath(roots, req.target);
    if ("missing" in target) return { kind: "conflict", reason: "missing", modifiedAt: null };
    if (!isDocxFile(target.path)) throw new Error(`Not a Word document: ${target.path}`);
    const denial = docxSaveDenial(docxLeases, {
      leaseId: req.leaseId,
      webContentsId: event.sender.id,
      path: target.path,
    });
    if (denial !== null) return { kind: "read-only", reason: "not-owner" };
    if (!(req.data instanceof Uint8Array)) throw new Error("docx:save expects the serialized document bytes");
    const saved = await saveDocxFile({
      path: target.path,
      expectedHash: req.expectedHash,
      data: req.data,
      backupDir,
    });
    /*
     * 保存是「临时文件 + rename」，落盘后磁盘上那份是**新 inode**。租约还挂旧身份的话，
     * 第二个窗口拿新身份来 open 会以为没人持有、拿到 writable 并发保存（2026-12-21 二轮
     * 复现）。这里立刻按新身份重绑同一条租约：令牌与持有者不变，但新身份归它。
     */
    if (saved.kind === "saved") {
      const identity = await docxIdentity(target.path);
      if (identity !== null) docxLeases.rebind(req.leaseId, identity);
    }
    return saved;
  });

  // 还权（关标签 / 编辑器卸载）。不需要白名单：它只动内存里自己那条租约，
  // 而且 token + webContents 双重对号，乱序 / 重复都安全
  ipcMain.handle(ipcChannels.docxRelease, (event, req: DocxReleaseRequest): DocxReleaseResult => {
    if (typeof req.leaseId !== "string") return { released: false };
    return { released: docxLeases.release(req.leaseId, event.sender.id) };
  });

  // 活跃标签的会话 / 工作区变了（新任务拿到正式 sessionId、切工作区）：更新租约的 owner
  // 元数据，agent 的 edit_docx 才能按完整 owner 找到这个标签。只验证令牌 + 窗口 + 文档
  // （不要求目标在新根的 whitelist 里：文档已经在这个标签里打开着，租约本身就是授权）。
  ipcMain.handle(
    ipcChannels.docxLeaseUpdate,
    async (event, req: DocxLeaseUpdateRequest): Promise<DocxLeaseUpdateResult> => {
      if (typeof req.leaseId !== "string" || req.target === undefined || typeof req.target.dir !== "string") {
        return { updated: false };
      }
      const identity = await docxIdentity(req.target.dir);
      if (identity === null) return { updated: false };
      const lease = docxLeases.updateOwner({
        leaseId: req.leaseId,
        webContentsId: event.sender.id,
        identity,
        owner: {
          webContentsId: event.sender.id,
          sessionId: req.target.sessionId ?? null,
          workspaceId: req.target.workspaceId ?? null,
        },
      });
      return { updated: lease !== undefined };
    },
  );

  // renderer 对 agent 编辑请求的回执。迟到的回执（已超时）直接丢弃——丢弃比结算两次安全
  ipcMain.handle(ipcChannels.docxEditReply, (event, reply: DocxEditReplyMessage): void => {
    // 只认被请求的那个窗口的回执：别的窗口拿着 requestId 不能替它结账
    settleDocxEditReply(reply, event.sender.id);
  });
}

export { dispatchDocxEdit };
