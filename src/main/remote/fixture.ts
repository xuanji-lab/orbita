/**
 * 共享工作区的 fixture 数据源（原型阶段唯一的数据源）。
 *
 * 由环境变量 ORBITA_REMOTE_FIXTURE=<场景名> 打开：full（满载）/ typical（平常）/ empty（连上了没会话）/
 * none（开了这个功能、还没有任何共享工作区）/ offline（gpubox 连不上：侧栏照样列两小时前同步到的那份平常场景，
 * 一律不说在跑 / 在等，打开会话读不到、发话 / 停 / 留言 / 起名都回连不上）。**全部是合成数据**：不读真实会话、不连服务器、不碰密钥。时间都按「现在往前推」造，
 * 截图任何时候拍，行尾的「多久没动」都对得上场景。
 *
 * 量级照真实数字造（2026-12-05 服务器 gpubox：8 个目录、32 条 Claude Code 会话，最多的一个目录 16 条）：
 * 满载 = 三个共享工作区（名字是用户起的，按一起用它的人分）：「orbita」我 + 周航（labbox）、「生成模型」我 + Sam Lee
 * （gpubox；我 12 条、Sam Lee 18 条（4 在跑、2 停在等回复、1 出错）、未署名 6 条）、「游戏开发」我 + jordan（gpubox）。
 * 「等我」的（停在等回复、且是我开的）全场只有 1 条：生成模型里我自己的那条。
 * 只有开会话的人能接着聊（2026-12-19）：别人的、未署名的行打开都是只读的（输入框停用、说是谁的），我的照常能发能停。
 *
 * 身份（2026-12-18：每台互联电脑一份名册，名字自己起）：各台互联电脑的名册与「本机记着的我」放在模块里的
 * FIXTURE_IDENTITIES（设置页起名 / 改名 / 认领改它，侧栏快照与对话区的署名按它现查），于是不连服务器也看得到：
 * - gpubox：我叫 Alex Lin，名册里还有 Sam Lee、jordan。改名后侧栏「我」的悬停说明、对话区里别人眼中的我都换名字。
 * - labbox：本机还没在这台上起名（改版前加的互联电脑）。侧栏的「orbita」组只给起名入口；设置页预填别的互联电脑上
 *   的名字 Alex Lin——它已被占（名册里那条是我从另一台设备起的），提交被拒；在「这是我」里认领它，
 *   orbita 里那 4 条就归进「我」。
 * - render-box：全新的互联电脑，名册是空的：只有起名，没有「这是我」。
 *
 * 共享本地工作区（主人侧上传，2026-12-19；RemoteSetupFixture 的 link* 方法）：不传任何东西，只演状态。
 * - 共享到 gpubox 的「生成模型」：同步中约 1.2 秒 → 已同步。
 * - 共享到 fixture 里新建的共享工作区：同步中 → 已同步，但有 1 条会话被拒收（rejectedSessions，界面多一行说明）。
 * - 共享到 gpubox 的「游戏开发」：同步中 → 传不上去（连接断开），演 failing；此时停止共享 = 记着、等连上再删（pending-unlink）。
 * - 共享到 labbox 的「orbita」：本机还没在 labbox 上起名 → no-name（界面带去起名）。
 * - 在设置里移除了被共享到的那个共享工作区 → target-missing。
 *
 * 留言（2026-12-19，RemoteNotesFixture）：满载场景的「生成模型」里有 6 条——Sam Lee 写给我、关于他那条
 * 「确认最近邻用 DINOv2 还是像素空间」的（没看过）；我写给 Sam Lee、关于我自己那条「推第 3 节的泛化界」的；
 * jordan 写给所有人的（没看过）；Sam Lee 写给我、我已标完成的；一个已经从名册里移除的人写给所有人的（不署名）；
 * Sam Lee 写给 jordan 的（别人之间的）。发、标完成 / 重新打开、撤回都在内存里改，主进程的拒绝同真实一支；
 * offline 场景发留言回连不上（草稿留在输入框里）。
 *
 * 断开一段时间（2026-12-20）：ORBITA_REMOTE_FIXTURE_OFFLINE=<多久后断开，毫秒>[,<多久后连回来，毫秒>]（从应用启动算，
 * ipc.ts 读它调 setFixtureOfflineWindow）让任一场景的 gpubox 在这段时间里连不上：侧栏照样列断开那一刻的那份（同真实
 * 数据源的「上次同步」，source.ts 的 offlineWorkspace），读 / 发 / 停 / 留言 / 起名都回连不上；到点连回来，整份换回在线的。
 * 断开前打开过的会话在本机缓存里（fixture 自己的缓存目录），断开后再打开看到缓存与「连不上」那句；没打开过的看到「没在这台电脑上打开过」。
 */
import { createHash, randomBytes } from "node:crypto";
import type { ImageContent, TranscriptItem } from "@earendil-works/pi-protocol";
import type {
  CloudAddNamedArgs,
  CloudAddWorkspaceArgs,
  CloudAdoptArgs,
  CloudAuthorizeKeyArgs,
  CloudAuthorizeKeyResult,
  CloudComputer,
  CloudGenerateKeyResult,
  CloudHostFingerprints,
  CloudHostKeyRecorded,
  CloudHostKeyScan,
  CloudHostKeyTrustResult,
  CloudPublicKey,
  CloudLinkArgs,
  CloudLinkResult,
  CloudLinkView,
  CloudUnlinkArgs,
  CloudUnlinkResult,
  CloudComputerDraft,
  CloudComputerUpdate,
  CloudListDirsArgs,
  CloudListDirsResult,
  CloudLoginDir,
  CloudRetention,
  CloudNameResult,
  CloudMember,
  CloudPerson,
  CloudProbe,
  CloudProbeArgs,
  CloudRemoveWorkspaceArgs,
  CloudRemovePersonArgs,
  CloudRemovePersonResult,
  CloudOs,
  CloudRoster,
  CloudSetMarkArgs,
  CloudSetMarkResult,
  CloudSetNameArgs,
  CloudSettings,
  CloudWorkspaceResult,
  CloudAuthMethods,
  CloudRelay,
  CloudRelayDraft,
  CloudRelayDrafts,
  CloudRelayTestResult,
  CloudRoute,
  CloudRouteSetResult,
} from "../../shared/remote-setup.ts";
import { parseSshAddress, personNameKey, sameSshAddress } from "../../shared/remote-setup.ts";
import {
  commentBlockOf,
  noteActionAllowed,
  type NoteAnchor,
  type RemoteNote,
  type RemoteNotePostArgs,
  type RemoteNotePostResult,
  type RemoteNoteUpdateArgs,
  type RemoteNoteUpdateResult,
  type RemoteNotesSeenArgs,
  type RemoteWorkspaceNotes,
} from "../../shared/remote-notes.ts";
import { NO_NOTES } from "./notes.ts";
import { deflateSync } from "node:zlib";
import { isPersonPictureBytes, type PersonPictureResult, type PersonPictures } from "../../shared/remote-pictures.ts";
import { UNASSIGNED_PROVIDER_ID } from "../../shared/session.ts";
import { mismatchDetail, notFoundAfterWrite, sshFingerprint } from "./host-key.ts";
import { cloudUnreachableOf, isConnectTimeout, patientExecutor, type SshExecResult } from "./ssh-exec.ts";
import type { TurnOutcome } from "./turns.ts";
import { offlineWorkspace } from "./source.ts";
import type {
  RemoteAuthor,
  RemoteOmitted,
  RemoteOtherSession,
  RemoteReadFailure,
  RemoteReadResult,
  RemoteRecord,
  RemoteSendArgs,
  RemoteSendResult,
  RemoteSessionRef,
  RemoteSessionState,
  RemoteSessionSummary,
  RemoteSnapshot,
  RemoteStopArgs,
  RemoteStopResult,
  RemoteTurn,
  RemoteUserAuthor,
  RemoteWorkspace,
} from "../../shared/remote-sessions.ts";

