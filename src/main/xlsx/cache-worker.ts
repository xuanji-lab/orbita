/**
 * formula-cache worker 的线程入口（打包成独立的 `out/main/cache-worker.js`，入口在
 * `electron.vite.config.ts` 的 main.input 里）。
 *
 * 无状态：一条消息一次 scan / apply，回执带请求 id。解压、扫 XML、重打包、哈希都在
 * 这条线程里；主进程只有 IPC / 异步 spawn / stat（P0-1）。
 */
import { parentPort } from "node:worker_threads";
import { applyFormulaCacheValuesInProcess, scanFormulaCachesInProcess } from "./cache.ts";
import type { FormulaCacheWorkerReply, FormulaCacheWorkerRequest } from "./cache-service.ts";

const failMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

if (parentPort !== null) {
  parentPort.on("message", (request: FormulaCacheWorkerRequest) => {
    const task =
      request.kind === "scan"
        ? scanFormulaCachesInProcess(request.path, request.maxCells).then(
            (scan): FormulaCacheWorkerReply => ({ id: request.id, ok: true, kind: "scan", scan }),
          )
        : applyFormulaCacheValuesInProcess(
            request.path,
            request.fingerprint,
            new Map(request.values),
            request.maxCells,
          ).then((apply): FormulaCacheWorkerReply => ({ id: request.id, ok: true, kind: "apply", apply }));
    void task.then(
      (reply) => parentPort?.postMessage(reply),
      (cause: unknown) => {
        const reply: FormulaCacheWorkerReply = { id: request.id, ok: false, error: failMessage(cause) };
        parentPort?.postMessage(reply);
      },
    );
  });
}
