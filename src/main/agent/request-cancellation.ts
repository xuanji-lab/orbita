/**
 * 在途请求的取消登记表（主进程侧）。
 *
 * **为什么需要它**：agent 工具那一轮的 AbortSignal 只放开了 agent 进程里的等待；
 * OfficeCLI / pandoc 跑在主进程，不知道「这一轮被停了」，就会一直跑到自己的超时
 * （最坏 240 秒），期间占着文件句柄，还可能留下半截 tmp 与没人认领的备份。
 * 工具被停时会发 `cancelAgentRequest`（requestId 与请求事件同一个），这里按 id
 * 找回那条请求的 AbortController 并 abort——信号一路传到 spawn（杀整棵进程树）与
 * 清理逻辑（删空备份 / 删半截 tmp）。
 *
 * **两条兜底**：轮次结束（phase idle）与 agent 进程退出时按会话 / 全量取消，不依赖
 * 取消消息一定送得到（进程被强杀时最后一条消息就没了）。登记项带 sessionId 就是为了
 * 这一步。
 *
 * 取消是幂等的：找不到 requestId（已完成 / 已经取消过 / 这类请求根本不登记）时
 * 什么都不做，也不回执。
 */
export class RequestCancellationRegistry {
  private readonly entries = new Map<string, { controller: AbortController; sessionId: string }>();

  /** 登记一条请求，返回它的 signal。调用方必须在落定（无论成败）时 `end()`。 */
  begin(requestId: string, sessionId: string): AbortSignal {
    const existing = this.entries.get(requestId);
    if (existing !== undefined) return existing.controller.signal;
    const controller = new AbortController();
    this.entries.set(requestId, { controller, sessionId });
    return controller.signal;
  }

  /** 这条请求落定：注销登记（已取消的也一并清掉，取消本身只 abort 一次） */
  end(requestId: string): void {
    this.entries.delete(requestId);
  }

  /** 取消一条：返回是否找到在途请求（测试与日志用） */
  cancel(requestId: string): boolean {
    const entry = this.entries.get(requestId);
    if (entry === undefined) return false;
    entry.controller.abort();
    return true;
  }

  /** 一条会话的这一轮结束：它名下还挂着的请求全部取消，返回条数 */
  cancelSession(sessionId: string): number {
    let count = 0;
    for (const [requestId, entry] of this.entries) {
      if (entry.sessionId !== sessionId) continue;
      entry.controller.abort();
      count += 1;
    }
    return count;
  }

  /** agent 进程没了：全部取消（那次工具调用已随进程消失，没人再等它的回执） */
  cancelAll(): number {
    const count = this.entries.size;
    for (const entry of this.entries.values()) entry.controller.abort();
    return count;
  }

  /** 当前登记条数（测试与排障用） */
  get size(): number {
    return this.entries.size;
  }
}
