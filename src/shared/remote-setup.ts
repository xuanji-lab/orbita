/**
 * 互联电脑与共享工作区的「配置」契约 —— IPC 四层契约的第 1 层（2026-12-05）。
 *
 * 让用户不用手改 `remote.json`、不用别人替他调函数就能用起来：
 * - 设置 › 互联：已配置的互联电脑的读 / 增 / 改 / 删、探测一台互联电脑（测试连接）、我在每台互联电脑上的名字
 *   （起名 / 改名 / 认领另一台设备上的自己）；
 * - 侧栏「共享工作区」的新建：列互联电脑上的目录、登记一个共享工作区；组头的移除。
 *
 * 互联电脑配置存在本机（remote.json，主进程原子写）；共享工作区的名单存在互联电脑上（~/.orbita-shared/），
 * 配了同一台互联电脑的人看到同一份。Orbita 用系统自带的 ssh、不保存任何密码：能不能连上取决于本机的
 * ssh 密钥是否已加到互联电脑上。
 */
import { isCloudWorkspaceId } from "./cloud-mirror.ts";

/** 一台已配置的互联电脑（remote.json 里的一条） */
export interface CloudComputer {
  /** 本机生成的稳定 id（增删改都按它） */
  id: string;
  /** 显示名；共享工作区快照里的 `RemoteWorkspace.host` 就是它 */
  name: string;
  /**
   * SSH 地址：`主机`、`用户@主机`，可选带端口 `主机:端口` / `用户@主机:端口`（主机可以是 Tailscale 名、IP、~/.ssh/config 里的别名）。
   * 端口就存在这一个串里（2026-12-24）：给人看、给同事复制的都是它；真正 spawn ssh 时才拆成 `-p 端口` 与 `用户@主机`（parseSshAddress）
   */
  ssh: string;
  /**
   * 用哪个 Claude Code 登录目录（CLAUDE_CONFIG_DIR）。null = 自动：探测时选第一个可用的。
   * 只在没有可用的、或用户想换时才手动指定（设置里收在「高级」）。
   */
  claudeConfigDir: string | null;
  /**
   * 本机记着的「我在这台互联电脑上是谁」（remote.json 里存，连不上时也不丢）。null = 还没在这台互联电脑上起名：
   * 起名之前不能用它上面的共享工作区。
   */
  me: CloudPerson | null;
  /**
   * 本机记着的这台互联电脑的名册（最近一次连上时读到的，2026-12-24）：连不上时卡上照样列成员与管理员，标明是上次看到的。
   * null = 本机还没从它读到过名册
   */
  roster: CloudRoster | null;
}

/**
 * 名册里的一个人，连同两个标记（2026-12-24）：管理员、可以邀请同事。
 *
 * 两个标记都只是**显示上的区分**：能 ssh 登录这台互联电脑的人技术上什么都能做，助手除了把标记记在名册里之外不拦任何事。
 * 管理员的卡上有维护用的东西（Claude Code 登录、会话保留天数）和成员名单上给别人设标记的菜单；
 * 成员的卡上只有自己用得到的，出了只有管理员能修的问题时告诉他该找谁。
 * 管理员总能邀请同事；成员要有「可以邀请」才看得到「邀请同事」。
 * 记在互联电脑的名册里（people.json 每条的 manager: true / invite: true），所以每个人的 Orbita 看到的是同一份：
 * 第一个起名的人是管理员；改版前就有人、没记过管理员的名册，由助手按起名先后选最早的那一个并写回去（只定一次）。
 * 每台互联电脑至少一位管理员：取消最后一位会被拒（last-manager）。两个标记互不牵连：设为管理员、再取消，「可以邀请」还是原样
 */
export interface CloudMember extends CloudPerson {
  manager: boolean;
  /** 名册里记着「可以邀请」（管理员不看它：总能邀请） */
  mayInvite: boolean;
  /**
   * 名册里为他记着至少一把公钥（他的 Orbita 连上时报的、这台互联电脑 authorized_keys 里确实有的那几把，2026-12-24）。
   * 移除他时据此决定能不能连同钥匙一起删、确认的话怎么说；公钥本身不发给客户端
   */
  hasKey: boolean;
}

/** 本机记着的一台互联电脑的名册（见 CloudComputer.roster） */
export interface CloudRoster {
  /** 按名字排序，同 CloudProbe.people */
  people: CloudMember[];
  /** 本机钟：最近一次从互联电脑读到这份名册的时刻 */
  seenAt: number;
  /** 那次看到的它跑什么系统（同 CloudProbe.os）：连不上时列表行照样画它的系统图标 */
  os: CloudOs;
  /** 那次看到的线路（同 CloudProbe.route）：连不上时照样显示上次知道的；null = 那时还没定，不在 = 没读到过 */
  route?: CloudRoute | null;
}

/**
 * 互联电脑跑的是什么系统（2026-12-24，只用来显示：列表行上的系统图标）。助手在互联电脑上自己判断，不问人：
 * Python 的 platform.system() / sys.platform，鸿蒙另认 /etc/os-release 的 ID；判断不了就是 unknown，不猜。
 * 不拿它分支任何行为
 */
export type CloudOs = "linux" | "macos" | "windows" | "harmony" | "unknown";

const CLOUD_OS: readonly CloudOs[] = ["linux", "macos", "windows", "harmony", "unknown"];

/** 过了 ssh 边界或读自磁盘的系统值：认得的照收，其余（旧助手不回、拼错的、新加的）一律 unknown */
export function parseCloudOs(value: unknown): CloudOs {
  return CLOUD_OS.find((os) => os === value) ?? "unknown";
}

/**
 * 一个人在某台互联电脑上的身份：名册（互联电脑上的 ~/.orbita-shared/people.json）里的一条。
 * 身份按互联电脑各算各的（2026-12-18 用户定）：同一个人在不同互联电脑上可以叫不同的名字，id 互不相干。
 * id 是客户端随机生成的不透明串，不由主机名 / IP / 账号推出来；名字由本人起，同一台互联电脑上不重名
 * （比较口径见 personNameKey：空白全不算、不分大小写；存的名字保留本人写的空格）。
 */
