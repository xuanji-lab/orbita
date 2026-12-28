/**
 * ORBITA_REMOTE_FIXTURE=<场景名> 打开的合成数据源：不读真实会话、不连服务器、不碰密钥。
 * 时间都按「现在往前推」造，截图任何时候拍，行尾的「多久没动」都对得上场景。
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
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
  CloudLineReport,
  CloudMember,
  CloudInvitationLine,
  CloudPendingAddition,
  CloudPerson,
  CloudProbe,
  CloudProbeArgs,
  CloudRemoveWorkspaceArgs,
  CloudAttachDirArgs,
  CloudAttachDirResult,
  CloudRemovePersonArgs,
  CloudRemovePersonResult,
  CloudOs,
  CloudAgentTool,
  InstalledAgentId,
  CloudAgentsFound,
  CloudSignInFacts,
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
  CloudInvite,
  CloudInviteCreateResult,
  CloudInviteRedeemResult,
  CloudInviteWithdrawResult,
} from "../../shared/remote-setup.ts";
import { writeBytesAtomic } from "../atomic-write.ts";
import { copyCloudRelayDraft, parseSshAddress, personNameKey, sameSshAddress } from "../../shared/remote-setup.ts";
import type { LineReportOutcome } from "./line-report.ts";
import {
  sameRelayTarget,
  type RelayKeyResult,
  type RelayOpFailure,
  type RelayTunnelInstallResult,
  type RelayTunnelRemoveResult,
  type RelayTunnelReport,
  type RelayTunnelStatusResult,
  type RelayTunnelTarget,
} from "../../shared/remote-relay.ts";
import { LINES_MAX, parseCloudLines, sameLine, type LineAddChoice, type LineEditFailure } from "../../shared/remote-line.ts";
import {
  commentBlockOf,
  noteActionAllowed,
  threadMayMark,
  type NoteAnchor,
  type RemoteCommentPostArgs,
  type RemoteCommentPostResult,
  type RemoteNote,
  type RemoteNoteState,
  type RemoteThreadMarkArgs,
  type RemoteThreadMarkResult,
  type RemoteNotePostArgs,
  type RemoteNotePostResult,
  type RemoteNoteUpdateArgs,
  type RemoteNoteUpdateResult,
  type RemoteNotesSeenArgs,
  type RemoteWorkspaceNotes,
} from "../../shared/remote-notes.ts";
import { NO_NOTES } from "./notes.ts";
import { encodePng, longSweepLines, pictureSessionLines, picturesMirrorRecords, type Rgb } from "./fixture-transcripts.ts";
import { recordsFromClaudeCodeLines } from "./transcript.ts";
import { refFileKey } from "./linked-refs.ts";
import { refKeyOf, withRefFiles } from "../../shared/task-ref.ts";
import { installPercent, type LinkedAgentId, type RemoteAgentInfo, type RunnerInstallState, type RunnerPrepareResult } from "../../shared/remote-agent.ts";
import type { LocalComment } from "../../shared/local-comments.ts";
import type { LinkedSubCard, LinkedSubInfo } from "../../shared/linked-sub.ts";
import { isPersonPictureBytes, type PersonPictureResult, type PersonPictures } from "../../shared/remote-pictures.ts";
import { UNASSIGNED_PROVIDER_ID } from "../../shared/session.ts";
import { sessionOfLinkKey } from "../../shared/cloud-mirror.ts";
import { filesBlockOf } from "../../shared/prompt-attachments.ts";
import { mismatchDetail, notFoundAfterWrite, sshFingerprint, type OfferedHostKey } from "./host-key.ts";
import { freshInviteSecret } from "./invite-keys.ts";
import { cloudUnreachableOf, isConnectTimeout, patientExecutor, type SshExecResult } from "./ssh-exec.ts";
import type { TurnOutcome } from "./turns.ts";
import type { MeHost, MeRename } from "./me-names.ts";
import { offlineWorkspace } from "./source.ts";
import { cloudRefOf, currentCloudRef } from "../../shared/remote-sessions.ts";
import type {
  RemoteAttachedDir,
  RemoteAuthor,
  RemoteOmitted,
  RemoteOtherSession,
  RemoteReadFailure,
  RemoteReadResult,
  RemoteRecord,
  RemoteSendArgs,
  RemoteSendResult,
  RemoteRenameSessionArgs,
  RemoteSessionEditResult,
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
export function fixturePersonId(seed: string): string {
  return createHash("sha1").update(`orbita-remote-fixture-person:${seed}`).digest("hex").slice(0, 32);
}
// 名字是这里的初始值，界面上显示的以 FIXTURE_IDENTITIES 的名册为准（改名即变）。
// 「我」在各台互联电脑上共用同一个合成 id——真实世界里各台的 id 互不相干，fixture 里没必要分开
const ME: RemoteAuthor = { id: fixturePersonId("me"), name: "Alex Lin" };
const SAM: RemoteAuthor = { id: fixturePersonId("sam"), name: "Sam Lee" };
const ZHOU: RemoteAuthor = { id: fixturePersonId("zhou"), name: "周航" };
const JORDAN: RemoteAuthor = { id: fixturePersonId("jordan"), name: "jordan" };
// 论文写作那个工作区里的一大群人：页签多到要横滚；INES 只剩归档副本，NOOR 只在名册里、一条会话都没有
const KAI: RemoteAuthor = { id: fixturePersonId("kai"), name: "Kai" };
const LENA: RemoteAuthor = { id: fixturePersonId("lena"), name: "Lena" };
const THEO: RemoteAuthor = { id: fixturePersonId("theo"), name: "Theo" };
const RUI: RemoteAuthor = { id: fixturePersonId("rui"), name: "Rui" };
const ANING: RemoteAuthor = { id: fixturePersonId("aning"), name: "阿宁" };
const LONG_NAME: RemoteAuthor = { id: fixturePersonId("long-name"), name: "一个名字特别长的合成测试队友" };
const INES: RemoteAuthor = { id: fixturePersonId("ines"), name: "Ines" };
const NOOR: RemoteAuthor = { id: fixturePersonId("noor"), name: "Noor" };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface Row {
  title: string;
  state?: RemoteSessionState;
  ago: number;
  byAgent?: true;
  agent?: RemoteAgentInfo;
  /** 互联电脑上 Orbita 那一轮交给命令行智能体的子会话：发起会话的 fixtureUuid 种子与那一笔 */
  sub?: { parentSeed: string; info: Omit<LinkedSubInfo, "parent"> };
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
    ...(row.agent === undefined ? {} : { agent: row.agent }),
    ...(row.sub === undefined ? {} : { byAgent: true as const, sub: { parent: fixtureUuid(row.sub.parentSeed), ...row.sub.info } }),
  }));
}

const GENERATIVE = "/home/shared/generative-models";
const ORBITA = "/home/shared/orbita";
const GAME = "/home/shared/game-dev";
const HOST_ORBITA = "labbox";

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
  { title: "扫一遍采样超参：3000 组逐组记录", ago: 25 * MIN },
  { title: "看几张采样图，挑出有伪影的", ago: 90 * MIN },
];

const DDPM_SAM: readonly Row[] = [
  { title: "Ablation: remove time embedding, rerun 3 seeds", state: "running", ago: 1 * MIN },
  { title: "把 U-Net 换成 DiT-S，对比泛化差距", state: "running", ago: 2 * MIN },
  { title: "Sweep learning rate for the 50k split", state: "running", ago: 3 * MIN },
  { title: "生成 1 万张样本算最近邻距离", state: "running", ago: 8 * MIN, byAgent: true },
  { title: "Draft section 5 experiments text", state: "waiting", ago: 12 * MIN },
  // 等的是 Sam Lee（只有他能接着聊），不亮橙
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

const DDPM_UNSIGNED: readonly Row[] = [
  { title: "claude -p 'summarize logs/run_0412'", state: "running", ago: 5 * MIN },
  { title: "检查 GPU 占用", ago: 40 * MIN },
  { title: "Resume: fix flaky test", ago: 7 * HOUR },
  { title: "批量重命名 figures", ago: 1 * DAY },
  { title: "Untitled", ago: 2 * DAY },
  { title: "看一下 disk usage", ago: 5 * DAY },
];

/**
 * 用 Orbita 与自己的服务跑的（服务商是编的）：我的一条在跑、一条做完等我、一条执行器停了；Sam Lee 的一条在跑。
 * 做完等我的那条是新助手记下的（带上一轮的思考档），其余是老助手的样子（没有档）
 */
const NORTHWIND: RemoteAgentInfo = { provider: { id: "northwind", name: "Northwind AI" }, modelId: "northwind-coder-2" };
const KESTREL: RemoteAgentInfo = { provider: { id: "kestrel", name: "Kestrel" }, modelId: "kestrel-large" };
const SAM_SERVICE: RemoteAgentInfo = { provider: { id: "harbor", name: "Harbor Models" }, modelId: "harbor-pro" };
const AGENT_ME: readonly Row[] = [
  { title: "用自己的模型把 sampler.py 的注释改成英文", state: "running", ago: 1 * MIN, agent: NORTHWIND },
  { title: "用自己的模型整理三张结果表", state: "waiting", ago: 7 * MIN, agent: { ...NORTHWIND, thinkingLevel: "high" } },
  { title: "用自己的模型重跑 eval 脚本", state: "failed", ago: 26 * MIN, agent: KESTREL },
];

/** 上面在跑的那条（把 sampler.py 的注释改成英文）交给那边 Claude Code 的子会话：在跑、交回、失败、停下各一条 */
const AGENT_ME_PARENT = "generative-agent-me-01";
const AGENT_ME_SUBS: readonly Row[] = [
  {
    title: "把 sampler.py 的中文注释翻成英文，不改代码",
    state: "running",
    ago: 1 * MIN,
    sub: { parentSeed: AGENT_ME_PARENT, info: { agent: "claude-code", model: "opus", effort: "high", state: "running" } },
  },
  {
    title: "列出 sampler.py 里所有中文注释的行号",
    state: "waiting",
    ago: 4 * MIN,
    sub: { parentSeed: AGENT_ME_PARENT, info: { agent: "claude-code", state: "done", lastLine: "共 37 处，行号写进了 notes/comments.txt。" } },
  },
  {
    title: "给每个函数补一句英文 docstring",
    state: "failed",
    ago: 5 * MIN,
    sub: { parentSeed: AGENT_ME_PARENT, info: { agent: "claude-code", model: "haiku", state: "failed", lastLine: "Credit balance is too low" } },
  },
  {
    title: "顺手把 utils.py 的注释也翻了",
    ago: 6 * MIN,
    sub: { parentSeed: AGENT_ME_PARENT, info: { agent: "claude-code", model: "sonnet", state: "stopped" } },
  },
];
const AGENT_SAM: readonly Row[] = [{ title: "Check the data pipeline with my own model", state: "running", ago: 2 * MIN, agent: SAM_SERVICE }];
/** 这几台上还没放过 Orbita：用自己的模型发第一句、或在设置里装 Orbita 时演一遍上传 */
const FIXTURE_NO_RUNNER = new Set([HOST_ORBITA, "studio", "nuc", "lab-pc", "render-box"]);
/** 在设置里装 Orbita：第一次传到一多半断掉，「重试」就成 */
const FIXTURE_UPLOAD_BREAKS = new Set(["studio"]);
const FIXTURE_RUNNER_PUT = new Set<string>();
/**
 * 一启动就摆着的执行器状态：studio 一直在传（停在一多半），lab-pc 上次没放成。
 * 有人在这台上按过「装 Orbita」「重试」或发过话以后就照真的走，不再摆
 */
const FIXTURE_STANDING_INSTALLS: ReadonlyMap<string, RunnerInstallState> = new Map<string, RunnerInstallState>([
  ["studio", { phase: "uploading", sent: Math.floor(40_144_039 * 0.62), total: 40_144_039 }],
  ["lab-pc", { phase: "failed", failure: "upload", detail: "ssh: connection reset by peer (uploaded 9.8 MB of 40.1 MB; the next try resumes from there)" }],
]);
const FIXTURE_STANDING_DONE = new Set<string>();

export function fixtureStandingInstalls(): { host: string; state: RunnerInstallState }[] {
  return [...FIXTURE_STANDING_INSTALLS].filter(([host]) => !FIXTURE_STANDING_DONE.has(host)).map(([host, state]) => ({ host, state }));
}

/** 「智能体」页按装上的先后排：gpubox 上 Claude Code 最早、Orbita 第二；别的台不知道时刻，照固定的先后 */
function fixtureInstalledAt(host: string, now: number): Partial<Record<InstalledAgentId, number>> | null {
  if (host !== "gpubox") return null;
  return { "claude-code": now - 90 * DAY, orbita: now - 40 * DAY, codex: now - 20 * DAY, kimi: now - 5 * DAY };
}

/** 演打包好的应用时 gpubox 报 macOS，这个应用给它放不了执行器，也就不算放过 */
export function fixtureRunnerReady(name: string): boolean {
  const host = fixtureOriginalName(name);
  if (host === FIXTURE_MAC_HOST) return false;
  return !FIXTURE_NO_RUNNER.has(host) || FIXTURE_RUNNER_PUT.has(host);
}

/** 本机备执行器、分段上传、核对：进度经 onInstall 推出去；breakAt = 传到这个百分比就断 */
async function fixtureInstall(host: string, onInstall: (state: RunnerInstallState) => void, options: { buildTimesOut: boolean; breakAt: number | null }): Promise<RunnerPrepareResult> {
  onInstall({ phase: "preparing" });
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  onInstall({ phase: "local" });
  await new Promise((resolve) => setTimeout(resolve, FIXTURE_LOCAL_PREP_MS));
  if (options.buildTimesOut) {
    const detail = "building the runner took longer than 300 s";
    onInstall({ phase: "failed", failure: "build-timeout", detail });
    return { ok: false, failure: "build-timeout", detail };
  }
  for (let step = 0; step <= FIXTURE_INSTALL_STEPS; step += 1) {
    const state: RunnerInstallState = { phase: "uploading", sent: Math.floor((FIXTURE_RUNNER_BYTES * step) / FIXTURE_INSTALL_STEPS), total: FIXTURE_RUNNER_BYTES };
    onInstall(state);
    if (options.breakAt !== null && (installPercent(state) ?? 0) >= options.breakAt) {
      const detail = "ssh: connection reset by peer (uploaded 24.1 MB of 40.1 MB; the next try resumes from there)";
      onInstall({ phase: "failed", failure: "upload", detail });
      return { ok: false, failure: "upload", detail };
    }
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_INSTALL_STEP_MS));
  }
  onInstall({ phase: "verifying" });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  FIXTURE_RUNNER_PUT.add(host);
  onInstall({ phase: "ready" });
  return { ok: true };
}
const FIXTURE_INSTALL_STEPS = 24;
const FIXTURE_LOCAL_PREP_MS = 4_000;
const FIXTURE_INSTALL_STEP_MS = 900;
const FIXTURE_RUNNER_BYTES = 40_144_039;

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
const PAPER = "/home/shared/paper";
const PAPER_ME: readonly Row[] = [{ title: "定稿前把第 2 节的符号统一", ago: 30 * MIN }];
const PAPER_PEOPLE: readonly { who: RemoteAuthor; rows: readonly Row[] }[] = [
  {
    who: KAI,
    rows: [
      { title: "把图 3 换成对数坐标", state: "running", ago: 2 * MIN },
      { title: "Check the bibliography for duplicate keys", ago: 1 * HOUR },
      { title: "附录 A 的证明重排", ago: 6 * HOUR },
      { title: "Rebuild the PDF with the camera-ready template", ago: 1 * DAY },
      { title: "表 2 的数字对一遍", ago: 2 * DAY },
      { title: "Shorten the abstract to 150 words", ago: 3 * DAY },
      { title: "引言第二段改写", ago: 4 * DAY },
      { title: "Fix overfull hboxes in section 4", ago: 6 * DAY },
    ],
  },
  { who: LENA, rows: [{ title: "Write the rebuttal draft", state: "running", ago: 4 * MIN }, { title: "整理审稿意见成表", ago: 5 * HOUR }] },
  { who: THEO, rows: [{ title: "Run the ablation table again with seed 3", state: "failed", ago: 25 * MIN }, { title: "Plot the learning curves", ago: 2 * DAY }] },
  { who: RUI, rows: [{ title: "核对参考文献的年份", ago: 3 * HOUR }] },
  { who: ANING, rows: [{ title: "把实验配置写进附录", ago: 9 * HOUR }, { title: "Clean up the figure scripts", ago: 4 * DAY, byAgent: true }] },
  { who: LONG_NAME, rows: [{ title: "一条标题也很长很长的会话：把第三节里所有的定理编号和引用都对一遍，顺便检查交叉引用", ago: 1 * DAY }] },
];

/** readable = false 演「更新的版本写的，这个版本看不了」 */
interface MirrorRow extends Row {
  link: string;
  online: boolean;
  synced: number;
  readable?: boolean;
  archived?: true;
  chat?: true;
  referred?: true;
}

