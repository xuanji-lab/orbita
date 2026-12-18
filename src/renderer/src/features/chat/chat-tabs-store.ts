import type { ChatSession } from "./useChatSession.ts";

type Listener = () => void;
type Snapshot = readonly (readonly [string, unknown])[];

/**
 * 活动标签查看槽的窄桥：每个标签组件持有自己的 useSessionView，App 只订阅当前
 * 活动槽。函数引用不参与变化判定——useSessionView 每次渲染会重建 send 等闭包，
 * 拿整对象浅比会让「发布 → App 重渲染 → 再发布」形成无意义循环。
 */
function snapshotOf(view: object): Snapshot {
  return Object.entries(view).filter((entry): entry is [string, unknown] => typeof entry[1] !== "function");
}

function sameSnapshot(a: Snapshot | undefined, b: Snapshot): boolean {
  if (a === undefined || a.length !== b.length) return false;
  return a.every(([key, value], index) => b[index]?.[0] === key && Object.is(b[index]?.[1], value));
}

export class ChatTabViewStore<T extends object = ChatSession> {
  private views = new Map<string, T>();
  private snapshots = new Map<string, Snapshot>();
  private listeners = new Set<Listener>();
  private revision = 0;

  constructor() {
    this.subscribe = this.subscribe.bind(this);
    this.revisionOf = this.revisionOf.bind(this);
  }

  /** 标签组件在 layout effect 发布；只有数据真变了才通知 App。 */
  publish(key: string, view: T, notify = true): void {
    this.views.set(key, view);
    const snapshot = snapshotOf(view);
    const previous = this.snapshots.get(key);
    if (sameSnapshot(previous, snapshot)) return;
    this.snapshots.set(key, snapshot);
    if (!notify) return;
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  remove(key: string): void {
    this.views.delete(key);
    this.snapshots.delete(key);
  }

  get(key: string): T | undefined {
    return this.views.get(key);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** useSyncExternalStore 只订这个标量，避免视图对象在 layout effect 更新造成提交后再重渲染。 */
  revisionOf(): number {
    return this.revision;
  }
}
