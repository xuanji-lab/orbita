/**
 * 互联电脑配置存在本机（remote.json，主进程原子写）；共享工作区的名单存在互联电脑上（~/.orbita-shared/），
 * 配了同一台互联电脑的人看到同一份。Orbita 用系统自带的 ssh、不保存任何密码。
 */
import { isCloudWorkspaceId } from "./cloud-mirror.ts";
import type { LinkedAgentId } from "./remote-agent.ts";
import { hasRefusedNameChar } from "./name-chars.ts";

export interface CloudComputer {
  /** 本机生成的稳定 id */
  id: string;
  /** 共享工作区快照里的 `RemoteWorkspace.host` 就是它 */
  name: string;
  /**
   * `主机`、`用户@主机`，可选带端口 `主机:端口` / `用户@主机:端口`（主机可以是 IP 或 ~/.ssh/config 里的别名）。
   * 端口就存在这一个串里：给人看、给同事复制的都是它；spawn ssh 时才拆成 `-p 端口` 与 `用户@主机`（parseSshAddress）
   */
  ssh: string;
  /** CLAUDE_CONFIG_DIR。null = 自动：探测时选第一个可用的 */
  claudeConfigDir: string | null;
  /** 本机记着的「我在这台互联电脑上是谁」，连不上时也不丢。null = 还没起名 */
  me: CloudPerson | null;
  /** 最近一次连上时读到的，连不上时卡上照样列，标明是上次看到的。null = 还没读到过 */
  roster: CloudRoster | null;
}

/**
 * 两个标记都只是**显示上的区分**：能 ssh 登录这台互联电脑的人技术上什么都能做，助手除了把标记记在名册里之外不拦任何事。
 * 记在互联电脑的名册里（people.json 每条的 manager: true / invite: true），每个人的 Orbita 看到的是同一份。
 * 没记过管理员的名册，由助手按起名先后选最早的那一个并写回去（只定一次）。
 * 每台互联电脑至少一位管理员：取消最后一位会被拒（last-manager）。两个标记互不牵连。
 */
export interface CloudMember extends CloudPerson {
  manager: boolean;
  /** 管理员不看它：总能邀请 */
  mayInvite: boolean;
  /**
   * 名册里为他记着至少一把公钥（这台互联电脑 authorized_keys 里确实有的）。
   * 移除他时据此决定能不能连同钥匙一起删；公钥本身不发给客户端
   */
  hasKey: boolean;
  /** 不在 = 他的设备没报过（旧版、没量过） */
  line?: CloudLineReport;
}

/** 一个人的设备走的线路：只有种类与数字，从不带地址、主机名、端口、中转站账号 */
export interface CloudLineReport {
  kind: CloudRouteKind;
  /** 只有 Tailscale、量的时候读得出时才有 */
  tailscale?: "direct" | "relayed";
  medianMs: number | null;
  /** 十次来回丢了几次 */
  lost: number | null;
  /** 量的那台设备的钟，写进互联电脑时不晚于那边的钟 */
  at: number;
}

export const LINE_REPORT_MAX_MEDIAN_MS = 600_000;

function isReportCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function parseCloudLineReport(raw: unknown): CloudLineReport | null {
  if (typeof raw !== "object" || raw === null) return null;
  const kind: unknown = Reflect.get(raw, "kind");
  if (kind !== "direct" && kind !== "tailscale" && kind !== "relay") return null;
  const medianMs: unknown = Reflect.get(raw, "medianMs");
  const lost: unknown = Reflect.get(raw, "lost");
  const at: unknown = Reflect.get(raw, "at");
  if (medianMs !== null && !isReportCount(medianMs, LINE_REPORT_MAX_MEDIAN_MS)) return null;
  if (lost !== null && !isReportCount(lost, 10)) return null;
  if (!isReportCount(at, Number.MAX_SAFE_INTEGER)) return null;
  const tailscale: unknown = Reflect.get(raw, "tailscale");
  return { kind, ...(kind === "tailscale" && (tailscale === "direct" || tailscale === "relayed") ? { tailscale } : {}), medianMs, lost, at };
}

export interface CloudRoster {
  people: CloudMember[];
  /** 本机钟 */
  seenAt: number;
  os: CloudOs;
  /** null = 那时还没定，不在 = 没读到过 */
  route?: CloudRoute | null;
  /** 互联电脑上记着的每一条线路，第一条就是 route；不在 = 没读到过，或那边的助手只认一条 */
  lines?: CloudRoute[];
}

/** 只用来显示，不拿它分支任何行为。助手在互联电脑上自己判断；判断不了就是 unknown，不猜 */
export type CloudOs = "linux" | "macos" | "windows" | "harmony" | "unknown";

const CLOUD_OS: readonly CloudOs[] = ["linux", "macos", "windows", "harmony", "unknown"];

/** 过了 ssh 边界或读自磁盘的值：认得的照收，其余一律 unknown */
export function parseCloudOs(value: unknown): CloudOs {
  return CLOUD_OS.find((os) => os === value) ?? "unknown";
}

/**
 * 身份按互联电脑各算各的：同一个人在不同互联电脑上可以叫不同的名字，id 互不相干。
 * id 是客户端随机生成的不透明串，不由主机名 / IP / 账号推出来；同一台互联电脑上不重名
 * （比较口径见 personNameKey；存的名字保留本人写的空格）。
 */
export interface CloudPerson {
  id: string;
  name: string;
}

export interface CloudSettings {
  computers: CloudComputer[];
  /**
   * 本机 remote.json 在却读不出来（不是 JSON、有读不出来的条目、打不开）：computers 只是读得出来的那部分；
   * 加、改、删电脑在这时什么都没写，回的也是带它的这一份。旧版主进程不带它
   */
  configUnreadable?: true;
}

/** id 由主进程生成 */
export interface CloudComputerDraft {
  name: string;
  ssh: string;
  claudeConfigDir: string | null;
}

export interface CloudComputerUpdate extends CloudComputerDraft {
  id: string;
}

/**
 * 句子与下一步由 renderer 拼。
 * - host-key：这台电脑还没记过互联电脑的主机密钥：界面读出指纹请人确认（hostKeyScan / hostKeyTrust）
 * - host-key-changed：可能是重装，也可能是有人冒充：从不一键接受，只说清楚、留给人在终端里手动处理
 */
export type CloudUnreachable = "no-key" | "host-key" | "host-key-changed" | "not-found" | "timeout" | "refused" | "unknown";

/**
 * 只看 `<目录>/.credentials.json`：
 * - usable：有刷新令牌，或访问令牌还没到期；
 * - expired：访问令牌已过到期时刻、又没有刷新令牌。只有这一态挡发话；
 * - unknown：看不出来。Claude Code 的登录不一定在这个文件里（macOS 存在钥匙串，也可以是环境变量或 apiKeyHelper）：
 *   看不出 ≠ 没登录，不挡。
 */
export type CloudLoginState = "usable" | "expired" | "unknown";

export interface CloudLoginDir {
  dir: string;
  state: CloudLoginState;
  /** epoch ms；看不出来是 null */
  expiresAt: number | null;
}

/**
 * 那个登录目录 settings.json 里的 cleanupPeriodDays：Claude Code 会删掉 `<登录目录>/projects/` 下超过这么多天的会话记录。
 * - "default"：文件或这个键不在——用 Claude Code 的默认值（30 天）；
 * - "unknown"：文件读不了、不是合法 JSON、顶层不是对象，或值不是正整数。
 * 托管设置（managed settings）等更高优先级的来源不看。
 */
export type CloudRetentionDays = number | "default" | "unknown";

export interface CloudRetention {
  /** 自动且没有可用的时回落到家目录下 .claude */
  dir: string;
  days: CloudRetentionDays;
}

/** Claude Code 之外、卡上「装哪种智能体」认得的命令行智能体（命令名依次是 codex、kimi、agy） */
export type CloudAgentTool = "codex" | "kimi" | "antigravity";

export const CLOUD_AGENT_TOOLS: readonly CloudAgentTool[] = ["codex", "kimi", "antigravity"];

