import { randomUUID } from "node:crypto";

/**
 * agent 工具 → 主进程的 requestId 问答通道（4-3 立，B-1 泛化）。
 *
 * agent 只发带 requestId 的请求事件，主进程调自己的 store 后回命令结掉 promise
 * （permission 问答的同款模式）。消息类型在 shared/agent-ipc.ts，目前三对：
 * skillWriteRequest / mcpWriteRequest / readTaskRequest——本类不认识具体形状，
 * 只管配对、超时与「迟到回执丢弃」。
 *
 * 超时兜底：工具调用不悬死（主进程崩了的话，超时后模型拿到一句人话而不是永远
 * 转圈）。各消息对的失败分支同形（`{ ok: false, error }`），超时值借道它回。
 * 默认 30 秒；调用方可按请求放宽——浏览器导航要等页面加载，30 秒对慢站不够，
 * 而主进程侧有自己更短的超时，这里只是「主进程失联」的兜底。
 *
 * **取消（2026-12-20）**：`request` 可以带一个 AbortSignal（工具那一轮被停止 / 抢跑）。
 * 到点做两件事，顺序不能反：
 *   1. 发 `cancelAgentRequest`——主进程据此杀掉 OfficeCLI / pandoc 的整棵进程树并
 *      清掉半截产物。只放开这一端的等待的话，进程会一直跑到主进程自己的超时。
 *   2. 丢掉这一条登记并 reject("Stopped")——工具立刻返回；之后到的回执因为
 *      requestId 不认识被静默丢弃（resolve 本来就这样）。
 * 取消是单向的、没有回执：主进程找不到 requestId（已完成 / 已经取消过 / 这类请求
 * 本来就不登记）时什么都不做。
 */
const DEFAULT_TIMEOUT_MS = 30_000;

interface Pending {
  settle: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** 取消监听器（signal 的）；settle / reject 时摘掉，别让长命 signal 攒闭包 */
  detach?: () => void;
}

export class RequestBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly sendEvent: (event: object) => void;

  constructor(sendEvent: (event: object) => void) {
    this.sendEvent = sendEvent;
  }

  /** 发一个请求事件并等回执。结果形状由调用方声明——各消息对的载荷不同。 */
  request<T>(event: Record<string, unknown>, timeoutMs: number = DEFAULT_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
    const requestId = randomUUID();
    // 已经停了：连请求都不发（否则主进程会为一个没人等的请求起进程）
    if (signal?.aborted === true) return Promise.reject(new Error("Stopped"));
    return new Promise<T>((resolve, reject) => {
      const finish = (): Pending | undefined => {
        const entry = this.pending.get(requestId);
        if (entry === undefined) return undefined;
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.detach?.();
        return entry;
      };
      const timer = setTimeout(() => {
        finish();
        resolve({ ok: false, error: `主进程没有在 ${Math.round(timeoutMs / 1000)} 秒内回执（进程可能已退出）` } as T);
      }, timeoutMs);
      // 在途请求本身不该让进程活着（agent 进程靠 IPC 端口保活；测试里被中止的长等待不拖住退出）
      timer.unref();
      const entry: Pending = { settle: resolve as (result: unknown) => void, reject, timer };
      this.pending.set(requestId, entry);
      if (signal !== undefined) {
        const onAbort = (): void => {
          // 先让主进程知道：它那边有进程树要杀、有半截产物要清。再丢自己的登记，
          // 之后到的主进程回执就成了「迟到的回执」，按不认识丢弃。
          this.sendEvent({ type: "cancelAgentRequest", requestId });
          const current = finish();
          if (current === undefined) return;
          current.reject(new Error("Stopped"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.detach = () => signal.removeEventListener("abort", onAbort);
        // 登记与挂监听之间 signal 刚好被触发：监听不会补发，自己补一刀
        if (signal.aborted === true) {
          onAbort();
          return;
        }
      }
      this.sendEvent({ ...event, requestId });
    });
  }

  /** runtime 收到 *Result 命令时调这个。超时 / 取消之后到的回执：丢弃。 */
  resolve(requestId: string, result: unknown): void {
    const pending = this.pending.get(requestId);
    if (pending === undefined) return; // 超时 / 取消后到的回执：丢弃
    clearTimeout(pending.timer);
    pending.detach?.();
    this.pending.delete(requestId);
    pending.settle(result);
  }

  /** 当前在途条数（测试与排障用；业务不读它做判断） */
  get inFlight(): number {
    return this.pending.size;
  }
}