const MIRROR_SAM: readonly MirrorRow[] = [
  { title: "把采样器换成 DPM-Solver++，对比 20 步与 50 步", state: "running", ago: 1 * MIN, link: "sam-laptop", online: true, synced: 6_000 },
  { title: "试一下 EMA 衰减 0.9999", ago: 25 * MIN, link: "sam-laptop", online: true, synced: 6_000 },
  { title: "Port evaluation to JAX", ago: 2 * HOUR, link: "sam-laptop", online: true, synced: 6_000, readable: false },
  { title: "数据集去重脚本", ago: 40 * DAY, link: "sam-laptop", online: true, synced: 6_000, archived: true },
  { title: "Baseline FID numbers", ago: 52 * DAY, link: "sam-laptop", online: true, synced: 6_000, archived: true },
  // 不在共享着的工作区里：上面第一条发消息时开给了同伴，随它那条关联传的只读副本
  { title: "DDIM 基线的评估脚本", ago: 3 * DAY, link: "sam-laptop", online: true, synced: 6_000, referred: true },
  { title: "这三张 loss 曲线截图，哪条在发散", ago: 50 * MIN, link: "sam-laptop", online: true, synced: 6_000 },
  { title: "DDPM 和 score matching 到底差在哪", ago: 55 * MIN, link: "sam-laptop", online: true, synced: 6_000, chat: true },
  // 同上：被共享着的会话引用、开给了同伴的一条聊天，列在「聊天」组
  { title: "噪声调度表该怎么选", ago: 4 * DAY, link: "sam-laptop", online: true, synced: 6_000, chat: true, referred: true },
];
const MIRROR_ME: readonly MirrorRow[] = [
  { title: "第 3 节引理的 LaTeX 排版", ago: 3 * HOUR, link: "me-desktop", online: true, synced: 9_000 },
  { title: "答辩幻灯片怎么排", ago: 5 * HOUR, link: "me-desktop", online: true, synced: 9_000, chat: true },
];
const MIRROR_INES: readonly MirrorRow[] = [
  { title: "投稿前的格式检查", ago: 20 * DAY, link: "ines-laptop", online: false, synced: 2 * DAY, archived: true },
  { title: "Cover letter", ago: 21 * DAY, link: "ines-laptop", online: false, synced: 2 * DAY, archived: true },
];
const MIRROR_JORDAN: readonly MirrorRow[] = [
  { title: "关卡编辑器的撤销栈", state: "running", ago: 3 * HOUR, link: "jordan-pc", online: false, synced: 3 * HOUR },
  { title: "碰撞层的分组", ago: 35 * DAY, link: "jordan-pc", online: false, synced: 3 * HOUR, archived: true },
];

function fixtureLinkId(seed: string): string {
  return `lk-${createHash("sha1").update(`orbita-remote-fixture-link:${seed}`).digest("hex").slice(0, 16)}`;
}

const FIXTURE_UNSHARED = new Set<string>();

function mirrorRows(host: string, dir: string, author: RemoteAuthor, list: readonly MirrorRow[], now: number, prefix: string): RemoteSessionSummary[] {
  return list
    .map((row, index) => ({
      host,
      dir,
      id: fixtureUuid(`${prefix}-${String(index + 1).padStart(2, "0")}`),
      title: row.title,
      author,
      // 契约：只有主人在线且那条在跑才是 running
      state: row.online && row.state === "running" ? ("running" as const) : ("idle" as const),
      lastActiveAt: now - row.ago,
      origin: {
        kind: "mirror" as const,
        linkId: fixtureLinkId(row.link),
        syncedAt: now - row.synced,
        ownerOnline: row.online,
        readable: row.readable ?? true,
        ...(row.archived === true ? { archived: true as const } : {}),
        ...(row.chat === true ? { chat: true as const } : {}),
        ...(row.referred === true ? { referred: true as const } : {}),
      },
    }))
    .filter((summary) => !FIXTURE_UNSHARED.has(summary.id));
}

function parentOf(dir: string): string {
  const cut = dir.lastIndexOf("/");
  return cut <= 0 ? "/" : dir.slice(0, cut);
}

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
    notes: NO_NOTES,
  };
}

interface FixtureIdentity {
  local: CloudPerson | null;
  /** 连不上的互联电脑也留着，只是探测时拿不到 */
  people: Map<string, string>;
  /** 第一个起名的人自动是管理员 */
  managers: Set<string>;
  invite: Set<string>;
  /** 移除时据此说删没删钥匙 */
  keyed: Set<string>;
  /** 他们过去的会话与留言照样署名，同助手的 removed.json */
  former: Map<string, string>;
}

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

const FIXTURE_IDENTITIES = new Map<string, FixtureIdentity>();

function identityOf(name: string): FixtureIdentity {
  const host = fixtureOriginalName(name);
  let found = FIXTURE_IDENTITIES.get(host);
  if (found === undefined) {
    const me: CloudPerson = { id: ME.id, name: ME.name };
    found =
      host === HOST
        ? // jordan 没记过公钥：移除两人时的确认话不一样
          fixtureIdentity(me, [ME, SAM, JORDAN, KAI, LENA, THEO, RUI, ANING, LONG_NAME, INES, NOOR], { managers: [ME], invite: [SAM], keyed: [ME, SAM] })
        : host === HOST_ORBITA
          ? // 本机还没在这台上起名；名册里的 Alex Lin 是我从另一台设备起的
            fixtureIdentity(null, [ZHOU, ME], { managers: [ZHOU] })
          : host === "mac-mini"
            ? // 这台的 Claude Code 登录过期了：成员只看到该告诉谁
              fixtureIdentity(me, [ZHOU, ME], { managers: [ZHOU] })
            : host === "gpu-lab"
              ? // 连不上：卡上列上次看到的名单
                fixtureIdentity(me, [SAM, ME], { managers: [SAM] })
              : host === "studio"
                ? // 我是成员、可以邀请：列表行上照样有「邀请同事」
                  fixtureIdentity(me, [SAM, ME, JORDAN], { managers: [SAM], invite: [ME] })
                : host === "lab-pc"
                  ? // 地址是内网的 192.168.x，还没定线路
                    fixtureIdentity(me, [ME, SAM], { managers: [ME] })
                  : host === "nuc"
                    ? // 地址是 .lan，管理员还没定线路
                      fixtureIdentity(me, [SAM, ME], { managers: [SAM], invite: [ME] })
                    : host === RELAY_OLD_HOST
                      ? // 我是管理员；它的助手认得几条线路，不认得中转站的钥匙与常驻转发
                        fixtureIdentity(me, [ME, KAI], { managers: [ME] })
                      : host === "render-box"
                        ? // 本机还没在这台上起名，上面已经有十个人：选自己时名字要折好几行
                          fixtureIdentity(null, [KAI, LENA, THEO, RUI, ANING, LONG_NAME, INES, NOOR, SAM, JORDAN], { managers: [KAI] })
                        : // nas、新加的：全新的互联电脑，名册是空的
                          fixtureIdentity(null, [], { managers: [] });
    FIXTURE_IDENTITIES.set(host, found);
  }
  return found;
}

function resolveAuthor(host: string, author: RemoteAuthor | null): RemoteAuthor | null {
  if (author === null) return null;
  const identity = identityOf(host);
  const name = identity.people.get(author.id) ?? identity.former.get(author.id);
  return name === undefined ? null : { id: author.id, name };
}

