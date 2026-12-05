/**
 * 共享工作区的真实数据源：配置（只有主机）→ 每台主机 ensureHelper + whoami + list → RemoteSnapshot。
 *
 * 工作区名单在服务器上（~/.orbita-shared/workspaces.json，助手 list 自己读）：配了同一台主机的
 * 人看到同一份名单、同一个名字。名单里登记的目录已经不存在时助手照样回（missing 标记），
 * 这里原样透传，不悄悄吞掉。
 *
 * 连不上（HelperTransportError）或助手坏了（HelperCallError）：这台主机的所有工作区标 offline、
 * 带上次同步到的那份会话（契约：offline 不清空）；别的主机不受影响（并行同步、各自标状态）。
 * 「waiting 超 24 小时降 idle」在这里做（任务书口径），running / failed 保留原样——它们描述的是
 * 「上次见到时」，连接状态已经告诉用户这份数据旧了。
 *
 * 助手回的 JSON 过了 ssh 与进程边界，在这里再校验一遍形状才进契约类型。
 */
import type {
  RemoteAuthor,
  RemoteSessionState,
  RemoteSessionSummary,
  RemoteSnapshot,
  RemoteWorkspace,
} from "../../shared/remote-sessions.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper, HelperTransportError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";

/** waiting 超过 24 小时没动 → idle（任务书口径；纯函数，测试直接喂） */
export const STALE_WAITING_MS = 24 * 60 * 60 * 1000;

export function downgradeStaleWaiting<T extends { state: RemoteSessionState; lastActiveAt: number }>(session: T, now: number): T {
  if (session.state === "waiting" && now - session.lastActiveAt > STALE_WAITING_MS) {
    return { ...session, state: "idle" };
  }
  return session;
}

const SESSION_STATES: readonly string[] = ["running", "waiting", "failed", "idle"];
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function parseAuthor(raw: unknown): RemoteAuthor | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const name = Reflect.get(raw, "name");
  if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") return null;
  const device = Reflect.get(raw, "device");
  return { id, name, device: typeof device === "string" ? device : "", verified: Reflect.get(raw, "verified") === true };
}

/** 助手回的单个会话（还没挂 host / dir —— 那两个由所属工作区决定） */
interface HelperSession {
  id: string;
  title: string;
  state: RemoteSessionState;
  lastActiveAt: number;
  author: RemoteAuthor | null;
  drivenBy: RemoteAuthor | null;
  lastDrivenBy: RemoteAuthor | null;
}

function parseHelperSession(raw: unknown): HelperSession | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const title = Reflect.get(raw, "title");
  const state = Reflect.get(raw, "state");
  const lastActiveAt = Reflect.get(raw, "lastActiveAt");
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (typeof title !== "string" || title === "") return null;
  if (typeof state !== "string" || !SESSION_STATES.includes(state)) return null;
  if (typeof lastActiveAt !== "number" || !Number.isFinite(lastActiveAt)) return null;
  return {
    id,
    title,
    state: state as RemoteSessionState,
    lastActiveAt,
    author: parseAuthor(Reflect.get(raw, "author")),
    drivenBy: parseAuthor(Reflect.get(raw, "drivenBy")),
    lastDrivenBy: parseAuthor(Reflect.get(raw, "lastDrivenBy")),
  };
}

interface HelperWorkspace {
  id: string;
  dir: string;
  name: string;
  missing: boolean;
  sessions: HelperSession[];
}

function parseHelperWorkspace(raw: unknown): HelperWorkspace | null {
  if (typeof raw !== "object" || raw === null) return null;
  const id = Reflect.get(raw, "id");
  const dir = Reflect.get(raw, "dir");
  const name = Reflect.get(raw, "name");
  if (typeof id !== "string" || id === "") return null;
  if (typeof dir !== "string" || !dir.startsWith("/")) return null;
  if (typeof name !== "string" || name === "") return null;
  const rawSessions = Reflect.get(raw, "sessions");
  const sessions: HelperSession[] = [];
  for (const entry of Array.isArray(rawSessions) ? rawSessions : []) {
    const session = parseHelperSession(entry);
    if (session !== null) sessions.push(session);
  }
  return { id, dir, name, missing: Reflect.get(raw, "missing") === true, sessions };
}