/** 由一个稳定的字符串造一个 UUID 形状的 id（fixture 里的会话 id 要过契约的 UUID 校验，且每次启动一样） */
function fixtureUuid(seed: string): string {
  const hex = createHash("sha1").update(`orbita-remote-fixture:${seed}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export const REMOTE_FIXTURE_SCENES = ["full", "typical", "empty", "none", "offline"] as const;
export type RemoteFixtureScene = (typeof REMOTE_FIXTURE_SCENES)[number];

export function isRemoteFixtureScene(value: string): value is RemoteFixtureScene {
  return (REMOTE_FIXTURE_SCENES as readonly string[]).includes(value);
}

const HOST = "gpubox";
/** 合成的身份 id（32 位十六进制，过契约的 isPersonId；每次启动一样） */
function fixturePersonId(seed: string): string {
  return createHash("sha1").update(`orbita-remote-fixture-person:${seed}`).digest("hex").slice(0, 32);
}
// 身份 id 是名册里的随机串；名字是这里的初始值，界面上显示的以 FIXTURE_IDENTITIES 的名册为准（改名即变）。
// 「我」在各台互联电脑上的那一条共用同一个合成 id——真实世界里各台的 id 互不相干，fixture 里没必要分开
const ME: RemoteAuthor = { id: fixturePersonId("me"), name: "Alex Lin" };
const SAM: RemoteAuthor = { id: fixturePersonId("sam"), name: "Sam Lee" };
const ZHOU: RemoteAuthor = { id: fixturePersonId("zhou"), name: "周航" };
const JORDAN: RemoteAuthor = { id: fixturePersonId("jordan"), name: "jordan" };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 一条会话的造法：标题、状态、多久之前动的 */
interface Row {
  title: string;
  state?: RemoteSessionState;
  ago: number;
  /** 开它的人的 Orbita 智能体交给互联电脑的（交接）：列表标「智能体交来的」 */
  byAgent?: true;
}

function rows(host: string, dir: string, author: RemoteAuthor | null, list: readonly Row[], now: number, prefix: string): RemoteSessionSummary[] {
  return list.map((row, index) => ({
    host,
    dir,
    id: fixtureUuid(`${prefix}-${String(index + 1).padStart(2, "0")}`),
    title: row.title,
    author,
    state: row.state ?? "idle",
    lastActiveAt: now - row.ago,
    ...(row.byAgent === true ? { byAgent: true as const } : {}),
  }));
}

const GENERATIVE = "/home/shared/generative-models";
const ORBITA = "/home/shared/orbita";
const GAME = "/home/shared/game-dev";
/** 「orbita」和周航共用的是另一台互联电脑 */
const HOST_ORBITA = "labbox";

/** 满载那组（放在「生成模型」里）：「我」的 12 条 */
const DDPM_ME: readonly Row[] = [
  { title: "推第 3 节的泛化界：把 score matching 误差拆成两项", state: "waiting", ago: 4 * MIN },
  { title: "跑 CIFAR-10 记忆化实验，n=500 到 50k 五档", state: "running", ago: 1 * MIN },
  { title: "核对 Kadkhodaie 2024 的几何自适应论证", state: "running", ago: 6 * MIN },
  { title: "整理附录 B 的引理编号", ago: 52 * MIN, byAgent: true },
  { title: "画训练集大小与 FID 的关系图", ago: 3 * HOUR },
  { title: "写 related work 的扩散模型记忆化一段", ago: 5 * HOUR },
  { title: "排查 sampler 步长导致的 NaN", ago: 20 * HOUR },
  { title: "把 Lemma 4 的常数写清楚", ago: 1 * DAY + 2 * HOUR },
  { title: "复现 Yoon 2023 的 memorization 指标", ago: 2 * DAY },
  { title: "配 gpubox 的 conda 环境", ago: 3 * DAY },
  { title: "读 Song 2021 的 SDE 推导", ago: 5 * DAY },
  { title: "初始化项目结构", ago: 9 * DAY },
];

/** Sam Lee 的 18 条：4 在跑、2 等回复、1 出错 */
const DDPM_SAM: readonly Row[] = [
  { title: "Ablation: remove time embedding, rerun 3 seeds", state: "running", ago: 1 * MIN },
  { title: "把 U-Net 换成 DiT-S，对比泛化差距", state: "running", ago: 2 * MIN },
  { title: "Sweep learning rate for the 50k split", state: "running", ago: 3 * MIN },
  { title: "生成 1 万张样本算最近邻距离", state: "running", ago: 8 * MIN, byAgent: true },
  { title: "Draft section 5 experiments text", state: "waiting", ago: 12 * MIN },
  // Sam Lee 开的会话停在等回复：等的是 Sam Lee（只有他能接着聊），不亮橙
  { title: "确认最近邻用 DINOv2 还是像素空间", state: "waiting", ago: 35 * MIN },
  { title: "Fix OOM in eval loop on 4090", state: "failed", ago: 18 * MIN },
  { title: "合并两份实验日志的表头", ago: 1 * HOUR },
  { title: "Check seeds are logged per run", ago: 2 * HOUR },
  { title: "Plot memorization ratio vs dataset size", ago: 4 * HOUR },
  { title: "把 wandb 项目改成共享", ago: 6 * HOUR },
  { title: "Write data loader for CelebA 64", ago: 22 * HOUR },
  { title: "Profile training step time", ago: 1 * DAY + 3 * HOUR },
  { title: "整理 checkpoints 目录", ago: 2 * DAY },
  { title: "Reproduce baseline numbers from paper", ago: 3 * DAY },
  { title: "Set up tmux layout on gpubox", ago: 4 * DAY },
  { title: "Literature: diffusion generalization 2025", ago: 6 * DAY },
  { title: "Install flash-attn", ago: 8 * DAY },
];

/** 未署名的 6 条（经 Orca 或命令行开的） */
const DDPM_UNSIGNED: readonly Row[] = [
  { title: "claude -p 'summarize logs/run_0412'", state: "running", ago: 5 * MIN },
  { title: "检查 GPU 占用", ago: 40 * MIN },
  { title: "Resume: fix flaky test", ago: 7 * HOUR },
  { title: "批量重命名 figures", ago: 1 * DAY },
  { title: "Untitled", ago: 2 * DAY },
  { title: "看一下 disk usage", ago: 5 * DAY },
];

/** 「orbita」（labbox）：我 4 条、周航 6 条（1 在跑、1 停在等他自己回复） */
const ORBITA_ME: readonly Row[] = [
  { title: "共享工作区侧栏原型：按人分组", state: "running", ago: 2 * MIN },
  { title: "审 #603 应用图标缓存", ago: 2 * HOUR },
  { title: "整理 12 月验收清单", ago: 1 * DAY },
  { title: "复现 Windows 上的字体回退", ago: 4 * DAY },
];
const ORBITA_ZHOU: readonly Row[] = [
  { title: "Windows 验收：16 个面回归", state: "running", ago: 3 * MIN },
  { title: "acc.mjs 截图对比阈值要不要放宽", state: "waiting", ago: 20 * MIN },
  { title: "修 NSIS 卸载残留", ago: 3 * HOUR },
  { title: "终端面板在 PowerShell 下的编码", ago: 1 * DAY },
  { title: "合并 main 冲突", ago: 2 * DAY },
  { title: "排查 node-pty 在 ARM 上编译失败", ago: 6 * DAY },
];
/** 「游戏开发」（gpubox）：我 2 条、jordan 5 条（2 在跑）、未署名 1 条 */
const GAME_ME: readonly Row[] = [
  { title: "关卡生成的种子怎么存", ago: 5 * HOUR },
  { title: "读一遍 jordan 的战斗系统设计", ago: 3 * DAY },
];
const GAME_JORDAN: readonly Row[] = [
  { title: "Godot 导出 Web 版本", state: "running", ago: 1 * MIN },
  { title: "敌人 AI 的寻路换成 A*", state: "running", ago: 9 * MIN },
  { title: "Tune jump arc and coyote time", ago: 1 * HOUR },
  { title: "做 3 个测试关卡", ago: 1 * DAY },
  { title: "Set up asset pipeline", ago: 5 * DAY },
];
const GAME_UNSIGNED: readonly Row[] = [{ title: "看一下 GPU 温度", ago: 2 * DAY }];

/**
 * 镜像会话（某人本机的会话经互联电脑同步来的只读副本，契约 RemoteSessionSummary.origin）：一行的造法。
 * link = 主人那台电脑上的哪条共享关联（同一台电脑同一个 linkId）；online = 主人的 Orbita 此刻在线；
 * synced = 多久前同步到的；readable = false 演「更新的版本写的，这个版本看不了」；archived = 主人在本机归档了
 * （侧栏收进那个人小组末尾的「已归档 · N」）
 */
interface MirrorRow extends Row {
  link: string;
  online: boolean;
  synced: number;
  readable?: boolean;
  archived?: true;
}

/** Sam Lee 的笔记本共享到「生成模型」的本地会话：一条在跑（内容见 initialMirrorChat）、一条打开后停止共享、一条格式认不得 */
const MIRROR_SAM: readonly MirrorRow[] = [
  { title: "把采样器换成 DPM-Solver++，对比 20 步与 50 步", state: "running", ago: 1 * MIN, link: "sam-laptop", online: true, synced: 6_000 },
  { title: "试一下 EMA 衰减 0.9999", ago: 25 * MIN, link: "sam-laptop", online: true, synced: 6_000 },
  { title: "Port evaluation to JAX", ago: 2 * HOUR, link: "sam-laptop", online: true, synced: 6_000, readable: false },
  // 归档了的：照样能读，收进「已归档 · 2」
  { title: "数据集去重脚本", ago: 40 * DAY, link: "sam-laptop", online: true, synced: 6_000, archived: true },
  { title: "Baseline FID numbers", ago: 52 * DAY, link: "sam-laptop", online: true, synced: 6_000, archived: true },
];
/** 我另一台电脑共享上来的：落在「我」下面，标「在我的另一台电脑上」 */
const MIRROR_ME: readonly MirrorRow[] = [{ title: "第 3 节引理的 LaTeX 排版", ago: 3 * HOUR, link: "me-desktop", online: true, synced: 9_000 }];
/** jordan 的电脑关着：最后同步在 3 小时前，那条当时在跑，现在不说在跑 */
const MIRROR_JORDAN: readonly MirrorRow[] = [
  { title: "关卡编辑器的撤销栈", state: "running", ago: 3 * HOUR, link: "jordan-pc", online: false, synced: 3 * HOUR },
  // 主人不在线时归档的那条同样写「多久前同步」
  { title: "碰撞层的分组", ago: 35 * DAY, link: "jordan-pc", online: false, synced: 3 * HOUR, archived: true },
];

/** fixture 里的共享关联 id（lk- + 16 位十六进制，同上传端生成的形状） */
function fixtureLinkId(seed: string): string {
  return `lk-${createHash("sha1").update(`orbita-remote-fixture-link:${seed}`).digest("hex").slice(0, 16)}`;
}

/** 打开之后停止共享的那条（「试一下 EMA 衰减」）：有人看着几秒后进这里，快照里从此没有它 */
const FIXTURE_UNSHARED = new Set<string>();

function mirrorRows(host: string, dir: string, author: RemoteAuthor, list: readonly MirrorRow[], now: number, prefix: string): RemoteSessionSummary[] {
  return list
    .map((row, index) => ({
      host,
      dir,
      id: fixtureUuid(`${prefix}-${String(index + 1).padStart(2, "0")}`),
      title: row.title,
      author,
      // 主人不在线：不说在跑（契约：只有主人在线且那条在跑才是 running）
      state: row.online && row.state === "running" ? ("running" as const) : ("idle" as const),
      lastActiveAt: now - row.ago,
      origin: {
        kind: "mirror" as const,
        linkId: fixtureLinkId(row.link),
        syncedAt: now - row.synced,
        ownerOnline: row.online,
        readable: row.readable ?? true,
        ...(row.archived === true ? { archived: true as const } : {}),
      },
    }))
    .filter((summary) => !FIXTURE_UNSHARED.has(summary.id));
}

/** 名单里的工作区 id（ws- + 12 位十六进制，同助手登记时的形状）：由互联电脑与目录定，每次启动一样 */
function fixtureWorkspaceId(host: string, dir: string): string {
  return `ws-${createHash("sha1").update(`orbita-remote-fixture-ws:${host}:${dir}`).digest("hex").slice(0, 12)}`;
}

function workspace(name: string, dir: string, sessions: RemoteSessionSummary[], now: number, host: string = HOST): RemoteWorkspace {
  return {
    id: fixtureWorkspaceId(host, dir),
    host,
    dir,
    name,
    me: ME.id,
    connection: { status: "online", syncedAt: now - 8_000 },
    sessions,
    // 留言在 remoteFixture 里按当下的名册与内存里的留言现拼（notesOf）
    notes: NO_NOTES,
  };
}

// ———————————————————— 身份：各台互联电脑的名册 + 本机记着的我 ————————————————————

interface FixtureIdentity {
  /** 本机记着的「我在这台上是谁」（remote.json 里那份）；null = 还没起名 */
  local: CloudPerson | null;
  /** 互联电脑上的名册：id → 名字（连不上的互联电脑也留着，只是探测时拿不到） */
  people: Map<string, string>;
  /** 名册上的两个标记（2026-12-24）：管理员（第一个起名的人自动是）、可以邀请 */
  managers: Set<string>;
  invite: Set<string>;
  /** 名册里为谁记着公钥（移除时据此说删没删钥匙） */
  keyed: Set<string>;
  /** 被移除的人：id → 名字（他们过去的会话与留言照样署名，同助手的 removed.json） */
  former: Map<string, string>;
}

/** 一份名册：people 按起名先后；managers、invite、keyed 是带这几样的人 */
function fixtureIdentity(
  local: CloudPerson | null,
  people: RemoteAuthor[],
  marks: { managers: RemoteAuthor[]; invite?: RemoteAuthor[]; keyed?: RemoteAuthor[] },
): FixtureIdentity {
  const ids = (list: RemoteAuthor[] | undefined): Set<string> => new Set((list ?? []).map((p) => p.id));
  return {
    local,
    people: new Map(people.map((p) => [p.id, p.name])),
    managers: ids(marks.managers),
    invite: ids(marks.invite),
    keyed: ids(marks.keyed),
    former: new Map(),
  };
}

/** 互联电脑名 → 身份状态（设置页的起名 / 改名 / 认领写它；快照与对话区的署名读它） */
const FIXTURE_IDENTITIES = new Map<string, FixtureIdentity>();

function identityOf(host: string): FixtureIdentity {
  let found = FIXTURE_IDENTITIES.get(host);
  if (found === undefined) {
    const me: CloudPerson = { id: ME.id, name: ME.name };
    found =
      host === HOST
        ? // 我是管理员，另有两位成员：Sam Lee 可以邀请、名册里记着他的公钥；jordan 改版前就起了名，没记过公钥
          //（移除两人时的确认话不一样）
          fixtureIdentity(me, [ME, SAM, JORDAN], { managers: [ME], invite: [SAM], keyed: [ME, SAM] })
        : host === HOST_ORBITA
          ? // 改版前加的互联电脑：本机还没在这台上起名；名册里的 Alex Lin 是我从另一台设备起的，管理员是周航
            fixtureIdentity(null, [ZHOU, ME], { managers: [ZHOU] })
          : host === "mac-mini"
            ? // 我是成员（不能邀请）、周航是管理员；这台的 Claude Code 登录过期了：成员只看到该告诉谁
              fixtureIdentity(me, [ZHOU, ME], { managers: [ZHOU] })
            : host === "gpu-lab"
              ? // 连不上：卡上列上次看到的名单（Sam Lee 是管理员）
                fixtureIdentity(me, [SAM, ME], { managers: [SAM] })
              : host === "studio"
                ? // 我是成员、可以邀请：列表行上照样有「邀请同事」；Sam Lee 是管理员，一切正常
                  fixtureIdentity(me, [SAM, ME, JORDAN], { managers: [SAM], invite: [ME] })
                : host === "lab-pc"
                  ? // 我是管理员，地址是内网的 192.168.x，还没定线路
                    fixtureIdentity(me, [ME, SAM], { managers: [ME] })
                  : host === "nuc"
                    ? // 我是成员、可以邀请，地址是 .lan，管理员 Sam Lee 还没定线路
                      fixtureIdentity(me, [SAM, ME], { managers: [SAM], invite: [ME] })
                    : // render-box、nas、新加的：全新的互联电脑，名册是空的
                      fixtureIdentity(null, [], { managers: [] });
    FIXTURE_IDENTITIES.set(host, found);
  }
  return found;
}

/** 名册里的一个人（按 id 现查名字，连同被移除的人）；都不在 = 不署名（与互联电脑上的助手同一口径） */
function resolveAuthor(host: string, author: RemoteAuthor | null): RemoteAuthor | null {
  if (author === null) return null;
  const identity = identityOf(host);
  const name = identity.people.get(author.id) ?? identity.former.get(author.id);
  return name === undefined ? null : { id: author.id, name };
}

/** 本机在这台上的身份 id，且它在名册里（与 source.ts 的口径一致：名册里没有 = 没起名） */
function meOn(host: string): string | null {
  const identity = identityOf(host);
  return identity.local !== null && identity.people.has(identity.local.id) ? identity.local.id : null;
}


function peopleOf(host: string): CloudPerson[] {
  return [...identityOf(host).people.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => personNameKey(a.name).localeCompare(personNameKey(b.name)));
}

/** 名册连同标记（探测与设置页用，同助手的 members_of） */
function membersOf(host: string): CloudMember[] {
  const identity = identityOf(host);
  return peopleOf(host).map((p) => ({ ...p, manager: identity.managers.has(p.id), mayInvite: identity.invite.has(p.id), hasKey: identity.keyed.has(p.id) }));
}

/**
 * 每台合成互联电脑跑的系统（只是数据，没有行为差别）：多数 Linux（没列的、添加时测试连接的草稿都算 Linux），
 * mac-mini 是 macOS，render-box 看不出；nas 没有 python3，探测里恒为 unknown
 */
const FIXTURE_OS: Readonly<Record<string, CloudOs>> = {
  "mac-mini": "macos",
  "render-box": "unknown",
};

function osOf(host: string): CloudOs {
  return FIXTURE_OS[host] ?? "linux";
}

/** 本机记着的名册（设置页连不上时列它）：名册空着 = 本机还没读到过 */
function rosterOf(host: string): CloudRoster | null {
  const identity = identityOf(host);
  if (identity.people.size === 0) return null;
  return { people: membersOf(host), seenAt: Date.now() - 2 * 60 * 60 * 1000, os: osOf(host), route: FIXTURE_ROUTES.get(host) ?? null };
}

/**
 * 各台定下的线路（互联电脑上的 route.json）：studio 走 Tailscale、mac-mini 走中转站、gpu-lab（连不上）上次看到的是直接连；
 * gpubox、lab-pc、nuc 还没定。设置页定线路改它
 */
const FIXTURE_ROUTES = new Map<string, CloudRoute>([
  ["studio", { kind: "tailscale", address: "dev@studio.example.ts.net" }],
  ["mac-mini", { kind: "relay", address: "alex@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } }],
  ["gpu-lab", { kind: "direct", address: "dev@gpu-lab" }],
]);

/** 按场景造一份快照；now 由调用方给（测试可控） */
export function remoteFixture(scene: RemoteFixtureScene, now: number): RemoteSnapshot {
  // 快照也带 fixture 标记：对话区在还没读过记录时（新开）靠它标「合成数据」。
  // 新建 / 移除共享工作区（RemoteSetupFixture）改的是模块里的名单增减，这里合进去
  // 署名与「我」按各台互联电脑的名册现查（FIXTURE_IDENTITIES）：设置页里改名 / 认领之后，下一份快照就变
  // gpubox 连不上时（offline 场景 / 断开的那段时间）：它的工作区是断开那一刻同步到的那份（会话的时刻停在那时），
  // 再经 offlineWorkspace 标连不上、不说在跑 / 在等——同真实数据源
  const since = fixtureOfflineSince(scene, now);
  const base = remoteFixtureBase(scene, now);
  const frozen = since === null ? null : remoteFixtureBase(scene, since);
  const workspaces = [
    ...base.workspaces
      .map((w) => (w.host === HOST ? (frozen?.workspaces.find((old) => old.dir === w.dir) ?? w) : w))
      .filter((w) => !FIXTURE_REMOVED.has(`${w.host}\u0000${w.dir}`)),
    ...FIXTURE_ADDED.map((w) => ({ ...w, connection: { status: "online" as const, syncedAt: (w.host === HOST ? since : null) ?? now - 2_000 } })),
  ].map((w) => {
    const filled: RemoteWorkspace = {
      ...w,
      me: meOn(w.host),
      sessions: w.sessions.map((s) => ({ ...s, author: resolveAuthor(w.host, s.author) })),
      notes: notesOf(scene, w.host, w.dir, now),
    };
    return since !== null && w.host === HOST ? offlineWorkspace(filled, now, "timeout") : filled;
  });
  return { ...base, workspaces, fixture: true };
}

/** ORBITA_REMOTE_FIXTURE_OFFLINE 给的那段时间（绝对时刻；until = null 一直连不上）；没给 = null */
let FIXTURE_OFFLINE_WINDOW: { from: number; until: number | null } | null = null;
/** offline 场景：「两小时前最后一次同步上」的那一刻（第一次拼快照时定下，之后不动——「上次同步于」跟着变旧） */
let FIXTURE_OFFLINE_SCENE_SINCE: number | null = null;

/** ipc.ts 按 ORBITA_REMOTE_FIXTURE_OFFLINE 设（测试也用）；null = 不断开 */
export function setFixtureOfflineWindow(window: { from: number; until: number | null } | null): void {
  FIXTURE_OFFLINE_WINDOW = window;
}

/**
 * ORBITA_REMOTE_FIXTURE_OFFLINE 的值 → 断开的那段时间（绝对时刻）。「<断开>」或「<断开>,<连回来>」，毫秒、从 now 算；
 * 连回来不晚于断开、或写得不对 → null（不断开，打一行警告）
 */
export function fixtureOfflineWindowFromEnv(raw: string | undefined, now: number): { from: number; until: number | null } | null {
  if (raw === undefined || raw.trim() === "") return null;
  const parts = raw.split(",").map((part) => part.trim());
  const numbers = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  const [after, back] = numbers;
  if (parts.length > 2 || after === undefined || Number.isNaN(after) || (back !== undefined && (Number.isNaN(back) || back <= after))) {
    console.warn(`[remote] ORBITA_REMOTE_FIXTURE_OFFLINE=${raw} 看不懂（要「<断开毫秒>」或「<断开毫秒>,<连回来毫秒>」），不断开`);
    return null;
  }
  return { from: now + after, until: back === undefined ? null : now + back };
}

/** gpubox 此刻连不上的话，最后一次同步上的时刻；连得上回 null */
function fixtureOfflineSince(scene: RemoteFixtureScene, now: number): number | null {
  if (scene === "offline") {
    FIXTURE_OFFLINE_SCENE_SINCE ??= now - 2 * HOUR;
    return FIXTURE_OFFLINE_SCENE_SINCE;
  }
  const window = FIXTURE_OFFLINE_WINDOW;
  if (window === null || now < window.from || (window.until !== null && now >= window.until)) return null;
  return window.from;
}

/** 这台互联电脑此刻在 fixture 里连不上吗（只有 gpubox 会断） */
export function fixtureHostOffline(scene: RemoteFixtureScene, host: string, now: number): boolean {
  return host === HOST && fixtureOfflineSince(scene, now) !== null;
}

/** fixture 里「连不上」的那句技术细节（同 ssh 超时） */
const FIXTURE_TIMEOUT = "ssh: connect to host gpubox port 22: Operation timed out";

// ———————————————————— 留言：内存里的一份 ————————————————————

/** 已经从 gpubox 名册里移除的人：他的留言还在，界面上不署名 */
const REMOVED = fixturePersonId("removed");

interface FixtureNote {
  id: string;
  host: string;
  dir: string;
  from: string;
  to: string;
  text: string;
  at: number;
  about: string | null;
  state: "open" | "done";
  doneBy: string | null;
  doneAt: number | null;
  anchor?: NoteAnchor;
}

function fixtureNoteId(seed: string): string {
  return createHash("sha1").update(`orbita-remote-fixture-note:${seed}`).digest("hex").slice(0, 16);
}

/** 每个场景第一次拼快照时造一份（时刻按那一刻往前推）；之后发 / 改都改它 */
const FIXTURE_NOTES = new Map<RemoteFixtureScene, FixtureNote[]>();
/** 看过的留言 id（fixture 只有一个「我」，不分互联电脑） */
const FIXTURE_NOTES_SEEN = new Set<string>();

function fixtureNotes(scene: RemoteFixtureScene, now: number): FixtureNote[] {
  const existing = FIXTURE_NOTES.get(scene);
  if (existing !== undefined) return existing;
  if (scene !== "full") {
    FIXTURE_NOTES.set(scene, []);
    return fixtureNotes(scene, now);
  }
  const note = (seed: string, from: string, to: string, text: string, ago: number, about: string | null): FixtureNote => ({
    id: fixtureNoteId(seed),
    host: HOST,
    dir: GENERATIVE,
    from,
    to,
    text,
    at: now - ago,
    about,
    state: "open",
    doneBy: null,
    doneAt: null,
  });
  const nearest = fixtureUuid("generative-sam-06");
  const mineBound = fixtureUuid("generative-me-01");
  const notes: FixtureNote[] = [
    note(
      "sam-to-me",
      SAM.id,
      ME.id,
      "我卡在最近邻用 DINOv2 特征还是像素空间，记录里两种都跑了一遍。\n你看一眼，周四组会前给个意见？",
      25 * MIN,
      fixtureUuid("generative-sam-06"),
    ),
    note(
      "me-to-sam",
      ME.id,
      SAM.id,
      "消融我来跑（去掉 time embedding 那组，3 个种子），第 5 节实验的文字你来写。\n这条里第二项的常数也请帮忙核一下。",
      2 * HOUR,
      fixtureUuid("generative-me-01"),
    ),
    note("jordan-to-all", JORDAN.id, "everyone", "gpubox 周六 9:00 到 11:00 重启升级驱动，长跑的实验请先存 checkpoint。", 50 * MIN, null),
    { ...note("sam-lr-done", SAM.id, ME.id, "50k 那档的学习率扫完了，结果在 runs/lr-sweep，最好的是 2e-4。", 1 * DAY, null), state: "done" as const, doneBy: ME.id, doneAt: now - 20 * HOUR },
    note("removed-to-all", REMOVED, "everyone", "数据集镜像放在 /data/cifar10-mirror，别再从网上下了。", 3 * DAY, null),
    note("sam-to-jordan", SAM.id, JORDAN.id, "jordan，4090 那张卡晚上空出来的话借我跑一晚 eval。", 5 * HOUR, null),
    {
      ...note("me-comment-threshold", ME.id, SAM.id, "1% 分位这个阈值在 n=1k 时偏松，能不能顺便报一下 0.5% 分位的结果？", 40 * MIN, nearest),
      anchor: { turn: 3, role: "assistant", text: "建议用训练集内部最近邻距离的 1% 分位作阈值", before: "", after: "，这样不依赖生成样本。" },
    },
    {
      ...note("me-comment-dinov2", ME.id, SAM.id, "这句可以直接放进正文的方法一节。", 3 * HOUR, nearest),
      anchor: { turn: 1, role: "assistant", text: "DINOv2 特征对语义近似更稳", before: "两种都可以算。", after: "，像素空间 L2 更容易解释。" },
      state: "done" as const,
      doneBy: SAM.id,
      doneAt: now - 2 * HOUR,
    },
    {
      ...note("me-comment-gone", ME.id, SAM.id, "像素空间那组的 FID 对照放附录 C 还是 D？", 4 * HOUR, nearest),
      anchor: { turn: 2, role: "assistant", text: "像素空间的 FID 对照放在附录 C 的第二张表里", before: "", after: "" },
    },
    {
      ...note("sam-comment-bound", SAM.id, ME.id, "这里说「一致」有点强：n=5k 那档实测比例比界还低一半，正文里最好写成「不矛盾」。", 15 * MIN, mineBound),
      anchor: { turn: 37, role: "assistant", text: "和实验里 mem_ratio 的走势一致", before: "下降，", after: "。\n\n改动如下：" },
    },
  ];
  // 早就看过的两条：我自己写的不算，已完成的与被移除的人那条打开过
  FIXTURE_NOTES_SEEN.add(fixtureNoteId("sam-lr-done"));
  FIXTURE_NOTES_SEEN.add(fixtureNoteId("removed-to-all"));
  FIXTURE_NOTES.set(scene, notes);
  return notes;
}

/** 一个共享工作区的留言：名字按这台互联电脑当下的名册现查（改名即变、不在名册里的不署名） */
function notesOf(scene: RemoteFixtureScene, host: string, dir: string, now: number): RemoteWorkspaceNotes {
  const identity = identityOf(host);
  const person = (id: string): { id: string; name: string | null } => ({ id, name: identity.people.get(id) ?? identity.former.get(id) ?? null });
  const items: RemoteNote[] = fixtureNotes(scene, now)
    .filter((note) => note.host === host && note.dir === dir)
    .sort((a, b) => b.at - a.at)
    .map((note) => ({
      id: note.id,
      from: person(note.from),
      to: note.to === "everyone" ? "everyone" : person(note.to),
      text: note.text,
      at: note.at,
      about: note.about,
      state: note.state,
      doneBy: note.doneBy === null ? null : person(note.doneBy),
      doneAt: note.doneAt,
      seen: FIXTURE_NOTES_SEEN.has(note.id),
      ...(note.anchor === undefined ? {} : { anchor: note.anchor }),
    }));
  return { items, truncated: false, people: peopleOf(host) };
}

/**
 * 留言的 fixture：发、标完成 / 重新打开、撤回、标看过，都改内存里那一份并推一份新快照。
 * 拒绝同真实一支的主进程（RemoteNotesService）：连不上、没起名、收件人不在名册、about 不是这个工作区的会话、越权
 */
export class RemoteNotesFixture {
  private readonly scene: RemoteFixtureScene;
  private readonly onSnapshot: (snapshot: RemoteSnapshot) => void;

  constructor(scene: RemoteFixtureScene, onSnapshot: (snapshot: RemoteSnapshot) => void) {
    this.scene = scene;
    this.onSnapshot = onSnapshot;
  }

  private workspace(host: string, workspaceId: string): RemoteWorkspace | undefined {
    return remoteFixture(this.scene, Date.now()).workspaces.find((w) => w.host === host && w.id === workspaceId);
  }

  private push(): void {
    this.onSnapshot(remoteFixture(this.scene, Date.now()));
  }

  post(args: RemoteNotePostArgs): RemoteNotePostResult {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "unknown-workspace", detail: `${args.workspaceId} (fixture)` };
    // 互联电脑连不上（offline 场景 / 断开的那段时间）：发 / 改都回连不上（同读记录）
    if (workspace.connection.status === "offline") return { ok: false, failure: "offline", detail: "ssh transport failed (timeout): fixture" };
    const me = workspace.me;
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${args.host} yet` };
    if (args.to === me) return { ok: false, failure: "invalid", detail: "a note cannot be addressed to its author" };
    if (args.to !== "everyone" && !workspace.notes.people.some((p) => p.id === args.to)) {
      return { ok: false, failure: "unknown-recipient", detail: "no such person on this linked computer" };
    }
    const about = args.about === null ? undefined : workspace.sessions.find((s) => s.id === args.about);
    if (about === undefined && args.about !== null) {
      return { ok: false, failure: "invalid", detail: "about must be a session in this shared workspace" };
    }
    if (args.anchor !== undefined) {
      const blocked = about === undefined ? "unsigned" : commentBlockOf(workspace, about);
      if (blocked !== null || about?.author?.id !== args.to) {
        return { ok: false, failure: "unaddressable", detail: `cannot comment on this session (${blocked ?? "not the owner"})` };
      }
    }
    fixtureNotes(this.scene, Date.now()).push({
      id: randomBytes(8).toString("hex"),
      host: workspace.host,
      dir: workspace.dir,
      from: me,
      to: args.to,
      text: args.text.trim(),
      at: Date.now(),
      about: args.about,
      state: "open",
      doneBy: null,
      doneAt: null,
      ...(args.anchor === undefined ? {} : { anchor: args.anchor }),
    });
    this.push();
    return { ok: true };
  }

  update(args: RemoteNoteUpdateArgs): RemoteNoteUpdateResult {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "not-found", detail: `${args.workspaceId} (fixture)` };
    // 互联电脑连不上（offline 场景 / 断开的那段时间）：发 / 改都回连不上（同读记录）
    if (workspace.connection.status === "offline") return { ok: false, failure: "offline", detail: "ssh transport failed (timeout): fixture" };
    const me = workspace.me;
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${args.host} yet` };
    const note = workspace.notes.items.find((n) => n.id === args.noteId);
    const notes = fixtureNotes(this.scene, Date.now());
    const index = notes.findIndex((n) => n.id === args.noteId);
    if (note === undefined || index < 0) return { ok: false, failure: "not-found", detail: "no such note in this shared workspace" };
    if (!noteActionAllowed(note, me, args.action)) return { ok: false, failure: "not-allowed", detail: `not allowed to ${args.action} this note` };
    if (args.action === "retract") notes.splice(index, 1);
    else {
      const done = args.action === "done";
      notes[index] = { ...notes[index]!, state: done ? "done" : "open", doneBy: done ? me : null, doneAt: done ? Date.now() : null };
    }
    this.push();
    return { ok: true };
  }

  markSeen(args: RemoteNotesSeenArgs): void {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return;
    const known = new Set(workspace.notes.items.map((n) => n.id));
    const fresh = args.noteIds.filter((id) => known.has(id) && !FIXTURE_NOTES_SEEN.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) FIXTURE_NOTES_SEEN.add(id);
    this.push();
  }
}

/** fixture 下新建的共享工作区（RemoteSetupFixture.addWorkspace 写入） */
const FIXTURE_ADDED: RemoteWorkspace[] = [];
/** fixture 下移除的共享工作区（host + NUL + dir） */
const FIXTURE_REMOVED = new Set<string>();

function remoteFixtureBase(scene: RemoteFixtureScene, now: number): RemoteSnapshot {
  if (scene === "full") {
    return {
      workspaces: [
        workspace(
          "orbita",
          ORBITA,
          [
            ...rows(HOST_ORBITA, ORBITA, ME, ORBITA_ME, now, "orbita-me"),
            ...rows(HOST_ORBITA, ORBITA, ZHOU, ORBITA_ZHOU, now, "orbita-zhou"),
          ],
          now,
          HOST_ORBITA,
        ),
        // 「生成模型」沿用原来那组满载数据（我 12 / Sam Lee 18 / 未署名 6）
        workspace(
          "生成模型",
          GENERATIVE,
          [
            ...rows(HOST, GENERATIVE, ME, DDPM_ME, now, "generative-me"),
            ...rows(HOST, GENERATIVE, SAM, DDPM_SAM, now, "generative-sam"),
            ...rows(HOST, GENERATIVE, null, DDPM_UNSIGNED, now, "generative-anon"),
            ...mirrorRows(HOST, GENERATIVE, SAM, MIRROR_SAM, now, "mirror-sam"),
            ...mirrorRows(HOST, GENERATIVE, ME, MIRROR_ME, now, "mirror-me"),
          ],
          now,
        ),
        workspace(
          "游戏开发",
          GAME,
          [
            ...rows(HOST, GAME, ME, GAME_ME, now, "game-me"),
            ...rows(HOST, GAME, JORDAN, GAME_JORDAN, now, "game-jordan"),
            ...rows(HOST, GAME, null, GAME_UNSIGNED, now, "game-anon"),
            ...mirrorRows(HOST, GAME, JORDAN, MIRROR_JORDAN, now, "mirror-jordan"),
          ],
          now,
        ),
      ],
    };
  }
  if (scene === "typical") {
    // 平常：我 3 条、朋友 4 条（1 条在跑）
    const mine: Row[] = [
      { title: "推第 3 节的泛化界：把 score matching 误差拆成两项", ago: 40 * MIN },
      { title: "画训练集大小与 FID 的关系图", ago: 3 * HOUR },
      { title: "配 gpubox 的 conda 环境", ago: 3 * DAY },
    ];
    const sam: Row[] = [
      { title: "把 U-Net 换成 DiT-S，对比泛化差距", state: "running", ago: 2 * MIN },
      { title: "Check seeds are logged per run", ago: 2 * HOUR },
      { title: "Write data loader for CelebA 64", ago: 22 * HOUR },
      { title: "Set up tmux layout on gpubox", ago: 4 * DAY },
    ];
    return {
      workspaces: [
        workspace("生成模型", GENERATIVE, [...rows(HOST, GENERATIVE, ME, mine, now, "generative-me"), ...rows(HOST, GENERATIVE, SAM, sam, now, "generative-sam")], now),
      ],
    };
  }
  if (scene === "empty") {
    return { workspaces: [workspace("生成模型", GENERATIVE, [], now)] };
  }
  if (scene === "none") {
    // 开了这个功能（数据源在），但一个共享工作区都还没建
    return { workspaces: [] };
  }
  // offline：演「互联电脑连不上」。底子是平常那组；remoteFixture 拿两小时前那一刻的这份、标连不上（fixtureOfflineSince）。
  // 点开其中一条，读一律连不上（RemoteChatFixture.read）：本机缓存里有它的，看到缓存与「这是多久前看到的内容」；
  // 没有的，看到「没在这台电脑上打开过」
  return remoteFixtureBase("typical", now);
}

// ———————————————————— 对话区 fixture：合成记录、发话、停、进展 ————————————————————
//
// 只在 ORBITA_REMOTE_FIXTURE 开着时用（ipc.ts 的 fixture 分支）。记录全是合成的，不读真实会话；
// 每份读结果都带 fixture: true，界面据此标一枚「fixture」角标，不让人以为真的发到了互联电脑上。
// 场景按会话标题挑（标题都在上面的满载 / 平常数据里）：
// - 「推第 3 节的泛化界…」：长记录（220 条以上，含工具行、代码块、长输出），停在等我
// - 「确认最近邻用 DINOv2 还是像素空间」：Sam Lee 的会话，几轮都是他问的，停在等他（我打开是只读的）
// - 「把 U-Net 换成 DiT-S…」：Sam Lee 的回合在跑，逐字增量（partial 每 100ms 长一截，写完落成记录再写下一段）；我看得见、不能发不能停
// - 「Sweep learning rate for the 50k split」：经命令行起的回合在跑，没有逐字，每 1.5 秒多一条整消息（对照）
// - 「跑 CIFAR-10 记忆化实验…」：我的回合在跑，同样会长
// - 「Resume: fix flaky test」：未署名（经命令行发的），用户消息没有署名
// - 「Untitled」：会话文件读不出来（unreadable）
// - 「检查 GPU 占用」：读的时候连不上互联电脑（offline）
// - 「Fix OOM in eval loop…」：上一个回合以出错结束（turnFailure failed）
// - 「合并两份实验日志的表头」：互联电脑上的 Claude 登录失效（turnFailure auth）
// - 「Check seeds are logged per run」：Sam Lee 的会话，上一轮跑到一半就断了——最后一步工具调用没有结果、没有回合在跑
// 发话：不是我的（别人的 / 未署名的 / 镜像）→ read-only（ipc.ts 按 readOnlyReason 先拒）；文本里带「离线」→ offline；
// 带「起不来」→ 回合没起来（spawn，带原话）；带「没登录」→ no-login；我的回合在跑（另一台电脑发的）→ busy。
// 发出去的那句过 3 秒才落进记录（同真实一支的空档）；选了模型 fable → 3 秒后这一轮失败、那一行不来（演「用不了这个模型」）。

const MODEL = { provider: "anthropic", id: "claude-opus-4-5" } as const;
/** 同一条会话里后来换了模型的那一轮 */
const OTHER_MODEL = { provider: "anthropic", id: "claude-sonnet-4-5" } as const;
/** 记录里没写是哪个模型答的（同 importer 对缺 message.model 的口径） */
const NO_MODEL = { provider: UNASSIGNED_PROVIDER_ID, id: "unknown" } as const;

type Item = TranscriptItem;
type ItemModel = { provider: string; id: string };

function userItem(id: string, text: string, at: number): Item {
  return { id, role: "user", content: [{ type: "text", text }], timestamp: at };
}
function assistantText(id: string, text: string, at: number, model: ItemModel = MODEL): Item {
  return { id, role: "assistant", content: [{ type: "text", text }], model, timestamp: at, status: "complete", stopReason: "stop" };
}
function assistantCall(id: string, lead: string, callId: string, toolName: string, input: Record<string, string>, at: number, model: ItemModel = MODEL): Item {
  return {
    id,
    role: "assistant",
    content: [...(lead === "" ? [] : [{ type: "text" as const, text: lead }]), { type: "toolCall", toolCallId: callId, toolName, input }],
    model,
    timestamp: at,
    status: "complete",
    stopReason: "toolUse",
  };
}
function toolItem(id: string, callId: string, toolName: string, input: Record<string, string>, text: string, at: number, failed = false): Item {
  return failed
    ? { id, role: "tool", toolCallId: callId, toolName, input, content: [{ type: "text", text }], timestamp: at, status: "error", isError: true }
    : { id, role: "tool", toolCallId: callId, toolName, input, content: [{ type: "text", text }], timestamp: at, status: "complete", isError: false };
}

const LONG_OUTPUT = Array.from({ length: 40 }, (_, i) => `epoch ${String(i + 1).padStart(3, " ")}  loss=${(2.31 - i * 0.041).toFixed(4)}  fid=${(48.2 - i * 0.6).toFixed(2)}  mem_ratio=${(0.012 + i * 0.0031).toFixed(4)}`).join("\n");

/** 一轮：我问 → 读文件 → 跑命令（长输出）→ 带代码块的回答。6 条记录 */
function longRound(seed: string, n: number, at: number): { items: Item[]; authors: RemoteUserAuthor[] } {
  const topics = ["score matching 误差的第二项", "Lemma 4 的常数", "n=5k 时的记忆化比例", "DiT-S 与 U-Net 的泛化差距", "最近邻距离的分布", "附录 B 的证明顺序"];
  const topic = topics[n % topics.length] ?? "";
  const u = `${seed}-u${n}`;
  const items: Item[] = [
    userItem(u, `第 ${n + 1} 轮：看一下${topic}，把推导写清楚，必要时跑一下 scripts/eval_mem.py 验证。`, at),
    assistantCall(`${seed}-a${n}a`, `先读一下现在的推导。`, `${seed}-c${n}a`, "read", { path: "paper/sec3_bound.tex" }, at + 2_000),
    toolItem(`${seed}-t${n}a`, `${seed}-c${n}a`, "read", { path: "paper/sec3_bound.tex" }, `\\begin{lemma}\\label{lem:split}\n  \\mathbb{E}\\|s_\\theta - \\nabla\\log p_t\\|^2 \\le \\epsilon_{\\text{train}} + \\epsilon_{\\text{gen}}(n)\n\\end{lemma}\n% TODO: ${topic}`, at + 3_000),
    assistantCall(`${seed}-a${n}b`, "", `${seed}-c${n}b`, "bash", { command: `python scripts/eval_mem.py --n ${(n % 5 + 1) * 1000} --seeds 3` }, at + 5_000),
    toolItem(`${seed}-t${n}b`, `${seed}-c${n}b`, "bash", { command: `python scripts/eval_mem.py --n ${(n % 5 + 1) * 1000} --seeds 3` }, LONG_OUTPUT, at + 40_000, n % 9 === 4),
    assistantText(
      `${seed}-a${n}c`,
      `${topic}的结论：误差上界里第二项随 n 以 $O(n^{-1/2})$ 下降，和实验里 mem_ratio 的走势一致。\n\n改动如下：\n\n\`\`\`latex\n\\epsilon_{\\text{gen}}(n) \\le C \\sqrt{\\frac{d \\log n}{n}}\n\\end{lemma}\n\`\`\`\n\n- 常数 $C$ 只依赖于数据流形的曲率上界\n- n=${(n % 5 + 1) * 1000} 时实测比例 ${(0.012 + n * 0.003).toFixed(3)}，在界内`,
      at + 60_000,
    ),
  ];
  return { items, authors: [{ recordId: u, author: ME }] };
}