/** 团队账号下找得到的：tools = 那个命令在；runner = 这个应用要用的那份执行器已经放在那边 */
export interface CloudAgentsFound {
  tools: CloudAgentTool[];
  runner: boolean;
  /** 找到的那个可执行文件的绝对路径；缺席（或缺这一种）= 不知道装在哪（合成数据、旧的探测） */
  paths?: Partial<Record<CloudAgentTool, string>>;
  /**
   * 每个命令行智能体（含 Claude Code）在团队账号下找得到的每一份：绝对路径，按真实路径去重（两个名字指同一个文件算一份），
   * 按用的先后排，第一份就是在用的那份。缺席（或缺这一种）= 没看过（合成数据、旧的探测），空数组 = 看过、没有
   */
  copies?: Partial<Record<LinkedAgentId, string[]>>;
  /** 有别的应用放的执行器、没有这个应用的那一份（更旧的版本）。缺 = 没有，或旧的探测 */
  runnerOther?: boolean;
  /**
   * 每一种什么时候装到这台上的（epoch ms，互联电脑的钟）：探测看到的文件修改时间，本机记着每台、每种最早看到的那个，
   * 之后更新不会把它往后挪。缺（或缺这一种）= 不知道
   */
  installedAt?: Partial<Record<InstalledAgentId, number>>;
}

/** 电脑卡「智能体」那一页一行一种的那几种：四个命令行智能体与 Orbita 的执行器 */
export type InstalledAgentId = LinkedAgentId | "orbita";

/** 从 Orbita 开的那次登录之后，助手看见登录文件变了时记下的；最后一次为准 */
export interface CloudSignInRecord {
  personId: string;
  /** 记下时名册里的名字 */
  name: string;
  /** 登录文件变了的时刻（互联电脑的钟，epoch ms） */
  at: number;
}

/** 一个命令行智能体的登录，在互联电脑上看到的样子 */
export interface CloudSignInFacts {
  /** null = 这个账号看不见（Antigravity 存在系统钥匙串里、Claude Code 的登录不在文件里等） */
  signedIn: boolean | null;
  /** 登录文件的修改时刻（互联电脑的钟，epoch ms）；null = 没有这个文件或看不见 */
  fileAt: number | null;
  record: CloudSignInRecord | null;
  /**
   * 记下的那个账号与登录文件里现在的账号是不是同一个（只在互联电脑上比，账号本身不出那台电脑）。
   * 不在 = 比不了（文件里没有账号、记录是旧的）。令牌自动续期会改写登录文件，同一个账号时据此不算「别人另登了」
   */
  sameAccount?: boolean;
}

export type CloudProbe =
  /** configUnreadable：本机 remote.json 在却读不出来，这一次什么都没发（reason 是 unknown）；旧版主进程不带它 */
  | { reachable: false; reason: CloudUnreachable; detail: string; configUnreadable?: true }
  | {
      reachable: true;
      /** null = 没起名、名册里没有我的 id，或没有 python3（查不了）。草稿恒为 null */
      me: CloudPerson | null;
      /** 按名字排序；没有 python3 时为空。连上时主进程顺手记进本机（CloudComputer.roster） */
      people: CloudMember[];
      home: string;
      claudePath: string | null;
      /** 真跑一下、限时，只在 PATH 上找不算：macOS 没装命令行工具时 /usr/bin/python3 只是提示安装的空壳 */
      python3: boolean;
      /** 没有 python3 时只认 uname 说 Darwin 的（macos），其余 unknown；旧助手不回时是 unknown */
      os: CloudOs;
      /** 按推荐顺序 */
      loginDirs: CloudLoginDir[];
      /**
       * 配置里指定了就是它；自动时 usable 优先、其次 unknown，过期的不选。
       * null = 自动且没有可选的：候选全是 expired（发话会被拒），或一个候选都没有（用 claude 的默认登录，不拒）
       */
      loginDir: CloudLoginDir | null;
      /** 不在 = 没看（合成数据里没写的） */
      agents?: CloudAgentsFound;
      /** 旧版助手不回、没有 python3、找不到可读的登录目录时没有 */
      retention?: CloudRetention;
      /** null = 还没定；不在 = 旧版助手不回这一项 */
      route?: CloudRoute | null;
      /** 每一条线路（第一条就是 route，还没定是空）；不在 = 那边的助手只认一条 */
      lines?: CloudRoute[];
      /** 还没用、没撤回、没过期的邀请，按到期先后。不在 = 这台上的助手做不了邀请码 */
      invites?: CloudInvite[];
      /** 不在 = 旧版助手不回、没有 python3；缺一种 = 那一种没看 */
      signIns?: Partial<Record<LinkedAgentId, CloudSignInFacts>>;
    };

/**
 * automatic = 没有人点、自己跑的那一次：8 秒等连上、超时不再试，关着机的那台很快就说「连不上」；
 * 不给 = 人手点的，在慢线路上多等、超时再试一次
 */
export type CloudProbeArgs = ({ id: string } | { draft: CloudComputerDraft }) & { automatic?: boolean };

export interface CloudListDirsArgs {
  computerId: string;
  /** 绝对路径；null = 登录用户的家目录 */
  path: string | null;
  /**
   * workspace = 选共享工作区的文件夹（或在里面新建）：顶是家目录，外面的列不了（outside-home）。
   * attach = 选附加文件夹：哪里都能列（数据常在家目录外面）。
   * 缺席 = 老客户端，按 attach 列：它的附加文件夹照旧能用；登记工作区时助手照样拒家目录外面的
   */
  purpose?: CloudListDirsPurpose;
}

export const CLOUD_LIST_DIRS_PURPOSES = ["workspace", "attach"] as const;
export type CloudListDirsPurpose = (typeof CLOUD_LIST_DIRS_PURPOSES)[number];

export interface CloudDirEntry {
  name: string;
  registered: boolean;
}

export type CloudListDirsResult =
  | {
      ok: true;
      /** path 为 null 时是解析出的家目录 */
      path: string;
      /** 不列隐藏目录、不跟软链跳出，按名字排序 */
      dirs: CloudDirEntry[];
      truncated: boolean;
      /**
       * 连上的账号的家目录，选工作区文件夹的顶：到了这里不给「上一级」，助手按真实路径拒绝登记它外面的
       * （purpose 为 workspace 时也拒绝列）。附加文件夹不以它为顶。
       * 缺席 = 老助手不回，界面以 path 为 null 那一次读回来的路径为顶
       */
      home?: string;
    }
  /** outside-home = 选工作区时按真实路径在家目录外面（家目录里的软链指到外面也算） */
  | { ok: false; failure: "offline" | "permission" | "missing" | "outside-home"; detail: string };

export interface CloudAddWorkspaceArgs {
  computerId: string;
  dir: string;
  name: string;
  /**
   * 在场 = dir 还不存在：在它的上一级里新建这个文件夹，再把它登记成共享工作区，一步做完。
   * dir 的最后一段要过 cloudFolderNameProblem
   */
  create?: true;
}

export type CloudWorkspaceResult =
  | { ok: true }
  /**
   * duplicate = 这个目录已经登记过；missing = 目录不在了；offline = 连不上；invalid = 名字或路径不合法；
   * no-name = 我还没在这台互联电脑上起名（先去设置 › 互联）；outside-home = 在连上的账号的家目录外面；
   * exists = 要新建的文件夹已经有了（什么都没建）；permission = 那边的账号不能在这里新建；unavailable = 那边的助手不会新建文件夹
   */
  | {
      ok: false;
      failure: "duplicate" | "missing" | "offline" | "invalid" | "not-found" | "no-name" | "outside-home" | "exists" | "permission" | "unavailable";
      detail: string;
    };

/** 与互联电脑上的助手同一条；按码点数 */
export const CLOUD_FOLDER_NAME_MAX = 80;

export type CloudFolderNameProblem = "empty" | "slash" | "dots" | "too-long" | "control";

/** 新建文件夹的名字（已去掉首尾空白）哪里不行；null = 能用 */
export function cloudFolderNameProblem(name: string): CloudFolderNameProblem | null {
  if (name === "") return "empty";
  if (name.includes("/")) return "slash";
  if (name === "." || name === "..") return "dots";
  if ([...name].length > CLOUD_FOLDER_NAME_MAX) return "too-long";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return "control";
  return null;
}