export interface RemoteSyncInput {
  config: RemoteConfig;
  /** 本机设备名（os.hostname()）：whoami 自报用 */
  hostname: string;
  now: number;
  /** 上一次同步到的快照（离线时保留会话用）；从没同步过是 null */
  previous: RemoteSnapshot | null;
  /** 验证过的身份缓存（hostId → whoami 结果），跨同步存活；retry 时由调用方清 */
  whoamiCache: Map<string, RemoteAuthor>;
}

/** 单台主机的一次同步结果 */
interface HostResult {
  whoami: RemoteAuthor | null;
  workspaces: HelperWorkspace[];
}

async function syncHost(exec: SshExecutor, host: RemoteHostConfig, input: RemoteSyncInput): Promise<HostResult> {
  const helperPath = await ensureHelper(exec, host.ssh);
  let whoami = input.whoamiCache.get(host.id) ?? null;
  if (whoami === null) {
    const args = { name: input.config.meName ?? input.hostname, device: input.hostname };
    try {
      whoami = parseAuthor(await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "whoami", args }));
      // 只缓存验证过的身份：自报身份可能随配置改，每次现查（一次 ssh 调用，有连接复用，便宜）
      if (whoami !== null && whoami.verified) input.whoamiCache.set(host.id, whoami);
    } catch (error) {
      // 身份查不到不拖垮 list：whoami 回 null（me 用自报兜底），list 照样跑。
      // 传输真断了的话，下一步 list 会同样失败、按离线处理
      console.warn(`[remote] ${host.name} 的 whoami 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const data = await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "list", args: {} });
  const rawWorkspaces = typeof data === "object" && data !== null ? Reflect.get(data, "workspaces") : null;
  const workspaces: HelperWorkspace[] = [];
  for (const raw of Array.isArray(rawWorkspaces) ? rawWorkspaces : []) {
    const workspace = parseHelperWorkspace(raw);
    if (workspace !== null) workspaces.push(workspace);
  }
  return { whoami, workspaces };
}

function toSummary(hostName: string, workspaceDir: string, session: HelperSession, now: number): RemoteSessionSummary {
  return {
    host: hostName,
    dir: workspaceDir,
    id: session.id,
    title: session.title,
    author: session.author,
    state: downgradeStaleWaiting(session, now).state,
    lastActiveAt: session.lastActiveAt,
    drivenBy: session.drivenBy,
    lastDrivenBy: session.lastDrivenBy,
  };
}

/**
 * 全量同步一次。主机之间并行；一台挂了不拖另一台。
 * me 的口径：任一主机 whoami 出来的身份（各台答案一致——问的是本机）；都问不到就沿用上次的，
 * 上次也没有就按配置自报（claimed:）。
 * 快照里的工作区顺序：主机按配置顺序，各主机内按服务器名单的顺序。
 */
export async function syncRemote(exec: SshExecutor, input: RemoteSyncInput): Promise<RemoteSnapshot> {
  const { config, now, previous } = input;
  const byHost = new Map<string, { result: HostResult | null; failure: unknown }>();
  await Promise.all(
    config.hosts.map(async (host) => {
      try {
        byHost.set(host.id, { result: await syncHost(exec, host, input), failure: null });
      } catch (failure) {
        byHost.set(host.id, { result: null, failure });
      }
    }),
  );
  const workspaces: RemoteWorkspace[] = [];
  let me: string | null = null;
  for (const host of config.hosts) {
    const synced = byHost.get(host.id);
    if (synced === undefined) continue;
    if (synced.result !== null) {
      if (me === null && synced.result.whoami !== null) me = synced.result.whoami.id;
      for (const workspace of synced.result.workspaces) {
        const sessions = workspace.sessions
          .map((session) => toSummary(host.name, workspace.dir, session, now))
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        workspaces.push({
          host: host.name,
          dir: workspace.dir,
          name: workspace.name,
          ...(workspace.missing ? { missing: true as const } : {}),
          connection: { status: "online", syncedAt: now },
          sessions,
        });
      }
      continue;
    }
    const reason = synced.failure instanceof HelperTransportError ? synced.failure.reason : "unknown";
    console.warn(
      `[remote] ${host.name}（${host.ssh}）同步失败：${synced.failure instanceof Error ? synced.failure.message : String(synced.failure)}`,
    );
    for (const old of previous?.workspaces.filter((workspace) => workspace.host === host.name) ?? []) {
      workspaces.push({
        ...old,
        connection: { status: "offline", triedAt: now, reason, syncedAt: old.connection.syncedAt },
      });
    }
  }
  if (me === null) {
    me = previous?.me ?? `claimed:${config.meName ?? input.hostname}`;
  }
  return { me, workspaces };
}