interface ChatState {
  records: RemoteRecord[];
  authors: RemoteUserAuthor[];
  turn: RemoteTurn | null;
  /** 在跑的回合每一拍追加什么（按序取，取完就不再长） */
  script: Item[];
  failure?: { failure: RemoteReadFailure; detail: string };
  /** 最近一个已结束回合的失败（契约的 turnFailure） */
  turnFailure?: { turnId: string; code: "auth" | "failed"; detail: string } | null;
  /** 自增：增量读时对比游标 */
  version: number;
  /** 逐字增量的模拟（只有「把 U-Net 换成 DiT-S」那条）：要逐字写出来的几段回复，与写到哪了 */
  stream?: StreamSim;
  /** 正在写、还没落进 records 的那条（契约的 partial） */
  partial?: { turnId: string; text: string; thinking: string; stopped?: true } | null;
  /** 镜像会话：有人看着几秒之后主人停止共享（「试一下 EMA 衰减」那条） */
  unshareAfter?: number;
  /**
   * 发出去、还没落进会话文件的那句（2026-12-21）：同真实一支，claude -p 起来要几秒，用户那一行在第一段回复出来前后才落盘。
   * 到 at 才进 records；在那之前回合已经在跑（锁在），记录里还没有它
   */
  pendingUser?: { id: string; text: string; author: RemoteAuthor; at: number; fail?: string };
  /** 智能体交来的这一轮（交接，main/handoff/）：到点按合成的结局收尾，不走上面的脚本（有没有人看着都会结束） */
  handoff?: { turnId: string; endsAt: number; outcome: FixtureHandoffOutcome };
  /** 交接的回合结束后留下的结局：看守按回合 id 问（turnOutcome） */
  ended?: Map<string, Extract<TurnOutcome, { state: "ended" }>>;
}

