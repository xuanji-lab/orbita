/**
 * 云电脑与共享工作区的「配置」契约 —— IPC 四层契约的第 1 层（2026-12-05）。
 *
 * 让用户不用手改 `remote.json`、不用别人替他调函数就能用起来：
 * - 设置 › 云电脑：已配置的云电脑的读 / 增 / 改 / 删、全局的「我的名字」、探测一台云电脑（测试连接）；
 * - 侧栏「共享工作区」的新建：列云电脑上的目录、登记一个共享工作区；组头的移除。
 *
 * 云电脑配置存在本机（remote.json，主进程原子写）；共享工作区的名单存在云电脑上（~/.orbita-shared/），
 * 配了同一台云电脑的人看到同一份。Orbita 用系统自带的 ssh、不保存任何密码：能不能连上取决于本机的
 * ssh 密钥是否已加到云电脑上。
 */

/** 一台已配置的云电脑（remote.json 里的一条） */
export interface CloudComputer {
  /** 本机生成的稳定 id（增删改都按它） */
  id: string;
  /** 显示名；共享工作区快照里的 `RemoteWorkspace.host` 就是它 */
  name: string;
  /** SSH 目标：`主机` 或 `用户@主机`（主机可以是 Tailscale 名、IP、~/.ssh/config 里的别名） */
  ssh: string;
  /**
   * 用哪个 Claude Code 登录目录（CLAUDE_CONFIG_DIR）。null = 自动：探测时选第一个可用的。
   * 只在没有可用的、或用户想换时才手动指定（设置里收在「高级」）。
   */
  claudeConfigDir: string | null;
}

export interface CloudSettings {
  computers: CloudComputer[];
  /** 「我的名字」：Tailscale 查不到身份时用它署名（自报）。null = 没填，退回设备名 */
  meName: string | null;
}

/** 添加 / 编辑时用户填的（id 由主进程生成） */
export interface CloudComputerDraft {
  name: string;
  ssh: string;
  claudeConfigDir: string | null;
}

/** 编辑：哪一台改成什么 */
export interface CloudComputerUpdate extends CloudComputerDraft {
  id: string;
}

/**
 * 连不上的原因码（句子与下一步由 renderer 拼）：
 * - no-key：主机连上了，但这台电脑还不能免密登录它（Permission denied / publickey）——最常见，要先 ssh-copy-id
 * - host-key：云电脑的主机指纹对不上 / 没确认过（Host key verification failed），要先在终端里手动 ssh 一次确认
 * - not-found：主机名解析不了（Could not resolve hostname）——名字写错或 Tailscale 没开
 * - timeout：连接超时（主机不在线 / 网络不通）
 * - refused：主机拒绝连接（ssh 服务没开）
 * - unknown：其他，detail 里是原话
 */
export type CloudUnreachable = "no-key" | "host-key" | "not-found" | "timeout" | "refused" | "unknown";

/** 云电脑上的一个 Claude Code 登录目录 */
export interface CloudLoginDir {
  dir: string;
  /** 有登录凭据且没过期 */
  usable: boolean;
  /** 凭据过期时刻（epoch ms）；看不出来是 null */
  expiresAt: number | null;
}

/** 云电脑认出的「我是谁」 */
export interface CloudIdentity {
  /** 身份键（同 RemoteAuthor.id）：Tailscale 登录名，查不到时 `claimed:<自报的名字>` */
  id: string;
  name: string;
  /** true = 云电脑按连接来源从 Tailscale 查出来的；false = 自报（界面要看得出） */
  verified: boolean;
}

/** 探测一台云电脑（测试连接）的结果 */
export type CloudProbe =
  | { reachable: false; reason: CloudUnreachable; /** ssh 的原话，界面可展开看 */ detail: string }
  | {
      reachable: true;
      identity: CloudIdentity;
      /** 登录用户的家目录（选文件夹从这里起） */
      home: string;
      /** 找到的 claude 可执行文件路径；没找到是 null */
      claudePath: string | null;
      /** 有没有 python3（Orbita 的助手脚本要它） */
      python3: boolean;
      /** 云电脑上找到的 Claude Code 登录目录候选，按推荐顺序 */
      loginDirs: CloudLoginDir[];
      /** 实际会用的那个：配置里指定了就是它，否则自动选第一个可用的；一个可用的都没有是 null */
      loginDir: CloudLoginDir | null;
    };

/** 探测的入参：已保存的一台（按 id），或还没保存的草稿（测试连接用） */
export type CloudProbeArgs = { id: string } | { draft: CloudComputerDraft };

/** 列云电脑上某个目录的子目录（新建共享工作区选文件夹用） */
export interface CloudListDirsArgs {
  computerId: string;
  /** 绝对路径；null = 登录用户的家目录 */
  path: string | null;
}

export interface CloudDirEntry {
  name: string;
  /** 这个子目录已经登记成共享工作区（选文件夹时灰掉） */
  registered: boolean;
}