/** 只从互联电脑上的名单里拿掉，目录和会话都还在；配了这台互联电脑的其他人也会看不到它。 */
export interface CloudRemoveWorkspaceArgs {
  host: string;
  dir: string;
}

/**
 * 给一个共享工作区添加 / 拿掉一个附加文件夹（全队一份）。host = 快照里的互联电脑名（或本机记着的 id），
 * workspaceId = 快照里工作区的 id。拿掉只动名单，文件夹本身不动；已经不在名单里也算成功
 */
export interface CloudAttachDirArgs {
  host: string;
  workspaceId: string;
  dir: string;
}

/**
 * main-folder = 就是这个工作区的文件夹，或在它里面；duplicate = 已经附加过；
 * missing / not-directory / unreadable = 互联电脑上这个文件夹不在、不是文件夹、读不了；
 * unavailable = 这一端的助手不认识附加文件夹；其余同 CloudWorkspaceResult
 */
export type CloudAttachDirFailure =
  | "main-folder"
  | "duplicate"
  | "missing"
  | "not-directory"
  | "unreadable"
  | "offline"
  | "invalid"
  | "not-found"
  | "no-name"
  | "unavailable";

export type CloudAttachDirResult = { ok: true } | { ok: false; failure: CloudAttachDirFailure; detail: string };

/** 本机在这台上还没有身份就新建一个（客户端生成随机 id），有就改名。 */
export interface CloudSetNameArgs {
  computerId: string;
  name: string;
}

/**
 * 认领名册里已有的一个人（「这是我」）：从另一台设备连同一台互联电脑时，不新建身份、用那一条的 id。
 * 没有口令：能 ssh 上这台互联电脑就是信任边界。
 */
export interface CloudAdoptArgs {
  computerId: string;
  personId: string;
}

/**
 * - offline：本机记着的身份不变
 * - invalid：名字不合法，或互联电脑上的助手跑不了（没有 python3 等），detail 是原话
 */
export type CloudNameResult =
  | { ok: true; settings: CloudSettings }
  | { ok: false; failure: "taken" | "not-found" | "offline" | "invalid" | "config-damaged"; detail: string };

export type CloudMark = "manager" | "invite";

/** 只改那一条的这一个标记；助手不查点的人是不是管理员（不是权限边界），只要求点的人在名册里有名字 */
export interface CloudSetMarkArgs {
  computerId: string;
  personId: string;
  mark: CloudMark;
  value: boolean;
}

/** not-manager：我此刻不是这台的管理员（在另一台电脑上被取消了），名册不动；界面重新探测一次刷新名单 */
export type CloudSetMarkResult =
  | { ok: true; settings: CloudSettings; people: CloudMember[] }
  | { ok: false; failure: "last-manager" | "not-found" | "no-name" | "not-manager" | "offline" | "invalid"; detail: string };

/**
 * 名字从名册里去掉，连同名册里为他记着的公钥在共享账号 authorized_keys 里的那几行（还留着的人也记着的同一把不删）。
 * 他开过的会话、副本、留言照样署他的名字。不能移除自己，不能移除最后一位管理员。
 * 主进程顺带报上本机的公钥：助手先把其中 authorized_keys 里有的记在点移除的人名下，点的人正在用的钥匙永远不删
 */
export interface CloudRemovePersonArgs {
  computerId: string;
  personId: string;
}

/**
 * 钥匙那一半的结果（名字已经去掉之后）：
 * - none-recorded：名册里没为他记过公钥，authorized_keys 没动——他的电脑还连得上；
 * - none-found：记着的公钥在 authorized_keys 里一行也没找到，没动；
 * - shared：他的钥匙里有留下的人（或我自己）也在用的，那几把没删；count = 另外删掉的行数（可以是 0）；
 * - failed：authorized_keys 读不了 / 写不进去，没动，detail 是原话
 */
export type CloudKeyRemoval =
  | { state: "deleted"; count: number }
  | { state: "shared"; count: number }
  | { state: "none-recorded" }
  | { state: "none-found" }
  | { state: "failed"; detail: string };

export type CloudRemovePersonResult =
  | { ok: true; settings: CloudSettings; people: CloudMember[]; keys: CloudKeyRemoval }
  | { ok: false; failure: "self" | "last-manager" | "not-found" | "no-name" | "not-manager" | "offline" | "invalid"; detail: string };

// 共享出去的只是只读副本：发话、停都只在主人这边。停止共享删掉互联电脑上的副本（别人已经看过的收不回）。

/** id 取自侧栏快照的 RemoteWorkspace.id；localWorkspaceId 也可以是单独共享一条会话的关联键（cloud-mirror.ts 的 sessionLinkKey） */
export interface CloudLinkArgs {
  localWorkspaceId: string;
  computerId: string;
  cloudWorkspaceId: string;
}

/**
 * - offline：没共享上，什么都没记
 * - already-linked：一个本地工作区（或单独共享的一条会话）至多共享到一处
 * - not-found：本机没有这个工作区；单独共享时：没有这条会话，或它不能单独成一份副本（子会话），或它所在的工作区已经共享着
 * - config-damaged：本机的 remote.json 在却读不出来（或有读不出来的条目），不知道已经共享着哪些，什么都没记
 * - invalid：互联电脑上的助手跑不了或回了意外的东西，detail 是原话
 */
export type CloudLinkResult =
  | { ok: true }
  | { ok: false; failure: "offline" | "no-name" | "unknown-workspace" | "already-linked" | "not-found" | "config-damaged" | "invalid"; detail: string };

export interface CloudUnlinkArgs {
  localWorkspaceId: string;
}

/**
 * deleted = 互联电脑上的副本已经删了；false = 记下了、还没删（连不上、那台回了错、本机的 remote.json 读不出来……），
 * 之后再删（有运行时的这期间状态是 pending-unlink）。读得出的 remote.json 里本来就没有这条共享时也回 ok（deleted: true），幂等。
 */
export type CloudUnlinkResult = { ok: true; deleted: boolean };

/**
 * - syncing：正常状态的一部分，不是故障
 * - failing：本机照常干活，退避重试
 * - target-missing：互联电脑上的那个共享工作区被人从名单里移除了，不再上传（等主人停止共享）
 * - pending-unlink：已停止共享，互联电脑上的副本还没删掉（连不上），连上之后删
 */
export type CloudLinkState = "syncing" | "synced" | "failing" | "target-missing" | "pending-unlink";

export type CloudLinkFailure =
  | { reason: "offline"; unreachable: CloudUnreachable; detail: string }
  | { reason: "no-name"; detail: string }
  | { reason: "helper"; detail: string }
  /**
   * 互联电脑上 Orbita 的一份记录（这份共享的、挪开的评论的……）在却读不出来（助手回 unreadable / unreadable-file）：那边原样留着。
   * file = 那份文件相对 ~/.orbita-shared 的路径（助手说得出时才有），它不会自己好，要到那台电脑上修好或移走
   */
  | { reason: "damaged"; detail: string; file?: string }
  /** 本机这边：盘满了、没有权限、别的（读写本机的文件、改写内容时出的错） */
  | { reason: "local"; cause: CloudLocalCause; detail: string };

/**
 * session-unreadable：有一条会话的记录读不出来；comments-unsaved：收回的评论没能确认存进本机；config-damaged：remote.json 读不出来；
 * intents-unreadable：本机记着的「停止共享」读不出来，这条先暂停，等用户确认（立即同步）或停止共享
 */
export type CloudLocalCause = "no-space" | "no-permission" | "session-unreadable" | "comments-unsaved" | "config-damaged" | "intents-unreadable" | "other";