/**
 * fixture 里交接的结局，按简报里的记号定（让智能体把记号写进简报即可演）：
 * fixture-blocked → 卡住要你回答；fixture-auth → 互联电脑上 Claude Code 登录失效；fixture-crash → 没有结果就结束了；
 * 其余 → 做完。fixture-long 让这一轮跑 10 分钟（演在跑、停），否则约 20 秒结束
 */
type FixtureHandoffOutcome = "done" | "blocked" | "auth" | "crash";

function fixtureHandoffPlan(text: string): { outcome: FixtureHandoffOutcome; durationMs: number } {
  const outcome: FixtureHandoffOutcome = text.includes("fixture-blocked")
    ? "blocked"
    : text.includes("fixture-auth")
      ? "auth"
      : text.includes("fixture-crash")
        ? "crash"
        : "done";
  return { outcome, durationMs: text.includes("fixture-long") ? 600_000 : FIXTURE_HANDOFF_MS };
}

/** 交接的一轮在 fixture 里跑多久 */
const FIXTURE_HANDOFF_MS = 20_000;

/** 交接的一轮到点了：按结局落最后一条回答 / 失败，回合结束。变了回 true */
function settleHandoff(state: ChatState, sessionId: string, now: number): boolean {
  const handoff = state.handoff;
  if (handoff === undefined || state.turn === null || state.turn.turnId !== handoff.turnId || now < handoff.endsAt) return false;
  delete state.handoff;
  const ended = state.ended ?? new Map<string, Extract<TurnOutcome, { state: "ended" }>>();
  state.ended = ended;
  const turnId = handoff.turnId;
  if (handoff.outcome === "auth") {
    const detail = "（合成数据）Failed to authenticate. API Error: 401 · Please run /login";
    state.turnFailure = { turnId, code: "auth", detail };
    ended.set(turnId, { state: "ended", failure: { code: "auth", detail }, finalText: null });
  } else if (handoff.outcome === "crash") {
    ended.set(turnId, { state: "ended", failure: null, finalText: null });
  } else {
    const text =
      handoff.outcome === "blocked"
        ? "（合成数据）数据集里有两个版本的标注：v1 是人工标的、v2 是模型补标的，结论会差不少。\n\nORBITA-STATUS: blocked — 用 v1 还是 v2 的标注？"
        : "（合成数据）做完了：三个 seed 都跑完，结果写进 results/handoff.md，均值 FID 18.6。\n\nORBITA-STATUS: done";
    state.records.push(assistantText(`${sessionId.slice(0, 8)}-handoff-${state.records.length}`, text, now));
    ended.set(turnId, { state: "ended", failure: null, finalText: text });
  }
  state.turn = null;
  state.partial = null;
  state.script = [];
  return true;
}

/** 发出去到用户那一行落进会话文件隔多久（fixture 演真实的空档；真实的 claude -p 起来要几秒） */
const FIXTURE_USER_DELAY_MS = 3_000;

/** fixture 里「这台互联电脑用不了所选模型」那一轮的失败原话（合成的，不是 Claude Code 的原文） */
const FIXTURE_MODEL_REFUSED = "（合成数据）model not available on this login: fable";

/** 发出去的那句到点了：落进记录，开场那句开始写（契约：partial 与这一轮一起出现）。落了回 true */
function landPendingUser(state: ChatState, now: number): boolean {
  const pending = state.pendingUser;
  if (pending === undefined || now < pending.at || state.turn === null) return false;
  delete state.pendingUser;
  if (pending.fail !== undefined) {
    // 选的模型这台互联电脑用不了（fixture 拿 fable 演）：这一轮以失败结束，会话里不会有那一行
    state.turnFailure = { turnId: state.turn.turnId, code: "failed", detail: pending.fail };
    state.turn = null;
    state.script = [];
    return true;
  }
  state.records.push(userItem(pending.id, pending.text, now));
  state.authors.push({ recordId: pending.id, author: pending.author });
  state.partial = { turnId: state.turn.turnId, text: SEND_LEAD.slice(0, Math.ceil(SEND_LEAD.length * 0.35)), thinking: "" };
  return true;
}

/** 逐字模拟：一段一段地写（先思考、再正文），每 100ms 长一截；写完落成一条记录，停 0.7 秒再写下一段 */
interface StreamSim {
  messages: { thinking: string; text: string }[];
  at: number;
  phase: "thinking" | "text";
  pos: number;
  pauseUntil: number;
  written: number;
}

const STREAM_MESSAGES: { thinking: string; text: string }[] = [
  {
    thinking: "seed 1 的 DiT-S 已经跑完，先对比两边的 FID 与最近邻比例，再决定要不要加第 4 个 seed。",
    text: "seed 1 跑完了。DiT-S 的 FID 是 18.4，U-Net 是 21.7；按 DINOv2 最近邻算的记忆化比例，DiT-S 为 3.1%，U-Net 为 4.6%。差距方向和第 3 节的界一致：参数共享更强的结构，泛化项更小。\n\n接着跑 seed 2，同样的设置。",
  },
  {
    thinking: "seed 2 的曲线前 2000 步和 seed 1 几乎重合，可以直接看最终数。",
    text: "seed 2 结果：DiT-S FID 18.9 / 记忆化 3.4%，U-Net FID 22.0 / 记忆化 4.9%。两个 seed 的差距都在 1.5 个百分点左右，比 seed 间的波动（约 0.3）大得多。\n\n下面写进 results/dit_vs_unet.md，表格按 seed 列。",
  },
  {
    thinking: "表格要带均值和标准差，正文只引用均值。",
    text: "| seed | DiT-S FID | DiT-S 记忆化 | U-Net FID | U-Net 记忆化 |\n|---|---|---|---|---|\n| 1 | 18.4 | 3.1% | 21.7 | 4.6% |\n| 2 | 18.9 | 3.4% | 22.0 | 4.9% |\n\n已写进 results/dit_vs_unet.md。第 3 个 seed 开始跑了，大约 6 分钟。",
  },
];

/**
 * 我自己发话起的回合：第一个工具之前先逐字写的这句开场（partial 只在这里出现——真实数据源里在写的正文
 * 只会是这一轮的尾巴，不会写在一个还没回结果的工具调用后面；写在工具之后又会被画成「在回答」、过程块提前落定）
 */
const SEND_LEAD = "先把上一步的结果过一遍，确认 checkpoint 存好了，再接着跑下一个 seed。";

/** 脚本下一条若是带开场正文的 assistant，返回那句正文 */
function leadText(item: Item | undefined): string | null {
  if (item === undefined || item.role !== "assistant") return null;
  for (const block of item.content) if (block.type === "text") return block.text;
  return null;
}

function scriptFor(seed: string, at: number, count: number, lead = "接着跑下一个 seed。"): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < count; i++) {
    const t = at + i * 1_500;
    if (i % 2 === 0) out.push(assistantCall(`${seed}-live-a${i}`, i === 0 ? lead : "", `${seed}-live-c${i}`, "bash", { command: `python train.py --arch dit-s --seed ${i / 2 + 1}` }, t));
    else out.push(toolItem(`${seed}-live-t${i}`, `${seed}-live-c${i - 1}`, "bash", { command: `python train.py --arch dit-s --seed ${(i - 1) / 2 + 1}` }, `step ${i * 500}  loss=${(1.9 - i * 0.03).toFixed(3)}  fid=${(31 - i * 0.4).toFixed(1)}`, t));
  }
  return out;
}

/** 按标题造一条会话的初始对话状态；没有专门场景的给一段短的通用记录 */
function initialChat(summary: RemoteSessionSummary, now: number): ChatState {
  if (summary.origin !== undefined) return initialMirrorChat(summary, now);
  const seed = summary.id.slice(0, 8);
  const base: ChatState = { records: [], authors: [], turn: null, script: [], version: 1 };
  const title = summary.title;
  if (title.startsWith("推第 3 节的泛化界")) {
    const rounds = 37;
    for (let n = 0; n < rounds; n++) {
      const r = longRound(seed, n, now - (rounds - n) * 3 * 60_000);
      base.records.push(...r.items);
      base.authors.push(...r.authors);
    }
    return base;
  }
  if (title.startsWith("确认最近邻用 DINOv2")) {
    const lines: [RemoteAuthor, string, string][] = [
      [SAM, "最近邻距离用 DINOv2 特征还是像素空间？我倾向 DINOv2，像素空间对平移太敏感。", "两种都可以算。DINOv2 特征对语义近似更稳，像素空间 L2 更容易解释。我先各跑 1000 张看分布。"],
      [SAM, "两种都跑，画在一张图里，横轴是距离分位数。", "已跑完：DINOv2 下记忆化样本在 0.02 分位以内明显聚集，像素空间几乎分不开。图在 figs/nn_dist.pdf。"],
      [SAM, "那正文就用 DINOv2，附录放像素空间的对照。阈值怎么定？", "建议用训练集内部最近邻距离的 1% 分位作阈值，这样不依赖生成样本。"],
      [SAM, "阈值按你说的定。把 1% 分位的具体数值和对应的记忆化比例列个表给我。", "| n | 阈值 | 记忆化比例 |\n|---|---|---|\n| 1k | 0.183 | 41.2% |\n| 5k | 0.201 | 12.7% |\n| 50k | 0.214 | 0.8% |\n\n比例随 n 下降的速度和第 3 节的界一致。"],
    ];
    // 每一轮是谁答的：前两轮 Opus（第二轮先跑了一步工具，整轮只算一条回答），第三轮换成 Sonnet，最后一轮记录里没写模型
    const models: ItemModel[] = [MODEL, MODEL, OTHER_MODEL, NO_MODEL];
    lines.forEach(([who, ask, answer], i) => {
      const at = now - (lines.length - i) * 9 * 60_000;
      const id = `${seed}-u${i}`;
      const model = models[i] ?? MODEL;
      base.records.push(userItem(id, ask, at));
      if (i === 1) {
        const input = { command: "python scripts/nn_dist.py --features dinov2,pixel --n 1000" };
        base.records.push(
          assistantCall(`${seed}-a${i}c`, "两种特征各跑 1000 张。", `${seed}-c${i}`, "bash", input, at + 5_000, model),
          toolItem(`${seed}-t${i}`, `${seed}-c${i}`, "bash", input, "dinov2: done (1000)\npixel: done (1000)\nsaved figs/nn_dist.pdf", at + 25_000),
        );
      }
      base.records.push(assistantText(`${seed}-a${i}`, answer, at + 30_000, model));
      base.authors.push({ recordId: id, author: who });
    });
    return base;
  }
  if (title.startsWith("把 U-Net 换成 DiT-S") || title.startsWith("跑 CIFAR-10 记忆化实验")) {
    const who = summary.author ?? ME;
    const id = `${seed}-u0`;
    const started = now - 2 * 60_000;
    base.records.push(
      userItem(id, title.startsWith("把 U-Net") ? "把 U-Net 换成 DiT-S，3 个 seed，和 U-Net 的泛化差距对比，结果写进 results/dit_vs_unet.md。" : "跑 CIFAR-10 记忆化实验，n 从 500 到 50k 五档，每档 3 个 seed。", started),
      assistantCall(`${seed}-a0`, "先确认环境和数据。", `${seed}-c0`, "bash", { command: "nvidia-smi --query-gpu=name,memory.used --format=csv" }, started + 3_000),
      toolItem(`${seed}-t0`, `${seed}-c0`, "bash", { command: "nvidia-smi --query-gpu=name,memory.used --format=csv" }, "name, memory.used [MiB]\nNVIDIA GeForce RTX 4090, 1203 MiB\nNVIDIA GeForce RTX 4090, 988 MiB", started + 5_000),
    );
    base.authors.push({ recordId: id, author: who });
    base.turn = { turnId: fixtureUuid(`${seed}-turn`).replace(/-/g, "").slice(0, 12), by: who, startedAt: started };
    if (title.startsWith("把 U-Net")) {
      // 从 Orbita 发起的回合：逐字增量（partial）
      base.stream = { messages: STREAM_MESSAGES, at: 0, phase: "thinking", pos: 0, pauseUntil: 0, written: 0 };
      base.partial = null;
    } else base.script = scriptFor(seed, started + 10_000, 40);
    return base;
  }
  if (title.startsWith("Sweep learning rate for the 50k split")) {
    // 对照：Sam Lee 经命令行起的回合，没有逐字，按整条消息长（每 1.5 秒一条）
    const id = `${seed}-u0`;
    const started = now - 4 * 60_000;
    base.records.push(userItem(id, "Sweep lr in {1e-4, 2e-4, 5e-4} for the 50k split, 2 seeds each, report best FID.", started));
    base.authors.push({ recordId: id, author: null });
    base.turn = { turnId: fixtureUuid(`${seed}-turn`).replace(/-/g, "").slice(0, 12), by: null, startedAt: started };
    base.script = scriptFor(seed, started + 10_000, 40);
    return base;
  }
  if (title.startsWith("Resume: fix flaky test")) {
    const id = `${seed}-u0`;
    const at = now - 7 * 3_600_000;
    base.records.push(
      userItem(id, "tests/test_sampler.py::test_ddim_shapes 偶尔失败，修一下", at),
      assistantCall(`${seed}-a0`, "先跑几次复现。", `${seed}-c0`, "bash", { command: "pytest tests/test_sampler.py -k ddim -x --count 20" }, at + 4_000),
      toolItem(`${seed}-t0`, `${seed}-c0`, "bash", { command: "pytest tests/test_sampler.py -k ddim -x --count 20" }, "FAILED tests/test_sampler.py::test_ddim_shapes[13] - AssertionError: torch.Size([4, 3, 32, 32]) != torch.Size([4, 3, 31, 32])\n1 failed, 19 passed in 41.2s", at + 50_000),
      assistantText(`${seed}-a1`, "原因是随机裁剪在奇数尺寸上少了一行。已在 `sampler.py` 里把裁剪改成先 pad 再 crop，连跑 50 次全过。", at + 120_000),
    );
    // 经命令行发的：账本里没有署名
    base.authors.push({ recordId: id, author: null });
    return base;
  }
  if (title.startsWith("Fix OOM in eval loop")) {
    const id = `${seed}-u0`;
    const at = summary.lastActiveAt - 90_000;
    base.records.push(
      userItem(id, "eval loop 在 4090 上 OOM，修一下", at),
      assistantCall(`${seed}-a0`, "先复现。", `${seed}-c0`, "bash", { command: "python eval.py --batch 256" }, at + 3_000),
      toolItem(`${seed}-t0`, `${seed}-c0`, "bash", { command: "python eval.py --batch 256" }, "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 3.00 GiB", at + 30_000, true),
    );
    base.authors.push({ recordId: id, author: summary.author });
    base.turnFailure = { turnId: "a1b2c3d4e5f6", code: "failed", detail: "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}" };
    return base;
  }
  if (title.startsWith("Check seeds are logged per run")) {
    // 断在半路的一轮（别人的会话，没在跑）：头一步有结果，第二步调用发出去之后再没有下文（进程被杀 / 机器重启的样子）
    const id = `${seed}-u0`;
    const at = summary.lastActiveAt - 3 * 60_000;
    const grep = { command: "grep -rn 'seed' train.py configs/" };
    const runs = { command: "python scripts/check_seed_logging.py --runs runs/2026-12-*" };
    base.records.push(
      userItem(id, "Check that every run logs its seed, and list the runs that don't.", at),
      assistantCall(`${seed}-a0`, "Looking at where the seed is set first.", `${seed}-c0`, "bash", grep, at + 3_000),
      toolItem(`${seed}-t0`, `${seed}-c0`, "bash", grep, "train.py:41:    torch.manual_seed(cfg.seed)\nconfigs/base.yaml:7:seed: 0", at + 6_000),
      assistantCall(`${seed}-a1`, "Now checking every run directory.", `${seed}-c1`, "bash", runs, at + 9_000),
    );
    base.authors.push({ recordId: id, author: summary.author });
    return base;
  }
  if (title.startsWith("合并两份实验日志的表头")) {
    const id = `${seed}-u0`;
    const at = summary.lastActiveAt - 30_000;
    base.records.push(userItem(id, "把 logs/a.csv 和 logs/b.csv 的表头对齐后合并", at));
    base.authors.push({ recordId: id, author: summary.author });
    base.turnFailure = {
      turnId: "0f1e2d3c4b5a",
      code: "auth",
      detail: "Invalid API key · Please run /login\nOAuth token has expired. Please obtain a new token or refresh your existing token.",
    };
    return base;
  }
  if (title.startsWith("Plot memorization ratio vs dataset size")) {
    // 队友的一条：宽代码块、表格、很长的一行路径——右栏窄到 360 时看它不出横向滚动
    const id = `${seed}-u0`;
    const at = summary.lastActiveAt - 5 * 60_000;
    base.records.push(
      userItem(id, "Plot memorization ratio vs dataset size from results/mem_ratio_by_n.csv, log-scale x axis.", at),
      assistantText(
        `${seed}-a0`,
        [
          "Done. The plot is in `figures/mem_ratio_vs_n.pdf`; the numbers behind it:",
          "",
          "| n | mem ratio | FID |",
          "|---|---|---|",
          "| 500 | 0.62 | 31.8 |",
          "| 5k | 0.31 | 12.4 |",
          "| 50k | 0.02 | 4.1 |",
          "",
          "```python",
          "fig, ax = plt.subplots(figsize=(4.2, 3.0)); ax.semilogx(df['n'], df['mem_ratio'], marker='o', label='memorization ratio (nearest-neighbour distance < 1/3 of second nearest)')",
          "ax.set_xlabel('training set size n'); ax.set_ylabel('ratio'); ax.legend(); fig.savefig('figures/mem_ratio_vs_n.pdf', bbox_inches='tight')",
          "```",
          "",
          "Raw runs: results/runs/2026-12-23T14-05-11_cifar10_n50000_seed2_dinov2_nearest_neighbour_distances.parquet",
        ].join("\n"),
        summary.lastActiveAt,
      ),
    );
    base.authors.push({ recordId: id, author: summary.author });
    return base;
  }
  if (title === "Untitled") {
    return { ...base, failure: { failure: "unreadable", detail: "第 1 行：Unexpected token '\\u0000' in JSON at position 0（会话文件可能写到一半被截断）" } };
  }
  if (title === "检查 GPU 占用") {
    return { ...base, failure: { failure: "offline", detail: "ssh: connect to host gpubox port 22: Operation timed out" } };
  }
  // 其余：一问一答
  const id = `${seed}-u0`;
  const at = summary.lastActiveAt - 60_000;
  base.records.push(userItem(id, title, at), assistantText(`${seed}-a0`, `好的，已处理：${title}。`, summary.lastActiveAt));
  base.authors.push({ recordId: id, author: summary.author });
  return base;
}

