/**
 * 共享工作区的配置 —— `<configDir>/remote.json`，手编辑（设置界面还没做）。
 *
 * 形状（2026-12-05 用户定的口径：「互联电脑的功能的延伸。两个人都得配置上服务器，才能进入那个
 * 工作区。工作区是服务器上先创建好的」）：
 * ```json
 * {
 *   "hosts": [{ "id": "gpubox", "name": "gpubox", "ssh": "100.64.0.10",
 *               "claudeConfigDir": "/home/dev/.config/orca/claude-profiles/xxx/home",
 *               "claudePath": "/home/dev/.local/bin/claude",
 *               "me": { "id": "<32 位十六进制>", "name": "Alex" } }]
 * }
 * ```
 * 本地只配主机（界面文案叫「互联电脑」）：配了同一台服务器的人自动看到它上面的共享工作区——
 * 工作区名单在服务器上（`~/.orbita-shared/workspaces.json`，助手 list 自己读），不在本地。
 * `ssh` 是 SSH 地址（`host`、`user@host`，2026-12-24 起可带端口 `user@host:2201`）：不带端口的原样交给系统 ssh 当目标，
 * 带端口的在 spawn 前拆成 `-p 2201` 与 `user@host`（ssh-exec.ts sshTargetArgs）；端口就存在这个串里，没有单独的字段、不迁移。`claudeConfigDir` / `claudePath` 给第二层的
 * 起回合用，第一层只解析不使用。每台主机的 `me` 是「我在这台互联电脑上是谁」（2026-12-18：身份按互联电脑各算各的，
 * id 是第一次起名时本机随机生成的，名字是本人起的、互联电脑名册里的那个）：没有 = 还没在这台上起名。
 * 本机记一份是为了连不上时也不丢、在别的互联电脑起名时拿来当默认值；以互联电脑上的名册为准。
 * 改版前的全局 `me.name`（Tailscale 查不到时的自报名）不再读，下次写配置时自然丢掉。
 *
 * `links`（2026-12-19）：哪些本地工作区共享到了哪台互联电脑上的哪个共享工作区（主人侧的上传，main/remote/mirror.ts）。
 * 每条会话传到哪了**不记在本机**——续传游标与数据一起提交在互联电脑上（shared/cloud-mirror.ts）；本机只记关联本身，
 * 以及「已停止共享、互联电脑上的副本还没删掉」（pendingUnlink：连不上时记下，连上之后删）。
 * 指向配置里没有的互联电脑的关联在读入时丢掉：移除一台互联电脑只是本机不再连它，共享到它的关联随之作废，互联电脑上的副本保持原样。
 *
 * 读进来逐字段校验：坏了的条目丢掉并记日志，不让一条坏数据拖死整份配置。文件不存在 = 功能没开
 * （list 回 null）；文件在但整个不是 JSON / 不是对象 = 当空配置（功能开着、一台主机都没有），
 * 与「没配置」区分开——手滑写坏一半时侧栏空着比「功能消失」好排查。
 * 各台主机的登录用户、家目录可以完全不同（gpubox 是 dev、labbox 是 dev2）：远端路径一律由
 * 助手在服务器上用自己的 $HOME 展开，本地不做任何假设。
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { isCloudWorkspaceId, isLinkId } from "../../shared/cloud-mirror.ts";
import { isPersonId, isPersonName, isSshTarget, type CloudPerson } from "../../shared/remote-setup.ts";

export interface RemoteHostConfig {
  id: string;
  name: string;
  /** 交给系统 ssh 的目标（如 100.64.0.10 或 dev2@100.64.0.11） */
  ssh: string;
  /** 远端 CLAUDE_CONFIG_DIR（第二层起回合用）；没配是 null */
  claudeConfigDir: string | null;
  /** 远端 claude 可执行文件的绝对路径；没配是 null（远端依次试 ~/.local/bin/claude、PATH、~/.claude/local/claude、Homebrew 的两个目录） */
  claudePath: string | null;
  /** 我在这台互联电脑上的身份（id + 记着的名字）；null = 还没在这台上起名 */
  me: CloudPerson | null;
}

/** 一个共享着的本地工作区（主人侧） */
export interface RemoteLinkConfig {
  /** `lk-` + 16 位十六进制：互联电脑上 mirrors/<linkId>/ */
  linkId: string;
  localWorkspaceId: string;
  computerId: string;
  /** 目标共享工作区在互联电脑名单里的 id（ws-…） */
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
  return { id, name, ssh, claudeConfigDir, claudePath, me: parseMe(raw["me"]) };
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

/** 一条关联：字段不齐、指向没有的互联电脑、与前面的重复（同一个 linkId 或同一个本地工作区）都丢掉 */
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

/** 逐字段校验，坏条目丢掉并记日志（warn 注入是为了测试能数出来） */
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

/**
 * 读配置。文件不存在回 null（功能没开）；读到了但坏了回空配置（见文件头）。
 * 每次同步都重读：手改 remote.json 不用重启，5 秒内生效。
 */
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

/** 写回去的形状：与读进来的同一份（hosts，各自带 me；有关联时再带 links），不带别的键 */
export function serializeRemoteConfig(config: RemoteConfig): string {
  const hosts = config.hosts.map((host) => ({
    id: host.id,
    name: host.name,
    ssh: host.ssh,
    ...(host.claudeConfigDir === null ? {} : { claudeConfigDir: host.claudeConfigDir }),
    ...(host.claudePath === null ? {} : { claudePath: host.claudePath }),
    ...(host.me === null ? {} : { me: { id: host.me.id, name: host.me.name } }),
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

/**
 * 原子写 remote.json：同目录临时文件（0600）写完 fsync 再 rename，写到一半崩了也不留半截 JSON
 * （仓库规矩：配置走原子写，禁裸 writeFileSync）。写之前过一遍 parseRemoteConfig 的同一套校验，
 * 写进去的东西读回来一定还在。
 */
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

/**
 * 读 → 改 → 原子写，按文件串行。change 拿到的是这一刻盘上的配置（文件不在 = 空配置），返回要写的新配置；
 * 抛错 = 不写。回写进去的那份。
 */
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
