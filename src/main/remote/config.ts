/**
 * 共享工作区的配置 —— `<configDir>/remote.json`，手编辑（设置界面还没做）。
 *
 * 形状（2026-12-05 用户定的口径：「云电脑的功能的延伸。两个人都得配置上服务器，才能进入那个
 * 工作区。工作区是服务器上先创建好的」）：
 * ```json
 * {
 *   "hosts": [{ "id": "gpubox", "name": "gpubox", "ssh": "100.64.0.10",
 *               "claudeConfigDir": "/home/dev/.config/orca/claude-profiles/xxx/home",
 *               "claudePath": "/home/dev/.local/bin/claude",
 *               "me": { "id": "<32 位十六进制>", "name": "Alex" } }]
 * }
 * ```
 * 本地只配主机（界面文案叫「云电脑」）：配了同一台服务器的人自动看到它上面的共享工作区——
 * 工作区名单在服务器上（`~/.orbita-shared/workspaces.json`，助手 list 自己读），不在本地。
 * `ssh` 原样交给系统 ssh 当目标（`host` 或 `user@host`）；`claudeConfigDir` / `claudePath` 给第二层的
 * 起回合用，第一层只解析不使用。每台主机的 `me` 是「我在这台云电脑上是谁」（2026-12-18：身份按云电脑各算各的，
 * id 是第一次起名时本机随机生成的，名字是本人起的、云电脑名册里的那个）：没有 = 还没在这台上起名。
 * 本机记一份是为了连不上时也不丢、在别的云电脑起名时拿来当默认值；以云电脑上的名册为准。
 * 改版前的全局 `me.name`（Tailscale 查不到时的自报名）不再读，下次写配置时自然丢掉。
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
import { isPersonId, isPersonName, isSshTarget, type CloudPerson } from "../../shared/remote-setup.ts";

export interface RemoteHostConfig {
  id: string;
  name: string;
  /** 交给系统 ssh 的目标（如 100.64.0.10 或 dev2@100.64.0.11） */
  ssh: string;
  /** 远端 CLAUDE_CONFIG_DIR（第二层起回合用）；没配是 null */
  claudeConfigDir: string | null;
  /** 远端 claude 可执行文件的绝对路径；没配是 null（远端依次试 ~/.local/bin/claude 与 PATH） */
  claudePath: string | null;
  /** 我在这台云电脑上的身份（id + 记着的名字）；null = 还没在这台上起名 */
  me: CloudPerson | null;
}

export interface RemoteConfig {
  hosts: RemoteHostConfig[];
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

/** 本机记着的身份：形状不对就当没起名（主机本身照用——身份坏了不该让整台云电脑消失） */
function parseMe(raw: unknown): CloudPerson | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const name = raw["name"];
  if (!isPersonId(id) || !isPersonName(name)) return null;
  return { id, name: name.trim() };
}

/** 逐字段校验，坏条目丢掉并记日志（warn 注入是为了测试能数出来） */
export function parseRemoteConfig(raw: unknown, warn: (message: string) => void = console.warn): RemoteConfig {
  if (!isRecord(raw)) {
    warn("[remote] remote.json 不是 JSON 对象，按空配置处理");
    return { hosts: [] };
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
  return { hosts };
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
    return { hosts: [] };
  }
  return parseRemoteConfig(raw, warn);
}

/** 写回去的形状：与读进来的同一份（hosts，各自带 me），不带别的键 */
export function serializeRemoteConfig(config: RemoteConfig): string {
  const hosts = config.hosts.map((host) => ({
    id: host.id,
    name: host.name,
    ssh: host.ssh,
    ...(host.claudeConfigDir === null ? {} : { claudeConfigDir: host.claudeConfigDir }),
    ...(host.claudePath === null ? {} : { claudePath: host.claudePath }),
    ...(host.me === null ? {} : { me: { id: host.me.id, name: host.me.name } }),
  }));
  return `${JSON.stringify({ hosts }, null, 2)}\n`;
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