// 镜像会话的内容：副本里图片没有同步（data 空串、带 omitted）、太大的一条只剩占位、引用的都是主人电脑上的路径
const NOT_SYNCED_IMAGE: ImageContent & { omitted: "not-synced" } = { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" };
const SAM_REPO = "/Users/sam/code/ddpm";

/** 太大没有同步的一条工具结果（同 mirror-read.ts 的 fromPlaceholder 摆回原位后的样子） */
function tooLargeTool(id: string, callId: string, toolName: string, bytes: number, at: number): RemoteRecord {
  const mark: RemoteOmitted = { omitted: "too-large", omittedBytes: bytes };
  return { id, role: "tool", toolCallId: callId, toolName, input: null, content: [], timestamp: at, status: "complete", isError: false, ...mark };
}

/** 读别的会话的工具结果（同 mirror-read.ts 交出来的样子：内容、入参、details 都没有，带 other-session 标记） */
function otherSessionTool(id: string, callId: string, at: number): RemoteRecord {
  const mark: RemoteOtherSession = { omitted: "other-session" };
  return { id, role: "tool", toolCallId: callId, toolName: "read_task", input: {}, content: [], timestamp: at, status: "complete", isError: false, ...mark };
}

/**
 * 镜像会话的初始记录（按标题挑）：
 * - 「把采样器换成 DPM-Solver++…」：压缩界碑、带图的提问（图没同步）、读主人电脑上的文件、截图没同步、
 *   太大没同步的长输出、引用主人电脑上图片 / 文件 / 录屏的回答、轮尾文件账；主人在线，有人看着每 1.5 秒多一条
 * - 「试一下 EMA 衰减 0.9999」：一问一答，有人看着 8 秒后主人停止共享
 * - 「Port evaluation to JAX」：格式本版认不得
 * - 其余：一问一答（回答里引用主人电脑上的文件）
 */
function initialMirrorChat(summary: RemoteSessionSummary, now: number): ChatState {
  const seed = summary.id.slice(0, 8);
  const base: ChatState = { records: [], authors: [], turn: null, script: [], version: 1 };
  const title = summary.title;
  if (summary.origin?.readable === false) {
    return { ...base, failure: { failure: "unsupported-format", detail: "orbita.session-jsonl v2" } };
  }
  if (title === "Baseline FID numbers") {
    // 读了另一条会话：副本里结果只剩 other-session 标记，调用入参是 {}（同 mirror-read.ts 交出来的样子）
    const at = summary.lastActiveAt - 3 * MIN;
    base.records.push(
      userItem(`${seed}-u0`, "Pull the baseline FID numbers from last week's run notes.", at),
      assistantCall(`${seed}-a0`, "Reading the run notes first.", `${seed}-c0`, "read_task", {}, at + 5_000),
      otherSessionTool(`${seed}-t0`, `${seed}-c0`, at + 9_000),
      assistantText(`${seed}-a1`, "Baseline: FID 21.7 at 50 steps, 20.9 at 100 steps.", summary.lastActiveAt),
    );
    base.authors.push({ recordId: `${seed}-u0`, author: summary.author });
    return base;
  }
  if (title.startsWith("把采样器换成 DPM-Solver++")) {
    const at = now - 40 * MIN;
    const grid = `${SAM_REPO}/figs/ddim50_grid.png`;
    base.records.push(
      {
        role: "compacted",
        id: `${seed}-c0`,
        summary: "前面对比了 DDIM 50 步与 100 步：FID 分别为 21.7 与 20.9，采样时间差一倍。决定换 DPM-Solver++ 试 20 步与 50 步。",
        tokensBefore: 182_000,
        tokensAfter: 9_100,
        timestamp: at,
      },
      {
        id: `${seed}-u1`,
        role: "user",
        content: [
          { type: "text", text: `把采样器换成 DPM-Solver++，20 步与 50 步各生成 1 万张，算 FID。截图是现在 DDIM 50 步的样本。参考 ${SAM_REPO}/papers/dpm-solver-pp.pdf 第 4 节。` },
          NOT_SYNCED_IMAGE,
        ],
        timestamp: at + 1_000,
      },
      assistantCall(`${seed}-a1`, "先读一下现在的采样器。", `${seed}-k1`, "read", { path: `${SAM_REPO}/sampler.py` }, at + 4_000),
      toolItem(`${seed}-t1`, `${seed}-k1`, "read", { path: `${SAM_REPO}/sampler.py` }, "class DDIMSampler:\n    def __init__(self, model, steps=50):\n        self.model = model\n        self.steps = steps", at + 5_000),
      assistantCall(`${seed}-a2`, "", `${seed}-k2`, "read", { path: grid }, at + 7_000),
      { id: `${seed}-t2`, role: "tool", toolCallId: `${seed}-k2`, toolName: "read", input: { path: grid }, content: [NOT_SYNCED_IMAGE], timestamp: at + 8_000, status: "complete", isError: false },
      assistantCall(`${seed}-a3`, "改好了，跑一遍评估。", `${seed}-k3`, "bash", { command: "python eval_fid.py --sampler dpm++ --steps 20 50 --n 10000" }, at + 60_000),
      tooLargeTool(`${seed}-t3`, `${seed}-k3`, "bash", 3_400_000, at + 20 * MIN),
      assistantText(
        `${seed}-a4`,
        `结果：DPM-Solver++ 20 步 FID 19.8，50 步 19.1，都比 DDIM 50 步（21.7）好，20 步快 2.4 倍。\n\n![20 步样本](${SAM_REPO}/figs/dpm20_grid.png)\n\n完整的表在 [results/dpm_vs_ddim.md](${SAM_REPO}/results/dpm_vs_ddim.md)，采样过程录屏在 [sampling.mp4](${SAM_REPO}/figs/sampling.mp4)。`,
        at + 21 * MIN,
      ),
      {
        role: "file-turn",
        id: `${seed}-f1`,
        timestamp: at + 21 * MIN + 1_000,
        changes: [
          { path: `${SAM_REPO}/sampler.py`, before: { kind: "unrecoverable" }, after: { kind: "unrecoverable" }, added: 48, removed: 6 },
          { path: `${SAM_REPO}/results/dpm_vs_ddim.md`, before: { kind: "absent" }, after: { kind: "unrecoverable" }, added: 12, removed: 0 },
        ],
      },
      userItem(`${seed}-u2`, "再加一档 10 步，看看掉多少。", at + 30 * MIN),
    );
    base.script = scriptFor(`${seed}-live`, now, 40);
    return base;
  }
  if (title.startsWith("试一下 EMA 衰减")) {
    const at = summary.lastActiveAt - 60_000;
    base.records.push(
      userItem(`${seed}-u0`, "EMA 衰减从 0.999 改成 0.9999，跑 2 万步看 FID。", at),
      assistantText(`${seed}-a0`, "跑完了：0.9999 在 2 万步时 FID 23.4，比 0.999 的 24.1 略好，但前 5 千步明显更差。", summary.lastActiveAt),
    );
    base.unshareAfter = 8_000;
    return base;
  }
  const at = summary.lastActiveAt - 60_000;
  base.records.push(
    userItem(`${seed}-u0`, title, at),
    assistantText(`${seed}-a0`, `好的，已处理：${title}。改动在 [notes/changes.md](notes/changes.md)。`, summary.lastActiveAt),
  );
  return base;
}

/**
 * 逐字模拟走一拍（100ms）：思考每拍长 8 个字、正文每拍长 5 个字（约每秒 50 字，接近真实输出）；
 * 一段写完落成一条 assistant 记录（思考 + 正文，与 partial 同一个组成），partial 清空，停 0.7 秒写下一段。
 * 三段写完从头循环（id 不重复），截图任何时候拍都在写。返回这一拍有没有变化。
 */
function stepStream(state: ChatState, sessionId: string): boolean {
  const sim = state.stream;
  const turn = state.turn;
  if (sim === undefined || turn === null) return false;
  const now = Date.now();
  if (now < sim.pauseUntil) return false;
  const message = sim.messages[sim.at % sim.messages.length];
  if (message === undefined) return false;
  if (sim.phase === "thinking") {
    sim.pos = Math.min(message.thinking.length, sim.pos + 8);
    if (sim.pos >= message.thinking.length) {
      sim.phase = "text";
      sim.pos = 0;
    }
  } else {
    sim.pos = Math.min(message.text.length, sim.pos + 5);
  }
  const text = sim.phase === "text" ? message.text.slice(0, sim.pos) : "";
  const thinking = sim.phase === "text" ? message.thinking : message.thinking.slice(0, sim.pos);
  if (sim.phase === "text" && sim.pos >= message.text.length) {
    // 整条写完：落成记录，partial 清空（同一次推送里，不会出现两遍）
    sim.written += 1;
    state.records.push({
      id: `${sessionId.slice(0, 8)}-stream-${sim.written}`,
      role: "assistant",
      content: [{ type: "thinking", thinking: message.thinking }, { type: "text", text: message.text }],
      model: MODEL,
      timestamp: now,
      status: "complete",
      stopReason: "stop",
    });
    state.partial = null;
    sim.at += 1;
    sim.phase = "thinking";
    sim.pos = 0;
    sim.pauseUntil = now + 700;
    return true;
  }
  state.partial = { turnId: turn.turnId, text, thinking };
  return true;
}

/**
 * 对话区 fixture 的状态：每条会话一份（第一次读时按标题造），有人看着的在跑回合每 1.5 秒长一条。
 * 游标就是「已经给过的记录条数」，增量读回游标之后的部分。
 */
export class RemoteChatFixture {
  private readonly scene: RemoteFixtureScene;
  private readonly chats = new Map<string, ChatState>();
  private readonly summaries = new Map<string, RemoteSessionSummary>();
  /** 每条会话的追加计时器（有人看着才开） */
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();

  /** 快照变了（镜像会话停止共享）：推一份新的给侧栏（ipc.ts 广播到所有窗口） */
  private readonly onSnapshot: (snapshot: RemoteSnapshot) => void;

  constructor(scene: RemoteFixtureScene, onSnapshot: (snapshot: RemoteSnapshot) => void = () => undefined) {
    this.scene = scene;
    this.onSnapshot = onSnapshot;
    for (const workspace of remoteFixture(scene, Date.now()).workspaces) {
      for (const summary of workspace.sessions) this.summaries.set(summary.id, summary);
    }
  }

  /** 这个目录是不是 fixture 快照里的共享工作区（契约要求 handler 再查一遍） */
  knowsWorkspace(ref: { host: string; dir: string }): boolean {
    return remoteFixture(this.scene, Date.now()).workspaces.some((w) => w.host === ref.host && w.dir === ref.dir);
  }

  /** 快照里这条是不是镜像会话（主人本机的会话） */
  private isMirror(ref: RemoteSessionRef): boolean {
    return this.summaries.get(ref.sessionId)?.origin !== undefined;
  }

  /**
   * 这条会话我只能看的原因（ipc.ts 据此拒发话 / 停），口径同 RemoteChatService.readOnlyReason：镜像 → mirror；
   * 按当下的快照（改名 / 认领之后「我」会变）author 不是这台互联电脑上的我 → not-mine；我的、或快照里没有（新开）→ null
   */
  readOnlyReason(ref: RemoteSessionRef): "mirror" | "not-mine" | null {
    if (ref.mirror !== undefined || this.isMirror(ref)) return "mirror";
    const workspace = remoteFixture(this.scene, Date.now()).workspaces.find((w) => w.host === ref.host && w.dir === ref.dir);
    const session = workspace?.sessions.find((s) => s.id === ref.sessionId);
    if (workspace === undefined || session === undefined) return null;
    return session.author !== null && session.author.id === workspace.me ? null : "not-mine";
  }

  private chat(ref: RemoteSessionRef): ChatState {
    let state = this.chats.get(ref.sessionId);
    if (state === undefined) {
      const summary = this.summaries.get(ref.sessionId);
      state =
        summary === undefined
          ? // 新开的（客户端生成的 UUID）或找不到的：空记录
            { records: [], authors: [], turn: null, script: [], version: 1 }
          : initialChat(summary, Date.now());
      this.chats.set(ref.sessionId, state);
    }
    return state;
  }

  /** 镜像会话此刻的同步状态（按当下的快照算：在线的主人「几秒前同步」一直是几秒前）；不是镜像会话回 undefined */
  private mirrorInfo(ref: RemoteSessionRef): { syncedAt: number; ownerOnline: boolean } | undefined {
    if (!this.isMirror(ref)) return undefined;
    const now = Date.now();
    const found = remoteFixture(this.scene, now)
      .workspaces.flatMap((w) => w.sessions)
      .find((summary) => summary.id === ref.sessionId)?.origin;
    return found === undefined ? undefined : { syncedAt: found.syncedAt, ownerOnline: found.ownerOnline };
  }

  read(ref: RemoteSessionRef, cursor: string | undefined): RemoteReadResult {
    if (fixtureHostOffline(this.scene, ref.host, Date.now())) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT, fixture: true };
    const state = this.chat(ref);
    settleHandoff(state, ref.sessionId, Date.now());
    if (FIXTURE_UNSHARED.has(ref.sessionId)) {
      return { ok: false, failure: "missing", detail: "the owner stopped sharing this session", fixture: true };
    }
    if (state.failure !== undefined) return { ok: false, failure: state.failure.failure, detail: state.failure.detail, fixture: true };
    landPendingUser(state, Date.now());
    const mirror = this.mirrorInfo(ref);
    const from = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
    const reset = cursor === undefined || !Number.isFinite(from) || from > state.records.length;
    const start = reset ? 0 : from;
    const records = state.records.slice(start);
    const ids = new Set(records.map((r) => r.id));
    // 署名按这台互联电脑的名册现查：改名之后，过去的消息也换成新名字
    return {
      ok: true,
      records,
      authors: state.authors.filter((a) => ids.has(a.recordId)).map((a) => ({ recordId: a.recordId, author: resolveAuthor(ref.host, a.author) })),
      reset,
      cursor: String(state.records.length),
      turn: state.turn === null ? null : { ...state.turn, by: resolveAuthor(ref.host, state.turn.by) },
      turnFailure: state.turnFailure ?? null,
      partial: state.partial ?? null,
      ...(mirror === undefined ? {} : { mirror }),
      fixture: true,
    };
  }

  /** 有人看着：在跑的回合开始长；返回停表函数 */
  watch(ref: RemoteSessionRef, push: (result: RemoteReadResult) => void): () => void {
    this.unwatch(ref.sessionId);
    let cursor: string | undefined;
    const emit = (): void => {
      const result = this.read(ref, cursor);
      if (result.ok) cursor = result.cursor;
      push(result);
    };
    emit();
    // 断开 / 连回来（ORBITA_REMOTE_FIXTURE_OFFLINE）：每秒看一眼，变了推一份（连回来推整份，同真实一支的轮询恢复）
    let offline = fixtureHostOffline(this.scene, ref.host, Date.now());
    const edges = setInterval(() => {
      const now = fixtureHostOffline(this.scene, ref.host, Date.now());
      if (now === offline) return;
      offline = now;
      if (!now) cursor = undefined;
      emit();
    }, 1_000);
    const stopEdges = (): void => clearInterval(edges);
    const stop = this.watchInner(ref, emit);
    return () => {
      stopEdges();
      stop();
    };
  }

  private watchInner(ref: RemoteSessionRef, emit: () => void): () => void {
    if (this.isMirror(ref)) return this.watchMirror(ref, emit);
    const streaming = this.chat(ref).stream;
    if (streaming !== undefined) {
      const timer = setInterval(() => {
        const state = this.chat(ref);
        if (state.turn === null || state.stream === undefined) return;
        // 连不上时看不到：先不往下长，连回来接着长
        if (fixtureHostOffline(this.scene, ref.host, Date.now())) return;
        if (stepStream(state, ref.sessionId)) emit();
      }, 100);
      this.timers.set(ref.sessionId, timer);
      return () => this.unwatch(ref.sessionId);
    }
    const timer = setInterval(() => {
      const state = this.chat(ref);
      if (state.turn === null) return;
      // 连不上时互联电脑上照样在跑，只是看不到：先不往下放，连回来接着放
      if (fixtureHostOffline(this.scene, ref.host, Date.now())) return;
      // 交接的一轮不放脚本：到点收尾（看守问的时候也会收，谁先到谁收）
      if (state.handoff !== undefined) {
        if (settleHandoff(state, ref.sessionId, Date.now())) emit();
        return;
      }
      // 发出去的那句还没落进会话文件：到点就落（连同开场那句开始写），不到点什么都不长
      if (state.pendingUser !== undefined) {
        if (landPendingUser(state, Date.now())) emit();
        return;
      }
      // 开场那句还在写：先再长一截，下一拍整句连同工具调用落成记录
      const lead = leadText(state.script[0]);
      const writing = state.partial;
      if (writing !== undefined && writing !== null && writing.stopped !== true && lead !== null && writing.text.length < lead.length * 0.7) {
        state.partial = { ...writing, text: lead.slice(0, Math.ceil(lead.length * 0.7)) };
        emit();
        return;
      }
      const next = state.script.shift();
      if (next === undefined) {
        // 脚本放完：我自己起的回合收尾（Sam Lee 那条一直跑，截图要它在跑）
        if (state.turn.by?.id === ME.id) {
          state.records.push(assistantText(`${ref.sessionId.slice(0, 8)}-done-${state.records.length}`, "这一轮做完了。结果已写进 results/，需要我接着做什么？", Date.now()));
          state.turn = null;
          state.partial = null;
          emit();
        }
        return;
      }
      state.records.push({ ...next, timestamp: Date.now() });
      // 在写的那句落成了记录（契约：整条进 records 时 partial 同一次推送里清掉）
      state.partial = null;
      emit();
    }, 1_500);
    this.timers.set(ref.sessionId, timer);
    return () => this.unwatch(ref.sessionId);
  }

  /**
   * 镜像会话有人看着：主人在线的照脚本每 1.5 秒多一条（跟着同步）；带 unshareAfter 的到点主人停止共享——
   * 快照里没有它了（推一份给侧栏），打开着的这一份收到 missing（「不再共享」），之后不再推
   */
  private watchMirror(ref: RemoteSessionRef, emit: () => void): () => void {
    const started = Date.now();
    const timer = setInterval(() => {
      const state = this.chat(ref);
      if (state.unshareAfter !== undefined && Date.now() - started >= state.unshareAfter) {
        FIXTURE_UNSHARED.add(ref.sessionId);
        this.unwatch(ref.sessionId);
        emit();
        this.onSnapshot(remoteFixture(this.scene, Date.now()));
        return;
      }
      if (this.mirrorInfo(ref)?.ownerOnline !== true || fixtureHostOffline(this.scene, ref.host, Date.now())) return;
      const next = state.script.shift();
      if (next === undefined) return;
      state.records.push({ ...next, timestamp: Date.now() });
      emit();
    }, 1_500);
    this.timers.set(ref.sessionId, timer);
    return () => this.unwatch(ref.sessionId);
  }

  private unwatch(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer !== undefined) clearInterval(timer);
    this.timers.delete(sessionId);
  }

  /** byAgent：智能体交来的（交接）——这一轮按简报里的记号到点收尾，见 fixtureHandoffPlan */
  send(args: RemoteSendArgs, options: { byAgent?: boolean } = {}): RemoteSendResult {
    if (args.text.includes("离线") || fixtureHostOffline(this.scene, args.host, Date.now())) return { started: false, failure: "offline", detail: FIXTURE_TIMEOUT };
    if (args.text.includes("没登录")) {
      return { started: false, failure: "no-login", detail: "the Claude Code login on this linked computer has expired (/home/dev/.claude expired 2026-12-02)" };
    }
    if (args.text.includes("起不来")) {
      return { started: false, failure: "spawn", detail: "bash: line 1: claude: command not found（退出码 127）" };
    }
    const meId = meOn(args.host);
    if (meId === null) return { started: false, failure: "no-name", detail: `no name chosen on ${args.host} yet` };
    const state = this.chat(args);
    if (state.turn !== null) return { started: false, busy: resolveAuthor(args.host, state.turn.by) };
    // id 带上发出去的时刻：同一句话连发两次也是两条
    const now = Date.now();
    const id = `${args.sessionId.slice(0, 8)}-sent-${state.records.length}-${now.toString(36)}`;
    const me: RemoteAuthor = { id: meId, name: identityOf(args.host).people.get(meId) ?? "" };
    const turnId = createHash("sha1").update(id).digest("hex").slice(0, 12);
    state.turn = { turnId, by: me, startedAt: now };
    // 新回合起来，上一回合的失败清掉、停下时留着的半截回复清掉（契约语义）；用户那一行与开场那句过一会儿一起出现
    state.turnFailure = null;
    state.partial = null;
    if (options.byAgent === true) {
      // 交接：简报这一行直接落进记录（不演开场那句），到点按记号收尾
      const plan = fixtureHandoffPlan(args.text);
      state.records.push(userItem(id, args.text, now));
      state.authors.push({ recordId: id, author: me });
      state.script = [];
      state.handoff = { turnId, endsAt: now + plan.durationMs, outcome: plan.outcome };
      return { started: true, turnId };
    }
    // 模型 / 思考档（2026-12-21）：照收（契约已验过形状）；选 fable 演「这台互联电脑用不了这个模型」——几秒后这一轮失败、那一行不来
    const fail = args.model === "fable" ? FIXTURE_MODEL_REFUSED : undefined;
    state.pendingUser = { id, text: args.text, author: me, at: now + FIXTURE_USER_DELAY_MS, ...(fail === undefined ? {} : { fail }) };
    state.script = scriptFor(`${args.sessionId.slice(0, 8)}-${state.records.length}`, now + FIXTURE_USER_DELAY_MS + 1_500, 4, SEND_LEAD);
    return { started: true, turnId };
  }

  /**
   * 交接的看守问一轮怎样了（同 RemoteChatService.turnOutcome 的形状）：连不上（含 ORBITA_REMOTE_FIXTURE_OFFLINE 的窗口）回
   * unreachable；还在跑回 running；到点了先收尾再回结局。不认识的回合（应用重启过，fixture 的内存没了）当作「合上电脑的
   * 那段时间里做完了」：补一条做完的回答再回结局，演重启后接上没交回的活
   */
  turnOutcome(ref: RemoteSessionRef, turnId: string): TurnOutcome {
    if (fixtureHostOffline(this.scene, ref.host, Date.now())) return { state: "unreachable", detail: FIXTURE_TIMEOUT };
    const state = this.chat(ref);
    settleHandoff(state, ref.sessionId, Date.now());
    if (state.turn !== null && state.turn.turnId === turnId) return { state: "running" };
    const known = state.ended?.get(turnId);
    if (known !== undefined) return known;
    const text = "（合成数据）你不在的时候做完了：结果写进 results/handoff.md。\n\nORBITA-STATUS: done";
    state.records.push(assistantText(`${ref.sessionId.slice(0, 8)}-handoff-${state.records.length}`, text, Date.now()));
    const outcome: Extract<TurnOutcome, { state: "ended" }> = { state: "ended", failure: null, finalText: text };
    const ended = state.ended ?? new Map<string, Extract<TurnOutcome, { state: "ended" }>>();
    ended.set(turnId, outcome);
    state.ended = ended;
    return outcome;
  }

  stop(args: RemoteStopArgs): RemoteStopResult {
    if (fixtureHostOffline(this.scene, args.host, Date.now())) return { stopped: false, reason: "offline", detail: FIXTURE_TIMEOUT };
    const state = this.chat(args);
    if (state.turn === null || state.turn.turnId !== args.turnId) return { stopped: false, reason: "not-running", detail: "这一轮已经结束了" };
    state.turn = null;
    state.script = [];
    // 交接的一轮被停：看守再问这一轮时回「结束了、没有结果」
    if (state.handoff !== undefined) {
      const ended = state.ended ?? new Map<string, Extract<TurnOutcome, { state: "ended" }>>();
      ended.set(state.handoff.turnId, { state: "ended", failure: null, finalText: null });
      state.ended = ended;
      delete state.handoff;
    }
    // 还没落进会话文件就停了：那一行不会再来（界面那边把这句留着，见 renderer 的 remote-echo.ts）
    delete state.pendingUser;
    // 同真实一支：停下那一刻写出来的半截回复留着、标 stopped（契约 partial.stopped）
    const left = state.partial ?? null;
    state.partial = left === null || (left.text === "" && left.thinking === "") ? null : { ...left, stopped: true };
    delete state.stream;
    return { stopped: true };
  }
}


