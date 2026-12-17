/**
 * xlsx 解析 / 写回的 worker 线程入口（打包成独立的 `out/main/xlsx-worker.js`，入口在
 * `electron.vite.config.ts` 的 main.input 里）。
 *
 * 为什么是线程而不是主进程内直接读：ExcelJS 解一份 20000 行 × 60 列的工作簿实测
 * 2.3 s，其中有一次 ~1.1 s 的连续同步解析——放在主进程里就是窗口整段假死。线程
 * 里的堆不进主进程的事件循环，窗口照常绘帧。写回同理：重新打包整份 zip 也是秒级
 * 的 CPU 活（见 `edit.ts`）。
 *
 * 线程是**无状态**的：一条消息一次读 / 写，回执带请求 id。多张表 / 多次刷新 / 多次
 * 保存就是多条消息，主进程侧按 id 对号（`service.ts`）。**消息严格串行处理**：
 * 上一条的异步任务（读 / 写）完成后才处理下一条——之前每条消息立即起 async 任务，
 * 同一份文件的两次保存实际会并发改写同一份 zip。
 */
import { parentPort } from "node:worker_threads";
import { readXlsxPreview } from "./read.ts";
import { writeXlsxCells } from "./edit.ts";
import type { XlsxWorkerReply, XlsxWorkerRequest } from "./service.ts";

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

if (parentPort !== null) {
  const port = parentPort;
  // 串行链：链本身永远 resolve（每条任务内部已 catch），下一条接在它后面
  let chain: Promise<void> = Promise.resolve();
  port.on("message", (request: XlsxWorkerRequest) => {
    chain = chain.then(async () => {
      let reply: XlsxWorkerReply;
      try {
        if (request.kind === "edit") {
          const result = await writeXlsxCells(request.path, request.edits, request.expected);
          reply = { id: request.id, ok: true, result };
        } else {
          const preview = await readXlsxPreview(request.path, { sheet: request.sheet });
          reply = { id: request.id, ok: true, preview };
        }
      } catch (cause) {
        reply = { id: request.id, ok: false, error: failMessage(cause) };
      }
      try {
        port.postMessage(reply);
      } catch {
        // 端口已关（主进程 terminate）：这条回执没人收，别让串行链卡成 rejection
      }
    }).catch(() => undefined);
  });
}