export interface CloudLinkView {
  localWorkspaceId: string;
  /** 这次共享关联的 id：放进这个工作区共享的聊天记着它（SessionMeta.sharedTo） */
  linkId: string;
  computerId: string;
  computerName: string;
  cloudWorkspaceId: string;
  /** 共享时记下的；连不上时照样能显示 */
  cloudWorkspaceName: string;
  state: CloudLinkState;
  /** 本机钟；从没同步成功过是 null */
  syncedAt: number | null;
  pendingSessions: number;
  /**
   * 被助手确定性地拒了、暂时跳过的会话数（整份替换、「立即同步」或 1 小时后再试）。
   * 与 state 独立：synced 也可能带着它
   */
  rejectedSessions: number;
  /** state 为 failing 时才不是 null；pending-unlink 时连不上不带（那一行说等连上），别的失败照带 */
  failure: CloudLinkFailure | null;
  /**
   * 本机 meta 在却读不出来的会话 id：它们可能还用着这条关联上该收回的副本或产出，那些先留在互联电脑上（修好或移走那份 meta 就接着清理）。
   * 缺席 = 没有在因此留着的
   */
  heldBy?: string[];
  /** 本机日志读不出来、这一轮先不传的会话 id（修好就在下一次重试里接着传）。缺席 = 没有 */
  unreadableLogs?: string[];
}

export const remoteSetupChannels = {
  /** 没有 remote.json 时 computers 为空 */
  get: "remote-setup:get",
  add: "remote-setup:add",
  update: "remote-setup:update",
  /**
   * 只是本机不再连它，互联电脑上的东西不动：共享到它的本地工作区在本机停止上传（关联记录一并丢掉），
   * 互联电脑上的副本保持最后一次同步的样子
   */
  remove: "remote-setup:remove",
  setName: "remote-setup:set-name",
  adopt: "remote-setup:adopt",
  setMark: "remote-setup:set-mark",
  removePerson: "remote-setup:remove-person",
  probe: "remote-setup:probe",
  listDirs: "remote-setup:list-dirs",
  addWorkspace: "remote-setup:add-workspace",
  removeWorkspace: "remote-setup:remove-workspace",
  attachDir: "remote-setup:attach-dir",
  detachDir: "remote-setup:detach-dir",
  linkWorkspace: "remote-setup:link-workspace",
  unlinkWorkspace: "remote-setup:unlink-workspace",
  links: "remote-setup:links",
  /** 入参同 CloudUnlinkArgs */
  syncNow: "remote-setup:sync-now",
  /** 连不上（no-key）时给人看、复制给管互联电脑的人 */
  localKeys: "remote-setup:local-keys",
  /** ed25519、默认位置、无口令，绝不覆盖已有的文件 */
  generateKey: "remote-setup:generate-key",
  /** 读出主机密钥与指纹，先不信任 */
  hostKeyScan: "remote-setup:host-key-scan",
  /** 把读出来的那一把（按 token 认，不重新连）记进本机 known_hosts */
  hostKeyTrust: "remote-setup:host-key-trust",
  /** 贴了带指纹的邀请、这台电脑却早就记着这台主机（ssh 不再问）时用。只读，什么都不写 */
  hostKeyRecorded: "remote-setup:host-key-recorded",
  authorizeKey: "remote-setup:authorize-key",
  /** 走已有的连接读互联电脑上的主机公钥，不做未认证的扫描 */
  hostFingerprints: "remote-setup:host-fingerprints",
  pendingList: "remote-setup:pending-list",
  /** 同一个地址只留一条 */
  pendingSave: "remote-setup:pending-save",
  pendingForget: "remote-setup:pending-forget",
  /** 起名 / 认领成功后才写进 remote.json */
  addNamed: "remote-setup:add-named",
  /** 中转站不走这里：只经 relayTest 连通了才存 */
  routeSet: "remote-setup:route-set",
  /** 不登录 */
  authMethods: "remote-setup:auth-methods",
  /** 同上，问的是一个还没存下的地址（加到一半、它还不认识这台电脑的时候） */
  authMethodsAt: "remote-setup:auth-methods-at",
  /** 读中转站那个端口上的主机密钥，和这台互联电脑自己的比，一致才把线路存成中转站 */
  relayTest: "remote-setup:relay-test",
  relayDrafts: "remote-setup:relay-drafts",
  relayDraftSave: "remote-setup:relay-draft-save",
  /** 已有的钥匙从不覆盖 */
  relayKey: "remote-setup:relay-key",
  /** 还收密码登录时不装 */
  relayTunnelInstall: "remote-setup:relay-tunnel-install",
  relayTunnelStatus: "remote-setup:relay-tunnel-status",
  /** 钥匙留着 */
  relayTunnelRemove: "remote-setup:relay-tunnel-remove",
  /** 在互联电脑上登记一份带邀请码的邀请；回的码只给这一次的邀请消息 */
  inviteCreate: "remote-setup:invite-create",
  /** 状态与 authorized_keys 里那一行一起删 */
  inviteWithdraw: "remote-setup:invite-withdraw",
  /** 被邀请方：把贴进来的码存成本机 0600 的临时私钥文件，回到期时刻 */
  inviteHold: "remote-setup:invite-hold",
  /** 被邀请方：用存着的临时钥匙把本机公钥登记到互联电脑上 */
  inviteRedeem: "remote-setup:invite-redeem",
} as const;

/** 载荷是整份 CloudLinkView[] */
export const remoteSetupPushChannels = {
  links: "remote-setup:links-changed",
} as const;

// 主进程与 renderer 共用；IPC 入参一律当不可信