// ———————————————————— 互联电脑设置与新建共享工作区的 fixture（2026-12-05） ————————————————————
//
// ORBITA_CLOUD_FIXTURE=empty|typical|full 定初始的互联电脑名单（缺省：满载场景给 6 台，其余 2 台）。
// 全是合成数据：不读 remote.json、不发 ssh、不碰本机 ~/.ssh。添加（按草稿探测）按 SSH 地址的主机名确定地给结果
// （形状与真实一支相同）：
// - 用户名是 alice，或主机名里带 nokey → no-key（不接受这台电脑的钥；本机有一把合成的公钥可复制）
// - 主机名里带 nolocalkey → no-key，且本机「还没有密钥」：给「生成一把」，生成后回一把合成的公钥
// - 主机名里带 newhost → host-key（第一次连）：读出合成的指纹，确认后再连就通了；指纹由主机名定，
//   加好之后在它的卡上「邀请同事」，消息里的指纹与这里显示的是同一串
// - 主机名里带 trustfails → host-key：指纹读得出，点「一致，继续连接」时写不进 known_hosts（回 failed，原话是权限错误）
// - 主机名里带 truststuck → host-key：指纹读得出、写进去了但核对没找到（带 recheck），接着连还是 host-key
//   （演「记下了，ssh 还是不认」，看原话里两段都有）
// - 主机名里带 recheckmiss → host-key：写进去了、核对没找到（带 recheck），接着连却通了（照常往下走，什么都不报）
// - 主机名里带 changedhost → host-key-changed（主机密钥变了，不给一键接受）
// - 主机名里带 noclaude / nopython / expired / unknownlogin → 连上了，但没找到 Claude Code / 没有 python3 /
//   登录已过期 / 看不出登录；macnopython / macunknown 是 macOS 上的后两样（没装命令行工具 / 登录在钥匙串里）
// - 主机名里带 teambox → 通了，名册里已经有 Alex Lin（另一台设备起的）与 Sam Lee：演查重与「这是我」
// - 主机名里带 old → timeout（没连到）；带 nohost → not-found
// - 地址可带端口（2026-12-24），任何一种都照样走（dev@newhost:2201 也是第一次连）。确认过的指纹同 OpenSSH 按 [主机]:端口 记：
//   同一主机换个端口要再确认一次。主机名里带 portbox → 只在 2201 端口上有 ssh：dev@portbox:2201 通了（之后照其余规则），
//   不写端口或别的端口一律拒绝连接（演「拒绝连接、核对端口」那半句）
// - 慢线路（设置页的探测，草稿与已保存的都算；每次模拟的 ssh 停 10 秒）：人手点的（添加时的连接、再试一次、编辑里的测试连接）
//   走真实一支的 patientExecutor，打开页面时每张卡自己测的那一次（automatic）只跑一条、不再试。
//   主机名里带 slowlink → 每次连接的第一条 ssh 交换版本串时超时、人手点的自动再试那条通了（之后照其余规则，
//   比如 newhost-slowlink 接着是第一次连）；打开页面时它的卡停 10 秒说连不上，点「再试一次」才通。
//   带 deadlink → 每条都交换版本串时超时，最后报超时（连到了、线路慢）；打开页面时停 10 秒就说连不上
// - 主机名里带 waitkey（2026-12-24）→ 第一次探测之后 20 秒内是 no-key，之后通了：演「对方加上公钥之后，第 3 步自己往下走」。
//   newhost-waitkey = 先第一次连、再等钥
// - 贴邀请添加（2026-12-24）：每台主机有三把合成的主机密钥（ed25519、ecdsa、rsa），邀请消息里写三个指纹，第一次连读出来的
//   是 ed25519 那把；确认时带上邀请里的指纹（expected）就逐字比，对不上回 mismatch、不记。
//   起好名字才加上（addNamed）：同 setName 的查重；teambox 的草稿探测就带着名册（Alex Lin、Sam Lee），演「这是我」
//   本机早就记着的主机（不是 newhost 一类）贴了带指纹的邀请：拿记着的 ed25519 那把比（hostKeyRecorded），
//   邀请里写的是这台自己的指纹才一致；主机名里带 norecord → 读不出记着的，照旧算「以前确认过」
// - 其余 → 通了
// 列目录：家目录 /home/dev；/home/dev/datasets 下有 320 个子目录（截断在 200）；/root 与
// /home/dev/private 没有权限；连不上的那台一律 offline。

const DAY_MS = 24 * 60 * 60 * 1000;
const HOME = "/home/dev";

interface FixtureComputer {
  computer: CloudComputer;
  probe: CloudProbe;
}

/** 同真实一支（setup-service autoLoginDir）：usable 优先，其次 unknown，expired 不选 */
function autoLoginDir(loginDirs: CloudLoginDir[]): CloudLoginDir | null {
  return loginDirs.find((d) => d.state === "usable") ?? loginDirs.find((d) => d.state === "unknown") ?? null;
}

function okProbe(
  host: string,
  loginDirs: CloudLoginDir[],
  extra?: { claudePath?: string | null; python3?: boolean; retention?: CloudRetention; os?: CloudOs },
): CloudProbe {
  return {
    reachable: true,
    // 名册里的我与全体在 RemoteSetupFixture.probe 里按 FIXTURE_IDENTITIES 现填
    me: null,
    people: [],
    home: HOME,
    claudePath: extra?.claudePath === undefined ? `${HOME}/.local/bin/claude` : extra.claudePath,
    python3: extra?.python3 ?? true,
    os: extra?.os ?? (extra?.python3 === false ? "unknown" : osOf(host)),
    loginDirs,
    loginDir: autoLoginDir(loginDirs),
    ...(extra?.retention === undefined ? {} : { retention: extra.retention }),
  };
}

function fixtureComputers(kind: "empty" | "typical" | "full", now: number): FixtureComputer[] {
  const good = (dir: string, days: number): CloudLoginDir => ({ dir, state: "usable", expiresAt: now + days * DAY_MS });
  const gpubox: FixtureComputer = {
    computer: { id: "gpubox", name: "gpubox", ssh: "dev@100.64.0.10", claudeConfigDir: null, me: null, roster: null },
    // 保留天数已调长（≥ 365）：卡上不提示
    probe: okProbe("gpubox", [good(`${HOME}/.config/orca/claude-profiles/main/home`, 21), { dir: `${HOME}/.claude`, state: "expired", expiresAt: now - 3 * DAY_MS }], {
      retention: { dir: `${HOME}/.config/orca/claude-profiles/main/home`, days: 3650 },
    }),
  };
  const labbox: FixtureComputer = {
    computer: { id: "labbox", name: "labbox", ssh: "dev@labbox", claudeConfigDir: null, me: null, roster: null },
    // Claude Code 默认的 30 天：卡上提示，给改成 3650 的命令
    probe: okProbe("labbox", [good(`${HOME}/.claude`, 9)], { retention: { dir: `${HOME}/.claude`, days: "default" } }),
  };
  if (kind === "empty") return [];
  if (kind === "typical") return [gpubox, labbox];
  return [
    gpubox,
    labbox,
    {
      computer: { id: "gpu-lab", name: "gpu-lab", ssh: "dev@gpu-lab", claudeConfigDir: null, me: null, roster: null },
      probe: { reachable: false, reason: "timeout", detail: "ssh: connect to host gpu-lab port 22: Operation timed out" },
    },
    {
      computer: { id: "mac-mini", name: "mac-mini", ssh: "alex@mac-mini", claudeConfigDir: null, me: null, roster: null },
      // 写明了 14 天、登录目录不在家目录下 .claude 的位置：命令里写这个目录的绝对路径
      probe: okProbe("mac-mini", [{ dir: "/Users/alex/.claude", state: "expired", expiresAt: now - 2 * DAY_MS }], {
        retention: { dir: "/Users/alex/.claude", days: 14 },
      }),
    },
    {
      // 我是成员、可以邀请（列表行上有「邀请同事」）；一切正常
      computer: { id: "studio", name: "studio", ssh: "dev@studio", claudeConfigDir: null, me: null, roster: null },
      probe: okProbe("studio", [good("/home/dev/.claude", 30)]),
    },
    {
      computer: { id: "render-box", name: "render-box", ssh: "render@10.0.0.42", claudeConfigDir: null, me: null, roster: null },
      // 全新的互联电脑：名册是空的，起名时没有「这是我」可选
      // settings.json 读不懂：中性的一行，不给命令
      // 没有 .credentials.json（登录在钥匙串 / 环境变量里）：登录一行是中性的「看不出」，照样能发话
      probe: okProbe("render-box", [{ dir: "/home/render/.claude", state: "unknown", expiresAt: null }], { retention: { dir: "/home/render/.claude", days: "unknown" } }),
    },
    {
      computer: { id: "nas", name: "nas", ssh: "admin@nas.local", claudeConfigDir: null, me: null, roster: null },
      probe: okProbe("nas", [], { claudePath: null, python3: false }),
    },
    {
      computer: { id: "lab-pc", name: "lab-pc", ssh: "dev@192.168.1.20", claudeConfigDir: null, me: null, roster: null },
      probe: okProbe("lab-pc", [good("/home/dev/.claude", 30)]),
    },
    {
      computer: { id: "nuc", name: "nuc", ssh: "dev@nuc.lan", claudeConfigDir: null, me: null, roster: null },
      probe: okProbe("nuc", [good("/home/dev/.claude", 30)]),
    },
  ];
}

/** 地址里的主机（不带用户与端口） */
function hostOf(ssh: string): string {
  const parsed = parseSshAddress(ssh);
  if (parsed.ok) return parsed.address.host;
  return ssh.includes("@") ? ssh.slice(ssh.indexOf("@") + 1) : ssh;
}

/** 地址里的端口（没写是 22） */
function portOf(ssh: string): number {
  const parsed = parseSshAddress(ssh);
  return (parsed.ok ? parsed.address.port : null) ?? 22;
}