/** 同助手的 people_list：按 name_key 的码位排、再按 id，不随这台机器的语言变 */
function helperOrder(a: { id: string; name: string }, b: { id: string; name: string }): number {
  const left = personNameKey(a.name);
  const right = personNameKey(b.name);
  if (left !== right) return left < right ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 与 source.ts 的口径一致：名册里没有 = 没起名 */
function meOn(host: string): string | null {
  const identity = identityOf(host);
  return identity.local !== null && identity.people.has(identity.local.id) ? identity.local.id : null;
}

function peopleOf(host: string): CloudPerson[] {
  return [...identityOf(host).people.entries()].map(([id, name]) => ({ id, name })).sort(helperOrder);
}

function membersOf(name: string): CloudMember[] {
  const host = fixtureOriginalName(name);
  const identity = identityOf(host);
  const lines = FIXTURE_LINE_REPORTS.get(host);
  return peopleOf(host).map((p) => {
    const line = lines?.get(p.id);
    return { ...p, manager: identity.managers.has(p.id), mayInvite: identity.invite.has(p.id), hasKey: identity.keyed.has(p.id), ...(line === undefined ? {} : { line }) };
  });
}

/** 每个人的设备报来的线路：gpubox 上 Noor、Theo 等几位没报过 */
const FIXTURE_LINE_REPORTS = new Map<string, Map<string, CloudLineReport>>([
  [
    HOST,
    new Map<string, CloudLineReport>([
      [ME.id, { kind: "direct", medianMs: 38, lost: 0, at: Date.now() - 4 * MIN }],
      [SAM.id, { kind: "tailscale", tailscale: "relayed", medianMs: 243, lost: 0, at: Date.now() - 20 * MIN }],
      [JORDAN.id, { kind: "relay", medianMs: 176, lost: 0, at: Date.now() - HOUR }],
      [KAI.id, { kind: "tailscale", tailscale: "direct", medianMs: 24, lost: 0, at: Date.now() - 3 * DAY }],
      [LENA.id, { kind: "direct", medianMs: 61, lost: 2, at: Date.now() - 2 * HOUR }],
    ]),
  ],
  [
    "mac-mini",
    new Map<string, CloudLineReport>([
      [ZHOU.id, { kind: "relay", medianMs: 182, lost: 0, at: Date.now() - 10 * MIN }],
      [ME.id, { kind: "tailscale", tailscale: "direct", medianMs: 86, lost: 0, at: Date.now() - 3 * DAY }],
    ]),
  ],
]);

/** 只是数据，没有行为差别；nas 没有 python3，探测里恒为 unknown */
const FIXTURE_OS: Readonly<Record<string, CloudOs>> = {
  "mac-mini": "macos",
  "render-box": "unknown",
};

/** 演打包好的应用（只带 Linux 的执行器）时 gpubox 报 macOS：选模型菜单里「我的服务」不列、说为什么 */
const FIXTURE_MAC_HOST = process.env["ORBITA_REMOTE_FIXTURE_RUNNER"] === "bundled" ? HOST : null;

function osOf(name: string): CloudOs {
  const host = fixtureOriginalName(name);
  if (host === FIXTURE_MAC_HOST) return "macos";
  return FIXTURE_OS[host] ?? "linux";
}

function rosterOf(host: string): CloudRoster | null {
  const identity = identityOf(host);
  if (identity.people.size === 0) return null;
  return {
    people: membersOf(host),
    seenAt: Date.now() - 2 * 60 * 60 * 1000,
    os: osOf(host),
    route: FIXTURE_ROUTES.get(host) ?? null,
    ...(host === OLD_HELPER_HOST ? {} : { lines: fixtureLines(host) }),
  };
}

const FIXTURE_ROUTES = new Map<string, CloudRoute>([
  ["teamhost", { kind: "direct", address: "dev@inviteteam-deadlink" }],
  ["studio", { kind: "tailscale", address: "dev@studio.example.ts.net" }],
  ["mac-mini", { kind: "relay", address: "alex@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } }],
  ["gpu-lab", { kind: "direct", address: "dev@gpu-lab" }],
  ["labbox", { kind: "relay", address: "dev@relay.example.net:2223", relay: { host: "relay.example.net", port: 2223, account: "tunnel" } }],
]);

/**
 * 第一条之外的几条（同助手的 lines.json）。labbox 三条、最好的不是第一条；gpu-lab 正在用的那条连不上、中转站那条能用；
 * mac-mini 的 Tailscale 那条出示的不是这台的主机密钥；studio 的助手太旧，只认一条（OLD_HELPER_HOST）
 */
const FIXTURE_EXTRA_LINES = new Map<string, CloudRoute[]>([
  [
    "labbox",
    [
      { kind: "direct", address: "dev@labbox" },
      { kind: "tailscale", address: "dev@labbox.example.ts.net" },
    ],
  ],
  ["gpu-lab", [{ kind: "relay", address: "dev@relay.example.net:2224", relay: { host: "relay.example.net", port: 2224, account: "tunnel" } }]],
  ["mac-mini", [{ kind: "tailscale", address: "alex@mac-mini.example.ts.net" }]],
  [
    "teamhost",
    [
      { kind: "tailscale", address: "dev@inviteteam.example.ts.net" },
      { kind: "relay", address: "dev@invite-relay.example.net:2231", relay: { host: "invite-relay.example.net", port: 2231, account: "tunnel" } },
    ],
  ],
]);

/**
 * 一份三条线路的邀请（这台还没加）：直接连的第一条连不上，Tailscale 那条出示的不是这台的主机密钥，中转站那条能用。
 * 三条都是同一台 teamhost；从中转站那条加进来之后 fixtureLines("teamhost") 就是这三条
 */
export const FIXTURE_JOIN_HOST = "teamhost";

export const FIXTURE_JOIN_LINES: readonly CloudInvitationLine[] = [
  { kind: "direct", ssh: "dev@inviteteam-deadlink" },
  { kind: "tailscale", ssh: "dev@inviteteam.example.ts.net" },
  { kind: "relay", ssh: "dev@invite-relay.example.net:2231" },
];

export function fixtureJoinFingerprints(): string[] {
  return fixtureHostFingerprints(FIXTURE_JOIN_HOST).map((each) => each.fingerprint);
}

/** 主机密钥按机器算：邀请里同一台的几条线路出示同一把（出示陌生钥的那几条除外） */
export function machineOf(ssh: string): string {
  if (FIXTURE_STRANGER_LINES.some((line) => sameLine(line, ssh))) return hostOf(ssh);
  return FIXTURE_JOIN_LINES.some((line) => sameLine(line.ssh, ssh)) ? FIXTURE_JOIN_HOST : hostOf(ssh);
}

/** 只读出示的主机密钥：deadlink 超时、nohost 找不到、portbox 端口不对被拒；出示陌生钥的几条照给（由调用方比） */
export function fixtureOfferedHostKey(ssh: string, machine?: string): OfferedHostKey {
  const host = hostOf(ssh);
  const port = portOf(ssh);
  if (host.includes("deadlink")) return { ok: false, reason: "timeout", detail: bannerTimeout(host, port) };
  if (host.includes("nohost")) return { ok: false, reason: "not-found", detail: `ssh: Could not resolve hostname ${host}: nodename nor servname provided, or not known` };
  if (host.includes("portbox") && port !== PORTBOX_PORT) return { ok: false, reason: "refused", detail: `ssh: connect to host ${host} port ${String(port)}: Connection refused` };
  const key = FIXTURE_STRANGER_LINES.some((line) => sameLine(line, ssh)) ? fixtureStrangerKeyLine(ssh) : fixtureHostKeyLine(machine ?? machineOf(ssh));
  const [type = "", body = ""] = key.split(" ");
  return { ok: true, type, fingerprint: sshFingerprint(body), key };
}

/** 能贴进「添加互联电脑」的那份邀请（带一个现编的邀请码，24 小时） */
export function fixtureJoinInvitationText(now: number): string {
  const [first, ...others] = FIXTURE_JOIN_LINES;
  const kindWord = { direct: "直接连", tailscale: "Tailscale", relay: "中转站" } as const;
  return [
    `名称：${FIXTURE_JOIN_HOST}`,
    `地址：${first?.ssh ?? ""}`,
    `主机指纹：${fixtureJoinFingerprints()[0] ?? ""}`,
    ...others.map((line) => `另一条线路：${kindWord[line.kind]} ${line.ssh}`),
    `邀请码：${freshInviteSecret().codeFor(Math.floor((now + 24 * HOUR_MS) / 1000) * 1000)}`,
  ].join("\n");
}

/** 还没加完的几条：停在第 1 步（就是上面那份邀请，第一条连不上）、第 2 步（还没核主机指纹）、第 3 步（那边还不认本机的钥） */
export function fixturePendingAdditions(): CloudPendingAddition[] {
  return [
    { ssh: "dev@inviteteam-deadlink", name: FIXTURE_JOIN_HOST, fingerprints: fixtureJoinFingerprints(), verified: null, invitationLines: FIXTURE_JOIN_LINES.map((line) => ({ ...line })) },
    { ssh: "dev@newhost-lab", name: "newhost-lab", fingerprints: [], verified: null },
    { ssh: "dev@nokey-box", name: "nokey-box", fingerprints: [], verified: "known" },
  ];
}

export function fixtureLines(host: string): CloudRoute[] {
  const first = FIXTURE_ROUTES.get(host);
  if (first === undefined) return [];
  if (host === OLD_HELPER_HOST) return [first];
  return parseCloudLines([first, ...(FIXTURE_EXTRA_LINES.get(host) ?? [])]) ?? [first];
}

export const FIXTURE_STRANGER_LINES: readonly string[] = ["alex@mac-mini.example.ts.net", "dev@inviteteam.example.ts.net"];

export function fixtureHostKeyLine(host: string): string {
  return `ssh-ed25519 ${syntheticEd25519(`host:${host}`)}`;
}

export function fixtureStrangerKeyLine(address: string): string {
  return `ssh-ed25519 ${syntheticEd25519(`stranger:${address}`)}`;
}

/** 设置里改过名的电脑：用过的每个名字 → 演示数据里的原名；原名 → 现在的名字。演示数据内部一律用原名 */
const FIXTURE_ORIGINAL = new Map<string, string>();
const FIXTURE_CURRENT = new Map<string, string>();

export function renameFixtureComputer(from: string, to: string): void {
  if (from === to) return;
  const original = fixtureOriginalName(from);
  FIXTURE_ORIGINAL.set(from, original);
  FIXTURE_ORIGINAL.set(to, original);
  FIXTURE_CURRENT.set(original, to);
}

export function fixtureOriginalName(name: string): string {
  return FIXTURE_ORIGINAL.get(name) ?? name;
}

export function fixtureCurrentName(name: string): string {
  const original = fixtureOriginalName(name);
  return FIXTURE_CURRENT.get(original) ?? original;
}

function fixtureRef<T extends { host: string }>(ref: T): T {
  const host = fixtureOriginalName(ref.host);
  return host === ref.host ? ref : { ...ref, host };
}

/** 同真实一支的快照：电脑用现在的名字，改过名的带 renamed */
export function remoteFixture(scene: RemoteFixtureScene, now: number): RemoteSnapshot {
  const raw = fixtureSnapshot(scene, now);
  const renamed: Record<string, string> = {};
  for (const name of FIXTURE_ORIGINAL.keys()) {
    const current = fixtureCurrentName(name);
    if (current !== name) renamed[name] = current;
  }
  if (Object.keys(renamed).length === 0) return raw;
  return {
    ...raw,
    renamed,
    workspaces: raw.workspaces.map((w) => ({ ...w, host: fixtureCurrentName(w.host), sessions: w.sessions.map((session) => ({ ...session, host: fixtureCurrentName(session.host) })) })),
  };
}

function fixtureSnapshot(scene: RemoteFixtureScene, now: number): RemoteSnapshot {
  // 快照也带 fixture 标记：对话区在还没读过记录时（新开）靠它标「合成数据」。
  // gpubox 连不上时：它的工作区是断开那一刻同步到的那份，再经 offlineWorkspace 标连不上——同真实数据源
  const since = fixtureOfflineSince(scene, now);
  const base = remoteFixtureBase(scene, now);
  const frozen = since === null ? null : remoteFixtureBase(scene, since);
  const workspaces = [
    ...base.workspaces
      .map((w) => (w.host === HOST ? (frozen?.workspaces.find((old) => old.dir === w.dir) ?? w) : w))
      .filter((w) => !FIXTURE_REMOVED.has(`${w.host}\u0000${w.dir}`)),
    ...FIXTURE_ADDED.map((w) => ({ ...w, connection: { status: "online" as const, syncedAt: (w.host === HOST ? since : null) ?? now - 2_000 } })),
  ].map((w) => {
    const attached = fixtureAttachedOf(w.host, w.id);
    const filled: RemoteWorkspace = {
      ...w,
      ...(attached === undefined ? {} : { attached }),
      ...(w.host === OLD_HELPER_HOST ? {} : { sessionEdits: true as const }),
      ...(w.host === OLD_HELPER_HOST ? {} : { sessionRefs: true as const }),
      me: meOn(w.host),
      sessions: w.sessions
        .filter((s) => !FIXTURE_DELETED.has(s.id))
        .map((s) => ({ ...s, author: resolveAuthor(w.host, s.author), ...FIXTURE_LIVE.get(s.id), ...(FIXTURE_TITLES.has(s.id) ? { title: FIXTURE_TITLES.get(s.id) ?? s.title } : {}) })),
      notes: notesOf(scene, w.host, w.dir, now),
    };
    return since !== null && w.host === HOST ? offlineWorkspace(filled, now, "timeout") : filled;
  });
  return { ...base, workspaces, fixture: true };
}

/** 绝对时刻；until = null 一直连不上 */
let FIXTURE_OFFLINE_WINDOW: { from: number; until: number | null } | null = null;
/** 第一次拼快照时定下，之后不动——「上次同步于」跟着变旧 */
let FIXTURE_OFFLINE_SCENE_SINCE: number | null = null;

export function setFixtureOfflineWindow(window: { from: number; until: number | null } | null): void {
  FIXTURE_OFFLINE_WINDOW = window;
}

/** 毫秒、从 now 算；连回来不晚于断开、或写得不对 → null（不断开，打一行警告） */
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

function fixtureOfflineSince(scene: RemoteFixtureScene, now: number): number | null {
  if (scene === "offline") {
    FIXTURE_OFFLINE_SCENE_SINCE ??= now - 2 * HOUR;
    return FIXTURE_OFFLINE_SCENE_SINCE;
  }
  const window = FIXTURE_OFFLINE_WINDOW;
  if (window === null || now < window.from || (window.until !== null && now >= window.until)) return null;
  return window.from;
}

export function fixtureHostOffline(scene: RemoteFixtureScene, host: string, now: number): boolean {
  return fixtureOriginalName(host) === HOST && fixtureOfflineSince(scene, now) !== null;
}

const FIXTURE_TIMEOUT = "ssh: connect to host gpubox port 22: Operation timed out";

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
  thread?: string;
  re?: string;
  /** OWN_LINK = 我本机那个共享到这个工作区的关联（共享了才出现） */
  link?: string;
}

const OWN_LINK = "own";

/** 共享工作区 id → 我本机共享到它的那条关联：RemoteSetupFixture 共享 / 停止共享时改 */
const FIXTURE_OWN_LINKS = new Map<string, string>();
/** 停止共享后挪开的评论还要说清挂在哪条关联下 */
const FIXTURE_LAST_OWN_LINKS = new Map<string, string>();

/**
 * 「我本机的一条会话」：fixture 不碰本机会话，开发时另写一条这个 id 的本地会话（内容见 FIXTURE_LOCAL_SESSION），
 * 把它所在的工作区共享到 gpubox 的 generative-models，就能在本机原会话的页边看到队友写在它副本上的评论
 */
export const FIXTURE_LOCAL_SESSION = {
  id: fixtureUuid("local-mine-01"),
  title: "整理第 4 节的消融表",
  user: "把第 4 节的消融结果整理成一张表，列出每一组去掉的模块。",
  assistant: "表放在 tables/ablation.md。去掉 time embedding 那组 FID 涨得最多，从 3.1 到 4.6；去掉自注意力只涨到 3.4。建议正文先讲 time embedding。",
} as const;

/** 本机会话不归 fixture 管：要看这一段，得另写一条这个 id 的本地会话，再让共享工作区里的一条会话引用它 */
export const FIXTURE_REFERRED_SESSION = {
  id: fixtureUuid("local-referred-01"),
  title: "采样器的超参记录",
  user: "把 DDIM 采样器这几轮试过的超参记下来，标出最后选的那一组。",
  assistant: "最后选的是 50 步、eta 取 0.0、guidance 3.5。eta 调到 0.2 时 FID 反而涨了 0.4，所以没用随机项。步数降到 25 步 FID 只涨 0.1，赶时间可以用。",
} as const;

const FIXTURE_REFERRED_LIVE = new Map<string, string>();
const FIXTURE_REFERRED_EVER = new Set<string>([FIXTURE_REFERRED_SESSION.id]);
const FIXTURE_PARKED = new Set<string>();

function fixtureNoteShown(note: FixtureNote): boolean {
  if (note.about === null || !FIXTURE_REFERRED_EVER.has(note.about) || note.link === undefined) return true;
  return !FIXTURE_PARKED.has(note.id) && FIXTURE_REFERRED_LIVE.get(note.about) === fixtureWorkspaceId(note.host, note.dir);
}

export function fixtureReferredLive(
  scene: RemoteFixtureScene,
  live: ReadonlyMap<string, string>,
  now: number,
  states: ReadonlyMap<string, RemoteNoteState> = new Map(),
): { parked: { cloudWorkspaceId: string; notes: RemoteNote[] }[]; changed: boolean } {
  const notes = fixtureNotes(scene, now);
  const parked = new Map<string, RemoteNote[]>();
  let changed = false;
  for (const [sid, ws] of [...FIXTURE_REFERRED_LIVE]) {
    if (live.get(sid) === ws) continue;
    FIXTURE_REFERRED_LIVE.delete(sid);
    changed = true;
    const workspace = fixtureSnapshot(scene, now).workspaces.find((candidate) => candidate.id === ws);
    const own = FIXTURE_OWN_LINKS.get(ws) ?? FIXTURE_LAST_OWN_LINKS.get(ws);
    for (const note of notes) {
      if (note.about !== sid || note.link === undefined || note.anchor === undefined || fixtureWorkspaceId(note.host, note.dir) !== ws) continue;
      FIXTURE_PARKED.add(note.id);
      if (workspace === undefined || own === undefined) continue;
      const shown = notesOf(scene, workspace.host, workspace.dir, now, () => true).items.find((item) => item.id === note.id);
      if (shown !== undefined) parked.set(ws, [...(parked.get(ws) ?? []), { ...shown, link: own }]);
    }
  }
  for (const [sid, ws] of live) {
    FIXTURE_REFERRED_EVER.add(sid);
    if (FIXTURE_REFERRED_LIVE.get(sid) === ws) continue;
    FIXTURE_REFERRED_LIVE.set(sid, ws);
    changed = true;
    for (const note of notes) {
      if (note.about !== sid || fixtureWorkspaceId(note.host, note.dir) !== ws || !FIXTURE_PARKED.delete(note.id)) continue;
      const state = states.get(note.thread ?? note.id);
      if (state === undefined || state === note.state) continue;
      const done = state === "done";
      note.state = state;
      note.doneBy = done ? meOn(note.host) : null;
      note.doneAt = done ? now : null;
    }
  }
  return { parked: [...parked].map(([cloudWorkspaceId, list]) => ({ cloudWorkspaceId, notes: list })), changed };
}

export function fixtureMeOn(host: string): string | null {
  return meOn(host);
}

function fixtureNoteId(seed: string): string {
  return createHash("sha1").update(`orbita-remote-fixture-note:${seed}`).digest("hex").slice(0, 16);
}

const FIXTURE_NOTES = new Map<RemoteFixtureScene, FixtureNote[]>();
/** fixture 只有一个「我」，不分互联电脑 */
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
  const threshold: NoteAnchor = { turn: 3, role: "assistant", text: "建议用训练集内部最近邻距离的 1% 分位作阈值", before: "", after: "，这样不依赖生成样本。" };
  const dinov2: NoteAnchor = { turn: 1, role: "assistant", text: "DINOv2 特征对语义近似更稳", before: "两种都可以算。", after: "，像素空间 L2 更容易解释。" };
  const bound: NoteAnchor = { turn: 37, role: "assistant", text: "和实验里 mem_ratio 的走势一致", before: "下降，", after: "。\n\n改动如下：" };
  const localAblation: NoteAnchor = { turn: 1, role: "assistant", text: "去掉 time embedding 那组 FID 涨得最多", before: "表放在 tables/ablation.md。", after: "，从 3.1 到 4.6" };
  const referredEta: NoteAnchor = { turn: 1, role: "assistant", text: "eta 调到 0.2 时 FID 反而涨了 0.4", before: "guidance 3.5。", after: "，所以没用随机项。" };
  const referredSteps: NoteAnchor = { turn: 1, role: "assistant", text: "步数降到 25 步 FID 只涨 0.1", before: "所以没用随机项。", after: "，赶时间可以用。" };
  const reply = (seed: string, from: string, to: string, text: string, ago: number, about: string, root: string, anchor: NoteAnchor, re?: string): FixtureNote => ({
    ...note(seed, from, to, text, ago, about),
    anchor,
    thread: fixtureNoteId(root),
    ...(re === undefined ? {} : { re: fixtureNoteId(re) }),
  });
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
    { ...note("me-comment-threshold", ME.id, SAM.id, "1% 分位这个阈值在 n=1k 时偏松，能不能顺便报一下 0.5% 分位的结果？", 40 * MIN, nearest), anchor: threshold },
    reply("sam-reply-threshold", SAM.id, ME.id, "可以，0.5% 分位我今晚一起跑，结果补在同一张表里。", 32 * MIN, nearest, "me-comment-threshold", threshold, "me-comment-threshold"),
    reply("jordan-reply-threshold", JORDAN.id, SAM.id, "n=5k 那档我这边也有现成的特征，可以顺手算一遍对照。", 20 * MIN, nearest, "me-comment-threshold", threshold),
    reply("me-reply-threshold", ME.id, SAM.id, "好，那表里多一列 n=5k。", 12 * MIN, nearest, "me-comment-threshold", threshold, "jordan-reply-threshold"),
    {
      ...note("me-comment-dinov2", ME.id, SAM.id, "这句可以直接放进正文的方法一节。", 3 * HOUR, nearest),
      anchor: dinov2,
      state: "done" as const,
      doneBy: SAM.id,
      doneAt: now - 2 * HOUR,
    },
    {
      ...reply("sam-reply-dinov2", SAM.id, ME.id, "已经挪进方法一节了。", 150 * MIN, nearest, "me-comment-dinov2", dinov2, "me-comment-dinov2"),
      state: "done" as const,
      doneBy: SAM.id,
      doneAt: now - 2 * HOUR,
    },
    {
      ...note("me-comment-gone", ME.id, SAM.id, "像素空间那组的 FID 对照放附录 C 还是 D？", 4 * HOUR, nearest),
      anchor: { turn: 2, role: "assistant", text: "像素空间的 FID 对照放在附录 C 的第二张表里", before: "", after: "" },
    },
    { ...note("sam-comment-bound", SAM.id, ME.id, "这里说「一致」有点强：n=5k 那档实测比例比界还低一半，正文里最好写成「不矛盾」。", 15 * MIN, mineBound), anchor: bound },
    reply("jordan-reply-bound", JORDAN.id, ME.id, "同意 Sam，审稿人多半会抓这个字眼。", 6 * MIN, mineBound, "sam-comment-bound", bound, "sam-comment-bound"),
    { ...note("sam-comment-local", SAM.id, ME.id, "这组的种子数是多少？3 个种子的话方差可能盖过 0.3 的差。", 45 * MIN, FIXTURE_LOCAL_SESSION.id), anchor: localAblation, link: OWN_LINK },
    {
      ...reply("jordan-reply-local", JORDAN.id, ME.id, "我记得是 3 个，可以再补两个。", 30 * MIN, FIXTURE_LOCAL_SESSION.id, "sam-comment-local", localAblation, "sam-comment-local"),
      link: OWN_LINK,
    },
    {
      ...note("sam-comment-referred", SAM.id, ME.id, "eta 0.2 那组用的是哪个 checkpoint？我这边 eta 0.2 反而好一点。", 3 * HOUR, FIXTURE_REFERRED_SESSION.id),
      anchor: referredEta,
      link: OWN_LINK,
    },
    {
      ...reply("jordan-reply-referred", JORDAN.id, ME.id, "我也是 ema 的 checkpoint，可能是种子的差别。", 2 * HOUR, FIXTURE_REFERRED_SESSION.id, "sam-comment-referred", referredEta, "sam-comment-referred"),
      link: OWN_LINK,
    },
    {
      ...note("jordan-comment-steps", JORDAN.id, ME.id, "25 步这组我在第 5 节的表里也引用了，数字和这里一致。", 90 * MIN, FIXTURE_REFERRED_SESSION.id),
      anchor: referredSteps,
      link: OWN_LINK,
    },
  ];
  FIXTURE_NOTES_SEEN.add(fixtureNoteId("sam-lr-done"));
  FIXTURE_NOTES_SEEN.add(fixtureNoteId("removed-to-all"));
  FIXTURE_NOTES.set(scene, notes);
  return notes;
}

function notesOf(scene: RemoteFixtureScene, host: string, dir: string, now: number, shown: (note: FixtureNote) => boolean = fixtureNoteShown): RemoteWorkspaceNotes {
  const identity = identityOf(host);
  const person = (id: string): { id: string; name: string | null } => ({ id, name: identity.people.get(id) ?? identity.former.get(id) ?? null });
  const own = FIXTURE_OWN_LINKS.get(fixtureWorkspaceId(host, dir)) ?? (shown === fixtureNoteShown ? undefined : FIXTURE_LAST_OWN_LINKS.get(fixtureWorkspaceId(host, dir)));
  const items: RemoteNote[] = fixtureNotes(scene, now)
    .filter((note) => note.host === host && note.dir === dir && (note.link !== OWN_LINK || own !== undefined) && shown(note))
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
      ...(note.thread === undefined ? {} : { thread: note.thread }),
      ...(note.re === undefined ? {} : { re: note.re }),
      ...(note.link === undefined ? {} : { link: note.link === OWN_LINK ? (own ?? "") : note.link }),
    }));
  return { items, truncated: false, people: peopleOf(host) };
}

function resolvedLink(note: FixtureNote): string | undefined {
  return note.link === OWN_LINK ? FIXTURE_OWN_LINKS.get(fixtureWorkspaceId(note.host, note.dir)) : note.link;
}

function threadMembers(notes: readonly FixtureNote[], thread: string): FixtureNote[] {
  return notes.filter((note) => (note.id === thread && note.thread === undefined) || note.thread === thread).sort((a, b) => a.at - b.at);
}

/** 拒绝同真实一支的主进程（RemoteNotesService） */
export class RemoteNotesFixture {
  private readonly scene: RemoteFixtureScene;
  private readonly onSnapshot: (snapshot: RemoteSnapshot) => void;

  constructor(scene: RemoteFixtureScene, onSnapshot: (snapshot: RemoteSnapshot) => void) {
    this.scene = scene;
    this.onSnapshot = onSnapshot;
  }

  private workspace(host: string, workspaceId: string): RemoteWorkspace | undefined {
    return fixtureSnapshot(this.scene, Date.now()).workspaces.find((w) => w.host === fixtureOriginalName(host) && w.id === workspaceId);
  }

  private push(): void {
    this.onSnapshot(remoteFixture(this.scene, Date.now()));
  }