export type CloudListDirsResult =
  | {
      ok: true;
      /** 实际列的目录（path 为 null 时是解析出的家目录） */
      path: string;
      /** 子目录（不列隐藏目录、不跟软链跳出），按名字排序 */
      dirs: CloudDirEntry[];
      /** 子目录太多，只给了前一部分 */
      truncated: boolean;
    }
  | { ok: false; failure: "offline" | "permission" | "missing"; detail: string };

/** 登记一个共享工作区：哪台云电脑上的哪个已存在的目录，叫什么 */
export interface CloudAddWorkspaceArgs {
  computerId: string;
  dir: string;
  name: string;
}

export type CloudWorkspaceResult =
  | { ok: true }
  /** duplicate = 这个目录已经登记过；missing = 目录不在了；offline = 连不上；invalid = 名字或路径不合法 */
  | { ok: false; failure: "duplicate" | "missing" | "offline" | "invalid" | "not-found"; detail: string };

/**
 * 移除一个共享工作区：按快照里的 host（云电脑名）+ dir 指。只从云电脑上的名单里拿掉，
 * 目录和会话都还在；配了这台云电脑的其他人也会看不到它。
 */
export interface CloudRemoveWorkspaceArgs {
  host: string;
  dir: string;
}

export const remoteSetupChannels = {
  /** 读云电脑配置（没有 remote.json 时 computers 为空） */
  get: "remote-setup:get",
  add: "remote-setup:add",
  update: "remote-setup:update",
  /** 只是本机不再连它，云电脑上的东西不动 */
  remove: "remote-setup:remove",
  setMeName: "remote-setup:set-me-name",
  probe: "remote-setup:probe",
  listDirs: "remote-setup:list-dirs",
  addWorkspace: "remote-setup:add-workspace",
  removeWorkspace: "remote-setup:remove-workspace",
} as const;

// ———————————— 入参校验（主进程与 renderer 共用；IPC 入参一律当不可信） ————————————

const SSH_FORBIDDEN = /[\s;|&<>`$(){}[\]\\'"*?~#]/;

/**
 * SSH 目标：非空、≤255、不以 - 开头（不被当成选项）、不含空白与 shell 元字符（与 remote.json 解析同一条）。
 * 形状是 `主机` 或 `用户@主机`，至多一个 @。
 */
export function isSshTarget(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const v = value.trim();
  if (v === "" || v.length > 255 || v !== value || v.startsWith("-") || SSH_FORBIDDEN.test(v)) return false;
  const at = v.split("@");
  return at.length <= 2 && at.every((part) => part !== "");
}

/** 显示名：去掉首尾空白后 1–40 个字符 */
export function isCloudComputerName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim().length <= 40;
}

/** POSIX 绝对路径：/ 开头、无 NUL、≤512 */
export function isPosixAbsPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0") && value.length <= 512;
}

/** 共享工作区名字：去掉首尾空白后 1–80 个字符（与云电脑上的助手同一条） */
export function isSharedWorkspaceName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim().length <= 80;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function isCloudComputerDraft(value: unknown): value is CloudComputerDraft {
  if (typeof value !== "object" || value === null) return false;
  const dir: unknown = Reflect.get(value, "claudeConfigDir");
  return (
    isCloudComputerName(Reflect.get(value, "name")) &&
    isSshTarget(Reflect.get(value, "ssh")) &&
    (dir === null || isPosixAbsPath(dir))
  );
}

export function isCloudComputerUpdate(value: unknown): value is CloudComputerUpdate {
  return isCloudComputerDraft(value) && isId(Reflect.get(value, "id"));
}

export function isCloudComputerId(value: unknown): value is string {
  return isId(value);
}

export function isCloudProbeArgs(value: unknown): value is CloudProbeArgs {
  if (typeof value !== "object" || value === null) return false;
  if ("id" in value) return isId(Reflect.get(value, "id"));
  return isCloudComputerDraft(Reflect.get(value, "draft"));
}

export function isCloudListDirsArgs(value: unknown): value is CloudListDirsArgs {
  if (typeof value !== "object" || value === null) return false;
  const path: unknown = Reflect.get(value, "path");
  return isId(Reflect.get(value, "computerId")) && (path === null || isPosixAbsPath(path));
}

export function isCloudAddWorkspaceArgs(value: unknown): value is CloudAddWorkspaceArgs {
  if (typeof value !== "object" || value === null) return false;
  return (
    isId(Reflect.get(value, "computerId")) &&
    isPosixAbsPath(Reflect.get(value, "dir")) &&
    isSharedWorkspaceName(Reflect.get(value, "name"))
  );
}

export function isCloudRemoveWorkspaceArgs(value: unknown): value is CloudRemoveWorkspaceArgs {
  if (typeof value !== "object" || value === null) return false;
  const host: unknown = Reflect.get(value, "host");
  return typeof host === "string" && host !== "" && isPosixAbsPath(Reflect.get(value, "dir"));
}

/** 「我的名字」：null 清掉；否则 1–40 个字符 */
export function isMeName(value: unknown): value is string | null {
  return value === null || isCloudComputerName(value);
}