/** known_hosts 里认这台的名字：同 OpenSSH，非 22 端口记成 [主机]:端口（确认过的按它记） */
function knownNameOf(ssh: string): string {
  const port = portOf(ssh);
  return port === 22 ? hostOf(ssh) : `[${hostOf(ssh)}]:${String(port)}`;
}

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** 合成的 ed25519 公钥本体（由种子定，形状与真的一样：线格式、32 字节） */
function syntheticEd25519(seed: string): string {
  return Buffer.concat([field(Buffer.from("ssh-ed25519")), field(createHash("sha256").update(seed).digest())]).toString("base64");
}

/** 一台主机的合成主机指纹（ed25519 那把）：添加时第一次连读出来的就是它，邀请消息里也有它 */
function fixtureHostFingerprint(host: string): string {
  return sshFingerprint(syntheticEd25519(`host:${host}`));
}

/** 一台主机的全部合成主机密钥指纹（邀请消息里写这三个）：ed25519 在前，另两把只是「别的类型」 */
function fixtureHostFingerprints(host: string): CloudHostFingerprints {
  return [
    { type: "ssh-ed25519", fingerprint: fixtureHostFingerprint(host) },
    { type: "ecdsa-sha2-nistp256", fingerprint: sshFingerprint(syntheticEd25519(`host-ecdsa:${host}`)) },
    { type: "ssh-rsa", fingerprint: sshFingerprint(syntheticEd25519(`host-rsa:${host}`)) },
  ];
}

/** waitkey：第一次探测之后这么久才「被对方加上」 */
const WAITKEY_MS = 20_000;

/** 交换版本串时超时：Windows 自带 OpenSSH 9.5 在慢而丢包的线路上打出来的两行 */
function bannerTimeout(host: string, port: number): string {
  return `Connection timed out during banner exchange\nConnection to ${host} port ${String(port)} timed out`;
}

/** portbox 只在这个端口上有 ssh */
const PORTBOX_PORT = 2201;

/** 示例数据里「本机的 known_hosts」（只出现在原话里，从不读写） */
const FIXTURE_KNOWN_HOSTS = "/Users/alex/.ssh/known_hosts";

/** 慢线路上一次模拟的 ssh 停多久（界面上看得到「正在连」与等久了补的那一句） */
const SLOW_ATTEMPT_MS = 10_000;

function draftProbe(draft: CloudComputerDraft, trusted: ReadonlySet<string>): CloudProbe {
  const user = draft.ssh.includes("@") ? draft.ssh.slice(0, draft.ssh.indexOf("@")) : "";
  const host = hostOf(draft.ssh);
  const port = portOf(draft.ssh);
  // 拒绝连接在登录之前（TCP 就没连上）
  if (host.includes("portbox") && port !== PORTBOX_PORT) {
    return { reachable: false, reason: "refused", detail: `ssh: connect to host ${host} port ${String(port)}: Connection refused` };
  }
  if (user === "alice" || host.includes("nokey") || host.includes("nolocalkey")) {
    return { reachable: false, reason: "no-key", detail: `${draft.ssh}: Permission denied (publickey).` };
  }
  if (host.includes("changedhost")) {
    return {
      reachable: false,
      reason: "host-key-changed",
      detail: `@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nHost key verification failed.`,
    };
  }
  if (host.includes("truststuck") || ((host.includes("newhost") || host.includes("trustfails") || host.includes("recheckmiss")) && !trusted.has(knownNameOf(draft.ssh)))) {
    return { reachable: false, reason: "host-key", detail: `No ED25519 host key is known for ${host} and you have requested strict checking.\nHost key verification failed.` };
  }
  if (host.includes("deadlink")) return { reachable: false, reason: "timeout", detail: bannerTimeout(host, port) };
  if (host.includes("nohost")) return { reachable: false, reason: "not-found", detail: `ssh: Could not resolve hostname ${host}: nodename nor servname provided, or not known` };
  if (host.includes("old")) return { reachable: false, reason: "timeout", detail: `ssh: connect to host ${host} port ${String(port)}: Operation timed out` };
  const now = Date.now();
  const usable: CloudLoginDir = { dir: `${HOME}/.claude`, state: "usable", expiresAt: now + 14 * DAY_MS };
  const retention: CloudRetention = { dir: `${HOME}/.claude`, days: "default" };
  if (host.includes("macnopython")) return okProbe(host, [], { python3: false, os: "macos" });
  if (host.includes("nopython")) return okProbe(host, [], { python3: false });
  if (host.includes("macunknown")) return okProbe(host, [{ dir: `${HOME}/.claude`, state: "unknown", expiresAt: null }], { retention, os: "macos" });
  if (host.includes("noclaude")) return okProbe(host, [usable], { claudePath: null, retention });
  if (host.includes("expired")) return okProbe(host, [{ dir: `${HOME}/.claude`, state: "expired", expiresAt: now - 2 * DAY_MS }], { retention });
  if (host.includes("unknownlogin")) return okProbe(host, [{ dir: `${HOME}/.claude`, state: "unknown", expiresAt: null }], { retention });
  return okProbe(host, [usable], { retention });
}

const LIGHT_DIRS = ["datasets", "ddpm-generalization-theory", "game-dev", "generative-models", "notes", "orbita", "papers", "private", "scratch", "thesis-figures"];

export class RemoteSetupFixture {
  private readonly computers: FixtureComputer[];
  private seq = 0;
  private readonly scene: RemoteFixtureScene;
  /** 共享着的本地工作区（本地工作区 id → 状态） */
  private readonly linkViews = new Map<string, CloudLinkView>();
  private readonly onLinks: (views: CloudLinkView[]) => void;
  /** 确认过主机指纹的主机（newhost 一类：确认之后再连就通了） */
  private readonly trustedHosts = new Set<string>();
  /** 读出来等确认的主机密钥：token → known_hosts 里的名字与这一把的指纹 */
  private readonly pendingHostKeys = new Map<string, { name: string; fingerprint: string }>();
  /** waitkey 一类：主机 → 第一次探测的时刻 */
  private readonly waitKeySince = new Map<string, number>();
  private readonly now: () => number;
  /** 本机的合成密钥：有一把 / 还没有（连过 nolocalkey 之后）/ 刚生成的 */
  private localKey: "present" | "gone" | "generated" = "present";
  /** 每台互联电脑上 authorized_keys 里的钥（「类型 本体」） */
  private readonly authorized = new Map<string, Set<string>>();
  /** 问登录方式问到第几轮（主机 → 轮次与上一次问的时间）：一秒内连着问的算同一轮（开发模式下页面一打开会问两遍） */
  private readonly authAsked = new Map<string, { round: number; at: number }>();
  /** 中转站草稿（互联电脑 id → 三格） */
  private readonly drafts = new Map<string, CloudRelayDraft>();

  constructor(
    scene: RemoteFixtureScene,
    kind: "empty" | "typical" | "full" | null,
    onLinks: (views: CloudLinkView[]) => void = () => undefined,
    now: () => number = () => Date.now(),
  ) {
    this.now = now;
    this.scene = scene;
    this.computers = fixtureComputers(kind ?? (scene === "full" ? "full" : "typical"), Date.now());
    this.onLinks = onLinks;
  }

  links(): CloudLinkView[] {
    return [...this.linkViews.values()];
  }

  /** 这台此刻的探测结果：gpubox 断开的那段时间（offline 场景 / ORBITA_REMOTE_FIXTURE_OFFLINE）一律连不上 */
  private probeOf(entry: FixtureComputer): CloudProbe {
    if (!fixtureHostOffline(this.scene, entry.computer.name, Date.now())) return entry.probe;
    return { reachable: false, reason: "timeout", detail: FIXTURE_TIMEOUT };
  }

  /** 共享：只演状态（同步中 → 已同步 / 传不上去），什么都不传 */
  link(args: CloudLinkArgs): CloudLinkResult {
    if (this.linkViews.has(args.localWorkspaceId)) return { ok: false, failure: "already-linked", detail: "already shared" };
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = entry.computer.name;
    if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    const target = remoteFixture(this.scene, Date.now()).workspaces.find((w) => w.host === host && w.id === args.cloudWorkspaceId);
    if (target === undefined) return { ok: false, failure: "unknown-workspace", detail: args.cloudWorkspaceId };
    this.linkViews.set(args.localWorkspaceId, {
      localWorkspaceId: args.localWorkspaceId,
      computerId: entry.computer.id,
      computerName: host,
      cloudWorkspaceId: target.id,
      cloudWorkspaceName: target.name,
      state: "syncing",
      syncedAt: null,
      pendingSessions: 3,
      rejectedSessions: 0,
      failure: null,
    });
    this.settle(args.localWorkspaceId);
    return { ok: true };
  }

  /** 停止共享：传不上去的那条演「记着、连上再删」，其余当场删掉 */
  unlink(args: CloudUnlinkArgs): CloudUnlinkResult {
    const view = this.linkViews.get(args.localWorkspaceId);
    if (view === undefined) return { ok: true, deleted: true };
    if (view.state === "failing" || view.state === "pending-unlink" || fixtureHostOffline(this.scene, view.computerName, Date.now())) {
      this.linkViews.set(args.localWorkspaceId, { ...view, state: "pending-unlink", failure: null, pendingSessions: 0 });
      this.emitLinks();
      return { ok: true, deleted: false };
    }
    this.linkViews.delete(args.localWorkspaceId);
    this.emitLinks();
    return { ok: true, deleted: true };
  }

  /** 立即同步：再演一遍同步中 → 结果 */
  syncNow(args: CloudUnlinkArgs): void {
    const view = this.linkViews.get(args.localWorkspaceId);
    if (view === undefined || view.state === "pending-unlink" || view.state === "target-missing") return;
    this.linkViews.set(args.localWorkspaceId, { ...view, state: "syncing", failure: null });
    this.settle(args.localWorkspaceId);
  }

  private settle(localWorkspaceId: string): void {
    this.emitLinks();
    setTimeout(() => {
      const view = this.linkViews.get(localWorkspaceId);
      if (view === undefined || view.state !== "syncing") return;
      const failing = view.cloudWorkspaceId === fixtureWorkspaceId(HOST, GAME);
      this.linkViews.set(
        localWorkspaceId,
        failing
          ? {
              ...view,
              state: "failing",
              failure: { reason: "offline", unreachable: "timeout", detail: `ssh: connect to host ${view.computerName} port 22: Operation timed out` },
            }
          : // 共享到 fixture 里新建的共享工作区：演一条会话被助手确定性地拒收（隔离，其余照传；立即同步再试还是被拒）
            { ...view, state: "synced", syncedAt: Date.now(), pendingSessions: 0, rejectedSessions: FIXTURE_ADDED.some((w) => w.id === view.cloudWorkspaceId) ? 1 : 0 },
      );
      this.emitLinks();
    }, 1200).unref();
  }

  private emitLinks(): void {
    this.onLinks(this.links());
  }

  get(): CloudSettings {
    return { computers: this.computers.map((c) => ({ ...c.computer, me: identityOf(c.computer.name).local, roster: rosterOf(c.computer.name) })) };
  }

  add(draft: CloudComputerDraft): CloudSettings {
    this.seq += 1;
    const id = `${draft.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40) || "cloud"}-${this.seq}`;
    this.computers.push({ computer: { id, name: draft.name.trim(), ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, me: null, roster: null }, probe: draftProbe(draft, this.trustedHosts) });
    if (hostOf(draft.ssh).includes("teambox")) {
      // 名册里已经有人：Alex Lin（我在另一台设备上起的）与 Sam Lee——演查重与「这是我」
      FIXTURE_IDENTITIES.set(draft.name.trim(), fixtureIdentity(null, [SAM, ME], { managers: [SAM] }));
    }
    return this.get();
  }

  update(next: CloudComputerUpdate): CloudSettings {
    const at = this.computers.find((c) => c.computer.id === next.id);
    if (at !== undefined) {
      const sshChanged = at.computer.ssh !== next.ssh;
      at.computer = { id: next.id, name: next.name.trim(), ssh: next.ssh, claudeConfigDir: next.claudeConfigDir, me: null, roster: null };
      if (sshChanged) at.probe = draftProbe(next, this.trustedHosts);
      if (at.probe.reachable) {
        const dir = next.claudeConfigDir;
        const chosen = dir === null ? autoLoginDir(at.probe.loginDirs) : (at.probe.loginDirs.find((d) => d.dir === dir) ?? null);
        at.probe = { ...at.probe, loginDir: chosen };
      }
    }
    return this.get();
  }

  remove(id: string): CloudSettings {
    const index = this.computers.findIndex((c) => c.computer.id === id);
    if (index >= 0) {
      // 同真实一支：移除只丢本机记着的「我在这台上是谁」，名册不动（认领错了的退路：移除再添加 = 重新起名）
      identityOf(this.computers[index]?.computer.name ?? "").local = null;
      this.computers.splice(index, 1);
      // 同真实一支：共享到它的本地工作区在本机停止上传（关联丢掉），互联电脑上的副本不动
      for (const [local, view] of this.linkViews) if (view.computerId === id) this.linkViews.delete(local);
      this.emitLinks();
    }
    return this.get();
  }