  post(args: RemoteNotePostArgs): RemoteNotePostResult {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "unknown-workspace", detail: `${args.workspaceId} (fixture)` };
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
    });
    this.push();
    return { ok: true };
  }

  update(args: RemoteNoteUpdateArgs): RemoteNoteUpdateResult {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "not-found", detail: `${args.workspaceId} (fixture)` };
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

  postComment(args: RemoteCommentPostArgs): RemoteCommentPostResult {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "unknown-workspace", detail: `${args.workspaceId} (fixture)` };
    if (workspace.connection.status === "offline") return { ok: false, failure: "offline", detail: "ssh transport failed (timeout): fixture" };
    const me = workspace.me;
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${args.host} yet` };
    const mine = args.link !== undefined && FIXTURE_OWN_LINKS.get(workspace.id) === args.link;
    const summary = workspace.sessions.find((s) => s.id === args.about && s.origin?.linkId === args.link);
    if (!mine) {
      const blocked = summary === undefined ? "unsigned" : commentBlockOf(workspace, summary);
      if (blocked !== null) return { ok: false, failure: "unaddressable", detail: `cannot comment on this session (${blocked})` };
    }
    const owner = mine ? me : (summary?.author?.id ?? me);
    const notes = fixtureNotes(this.scene, Date.now());
    const base = { id: randomBytes(8).toString("hex"), host: workspace.host, dir: workspace.dir, from: me, text: args.text.trim(), at: Date.now(), about: args.about, state: "open" as const, doneBy: null, doneAt: null };
    const link = args.link === undefined ? {} : { link: args.link };
    if (args.anchor !== undefined) {
      notes.push({ ...base, to: owner, anchor: args.anchor, ...link });
    } else {
      const thread = args.thread ?? "";
      const members = threadMembers(notes, thread);
      const head = members.find((n) => n.id === thread) ?? members[0];
      if (head?.anchor === undefined) return { ok: false, failure: "thread-gone", detail: "this thread was retracted (fixture)" };
      if (head.state === "done") return { ok: false, failure: "thread-done", detail: "this thread is marked done; reopen it to reply" };
      if (args.re !== undefined && !members.some((n) => n.id === args.re)) return { ok: false, failure: "invalid", detail: "re must be an entry of this thread" };
      notes.push({ ...base, to: me !== owner ? owner : head.from, anchor: head.anchor, thread, ...(args.re === undefined ? {} : { re: args.re }), ...link });
    }
    this.push();
    return { ok: true };
  }

  markThread(args: RemoteThreadMarkArgs): RemoteThreadMarkResult {
    const workspace = this.workspace(args.host, args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "not-found", detail: `${args.workspaceId} (fixture)` };
    if (workspace.connection.status === "offline") return { ok: false, failure: "offline", detail: "ssh transport failed (timeout): fixture" };
    const me = workspace.me;
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${args.host} yet` };
    const entries = workspace.notes.items.filter((n) => n.anchor !== undefined && (n.thread ?? n.id) === args.thread);
    if (entries.length === 0) return { ok: false, failure: "not-found", detail: "no such thread (fixture)" };
    if (!threadMayMark({ entries }, me)) return { ok: false, failure: "not-allowed", detail: "only people in this thread can mark it" };
    const members = new Set(threadMembers(fixtureNotes(this.scene, Date.now()), args.thread));
    const done = args.state === "done";
    for (const note of members) {
      note.state = args.state;
      note.doneBy = done ? me : null;
      note.doneAt = done ? Date.now() : null;
    }
    this.push();
    return { ok: true };
  }

  /** 收回本机用 */
  linkComments(view: CloudLinkView, sessionIds: ReadonlySet<string> | null): { me: string; notes: RemoteNote[] } | null {
    const workspace = this.workspace(view.computerName, view.cloudWorkspaceId);
    const me = meOn(view.computerName);
    if (workspace === undefined || me === null) return null;
    return { me, notes: workspace.notes.items.filter((n) => n.link === view.linkId && n.about !== null && (sessionIds === null || sessionIds.has(n.about))) };
  }

  /** 共享出去用：同真实一支的 comment-import，全是我写的、写给我自己 */
  importComments(view: CloudLinkView, entries: readonly LocalComment[]): boolean {
    const workspace = this.workspace(view.computerName, view.cloudWorkspaceId);
    const me = meOn(view.computerName);
    if (workspace === undefined || me === null || workspace.connection.status === "offline") return false;
    const notes = fixtureNotes(this.scene, Date.now());
    const ids = new Map(entries.map((entry) => [entry.id, randomBytes(8).toString("hex")]));
    for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
      const thread = entry.thread === undefined ? undefined : ids.get(entry.thread);
      notes.push({
        id: ids.get(entry.id) ?? entry.id,
        host: workspace.host,
        dir: workspace.dir,
        from: me,
        to: me,
        text: entry.text,
        at: entry.at,
        about: entry.sessionId,
        state: entry.state,
        doneBy: entry.state === "done" ? me : null,
        doneAt: entry.doneAt,
        anchor: entry.anchor,
        link: view.linkId,
        ...(thread === undefined ? {} : { thread }),
        ...(entry.re === undefined || !ids.has(entry.re) ? {} : { re: ids.get(entry.re) ?? "" }),
      });
    }
    this.push();
    return true;
  }

  /** 副本删了，评论跟着删（真实一支是助手删副本时一起删） */
  dropLinkComments(linkId: string, sessionIds: ReadonlySet<string> | null): void {
    const notes = fixtureNotes(this.scene, Date.now());
    const kept = notes.filter(
      (n) => resolvedLink(n) !== linkId || (sessionIds !== null && (n.about === null || !sessionIds.has(n.about))) || (n.about !== null && FIXTURE_REFERRED_EVER.has(n.about)),
    );
    if (kept.length === notes.length) return;
    notes.splice(0, notes.length, ...kept);
    this.push();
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

const FIXTURE_ADDED: RemoteWorkspace[] = [];
const FIXTURE_REMOVED = new Set<string>();
/** 新建文件夹建出来的：互联电脑上的绝对路径 */
const FIXTURE_CREATED = new Set<string>();
/** 改过名的会话（同助手的 titles.json） */
const FIXTURE_TITLES = new Map<string, string>();
/** 删掉的会话（同助手挪进 deleted/ 的） */
const FIXTURE_DELETED = new Set<string>();

/** 发过话、看着跑完的会话此刻的状态（同真实一支的助手在下一次列表里报的） */
const FIXTURE_LIVE = new Map<string, { state: RemoteSessionSummary["state"]; lastActiveAt: number }>();

interface FixtureAttached {
  dir: string;
  by: RemoteAuthor | null;
  at: number;
}

/** 生成模型：Sam 加的数据集文件夹还在，Kai 加的旧检查点文件夹已经被人挪走了 */
const FIXTURE_ATTACHED = new Map<string, FixtureAttached[]>([
  [
    fixtureWorkspaceId(HOST, GENERATIVE),
    [
      { dir: "/home/shared/datasets/cifar10", by: SAM, at: Date.now() - 3 * DAY },
      { dir: "/home/shared/checkpoints-2025", by: KAI, at: Date.now() - 12 * DAY },
    ],
  ],
]);

/** 合成的「互联电脑上已经不在了」的文件夹 */
const FIXTURE_MISSING_DIRS = new Set(["/home/shared/checkpoints-2025"]);

function fixtureAttachedOf(host: string, workspaceId: string): RemoteAttachedDir[] | undefined {
  // 太旧的助手不认识附加文件夹：键缺席
  if (host === OLD_HELPER_HOST) return undefined;
  return (FIXTURE_ATTACHED.get(workspaceId) ?? []).map((entry) => ({
    dir: entry.dir,
    addedBy: resolveAuthor(host, entry.by),
    addedAt: entry.at,
    ...(FIXTURE_MISSING_DIRS.has(entry.dir) ? { problem: "missing" as const } : {}),
  }));
}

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
        workspace(
          "生成模型",
          GENERATIVE,
          [
            ...rows(HOST, GENERATIVE, ME, DDPM_ME, now, "generative-me"),
            ...rows(HOST, GENERATIVE, ME, AGENT_ME, now, "generative-agent-me"),
            ...rows(HOST, GENERATIVE, ME, AGENT_ME_SUBS, now, "generative-agent-me-sub"),
            ...rows(HOST, GENERATIVE, SAM, DDPM_SAM, now, "generative-sam"),
            ...rows(HOST, GENERATIVE, SAM, AGENT_SAM, now, "generative-agent-sam"),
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
        workspace(
          "论文写作",
          PAPER,
          [
            ...rows(HOST, PAPER, ME, PAPER_ME, now, "paper-me"),
            ...rows(HOST, PAPER, SAM, [{ title: "Related work 补两篇 2025 的", ago: 50 * MIN }], now, "paper-sam"),
            ...rows(HOST, PAPER, JORDAN, [{ title: "封面图的配色", ago: 2 * DAY }], now, "paper-jordan"),
            ...PAPER_PEOPLE.flatMap((person) => rows(HOST, PAPER, person.who, person.rows, now, `paper-${person.who.id.slice(0, 6)}`)),
            ...mirrorRows(HOST, PAPER, INES, MIRROR_INES, now, "mirror-ines"),
          ],
          now,
        ),
      ],
    };
  }
  if (scene === "typical") {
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
    return { workspaces: [] };
  }
  // offline：底子是平常那组；remoteFixture 拿两小时前那一刻的这份、标连不上
  return remoteFixtureBase("typical", now);
}

// 每份读结果都带 fixture: true，界面据此标一枚角标，不让人以为真的发到了互联电脑上。
// 发出去的那句过 3 秒才落进记录（同真实一支的空档）。

const MODEL = { provider: "anthropic", id: "claude-opus-4-5" } as const;
const OTHER_MODEL = { provider: "anthropic", id: "claude-sonnet-4-5" } as const;
/** 同 importer 对缺 message.model 的口径 */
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
  script: Item[];
  failure?: { failure: RemoteReadFailure; detail: string };
  turnFailure?: { turnId: string; code: "auth" | "failed" | "runner"; detail: string } | null;
  version: number;
  /** 用自己的服务跑的会话：回答记的是那个模型 */
  agentModel?: ItemModel;
  stream?: StreamSim;
  partial?: { turnId: string; text: string; thinking: string; stopped?: true } | null;
  unshareAfter?: number;
  /** 同真实一支，claude -p 起来要几秒，用户那一行在第一段回复出来前后才落盘：在那之前回合已经在跑，记录里还没有它 */
  pendingUser?: { id: string; text: string; author: RemoteAuthor; at: number; fail?: string };
  /** 有没有人看着都会结束 */
  handoff?: { turnId: string; endsAt: number; outcome: FixtureHandoffOutcome };
  ended?: Map<string, Extract<TurnOutcome, { state: "ended" }>>;
}

/** 按简报里的记号定，让智能体把记号写进简报即可演 */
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

const FIXTURE_HANDOFF_MS = 20_000;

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

const FIXTURE_USER_DELAY_MS = 3_000;

/** 合成的，不是 Claude Code 的原文 */
const FIXTURE_MODEL_REFUSED = "（合成数据）model not available on this login: fable";

