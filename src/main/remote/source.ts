/**
 * 共享工作区的真实数据源：配置（主机 + 我在各台上的身份 id）→ 每台主机 ensureHelper + list → RemoteSnapshot。
 *
 * 身份按云电脑各算各的（2026-12-18）：list 带上本机记着的这台上的身份 id，助手按云电脑上的名册查回「我」
 * （名册里没有 = 没起名 = 工作区的 me 为 null，界面只给起名入口）。不再按 Tailscale 查、不拿主机名兜底。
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
import { parseAuthor } from "./transcript.ts";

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
  now: number;
  /** 上一次同步到的快照（离线时保留会话与「我」用）；从没同步过是 null */
  previous: RemoteSnapshot | null;
}

/** 单台主机的一次同步结果 */
interface HostResult {
  /** 名册里的我；null = 没起名（或名册里没有本机记着的 id） */
  me: RemoteAuthor | null;
  workspaces: HelperWorkspace[];
}

async function syncHost(exec: SshExecutor, host: RemoteHostConfig): Promise<HostResult> {
  const helperPath = await ensureHelper(exec, host.ssh);
  const args = host.me === null ? {} : { identityId: host.me.id };
  const data = await callHelper<unknown>(exec, host.ssh, helperPath, { cmd: "list", args });
  const rawWorkspaces = typeof data === "object" && data !== null ? Reflect.get(data, "workspaces") : null;
  const workspaces: HelperWorkspace[] = [];
  for (const raw of Array.isArray(rawWorkspaces) ? rawWorkspaces : []) {
    const workspace = parseHelperWorkspace(raw);
    if (workspace !== null) workspaces.push(workspace);
  }
  const me = typeof data === "object" && data !== null ? parseAuthor(Reflect.get(data, "me")) : null;
  // 助手回的「我」必须就是本机记着的那个 id（防一个回错了的助手把别人当成我）
  return { me: me !== null && me.id === host.me?.id ? me : null, workspaces };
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
 * 「我」按主机各算各的，挂在该主机的每个工作区上（RemoteWorkspace.me）；连不上的主机沿用上次同步到的。
 * 快照里的工作区顺序：主机按配置顺序，各主机内按服务器名单的顺序。
 */
export async function syncRemote(exec: SshExecutor, input: RemoteSyncInput): Promise<RemoteSnapshot> {
  const { config, now, previous } = input;
  const byHost = new Map<string, { result: HostResult | null; failure: unknown }>();
  await Promise.all(
    config.hosts.map(async (host) => {
      try {
        byHost.set(host.id, { result: await syncHost(exec, host), failure: null });
      } catch (failure) {
        byHost.set(host.id, { result: null, failure });
      }
    }),
  );
  const workspaces: RemoteWorkspace[] = [];
  for (const host of config.hosts) {
    const synced = byHost.get(host.id);
    if (synced === undefined) continue;
    if (synced.result !== null) {
      const me = synced.result.me?.id ?? null;
      for (const workspace of synced.result.workspaces) {
        const sessions = workspace.sessions
          .map((session) => toSummary(host.name, workspace.dir, session, now))
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
        workspaces.push({
          id: workspace.id,
          host: host.name,
          dir: workspace.dir,
          name: workspace.name,
          ...(workspace.missing ? { missing: true as const } : {}),
          me,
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
  return { workspaces };
}
