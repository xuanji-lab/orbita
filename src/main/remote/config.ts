/**
 * `<configDir>/remote.json`。工作区名单在互联电脑上（`~/.orbita-shared/workspaces.json`），不在本地。
 * `ssh` 可带端口（`user@host:2201`）：spawn 前拆成 `-p 2201` 与 `user@host`（ssh-exec.ts sshTargetArgs），端口没有单独的字段。
 * 每台主机的 `me` 以互联电脑上的名册为准；本机记一份是为了连不上时也不丢、在别的互联电脑起名时当默认值。
 * 每条会话传到哪不记在本机：续传游标与数据一起提交在互联电脑上（shared/cloud-mirror.ts）。
 *
 * 文件不存在 = 功能没开（list 回 null）；文件在但不是 JSON 对象 = 空配置（功能开着、一台主机都没有）——
 * 手滑写坏一半时侧栏空着比「功能消失」好排查。
 * 远端路径一律由助手用服务器上自己的 $HOME 展开：各台的登录用户、家目录可以不同。
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { isCloudWorkspaceId, isLinkId } from "../../shared/cloud-mirror.ts";
import { isPersonId, isPersonName, isSshTarget, type CloudPerson } from "../../shared/remote-setup.ts";
import type { MeRename } from "./me-names.ts";

export interface RemoteHostConfig {
  id: string;
  name: string;
  ssh: string;
  claudeConfigDir: string | null;
  /** 没配是 null：远端依次试 ~/.local/bin/claude、PATH、~/.claude/local/claude、Homebrew 的两个目录 */
  claudePath: string | null;
  /** null = 还没在这台上起名 */
  me: CloudPerson | null;
  /** 跟着「我」的名字要改、还没改成（me-names.ts）。旧版读到不认识的键照常用这台，只是不再接着改 */
  meRename?: MeRename;
}

export interface RemoteLinkConfig {
  /** `lk-` + 16 位十六进制：互联电脑上 mirrors/<linkId>/ */
  linkId: string;
  localWorkspaceId: string;
  computerId: string;
  cloudWorkspaceId: string;
  /** 共享时记下的共享工作区名字（连不上时界面照样能说「共享到 X」） */
  cloudWorkspaceName: string;
  /** 共享时我在那台互联电脑上的身份 id（link.json 的 ownerId）；之后上传、删除都用它 */
  ownerId: string;
  linkedAt: number;
  /** 已停止共享、互联电脑上的副本还没删掉（连不上）：不再上传，连上之后删 */
  pendingUnlink: boolean;
  /**
   * 这条关联的云端副本已按第几版逐行改写核对过（mirror.ts 的 MIRROR_TRANSFORM_REV）。缺席 = 0：升级前建的关联，
   * 云端可能还有老版本改写传上去的行（读别的会话的工具结果），启动后清扫一遍、换掉受影响的副本，清完才记上
   */
  transformRev?: number;
}

export interface RemoteConfig {
  hosts: RemoteHostConfig[];
  links: RemoteLinkConfig[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** POSIX 绝对路径（远端一定是 Linux / macOS）：/ 开头、无 NUL、限长。尾部的 / 去掉（根目录除外） */
function posixAbsPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\0") || trimmed.length > 512) return null;
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

function parseHost(raw: unknown, seen: Set<string>): RemoteHostConfig | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw["id"]);
  const name = nonEmptyString(raw["name"]);
  const ssh = nonEmptyString(raw["ssh"]);
  if (id === null || name === null || ssh === null) return null;
  // ssh 目标会拼进 ssh 命令行（在 "--" 之后），仍拒掉空白、shell 元字符、- 开头、多个 @——
  // 与设置页的校验是同一个函数（shared/remote-setup.ts 的 isSshTarget），不留两份规则
  if (!isSshTarget(ssh)) return null;
  if (seen.has(id)) return null;
  seen.add(id);
  const claudeConfigDir = raw["claudeConfigDir"] === undefined ? null : posixAbsPath(raw["claudeConfigDir"]);
  const claudePath = raw["claudePath"] === undefined ? null : posixAbsPath(raw["claudePath"]);
  // 可选字段写了但坏了：整条丢掉比静默降级成「没配」安全——起回合时权限模式依赖 claudeConfigDir
  if (raw["claudeConfigDir"] !== undefined && claudeConfigDir === null) return null;
  if (raw["claudePath"] !== undefined && claudePath === null) return null;
  const me = parseMe(raw["me"]);
  const meRename = me === null ? null : parseMeRename(raw["meRename"]);
  return { id, name, ssh, claudeConfigDir, claudePath, me, ...(meRename === null ? {} : { meRename }) };
}

function parseMeRename(raw: unknown): MeRename | null {
  if (!isRecord(raw)) return null;
  const name = raw["name"];
  const state = raw["state"];
  if (!isPersonName(name) || (state !== "waiting" && state !== "taken" && state !== "failed")) return null;
  return { name: name.trim(), state };
}

/** 本机记着的身份：形状不对就当没起名（主机本身照用——身份坏了不该让整台互联电脑消失） */
function parseMe(raw: unknown): CloudPerson | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const name = raw["name"];
  if (!isPersonId(id) || !isPersonName(name)) return null;
  return { id, name: name.trim() };
}