  /** 起名 / 改名：名册里查重（同助手口径），新身份的 id 随机生成 */
  setName(args: CloudSetNameArgs): CloudNameResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    if (!probe.python3) return { ok: false, failure: "invalid", detail: "python3: command not found" };
    const identity = identityOf(entry.computer.name);
    const name = args.name.trim();
    const id = identity.local?.id ?? randomBytes(16).toString("hex");
    for (const [otherId, otherName] of identity.people) {
      if (otherId !== id && personNameKey(otherName) === personNameKey(name)) {
        return { ok: false, failure: "taken", detail: `name already taken on this linked computer: ${otherName}` };
      }
    }
    identity.people.set(id, name);
    // 第一个起名的人是管理员（同助手）
    if (identity.managers.size === 0) identity.managers.add(id);
    identity.local = { id, name };
    return { ok: true, settings: this.get() };
  }

  /** 改名册前的共同检查（同助手的 mark-set / person-remove）：连得上、我起了名、那个人在名册里 */
  private rosterTarget(computerId: string, personId: string): { host: string; identity: FixtureIdentity } | Extract<CloudSetMarkResult, { ok: false }> {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = entry.computer.name;
    if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    const identity = identityOf(host);
    const me = meOn(host);
    // 同助手：只听此刻的管理员（防过期的界面）
    if (me !== null && !identity.managers.has(me)) return { ok: false, failure: "not-manager", detail: "you are no longer a manager on this linked computer" };
    if (!identity.people.has(personId)) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
    return { host, identity };
  }

  /** 设上 / 去掉一个标记：同助手 mark-set（取消最后一位管理员拒；点的人此刻不是管理员拒；两个标记互不牵连） */
  setMark(args: CloudSetMarkArgs): CloudSetMarkResult {
    const target = this.rosterTarget(args.computerId, args.personId);
    if ("ok" in target) return target;
    const marks = args.mark === "manager" ? target.identity.managers : target.identity.invite;
    if (args.value) marks.add(args.personId);
    else if (marks.has(args.personId)) {
      if (args.mark === "manager" && marks.size <= 1) return { ok: false, failure: "last-manager", detail: "a linked computer needs at least one manager" };
      marks.delete(args.personId);
    }
    return { ok: true, settings: this.get(), people: membersOf(target.host) };
  }

  /** 移除一个人：同助手 person-remove（不能移除自己与最后一位管理员）；记着公钥的「删了 1 行」，没记的说没记过 */
  removePerson(args: CloudRemovePersonArgs): CloudRemovePersonResult {
    const target = this.rosterTarget(args.computerId, args.personId);
    if ("ok" in target) return target;
    const { identity } = target;
    if (args.personId === meOn(target.host)) return { ok: false, failure: "self", detail: "you cannot remove yourself" };
    if (identity.managers.has(args.personId) && identity.managers.size <= 1) {
      return { ok: false, failure: "last-manager", detail: "a linked computer needs at least one manager" };
    }
    const name = identity.people.get(args.personId) ?? "";
    identity.people.delete(args.personId);
    identity.managers.delete(args.personId);
    identity.invite.delete(args.personId);
    identity.former.set(args.personId, name);
    const keyed = identity.keyed.delete(args.personId);
    return { ok: true, settings: this.get(), people: membersOf(target.host), keys: keyed ? { state: "deleted", count: 1 } : { state: "none-recorded" } };
  }

  /**
   * 起好名字才加上（同真实一支 addNamed）：这个地址加过了回 invalid；先按草稿探测（连不上 / 没有 python3 不加），
   * 起名查重同 setName、认领要在名册里；成功才进名单。显示名重了加 -2
   */
  addNamed(args: CloudAddNamedArgs): CloudNameResult {
    const { draft } = args;
    if (this.computers.some((c) => sameSshAddress(c.computer.ssh, draft.ssh))) return { ok: false, failure: "invalid", detail: `${draft.ssh} is already added` };
    const probe = this.probe({ draft });
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    if (!probe.python3) return { ok: false, failure: "invalid", detail: "python3: command not found" };
    const people = new Map(probe.people.map((p) => [p.id, p.name]));
    const managers = probe.people.filter((p) => p.manager).map((p) => ({ id: p.id, name: p.name }));
    let me: CloudPerson;
    if ("name" in args.identity) {
      const name = args.identity.name.trim();
      const clash = [...people.values()].find((other) => personNameKey(other) === personNameKey(name));
      if (clash !== undefined) return { ok: false, failure: "taken", detail: `name already taken on this linked computer: ${clash}` };
      me = { id: randomBytes(16).toString("hex"), name };
    } else {
      const name = people.get(args.identity.personId);
      if (name === undefined) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
      me = { id: args.identity.personId, name };
    }
    people.set(me.id, me.name);
    const taken = new Set(this.computers.map((c) => c.computer.name));
    let displayName = draft.name.trim();
    for (let n = 2; taken.has(displayName); n += 1) displayName = `${draft.name.trim().slice(0, 40 - String(n).length - 1)}-${String(n)}`;
    this.seq += 1;
    const id = `${displayName.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40) || "cloud"}-${this.seq}`;
    // 同助手：第一个起名的人是管理员；起名 / 认领时报上本机公钥，名册里为我记着钥匙
    const roster = [...people.entries()].map(([id, name]) => ({ id, name }));
    FIXTURE_IDENTITIES.set(displayName, fixtureIdentity(me, roster, { managers: managers.length === 0 ? [me] : managers, keyed: [me] }));
    this.computers.push({ computer: { id, name: displayName, ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, me: null, roster: null }, probe });
    return { ok: true, settings: this.get() };
  }

  /** 「这是我」：认领名册里已有的一条 */
  adopt(args: CloudAdoptArgs): CloudNameResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const identity = identityOf(entry.computer.name);
    const name = identity.people.get(args.personId);
    if (name === undefined) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
    identity.local = { id: args.personId, name };
    return { ok: true, settings: this.get() };
  }

  probe(args: CloudProbeArgs): CloudProbe {
    if ("draft" in args) {
      const host = hostOf(args.draft.ssh);
      // 连过 nolocalkey：本机「还没有密钥」，直到生成一把
      if (host.includes("nolocalkey") && this.localKey === "present") this.localKey = "gone";
      const probe = draftProbe(args.draft, this.trustedHosts);
      if (host.includes("waitkey") && (probe.reachable || probe.reason === "no-key")) {
        // 过了主机指纹这一关才开始算：第一次到这里之后 20 秒内对方「还没加上」
        const since = this.waitKeySince.get(host) ?? this.now();
        this.waitKeySince.set(host, since);
        if (this.now() - since < WAITKEY_MS) return { reachable: false, reason: "no-key", detail: `${args.draft.ssh}: Permission denied (publickey).` };
      }
      // teambox：名册里已经有人（我在另一台设备上起的 Alex Lin 与 Sam Lee），草稿探测就带着，起名时可以认领
      if (probe.reachable && host.includes("teambox")) {
        const people = [ME, SAM].map((p) => ({ id: p.id, name: p.name, manager: p.id === SAM.id, mayInvite: false, hasKey: false }));
        return { ...probe, people: people.sort((a, b) => a.name.localeCompare(b.name)) };
      }
      return probe;
    }
    const entry = this.computers.find((c) => c.computer.id === args.id);
    if (entry === undefined) return { reachable: false, reason: "unknown", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable || !probe.python3) return probe;
    const host = entry.computer.name;
    const me = meOn(host);
    return {
      ...probe,
      me: me === null ? null : { id: me, name: identityOf(host).people.get(me) ?? "" },
      people: membersOf(host),
      route: FIXTURE_ROUTES.get(host) ?? null,
    };
  }

  /**
   * 设置页的探测（IPC 走这里）：地址里带 slowlink / deadlink 的（草稿，或已保存的那台）先过一遍模拟的 ssh（每条停 attemptMs）。
   * 同真实一支：人手点的走 patientExecutor（超时再试一次）；automatic（打开页面时自己测的那一次）只跑一条、不再试——
   * slowlink 的第一条就超时，所以打开页面时它的卡说连不上，点「再试一次」才通；deadlink 停一条的工夫就说连不上。
   * 其余直接同 probe
   */
  async userProbe(args: CloudProbeArgs, attemptMs = SLOW_ATTEMPT_MS): Promise<CloudProbe> {
    const ssh = "draft" in args ? args.draft.ssh : this.computers.find((c) => c.computer.id === args.id)?.computer.ssh;
    const host = ssh === undefined ? "" : hostOf(ssh);
    if (ssh === undefined || (!host.includes("slowlink") && !host.includes("deadlink"))) return this.probe(args);
    let tries = 0;
    const simulated = async (): Promise<SshExecResult> => {
      tries += 1;
      await new Promise((resolve) => setTimeout(resolve, attemptMs));
      if (host.includes("deadlink") || tries === 1) return { code: 255, stdout: "", stderr: bannerTimeout(host, portOf(ssh)), timedOut: false, spawnError: null };
      return { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null };
    };
    const exec = args.automatic === true ? simulated : patientExecutor(simulated);
    const result = await exec({ target: ssh, command: "true", timeoutMs: 20_000 });
    if (isConnectTimeout(result)) return { reachable: false, reason: cloudUnreachableOf(result), detail: result.stderr.trim() };
    return this.probe(args);
  }

  localKeys(): CloudPublicKey[] {
    if (this.localKey === "gone") return [];
    const seed = this.localKey === "generated" ? "local:generated" : "local:present";
    return [{ file: "id_ed25519.pub", line: `ssh-ed25519 ${syntheticEd25519(seed)} alex@laptop` }];
  }

  generateKey(): CloudGenerateKeyResult {
    if (this.localKey !== "gone") return { ok: false, failure: "exists", detail: "~/.ssh/id_ed25519 already exists" };
    this.localKey = "generated";
    const key = this.localKeys()[0];
    return key === undefined ? { ok: false, failure: "failed", detail: "no key" } : { ok: true, key };
  }

  hostKeyScan(ssh: string): CloudHostKeyScan {
    const host = hostOf(ssh);
    if (host.includes("changedhost")) return { ok: false, failure: "changed", detail: "this computer already knows a different host key for " + host };
    const token = randomBytes(16).toString("hex");
    const fingerprint = fixtureHostFingerprint(host);
    // 记的是 known_hosts 里的名字（非 22 端口是 [主机]:端口）；指纹只看主机（同一台机器、同一把钥）
    this.pendingHostKeys.set(token, { name: knownNameOf(ssh), fingerprint });
    return { ok: true, key: { token, type: "ssh-ed25519", fingerprint } };
  }

  /** 同真实一支：给了 expected 就拿读出来的那一把的指纹逐字比，对不上什么都不记 */
  hostKeyTrust(token: string, expected?: readonly string[]): CloudHostKeyTrustResult {
    const entry = this.pendingHostKeys.get(token);
    if (entry === undefined) return { ok: false, failure: "expired", detail: "read the host key again" };
    this.pendingHostKeys.delete(token);
    if (expected !== undefined && !expected.includes(entry.fingerprint)) return { ok: false, failure: "mismatch", detail: mismatchDetail(entry.fingerprint, expected) };
    const host = entry.name;
    if (host.includes("trustfails")) return { ok: false, failure: "failed", detail: `EACCES: permission denied, open '${FIXTURE_KNOWN_HOSTS}'` };
    this.trustedHosts.add(host);
    // truststuck：写进去了、核对没找到，接着连还是第一次连（draftProbe 不看 trustedHosts）；recheckmiss：核对没找到，接着连通了
    if (host.includes("truststuck") || host.includes("recheckmiss")) return { ok: true, recheck: notFoundAfterWrite(host, FIXTURE_KNOWN_HOSTS, "") };
    return { ok: true };
  }

  /**
   * 本机早就记着的主机按邀请核对（同真实一支：记着的每一把都在邀请里才一致）。示例里本机记着的是 ed25519 那一把：
   * 没确认过的 newhost 一类本来就没记着；主机名里带 norecord → 读不出记着的是哪一把（unknown，照旧算以前确认过）
   */
  hostKeyRecorded(ssh: string, expected: readonly string[]): CloudHostKeyRecorded {
    if (expected.length === 0) return { kind: "mismatch", detail: "the invitation lists no host fingerprint" };
    const host = hostOf(ssh);
    const name = knownNameOf(ssh);
    const neverTrusted = (host.includes("newhost") || host.includes("trustfails") || host.includes("recheckmiss")) && !this.trustedHosts.has(name);
    if (host.includes("norecord") || neverTrusted) return { kind: "unknown", detail: `found no readable host key recorded for ${name}` };
    const recorded = fixtureHostFingerprint(host);
    if (expected.includes(recorded)) return { kind: "match" };
    return { kind: "mismatch", detail: [`host key this computer has recorded for ${name}: ${recorded}`, ...expected.map((fp) => `fingerprint in the invitation: ${fp}`)].join("\n") };
  }

  /** 邀请同事：同真实一支的口径——已有（按「类型 本体」）回 added=false */
  authorizeKey(args: CloudAuthorizeKeyArgs): CloudAuthorizeKeyResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    if (!probe.python3) return { ok: false, failure: "invalid", detail: "python3: command not found" };
    const [type = "", body = ""] = args.key.split(" ");
    const keys = this.authorized.get(entry.computer.id) ?? new Set<string>();
    this.authorized.set(entry.computer.id, keys);
    if (keys.has(`${type} ${body}`)) return { ok: true, added: false };
    keys.add(`${type} ${body}`);
    return { ok: true, added: true };
  }

  hostFingerprints(computerId: string): CloudHostFingerprints {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return [];
    const probe = this.probeOf(entry);
    if (!probe.reachable || !probe.python3) return [];
    return fixtureHostFingerprints(hostOf(entry.computer.ssh));
  }

  /** 定线路：同助手 route-set（只听此刻的管理员）；中转站的地址是 <地址里的用户>@<中转站>:<端口> */
  setRoute(computerId: string, choice: { kind: "direct" | "tailscale"; address: string } | { kind: "relay"; relay: CloudRelay }): CloudRouteSetResult {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = entry.computer.name;
    const me = meOn(host);
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    if (!identityOf(host).managers.has(me)) return { ok: false, failure: "not-manager", detail: "you are no longer a manager on this linked computer" };
    const parsed = parseSshAddress(entry.computer.ssh);
    const user = parsed.ok ? (parsed.address.user ?? "dev") : "dev";
    const route: CloudRoute =
      choice.kind === "relay" ? { kind: "relay", address: `${user}@${choice.relay.host}:${String(choice.relay.port)}`, relay: { ...choice.relay } } : { ...choice };
    FIXTURE_ROUTES.set(host, route);
    return { ok: true, settings: this.get(), route };
  }

  /**
   * 密码登录关了没有：lab-pc 第一轮问是还开着（publickey,password），之后再问就关了（演「照着命令关掉、再查一次」）；
   * gpubox 问不出来；其余只收密钥。record = false：「试一次」自己先问的那一下，不算一轮
   */
  authMethods(computerId: string, record = true): CloudAuthMethods {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { state: "unknown", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { state: "unknown", detail: probe.detail };
    const host = entry.computer.name;
    const now = Date.now();
    const last = this.authAsked.get(host);
    const round = last === undefined ? 0 : now - last.at > 1000 ? last.round + 1 : last.round;
    if (record) this.authAsked.set(host, { round, at: now });
    if (host === "lab-pc" && round === 0) return { state: "on", methods: ["publickey", "password"] };
    if (host === HOST) return { state: "unknown", detail: `Connection closed by ${hostOf(entry.computer.ssh)} port 22` };
    return { state: "off", methods: ["publickey"] };
  }

  /**
   * 从中转站连一次：中转站地址里带 refuse → 连接被拒；silent → 没有回应；nohost → 名字解析不了；other → 对面不是这台；
   * 其余对上了，线路存成中转站。同真的一支：这台还收密码登录时不试
   */
  relayTest(computerId: string, relay: CloudRelay): CloudRelayTestResult {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { outcome: "failed", detail: "no such computer" };
    const auth = this.authMethods(computerId, false);
    if (auth.state === "on") return { outcome: "password-on", detail: `this linked computer still accepts: ${auth.methods.join(", ")}` };
    const at = `${relay.host} port ${String(relay.port)}`;
    if (relay.host.includes("refuse")) return { outcome: "refused", detail: `ssh: connect to host ${at}: Connection refused` };
    if (relay.host.includes("silent")) return { outcome: "timeout", detail: `ssh: connect to host ${at}: Operation timed out` };
    if (relay.host.includes("nohost")) return { outcome: "not-found", detail: `ssh: Could not resolve hostname ${relay.host}: Name or service not known` };
    const own = fixtureHostFingerprints(hostOf(entry.computer.ssh));
    if (relay.host.includes("other")) {
      const stranger = fixtureHostFingerprint(`relay:${relay.host}`);
      return { outcome: "mismatch", detail: [`host key at ${relay.host}:${String(relay.port)}: ${stranger} (ssh-ed25519)`, ...own.map((k) => `host key of this linked computer: ${k.fingerprint} (${k.type})`)].join("\n") };
    }
    const saved = this.setRoute(computerId, { kind: "relay", relay });
    if (!saved.ok) return { outcome: "save-failed", detail: `${saved.failure}: ${saved.detail}` };
    this.drafts.delete(computerId);
    return { outcome: "match", settings: saved.settings, route: saved.route };
  }

  relayDrafts(): CloudRelayDrafts {
    return Object.fromEntries(this.drafts);
  }

  saveRelayDraft(computerId: string, draft: CloudRelayDraft): CloudRelayDrafts {
    this.drafts.set(computerId, { host: draft.host, port: draft.port, account: draft.account, sshPort: draft.sshPort ?? "" });
    return this.relayDrafts();
  }

  listDirs(args: CloudListDirsArgs): CloudListDirsResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    const probe = entry === undefined ? null : this.probeOf(entry);
    if (entry === undefined || probe === null || !probe.reachable) {
      return { ok: false, failure: "offline", detail: probe !== null && !probe.reachable ? probe.detail : "no such computer" };
    }
    const path = args.path ?? HOME;
    if (path === "/root" || path === `${HOME}/private`) return { ok: false, failure: "permission", detail: `ls: cannot open directory '${path}': Permission denied` };
    const host = entry.computer.name;
    const registered = new Set(remoteFixture(this.scene, Date.now()).workspaces.filter((w) => w.host === host).map((w) => w.dir));
    let names: string[];
    if (path === HOME) names = LIGHT_DIRS;
    else if (path === `${HOME}/datasets`) names = Array.from({ length: 320 }, (_, i) => `run-${String(i + 1).padStart(3, "0")}`);
    else if (path === "/") names = ["home", "opt", "srv", "tmp"];
    else if (path === "/home") names = ["dev", "sam"];
    else names = ["src", "results", "figs"];
    const truncated = names.length > 200;
    const dirs = names.slice(0, 200).map((name) => {
      const full = `${path === "/" ? "" : path}/${name}`;
      return { name, registered: registered.has(full) || registered.has(full.replace(`${HOME}/`, "/home/shared/")) };
    });
    return { ok: true, path, dirs, truncated };
  }

  addWorkspace(args: CloudAddWorkspaceArgs): CloudWorkspaceResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = entry.computer.name;
    if (remoteFixture(this.scene, Date.now()).workspaces.some((w) => w.host === host && w.dir === args.dir)) {
      return { ok: false, failure: "duplicate", detail: args.dir };
    }
    if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    FIXTURE_ADDED.push({ id: fixtureWorkspaceId(host, args.dir), host, dir: args.dir, name: args.name.trim(), me: meOn(host), connection: { status: "online", syncedAt: Date.now() }, sessions: [], notes: NO_NOTES });
    return { ok: true };
  }

  removeWorkspace(args: CloudRemoveWorkspaceArgs): CloudWorkspaceResult {
    if (fixtureHostOffline(this.scene, args.host, Date.now())) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT };
    const added = FIXTURE_ADDED.findIndex((w) => w.host === args.host && w.dir === args.dir);
    if (added >= 0) FIXTURE_ADDED.splice(added, 1);
    else FIXTURE_REMOVED.add(`${args.host}\u0000${args.dir}`);
    // 共享到它的本地工作区：目标没了，不再上传（同真实一支的 target-missing）
    const gone = fixtureWorkspaceId(args.host, args.dir);
    for (const [id, view] of this.linkViews) {
      if (view.cloudWorkspaceId === gone && view.state !== "pending-unlink") this.linkViews.set(id, { ...view, state: "target-missing", failure: null });
    }
    this.emitLinks();
    return { ok: true };
  }
}

// ———————————— 头像图（合成数据） ————————————
//
// Sam Lee 有一张图（下面在代码里画的抽象图案，不是照片），jordan、周航没有，画首字。我的图只在内存里：
// 选图器在合成数据上照样能走完（选、换、去掉），重启就没了；绝不连真的互联电脑。

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** 96×96 的 RGB PNG：斜向渐变的底上两个叠着的圆 */
function abstractPicturePng(): Buffer {
  const size = 96;
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      const t = (x + y) / (2 * size);
      let rgb = [Math.round(40 + 60 * t), Math.round(90 + 80 * t), Math.round(150 + 70 * t)];
      if ((x - 34) ** 2 + (y - 40) ** 2 < 22 ** 2) rgb = [240, 190, 90];
      if ((x - 60) ** 2 + (y - 58) ** 2 < 18 ** 2) rgb = rgb[0] === 240 ? [230, 120, 80] : [250, 245, 235];
      row.set(rgb, 1 + x * 3);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const SAM_PICTURE = abstractPicturePng();

/** 有名册的合成互联电脑（设置页与侧栏里出现的那几台） */
const FIXTURE_PICTURE_HOSTS = [HOST, HOST_ORBITA, "gpu-lab", "mac-mini", "studio"];

export class PersonPicturesFixture {
  private mine: Buffer | null = null;
  private readonly onChange: (pictures: PersonPictures) => void;

  constructor(onChange: (pictures: PersonPictures) => void) {
    this.onChange = onChange;
  }

  view(): PersonPictures {
    const hosts = new Set([...FIXTURE_PICTURE_HOSTS, ...FIXTURE_IDENTITIES.keys()]);
    const people = [...hosts]
      .filter((host) => identityOf(host).people.has(SAM.id))
      .map((host) => ({ host, personId: SAM.id, bytes: SAM_PICTURE }));
    return { mine: this.mine, people };
  }

  setMine(bytes: Uint8Array): PersonPictureResult {
    if (!isPersonPictureBytes(bytes)) return { ok: false, failure: "invalid", detail: "picture must be PNG, JPEG or WebP and at most the size limit" };
    this.mine = Buffer.from(bytes);
    return this.changed();
  }

  clearMine(): PersonPictureResult {
    this.mine = null;
    return this.changed();
  }

  private changed(): PersonPictureResult {
    const pictures = this.view();
    this.onChange(pictures);
    return { ok: true, pictures };
  }
}