export interface CloudPerson {
  id: string;
  name: string;
}

export interface CloudSettings {
  computers: CloudComputer[];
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
 * - no-key：主机连上了，但这台电脑还不能免密登录它（Permission denied / publickey）——最常见，本机公钥要先加到互联电脑上
 * - host-key：这台电脑还没记过互联电脑的主机密钥（第一次连）：界面读出指纹请人确认（hostKeyScan / hostKeyTrust）
 * - host-key-changed：互联电脑的主机密钥和这台电脑记着的不一样了（REMOTE HOST IDENTIFICATION HAS CHANGED）——
 *   可能是重装，也可能是有人冒充：从不一键接受，只说清楚、留给人在终端里手动处理（2026-12-21 定）
 * - not-found：主机名解析不了（Could not resolve hostname）——名字写错，或两台电脑之间不通（不在同一网络、VPN / 组网没开）
 * - timeout：连接超时（主机不在线 / 网络不通）
 * - refused：主机拒绝连接（ssh 服务没开）
 * - unknown：其他，detail 里是原话
 */
export type CloudUnreachable = "no-key" | "host-key" | "host-key-changed" | "not-found" | "timeout" | "refused" | "unknown";

/**
 * 一个登录目录里 Claude Code 登录的状态（2026-12-20 起三态，只看 `<目录>/.credentials.json`）：
 * - usable：文件里有能用的令牌（有刷新令牌，或访问令牌还没到期）；
 * - expired：文件明确说过期了——访问令牌已过到期时刻、又没有刷新令牌。只有这一态挡发话；
 * - unknown：没有这个文件、读不了、没有 claudeAiOauth，或令牌被清空 / 看不出到期。Claude Code 的登录不一定在
 *   这个文件里：macOS 存在钥匙串，也可以是环境变量里的 API key / 令牌或 apiKeyHelper（官方文档
 *   code.claude.com/docs/en/iam「Credential management」「Authentication precedence」）。看不出 ≠ 没登录，不挡。
 */
export type CloudLoginState = "usable" | "expired" | "unknown";

/** 互联电脑上的一个 Claude Code 登录目录 */
export interface CloudLoginDir {
  dir: string;
  state: CloudLoginState;
  /** 凭据过期时刻（epoch ms）；看不出来是 null */
  expiresAt: number | null;
}

/**
 * Claude Code 在一个登录目录里的会话保留天数（2026-12-19）：它会删掉 `<登录目录>/projects/` 下超过这么多天的会话记录，
 * 天数是那个目录 settings.json 里的 cleanupPeriodDays。
 * - 正整数：写明的天数；
 * - "default"：文件或这个键不在——用 Claude Code 的默认值（官方文档：30 天）；
 * - "unknown"：文件读不了、不是合法 JSON、顶层不是对象，或值不是正整数。
 * 只读这一个文件；托管设置（managed settings）等更高优先级的来源不看。
 */
export type CloudRetentionDays = number | "default" | "unknown";

export interface CloudRetention {
  /** 读的是哪个登录目录（Orbita 在这台互联电脑上用的那个；自动且没有可用的时回落到家目录下 .claude） */
  dir: string;
  days: CloudRetentionDays;
}

/** 探测一台互联电脑（测试连接）的结果 */
export type CloudProbe =
  | { reachable: false; reason: CloudUnreachable; /** ssh 的原话，界面可展开看 */ detail: string }
  | {
      reachable: true;
      /**
       * 名册里的我（按本机记着的 id 查）；null = 没起名、名册里没有我的 id，或没有 python3（查不了）。
       * 草稿（还没保存的互联电脑）恒为 null
       */
      me: CloudPerson | null;
      /**
       * 这台互联电脑名册里的全部人（「这是我」认领、成员名单用），按名字排序，带管理员与可以邀请两个标记；没有 python3 时为空。
       * 连上时主进程顺手记进本机（CloudComputer.roster）
       */
      people: CloudMember[];
      /** 登录用户的家目录（选文件夹从这里起） */
      home: string;
      /** 找到的 claude 可执行文件路径；没找到是 null */
      claudePath: string | null;
      /**
       * 有没有能跑的 python3（Orbita 的助手脚本要它）：真跑一下、限时，只在 PATH 上找不算。
       * macOS 没装命令行工具时 /usr/bin/python3 只是提示安装的空壳，算没有
       */
      python3: boolean;
      /**
       * 它跑什么系统：有 python3 时是助手判断的；没有 python3 时只认 uname 说 Darwin 的（macos），其余 unknown；
       * 旧助手不回时是 unknown
       */
      os: CloudOs;
      /** 互联电脑上找到的 Claude Code 登录目录候选，按推荐顺序 */
      loginDirs: CloudLoginDir[];
      /**
       * 实际会用的那个：配置里指定了就是它；自动时 usable 优先、其次 unknown，过期的不选。
       * null = 自动且没有可选的：候选全是 expired（发话会被拒），或一个候选都没有（用 claude 的默认登录，不拒）
       */
      loginDir: CloudLoginDir | null;
      /**
       * 那个登录目录的会话保留天数。可选：旧版助手不回这一项，照样能解析（界面不提示）；
       * 没有 python3、找不到可读的登录目录时也没有
       */
      retention?: CloudRetention;
      /** 这台互联电脑上定下的线路（同事怎么连到它）；null = 还没定；不在 = 旧版助手不回这一项 */
      route?: CloudRoute | null;
    };

/**
 * 探测的入参：已保存的一台（按 id），或还没保存的草稿（测试连接用）。
 * automatic = 没有人点、自己跑的那一次（打开设置 › 互联时每张卡测的那一遍）：照旧 8 秒等连上、超时不再试，
 * 关着机的那台很快就说「连不上」；不给 = 人手点的（连接、再试一次、测试连接），在慢线路上多等、超时再试一次
 */
export type CloudProbeArgs = ({ id: string } | { draft: CloudComputerDraft }) & { automatic?: boolean };

/** 列互联电脑上某个目录的子目录（新建共享工作区选文件夹用） */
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

/** 登记一个共享工作区：哪台互联电脑上的哪个已存在的目录，叫什么 */
export interface CloudAddWorkspaceArgs {
  computerId: string;
  dir: string;
  name: string;
}

export type CloudWorkspaceResult =
  | { ok: true }
  /**
   * duplicate = 这个目录已经登记过；missing = 目录不在了；offline = 连不上；invalid = 名字或路径不合法；
   * no-name = 我还没在这台互联电脑上起名（先去设置 › 互联）
   */
  | { ok: false; failure: "duplicate" | "missing" | "offline" | "invalid" | "not-found" | "no-name"; detail: string };

/**
 * 移除一个共享工作区：按快照里的 host（互联电脑名）+ dir 指。只从互联电脑上的名单里拿掉，
 * 目录和会话都还在；配了这台互联电脑的其他人也会看不到它。
 */
export interface CloudRemoveWorkspaceArgs {
  host: string;
  dir: string;
}

/**
 * 在一台互联电脑上起名 / 改名：本机在这台上还没有身份就新建一个（客户端生成随机 id），有就改它的名字。
 * 名册里所有记着这个 id 的会话随之换名。
 */
export interface CloudSetNameArgs {
  computerId: string;
  name: string;
}

/**
 * 认领名册里已有的一个人（「这是我」）：从另一台设备连同一台互联电脑时，不新建身份、用那一条的 id。
 * 没有口令：能 ssh 上这台互联电脑就是信任边界（2026-12-18 用户定，不做核验）。
 */
export interface CloudAdoptArgs {
  computerId: string;
  personId: string;
}

/**
 * 起名 / 改名 / 认领的结果。成功带回新的设置（本机记着的 me 已更新）。
 * - taken：这个名字在这台互联电脑上已经有人用了（比较口径见 CloudPerson），换一个
 * - not-found：没有这台互联电脑，或要认领的那一条已不在名册里
 * - offline：连不上（本机记着的身份不变）
 * - invalid：名字不合法，或互联电脑上的助手跑不了（没有 python3 等），detail 是原话
 */
export type CloudNameResult =
  | { ok: true; settings: CloudSettings }
  | { ok: false; failure: "taken" | "not-found" | "offline" | "invalid"; detail: string };

/** 名册条目上能设的标记：manager = 管理员，invite = 可以邀请同事 */
export type CloudMark = "manager" | "invite";

/**
 * 给名册里的一个人设上 / 去掉一个标记（管理员在成员名单的菜单里点的）。只改那一条的这一个标记；助手不查点的人是不是管理员
 * （见 CloudMember：这不是权限边界），只要求点的人在名册里有名字
 */
export interface CloudSetMarkArgs {
  computerId: string;
  personId: string;
  mark: CloudMark;
  value: boolean;
}

/**
 * 成功带回改完的名册（按名字排序）与新的设置（本机记着的名册已更新）。
 * - last-manager：要取消的是最后一位管理员，名册不动
 * - not-found：没有这台互联电脑，或那个人已不在名册里
 * - no-name：我还没在这台互联电脑上起名
 * - not-manager：我此刻不是这台的管理员（界面过期了：在另一台电脑上被取消了），名册不动；界面重新探测一次刷新名单
 * - offline：连不上；invalid：助手跑不了或回了意外的东西，detail 是原话
 */
export type CloudSetMarkResult =
  | { ok: true; settings: CloudSettings; people: CloudMember[] }
  | { ok: false; failure: "last-manager" | "not-found" | "no-name" | "not-manager" | "offline" | "invalid"; detail: string };

/**
 * 把一个人从这台互联电脑移除（管理员在成员名单的菜单里点的，2026-12-24 用户定）：名字从名册里去掉，
 * 连同名册里为他记着的公钥——共享账号的 authorized_keys 里那几行删掉（还留着的人也记着的同一把不删），他的电脑就连不上了。
 * 他开过的会话、副本、留言照样署他的名字。不能移除自己，不能移除最后一位管理员。
 * 主进程顺带报上本机的公钥：助手先把其中 authorized_keys 里有的记在点移除的人名下，点的人正在用的钥匙永远不删
 */
export interface CloudRemovePersonArgs {
  computerId: string;
  personId: string;
}

/**
 * 钥匙那一半的结果（名字已经去掉之后）：
 * - deleted：删了 count 行（≥ 1），他的电脑连不上了；
 * - none-recorded：名册里没为他记过公钥，authorized_keys 没动——他的电脑还连得上；
 * - none-found：记着的公钥在 authorized_keys 里一行也没找到（早被手动删了，或文件不在），没动；
 * - shared：他的钥匙里有留下的人（或点移除的我自己）也在用的，那几把没删——他的电脑可能还连得上；count = 另外删掉的行数（可以是 0）；
 * - failed：authorized_keys 读不了 / 写不进去，没动——他的电脑还连得上，detail 是原话
 */
export type CloudKeyRemoval =
  | { state: "deleted"; count: number }
  | { state: "shared"; count: number }
  | { state: "none-recorded" }
  | { state: "none-found" }
  | { state: "failed"; detail: string };

/**
 * 成功 = 名字已从名册去掉，带回改完的名册、新的设置与钥匙那一半的结果。
 * - self：要移除的是我自己；last-manager：他是最后一位管理员；其余同 CloudSetMarkResult
 */
export type CloudRemovePersonResult =
  | { ok: true; settings: CloudSettings; people: CloudMember[]; keys: CloudKeyRemoval }
  | { ok: false; failure: "self" | "last-manager" | "not-found" | "no-name" | "not-manager" | "offline" | "invalid"; detail: string };

// ———————————— 把本地工作区共享到互联电脑（主人侧，2026-12-19） ————————————
//
// 本机的会话默认谁也看不到。主人可以把一个本地工作区共享到某台互联电脑上的一个共享工作区：Orbita 把这个工作区里
// 没归档的根会话的对话记录（去掉图片与意图召回卡）传一份只读副本上去、之后持续追平；能登录那台互联电脑的人看得到，
// 但只能看——发话、停都只在主人这边。停止共享删掉互联电脑上的副本（别人已经看过的收不回）。云端布局见 shared/cloud-mirror.ts。

/** 共享：哪个本地工作区、到哪台互联电脑上的哪个共享工作区（id 取自侧栏快照的 RemoteWorkspace.id） */
export interface CloudLinkArgs {
  localWorkspaceId: string;
  computerId: string;
  cloudWorkspaceId: string;
}

/**
 * 共享的结果。
 * - offline：连不上这台互联电脑（没共享上，什么都没记）
 * - no-name：我还没在这台互联电脑上起名（界面带去设置 › 互联起名）
 * - unknown-workspace：那个共享工作区已经不在互联电脑的名单里了
 * - already-linked：这个本地工作区已经共享着（一个本地工作区至多共享到一处）
 * - not-found：没有这台互联电脑或这个本地工作区
 * - invalid：互联电脑上的助手跑不了或回了意外的东西，detail 是原话
 */
export type CloudLinkResult =
  | { ok: true }
  | { ok: false; failure: "offline" | "no-name" | "unknown-workspace" | "already-linked" | "not-found" | "invalid"; detail: string };

export interface CloudUnlinkArgs {
  localWorkspaceId: string;
}

/**
 * 停止共享：本机立刻停止上传。deleted = 互联电脑上的副本已经删了；false = 连不上，记下了，连上之后再删
 * （这期间状态是 pending-unlink）。这个本地工作区本来就没共享时也回 ok（deleted: true），幂等。
 */
export type CloudUnlinkResult = { ok: true; deleted: boolean };

/**
 * 一个共享着的本地工作区此刻的同步状态：
 * - syncing：正在传 / 有新记录等着传（正常状态的一部分，不是故障）
 * - synced：互联电脑上的副本与本机一致
 * - failing：传不上去（连不上、我的名字在那台互联电脑的名册里没了、助手报错），本机照常干活，退避重试
 * - target-missing：互联电脑上的那个共享工作区被人从名单里移除了，不再上传（等主人停止共享）
 * - pending-unlink：已停止共享，互联电脑上的副本还没删掉（连不上），连上之后删
 */
export type CloudLinkState = "syncing" | "synced" | "failing" | "target-missing" | "pending-unlink";

/** 传不上去的原因（句子由 renderer 拼） */
export type CloudLinkFailure =
  | { reason: "offline"; unreachable: CloudUnreachable; detail: string }
  | { reason: "no-name"; detail: string }
  | { reason: "helper"; detail: string };

export interface CloudLinkView {
  localWorkspaceId: string;
  computerId: string;
  /** 互联电脑的显示名（设置里起的） */
  computerName: string;
  cloudWorkspaceId: string;
  /** 共享工作区在名单里的名字（共享时记下的；连不上时照样能显示） */
  cloudWorkspaceName: string;
  state: CloudLinkState;
  /** 本机钟：最近一次与互联电脑完全一致的时刻；从没同步成功过是 null */
  syncedAt: number | null;
  /** 还有几条会话的新记录没传上去 */
  pendingSessions: number;
  /**
   * 有几条会话的推送被互联电脑上的助手确定性地拒了，暂时跳过（别的会话照传；整份替换、「立即同步」或 1 小时后再试）。
   * 与 state 独立：synced 也可能带着它
   */
  rejectedSessions: number;
  /** state 为 failing 时的原因；其余为 null */
  failure: CloudLinkFailure | null;
}

export const remoteSetupChannels = {
  /** 读互联电脑配置（没有 remote.json 时 computers 为空） */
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
  /** 设上 / 去掉名册标记：管理员、可以邀请（CloudSetMarkArgs → CloudSetMarkResult） */
  setMark: "remote-setup:set-mark",
  /** 把一个人从这台互联电脑移除，连同他的钥匙（CloudRemovePersonArgs → CloudRemovePersonResult） */
  removePerson: "remote-setup:remove-person",
  probe: "remote-setup:probe",
  listDirs: "remote-setup:list-dirs",
  addWorkspace: "remote-setup:add-workspace",
  removeWorkspace: "remote-setup:remove-workspace",
  /** 把本地工作区共享到互联电脑（CloudLinkArgs → CloudLinkResult） */
  linkWorkspace: "remote-setup:link-workspace",
  /** 停止共享并删除互联电脑上的副本（CloudUnlinkArgs → CloudUnlinkResult） */
  unlinkWorkspace: "remote-setup:unlink-workspace",
  /** 全部共享着的本地工作区的状态（CloudLinkView[]） */
  links: "remote-setup:links",
  /** 立刻同步一次（入参 CloudUnlinkArgs 同形：哪个本地工作区） */
  syncNow: "remote-setup:sync-now",
  /** 本机的 SSH 公钥（无入参 → CloudPublicKey[]）：连不上（no-key）时给人看、复制给管互联电脑的人 */
  localKeys: "remote-setup:local-keys",
  /** 本机还没有 SSH 密钥时生成一把（无入参 → CloudGenerateKeyResult）：ed25519、默认位置、无口令，绝不覆盖已有的文件 */
  generateKey: "remote-setup:generate-key",
  /** 第一次连一台互联电脑：读出它的主机密钥与指纹，先不信任（CloudHostKeyScanArgs → CloudHostKeyScan） */
  hostKeyScan: "remote-setup:host-key-scan",
  /** 人确认了指纹：把读出来的那一把（按 token 认，不重新连）记进本机 known_hosts（CloudHostKeyTrustArgs → CloudHostKeyTrustResult） */
  hostKeyTrust: "remote-setup:host-key-trust",
  /**
   * 贴了带指纹的邀请、这台电脑却早就记着这台主机（ssh 不再问）：拿本机 known_hosts 里记着的那几把跟邀请逐字比
   * （CloudHostKeyRecordedArgs → CloudHostKeyRecorded）。只读，什么都不写
   */
  hostKeyRecorded: "remote-setup:host-key-recorded",
  /** 邀请同事：把同事的公钥追加到互联电脑那个账号的 authorized_keys（CloudAuthorizeKeyArgs → CloudAuthorizeKeyResult） */
  authorizeKey: "remote-setup:authorize-key",
  /** 互联电脑自己的主机密钥指纹：走已有的连接读互联电脑上的主机公钥，不做未认证的扫描（入参互联电脑 id → CloudHostFingerprints） */
  hostFingerprints: "remote-setup:host-fingerprints",
  /** 还没加完的互联电脑（无入参 → CloudPendingAddition[]） */
  pendingList: "remote-setup:pending-list",
  /** 记下 / 更新一台还没加完的（CloudPendingAddition → CloudPendingAddition[]；同一个地址只留一条） */
  pendingSave: "remote-setup:pending-save",
  /** 不加了：忘掉这个地址的那一条（CloudPendingForgetArgs → CloudPendingAddition[]） */
  pendingForget: "remote-setup:pending-forget",
  /** 起好名字才真正加上：在互联电脑上起名 / 认领，成功后才写进 remote.json（CloudAddNamedArgs → CloudNameResult） */
  addNamed: "remote-setup:add-named",
  /** 管理员定线路：直接连或 Tailscale（CloudRouteSetArgs → CloudRouteSetResult）；中转站只经 relayTest 连通了才存 */
  routeSet: "remote-setup:route-set",
  /** 问这台互联电脑的 sshd 收哪几种登录方式，看密码登录关了没有（入参互联电脑 id → CloudAuthMethods）。不登录 */
  authMethods: "remote-setup:auth-methods",
  /** 从中转站连一次：读那个端口上的主机密钥，和这台互联电脑自己的比，一致才把线路存成中转站（CloudRelayTestArgs → CloudRelayTestResult） */
  relayTest: "remote-setup:relay-test",
  /** 本机记着的中转站草稿（无入参 → CloudRelayDrafts） */
  relayDrafts: "remote-setup:relay-drafts",
  /** 记下一台的中转站草稿（CloudRelayDraftArgs → CloudRelayDrafts） */
  relayDraftSave: "remote-setup:relay-draft-save",
} as const;

/** 主进程 → 所有窗口：共享状态变了，载荷是整份 CloudLinkView[] */
export const remoteSetupPushChannels = {
  links: "remote-setup:links-changed",
} as const;

// ———————————— 入参校验（主进程与 renderer 共用；IPC 入参一律当不可信） ————————————

const SSH_FORBIDDEN = /[\s;|&<>`$(){}[\]\\'"*?~#]/;

/** 拆开的 SSH 地址。port = null：没写端口（用 ssh 配置里的，通常是 22） */
export interface SshAddress {
  user: string | null;
  host: string;
  port: number | null;
}

/**
 * 地址不合格的原因（界面按它说不同的话）：
 * - port：写了端口、但不是 1–65535 的十进制数（`主机:`、`主机:0`、`主机:70000`、`主机:22a`、`主机:-1`）；
 * - ipv6-port：方括号写法（`[::1]:22`）。IPv6 带端口这一步还不支持，不带端口的 IPv6 照旧直接写；
 * - invalid：其余（空白、shell 元字符、多个 @、选项开头……）
 */
export type SshAddressProblem = "invalid" | "port" | "ipv6-port";

export type SshAddressParse = { ok: true; address: SshAddress } | { ok: false; problem: SshAddressProblem };

/** 方括号写法：[v6] / [v6]:端口，前面可带 用户@ */
const BRACKETED = /^(?:[^@[\]]+@)?\[[^\]]*\](?::.*)?$/;

/**
 * SSH 地址 → 用户 / 主机 / 端口（2026-12-24 起可带端口）。整串的规矩同以前：非空、≤255、不以 - 开头（不被当成选项）、
 * 不含空白与 shell 元字符（与 remote.json 解析同一条），至多一个 @、两边非空。
 * 主机部分恰好一个冒号 = `主机:端口`；两个及以上 = 不带端口的 IPv6 字面量（`fe80::1`，以前就能写，照旧原样当主机）。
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

/** SSH 地址合格（见 parseSshAddress） */
export function isSshTarget(value: unknown): value is string {
  return parseSshAddress(value).ok;
}

/** 交给 ssh 的目标：`用户@主机`（不带端口；端口走 -p） */
export function sshLogin(address: SshAddress): string {
  return address.user === null ? address.host : `${address.user}@${address.host}`;
}

/**
 * 两个地址是不是同一台：用户、主机原样比，端口 22 与不写算同一个（ssh 的默认端口）。
 * 不合格的地址只和一字不差的自己相同
 */
export function sameSshAddress(a: string, b: string): boolean {
  if (a === b) return true;
  const x = parseSshAddress(a);
  const y = parseSshAddress(b);
  if (!x.ok || !y.ok) return false;
  const port = (address: SshAddress): number => address.port ?? 22;
  return x.address.user === y.address.user && x.address.host === y.address.host && port(x.address) === port(y.address);
}

/** 显示名：去掉首尾空白后 1–40 个字符 */
export function isCloudComputerName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim().length <= 40;
}

/** POSIX 绝对路径：/ 开头、无 NUL、≤512 */
export function isPosixAbsPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0") && value.length <= 512;
}

/** 共享工作区名字：去掉首尾空白后 1–80 个字符（与互联电脑上的助手同一条） */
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
  const automatic: unknown = Reflect.get(value, "automatic");
  if (automatic !== undefined && typeof automatic !== "boolean") return false;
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

/** 人名的长度上限（去首尾空白后，按字符数；与互联电脑上的助手同一条） */
export const PERSON_NAME_MAX = 40;

/**
 * 人名哪里不行（null = 可以）。与互联电脑上助手的 clean_person_name 同一条：
 * - empty：去首尾空白后什么都没有（界面上不用解释）；
 * - bad-char：控制字符、落单的代理项（写不成 UTF-8）、改写文字方向的控制符（会把名字周围的界面文字倒过来显示）；
 * - too-long：超过 40 个字符；
 * - invisible：去掉格式字符（零宽空格 / 连接符、BOM、方向记号……）与空白后没有看得见的字。
 * 格式字符本身不拒（零宽连接符是 emoji 序列与一些文字的正当组成）；查重时助手忽略它们，所以造不出「看着一样」的新名字
 */
export type PersonNameProblem = "empty" | "bad-char" | "too-long" | "invisible";

export function personNameProblem(value: string): PersonNameProblem | null {
  const trimmed = value.trim();
  if (trimmed === "") return "empty";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|\p{Cs}/u.test(trimmed)) return "bad-char";
  if ([...trimmed].length > PERSON_NAME_MAX) return "too-long";
  if (trimmed.replace(/[\p{Cf}\s]/gu, "") === "") return "invisible";
  return null;
}

/**
 * 名字的比较口径（2026-12-20 起，与互联电脑上助手的 name_key 同一条）：NFKC（全角 / 兼容字符归一）→ 去掉格式字符
 * （Cf：零宽字符、BOM、方向记号……看不见）→ 去掉**所有**空白（含全角空格 U+3000、不换行空格等 Unicode 空白：
 * 「小林」「小 林」「小　林」是同一个名字）→ 不分大小写（先转大写再转小写，逼近 Python 的 casefold：ß = SS = ss）。
 * 只用于查重 / 比较，存的、显示的名字不变。已经同时在名册里的旧变体不迁移，只管新起的名字与改名。
 */
export function personNameKey(name: string): string {
  return name.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toUpperCase().toLowerCase();
}

export function isPersonName(value: unknown): value is string {
  return typeof value === "string" && personNameProblem(value) === null;
}

/** 身份 id：32 位小写十六进制（客户端用随机数生成；与互联电脑上的助手同一条） */
export function isPersonId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

/** 本地工作区 id：本机 randomUUID 生成（workspace/store.ts）；会拼进配置、日志，白名单比转义可靠 */
function isLocalWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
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
  return isId(Reflect.get(value, "computerId")) && isPersonName(Reflect.get(value, "name"));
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

/** 本机记着的一份名册里最多这么多人（真实的团队远小于它） */
export const ROSTER_MAX = 500;

// ———————————— 搭建引导：SSH 公钥（2026-12-19） ————————————
//
// 设置 › 互联 › 添加 的引导教人怎么做、自己不动手：不在服务器上跑任何命令、不碰私钥。
// 本机只读 ~/.ssh 下 ssh 默认会用的那几个 *.pub（主进程 remote/local-keys.ts）；队友贴来的公钥在界面里校验后
// 拼成一条「在服务器上运行」的命令。两边用同一条校验：主进程读到的文件与 IPC 回来的字符串都当不可信。

/** 一把本机公钥：文件名（~/.ssh 下，ssh 默认身份之一）+ 校验后重新拼出的一行 */
export interface CloudPublicKey {
  file: string;
  line: string;
}

/**
 * 认的公钥类型 → 本体解出来有几个字段（SSH 线格式：一串「4 字节大端长度 + 内容」，第一个字段是类型名）。
 * OpenSSH 的 authorized_keys 能用的那几种；DSA 已被 OpenSSH 默认禁用，不认
 */
const PUBLIC_KEY_FIELDS: ReadonlyMap<string, number> = new Map([
  ["ssh-ed25519", 2],
  ["ssh-rsa", 3],
  ["ecdsa-sha2-nistp256", 3],
  ["ecdsa-sha2-nistp384", 3],
  ["ecdsa-sha2-nistp521", 3],
  ["sk-ssh-ed25519@openssh.com", 3],
  ["sk-ecdsa-sha2-nistp256@openssh.com", 4],
]);

/** 一行公钥的上限（RSA 16384 位的公钥也只有 3 KB 上下，留足余量） */
const PUBLIC_KEY_MAX = 16 * 1024;

/**
 * 公钥后面的注释（通常是 user@host）只在全由这些字符组成时保留：字母数字与 @ . _ + = : , - 和词间单个空格。
 * 不含任何引号（含 PowerShell 也当引号的弯引号）、$、反引号、分号、换行——注释会被拼进命令，
 * 白名单比转义可靠；不合白名单的注释整段丢掉（密钥本身不受影响），界面说一句
 */
const SAFE_COMMENT = /^[A-Za-z0-9@._+=:,-]+(?: [A-Za-z0-9@._+=:,-]+)*$/;
const COMMENT_MAX = 100;

/**
 * 贴进来的东西哪里不是一把公钥：
 * - empty：空；
 * - private-key：是私钥（-----BEGIN … PRIVATE KEY----- 或 PuTTY 私钥）——界面单独警告、不回显；
 * - multi-line：多于一行（一次只贴一把）；
 * - unknown-type：开头不是认的密钥类型（含带 command="…" 等选项前缀的 authorized_keys 行）；
 * - bad-body：密钥本体不是 base64，或解出来的类型名与声明的不一致（复制残缺）；
 * - too-long：超过 16 KB；
 * - control-char：去掉首尾空白后还夹着控制字符（换行以外的 C0 / C1，字段间的制表符除外）——整行拒，不只丢注释
 */
type PublicKeyProblem = "empty" | "private-key" | "multi-line" | "unknown-type" | "bad-body" | "too-long" | "control-char";

export type PublicKeyParse =
  | {
      ok: true;
      /** 重新拼出的一行：类型 + 空格 + 本体（+ 空格 + 安全的注释）。只由校验过的字符组成，可以放进单引号里拼命令 */
      line: string;
      /** 原来带着注释，但注释里有不安全的字符，丢掉了 */
      commentDropped: boolean;
    }
  | { ok: false; problem: PublicKeyProblem };

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-/;

/** 严格校验一行 OpenSSH 公钥（authorized_keys / *.pub 的格式，不带选项前缀） */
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

/**
 * 本体：标准 base64（长度是 4 的倍数），解出来恰好是这种类型该有的那几个字段、一个字节不多不少，
 * 第一个字段是声明的类型名（ed25519 的公钥正好 32 字节）。复制残缺、拼错类型都在这里拦下
 */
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

// ———————————— 一条路添加互联电脑（2026-12-21）：生成密钥、第一次连的主机指纹、邀请同事 ————————————
//
// 添加只问 SSH 地址。连不上时就地给下一步：不接受这台电脑的钥 → 本机公钥（没有就一键生成）；第一次连 → 读出主机指纹请人
// 确认，确认的正是读出来的那一把（按 token 记，确认时不重新连）；主机密钥变了 → 只说清楚，不一键接受。
// 连上的互联电脑可以邀请同事：把同事贴来的公钥经 Orbita 自己的连接追加到那个账号的 authorized_keys。

export type CloudGenerateKeyResult =
  | { ok: true; key: CloudPublicKey }
  /** exists = 默认位置已经有密钥文件（一个字节都不动）；failed = ssh-keygen 跑不起来或失败，detail 是原话 */
  | { ok: false; failure: "exists" | "failed"; detail: string };

export interface CloudHostKeyScanArgs {
  ssh: string;
}

/** 读出来、还没信任的一把主机密钥 */
export interface CloudHostKey {
  /** 确认时交回来的凭据：主进程按它找回读出来的那一行，不重新连 */
  token: string;
  /** 密钥类型，如 ssh-ed25519 */
  type: string;
  /** SHA256:… （与 ssh 自己显示的同一种写法） */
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
  /**
   * 贴进来的邀请里写着的主机指纹（2026-12-24）：给了就由主进程拿 token 对应的那一把（这一次读出来的、它自己算的指纹）
   * 逐字比对，一个都对不上就不写、回 mismatch。不给 = 人自己核对过（照旧直接记下）
   */
  expected?: string[];
}

export type CloudHostKeyTrustResult =
  /**
   * 写进了 known_hosts。recheck：写完用 ssh-keygen -F 再找、却没找到时的原话（写的哪个文件、按什么名字找、ssh-keygen 说了什么）。
   * 不挡人——接着照常连（ssh 自己常常认得）；接着连还报第一次连时，界面把它和 ssh 的原话一起放进「看原话」
   */
  | { ok: true; recheck?: string }
  /**
   * expired = token 不认识或放太久了（重新读一次）；changed = 读完之后这台电脑又记上了别的密钥；failed = 写不进 known_hosts；
   * mismatch = 给了 expected，读出来的那一把的指纹不在里面（什么都没写，token 作废）
   */
  | { ok: false; failure: "expired" | "changed" | "failed" | "mismatch"; detail: string };

export interface CloudHostKeyRecordedArgs {
  ssh: string;
  /** 邀请里写着的主机指纹（至少一个） */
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
  /** parsePublicKey 重新拼出的那一行（非规范形状一律拒） */
  key: string;
}

export type CloudAuthorizeKeyResult =
  /** added = false：这把钥已经在了（按「类型 本体」比，不管注释与选项），什么都没写 */
  | { ok: true; added: boolean }
  | { ok: false; failure: "offline" | "invalid" | "not-found"; detail: string };

/** 互联电脑主机密钥的指纹，按新客户端第一次连时会看到的顺序（ed25519 → ecdsa → rsa）；读不到是空数组 */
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
 * 一个主机指纹的规范写法：SHA256: + 43 个标准 base64 字符（sha256 是 32 字节，不带末尾的 =）。
 * 第 43 个字符只编码 4 位、低 2 位必须是 0：不是这 16 个字符之一的就不是真的指纹（复制坏了、或是凑出来的）
 */
export function isHostFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value);
}

/** 至多这么多个指纹（一台服务器通常 3 把主机密钥：ed25519、ecdsa、rsa） */
const FINGERPRINTS_MAX = 16;

function isFingerprintList(value: unknown, min: number): value is string[] {
  return Array.isArray(value) && value.length >= min && value.length <= FINGERPRINTS_MAX && value.every(isHostFingerprint);
}

// ———————————— 还没加完的互联电脑（2026-12-24） ————————————
//
// 添加是一件要等别人的事（对方把公钥加上可能要一天）：找到互联电脑之后，本机就记下这一条（地址、显示名、邀请里的指纹、
// 第 2 步是怎么过的），重启 Orbita 也在；设置 › 互联里是安安静静的一行「还没加完 · 继续 / 不加了」。
// 存在本机 <配置目录>/remote-pending.json（主进程原子写），不进 remote.json：起好名字之前它不是一台互联电脑——
// 不出卡片、不进侧栏。起好名字（addNamed）才写进 remote.json，同时忘掉这一条。

/** 第 2 步（确认是这台）是怎么过的：与邀请里写的一致 / 人核对过 / 这台电脑以前就记着它 */
export type CloudHostVerified = "invitation" | "manual" | "known";

export interface CloudPendingAddition {
  ssh: string;
  /** 显示名（邀请里带的，或从地址推的；已与本机的名字去过重） */
  name: string;
  /** 邀请里写着的主机指纹（规范写法）；手填地址的、旧版邀请没写的是空 */
  fingerprints: string[];
  /** 第 2 步过了没有、怎么过的；null = 还没过 */
  verified: CloudHostVerified | null;
}

export interface CloudPendingForgetArgs {
  ssh: string;
}

/** 起名的两种：起一个新名字，或认领名册里已有的那一条（「这是我」） */
export type CloudIdentityChoice = { name: string } | { personId: string };

export interface CloudAddNamedArgs {
  draft: CloudComputerDraft;
  identity: CloudIdentityChoice;
}

export function isCloudPendingAddition(value: unknown): value is CloudPendingAddition {
  if (typeof value !== "object" || value === null) return false;
  const verified: unknown = Reflect.get(value, "verified");
  return (
    isSshTarget(Reflect.get(value, "ssh")) &&
    isCloudComputerName(Reflect.get(value, "name")) &&
    isFingerprintList(Reflect.get(value, "fingerprints"), 0) &&
    (verified === null || verified === "invitation" || verified === "manual" || verified === "known")
  );
}

export function isCloudPendingForgetArgs(value: unknown): value is CloudPendingForgetArgs {
  return typeof value === "object" && value !== null && isSshTarget(Reflect.get(value, "ssh"));
}

export function isCloudAddNamedArgs(value: unknown): value is CloudAddNamedArgs {
  if (typeof value !== "object" || value === null) return false;
  const identity: unknown = Reflect.get(value, "identity");
  if (typeof identity !== "object" || identity === null) return false;
  const named = "name" in identity && !("personId" in identity) && isPersonName(Reflect.get(identity, "name"));
  const adopted = "personId" in identity && !("name" in identity) && isPersonId(Reflect.get(identity, "personId"));
  return isCloudComputerDraft(Reflect.get(value, "draft")) && (named || adopted);
}

/** 公钥必须已是规范的一行（parsePublicKey 拼出来的样子）：带选项前缀、私钥、多行、控制字符都过不去 */
export function isCanonicalPublicKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = parsePublicKey(value);
  return parsed.ok && parsed.line === value;
}

export function isCloudAuthorizeKeyArgs(value: unknown): value is CloudAuthorizeKeyArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isCanonicalPublicKey(Reflect.get(value, "key"));
}

// ———————————— 线路：同事怎么连到一台互联电脑 ————————————
//
// 线路是互联电脑上的一条事实（~/.orbita-shared/route.json，只有管理员能改），连同卡上已经在读的东西一起读回来，
// 本机像名册一样记一份（连不上时照样显示）。三种：
// - direct：同一个内网，或它本身有公网地址；
// - tailscale：每位同事装 Tailscale，管理员把这台分享给每个新同事；
// - relay：这台互联电脑一直开着一条到某台有公网地址的机器（中转站）的 ssh -R，同事连 中转站:端口，什么都不用装。
// 这些值会被拼进给人复制的命令：主机、账号、端口都按白名单收，地址过 parseSshAddress。

export type CloudRouteKind = "direct" | "tailscale" | "relay";

export const CLOUD_ROUTE_KINDS: readonly CloudRouteKind[] = ["direct", "tailscale", "relay"];

/** 中转站：它的地址、同事连的那个端口（转发出来的）、转发用的账号 */
export interface CloudRelay {
  host: string;
  port: number;
  account: string;
}

/** address = 同事用的地址（邀请里写它）；中转站的是 <登录用户>@<中转站>:<端口>，由互联电脑上的助手拼 */
export type CloudRoute = { kind: "direct" | "tailscale"; address: string } | { kind: "relay"; address: string; relay: CloudRelay };

/** 中转站的地址：ASCII 字母数字、点、连字符，1–253 个，不以 - 开头 */
export function isRelayHost(value: unknown): value is string {
  return typeof value === "string" && /^(?!-)[A-Za-z0-9.-]{1,253}$/.test(value);
}

/** 转发用的账号：Linux 常见的账号名规矩 */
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

/** 过了 ssh 边界或读自磁盘的一条线路：合格的照收（只留契约里的键），其余 null */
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

/** 管理员直接定的那两种（中转站不走这里：连通了才存，见 relayTest） */
export interface CloudRouteSetArgs {
  computerId: string;
  route: { kind: "direct" | "tailscale"; address: string };
}

/**
 * 成功带回存下的线路与新的设置（本机记着的那份跟上）。
 * not-manager：我此刻不是这台的管理员；no-name：还没起名；offline：连不上；invalid：值不合格或助手回了意外的东西
 */
export type CloudRouteSetResult =
  | { ok: true; settings: CloudSettings; route: CloudRoute }
  | { ok: false; failure: "offline" | "no-name" | "not-manager" | "not-found" | "invalid"; detail: string };

export function isCloudRouteSetArgs(value: unknown): value is CloudRouteSetArgs {
  if (typeof value !== "object" || value === null) return false;
  const route: unknown = Reflect.get(value, "route");
  if (typeof route !== "object" || route === null) return false;
  const kind: unknown = Reflect.get(route, "kind");
  return isId(Reflect.get(value, "computerId")) && (kind === "direct" || kind === "tailscale") && isSshTarget(Reflect.get(route, "address"));
}

/**
 * 这台互联电脑的 sshd 收哪几种登录方式（一次不登录的 ssh 问出来的）：
 * - on：还收密码（password 或 keyboard-interactive 在里面）；off：只收别的（通常只有 publickey）；
 * - unknown：问不出来（连不上、对方没回那一句、竟然让进了），detail 是原话
 */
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
 * 从中转站连一次的结果：
 * - match：对面就是这台互联电脑（主机指纹在它自己的指纹里），线路已经存成中转站；
 * - password-on：这台互联电脑还收密码登录，不连中转站、不存（端口一开就对着整个互联网）；
 * - mismatch：连上了，对面的主机指纹不是这台的；refused / timeout / not-found：连接被拒、没有回应、名字解析不了；
 * - no-fingerprints：读不到这台互联电脑自己的指纹，没法比；failed：别的，detail 是原话；
 * - save-failed：对上了，但存线路失败了（连不上这台、我不是管理员……），detail 是原话
 */
export type CloudRelayTestResult =
  | { outcome: "match"; settings: CloudSettings; route: CloudRoute }
  | { outcome: "password-on" | "mismatch" | "refused" | "timeout" | "not-found" | "no-fingerprints" | "failed" | "save-failed"; detail: string };

/**
 * 中转站这一步还没连通时，本机记着的几格（人填的原样，不一定合格）。sshPort 是中转站自己的 ssh 端口，
 * 只用在常驻转发的命令里（空 = 22），不进存下的线路；旧的草稿没有这一项
 */
export interface CloudRelayDraft {
  host: string;
  port: string;
  account: string;
  sshPort?: string;
}

/** 互联电脑 id → 草稿 */
export type CloudRelayDrafts = Record<string, CloudRelayDraft>;

export interface CloudRelayDraftArgs {
  computerId: string;
  draft: CloudRelayDraft;
}

const RELAY_DRAFT_FIELD_MAX = 300;

export function isCloudRelayDraft(value: unknown): value is CloudRelayDraft {
  if (typeof value !== "object" || value === null) return false;
  const fieldOk = (field: unknown): boolean => typeof field === "string" && field.length <= RELAY_DRAFT_FIELD_MAX;
  const sshPort: unknown = Reflect.get(value, "sshPort");
  return ["host", "port", "account"].every((key) => fieldOk(Reflect.get(value, key))) && (sshPort === undefined || fieldOk(sshPort));
}

export function isCloudRelayDraftArgs(value: unknown): value is CloudRelayDraftArgs {
  if (typeof value !== "object" || value === null) return false;
  return isId(Reflect.get(value, "computerId")) && isCloudRelayDraft(Reflect.get(value, "draft"));
}