const LOCAL_WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseLink(raw: unknown, hostIds: ReadonlySet<string>, seen: Set<string>): RemoteLinkConfig | null {
  if (!isRecord(raw)) return null;
  const { linkId, localWorkspaceId, computerId, cloudWorkspaceId, cloudWorkspaceName, ownerId, linkedAt } = raw;
  if (!isLinkId(linkId) || typeof localWorkspaceId !== "string" || !LOCAL_WORKSPACE_ID.test(localWorkspaceId)) return null;
  if (typeof computerId !== "string" || !hostIds.has(computerId) || !isCloudWorkspaceId(cloudWorkspaceId) || !isPersonId(ownerId)) return null;
  if (seen.has(linkId) || seen.has(localWorkspaceId)) return null;
  seen.add(linkId);
  seen.add(localWorkspaceId);
  return {
    linkId,
    localWorkspaceId,
    computerId,
    cloudWorkspaceId,
    cloudWorkspaceName: typeof cloudWorkspaceName === "string" ? cloudWorkspaceName.slice(0, 80) : "",
    ownerId,
    linkedAt: typeof linkedAt === "number" && Number.isFinite(linkedAt) ? linkedAt : 0,
    pendingUnlink: raw["pendingUnlink"] === true,
    ...(typeof raw["transformRev"] === "number" && Number.isSafeInteger(raw["transformRev"]) && raw["transformRev"] > 0
      ? { transformRev: raw["transformRev"] }
      : {}),
  };
}

export function parseRemoteConfig(raw: unknown, warn: (message: string) => void = console.warn): RemoteConfig {
  if (!isRecord(raw)) {
    warn("[remote] remote.json 不是 JSON 对象，按空配置处理");
    return { hosts: [], links: [] };
  }
  if (raw["workspaces"] !== undefined) {
    warn("[remote] 本地 remote.json 不再存工作区名单（已挪到服务器上的 ~/.orbita-shared/workspaces.json），workspaces 键被忽略");
  }
  const hosts: RemoteHostConfig[] = [];
  const seen = new Set<string>();
  if (raw["hosts"] !== undefined && !Array.isArray(raw["hosts"])) warn("[remote] hosts 不是数组，忽略");
  for (const entry of Array.isArray(raw["hosts"]) ? raw["hosts"] : []) {
    const host = parseHost(entry, seen);
    if (host === null) warn(`[remote] 丢掉一条坏 host：${JSON.stringify(entry)?.slice(0, 200)}`);
    else hosts.push(host);
  }
  const hostIds = new Set(hosts.map((host) => host.id));
  const links: RemoteLinkConfig[] = [];
  const seenLinks = new Set<string>();
  if (raw["links"] !== undefined && !Array.isArray(raw["links"])) warn("[remote] links 不是数组，忽略");
  for (const entry of Array.isArray(raw["links"]) ? raw["links"] : []) {
    const link = parseLink(entry, hostIds, seenLinks);
    if (link === null) warn(`[remote] 丢掉一条坏的或指向没有的互联电脑的共享关联：${JSON.stringify(entry)?.slice(0, 200)}`);
    else links.push(link);
  }
  return { hosts, links };
}

/** 每次同步都重读：手改 remote.json 不用重启。 */
export async function loadRemoteConfig(
  filePath: string,
  warn: (message: string) => void = console.warn,
): Promise<RemoteConfig | null> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") return null;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    warn(`[remote] remote.json 不是合法 JSON，按空配置处理（${filePath}）`);
    return { hosts: [], links: [] };
  }
  return parseRemoteConfig(raw, warn);
}

export function serializeRemoteConfig(config: RemoteConfig): string {
  const hosts = config.hosts.map((host) => ({
    id: host.id,
    name: host.name,
    ssh: host.ssh,
    ...(host.claudeConfigDir === null ? {} : { claudeConfigDir: host.claudeConfigDir }),
    ...(host.claudePath === null ? {} : { claudePath: host.claudePath }),
    ...(host.me === null ? {} : { me: { id: host.me.id, name: host.me.name } }),
    ...(host.me === null || host.meRename === undefined ? {} : { meRename: { name: host.meRename.name, state: host.meRename.state } }),
  }));
  const links = config.links.map((link) => ({
    linkId: link.linkId,
    localWorkspaceId: link.localWorkspaceId,
    computerId: link.computerId,
    cloudWorkspaceId: link.cloudWorkspaceId,
    cloudWorkspaceName: link.cloudWorkspaceName,
    ownerId: link.ownerId,
    linkedAt: link.linkedAt,
    ...(link.pendingUnlink ? { pendingUnlink: true } : {}),
    ...(link.transformRev === undefined ? {} : { transformRev: link.transformRev }),
  }));
  return `${JSON.stringify(links.length === 0 ? { hosts } : { hosts, links }, null, 2)}\n`;
}

/** 写之前过一遍 parseRemoteConfig 的同一套校验：写进去的东西读回来一定还在。 */
export async function saveRemoteConfig(filePath: string, config: RemoteConfig): Promise<void> {
  const text = serializeRemoteConfig(config);
  const reparsed = parseRemoteConfig(JSON.parse(text) as unknown, () => undefined);
  if (reparsed.hosts.length !== config.hosts.length) throw new Error("refusing to write a host that would not parse back");
  if (reparsed.links.length !== config.links.length) throw new Error("refusing to write a link that would not parse back");
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** 每个配置文件一条写入链：设置页（setup-service）与共享上传（mirror）都写 remote.json，读改写不能交错 */
const writeChains = new Map<string, Promise<unknown>>();

/** 按文件串行。change 拿到的是这一刻盘上的配置（文件不在 = 空配置）；抛错 = 不写。 */
export function mutateRemoteConfig(filePath: string, change: (config: RemoteConfig) => RemoteConfig): Promise<RemoteConfig> {
  const previous = writeChains.get(filePath) ?? Promise.resolve();
  const task = previous.then(async () => {
    const next = change((await loadRemoteConfig(filePath)) ?? { hosts: [], links: [] });
    await saveRemoteConfig(filePath, next);
    return next;
  });
  writeChains.set(
    filePath,
    task.catch(() => undefined),
  );
  return task;
}