const SSH_FORBIDDEN = /[\s;|&<>`$(){}[\]\\'"*?~#]/;

/** port = null：没写端口（用 ssh 配置里的，通常是 22） */
export interface SshAddress {
  user: string | null;
  host: string;
  port: number | null;
}

/**
 * - ipv6-port：方括号写法（`[::1]:22`）还不支持；不带端口的 IPv6 照旧直接写
 */
export type SshAddressProblem = "invalid" | "port" | "ipv6-port";

export type SshAddressParse = { ok: true; address: SshAddress } | { ok: false; problem: SshAddressProblem };

const BRACKETED = /^(?:[^@[\]]+@)?\[[^\]]*\](?::.*)?$/;

/**
 * 整串：非空、≤255、不以 - 开头（不被当成选项）、不含空白与 shell 元字符（与 remote.json 解析同一条），至多一个 @、两边非空。
 * 主机部分恰好一个冒号 = `主机:端口`；两个及以上 = 不带端口的 IPv6 字面量，原样当主机。
 * 端口只认十进制数字、1–65535；前导零按数值算（02201 即 2201）
 */
export function parseSshAddress(value: unknown): SshAddressParse {
  if (typeof value !== "string") return { ok: false, problem: "invalid" };
  const v = value.trim();
  if (v === "" || v.length > 255 || v !== value || v.startsWith("-")) return { ok: false, problem: "invalid" };
  if (SSH_FORBIDDEN.test(v)) {
    // 方括号本身在禁用字符里：除了方括号再没别的毛病的方括号写法，才说「IPv6 带端口还不支持」
    return BRACKETED.test(v) && !SSH_FORBIDDEN.test(v.replace(/[[\]]/g, "")) ? { ok: false, problem: "ipv6-port" } : { ok: false, problem: "invalid" };
  }
  const at = v.split("@");
  if (at.length > 2 || at.some((part) => part === "")) return { ok: false, problem: "invalid" };
  const user = at.length === 2 ? (at[0] ?? "") : null;
  const rest = at[at.length - 1] ?? "";
  const colons = rest.split(":").length - 1;
  if (colons !== 1) return { ok: true, address: { user, host: rest, port: null } };
  const [host = "", portText = ""] = rest.split(":");
  if (host === "") return { ok: false, problem: "invalid" };
  if (!/^[0-9]{1,5}$/.test(portText)) return { ok: false, problem: "port" };
  const port = Number(portText);
  if (port < 1 || port > 65535) return { ok: false, problem: "port" };
  return { ok: true, address: { user, host, port } };
}

export function isSshTarget(value: unknown): value is string {
  return parseSshAddress(value).ok;
}

/** 不带端口；端口走 -p */
export function sshLogin(address: SshAddress): string {
  return address.user === null ? address.host : `${address.user}@${address.host}`;
}

/** 端口 22 与不写算同一个（ssh 的默认端口）。不合格的地址只和一字不差的自己相同 */
export function sameSshAddress(a: string, b: string): boolean {
  if (a === b) return true;
  const x = parseSshAddress(a);
  const y = parseSshAddress(b);
  if (!x.ok || !y.ok) return false;
  const port = (address: SshAddress): number => address.port ?? 22;
  return x.address.user === y.address.user && x.address.host === y.address.host && port(x.address) === port(y.address);
}

export function isCloudComputerName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim().length <= 40 && !hasRefusedNameChar(value);
}

export function isPosixAbsPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0") && value.length <= 512;
}

/** 与互联电脑上的助手同一条 */
export function isSharedWorkspaceName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim().length <= 80 && !hasRefusedNameChar(value);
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
  const automatic: unknown = Reflect.get(value, "automatic");
  if (automatic !== undefined && typeof automatic !== "boolean") return false;
  if ("id" in value) return isId(Reflect.get(value, "id"));
  return isCloudComputerDraft(Reflect.get(value, "draft"));
}

export function isCloudListDirsArgs(value: unknown): value is CloudListDirsArgs {
  if (typeof value !== "object" || value === null) return false;
  const path: unknown = Reflect.get(value, "path");
  const purpose: unknown = Reflect.get(value, "purpose");
  if (purpose !== undefined && !(CLOUD_LIST_DIRS_PURPOSES as readonly unknown[]).includes(purpose)) return false;
  return isId(Reflect.get(value, "computerId")) && (path === null || isPosixAbsPath(path));
}

export function isCloudAddWorkspaceArgs(value: unknown): value is CloudAddWorkspaceArgs {
  if (typeof value !== "object" || value === null) return false;
  const dir: unknown = Reflect.get(value, "dir");
  const create: unknown = Reflect.get(value, "create");
  if (create !== undefined && create !== true) return false;
  if (create === true && (typeof dir !== "string" || dir.endsWith("/") || cloudFolderNameProblem(dir.slice(dir.lastIndexOf("/") + 1)) !== null)) return false;
  return isId(Reflect.get(value, "computerId")) && isPosixAbsPath(dir) && isSharedWorkspaceName(Reflect.get(value, "name"));
}

export function isCloudRemoveWorkspaceArgs(value: unknown): value is CloudRemoveWorkspaceArgs {
  if (typeof value !== "object" || value === null) return false;
  const host: unknown = Reflect.get(value, "host");
  return typeof host === "string" && host !== "" && isPosixAbsPath(Reflect.get(value, "dir"));
}

export function isCloudAttachDirArgs(value: unknown): value is CloudAttachDirArgs {
  if (typeof value !== "object" || value === null) return false;
  const host: unknown = Reflect.get(value, "host");
  return (
    typeof host === "string" &&
    host !== "" &&
    isCloudWorkspaceId(Reflect.get(value, "workspaceId")) &&
    isPosixAbsPath(Reflect.get(value, "dir"))
  );
}

/** 去首尾空白后按字符数；与互联电脑上的助手同一条 */
export const PERSON_NAME_MAX = 40;

/**
 * 新起一个名字时，与互联电脑上助手的 name-set 同一条：
 * - bad-char：name-chars.ts 那张表里的字（控制字符、行 / 段分隔符、改写文字方向的控制符、落单的代理项）；
 * - invisible：去掉格式字符与空白后没有看得见的字。
 * 格式字符本身不拒（零宽连接符是 emoji 序列与一些文字的正当组成）；查重时助手忽略它们，所以造不出「看着一样」的新名字
 */
export type PersonNameProblem = "empty" | "bad-char" | "too-long" | "invisible";

export function personNameProblem(value: string): PersonNameProblem | null {
  return nameShapeProblem(value, hasRefusedNameChar);
}

// eslint-disable-next-line no-control-regex
const STORED_BAD_CHAR = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\p{Cs}/u;

function nameShapeProblem(value: string, refused: (text: string) => boolean): PersonNameProblem | null {
  const trimmed = value.trim();
  if (trimmed === "") return "empty";
  if (refused(trimmed)) return "bad-char";
  if ([...trimmed].length > PERSON_NAME_MAX) return "too-long";
  if (trimmed.replace(/[\p{Cf}\s]/gu, "") === "") return "invisible";
  return null;
}

/**
 * 与互联电脑上助手的 name_key 同一条：NFKC → 去掉格式字符（Cf）→ 去掉**所有** Unicode 空白
 * （「小林」「小 林」「小　林」是同一个名字）→ 先转大写再转小写，逼近 Python 的 casefold（ß = SS = ss）。
 * 只用于查重 / 比较，存的、显示的名字不变。已经同时在名册里的变体不迁移。
 */
export function personNameKey(name: string): string {
  return name.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toUpperCase().toLowerCase();
}

/** 要新起、要交给助手写下的名字 */
export function isNewPersonName(value: unknown): value is string {
  return typeof value === "string" && personNameProblem(value) === null;
}

/** 读回来的名字（助手的 clean_person_name 同一条）：比新起名字宽，早先存下的带行分隔符等的名字照常认 */
export function isPersonName(value: unknown): value is string {
  return typeof value === "string" && nameShapeProblem(value, (text) => STORED_BAD_CHAR.test(text)) === null;
}

/** 客户端用随机数生成；与互联电脑上的助手同一条 */
export function isPersonId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** 会拼进配置、日志，白名单比转义可靠 */
/** 本机工作区的 id，或单独共享一条会话的关联键（cloud-mirror.ts 的 sessionLinkKey） */
function isLocalWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && /^(?:session:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export function isCloudLinkArgs(value: unknown): value is CloudLinkArgs {
  if (typeof value !== "object" || value === null) return false;
  return (
    isLocalWorkspaceId(Reflect.get(value, "localWorkspaceId")) &&
    isId(Reflect.get(value, "computerId")) &&
    isCloudWorkspaceId(Reflect.get(value, "cloudWorkspaceId"))
  );
}

export function isCloudUnlinkArgs(value: unknown): value is CloudUnlinkArgs {
  if (typeof value !== "object" || value === null) return false;
  return isLocalWorkspaceId(Reflect.get(value, "localWorkspaceId"));
}

export function isCloudSetNameArgs(value: unknown): value is CloudSetNameArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isNewPersonName(Reflect.get(value, "name"));
}

export function isCloudAdoptArgs(value: unknown): value is CloudAdoptArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isPersonId(Reflect.get(value, "personId"));
}

export function isCloudSetMarkArgs(value: unknown): value is CloudSetMarkArgs {
  if (typeof value !== "object" || value === null) return false;
  const mark: unknown = Reflect.get(value, "mark");
  return (
    isId(Reflect.get(value, "computerId")) &&
    isPersonId(Reflect.get(value, "personId")) &&
    (mark === "manager" || mark === "invite") &&
    typeof Reflect.get(value, "value") === "boolean"
  );
}

export function isCloudRemovePersonArgs(value: unknown): value is CloudRemovePersonArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isPersonId(Reflect.get(value, "personId"));
}

export const ROSTER_MAX = 500;

// 引导教人怎么做、自己不动手：不在互联电脑上跑任何命令、不碰私钥。
// 本机读到的 *.pub 与 IPC 回来的字符串都当不可信，过同一条校验后才拼进「在互联电脑上运行」的命令。

/** 文件名（~/.ssh 下，ssh 默认身份之一）+ 校验后重新拼出的一行 */
export interface CloudPublicKey {
  file: string;
  line: string;
}

/** 本体解出来有几个字段（第一个字段是类型名）。DSA 已被 OpenSSH 默认禁用，不认 */
const PUBLIC_KEY_FIELDS: ReadonlyMap<string, number> = new Map([
  ["ssh-ed25519", 2],
  ["ssh-rsa", 3],
  ["ecdsa-sha2-nistp256", 3],
  ["ecdsa-sha2-nistp384", 3],
  ["ecdsa-sha2-nistp521", 3],
  ["sk-ssh-ed25519@openssh.com", 3],
  ["sk-ecdsa-sha2-nistp256@openssh.com", 4],
]);

/** RSA 16384 位的公钥也只有 3 KB 上下 */
const PUBLIC_KEY_MAX = 16 * 1024;

/**
 * 注释会被拼进命令：不含任何引号（含 PowerShell 也当引号的弯引号）、$、反引号、分号、换行，白名单比转义可靠；
 * 不合白名单的注释整段丢掉（密钥本身不受影响）
 */
const SAFE_COMMENT = /^[A-Za-z0-9@._+=:,-]+(?: [A-Za-z0-9@._+=:,-]+)*$/;
const COMMENT_MAX = 100;

/**
 * - private-key：界面单独警告、不回显；
 * - unknown-type：含带 command="…" 等选项前缀的 authorized_keys 行；
 * - control-char：去掉首尾空白后还夹着换行以外的 C0 / C1（字段间的制表符除外）——整行拒，不只丢注释
 */
type PublicKeyProblem = "empty" | "private-key" | "multi-line" | "unknown-type" | "bad-body" | "too-long" | "control-char";

export type PublicKeyParse =
  | {
      ok: true;
      /** 只由校验过的字符组成，可以放进单引号里拼命令 */
      line: string;
      commentDropped: boolean;
    }
  | { ok: false; problem: PublicKeyProblem };

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-/;

/** authorized_keys / *.pub 的格式，不带选项前缀 */
export function parsePublicKey(text: string): PublicKeyParse {
  // 私钥先判：哪怕夹在别的文字里也算，界面不能把它回显出来
  if (PRIVATE_KEY.test(text)) return { ok: false, problem: "private-key" };
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, problem: "empty" };
  if (trimmed.length > PUBLIC_KEY_MAX) return { ok: false, problem: "too-long" };
  if (/[\r\n\u2028\u2029]/.test(trimmed)) return { ok: false, problem: "multi-line" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(trimmed)) return { ok: false, problem: "control-char" };
  const match = /^(\S+)(?:[ \t]+(\S+))?(?:[ \t]+(.*))?$/.exec(trimmed);
  const type = match?.[1] ?? "";
  if (!PUBLIC_KEY_FIELDS.has(type)) return { ok: false, problem: "unknown-type" };
  const body = match?.[2] ?? "";
  if (!isKeyBody(body, type)) return { ok: false, problem: "bad-body" };
  const comment = (match?.[3] ?? "").trim();
  const keep = comment !== "" && comment.length <= COMMENT_MAX && SAFE_COMMENT.test(comment);
  return { ok: true, line: keep ? `${type} ${body} ${comment}` : `${type} ${body}`, commentDropped: comment !== "" && !keep };
}

/** 解出来恰好是这种类型该有的那几个字段、一个字节不多不少，复制残缺、拼错类型都在这里拦下 */
function isKeyBody(body: string, type: string): boolean {
  if (body.length < 16 || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  const bytes = atob(body);
  const fields: string[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + 4 > bytes.length) return false;
    const length = ((bytes.charCodeAt(at) << 24) | (bytes.charCodeAt(at + 1) << 16) | (bytes.charCodeAt(at + 2) << 8) | bytes.charCodeAt(at + 3)) >>> 0;
    at += 4;
    if (at + length > bytes.length) return false;
    fields.push(bytes.slice(at, at + length));
    at += length;
  }
  return fields.length === PUBLIC_KEY_FIELDS.get(type) && fields[0] === type && (type !== "ssh-ed25519" || fields[1]?.length === 32);
}

// 第一次连：确认的正是读出来的那一把（按 token 记，确认时不重新连）；主机密钥变了：只说清楚，不一键接受。

export type CloudGenerateKeyResult =
  | { ok: true; key: CloudPublicKey }
  /** exists = 默认位置已经有密钥文件（一个字节都不动）；failed = ssh-keygen 跑不起来或失败，detail 是原话 */
  | { ok: false; failure: "exists" | "failed"; detail: string };

export interface CloudHostKeyScanArgs {
  ssh: string;
}

export interface CloudHostKey {
  /** 主进程按它找回读出来的那一行，不重新连 */
  token: string;
  type: string;
  fingerprint: string;
}

export type CloudHostKeyScan =
  | { ok: true; key: CloudHostKey }
  /**
   * changed = 这台电脑已经记着这台主机的别的密钥（不一键接受）；unsupported = 这种配置下 Orbita 做不了
   * （ssh 配置读不出、known_hosts 是 none 等），照旧请人在终端里手动 ssh 一次；failed = 没读到密钥，detail 是原话
   */
  | { ok: false; failure: "changed" | "unsupported" | "failed"; detail: string };

export interface CloudHostKeyTrustArgs {
  token: string;
  /** 给了就逐字比对 token 对应的那一把，一个都对不上就不写、回 mismatch。不给 = 人自己核对过 */
  expected?: string[];
}

export type CloudHostKeyTrustResult =
  /** recheck：写完用 ssh-keygen -F 却没找到时的原话。不挡人——ssh 自己常常认得 */
  | { ok: true; recheck?: string }
  /**
   * expired = token 不认识或放太久了（重新读一次）；changed = 读完之后这台电脑又记上了别的密钥；failed = 写不进 known_hosts；
   * mismatch = 给了 expected，读出来的那一把的指纹不在里面（什么都没写，token 作废）
   */
  | { ok: false; failure: "expired" | "changed" | "failed" | "mismatch"; detail: string };

export interface CloudHostKeyRecordedArgs {
  ssh: string;
  expected: string[];
}

export type CloudHostKeyRecorded =
  /** 本机按 ssh 认这台的名字（非 22 端口是 [主机]:端口）记着的每一把，指纹都在邀请里 */
  | { kind: "match" }
  /** 记着的里面有不在邀请里的：这台电脑认的这个名字，可能不是邀请你的人说的那台机器。detail 只进「看原话」 */
  | { kind: "mismatch"; detail: string }
  /** 读不出记着的是哪一把（ssh 配置读不出、ssh-keygen 跑不起来、只有证书颁发者的行……）：不说一致，照旧算「以前确认过」 */
  | { kind: "unknown"; detail: string };

export interface CloudAuthorizeKeyArgs {
  computerId: string;
  /** 非规范形状一律拒 */
  key: string;
}

export type CloudAuthorizeKeyResult =
  /** added = false：已经在了（按「类型 本体」比，不管注释与选项），什么都没写 */
  | { ok: true; added: boolean }
  | { ok: false; failure: "offline" | "invalid" | "not-found"; detail: string };

/** 按新客户端第一次连时会看到的顺序（ed25519 → ecdsa → rsa）；读不到是空数组 */
export type CloudHostFingerprints = { type: string; fingerprint: string }[];

export function isCloudHostKeyScanArgs(value: unknown): value is CloudHostKeyScanArgs {
  return typeof value === "object" && value !== null && isSshTarget(Reflect.get(value, "ssh"));
}

export function isCloudHostKeyTrustArgs(value: unknown): value is CloudHostKeyTrustArgs {
  if (typeof value !== "object" || value === null) return false;
  const token: unknown = Reflect.get(value, "token");
  const expected: unknown = Reflect.get(value, "expected");
  return typeof token === "string" && /^[0-9a-f]{32}$/.test(token) && (expected === undefined || isFingerprintList(expected, 1));
}

export function isCloudHostKeyRecordedArgs(value: unknown): value is CloudHostKeyRecordedArgs {
  return typeof value === "object" && value !== null && isSshTarget(Reflect.get(value, "ssh")) && isFingerprintList(Reflect.get(value, "expected"), 1);
}

/**
 * SHA256: + 43 个标准 base64 字符（不带末尾的 =）。第 43 个字符只编码 4 位、低 2 位必须是 0：
 * 不是这 16 个字符之一的就不是真的指纹
 */
export function isHostFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value);
}

const FINGERPRINTS_MAX = 16;

function isFingerprintList(value: unknown, min: number): value is string[] {
  return Array.isArray(value) && value.length >= min && value.length <= FINGERPRINTS_MAX && value.every(isHostFingerprint);
}

// 还没加完的互联电脑存在本机 <配置目录>/remote-pending.json，不进 remote.json：起好名字之前它不是一台互联电脑——
// 不出卡片、不进侧栏。起好名字（addNamed）才写进 remote.json，同时忘掉这一条。

/** 第 2 步（确认是这台）：与邀请里写的一致 / 人核对过 / 这台电脑以前就记着它 */
export type CloudHostVerified = "invitation" | "manual" | "known";

export interface CloudPendingAddition {
  ssh: string;
  /** 已与本机的名字去过重 */
  name: string;
  /** 规范写法；手填地址的、旧版邀请没写的是空 */
  fingerprints: string[];
  /** null = 第 2 步还没过 */
  verified: CloudHostVerified | null;
  /** 贴进来的邀请带着邀请码：临时钥匙在主进程那边的文件里（见 inviteHold），这里只记它什么时候作废 */
  invite?: { expiresAt: number };
  /** 邀请里的每一条线路，按邀请里的先后；ssh 是其中正在用来加的那条。不在 = 只有一条（或旧版存的） */
  invitationLines?: CloudInvitationLine[];
}

export interface CloudInvitationLine {
  kind: CloudRouteKind;
  ssh: string;
}

export const INVITATION_LINES_MAX = 8;

export function isCloudInvitationLines(value: unknown): value is CloudInvitationLine[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= INVITATION_LINES_MAX &&
    value.every((line: unknown) => {
      if (typeof line !== "object" || line === null) return false;
      const kind: unknown = Reflect.get(line, "kind");
      return (kind === "direct" || kind === "tailscale" || kind === "relay") && isSshTarget(Reflect.get(line, "ssh"));
    })
  );
}

/** 界面给一次体检起的名字，进度事件带着它；只回给发起的那个窗口 */
export function isProgressRunId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export interface CloudPendingForgetArgs {
  ssh: string;
}

export type CloudIdentityChoice = { name: string } | { personId: string };

export interface CloudAddNamedArgs {
  draft: CloudComputerDraft;
  identity: CloudIdentityChoice;
  /** 加好之后默认选最好那条时量线路的进度事件用它（见 remote-line.ts 的 LineProgressEvent） */
  run?: string;
}

export function isCloudPendingAddition(value: unknown): value is CloudPendingAddition {
  if (typeof value !== "object" || value === null) return false;
  const verified: unknown = Reflect.get(value, "verified");
  const invite: unknown = Reflect.get(value, "invite");
  return (
    isSshTarget(Reflect.get(value, "ssh")) &&
    isCloudComputerName(Reflect.get(value, "name")) &&
    isFingerprintList(Reflect.get(value, "fingerprints"), 0) &&
    (verified === null || verified === "invitation" || verified === "manual" || verified === "known") &&
    (invite === undefined || (typeof invite === "object" && invite !== null && isEpochMs(Reflect.get(invite, "expiresAt")))) &&
    (!("invitationLines" in value) || isCloudInvitationLines(Reflect.get(value, "invitationLines")))
  );
}

// 邀请码（一次性的临时钥匙，24 小时）。邀请方：主进程现生成秘密，只把公钥交给互联电脑上的助手登记（invites.json + authorized_keys
// 里一行只能跑登记命令的钥），秘密只进邀请那段话，本机磁盘上不留。被邀请方：贴进来就交给主进程存成 0600 的私钥文件（inviteHold），
// 用它连一次、把本机公钥登记上（inviteRedeem），成了、用过了、过期了、撤回了、不加了都删掉那个文件。秘密不再回到界面。

export interface CloudInvite {
  /** 32 位十六进制，助手生成 */
  id: string;
  /** epoch ms，互联电脑的钟 */
  expiresAt: number;
}

export interface CloudInviteCreateArgs {
  computerId: string;
}

export type CloudInviteCreateResult =
  /** code 只进这一次的邀请消息 */
  | { ok: true; code: string; invite: CloudInvite; invites: CloudInvite[] }
  /** unsupported = 那边的助手做不了邀请码：照旧发不带码的邀请 */
  | { ok: false; failure: "unsupported" | "offline" | "not-allowed" | "no-name" | "not-found" | "invalid"; detail: string };

export interface CloudInviteWithdrawArgs {
  computerId: string;
  inviteId: string;
}

export type CloudInviteWithdrawResult =
  | { ok: true; invites: CloudInvite[] }
  | { ok: false; failure: "unsupported" | "offline" | "not-allowed" | "no-name" | "not-found" | "invalid"; detail: string };

export interface CloudInviteHoldArgs {
  ssh: string;
  /** 人贴进来的那一行，原样（主进程自己解） */
  code: string;
}

export type CloudInviteHoldResult = { ok: true; expiresAt: number } | { ok: false; failure: "invalid" | "failed"; detail: string };

export interface CloudInviteRedeemArgs {
  ssh: string;
}

/**
 * used / expired / withdrawn：这份邀请作废了，请对方再发一次。助手删掉临时钥那一行之后，ssh 只会说「不让进」，分不出是用过了还是撤回了：
 * 没到期的算 used，到了期的算 expired；只有在登录之后、登记之前被撤回的那一种，助手自己说得出 withdrawn。
 * no-code = 本机没有这份邀请的临时钥匙了；no-key = 本机读不出、也生成不了自己的公钥；host-key = 主机密钥不认（第 2 步没过）
 */
export type CloudInviteRedeemFailure = "used" | "expired" | "withdrawn" | "no-code" | "no-key" | "offline" | "host-key" | "failed";

export type CloudInviteRedeemResult =
  /** added = false：这把公钥本来就在那边 */
  | { ok: true; added: boolean }
  | { ok: false; failure: CloudInviteRedeemFailure; detail: string };

function isEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isInviteId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** 过了 ssh 边界：不合格的条目丢掉，不是数组是 null */
export function parseCloudInvites(value: unknown): CloudInvite[] | null {
  if (!Array.isArray(value)) return null;
  const out: CloudInvite[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const id: unknown = Reflect.get(item, "id");
    const expiresAt: unknown = Reflect.get(item, "expiresAt");
    if (isInviteId(id) && isEpochMs(expiresAt) && !out.some((seen) => seen.id === id)) out.push({ id, expiresAt });
  }
  return out.sort((a, b) => a.expiresAt - b.expiresAt);
}

export function isCloudInviteCreateArgs(value: unknown): value is CloudInviteCreateArgs {
  return typeof value === "object" && value !== null && isId(Reflect.get(value, "computerId"));
}

export function isCloudInviteWithdrawArgs(value: unknown): value is CloudInviteWithdrawArgs {
  return typeof value === "object" && value !== null && isId(Reflect.get(value, "computerId")) && isInviteId(Reflect.get(value, "inviteId"));
}

const INVITE_CODE_TEXT_MAX = 200;

export function isCloudInviteHoldArgs(value: unknown): value is CloudInviteHoldArgs {
  if (typeof value !== "object" || value === null) return false;
  const code: unknown = Reflect.get(value, "code");
  return isSshTarget(Reflect.get(value, "ssh")) && typeof code === "string" && code.length > 0 && code.length <= INVITE_CODE_TEXT_MAX;
}

export function isCloudInviteRedeemArgs(value: unknown): value is CloudInviteRedeemArgs {
  return typeof value === "object" && value !== null && isSshTarget(Reflect.get(value, "ssh"));
}

export interface CloudAuthMethodsAtArgs {
  ssh: string;
}

export function isCloudAuthMethodsAtArgs(value: unknown): value is CloudAuthMethodsAtArgs {
  return typeof value === "object" && value !== null && isSshTarget(Reflect.get(value, "ssh"));
}

export function isCloudPendingForgetArgs(value: unknown): value is CloudPendingForgetArgs {
  return typeof value === "object" && value !== null && isSshTarget(Reflect.get(value, "ssh"));
}

export function isCloudAddNamedArgs(value: unknown): value is CloudAddNamedArgs {
  if (typeof value !== "object" || value === null) return false;
  const identity: unknown = Reflect.get(value, "identity");
  if (typeof identity !== "object" || identity === null) return false;
  const named = "name" in identity && !("personId" in identity) && isNewPersonName(Reflect.get(identity, "name"));
  const adopted = "personId" in identity && !("name" in identity) && isPersonId(Reflect.get(identity, "personId"));
  const run: unknown = Reflect.get(value, "run");
  return isCloudComputerDraft(Reflect.get(value, "draft")) && (named || adopted) && (run === undefined || isProgressRunId(run));
}

/** 带选项前缀、私钥、多行、控制字符都过不去 */
export function isCanonicalPublicKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = parsePublicKey(value);
  return parsed.ok && parsed.line === value;
}

export function isCloudAuthorizeKeyArgs(value: unknown): value is CloudAuthorizeKeyArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isCanonicalPublicKey(Reflect.get(value, "key"));
}

// 线路记在互联电脑上（~/.orbita-shared/route.json，只有管理员能改），本机像名册一样记一份（连不上时照样显示）。
// relay：这台互联电脑一直开着一条到中转站的 ssh -R，同事连 中转站:端口。
// 这些值会被拼进给人复制的命令：主机、账号、端口都按白名单收，地址过 parseSshAddress。

export type CloudRouteKind = "direct" | "tailscale" | "relay";

export interface CloudRelay {
  host: string;
  port: number;
  account: string;
}

/** address = 同事用的地址（邀请里写它）；中转站的由互联电脑上的助手拼 */
export type CloudRoute = { kind: "direct" | "tailscale"; address: string } | { kind: "relay"; address: string; relay: CloudRelay };

export function isRelayHost(value: unknown): value is string {
  return typeof value === "string" && /^(?!-)[A-Za-z0-9.-]{1,253}$/.test(value);
}

export function isRelayAccount(value: unknown): value is string {
  return typeof value === "string" && /^[a-z_][a-z0-9_-]{0,31}$/.test(value);
}

export function isRelayPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function isCloudRelay(value: unknown): value is CloudRelay {
  if (typeof value !== "object" || value === null) return false;
  return isRelayHost(Reflect.get(value, "host")) && isRelayPort(Reflect.get(value, "port")) && isRelayAccount(Reflect.get(value, "account"));
}

/** 过了 ssh 边界或读自磁盘的值：只留契约里的键，不合格的 null */
export function parseCloudRoute(value: unknown): CloudRoute | null {
  if (typeof value !== "object" || value === null) return null;
  const kind: unknown = Reflect.get(value, "kind");
  const address: unknown = Reflect.get(value, "address");
  if (!isSshTarget(address)) return null;
  if (kind === "direct" || kind === "tailscale") return { kind, address };
  if (kind !== "relay") return null;
  const relay: unknown = Reflect.get(value, "relay");
  if (!isCloudRelay(relay)) return null;
  return { kind, address, relay: { host: relay.host, port: relay.port, account: relay.account } };
}

export interface CloudRouteSetArgs {
  computerId: string;
  route: { kind: "direct" | "tailscale"; address: string };
}

export type CloudRouteSetResult =
  | { ok: true; settings: CloudSettings; route: CloudRoute }
  | { ok: false; failure: "offline" | "no-name" | "not-manager" | "not-found" | "config-damaged" | "invalid"; detail: string };

export function isCloudRouteSetArgs(value: unknown): value is CloudRouteSetArgs {
  if (typeof value !== "object" || value === null) return false;
  const route: unknown = Reflect.get(value, "route");
  if (typeof route !== "object" || route === null) return false;
  const kind: unknown = Reflect.get(route, "kind");
  return isId(Reflect.get(value, "computerId")) && (kind === "direct" || kind === "tailscale") && isSshTarget(Reflect.get(route, "address"));
}

/** 一次不登录的 ssh 问出来的。unknown：连不上、对方没回那一句、竟然让进了，detail 是原话 */
export type CloudAuthMethods = { state: "on" | "off"; methods: string[] } | { state: "unknown"; detail: string };

export interface CloudRelayTestArgs {
  computerId: string;
  relay: CloudRelay;
}

export function isCloudRelayTestArgs(value: unknown): value is CloudRelayTestArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isCloudRelay(Reflect.get(value, "relay"));
}

/**
 * - password-on：这台互联电脑还收密码登录，不连中转站、不存（端口一开就对着整个互联网）；
 * - mismatch：连上了，对面的主机指纹不是这台的；
 * - save-failed：对上了，但存线路失败了，detail 是原话
 */
export type CloudRelayTestResult =
  | { outcome: "match"; settings: CloudSettings; route: CloudRoute }
  | { outcome: "password-on" | "mismatch" | "refused" | "timeout" | "not-found" | "no-fingerprints" | "failed" | "save-failed"; detail: string };

/**
 * 人填的原样，不一定合格。sshPort 是中转站自己的 ssh 端口，只用在常驻转发的命令里（空 = 22），
 * 不进存下的线路；旧的草稿没有这一项
 */
export interface CloudRelayDraft {
  host: string;
  port: string;
  account: string;
  sshPort?: string;
  /** 加中转站那几步里只有人知道、Orbita 看不见的：消息复制过、回话填好了、手跑的转发跑了。旧的草稿没有 */
  marks?: CloudRelayDraftMarks;
  /** 那边的助手旧、生不了钥匙时，人在终端里生成后贴回来的公钥行 */
  pastedKey?: string;
  /** 中转站那头谁来配：owner = 请中转站的主人配，self = 人自己在中转站上有能 sudo 的账号。没选过的没有 */
  side?: CloudRelaySide;
  /** side = self 时人在中转站上登录用的「账号@地址」，原样 */
  login?: string;
}

export type CloudRelaySide = "owner" | "self";

/** prepared：人说中转站那头已经照 Orbita 给的命令配好了（side = self） */
export interface CloudRelayDraftMarks {
  sent?: boolean;
  replied?: boolean;
  ranTunnel?: boolean;
  prepared?: boolean;
}

const RELAY_DRAFT_MARKS = ["sent", "replied", "ranTunnel", "prepared"] as const;

export type CloudRelayDrafts = Record<string, CloudRelayDraft>;

export interface CloudRelayDraftArgs {
  computerId: string;
  draft: CloudRelayDraft;
}

const RELAY_DRAFT_FIELD_MAX = 300;

function isRelayDraftMarks(value: unknown): value is CloudRelayDraftMarks {
  if (typeof value !== "object" || value === null) return false;
  return RELAY_DRAFT_MARKS.every((key) => {
    const mark: unknown = Reflect.get(value, key);
    return mark === undefined || typeof mark === "boolean";
  });
}

export function isCloudRelayDraft(value: unknown): value is CloudRelayDraft {
  if (typeof value !== "object" || value === null) return false;
  const fieldOk = (field: unknown): boolean => typeof field === "string" && field.length <= RELAY_DRAFT_FIELD_MAX;
  const sshPort: unknown = Reflect.get(value, "sshPort");
  const marks: unknown = Reflect.get(value, "marks");
  const pastedKey: unknown = Reflect.get(value, "pastedKey");
  const side: unknown = Reflect.get(value, "side");
  const login: unknown = Reflect.get(value, "login");
  return (
    ["host", "port", "account"].every((key) => fieldOk(Reflect.get(value, key))) &&
    (sshPort === undefined || fieldOk(sshPort)) &&
    (marks === undefined || isRelayDraftMarks(marks)) &&
    (pastedKey === undefined || isCanonicalPublicKey(pastedKey)) &&
    (side === undefined || side === "owner" || side === "self") &&
    (login === undefined || fieldOk(login))
  );
}

export function copyCloudRelayDraft(draft: CloudRelayDraft): CloudRelayDraft {
  const set = RELAY_DRAFT_MARKS.filter((key) => draft.marks?.[key] === true);
  const marks: CloudRelayDraftMarks = Object.fromEntries(set.map((key) => [key, true]));
  return {
    host: draft.host,
    port: draft.port,
    account: draft.account,
    sshPort: draft.sshPort ?? "",
    ...(set.length === 0 ? {} : { marks }),
    ...(draft.pastedKey === undefined ? {} : { pastedKey: draft.pastedKey }),
    ...(draft.side === undefined ? {} : { side: draft.side }),
    ...(draft.login === undefined ? {} : { login: draft.login }),
  };
}

export function isCloudRelayDraftArgs(value: unknown): value is CloudRelayDraftArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isCloudRelayDraft(Reflect.get(value, "draft"));
}