function landPendingUser(state: ChatState, now: number): boolean {
  const pending = state.pendingUser;
  if (pending === undefined || now < pending.at || state.turn === null) return false;
  delete state.pendingUser;
  if (pending.fail !== undefined) {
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
 * partial 只在这里出现：真实数据源里在写的正文只会是这一轮的尾巴，不会写在一个还没回结果的工具调用后面；
 * 写在工具之后又会被画成「在回答」、过程块提前落定
 */
const SEND_LEAD = "先把上一步的结果过一遍，确认 checkpoint 存好了，再接着跑下一个 seed。";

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

export const LONG_SWEEP_TURNS = 3000;

function initialChat(summary: RemoteSessionSummary, now: number): ChatState {
  const chat = summary.agent === undefined ? initialChatOf(summary, now) : initialAgentChat(summary, now);
  if (summary.agent === undefined) return chat;
  const failed = summary.state === "failed";
  const turnId = createHash("sha1").update(`${summary.id}-runner`).digest("hex").slice(0, 12);
  return {
    ...chat,
    agentModel: { provider: summary.agent.provider.id, id: summary.agent.modelId },
    ...(failed ? { turnFailure: { turnId, code: "runner" as const, detail: "the runner stopped unexpectedly (killed by signal 9)" } } : {}),
  };
}

function initialAgentChat(summary: RemoteSessionSummary, now: number): ChatState {
  const seed = summary.id.slice(0, 8);
  const base: ChatState = { records: [], authors: [], turn: null, script: [], version: 1 };
  const who = summary.author ?? ME;
  const id = `${seed}-u0`;
  const started = summary.state === "running" ? now - 2 * 60_000 : summary.lastActiveAt - 3 * 60_000;
  const ask = summary.title.startsWith("Check the data pipeline")
    ? "Check data/pipeline.py end to end: shapes, normalisation, and whether the 50k split is shuffled."
    : summary.title;
  const read = { path: summary.title.startsWith("Check") ? "data/pipeline.py" : summary.title.includes("eval") ? "scripts/eval.py" : "sampler.py" };
  base.records.push(
    userItem(id, ask, started),
    assistantCall(`${seed}-a0`, "先看一下文件。", `${seed}-c0`, "read", read, started + 3_000),
    toolItem(`${seed}-t0`, `${seed}-c0`, "read", read, "1\timport torch\n2\timport numpy as np\n3\t\n4\tdef build(cfg):", started + 4_000),
  );
  base.authors.push({ recordId: id, author: who });
  if (summary.id === fixtureUuid(AGENT_ME_PARENT)) {
    base.records.push(...linkedSubCalls(seed, started + 6_000));
    base.turn = { turnId: fixtureUuid(`${seed}-turn`).replace(/-/g, "").slice(0, 12), by: who, startedAt: started };
  } else if (summary.state === "running") {
    base.turn = { turnId: fixtureUuid(`${seed}-turn`).replace(/-/g, "").slice(0, 12), by: who, startedAt: started };
    base.script = scriptFor(seed, started + 10_000, 40);
  } else if (summary.state !== "failed") {
    base.records.push(assistantText(`${seed}-a1`, "三张表已合成一张，放在 `results/summary.md`：按 n 分行，FID、记忆化比例、训练步数各一列。", started + 90_000));
  }
  return base;
}

/** 互联电脑那份记录里的会话引用落在哪（同真实一支：同一台上的就地，别的是这条会话名下的文字副本） */
function fixtureRefPath(sessionId: string, key: string, send: string, inPlace: { sessionId: string } | null): string {
  return inPlace === null ? `/home/dev/.orbita-shared/refs/${sessionId}/${refFileKey(key, send)}.txt` : `/home/dev/.claude/projects/-home-shared/${inPlace.sessionId}.jsonl`;
}

function fixtureWithRefFiles(args: RemoteSendArgs, scene: RemoteFixtureScene): RemoteSendArgs {
  if (args.refs === undefined || args.refs.length === 0) return args;
  const snapshot = remoteFixture(scene, Date.now());
  const files = new Map<string, string>();
  const send = String(Date.now());
  for (const ref of args.refs) {
    const key = refKeyOf(ref);
    if (ref.kind === "task") {
      files.set(key, fixtureRefPath(args.sessionId, key, send, null));
      continue;
    }
    const wanted = currentCloudRef(snapshot.renamed, ref.ref);
    const here = snapshot.workspaces.find((w) => w.host === args.host && w.sessions.some((session) => cloudRefOf(w, session) === wanted));
    const session = here?.sessions.find((candidate) => here !== undefined && cloudRefOf(here, candidate) === wanted);
    files.set(key, fixtureRefPath(args.sessionId, key, send, session === undefined ? null : { sessionId: session.id }));
  }
  return { ...args, text: withRefFiles(args.text, files) };
}

/** Sam 发过的一句带着三颗引用：同一台上我的一条、他自己共享在这台上的本机会话、他留在本地只给了名字的一条 */
function referencesFromSam(seed: string, sessionId: string, at: number): TranscriptItem[] {
  const ws = fixtureWorkspaceId(HOST, GENERATIVE);
  const mine = fixtureUuid("generative-me-05");
  const ema = fixtureUuid("mirror-sam-02");
  const draft = fixtureUuid("sam-local-lr-draft");
  const asks = [
    `对照 <referenced_session ref="cloud:${HOST}/${ws}/${mine}" owner="${ME.name}" title="画训练集大小与 FID 的关系图" share="elsewhere" file="/home/dev/.claude/projects/-home-shared-generative-models/${mine}.jsonl" /> `,
    `和 <referenced_task id="${ema}" title="试一下 EMA 衰减 0.9999" share="open" file="/home/dev/.orbita-shared/refs/${sessionId}/0000000000000001.txt" />，`,
    `再参考 <referenced_task id="${draft}" title="学习率的草稿笔记" share="name" />，画记忆化比例随 n 的变化。`,
  ].join("");
  return [
    userItem(`${seed}-u0`, asks, at),
    assistantText(`${seed}-a0`, "三条都读了。图在 figs/memo_vs_n.pdf：横轴 n（对数），纵轴记忆化比例，EMA 0.9999 的那组单独一条线。", at + 60_000),
  ];
}

/** 发起会话里交出去的那几步：交回、失败、停下的各有结果（卡在 details 里），在跑的那条还没有 */
function linkedSubCalls(seed: string, at: number): Item[] {
  const out: Item[] = [];
  AGENT_ME_SUBS.forEach((row, index) => {
    const info = row.sub?.info;
    if (info === undefined) return;
    const callId = `${seed}-sub${index}`;
    const input = { task: row.title, ...(info.model === undefined ? {} : { model: info.model }), ...(info.effort === undefined ? {} : { thinking: info.effort }) };
    const t = at + index * 4_000;
    out.push(assistantCall(`${seed}-sa${index}`, index === 0 ? "这几件交给这台电脑上的 Claude Code。" : "", callId, "linked_subsession", input, t));
    if (info.state === "running") return;
    const sessionId = fixtureUuid(`generative-agent-me-sub-${String(index + 1).padStart(2, "0")}`);
    const card: LinkedSubCard = { sessionId, agent: info.agent, ...(info.model === undefined ? {} : { model: info.model }), state: info.state };
    const who = `Claude Code${info.model === undefined ? "" : `, ${info.model}`}`;
    const text =
      info.state === "done"
        ? `Sub-session ${sessionId} (${who}) finished. Its final answer:\n\n${info.lastLine ?? ""}`
        : info.state === "failed"
          ? `Sub-session ${sessionId} (${who}) failed: ${info.lastLine ?? ""}`
          : `Sub-session ${sessionId} (${who}) was stopped before it finished.`;
    const common = { id: `${seed}-st${index}`, role: "tool" as const, toolCallId: callId, toolName: "linked_subsession", input, content: [{ type: "text" as const, text }], details: { linkedSub: { ...card } }, timestamp: t + 2_000 };
    out.push(info.state === "done" ? { ...common, status: "complete", isError: false } : { ...common, status: "error", isError: true });
  });
  return out;
}

/** 子会话自己的对话：任务是发起会话交来的那段；在跑的接着长，交回的是最后那句，失败的停在报错上，停下的断在半路 */
function linkedSubChat(summary: RemoteSessionSummary & { sub: LinkedSubInfo }, now: number, base: ChatState): ChatState {
  const seed = summary.id.slice(0, 8);
  const id = `${seed}-u0`;
  const at = summary.state === "running" ? now - 60_000 : summary.lastActiveAt - 60_000;
  const grep = { command: "grep -n '#' sampler.py | head -40" };
  base.records.push(
    userItem(id, summary.title, at),
    assistantCall(`${seed}-a0`, "先找出注释在哪些行。", `${seed}-c0`, "bash", grep, at + 3_000),
    toolItem(`${seed}-t0`, `${seed}-c0`, "bash", grep, "12:# 按噪声日程取 alpha_bar\n27:# 一步 DDIM 更新\n41:# 截断到 [-1, 1]", at + 5_000),
  );
  base.authors.push({ recordId: id, author: summary.author });
  if (summary.sub.state === "running") {
    base.turn = { turnId: fixtureUuid(`${seed}-turn`).replace(/-/g, "").slice(0, 12), by: summary.author, startedAt: at };
    base.script = scriptFor(seed, at + 10_000, 40, "逐段翻译，翻完跑一遍测试。");
  } else if (summary.sub.state === "done") {
    base.records.push(assistantText(`${seed}-a1`, summary.sub.lastLine ?? "", summary.lastActiveAt));
  } else if (summary.sub.state === "failed") {
    base.turnFailure = { turnId: fixtureUuid(`${seed}-turn`).replace(/-/g, "").slice(0, 12), code: "failed", detail: summary.sub.lastLine ?? "" };
  }
  return base;
}

function initialChatOf(summary: RemoteSessionSummary, now: number): ChatState {
  if (summary.origin !== undefined) return initialMirrorChat(summary, now);
  const seed = summary.id.slice(0, 8);
  const base: ChatState = { records: [], authors: [], turn: null, script: [], version: 1 };
  if (summary.sub !== undefined) return linkedSubChat({ ...summary, sub: summary.sub }, now, base);
  const title = summary.title;
  if (title.startsWith("Plot memorization ratio vs dataset size")) {
    base.records.push(...referencesFromSam(seed, summary.id, summary.lastActiveAt - 2 * 60_000));
    base.authors.push({ recordId: `${seed}-u0`, author: summary.author });
    return base;
  }
  if (title.startsWith("推第 3 节的泛化界")) {
    const rounds = 37;
    for (let n = 0; n < rounds; n++) {
      const r = longRound(seed, n, now - (rounds - n) * 3 * 60_000);
      base.records.push(...r.items);
      base.authors.push(...r.authors);
    }
    return base;
  }
  if (title.startsWith("扫一遍采样超参") || title.startsWith("看几张采样图")) {
    const lines = title.startsWith("扫一遍")
      ? longSweepLines(summary.id, summary.dir, LONG_SWEEP_TURNS, summary.lastActiveAt)
      : pictureSessionLines(summary.id, summary.dir, summary.lastActiveAt);
    base.records.push(...recordsFromClaudeCodeLines(lines).records);
    for (const record of base.records) if (record.role === "user") base.authors.push({ recordId: record.id, author: summary.author });
    return base;
  }
  if (title.startsWith("确认最近邻用 DINOv2")) {
    const lines: [RemoteAuthor, string, string][] = [
      [SAM, "最近邻距离用 DINOv2 特征还是像素空间？我倾向 DINOv2，像素空间对平移太敏感。", "两种都可以算。DINOv2 特征对语义近似更稳，像素空间 L2 更容易解释。我先各跑 1000 张看分布。"],
      [SAM, "两种都跑，画在一张图里，横轴是距离分位数。", "已跑完：DINOv2 下记忆化样本在 0.02 分位以内明显聚集，像素空间几乎分不开。图在 figs/nn_dist.pdf。"],
      [SAM, "那正文就用 DINOv2，附录放像素空间的对照。阈值怎么定？", "建议用训练集内部最近邻距离的 1% 分位作阈值，这样不依赖生成样本。"],
      [SAM, "阈值按你说的定。把 1% 分位的具体数值和对应的记忆化比例列个表给我。", "| n | 阈值 | 记忆化比例 |\n|---|---|---|\n| 1k | 0.183 | 41.2% |\n| 5k | 0.201 | 12.7% |\n| 50k | 0.214 | 0.8% |\n\n比例随 n 下降的速度和第 3 节的界一致。"],
    ];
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
      base.stream = { messages: STREAM_MESSAGES, at: 0, phase: "thinking", pos: 0, pauseUntil: 0, written: 0 };
      base.partial = null;
    } else base.script = scriptFor(seed, started + 10_000, 40);
    return base;
  }
  if (title.startsWith("Sweep learning rate for the 50k split")) {
    // 对照：经命令行起的回合，没有逐字，按整条消息长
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
    // 断在半路的一轮：第二步调用发出去之后再没有下文（进程被杀 / 机器重启的样子）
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
    // 宽代码块、表格、很长的一行路径——右栏窄到 360 时看它不出横向滚动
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
  const id = `${seed}-u0`;
  const at = summary.lastActiveAt - 60_000;
  base.records.push(userItem(id, title, at), assistantText(`${seed}-a0`, `好的，已处理：${title}。`, summary.lastActiveAt));
  base.authors.push({ recordId: id, author: summary.author });
  return base;
}

/**
 * 副本里一条带三种引用的话（shared/task-ref.ts 的 share）：开给了同伴的（同一份关联里有它的副本，点开只读）、
 * 只给名字的、在另一台互联电脑上的（后两种点了说为什么）
 */
const FIXTURE_REFS_MESSAGE = [
  `评估设置照 <referenced_task id="${fixtureUuid("mirror-sam-06")}" title="DDIM 基线的评估脚本" share="open" /> 里的来，`,
  `背景见 <referenced_task id="${fixtureUuid("sam-local-notes")}" title="读书笔记：扩散模型综述" share="name" />，`,
  `FID 的统计量缓存在 <referenced_task id="${fixtureUuid("sam-local-cluster")}" title="集群上的 FID 统计量缓存" share="elsewhere" />。`,
].join("");

const NOT_SYNCED_IMAGE: ImageContent & { omitted: "not-synced" } = { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" };
const SAM_REPO = "/Users/sam/code/ddpm";

/** 同 mirror-read.ts 的 fromPlaceholder 摆回原位后的样子 */
function tooLargeTool(id: string, callId: string, toolName: string, bytes: number, at: number): RemoteRecord {
  const mark: RemoteOmitted = { omitted: "too-large", omittedBytes: bytes };
  return { id, role: "tool", toolCallId: callId, toolName, input: null, content: [], timestamp: at, status: "complete", isError: false, ...mark };
}

/** 同 mirror-read.ts 交出来的样子：内容、入参、details 都没有，带 other-session 标记 */
function otherSessionTool(id: string, callId: string, at: number): RemoteRecord {
  const mark: RemoteOtherSession = { omitted: "other-session" };
  return { id, role: "tool", toolCallId: callId, toolName: "read_task", input: {}, content: [], timestamp: at, status: "complete", isError: false, ...mark };
}

/**
 * 合成的聊天：一问一答。「DDPM 和 score matching」那条另外带一轮读附件、开网页、写笔记的工具活动——
 * 附件的读取结果是镜像上传时拿掉内容的样子（mirror-transform 的 attached-file），网页与写进聊天文件夹的笔记照传。
 */
const FIXTURE_CHATS: Readonly<Record<string, readonly string[]>> = {
  "DDPM 和 score matching 到底差在哪": [
    "DDPM 和 score matching 到底差在哪？我总觉得是同一件事换了个说法。",
    "差不多是同一件事。DDPM 预测加进去的噪声 ε，score matching 估计 ∇log p_t(x)；在高斯加噪下两者只差一个系数：s(x, t) = −ε / σ_t。区别主要在训练目标的加权和采样器：DDPM 按离散步的变分下界加权，score-based 的 SDE 视角把它看成连续时间，采样可以换成 ODE 求解器。",
    "那为什么 DDPM 论文里简化掉的损失反而效果更好？",
    "简化损失把每个时间步的权重拉平了，等于给中等噪声水平更多权重——那一段对样本质量影响最大。按变分下界加权会把大部分权重压在很小的 t 上，似然好看，FID 反而差。",
  ],
  "答辩幻灯片怎么排": [
    "答辩 20 分钟，幻灯片按什么顺序排比较好？",
    "常见的排法：问题与动机 2 页，相关工作 1 页，方法 5 到 6 页，实验 5 页，局限与下一步 1 页，总结 1 页。方法部分先给一张总图，再逐块展开；实验先放主结果表，再放消融。",
  ],
};

const SAM_CHAT_FOLDER = "/Users/sam/Library/Application Support/Orbita/workbenches/chat-ddpm";
const SAM_ATTACHED_PAPER = "/Users/sam/Library/Application Support/Orbita/sessions/chat-ddpm.attachments/p1/song2021-sde.pdf";

function chatToolRound(seed: string, at: number): { records: RemoteRecord[]; userId: string } {
  const userId = `${seed}-ut`;
  const note = `${SAM_CHAT_FOLDER}/ddpm-vs-score.md`;
  return {
    userId,
    records: [
      {
        id: userId,
        role: "user",
        content: [
          { type: "text", text: "附件是 Song 2021 那篇，帮我对一下第 3 节，再查查有没有后来的勘误，最后整理成一页笔记。" },
          { type: "text", text: filesBlockOf([{ path: SAM_ATTACHED_PAPER, kind: "file" }]) },
        ],
        timestamp: at,
      },
      assistantCall(`${seed}-at1`, "先读附件第 3 节。", `${seed}-kt1`, "read_pdf", { path: SAM_ATTACHED_PAPER, pages: "5-8" }, at + 4_000),
      toolItem(`${seed}-tt1`, `${seed}-kt1`, "read_pdf", { path: SAM_ATTACHED_PAPER, pages: "5-8" }, "", at + 6_000),
      assistantCall(`${seed}-at2`, "再查一下后来的勘误。", `${seed}-kt2`, "browser_navigate", { url: "score-based generative modeling SDE errata" }, at + 9_000),
      toolItem(`${seed}-tt2`, `${seed}-kt2`, "browser_navigate", { url: "score-based generative modeling SDE errata" }, "Loaded: Search results — 10 results", at + 12_000),
      assistantCall(`${seed}-at3`, "", `${seed}-kt3`, "write", { path: note, content: "# DDPM 与 score matching\n" }, at + 20_000),
      toolItem(`${seed}-tt3`, `${seed}-kt3`, "write", { path: note }, `Successfully wrote 1.2 KB to ${note}`, at + 21_000),
      assistantText(
        `${seed}-at4`,
        "第 3 节的式 (6) 就是上面那个系数关系；没有找到勘误。笔记写在这条聊天的文件夹里：ddpm-vs-score.md。",
        at + 30_000,
      ),
    ],
  };
}

function initialMirrorChat(summary: RemoteSessionSummary, now: number): ChatState {
  const seed = summary.id.slice(0, 8);
  const base: ChatState = { records: [], authors: [], turn: null, script: [], version: 1 };
  const title = summary.title;
  if (summary.origin?.readable === false) {
    return { ...base, failure: { failure: "unsupported-format", detail: "orbita.session-jsonl v2" } };
  }
  if (title.startsWith("这三张 loss 曲线截图")) {
    base.records.push(...picturesMirrorRecords(seed, SAM_REPO, summary.lastActiveAt));
    const first = base.records.find((record) => record.role === "user");
    if (first !== undefined) base.authors.push({ recordId: first.id, author: summary.author });
    return base;
  }
  if (summary.origin?.chat === true) {
    const at = summary.lastActiveAt - 6 * MIN;
    const exchange = FIXTURE_CHATS[title] ?? FIXTURE_CHATS["DDPM 和 score matching 到底差在哪"] ?? [];
    exchange.forEach((text, index) => {
      const id = `${seed}-${index % 2 === 0 ? "u" : "a"}${index}`;
      base.records.push(index % 2 === 0 ? userItem(id, text, at + index * 60_000) : assistantText(id, text, at + index * 60_000));
      if (index % 2 === 0) base.authors.push({ recordId: id, author: summary.author });
    });
    if (title === "DDPM 和 score matching 到底差在哪") {
      const tools = chatToolRound(seed, summary.lastActiveAt - MIN);
      base.records.push(...tools.records);
      base.authors.push({ recordId: tools.userId, author: summary.author });
    }
    return base;
  }
  if (title === "Baseline FID numbers") {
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
      userItem(`${seed}-u3`, FIXTURE_REFS_MESSAGE, at + 31 * MIN),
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

/** 约每秒 50 字，接近真实输出。三段写完从头循环（id 不重复），截图任何时候拍都在写。 */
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
    // 同一次推送里落成记录、partial 清空，不会出现两遍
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

/** 游标就是「已经给过的记录条数」 */
export class RemoteChatFixture {
  private readonly scene: RemoteFixtureScene;
  private readonly chats = new Map<string, ChatState>();
  private readonly summaries = new Map<string, RemoteSessionSummary>();
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly emitters = new Map<string, () => void>();

  private readonly onSnapshot: (snapshot: RemoteSnapshot) => void;

  constructor(scene: RemoteFixtureScene, onSnapshot: (snapshot: RemoteSnapshot) => void = () => undefined) {
    this.scene = scene;
    this.onSnapshot = onSnapshot;
    for (const workspace of fixtureSnapshot(scene, Date.now()).workspaces) {
      for (const summary of workspace.sessions) this.summaries.set(summary.id, summary);
    }
  }

  /** 契约要求 handler 再查一遍 */
  knowsWorkspace(ref: { host: string; dir: string }): boolean {
    ref = fixtureRef(ref);
    return fixtureSnapshot(this.scene, Date.now()).workspaces.some((w) => w.host === ref.host && w.dir === ref.dir);
  }

  private isMirror(ref: RemoteSessionRef): boolean {
    return this.summaries.get(ref.sessionId)?.origin !== undefined;
  }

  /** 口径同 RemoteChatService.readOnlyReason；按当下的快照算，改名 / 认领之后「我」会变 */
  readOnlyReason(ref: RemoteSessionRef): "mirror" | "not-mine" | null {
    ref = fixtureRef(ref);
    if (ref.mirror !== undefined || this.isMirror(ref)) return "mirror";
    const workspace = fixtureSnapshot(this.scene, Date.now()).workspaces.find((w) => w.host === ref.host && w.dir === ref.dir);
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
          ? // 新开的（客户端生成的 UUID）：空记录
            { records: [], authors: [], turn: null, script: [], version: 1 }
          : initialChat(summary, Date.now());
      this.chats.set(ref.sessionId, state);
    }
    return state;
  }

  private mirrorInfo(ref: RemoteSessionRef): { syncedAt: number; ownerOnline: boolean } | undefined {
    if (!this.isMirror(ref)) return undefined;
    const now = Date.now();
    const found = fixtureSnapshot(this.scene, now)
      .workspaces.flatMap((w) => w.sessions)
      .find((summary) => summary.id === ref.sessionId)?.origin;
    return found === undefined ? undefined : { syncedAt: found.syncedAt, ownerOnline: found.ownerOnline };
  }

  read(ref: RemoteSessionRef, cursor: string | undefined): RemoteReadResult {
    ref = fixtureRef(ref);
    if (fixtureHostOffline(this.scene, ref.host, Date.now())) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT, fixture: true };
    const state = this.chat(ref);
    settleHandoff(state, ref.sessionId, Date.now());
    if (FIXTURE_UNSHARED.has(ref.sessionId)) {
      return { ok: false, failure: "missing", detail: "the owner stopped sharing this session", fixture: true };
    }
    if (FIXTURE_DELETED.has(ref.sessionId)) return { ok: false, failure: "missing", detail: "no transcript file for this session", fixture: true };
    if (state.failure !== undefined) return { ok: false, failure: state.failure.failure, detail: state.failure.detail, fixture: true };
    landPendingUser(state, Date.now());
    const mirror = this.mirrorInfo(ref);
    const from = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
    const reset = cursor === undefined || !Number.isFinite(from) || from > state.records.length;
    const start = reset ? 0 : from;
    const agentModel = state.agentModel;
    const records = state.records
      .slice(start)
      .map((record) => (agentModel !== undefined && record.role === "assistant" ? { ...record, model: agentModel } : record));
    const ids = new Set(records.map((r) => r.id));
    // 署名按名册现查：改名之后，过去的消息也换成新名字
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

  watch(ref: RemoteSessionRef, push: (result: RemoteReadResult) => void): () => void {
    ref = fixtureRef(ref);
    this.unwatch(ref.sessionId);
    let cursor: string | undefined;
    let running = this.chat(ref).turn !== null;
    const emit = (): void => {
      const result = this.read(ref, cursor);
      if (result.ok) cursor = result.cursor;
      push(result);
      const now = this.chat(ref).turn !== null;
      if (now !== running && !this.isMirror(ref)) {
        running = now;
        this.live(ref.sessionId, now ? "running" : (this.chat(ref).turnFailure ?? null) !== null ? "failed" : "waiting");
      }
    };
    this.emitters.set(ref.sessionId, emit);
    emit();
    // 变了推一份（连回来推整份，同真实一支的轮询恢复）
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
      // 看守问的时候也会收，谁先到谁收
      if (state.handoff !== undefined) {
        if (settleHandoff(state, ref.sessionId, Date.now())) emit();
        return;
      }
      if (state.pendingUser !== undefined) {
        if (landPendingUser(state, Date.now())) emit();
        return;
      }
      const lead = leadText(state.script[0]);
      const writing = state.partial;
      if (writing !== undefined && writing !== null && writing.stopped !== true && lead !== null && writing.text.length < lead.length * 0.7) {
        state.partial = { ...writing, text: lead.slice(0, Math.ceil(lead.length * 0.7)) };
        emit();
        return;
      }
      const next = state.script.shift();
      if (next === undefined) {
        // Sam Lee 那条一直跑，截图要它在跑；交给子会话的那条在等它在跑的子会话，同样一直跑
        if (state.turn.by?.id === ME.id && ref.sessionId !== fixtureUuid(AGENT_ME_PARENT)) {
          state.records.push(assistantText(`${ref.sessionId.slice(0, 8)}-done-${state.records.length}`, `这一轮做完了。结果已写进 [summary.xlsx](${ref.dir}/results/summary.xlsx)，需要我接着做什么？`, Date.now()));
          state.turn = null;
          state.partial = null;
          emit();
        }
        return;
      }
      state.records.push({ ...next, timestamp: Date.now() });
      // 契约：整条进 records 时 partial 同一次推送里清掉
      state.partial = null;
      emit();
    }, 1_500);
    this.timers.set(ref.sessionId, timer);
    return () => this.unwatch(ref.sessionId);
  }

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

  private live(sessionId: string, state: RemoteSessionSummary["state"]): void {
    if (!this.summaries.has(sessionId)) return;
    FIXTURE_LIVE.set(sessionId, { state, lastActiveAt: Date.now() });
    this.onSnapshot(remoteFixture(this.scene, Date.now()));
  }

  private unwatch(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer !== undefined) clearInterval(timer);
    this.timers.delete(sessionId);
    this.emitters.delete(sessionId);
  }

  /** 同真实一支：主进程按快照先拒别人的、镜像；空名回到自动的标题 */
  renameSession(args: RemoteRenameSessionArgs): RemoteSessionEditResult {
    const ref = fixtureRef(args);
    const refused = this.editRefusal(ref);
    if (refused !== null) return refused;
    const title = args.title.trim().split(/\s+/).join(" ");
    if (title === "") FIXTURE_TITLES.delete(ref.sessionId);
    else FIXTURE_TITLES.set(ref.sessionId, title);
    this.onSnapshot(remoteFixture(this.scene, Date.now()));
    return { ok: true };
  }

  /** 在跑的拒；删掉之后开着它的那一处收到「已经不在了」 */
  deleteSession(args: RemoteSessionRef): RemoteSessionEditResult {
    const ref = fixtureRef(args);
    const refused = this.editRefusal(ref);
    if (refused !== null) return refused;
    const summary = fixtureSnapshot(this.scene, Date.now()).workspaces.flatMap((w) => w.sessions).find((s) => s.id === ref.sessionId);
    if (summary?.state === "running" || (this.chats.get(ref.sessionId)?.turn ?? null) !== null) {
      return { ok: false, failure: "running", detail: "a turn of this session is running; stop it first" };
    }
    FIXTURE_DELETED.add(ref.sessionId);
    this.emitters.get(ref.sessionId)?.();
    this.onSnapshot(remoteFixture(this.scene, Date.now()));
    return { ok: true };
  }

  private editRefusal(ref: RemoteSessionRef): Extract<RemoteSessionEditResult, { ok: false }> | null {
    if (fixtureHostOffline(this.scene, ref.host, Date.now())) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT };
    const workspace = fixtureSnapshot(this.scene, Date.now()).workspaces.find((w) => w.host === ref.host && w.dir === ref.dir);
    if (workspace?.sessionEdits !== true) return { ok: false, failure: "old-helper", detail: "unknown-command: unknown cmd: session-rename" };
    if (FIXTURE_DELETED.has(ref.sessionId) || !workspace.sessions.some((s) => s.id === ref.sessionId)) return { ok: false, failure: "missing", detail: "no session with this id in a shared workspace" };
    if (this.readOnlyReason(ref) !== null) return { ok: false, failure: "read-only", detail: "only the person who started this session can rename or delete it" };
    return null;
  }

  private readonly breaksTried = new Set<string>();

  /** 设置页「装 Orbita」：放过的那台只核对一下；studio 第一次传到一多半断掉；名字带 putbreaks 的（加电脑时用）每次都断 */
  async prepareRunner(name: string, onInstall: (state: RunnerInstallState) => void): Promise<RunnerPrepareResult> {
    const host = fixtureOriginalName(name);
    FIXTURE_STANDING_DONE.add(host);
    const alwaysBreaks = host.includes("putbreaks");
    if (fixtureRunnerReady(host) && !alwaysBreaks) {
      onInstall({ phase: "preparing" });
      await new Promise((resolve) => setTimeout(resolve, 800));
      onInstall({ phase: "ready" });
      return { ok: true };
    }
    const breaks = alwaysBreaks || (FIXTURE_UPLOAD_BREAKS.has(host) && !this.breaksTried.has(host));
    this.breaksTried.add(host);
    return fixtureInstall(host, onInstall, { buildTimesOut: false, breakAt: breaks ? 60 : null });
  }

  /**
   * 用自己的服务发话：没放过 Orbita 的那台先演一遍本机备执行器与上传（进度经 onInstall 推出去，约 25 秒），
   * 句子里有「备不好」就演本机备执行器超时，有「放不上」就演上传断了。
   * 之后同 Claude Code 那一支，只是回答记成选的那个模型
   */
  async sendAgent(args: RemoteSendArgs, onInstall: (state: RunnerInstallState) => void, options: { byAgent?: boolean } = {}): Promise<RemoteSendResult> {
    args = fixtureRef(args);
    const agent = args.agent;
    if (agent === undefined) return this.send(args, options);
    if (!fixtureRunnerReady(args.host)) {
      FIXTURE_STANDING_DONE.add(fixtureOriginalName(args.host));
      const installed = await fixtureInstall(args.host, onInstall, { buildTimesOut: args.text.includes("备不好"), breakAt: args.text.includes("放不上") ? 60 : null });
      if (!installed.ok) return { started: false, failure: "runner", detail: installed.detail, install: installed.failure };
    }
    const result = this.send(args, options);
    if (result.started) this.chat(args).agentModel = { provider: agent.providerId, id: agent.modelId };
    return result;
  }

  send(args: RemoteSendArgs, options: { byAgent?: boolean } = {}): RemoteSendResult {
    args = fixtureWithRefFiles(fixtureRef(args), this.scene);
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
    const now = Date.now();
    const id = `${args.sessionId.slice(0, 8)}-sent-${state.records.length}-${now.toString(36)}`;
    const me: RemoteAuthor = { id: meId, name: identityOf(args.host).people.get(meId) ?? "" };
    const turnId = createHash("sha1").update(id).digest("hex").slice(0, 12);
    state.turn = { turnId, by: me, startedAt: now };
    // 契约语义：新回合起来，上一回合的失败与停下时留着的半截回复都清掉
    state.turnFailure = null;
    state.partial = null;
    if (options.byAgent === true) {
      const plan = fixtureHandoffPlan(args.text);
      state.records.push(userItem(id, args.text, now));
      state.authors.push({ recordId: id, author: me });
      state.script = [];
      state.handoff = { turnId, endsAt: now + plan.durationMs, outcome: plan.outcome };
      return { started: true, turnId };
    }
    // 选 fable 演「这台互联电脑用不了这个模型」
    const fail = args.model === "fable" ? FIXTURE_MODEL_REFUSED : undefined;
    state.pendingUser = { id, text: args.text, author: me, at: now + FIXTURE_USER_DELAY_MS, ...(fail === undefined ? {} : { fail }) };
    state.script = scriptFor(`${args.sessionId.slice(0, 8)}-${state.records.length}`, now + FIXTURE_USER_DELAY_MS + 1_500, 4, SEND_LEAD);
    this.live(args.sessionId, "running");
    return { started: true, turnId };
  }

  /**
   * 不认识的回合（应用重启过，fixture 的内存没了）当作「合上电脑的那段时间里做完了」：
   * 补一条做完的回答再回结局，演重启后接上没交回的活
   */
  turnOutcome(ref: RemoteSessionRef, turnId: string): TurnOutcome {
    ref = fixtureRef(ref);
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
    args = fixtureRef(args);
    if (fixtureHostOffline(this.scene, args.host, Date.now())) return { stopped: false, reason: "offline", detail: FIXTURE_TIMEOUT };
    const state = this.chat(args);
    if (state.turn === null || state.turn.turnId !== args.turnId) return { stopped: false, reason: "not-running", detail: "这一轮已经结束了" };
    state.turn = null;
    state.script = [];
    if (state.handoff !== undefined) {
      const ended = state.ended ?? new Map<string, Extract<TurnOutcome, { state: "ended" }>>();
      ended.set(state.handoff.turnId, { state: "ended", failure: null, finalText: null });
      state.ended = ended;
      delete state.handoff;
    }
    // 那一行不会再来（界面那边把这句留着，见 renderer 的 remote-echo.ts）
    delete state.pendingUser;
    // 同真实一支：停下那一刻写出来的半截回复留着、标 stopped
    const left = state.partial ?? null;
    state.partial = left === null || (left.text === "" && left.thinking === "") ? null : { ...left, stopped: true };
    delete state.stream;
    return { stopped: true };
  }
}

// ORBITA_CLOUD_FIXTURE=empty|typical|full 定初始的互联电脑名单。
// 全是合成数据：不读 remote.json、不发 ssh、不碰本机 ~/.ssh。添加时按 SSH 地址里的主机名确定地给结果（见 draftProbe）。

const DAY_MS = 24 * 60 * 60 * 1000;
const HOME = "/home/dev";

interface FixtureComputer {
  computer: CloudComputer;
  probe: CloudProbe;
}

function autoLoginDir(loginDirs: CloudLoginDir[]): CloudLoginDir | null {
  return loginDirs.find((d) => d.state === "usable") ?? loginDirs.find((d) => d.state === "unknown") ?? null;
}

const FIXTURE_AGENT_PATHS: Readonly<Record<CloudAgentTool, string>> = {
  codex: `${HOME}/.local/bin/codex`,
  kimi: `${HOME}/.kimi-code/bin/kimi`,
  antigravity: `${HOME}/.local/bin/agy`,
};

function fixtureAgents(tools: readonly CloudAgentTool[], claude: readonly string[]): CloudAgentsFound {
  const paths: Partial<Record<CloudAgentTool, string>> = {};
  for (const tool of tools) paths[tool] = FIXTURE_AGENT_PATHS[tool];
  return {
    tools: [...tools],
    runner: false,
    ...(tools.length === 0 ? {} : { paths }),
    copies: {
      "claude-code": [...claude],
      codex: tools.includes("codex") ? [FIXTURE_AGENT_PATHS.codex] : [],
      kimi: tools.includes("kimi") ? [FIXTURE_AGENT_PATHS.kimi] : [],
      antigravity: tools.includes("antigravity") ? [FIXTURE_AGENT_PATHS.antigravity] : [],
    },
  };
}

interface FixtureProbeExtra {
  claudePath?: string | null;
  python3?: boolean;
  retention?: CloudRetention;
  os?: CloudOs;
  tools?: CloudAgentTool[];
  /** 不给 = 只有 claudePath 那一份 */
  claudeCopies?: string[];
  signIns?: Partial<Record<LinkedAgentId, CloudSignInFacts>>;
}

function okProbe(host: string, loginDirs: CloudLoginDir[], extra?: FixtureProbeExtra): CloudProbe {
  const claudePath = extra?.claudePath === undefined ? `${HOME}/.local/bin/claude` : extra.claudePath;
  return {
    reachable: true,
    me: null,
    people: [],
    home: HOME,
    claudePath,
    python3: extra?.python3 ?? true,
    os: extra?.os ?? (extra?.python3 === false ? "unknown" : osOf(host)),
    loginDirs,
    loginDir: autoLoginDir(loginDirs),
    agents: fixtureAgents(extra?.tools ?? [], extra?.claudeCopies ?? (claudePath === null ? [] : [claudePath])),
    ...(extra?.retention === undefined ? {} : { retention: extra.retention }),
    ...(extra?.signIns === undefined ? {} : { signIns: extra.signIns }),
  };
}

const SIGNED_AT = Date.now() - 3 * DAY_MS;

/** 从 Orbita 登录、记在 who 名下；fileAfter = 登录文件比记录晚多久（超过五分钟就当在外面又登了一次） */
function signedIn(who: RemoteAuthor | null, fileAfter = 0): CloudSignInFacts {
  return { signedIn: true, fileAt: SIGNED_AT + fileAfter, record: who === null ? null : { personId: who.id, name: who.name, at: SIGNED_AT } };
}

const NOT_SIGNED_IN: CloudSignInFacts = { signedIn: false, fileAt: null, record: null };
const KEYRING: CloudSignInFacts = { signedIn: null, fileAt: null, record: null };

function fixtureComputers(kind: "empty" | "typical" | "full", now: number): FixtureComputer[] {
  const good = (dir: string, days: number): CloudLoginDir => ({ dir, state: "usable", expiresAt: now + days * DAY_MS });
  const gpubox: FixtureComputer = {
    computer: { id: "gpubox", name: "gpubox", ssh: "dev@100.64.0.10", claudeConfigDir: null, me: null, roster: null },
    probe: okProbe("gpubox", [good(`${HOME}/.config/orca/claude-profiles/main/home`, 21), { dir: `${HOME}/.claude`, state: "expired", expiresAt: now - 3 * DAY_MS }], {
      retention: { dir: `${HOME}/.config/orca/claude-profiles/main/home`, days: 3650 },
      tools: ["codex", "kimi"],
      signIns: { "claude-code": signedIn(SAM, 60_000), codex: signedIn(KAI), kimi: NOT_SIGNED_IN, antigravity: KEYRING },
    }),
  };
  const labbox: FixtureComputer = {
    computer: { id: "labbox", name: "labbox", ssh: "dev@labbox", claudeConfigDir: null, me: null, roster: null },
    // 登录文件比记录晚了一天：有人在 Orbita 外面又登了一次，不知道是谁
    probe: okProbe("labbox", [good(`${HOME}/.claude`, 9)], {
      retention: { dir: `${HOME}/.claude`, days: "default" },
      signIns: { "claude-code": signedIn(LENA, DAY_MS), codex: NOT_SIGNED_IN, kimi: NOT_SIGNED_IN, antigravity: KEYRING },
    }),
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
      probe: okProbe("mac-mini", [{ dir: "/Users/alex/.claude", state: "expired", expiresAt: now - 2 * DAY_MS }], {
        retention: { dir: "/Users/alex/.claude", days: 14 },
      }),
    },
    {
      computer: { id: "studio", name: "studio", ssh: "dev@studio", claudeConfigDir: null, me: null, roster: null },
      // 这个账号下没装 Claude Code（人自己的登录下装的不算）
      probe: okProbe("studio", [], { claudePath: null }),
    },
    {
      computer: { id: "render-box", name: "render-box", ssh: "render@10.0.0.42", claudeConfigDir: null, me: null, roster: null },
      // settings.json 读不懂：中性的一行，不给命令
      // 没有 .credentials.json（登录在钥匙串 / 环境变量里）：中性的「看不出」，照样能发话
      probe: okProbe("render-box", [{ dir: "/home/render/.claude", state: "unknown", expiresAt: null }], { retention: { dir: "/home/render/.claude", days: "unknown" } }),
    },
    {
      computer: { id: "nas", name: "nas", ssh: "admin@nas.local", claudeConfigDir: null, me: null, roster: null },
      probe: okProbe("nas", [], { claudePath: null, python3: false }),
    },
    {
      computer: { id: "lab-pc", name: "lab-pc", ssh: "dev@192.168.1.20", claudeConfigDir: null, me: null, roster: null },
      // 团队账号下有两份 Claude Code：安装脚本装的那份在用，Homebrew 目录里的那份多出来
      probe: okProbe("lab-pc", [good("/home/dev/.claude", 30)], {
        tools: ["codex", "antigravity"],
        claudeCopies: [`${HOME}/.local/bin/claude`, "/usr/local/bin/claude"],
        signIns: {
          "claude-code": signedIn(ME),
          codex: signedIn(null),
          kimi: NOT_SIGNED_IN,
          antigravity: { signedIn: null, fileAt: null, record: { personId: THEO.id, name: THEO.name, at: SIGNED_AT } },
        },
      }),
    },
    {
      computer: { id: "nuc", name: "nuc", ssh: "dev@nuc.lan", claudeConfigDir: null, me: null, roster: null },
      probe: okProbe("nuc", [good("/home/dev/.claude", 30)], { tools: ["kimi"] }),
    },
    {
      computer: { id: RELAY_OLD_HOST, name: RELAY_OLD_HOST, ssh: `dev@${RELAY_OLD_HOST}`, claudeConfigDir: null, me: null, roster: null },
      probe: okProbe(RELAY_OLD_HOST, [good("/home/dev/.claude", 30)]),
    },
  ];
}

function hostOf(ssh: string): string {
  const parsed = parseSshAddress(ssh);
  if (parsed.ok) return parsed.address.host;
  return ssh.includes("@") ? ssh.slice(ssh.indexOf("@") + 1) : ssh;
}

function portOf(ssh: string): number {
  const parsed = parseSshAddress(ssh);
  return (parsed.ok ? parsed.address.port : null) ?? 22;
}

/** 同 OpenSSH，非 22 端口记成 [主机]:端口 */
function knownNameOf(ssh: string): string {
  const port = portOf(ssh);
  return port === 22 ? hostOf(ssh) : `[${hostOf(ssh)}]:${String(port)}`;
}

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** 形状与真的一样：线格式、32 字节 */
function syntheticEd25519(seed: string): string {
  return Buffer.concat([field(Buffer.from("ssh-ed25519")), field(createHash("sha256").update(seed).digest())]).toString("base64");
}

function fixtureHostFingerprint(host: string): string {
  return sshFingerprint(syntheticEd25519(`host:${host}`));
}

function fixtureHostFingerprints(host: string): CloudHostFingerprints {
  return [
    { type: "ssh-ed25519", fingerprint: fixtureHostFingerprint(host) },
    { type: "ecdsa-sha2-nistp256", fingerprint: sshFingerprint(syntheticEd25519(`host-ecdsa:${host}`)) },
    { type: "ssh-rsa", fingerprint: sshFingerprint(syntheticEd25519(`host-rsa:${host}`)) },
  ];
}

const WAITKEY_MS = 20_000;

const INVITE_DOWN_MS = 30_000;

const HOUR_MS = 3_600_000;

/** 做不了邀请码的那一台 */
const OLD_HELPER_HOST = "studio";

/** 加中转站只能手动的那一台 */
const RELAY_OLD_HOST = "edge-box";

function fixtureInviteId(seed: string): string {
  return createHash("sha256").update(`orbita-fixture-invite:${seed}`).digest("hex").slice(0, 32);
}

/** Windows 自带 OpenSSH 9.5 在慢而丢包的线路上打出来的两行 */
function bannerTimeout(host: string, port: number): string {
  return `Connection timed out during banner exchange\nConnection to ${host} port ${String(port)} timed out`;
}

const PORTBOX_PORT = 2201;

/** 只出现在原话里，从不读写 */
const FIXTURE_KNOWN_HOSTS = "/Users/alex/.ssh/known_hosts";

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
  // 这台设备刚建好的团队账号：没装 Claude Code、没登录过
  if (user.startsWith("orbita-")) return okProbe(host, [], { claudePath: null });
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
  private linkSeq = 0;
  private readonly scene: RemoteFixtureScene;
  private readonly linkViews = new Map<string, CloudLinkView>();
  private readonly onLinks: (views: CloudLinkView[]) => void;
  private readonly trustedHosts = new Set<string>();
  private readonly pendingHostKeys = new Map<string, { name: string; fingerprint: string }>();
  private readonly waitKeySince = new Map<string, number>();
  private readonly now: () => number;
  private localKey: "present" | "gone" | "generated" = "present";
  private readonly authorized = new Map<string, Set<string>>();
  /** 一秒内连着问的算同一轮（开发模式下页面一打开会问两遍） */
  private readonly authAsked = new Map<string, { round: number; at: number }>();
  private readonly drafts = new Map<string, CloudRelayDraft>();
  private readonly relayKeys = new Map<string, string>();
  private readonly tunnels = new Map<string, RelayTunnelTarget>();
  /** 被邀请方：用邀请码登记过公钥的主机 */
  private readonly redeemed = new Set<string>();
  /** 邀请方：每台互联电脑上还开着的邀请（同助手的 invites.json 里 open 的那几条） */
  private readonly invites = new Map<string, CloudInvite[]>();
  private readonly downSince = new Map<string, number>();
  /** 同 remote.json 每台的 meRename */
  private readonly meRenames = new Map<string, MeRename>();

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
    // gpubox 上我是管理员：已经发出去两份还没人用的邀请
    const start = now();
    this.invites.set(HOST, [
      { id: fixtureInviteId("first"), expiresAt: start + Math.round(5.6 * HOUR_MS) },
      { id: fixtureInviteId("second"), expiresAt: start + Math.round(23.4 * HOUR_MS) },
    ]);
  }

  private openInvites(host: string): CloudInvite[] {
    const now = this.now();
    const open = (this.invites.get(host) ?? []).filter((invite) => invite.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt);
    this.invites.set(host, open);
    return open.map((invite) => ({ ...invite }));
  }

  /** 同助手 invite_caller：管理员与「可以邀请」的人 */
  private inviteHost(computerId: string): { host: string } | { ok: false; failure: "offline" | "not-found" | "no-name" | "not-allowed" | "unsupported"; detail: string } {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    if (host === OLD_HELPER_HOST) return { ok: false, failure: "unsupported", detail: "unknown-command: unknown cmd: invite-create" };
    const me = meOn(host);
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    const identity = identityOf(host);
    if (!identity.managers.has(me) && !identity.invite.has(me)) return { ok: false, failure: "not-allowed", detail: "only managers and people allowed to invite can send invitations" };
    return { host };
  }

  /** 码是真编出来的（秘密现生成），fixture 只是不去互联电脑上登记 */
  inviteCreate(computerId: string): CloudInviteCreateResult {
    const target = this.inviteHost(computerId);
    if ("ok" in target) return target;
    const fresh = freshInviteSecret();
    const invite: CloudInvite = { id: randomBytes(16).toString("hex"), expiresAt: Math.floor((this.now() + 24 * HOUR_MS) / 1000) * 1000 };
    this.invites.set(target.host, [...this.openInvites(target.host), invite]);
    return { ok: true, code: fresh.codeFor(invite.expiresAt), invite, invites: this.openInvites(target.host) };
  }

  inviteWithdraw(computerId: string, inviteId: string): CloudInviteWithdrawResult {
    const target = this.inviteHost(computerId);
    if ("ok" in target) return target;
    this.invites.set(target.host, this.openInvites(target.host).filter((invite) => invite.id !== inviteId));
    return { ok: true, invites: this.openInvites(target.host) };
  }

  /**
   * 被邀请方，按主机名演：inviteused / inviteexpired / invitewithdrawn 是那边说的三种作废；
   * 别的 invite* 登记成功。临时钥匙文件是真的（主进程的 InviteKeyStore），这里不碰
   */
  inviteRedeem(ssh: string, expiresAt: number): CloudInviteRedeemResult {
    const host = hostOf(ssh);
    if (host.includes("inviteused")) return { ok: false, failure: "used", detail: `${ssh}: Permission denied (publickey).` };
    if (host.includes("inviteexpired") || this.now() >= expiresAt) return { ok: false, failure: "expired", detail: "this invitation has expired" };
    if (host.includes("invitewithdrawn")) return { ok: false, failure: "withdrawn", detail: "this invitation was withdrawn" };
    if (this.inviteDown(host)) return { ok: false, failure: "offline", detail: bannerTimeout(host, portOf(ssh)) };
    this.redeemed.add(host);
    return { ok: true, added: true };
  }

  /** invitedown：第一次连之后的 INVITE_DOWN_MS 里连不上，之后好了 */
  private inviteDown(host: string): boolean {
    if (!host.includes("invitedown")) return false;
    const since = this.downSince.get(host) ?? this.now();
    this.downSince.set(host, since);
    return this.now() - since < INVITE_DOWN_MS;
  }

  links(): CloudLinkView[] {
    return [...this.linkViews.values()];
  }

  /** 交接挑引擎用：按名字（RemoteWorkspace.host） */
  probeByName(name: string): CloudProbe | null {
    const entry = this.computers.find((each) => each.computer.name === fixtureCurrentName(name));
    return entry === undefined ? null : this.probeOf(entry);
  }

  private probeOf(entry: FixtureComputer): CloudProbe {
    if (!fixtureHostOffline(this.scene, entry.computer.name, Date.now())) return entry.probe;
    return { reachable: false, reason: "timeout", detail: FIXTURE_TIMEOUT };
  }

  link(args: CloudLinkArgs): CloudLinkResult {
    if (this.linkViews.has(args.localWorkspaceId)) return { ok: false, failure: "already-linked", detail: "already shared" };
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    const target = fixtureSnapshot(this.scene, Date.now()).workspaces.find((w) => w.host === host && w.id === args.cloudWorkspaceId);
    if (target === undefined) return { ok: false, failure: "unknown-workspace", detail: args.cloudWorkspaceId };
    const linkId = `lk-${createHash("sha1").update(`orbita-fixture-local-link:${args.localWorkspaceId}:${String(++this.linkSeq)}`).digest("hex").slice(0, 16)}`;
    if (sessionOfLinkKey(args.localWorkspaceId) === null) {
      FIXTURE_OWN_LINKS.set(target.id, linkId);
      FIXTURE_LAST_OWN_LINKS.set(target.id, linkId);
    }
    this.linkViews.set(args.localWorkspaceId, {
      localWorkspaceId: args.localWorkspaceId,
      linkId,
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

  unlink(args: CloudUnlinkArgs): CloudUnlinkResult {
    const view = this.linkViews.get(args.localWorkspaceId);
    if (view === undefined) return { ok: true, deleted: true };
    if (view.state === "failing" || view.state === "pending-unlink" || fixtureHostOffline(this.scene, view.computerName, Date.now())) {
      this.linkViews.set(args.localWorkspaceId, { ...view, state: "pending-unlink", failure: null, pendingSessions: 0 });
      this.emitLinks();
      return { ok: true, deleted: false };
    }
    this.linkViews.delete(args.localWorkspaceId);
    if (FIXTURE_OWN_LINKS.get(view.cloudWorkspaceId) === view.linkId) FIXTURE_OWN_LINKS.delete(view.cloudWorkspaceId);
    this.emitLinks();
    return { ok: true, deleted: true };
  }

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
          : // 演一条会话被助手确定性地拒收（立即同步再试还是被拒）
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

  meHosts(): MeHost[] {
    return this.get().computers.map((c) => ({ id: c.id, name: c.name, me: c.me, rename: c.me === null ? null : (this.meRenames.get(c.id) ?? null) }));
  }

  updateMeRenames(change: (host: MeHost) => MeRename | null | undefined): void {
    for (const host of this.meHosts()) {
      const next = change(host);
      if (next === null) this.meRenames.delete(host.id);
      else if (next !== undefined) this.meRenames.set(host.id, next);
    }
  }

  add(draft: CloudComputerDraft): CloudSettings {
    this.seq += 1;
    const id = `${draft.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40) || "cloud"}-${this.seq}`;
    this.computers.push({ computer: { id, name: draft.name.trim(), ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, me: null, roster: null }, probe: draftProbe(draft, this.trustedHosts) });
    if (hostOf(draft.ssh).includes("teambox")) {
      FIXTURE_IDENTITIES.set(draft.name.trim(), fixtureIdentity(null, [SAM, ME], { managers: [SAM] }));
    }
    return this.get();
  }

  update(next: CloudComputerUpdate): CloudSettings {
    const at = this.computers.find((c) => c.computer.id === next.id);
    if (at !== undefined) {
      const sshChanged = at.computer.ssh !== next.ssh;
      renameFixtureComputer(at.computer.name, next.name.trim());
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
      // 同真实一支：移除只丢本机记着的「我」，名册不动（认领错了的退路：移除再添加 = 重新起名）
      identityOf(this.computers[index]?.computer.name ?? "").local = null;
      this.computers.splice(index, 1);
      this.meRenames.delete(id);
      // 同真实一支：互联电脑上的副本不动
      for (const [local, view] of this.linkViews) if (view.computerId === id) this.linkViews.delete(local);
      this.emitLinks();
    }
    return this.get();
  }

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
    if (identity.managers.size === 0) identity.managers.add(id);
    identity.local = { id, name };
    this.meRenames.delete(entry.computer.id);
    return { ok: true, settings: this.get() };
  }

  private rosterTarget(computerId: string, personId: string): { host: string; identity: FixtureIdentity } | Extract<CloudSetMarkResult, { ok: false }> {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    const identity = identityOf(host);
    const me = meOn(host);
    // 同助手：只听此刻的管理员（防过期的界面）
    if (me !== null && !identity.managers.has(me)) return { ok: false, failure: "not-manager", detail: "you are no longer a manager on this linked computer" };
    if (!identity.people.has(personId)) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
    return { host, identity };
  }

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
    FIXTURE_LINE_REPORTS.get(target.host)?.delete(args.personId);
    identity.managers.delete(args.personId);
    identity.invite.delete(args.personId);
    identity.former.set(args.personId, name);
    const keyed = identity.keyed.delete(args.personId);
    return { ok: true, settings: this.get(), people: membersOf(target.host), keys: keyed ? { state: "deleted", count: 1 } : { state: "none-recorded" } };
  }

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
    const roster = [...people.entries()].map(([id, name]) => ({ id, name }));
    FIXTURE_IDENTITIES.set(displayName, fixtureIdentity(me, roster, { managers: managers.length === 0 ? [me] : managers, keyed: [me] }));
    this.computers.push({ computer: { id, name: displayName, ssh: draft.ssh, claudeConfigDir: draft.claudeConfigDir, me: null, roster: null }, probe });
    return { ok: true, settings: this.get() };
  }

  adopt(args: CloudAdoptArgs): CloudNameResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const identity = identityOf(entry.computer.name);
    const name = identity.people.get(args.personId);
    if (name === undefined) return { ok: false, failure: "not-found", detail: "that person is no longer on this linked computer" };
    identity.local = { id: args.personId, name };
    this.meRenames.delete(entry.computer.id);
    return { ok: true, settings: this.get() };
  }

  probe(args: CloudProbeArgs): CloudProbe {
    if ("draft" in args) {
      const host = hostOf(args.draft.ssh);
      if (host.includes("nolocalkey") && this.localKey === "present") this.localKey = "gone";
      if (host.includes("deadlink")) return { reachable: false, reason: "timeout", detail: bannerTimeout(host, portOf(args.draft.ssh)) };
      if (host.includes("invite")) {
        if (this.inviteDown(host)) return { reachable: false, reason: "timeout", detail: bannerTimeout(host, portOf(args.draft.ssh)) };
        if (!this.trustedHosts.has(knownNameOf(args.draft.ssh))) {
          return { reachable: false, reason: "host-key", detail: `No ED25519 host key is known for ${host} and you have requested strict checking.\nHost key verification failed.` };
        }
        if (!this.redeemed.has(host)) return { reachable: false, reason: "no-key", detail: `${args.draft.ssh}: Permission denied (publickey).` };
      }
      const probe = draftProbe(args.draft, this.trustedHosts);
      if (host.includes("waitkey") && (probe.reachable || probe.reason === "no-key")) {
        // 过了主机指纹这一关才开始算
        const since = this.waitKeySince.get(host) ?? this.now();
        this.waitKeySince.set(host, since);
        if (this.now() - since < WAITKEY_MS) return { reachable: false, reason: "no-key", detail: `${args.draft.ssh}: Permission denied (publickey).` };
      }
      if (probe.reachable && host.includes("teambox")) {
        const people = [ME, SAM].map((p) => ({ id: p.id, name: p.name, manager: p.id === SAM.id, mayInvite: false, hasKey: false }));
        return { ...probe, people: people.sort(helperOrder) };
      }
      return probe;
    }
    const entry = this.computers.find((c) => c.computer.id === args.id);
    if (entry === undefined) return { reachable: false, reason: "unknown", detail: "no such computer" };
    const seen = this.probeOf(entry);
    const installedAt = fixtureInstalledAt(fixtureOriginalName(entry.computer.name), this.now());
    const probe = seen.reachable
      ? {
          ...seen,
          agents: {
            ...seen.agents,
            tools: seen.agents?.tools ?? [],
            runner: seen.python3 && fixtureRunnerReady(entry.computer.name),
            ...(installedAt === null ? {} : { installedAt }),
          },
        }
      : seen;
    if (!probe.reachable || !probe.python3) return probe;
    const host = fixtureOriginalName(entry.computer.name);
    const me = meOn(host);
    return {
      ...probe,
      me: me === null ? null : { id: me, name: identityOf(host).people.get(me) ?? "" },
      people: membersOf(host),
      route: FIXTURE_ROUTES.get(host) ?? null,
      // 那边的助手太旧，做不了邀请码、只认一条线路：probe 里没有这两项
      ...(host === OLD_HELPER_HOST ? {} : { lines: fixtureLines(host), invites: this.openInvites(host) }),
    };
  }

  /** 同真实一支：人手点的走 patientExecutor（超时再试一次）；automatic 只跑一条、不再试 */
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
    const fingerprint = fixtureHostFingerprint(machineOf(ssh));
    // 指纹只看主机（同一台机器、同一把钥）
    this.pendingHostKeys.set(token, { name: knownNameOf(ssh), fingerprint });
    return { ok: true, key: { token, type: "ssh-ed25519", fingerprint } };
  }

  /** 同真实一支：给了 expected 就逐字比，对不上什么都不记 */
  hostKeyTrust(token: string, expected?: readonly string[]): CloudHostKeyTrustResult {
    const entry = this.pendingHostKeys.get(token);
    if (entry === undefined) return { ok: false, failure: "expired", detail: "read the host key again" };
    this.pendingHostKeys.delete(token);
    if (expected !== undefined && !expected.includes(entry.fingerprint)) return { ok: false, failure: "mismatch", detail: mismatchDetail(entry.fingerprint, expected) };
    const host = entry.name;
    if (host.includes("trustfails")) return { ok: false, failure: "failed", detail: `EACCES: permission denied, open '${FIXTURE_KNOWN_HOSTS}'` };
    this.trustedHosts.add(host);
    // truststuck：接着连还是第一次连（draftProbe 不看 trustedHosts）
    if (host.includes("truststuck") || host.includes("recheckmiss")) return { ok: true, recheck: notFoundAfterWrite(host, FIXTURE_KNOWN_HOSTS, "") };
    return { ok: true };
  }

  /** 同真实一支：记着的每一把都在邀请里才一致。norecord → 读不出记着的是哪一把，照旧算以前确认过 */
  hostKeyRecorded(ssh: string, expected: readonly string[]): CloudHostKeyRecorded {
    if (expected.length === 0) return { kind: "mismatch", detail: "the invitation lists no host fingerprint" };
    const host = hostOf(ssh);
    const name = knownNameOf(ssh);
    const neverTrusted = (host.includes("newhost") || host.includes("trustfails") || host.includes("recheckmiss") || host.includes("invite")) && !this.trustedHosts.has(name);
    if (host.includes("norecord") || neverTrusted) return { kind: "unknown", detail: `found no readable host key recorded for ${name}` };
    const recorded = fixtureHostFingerprint(machineOf(ssh));
    if (expected.includes(recorded)) return { kind: "match" };
    return { kind: "mismatch", detail: [`host key this computer has recorded for ${name}: ${recorded}`, ...expected.map((fp) => `fingerprint in the invitation: ${fp}`)].join("\n") };
  }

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

  setRoute(computerId: string, choice: { kind: "direct" | "tailscale"; address: string } | { kind: "relay"; relay: CloudRelay }): CloudRouteSetResult {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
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

  lineAdd(computerId: string, choice: LineAddChoice): { ok: true; lines: CloudRoute[] } | { ok: false; failure: LineEditFailure; detail: string } {
    const gate = this.lineGate(computerId);
    if ("ok" in gate) return gate;
    const parsed = parseSshAddress(gate.entry.computer.ssh);
    const user = parsed.ok ? (parsed.address.user ?? "dev") : "dev";
    const line: CloudRoute =
      choice.kind === "relay" ? { kind: "relay", address: `${user}@${choice.relay.host}:${String(choice.relay.port)}`, relay: { ...choice.relay } } : { ...choice };
    const current = fixtureLines(gate.host);
    if (current.some((each) => sameLine(each.address, line.address))) return { ok: false, failure: "duplicate", detail: `this linked computer already has a line at ${line.address}` };
    if (current.length >= LINES_MAX) return { ok: false, failure: "too-many", detail: `a linked computer keeps at most ${String(LINES_MAX)} lines` };
    if (!FIXTURE_ROUTES.has(gate.host)) FIXTURE_ROUTES.set(gate.host, line);
    else FIXTURE_EXTRA_LINES.set(gate.host, [...(FIXTURE_EXTRA_LINES.get(gate.host) ?? []), line]);
    if (choice.kind === "relay") this.drafts.delete(computerId);
    return { ok: true, lines: fixtureLines(gate.host) };
  }

  lineRemove(computerId: string, address: string): { ok: true; lines: CloudRoute[] } | { ok: false; failure: LineEditFailure; detail: string } {
    const gate = this.lineGate(computerId);
    if ("ok" in gate) return gate;
    const current = fixtureLines(gate.host);
    const at = current.findIndex((each) => sameLine(each.address, address));
    if (at < 0) return { ok: false, failure: "no-line", detail: `this linked computer has no line at ${address}` };
    if (current.length === 1) return { ok: false, failure: "last-line", detail: "a linked computer always keeps its first line" };
    const rest = current.filter((_line, index) => index !== at);
    const [first, ...extras] = rest;
    if (first !== undefined) FIXTURE_ROUTES.set(gate.host, first);
    FIXTURE_EXTRA_LINES.set(gate.host, extras);
    return { ok: true, lines: fixtureLines(gate.host) };
  }

  private lineGate(computerId: string): { entry: FixtureComputer; host: string } | { ok: false; failure: LineEditFailure; detail: string } {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    if (host === OLD_HELPER_HOST) return { ok: false, failure: "unsupported", detail: "unknown-command: unknown cmd: line-add" };
    const me = meOn(host);
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    if (!identityOf(host).managers.has(me)) return { ok: false, failure: "not-manager", detail: "you are no longer a manager on this linked computer" };
    return { entry, host };
  }

  relayCheck(computerId: string, relay: CloudRelay): { ok: true } | { ok: false; failure: LineEditFailure; detail: string } {
    const tested = this.relayProbe(computerId, relay);
    if (tested === null) return { ok: true };
    const failure: LineEditFailure =
      tested.outcome === "password-on" || tested.outcome === "mismatch" || tested.outcome === "refused" || tested.outcome === "timeout" ? tested.outcome : "offline";
    return { ok: false, failure, detail: tested.detail };
  }

  lineReport(computerId: string, line: CloudLineReport): LineReportOutcome {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return "failed";
    const host = fixtureOriginalName(entry.computer.name);
    if (host === OLD_HELPER_HOST) return "unsupported";
    const me = meOn(host);
    if (me === null) return "no-name";
    const lines = FIXTURE_LINE_REPORTS.get(host) ?? new Map<string, CloudLineReport>();
    lines.set(me, { ...line });
    FIXTURE_LINE_REPORTS.set(host, lines);
    return "sent";
  }

  lineSwitched(computerId: string): void {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined || entry.probe.reachable) return;
    entry.probe = okProbe(entry.computer.name, [{ dir: `${HOME}/.claude`, state: "usable", expiresAt: this.now() + 30 * DAY_MS }]);
  }

  /** record = false：「试一次」自己先问的那一下，不算一轮 */
  authMethods(computerId: string, record = true): CloudAuthMethods {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { state: "unknown", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { state: "unknown", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    const now = Date.now();
    const last = this.authAsked.get(host);
    const round = last === undefined ? 0 : now - last.at > 1000 ? last.round + 1 : last.round;
    if (record) this.authAsked.set(host, { round, at: now });
    if (host === "lab-pc" && round === 0) return { state: "on", methods: ["publickey", "password"] };
    if (host === HOST) return { state: "unknown", detail: `Connection closed by ${hostOf(entry.computer.ssh)} port 22` };
    return { state: "off", methods: ["publickey"] };
  }

  /** 加到一半、它还不认识这台电脑时问的：带 nopassword 的只收密钥；还不认识本机的（alice、nokey、waitkey）还收密码；其余问不出来 */
  authMethodsAt(ssh: string): CloudAuthMethods {
    const host = hostOf(ssh);
    const user = ssh.includes("@") ? ssh.slice(0, ssh.indexOf("@")) : "";
    if (host.includes("nopassword")) return { state: "off", methods: ["publickey"] };
    if (user === "alice" || host.includes("nokey") || host.includes("waitkey")) return { state: "on", methods: ["publickey", "password"] };
    return { state: "unknown", detail: `Connection closed by ${host} port ${String(portOf(ssh))}` };
  }

  /** null = 对上了 */
  private relayProbe(computerId: string, relay: CloudRelay): Exclude<CloudRelayTestResult, { outcome: "match" }> | null {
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
    return null;
  }

  /** 同真的一支：这台还收密码登录时不试 */
  relayTest(computerId: string, relay: CloudRelay): CloudRelayTestResult {
    const failed = this.relayProbe(computerId, relay);
    if (failed !== null) return failed;
    const saved = this.setRoute(computerId, { kind: "relay", relay });
    if (!saved.ok) return { outcome: "save-failed", detail: `${saved.failure}: ${saved.detail}` };
    this.drafts.delete(computerId);
    return { outcome: "match", settings: saved.settings, route: saved.route };
  }

  /** 中转站地址里带 denied / refuse / busy 的装上了连不上，带 nosystemd 的没有用户级服务 */
  private relayGate(computerId: string, manager: boolean): { entry: FixtureComputer; host: string } | { ok: false; failure: RelayOpFailure; detail: string } {
    const entry = this.computers.find((c) => c.computer.id === computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    if (host === OLD_HELPER_HOST || host === RELAY_OLD_HOST) return { ok: false, failure: "unavailable", detail: "unknown cmd: relay-key" };
    const me = meOn(host);
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    if (manager && !identityOf(host).managers.has(me)) return { ok: false, failure: "not-manager", detail: "you are no longer a manager on this linked computer" };
    return { entry, host };
  }

  relayKey(computerId: string): RelayKeyResult {
    const gate = this.relayGate(computerId, true);
    if ("ok" in gate) return gate;
    const known = this.relayKeys.get(gate.host);
    if (known !== undefined) return { ok: true, publicKey: known, created: false };
    const made = `ssh-ed25519 ${syntheticEd25519(`relay-key:${gate.host}`)} orbita-relay`;
    this.relayKeys.set(gate.host, made);
    return { ok: true, publicKey: made, created: true };
  }

  relayTunnelInstall(computerId: string, relay: CloudRelay, relaySshPort: number): RelayTunnelInstallResult {
    const gate = this.relayGate(computerId, true);
    if ("ok" in gate) return gate;
    const auth = this.authMethods(computerId, false);
    if (auth.state === "on") return { ok: false, failure: "password-on", detail: `this linked computer still accepts: ${auth.methods.join(", ")}` };
    if (auth.state === "unknown") return { ok: false, failure: "password-unknown", detail: auth.detail };
    const unsupported = this.tunnelUnsupported(gate.host, relay);
    if (unsupported !== null) return { ok: true, changed: false, tunnel: unsupported };
    if (!this.relayKeys.has(gate.host)) return { ok: false, failure: "no-key", detail: "~/.ssh/orbita_relay does not exist yet" };
    const target: RelayTunnelTarget = { relay: { ...relay }, relaySshPort, sshdPort: portOf(gate.entry.computer.ssh) };
    const before = this.tunnels.get(gate.host);
    this.tunnels.set(gate.host, target);
    const tunnel = this.tunnelReport(target);
    return { ok: true, changed: before === undefined || !sameRelayTarget(before, target), tunnel };
  }

  relayTunnelStatus(computerId: string): RelayTunnelStatusResult {
    const gate = this.relayGate(computerId, false);
    if ("ok" in gate) return gate;
    const target = this.tunnels.get(gate.host);
    if (target === undefined) return { ok: true, tunnel: { state: "absent" } };
    return { ok: true, tunnel: this.tunnelUnsupported(gate.host, target.relay) ?? this.tunnelReport(target) };
  }

  relayTunnelRemove(computerId: string, relay?: { host: string; port: number }): RelayTunnelRemoveResult {
    const gate = this.relayGate(computerId, true);
    if ("ok" in gate) return gate;
    const target = this.tunnels.get(gate.host);
    if (target === undefined) return { ok: true, removed: false, tunnel: { state: "absent" } };
    if (relay !== undefined && (target.relay.host.toLowerCase() !== relay.host.toLowerCase() || target.relay.port !== relay.port)) {
      return { ok: true, removed: false, tunnel: this.tunnelReport(target) };
    }
    this.tunnels.delete(gate.host);
    return { ok: true, removed: true, tunnel: { state: "absent" } };
  }

  private tunnelUnsupported(host: string, relay: CloudRelay): Extract<RelayTunnelReport, { state: "unsupported" }> | null {
    if (osOf(host) !== "linux") return { state: "unsupported", reason: "not-linux", detail: "the always-on forward is only installed on Linux" };
    if (relay.host.includes("nosystemd")) return { state: "unsupported", reason: "no-user-manager", detail: "Failed to connect to bus: No medium found" };
    return null;
  }

  private tunnelReport(target: RelayTunnelTarget): Exclude<RelayTunnelReport, { state: "absent" | "unsupported" }> {
    const { host, port, account } = target.relay;
    const failing = (detail: string): Exclude<RelayTunnelReport, { state: "absent" | "unsupported" }> => ({ state: "not-connected", target, atBoot: true, detail });
    if (host.includes("denied")) return failing(`${account}@${host}: Permission denied (publickey).`);
    if (host.includes("refuse")) return failing(`ssh: connect to host ${host} port ${String(target.relaySshPort)}: Connection refused`);
    if (host.includes("busy")) return failing(`Error: remote port forwarding failed for listen port ${String(port)}`);
    return { state: "running", target, atBoot: true };
  }

  relayDrafts(): CloudRelayDrafts {
    return Object.fromEntries(this.drafts);
  }

  saveRelayDraft(computerId: string, draft: CloudRelayDraft): CloudRelayDrafts {
    this.drafts.set(computerId, copyCloudRelayDraft(draft));
    return this.relayDrafts();
  }

  listDirs(args: CloudListDirsArgs): CloudListDirsResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    const probe = entry === undefined ? null : this.probeOf(entry);
    if (entry === undefined || probe === null || !probe.reachable) {
      return { ok: false, failure: "offline", detail: probe !== null && !probe.reachable ? probe.detail : "no such computer" };
    }
    const path = args.path ?? HOME;
    if (args.purpose === "workspace" && path !== HOME && !path.startsWith(`${HOME}/`)) return { ok: false, failure: "outside-home", detail: `outside the home folder of this account: ${path}` };
    if (path === "/root" || path === `${HOME}/private`) return { ok: false, failure: "permission", detail: `ls: cannot open directory '${path}': Permission denied` };
    const host = fixtureOriginalName(entry.computer.name);
    const registered = new Set(fixtureSnapshot(this.scene, Date.now()).workspaces.filter((w) => w.host === host).map((w) => w.dir));
    let names: string[];
    if (path === HOME) names = LIGHT_DIRS;
    else if (path === `${HOME}/datasets`) names = Array.from({ length: 320 }, (_, i) => `run-${String(i + 1).padStart(3, "0")}`);
    else if (path === "/") names = ["home", "opt", "srv", "tmp"];
    else if (path === "/home") names = ["dev", "sam"];
    else if (path === "/home/shared") names = ["checkpoints", "datasets", "game-dev", "generative-models", "orbita", "paper"];
    else if (path === "/home/shared/datasets") names = ["celeba-64", "cifar10", "imagenet-subset"];
    else names = FIXTURE_CREATED.has(path) ? [] : ["src", "results", "figs"];
    const created = [...FIXTURE_CREATED].filter((dir) => parentOf(dir) === path).map((dir) => dir.slice(dir.lastIndexOf("/") + 1));
    names = [...new Set([...names, ...created])].sort((a, b) => a.localeCompare(b));
    const truncated = names.length > 200;
    const dirs = names.slice(0, 200).map((name) => {
      const full = `${path === "/" ? "" : path}/${name}`;
      return { name, registered: registered.has(full) || registered.has(full.replace(`${HOME}/`, "/home/shared/")) };
    });
    return { ok: true, path, dirs, truncated, home: HOME };
  }

  addWorkspace(args: CloudAddWorkspaceArgs): CloudWorkspaceResult {
    const entry = this.computers.find((c) => c.computer.id === args.computerId);
    if (entry === undefined) return { ok: false, failure: "not-found", detail: "no such computer" };
    const probe = this.probeOf(entry);
    if (!probe.reachable) return { ok: false, failure: "offline", detail: probe.detail };
    const host = fixtureOriginalName(entry.computer.name);
    if (args.create === true) {
      const parent = parentOf(args.dir);
      if (parent !== HOME && !parent.startsWith(`${HOME}/`)) return { ok: false, failure: "outside-home", detail: parent };
      const listed = this.listDirs({ computerId: args.computerId, path: parent, purpose: "workspace" });
      const folder = args.dir.slice(args.dir.lastIndexOf("/") + 1);
      if (!listed.ok) return { ok: false, failure: listed.failure === "outside-home" ? "outside-home" : listed.failure === "permission" ? "permission" : "missing", detail: listed.detail };
      if (listed.dirs.some((dir) => dir.name === folder)) return { ok: false, failure: "exists", detail: `already exists: ${folder}` };
      if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
      FIXTURE_CREATED.add(args.dir);
    }
    if (fixtureSnapshot(this.scene, Date.now()).workspaces.some((w) => w.host === host && w.dir === args.dir)) {
      return { ok: false, failure: "duplicate", detail: args.dir };
    }
    if (meOn(host) === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${host} yet` };
    FIXTURE_ADDED.push({ id: fixtureWorkspaceId(host, args.dir), host, dir: args.dir, name: args.name.trim(), me: meOn(host), connection: { status: "online", syncedAt: Date.now() }, sessions: [], notes: NO_NOTES });
    return { ok: true };
  }

  attachDir(args: CloudAttachDirArgs): CloudAttachDirResult {
    args = fixtureRef(args);
    const now = Date.now();
    const workspace = fixtureSnapshot(this.scene, now).workspaces.find((w) => w.host === args.host && w.id === args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "not-found", detail: "no workspace with this id" };
    if (fixtureHostOffline(this.scene, args.host, now)) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT };
    if (workspace.attached === undefined) return { ok: false, failure: "unavailable", detail: "unknown cmd: workspace-attach" };
    const me = meOn(args.host);
    if (me === null) return { ok: false, failure: "no-name", detail: `no name chosen on ${args.host} yet` };
    const dir = args.dir.length > 1 ? args.dir.replace(/\/+$/, "") : args.dir;
    if (dir === workspace.dir || dir.startsWith(`${workspace.dir}/`)) return { ok: false, failure: "main-folder", detail: dir };
    const list = FIXTURE_ATTACHED.get(workspace.id) ?? [];
    if (list.some((entry) => entry.dir === dir)) return { ok: false, failure: "duplicate", detail: dir };
    FIXTURE_ATTACHED.set(workspace.id, [...list, { dir, by: { id: me, name: "" }, at: now }]);
    return { ok: true };
  }

  detachDir(args: CloudAttachDirArgs): CloudAttachDirResult {
    args = fixtureRef(args);
    const now = Date.now();
    const workspace = fixtureSnapshot(this.scene, now).workspaces.find((w) => w.host === args.host && w.id === args.workspaceId);
    if (workspace === undefined) return { ok: false, failure: "not-found", detail: "no workspace with this id" };
    if (fixtureHostOffline(this.scene, args.host, now)) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT };
    FIXTURE_ATTACHED.set(
      workspace.id,
      (FIXTURE_ATTACHED.get(workspace.id) ?? []).filter((entry) => entry.dir !== args.dir),
    );
    return { ok: true };
  }

  removeWorkspace(args: CloudRemoveWorkspaceArgs): CloudWorkspaceResult {
    if (fixtureHostOffline(this.scene, args.host, Date.now())) return { ok: false, failure: "offline", detail: FIXTURE_TIMEOUT };
    const added = FIXTURE_ADDED.findIndex((w) => w.host === args.host && w.dir === args.dir);
    if (added >= 0) FIXTURE_ADDED.splice(added, 1);
    else FIXTURE_REMOVED.add(`${args.host}\u0000${args.dir}`);
    // 同真实一支的 target-missing
    const gone = fixtureWorkspaceId(args.host, args.dir);
    for (const [id, view] of this.linkViews) {
      if (view.cloudWorkspaceId === gone && view.state !== "pending-unlink") this.linkViews.set(id, { ...view, state: "target-missing", failure: null });
    }
    this.emitLinks();
    return { ok: true };
  }
}

// 我的图只在内存里，重启就没了；绝不连真的互联电脑。

function abstractPicturePng(): Buffer {
  return encodePng(96, 96, (x, y) => {
    const t = (x + y) / (2 * 96);
    let rgb: Rgb = [Math.round(40 + 60 * t), Math.round(90 + 80 * t), Math.round(150 + 70 * t)];
    if ((x - 34) ** 2 + (y - 40) ** 2 < 22 ** 2) rgb = [240, 190, 90];
    if ((x - 60) ** 2 + (y - 58) ** 2 < 18 ** 2) rgb = rgb[0] === 240 ? [230, 120, 80] : [250, 245, 235];
    return rgb;
  });
}

const SAM_PICTURE = abstractPicturePng();

const FIXTURE_PICTURE_HOSTS = [HOST, HOST_ORBITA, "gpu-lab", "mac-mini", "studio"];

/** 我的图存在 file 里（fixture 另用一个文件），重启后还在；别人的图是合成的 */
export class PersonPicturesFixture {
  private mine: Buffer | null = null;
  private readonly onChange: (pictures: PersonPictures) => void;
  private readonly file: string | null;

  constructor(onChange: (pictures: PersonPictures) => void, file: string | null = null) {
    this.onChange = onChange;
    this.file = file;
    if (file === null) return;
    try {
      const bytes = readFileSync(file);
      if (isPersonPictureBytes(bytes)) this.mine = bytes;
    } catch {
      this.mine = null;
    }
  }

  view(): PersonPictures {
    const hosts = new Set([...FIXTURE_PICTURE_HOSTS, ...FIXTURE_IDENTITIES.keys()]);
    const people = [...hosts]
      .filter((host) => identityOf(host).people.has(SAM.id))
      .map((host) => ({ host, personId: SAM.id, bytes: SAM_PICTURE }));
    return { mine: this.mine, people };
  }

  async setMine(bytes: Uint8Array): Promise<PersonPictureResult> {
    if (!isPersonPictureBytes(bytes)) return { ok: false, failure: "invalid", detail: "picture must be PNG, JPEG or WebP and at most the size limit" };
    const copy = Buffer.from(bytes);
    if (this.file !== null) await writeBytesAtomic(this.file, copy);
    this.mine = copy;
    return this.changed();
  }

  async clearMine(): Promise<PersonPictureResult> {
    if (this.file !== null) await rm(this.file, { force: true });
    this.mine = null;
    return this.changed();
  }

  private changed(): PersonPictureResult {
    const pictures = this.view();
    this.onChange(pictures);
    return { ok: true, pictures };
  }
}
