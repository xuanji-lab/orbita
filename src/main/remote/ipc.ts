/**
 * 推送订阅按 webContents 记：sender 销毁、主框架整页导航（重载 / Cmd+R）、渲染进程没了都自动退订——
 * 页面重载不会跑 renderer 的清理函数，靠 renderer 自觉退订会只涨不降。
 */
import { homedir } from "node:os";
import { isMeSetNameArgs, meProfileChannels, meProfilePushChannels, type MeProfile, type MeSetNameResult } from "../../shared/me-profile.ts";
import { dirname, join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell, type WebContents } from "electron";
import {
  isRemoteReadArgs,
  isRemoteSendArgs,
  isRemoteSessionRef,
  isRemoteStopArgs,
  isRemoteDeleteSessionArgs,
  isRemoteRenameSessionArgs,
  type RemoteSessionEditResult,
  isRemoteWorkspaceRef,
  remoteChannels,
  remoteChatChannels,
  remotePushChannels,
  type RemoteReadResult,
  type RemoteSendResult,
  type RemoteSessionRef,
  type RemoteSnapshot,
  type RemoteStopResult,
  type RemoteTranscriptUpdate,
} from "../../shared/remote-sessions.ts";
import {
  fixtureLines as fixtureLinesOf,
  fixtureJoinInvitationText,
  fixtureOfferedHostKey,
  fixturePendingAdditions,
  isRemoteFixtureScene,
  fixtureStandingInstalls,
  PersonPicturesFixture,
  RemoteChatFixture,
  remoteFixture,
  RemoteNotesFixture,
  RemoteSetupFixture,
  fixtureOfflineWindowFromEnv,
  setFixtureOfflineWindow,
  type RemoteFixtureScene,
} from "./fixture.ts";
import {
  isRemoteNotePostArgs,
  isRemoteNotesSeenArgs,
  isRemoteNoteUpdateArgs,
  isRemoteCommentPostArgs,
  isRemoteThreadMarkArgs,
  remoteCommentChannels,
  remoteNotesChannels,
  type RemoteCommentPostResult,
  type RemoteThreadMarkResult,
  type RemoteNotePostResult,
  type RemoteNoteUpdateResult,
} from "../../shared/remote-notes.ts";
import {
  isRelayTunnelInstallArgs,
  isRelayTunnelRemoveArgs,
  type RelayKeyResult,
  type RelayTunnelInstallResult,
  type RelayTunnelRemoveResult,
  type RelayTunnelStatusResult,
} from "../../shared/remote-relay.ts";
import type { RemoteNotesService } from "./notes.ts";
import type { CarryRemote, CommentCarry } from "../comments/carry.ts";
import {
  isPersonPictureBytes,
  remotePictureChannels,
  remotePicturePushChannels,
  type PersonPictureResult,
  type PersonPictures,
} from "../../shared/remote-pictures.ts";
import type { PersonPictureStore } from "./pictures.ts";
import { MeNames, remoteConfigMeBackend } from "./me-names.ts";
import {
  isCloudAddNamedArgs,
  parseSshAddress,
  isCloudAddWorkspaceArgs,
  isCloudAdoptArgs,
  isCloudRemovePersonArgs,
  isCloudSetMarkArgs,
  isCloudPendingAddition,
  isCloudPendingForgetArgs,
  isCloudAuthMethodsAtArgs,
  isCloudAuthorizeKeyArgs,
  isCloudHostKeyScanArgs,
  isCloudHostKeyRecordedArgs,
  isCloudHostKeyTrustArgs,
  isCloudLinkArgs,
  isCloudUnlinkArgs,
  isCloudComputerDraft,
  isCloudComputerId,
  isCloudComputerUpdate,
  isCloudListDirsArgs,
  isCloudProbeArgs,
  isCloudRemoveWorkspaceArgs,
  isCloudAttachDirArgs,
  type CloudAttachDirResult,
  isCloudSetNameArgs,
  isCloudRelayDraftArgs,
  isCloudRelayTestArgs,
  isCloudRouteSetArgs,
  isCloudInviteCreateArgs,
  isCloudInviteHoldArgs,
  isCloudInviteRedeemArgs,
  isCloudInviteWithdrawArgs,
  remoteSetupChannels,
  remoteSetupPushChannels,
  type CloudLinkResult,
  type CloudLinkView,
  type CloudAuthorizeKeyResult,
  type CloudGenerateKeyResult,
  type CloudHostFingerprints,
  type CloudHostKeyScan,
  type CloudHostKeyRecorded,
  type CloudHostKeyTrustResult,
  type CloudPublicKey,
  type CloudUnlinkResult,
  type CloudListDirsResult,
  type CloudNameResult,
  type CloudRemovePersonResult,
  type CloudSetMarkResult,
  type CloudPendingAddition,
  type CloudProbe,
  type CloudComputer,
  type CloudSettings,
  type CloudWorkspaceResult,
  type CloudAuthMethods,
  type CloudRelayDrafts,
  type CloudRelayTestResult,
  type CloudRouteSetResult,
  type CloudInviteCreateResult,
  type CloudInviteHoldResult,
  type CloudInviteRedeemResult,
  type CloudInviteWithdrawResult,
  sameSshAddress,
} from "../../shared/remote-setup.ts";
import type { CloudTeams } from "../../shared/remote-team.ts";
import { copyLinkOfView } from "../../shared/cloud-mirror.ts";
import type { RemoteChatService } from "./chat-service.ts";
import { generatePersonKey, personPublicKeys } from "./ssh-identity.ts";
import { HostKeyService, trustRecordedHost } from "./host-key.ts";
import { PendingAdditionsStore } from "./pending-additions.ts";
import { removeLineAndTunnel, RouteService } from "./route.ts";
import { createLineCheckDuplexer, measureLine, testLine } from "./line-check.ts";
import { FIXTURE_FAILOVER_AFTER_MS, fixtureLinesDeps, fixtureMeasure } from "./line-fixture.ts";
import { LineCheckService, lineCheckHandlers, progressSinkOf, type LineServiceDeps } from "./line-service.ts";
import { pickJoinLine } from "./join-line.ts";
import { LinePins } from "./line-pins.ts";
import { LineReporter } from "./line-report.ts";
import { LineStore } from "./line-store.ts";
import { linesComputerOf, LinesService, type LineEditOutcome } from "./lines.ts";
import { readTailscalePath } from "./tailscale-status.ts";
import type { SshDuplexer } from "./ssh-exec.ts";
import {
  isJoinLineArgs,
  isLineAddArgs,
  isLineAddressArgs,
  isLineInvitationArgs,
  isLinesArgs,
  remoteLineChannels,
  remoteLinePushChannels,
  remoteLinesChannels,
  remoteLinesPushChannels,
  sameLine,
  type JoinLineResult,
  type LineProgressEvent,
  type LineChooseResult,
  type LineCheckDone,
  type LineCheckResult,
  type LineCompareResult,
  type LineEditResult,
  type LineInvitationResult,
  type LineLast,
  type LineSwitchedEvent,
  type LinesView,
} from "../../shared/remote-line.ts";
import { runLocal, runLocalWithInput } from "./local-run.ts";
import { InviteKeyStore } from "./invite-keys.ts";
import { TeamFixture } from "./team-fixture.ts";
import { broadcastTeams, registerRemoteTeamIpc } from "./team-ipc.ts";
import type { TeamService } from "./team-service.ts";
import { askTakenWithKey, HeldInvites, redeemWithKey } from "./invite-redeem.ts";
import { loadRemoteConfig, readRemoteConfigView, readWritableConfig } from "./config.ts";
import { ALWAYS_ON, onceOn, type InterconnectSwitch } from "./interconnect-switch.ts";
import type { MirrorService } from "./mirror.ts";
import { createCloudSessionsReader, createFixtureCloudSessionsReader, type CloudSessionsReader } from "./read-others.ts";
import type { CloudSetupService } from "./setup-service.ts";
import type { RemoteService } from "./service.ts";
import type { ViewCache, ViewCacheKey } from "./view-cache.ts";
import { fixtureHandoffCloud, realHandoffCloud } from "../handoff/cloud.ts";
import type { HandoffCloud } from "../handoff/service.ts";
import {
  isRemoteOutputDownloadArgs,
  isRemoteOutputDownloadIdArgs,
  remoteOutputChannels,
  remoteOutputPushChannels,
  type RemoteOutputDownloadResult,
  type RemoteOutputsResult,
} from "../../shared/remote-outputs.ts";
import { downloadOutput, type RemoteOutputsSource } from "./outputs.ts";
import { RemoteOutputsFixture } from "./fixture-outputs.ts";
import { isRunnerPrepareArgs, remoteRunnerChannels, type RunnerInstallUpdate, type RunnerPrepareResult, type RunnerSupply } from "../../shared/remote-agent.ts";

/** 不认识的当没开，并在主进程日志里说一句：不静默吞掉拼错的名字 */
export function remoteFixtureSceneFromEnv(raw: string | undefined): RemoteFixtureScene | null {
  if (raw === undefined || raw === "") return null;
  if (isRemoteFixtureScene(raw)) return raw;
  console.warn(`[remote] ORBITA_REMOTE_FIXTURE=${raw} 不认识，共享工作区不开（可选 full / typical / empty / offline）`);
  return null;
}

/** 智能体看到的那几台：名单、探测（fresh = 现探一次，否则用最近一次的）、团队、侧栏快照 */
export interface LinkedSource {
  computers: () => Promise<CloudComputer[]>;
  probe: (id: string, fresh: boolean) => Promise<CloudProbe | null>;
  teams: () => Promise<CloudTeams | null>;
  snapshot: () => RemoteSnapshot | null;
  fixture: boolean;
}

/**
 * 连一台 remote.json 里还没记下的电脑（地址是刚输入或邀请里带的）之前问它：remote.json 在却读不出来（整份或其中几条）
 * 就回那一句、什么都不发；读得出来或还没有是 null
 */
async function draftRefusal(configPath: string): Promise<string | null> {
  const read = await readWritableConfig(configPath);
  return read.ok ? null : read.detail;
}

/** 按地址连一台之前问它：读得出来的那部分里有这台就照连，没有而 remote.json 又读不出来就回那一句 */
async function unknownHostRefusal(configPath: string, ssh: string): Promise<string | null> {
  const view = await readRemoteConfigView(configPath);
  if (!view.unreadable || (view.config?.hosts ?? []).some((host) => sameSshAddress(host.ssh, ssh))) return null;
  return "remote.json can't be read; nothing was sent";
}

export function registerRemoteIpc(
  scene: RemoteFixtureScene | null,
  service: RemoteService,
  chat: RemoteChatService,
  configPath: string,
  setup: CloudSetupService | null = null,
  mirror: MirrorService | null = null,
  viewCache: ViewCache | null = null,
  notes: RemoteNotesService | null = null,
  pictures: PersonPictureStore | null = null,
  carry: () => CommentCarry | null = () => null,
  outputs: RemoteOutputsSource | null = null,
  onLineSwitched: () => void = () => undefined,
  onFixtureLinks: ((fixture: { links: () => CloudLinkView[]; broadcast: (snapshot: RemoteSnapshot) => void }) => void) | null = null,
  /** 「我」的名字存在哪（settings.json 的 myName）；fixture 开着时不用它，名字只在内存里 */
  myName: MyNameStore = memoryMyName(),
  team: TeamService | null = null,
  interconnect: InterconnectSwitch = ALWAYS_ON,
): {
  reader: CloudSessionsReader;
  handoffCloud: HandoffCloud;
  cloudLinks: () => Promise<CloudLinkView[]>;
  carryRemote: CarryRemote;
  /** fixture 开着、没有设置服务时是 null */
  lines: LinesService | null;
  me: MeNames;
  /** 本机智能体在互联电脑上动手时读的那几样（fixture 开着是合成数据） */
  linked: LinkedSource;
} {
  // 只给原型截「读取中」用，真实数据源不读它
  const delayMs = Number(process.env["ORBITA_REMOTE_FIXTURE_DELAY_MS"] ?? "0");
  const fixtureDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  /** 同一个 sender 只挂一份 */
  const subscriberCleanups = new Map<WebContents, () => void>();

  ipcMain.handle(remoteChannels.list, async (): Promise<RemoteSnapshot | null> => {
    if (scene === null) return service.list();
    if (fixtureDelay > 0) await new Promise((resolve) => setTimeout(resolve, fixtureDelay));
    return remoteFixture(scene, Date.now());
  });
  ipcMain.handle(remoteChannels.retry, (_event, raw: unknown): Promise<RemoteSnapshot | null> | RemoteSnapshot | null => {
    if (!isRemoteWorkspaceRef(raw)) throw new Error("invalid remote workspace ref");
    if (scene !== null) return remoteFixture(scene, Date.now());
    return service.retry(raw);
  });
  ipcMain.handle(remotePushChannels.subscribe, (event): void => {
    if (scene !== null) {
      const send = (): void => event.sender.send(remotePushChannels.snapshot, remoteFixture(scene, Date.now()));
      if (fixtureDelay > 0) setTimeout(send, fixtureDelay);
      else send();
      return;
    }
    const sender = event.sender;
    if (!subscriberCleanups.has(sender)) {
      const drop = (): void => {
        subscriberCleanups.delete(sender);
        sender.removeListener("did-start-navigation", onNavigation);
        sender.removeListener("render-process-gone", onGone);
        // 重载后再订阅会再挂一份：退订时连 destroyed 一起摘，不然每次重载漏一个监听
        sender.removeListener("destroyed", onGone);
        service.unsubscribe(sender);
      };
      const onNavigation = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
        // 整页导航（重载 / 跳转）= 旧页面死了：退订。同文档导航（isInPlace）不算
        if (isMainFrame && !isInPlace) drop();
      };
      const onGone = (): void => drop();
      subscriberCleanups.set(sender, drop);
      sender.on("did-start-navigation", onNavigation);
      sender.on("render-process-gone", onGone);
      sender.once("destroyed", onGone);
    }
    service.subscribe(sender, (snapshot) => {
      if (!sender.isDestroyed()) sender.send(remotePushChannels.snapshot, snapshot);
    });
  });
  ipcMain.handle(remotePushChannels.unsubscribe, (event): void => {
    if (scene !== null) return;
    subscriberCleanups.get(event.sender)?.();
  });

  const broadcastFixture = (snapshot: RemoteSnapshot): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(remotePushChannels.snapshot, snapshot);
    }
  };
  const chatFixture = scene === null ? null : new RemoteChatFixture(scene, broadcastFixture);
  // ORBITA_REMOTE_FIXTURE_OFFLINE=<多久后断开>[,<多久后连回来>]（毫秒，从现在算）：gpubox 在这段时间里连不上；
  // 断开与连回来的那一刻各推一份快照（真实一支是 5 秒一次的同步发现的）
  const offlineWindow = scene === null ? null : fixtureOfflineWindowFromEnv(process.env["ORBITA_REMOTE_FIXTURE_OFFLINE"], Date.now());
  if (scene !== null && offlineWindow !== null) {
    setFixtureOfflineWindow(offlineWindow);
    const now = Date.now();
    for (const at of [offlineWindow.from, offlineWindow.until]) {
      if (at !== null) setTimeout(() => broadcastFixture(remoteFixture(scene, Date.now())), Math.max(0, at - now) + 50).unref();
    }
    console.log(`[remote] fixture：gpubox ${offlineWindow.from - now} 毫秒后断开${offlineWindow.until === null ? "" : `，${offlineWindow.until - now} 毫秒后连回来`}`);
  }
  registerRemoteChatIpc(scene, chat, chatFixture, viewCache, configPath);
  // fixture 用另一个文件：合成的地址不混进真的名单
  const pending = new PendingAdditionsStore(join(dirname(configPath), scene === null ? "remote-pending.json" : "remote-pending-fixture.json"));
  const kindRaw = process.env["ORBITA_CLOUD_FIXTURE"];
  const kind = kindRaw === "empty" || kindRaw === "typical" || kindRaw === "full" ? kindRaw : null;
  if (scene !== null && (kind ?? (scene === "full" ? "full" : "typical")) === "full") {
    void pending.seedIfAbsent(fixturePendingAdditions()).catch(() => undefined);
    console.log(`[remote] fixture：第一条连不上的那份邀请（贴进「添加互联电脑」）\n${fixtureJoinInvitationText(Date.now())}`);
  }
  const setupFixture = scene === null ? null : new RemoteSetupFixture(scene, kind, broadcastCloudLinks);
  const notesFixture = scene === null ? null : new RemoteNotesFixture(scene, broadcastFixture);
  // 带邀请码的那一条的临时私钥（0600）；fixture 另用一个目录
  const inviteKeys = new InviteKeyStore(join(dirname(configPath), scene === null ? "remote-invites" : "remote-invites-fixture"));
  const fixtureName = memoryMyName();
  const me = new MeNames(
    setupFixture !== null
      ? {
          readName: fixtureName.read,
          writeName: fixtureName.write,
          hosts: () => Promise.resolve(setupFixture.meHosts()),
          updateRenames: (change) => Promise.resolve(setupFixture.updateMeRenames(change)),
          rename: async (computerId, name) => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            const result = setupFixture.setName({ computerId, name });
            if (result.ok && scene !== null) broadcastFixture(remoteFixture(scene, Date.now()));
            return result;
          },
        }
      : remoteConfigMeBackend({
          configPath,
          readName: myName.read,
          writeName: myName.write,
          rename: (computerId, name) => (setup === null ? Promise.resolve({ ok: false, failure: "offline", detail: SETUP_OFF }) : setup.setName({ computerId, name })),
        }),
    broadcastMeProfile,
  );
  registerMeProfileIpc(me);
  // 真实一支是 5 秒一次的同步发现连回来了（RemoteService 的 onHostReached）；fixture 没有同步，在连回来的那一刻补上
  const backAt = offlineWindow?.until ?? null;
  if (setupFixture !== null && backAt !== null) {
    setTimeout(() => {
      for (const host of setupFixture.meHosts()) if (host.rename?.state === "waiting") void me.reached(host.id);
    }, Math.max(0, backAt - Date.now()) + 100).unref();
  }
  // 启动时按 remote.json 补「我」的名字、按 remote-lines.json 重写线路公钥：互联关着就等打开时再做（关着不读互联的记录、不写）
  onceOn(interconnect, () => void me.refresh().catch((error: unknown) => console.warn(`[remote] 「我」的名字没读出来：${error instanceof Error ? error.message : String(error)}`)));
  const { links: cloudLinks, lines } = registerRemoteSetupIpc(scene, setupFixture, setup, mirror, pending, inviteKeys, configPath, carry, onLineSwitched, me, interconnect);
  if (setupFixture === null && team !== null) {
    const hostKeys = new HostKeyService({ home: homedir() });
    team.attach({
      trustHost: trustRecordedHost(hostKeys),
      redeemTeamInvite: async (ssh) => {
        const held = await inviteKeys.teamKey(Date.now());
        const own = (await personPublicKeys())[0];
        if (held === null || own === undefined) return null;
        return redeemWithKey({ run: runLocalWithInput }, ssh, held.path, own.line, held.expiresAt);
      },
      inviteTaken: async (ssh) => {
        const held = await inviteKeys.teamKey(Date.now());
        const own = (await personPublicKeys())[0];
        if (held === null || own === undefined) return false;
        return askTakenWithKey({ run: runLocalWithInput }, ssh, held.path, own.line);
      },
      dropTeamInvite: () => inviteKeys.dropTeamKey(),
    });
  }
  const teamFixture = setupFixture === null ? null : new TeamFixture(setupFixture.get().computers, broadcastTeams);
  registerRemoteTeamIpc(setupFixture === null ? team : null, teamFixture);
  const linked: LinkedSource =
    setupFixture !== null && scene !== null
      ? {
          computers: async () => setupFixture.get().computers,
          probe: async (id) => setupFixture.probe({ id }),
          teams: async () => teamFixture?.list() ?? null,
          snapshot: () => remoteFixture(scene, Date.now()),
          fixture: true,
        }
      : {
          computers: async () => (setup === null ? [] : (await setup.get()).computers),
          probe: async (id, fresh) => (setup === null ? null : fresh ? setup.probe({ id, automatic: true }) : setup.cachedProbe(id)),
          teams: async () => (team === null ? null : team.list().catch(() => null)),
          snapshot: () => service.currentSnapshot,
          fixture: false,
        };
  registerRemoteNotesIpc(notesFixture, service, notes);
  registerRemotePicturesIpc(scene, pictures, join(dirname(configPath), "remote-picture-fixture.bin"));
  const carryRemote: CarryRemote =
    setupFixture !== null && notesFixture !== null
      ? {
          commentsOf: async (local, sessionIds) => {
            const view = setupFixture.links().find((link) => link.localWorkspaceId === local);
            return view === undefined ? null : notesFixture.linkComments(view, sessionIds);
          },
          upload: async (local, entries) => {
            const view = setupFixture.links().find((link) => link.localWorkspaceId === local && link.state !== "pending-unlink");
            return view !== undefined && notesFixture.importComments(view, entries);
          },
          dropped: (local, sessionIds) => {
            const view = setupFixture.links().find((link) => link.localWorkspaceId === local);
            if (view !== undefined) notesFixture.dropLinkComments(view.linkId, sessionIds);
          },
          links: async () => setupFixture.links().map(copyLinkOfView),
        }
      : {
          commentsOf: (local, sessionIds) => notes?.linkComments(local, sessionIds) ?? Promise.resolve(null),
          upload: (local, entries) => notes?.importComments(local, entries) ?? Promise.resolve(false),
          dropped: () => undefined,
          links: async () => (await cloudLinks()).map(copyLinkOfView),
        };
  if (setupFixture !== null) onFixtureLinks?.({ links: () => setupFixture.links(), broadcast: broadcastFixture });
  registerRemoteOutputsIpc(scene === null ? outputs : new RemoteOutputsFixture(scene), scene !== null);
  if (scene === null || chatFixture === null) {
    const reader = createCloudSessionsReader({ loadConfig: () => loadRemoteConfig(configPath), service, chat });
    const probe = (host: string): Promise<CloudProbe | null> => (setup === null ? Promise.resolve(null) : setup.probeByName(host));
    return { reader, handoffCloud: realHandoffCloud({ listing: () => reader.listing(), chat, probe }), cloudLinks, carryRemote, lines, me, linked };
  }
  const handoffCloud = fixtureHandoffCloud(scene, chatFixture, (host) => setupFixture?.probeByName(host) ?? null);
  return { reader: createFixtureCloudSessionsReader(scene, chatFixture), handoffCloud, cloudLinks, carryRemote, lines, me, linked };
}

const OUTPUTS_OFF = "shared workspace outputs not available";

/** 演慢线路：登记要一会儿，移除要好几秒 */
const FIXTURE_ADD_MS = 1_500;
const FIXTURE_REMOVE_MS = 4_000;

/**
 * 互联电脑上一条会话的产出（shared/remote-outputs.ts）：列、取一份到这台电脑。取的途中按 downloadId 记着可以取消；
 * 取完的记下存到了哪，「打开 / 在文件夹中显示」只认这里记的（界面从不传路径）。只活在这次运行里
 */
function registerRemoteOutputsIpc(source: RemoteOutputsSource | null, fixture: boolean): void {
  const running = new Map<string, AbortController>();
  const saved = new Map<string, string>();
  // 只给 fixture 下的脚本验收：不弹保存框，直接存进这个目录（真实数据源不读它）
  const scriptedDir = fixture ? (process.env["ORBITA_REMOTE_FIXTURE_SAVE_DIR"] ?? "") : "";
  ipcMain.handle(remoteOutputChannels.list, async (_event, raw: unknown): Promise<RemoteOutputsResult> => {
    if (!isRemoteSessionRef(raw)) throw new Error("invalid remote session ref");
    if (source === null) return { ok: false, failure: "offline", detail: OUTPUTS_OFF };
    return source.list(raw);
  });
  ipcMain.handle(remoteOutputChannels.download, async (event, raw: unknown): Promise<RemoteOutputDownloadResult> => {
    if (!isRemoteOutputDownloadArgs(raw)) throw new Error("invalid remote output download args");
    const { outputId, downloadId, ...ref } = raw;
    if (source === null) return { downloadId, state: "failed", failure: "offline", detail: OUTPUTS_OFF };
    if (running.has(downloadId) || saved.has(downloadId)) throw new Error("downloadId already used");
    const controller = new AbortController();
    running.set(downloadId, controller);
    const sender = event.sender;
    try {
      const result = await downloadOutput(
        {
          source,
          signal: controller.signal,
          onProgress: (progress) => {
            if (!sender.isDestroyed()) sender.send(remoteOutputPushChannels.progress, progress);
          },
          chooseTarget: async (fileName) => {
            if (scriptedDir !== "") return join(scriptedDir, fileName);
            const window = BrowserWindow.fromWebContents(sender);
            const options = { defaultPath: join(app.getPath("downloads"), fileName) };
            const chosen = window === null ? await dialog.showSaveDialog(options) : await dialog.showSaveDialog(window, options);
            return chosen.canceled || chosen.filePath === undefined || chosen.filePath === "" ? null : chosen.filePath;
          },
        },
        { ref: { host: ref.host, dir: ref.dir, sessionId: ref.sessionId, ...(ref.mirror === undefined ? {} : { mirror: ref.mirror }) }, outputId, downloadId },
      );
      if (result.state === "done") saved.set(downloadId, result.path);
      return result.state === "done" ? { downloadId, state: "done", fileName: result.fileName, size: result.size } : result;
    } finally {
      running.delete(downloadId);
    }
  });
  ipcMain.handle(remoteOutputChannels.cancel, (_event, raw: unknown): void => {
    if (!isRemoteOutputDownloadIdArgs(raw)) throw new Error("invalid download id");
    running.get(raw.downloadId)?.abort();
  });
  ipcMain.handle(remoteOutputChannels.open, async (_event, raw: unknown): Promise<boolean> => {
    if (!isRemoteOutputDownloadIdArgs(raw)) throw new Error("invalid download id");
    const path = saved.get(raw.downloadId);
    if (path === undefined) return false;
    return (await shell.openPath(path)) === "";
  });
  ipcMain.handle(remoteOutputChannels.reveal, (_event, raw: unknown): boolean => {
    if (!isRemoteOutputDownloadIdArgs(raw)) throw new Error("invalid download id");
    const path = saved.get(raw.downloadId);
    if (path === undefined) return false;
    shell.showItemInFolder(path);
    return true;
  });
}

const NOTES_OFF = "shared workspace notes not available";

/** 留言本身跟着快照推，没有读通道 */
function registerRemoteNotesIpc(fixture: RemoteNotesFixture | null, service: RemoteService, notes: RemoteNotesService | null): void {
  ipcMain.handle(remoteNotesChannels.post, async (_e, raw: unknown): Promise<RemoteNotePostResult> => {
    if (!isRemoteNotePostArgs(raw)) throw new Error("invalid note-post args");
    if (fixture === null) return notes === null ? { ok: false, failure: "offline", detail: NOTES_OFF } : notes.post(raw);
    // 一次网络往返的样子：界面的「正在发」看得见
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.post(raw);
  });
  ipcMain.handle(remoteNotesChannels.update, async (_e, raw: unknown): Promise<RemoteNoteUpdateResult> => {
    if (!isRemoteNoteUpdateArgs(raw)) throw new Error("invalid note-update args");
    if (fixture === null) return notes === null ? { ok: false, failure: "offline", detail: NOTES_OFF } : notes.update(raw);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return fixture.update(raw);
  });
  ipcMain.handle(remoteNotesChannels.seen, async (_e, raw: unknown): Promise<void> => {
    if (!isRemoteNotesSeenArgs(raw)) throw new Error("invalid notes-seen args");
    if (fixture !== null) fixture.markSeen(raw);
    else await service.markNotesSeen(raw);
  });
  ipcMain.handle(remoteCommentChannels.post, async (_e, raw: unknown): Promise<RemoteCommentPostResult> => {
    if (!isRemoteCommentPostArgs(raw)) throw new Error("invalid comment-post args");
    if (fixture === null) return notes === null ? { ok: false, failure: "offline", detail: NOTES_OFF } : notes.postComment(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.postComment(raw);
  });
  ipcMain.handle(remoteCommentChannels.mark, async (_e, raw: unknown): Promise<RemoteThreadMarkResult> => {
    if (!isRemoteThreadMarkArgs(raw)) throw new Error("invalid thread-mark args");
    if (fixture === null) return notes === null ? { ok: false, failure: "offline", detail: NOTES_OFF } : notes.markThread(raw);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return fixture.markThread(raw);
  });
}

export function broadcastPersonPictures(pictures: PersonPictures): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(remotePicturePushChannels.changed, pictures);
  }
}

const PICTURES_OFF: PersonPictures = { mine: null, people: [] };

function registerRemotePicturesIpc(scene: RemoteFixtureScene | null, store: PersonPictureStore | null, fixtureFile: string): void {
  const fixture = scene === null ? null : new PersonPicturesFixture(broadcastPersonPictures, fixtureFile);
  const invalid: PersonPictureResult = { ok: false, failure: "invalid", detail: "picture must be PNG, JPEG or WebP and at most the size limit" };
  ipcMain.handle(remotePictureChannels.get, (): PersonPictures | Promise<PersonPictures> =>
    fixture !== null ? fixture.view() : store === null ? PICTURES_OFF : store.view(),
  );
  ipcMain.handle(remotePictureChannels.set, async (_e, raw: unknown): Promise<PersonPictureResult> => {
    if (!isPersonPictureBytes(raw)) return invalid;
    if (fixture !== null) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return fixture.setMine(raw);
    }
    return store === null ? invalid : store.setMine(raw);
  });
  ipcMain.handle(remotePictureChannels.clear, async (): Promise<PersonPictureResult> => {
    if (fixture !== null) return fixture.clearMine();
    return store === null ? invalid : store.clearMine();
  });
}

export function registerRunnerSupplyIpc(supply: () => RunnerSupply): void {
  ipcMain.handle(remoteRunnerChannels.supply, (): RunnerSupply => supply());
}

export function broadcastRunnerInstall(update: RunnerInstallUpdate): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(remoteRunnerChannels.install, update);
  }
}

export function broadcastCloudLinks(views: CloudLinkView[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(remoteSetupPushChannels.links, views);
  }
}

/** fixture 的初始名单由 ORBITA_CLOUD_FIXTURE=empty|typical|full 定 */
function registerRemoteSetupIpc(
  scene: RemoteFixtureScene | null,
  fixture: RemoteSetupFixture | null,
  setup: CloudSetupService | null,
  mirror: MirrorService | null,
  pending: PendingAdditionsStore,
  inviteKeys: InviteKeyStore,
  configPath: string,
  carry: () => CommentCarry | null,
  onLineSwitched: () => void,
  me: MeNames,
  interconnect: InterconnectSwitch,
): { links: () => Promise<CloudLinkView[]>; lines: LinesService | null } {
  const configDir = dirname(configPath);
  const relayDraftsPath = join(configDir, "remote-relay-drafts.json");
  const refused = (): Promise<string | null> => (fixture !== null ? Promise.resolve(null) : draftRefusal(configPath));
  let lines: LinesService | null = null;
  const real = (): CloudSetupService => {
    if (setup === null) throw new Error(SETUP_OFF);
    return setup;
  };
  const held = new HeldInvites({
    keys: inviteKeys,
    pending,
    // 本机没有公钥就生成一把，不问（同第 3 步的「生成一把密钥」）
    ownPublicKey: async () => {
      if (fixture !== null) return (fixture.localKeys()[0] ?? (fixture.generateKey().ok ? fixture.localKeys()[0] : undefined))?.line ?? null;
      const found = (await personPublicKeys())[0];
      if (found !== undefined) return found.line;
      const made = await generatePersonKey();
      return made.ok ? made.key.line : ((await personPublicKeys())[0]?.line ?? null);
    },
    attempt: async (ssh, keyPath, publicKey, expiresAt) => {
      if (fixture === null) return redeemWithKey({ run: runLocalWithInput }, ssh, keyPath, publicKey, expiresAt);
      await new Promise((resolve) => setTimeout(resolve, 700));
      return fixture.inviteRedeem(ssh, expiresAt);
    },
  });
  // 上一次没收拾完的（崩溃、旧版改过记录）：没有记录指着的临时钥匙文件启动时删掉
  void held.prune().catch(() => undefined);
  ipcMain.handle(remoteSetupChannels.get, (): CloudSettings | Promise<CloudSettings> =>
    fixture !== null ? fixture.get() : setup === null ? { computers: [] } : setup.get(),
  );
  ipcMain.handle(remoteSetupChannels.add, (_e, raw: unknown): CloudSettings | Promise<CloudSettings> => {
    if (!isCloudComputerDraft(raw)) throw new Error("invalid linked computer draft");
    return fixture !== null ? fixture.add(raw) : real().add(raw);
  });
  ipcMain.handle(remoteSetupChannels.update, (event, raw: unknown): CloudSettings | Promise<CloudSettings> => {
    if (!isCloudComputerUpdate(raw)) throw new Error("invalid linked computer update");
    if (fixture === null) return real().update(raw);
    const settings = fixture.update(raw);
    if (scene !== null && !event.sender.isDestroyed()) event.sender.send(remotePushChannels.snapshot, remoteFixture(scene, Date.now()));
    return settings;
  });
  ipcMain.handle(remoteSetupChannels.remove, (_e, raw: unknown): CloudSettings | Promise<CloudSettings> => {
    if (!isCloudComputerId(raw)) throw new Error("invalid linked computer id");
    return fixture !== null ? fixture.remove(raw) : real().remove(raw);
  });
  /** fixture 下成功后给这个窗口补推一份快照，同真实一支的「改完同步侧栏」（「我」与署名跟着变） */
  const pushFixture = <T extends { ok: boolean }>(sender: WebContents, result: T): T => {
    if (scene !== null && result.ok && !sender.isDestroyed()) sender.send(remotePushChannels.snapshot, remoteFixture(scene, Date.now()));
    return result;
  };
  /** 在一台上起了名 / 认领 / 改了名：还没有「我」的名字就从这里来；那台跟不跟着随之重算 */
  const named = (result: CloudNameResult): CloudNameResult => {
    if (result.ok) void me.refresh().catch(() => undefined);
    return result;
  };
  ipcMain.handle(remoteSetupChannels.setName, async (event, raw: unknown): Promise<CloudNameResult> => {
    if (!isCloudSetNameArgs(raw)) throw new Error("invalid set-name args");
    if (fixture === null) return named(setup === null ? offlineName : await setup.setName(raw));
    await new Promise((resolve) => setTimeout(resolve, 400));
    return named(pushFixture(event.sender, fixture.setName(raw)));
  });
  ipcMain.handle(remoteSetupChannels.adopt, async (event, raw: unknown): Promise<CloudNameResult> => {
    if (!isCloudAdoptArgs(raw)) throw new Error("invalid adopt args");
    if (fixture === null) return named(setup === null ? offlineName : await setup.adopt(raw));
    await new Promise((resolve) => setTimeout(resolve, 400));
    return named(pushFixture(event.sender, fixture.adopt(raw)));
  });
  ipcMain.handle(remoteSetupChannels.setMark, async (event, raw: unknown): Promise<CloudSetMarkResult> => {
    if (!isCloudSetMarkArgs(raw)) throw new Error("invalid set-mark args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.setMark(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return pushFixture(event.sender, fixture.setMark(raw));
  });
  ipcMain.handle(remoteSetupChannels.removePerson, async (event, raw: unknown): Promise<CloudRemovePersonResult> => {
    if (!isCloudRemovePersonArgs(raw)) throw new Error("invalid remove-person args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.removePerson(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return pushFixture(event.sender, fixture.removePerson(raw));
  });
  ipcMain.handle(remoteSetupChannels.addNamed, async (event, raw: unknown): Promise<CloudNameResult> => {
    if (!isCloudAddNamedArgs(raw)) throw new Error("invalid add-named args");
    let result: CloudNameResult;
    if (fixture === null) result = setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : await setup.addNamed(raw);
    else {
      await new Promise((resolve) => setTimeout(resolve, 400));
      result = pushFixture(event.sender, fixture.addNamed(raw));
    }
    named(result);
    const sink = progressSinkOf(raw.run, progressTo(event.sender));
    const added = result.ok ? result.settings.computers.find((computer) => sameLine(computer.ssh, raw.draft.ssh)) : undefined;
    if (result.ok) await held.named(raw.draft.ssh);
    if (added !== undefined && lines !== null) void lines.joined(added.id, sink).catch(() => null);
    else sink?.({ type: "end", cancelled: false });
    return result;
  });
  ipcMain.handle(remoteSetupChannels.pendingList, (): Promise<CloudPendingAddition[]> => pending.list());
  ipcMain.handle(remoteSetupChannels.pendingSave, (_e, raw: unknown): Promise<CloudPendingAddition[]> => {
    if (!isCloudPendingAddition(raw)) throw new Error("invalid pending addition");
    return held.save(raw);
  });
  ipcMain.handle(remoteSetupChannels.pendingForget, (_e, raw: unknown): Promise<CloudPendingAddition[]> => {
    if (!isCloudPendingForgetArgs(raw)) throw new Error("invalid pending-forget args");
    return held.forget(raw.ssh);
  });
  ipcMain.handle(remoteSetupChannels.inviteHold, (_e, raw: unknown): Promise<CloudInviteHoldResult> => {
    if (!isCloudInviteHoldArgs(raw)) throw new Error("invalid invite-hold args");
    return held.hold(raw.ssh, raw.code);
  });
  ipcMain.handle(remoteSetupChannels.inviteRedeem, async (_e, raw: unknown): Promise<CloudInviteRedeemResult> => {
    if (!isCloudInviteRedeemArgs(raw)) throw new Error("invalid invite-redeem args");
    const refusal = await refused();
    if (refusal !== null) return { ok: false, failure: "failed", detail: refusal };
    return held.redeem(raw.ssh);
  });
  ipcMain.handle(remoteSetupChannels.inviteCreate, async (_e, raw: unknown): Promise<CloudInviteCreateResult> => {
    if (!isCloudInviteCreateArgs(raw)) throw new Error("invalid invite-create args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.inviteCreate(raw.computerId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.inviteCreate(raw.computerId);
  });
  ipcMain.handle(remoteSetupChannels.inviteWithdraw, async (_e, raw: unknown): Promise<CloudInviteWithdrawResult> => {
    if (!isCloudInviteWithdrawArgs(raw)) throw new Error("invalid invite-withdraw args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.inviteWithdraw(raw.computerId, raw.inviteId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.inviteWithdraw(raw.computerId, raw.inviteId);
  });
  ipcMain.handle(remoteSetupChannels.probe, async (_e, raw: unknown): Promise<CloudProbe> => {
    if (!isCloudProbeArgs(raw)) throw new Error("invalid probe args");
    const reached = (probe: CloudProbe): CloudProbe => {
      if (probe.reachable && "id" in raw) void me.reached(raw.id);
      return probe;
    };
    if (fixture === null) return setup === null ? { reachable: false, reason: "unknown", detail: SETUP_OFF } : reached(await setup.probe(raw));
    // fixture 也停半秒，界面的「正在测试」看得见；慢线路（slowlink / deadlink）另外再停
    await new Promise((resolve) => setTimeout(resolve, 600));
    return reached(await fixture.userProbe(raw));
  });
  ipcMain.handle(remoteSetupChannels.listDirs, async (_e, raw: unknown): Promise<CloudListDirsResult> => {
    if (!isCloudListDirsArgs(raw)) throw new Error("invalid list-dirs args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.listDirs(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.listDirs(raw);
  });
  ipcMain.handle(remoteSetupChannels.addWorkspace, async (_e, raw: unknown): Promise<CloudWorkspaceResult> => {
    if (!isCloudAddWorkspaceArgs(raw)) throw new Error("invalid add-workspace args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.addWorkspace(raw);
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_ADD_MS));
    return fixture.addWorkspace(raw);
  });
  ipcMain.handle(remoteSetupChannels.removeWorkspace, async (_e, raw: unknown): Promise<CloudWorkspaceResult> => {
    if (!isCloudRemoveWorkspaceArgs(raw)) throw new Error("invalid remove-workspace args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.removeWorkspace(raw);
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_REMOVE_MS));
    return fixture.removeWorkspace(raw);
  });
  ipcMain.handle(remoteSetupChannels.attachDir, async (_e, raw: unknown): Promise<CloudAttachDirResult> => {
    if (!isCloudAttachDirArgs(raw)) throw new Error("invalid attach-dir args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.attachDir(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.attachDir(raw);
  });
  ipcMain.handle(remoteSetupChannels.detachDir, async (_e, raw: unknown): Promise<CloudAttachDirResult> => {
    if (!isCloudAttachDirArgs(raw)) throw new Error("invalid detach-dir args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.detachDir(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.detachDir(raw);
  });
  const links = async (): Promise<CloudLinkView[]> => (fixture !== null ? fixture.links() : mirror === null ? [] : mirror.links());
  ipcMain.handle(remoteSetupChannels.links, links);
  ipcMain.handle(remoteSetupChannels.linkWorkspace, async (_e, raw: unknown): Promise<CloudLinkResult> => {
    if (!isCloudLinkArgs(raw)) throw new Error("invalid link-workspace args");
    let result: CloudLinkResult;
    if (fixture === null) result = mirror === null ? { ok: false, failure: "offline", detail: MIRROR_OFF } : await mirror.link(raw);
    else {
      await new Promise((resolve) => setTimeout(resolve, 500));
      result = fixture.link(raw);
    }
    if (result.ok) await carry()?.share(raw.localWorkspaceId, null).catch(() => 0);
    return result;
  });
  ipcMain.handle(remoteSetupChannels.unlinkWorkspace, async (_e, raw: unknown): Promise<CloudUnlinkResult> => {
    if (!isCloudUnlinkArgs(raw)) throw new Error("invalid unlink-workspace args");
    // 真的一支：评论由上传服务在删副本之前完整收回（mirror.ts 的 removeTakingBack），收不回就不删、关联等着重试
    if (fixture === null) return mirror === null ? { ok: true, deleted: true } : mirror.unlink(raw);
    await carry()?.takeBack(raw.localWorkspaceId, null);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fixture.unlink(raw);
  });
  ipcMain.handle(remoteSetupChannels.syncNow, async (_e, raw: unknown): Promise<void> => {
    if (!isCloudUnlinkArgs(raw)) throw new Error("invalid sync-now args");
    if (fixture !== null) fixture.syncNow(raw);
    else await mirror?.syncNow(raw);
  });
  // fixture 开着时全是合成的：不读、不写本机 ~/.ssh，不跑 ssh
  const hostKeys = fixture === null ? new HostKeyService({ home: homedir() }) : null;
  ipcMain.handle(remoteSetupChannels.localKeys, (): CloudPublicKey[] | Promise<CloudPublicKey[]> =>
    fixture !== null ? fixture.localKeys() : personPublicKeys(),
  );
  ipcMain.handle(remoteSetupChannels.generateKey, async (): Promise<CloudGenerateKeyResult> => {
    if (fixture === null) return generatePersonKey();
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.generateKey();
  });
  ipcMain.handle(remoteSetupChannels.hostKeyScan, async (_e, raw: unknown): Promise<CloudHostKeyScan> => {
    if (!isCloudHostKeyScanArgs(raw)) throw new Error("invalid host-key-scan args");
    const refusal = await refused();
    if (refusal !== null) return { ok: false, failure: "failed", detail: refusal };
    if (hostKeys !== null) return hostKeys.scan(raw.ssh);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fixture === null ? { ok: false, failure: "unsupported", detail: SETUP_OFF } : fixture.hostKeyScan(raw.ssh);
  });
  ipcMain.handle(remoteSetupChannels.hostKeyTrust, (_e, raw: unknown): CloudHostKeyTrustResult | Promise<CloudHostKeyTrustResult> => {
    if (!isCloudHostKeyTrustArgs(raw)) throw new Error("invalid host-key-trust args");
    if (hostKeys !== null) return hostKeys.trust(raw.token, raw.expected);
    return fixture === null ? { ok: false, failure: "failed", detail: SETUP_OFF } : fixture.hostKeyTrust(raw.token, raw.expected);
  });
  ipcMain.handle(remoteLinesChannels.join, async (event, raw: unknown): Promise<JoinLineResult> => {
    if (!isJoinLineArgs(raw)) throw new Error("invalid lines-join args");
    const args = { lines: raw.lines.map((line) => ({ kind: line.kind, ssh: line.ssh })), fingerprints: [...raw.fingerprints] };
    if ((await refused()) !== null) {
      progressSinkOf(raw.run, progressTo(event.sender))?.({ type: "end", cancelled: false });
      return { ssh: args.lines[0]?.ssh ?? "", line: 0, tries: [] };
    }
    const offered = hostKeys !== null ? (ssh: string) => hostKeys.offered(ssh) : async (ssh: string) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return fixtureOfferedHostKey(ssh);
    };
    return pickJoinLine(args, { offered, rehome: (from, to) => held.rehome(from, to) }, progressSinkOf(raw.run, progressTo(event.sender)));
  });
  ipcMain.handle(remoteSetupChannels.hostKeyRecorded, (_e, raw: unknown): CloudHostKeyRecorded | Promise<CloudHostKeyRecorded> => {
    if (!isCloudHostKeyRecordedArgs(raw)) throw new Error("invalid host-key-recorded args");
    if (hostKeys !== null) return hostKeys.recorded(raw.ssh, raw.expected);
    return fixture === null ? { kind: "unknown", detail: SETUP_OFF } : fixture.hostKeyRecorded(raw.ssh, raw.expected);
  });
  // 邀请同事：入参（规范的一行公钥）在这里校验一遍，主进程服务与互联电脑上的助手各再校验一遍
  ipcMain.handle(remoteSetupChannels.authorizeKey, async (_e, raw: unknown): Promise<CloudAuthorizeKeyResult> => {
    if (!isCloudAuthorizeKeyArgs(raw)) throw new Error("invalid authorize-key args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.authorizeKey(raw);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fixture.authorizeKey(raw);
  });
  ipcMain.handle(remoteSetupChannels.hostFingerprints, async (_e, raw: unknown): Promise<CloudHostFingerprints> => {
    if (!isCloudComputerId(raw)) throw new Error("invalid linked computer id");
    if (fixture === null) return setup === null ? [] : setup.hostFingerprints(raw);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return fixture.hostFingerprints(raw);
  });
  const route =
    fixture !== null || setup === null || hostKeys === null
      ? null
      : new RouteService({
          computer: (id) => setup.computerOf(id),
          fingerprints: (id) => setup.hostFingerprints(id),
          saveRelay: (id, relay) => setup.setRoute(id, { kind: "relay", relay }),
          offered: (target) => hostKeys.offered(target),
          run: runLocal,
          draftsPath: relayDraftsPath,
          installTunnel: (id, target) => setup.relayTunnelInstall(id, target),
          loopbackAuth: (id, sshdPort) => setup.relayLoopbackAuth(id, sshdPort),
        });
  ipcMain.handle(remoteSetupChannels.routeSet, async (_e, raw: unknown): Promise<CloudRouteSetResult> => {
    if (!isCloudRouteSetArgs(raw)) throw new Error("invalid route-set args");
    const choice = { kind: raw.route.kind, address: raw.route.address };
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.setRoute(raw.computerId, choice);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.setRoute(raw.computerId, choice);
  });
  ipcMain.handle(remoteSetupChannels.authMethods, async (_e, raw: unknown): Promise<CloudAuthMethods> => {
    if (!isCloudComputerId(raw)) throw new Error("invalid linked computer id");
    if (fixture === null) return route === null ? { state: "unknown", detail: SETUP_OFF } : route.authMethods(raw);
    await new Promise((resolve) => setTimeout(resolve, 600));
    return fixture.authMethods(raw);
  });
  ipcMain.handle(remoteSetupChannels.authMethodsAt, async (_e, raw: unknown): Promise<CloudAuthMethods> => {
    if (!isCloudAuthMethodsAtArgs(raw)) throw new Error("invalid auth-methods-at args");
    const refusal = await refused();
    if (refusal !== null) return { state: "unknown", detail: refusal };
    if (fixture === null) return route === null ? { state: "unknown", detail: SETUP_OFF } : route.authMethodsAt(raw.ssh);
    await new Promise((resolve) => setTimeout(resolve, 600));
    return fixture.authMethodsAt(raw.ssh);
  });
  ipcMain.handle(remoteSetupChannels.relayTest, async (_e, raw: unknown): Promise<CloudRelayTestResult> => {
    if (!isCloudRelayTestArgs(raw)) throw new Error("invalid relay-test args");
    if (fixture === null) return route === null ? { outcome: "failed", detail: SETUP_OFF } : route.relayTest(raw.computerId, raw.relay);
    await new Promise((resolve) => setTimeout(resolve, 900));
    return fixture.relayTest(raw.computerId, raw.relay);
  });
  const checks = lineChecks(fixture, setup, () => lines);
  registerLineCheckIpc(checks, refused);
  const broadcastSwitched = (event: LineSwitchedEvent): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(remoteLinesPushChannels.switched, event);
    }
    onLineSwitched();
  };
  if (fixture !== null) {
    const fixtureSetup = fixture;
    const reporter = new LineReporter({ send: async (id, line) => fixtureSetup.lineReport(id, line) });
    lines = new LinesService({
      ...fixtureLinesDeps({
        setup: fixture,
        checks,
        store: new LineStore({ path: null }),
        pins: new LinePins({ dir: join(configDir, "remote-lines-fixture") }),
        onSwitched: broadcastSwitched,
      }),
      onLineInUse: (id, inUse, line) => void reporter.report(id, inUse, line),
    });
    const fixtureLines = lines;
    setTimeout(() => {
      void fixtureLines.failover("gpu-lab", { reason: "timeout", detail: "ssh: connect to host gpu-lab port 22: Operation timed out" });
    }, FIXTURE_FAILOVER_AFTER_MS).unref();
  } else if (setup !== null && hostKeys !== null && route !== null) {
    const reporter = new LineReporter({ send: (id, line) => setup.lineReport(id, line) });
    lines = new LinesService({
      computers: async () => (await setup.get()).computers.map(linesComputerOf),
      checks,
      test: (target) => testLine(runLocal, target),
      hostKeys: (id) => setup.hostKeyLines(id),
      homeMatches: async (home, fingerprints) => (await hostKeys.recorded(home, fingerprints)).kind === "match",
      offered: (target) => hostKeys.offered(target),
      add: async (id, choice): Promise<LineEditOutcome> => {
        if (choice.kind === "relay") {
          const checked = await route.relayCheck(id, choice.relay);
          if (checked.outcome !== "match") return relayFailure(checked);
        }
        const added = await setup.lineAdd(id, choice);
        if (added.ok && choice.kind === "relay") await route.relaySaved(id);
        return added;
      },
      remove: (id, address) =>
        removeLineAndTunnel(
          {
            lines: async (computerId) => {
              const computer = (await setup.get()).computers.find((each) => each.id === computerId);
              return computer === undefined ? [] : (linesComputerOf(computer).lines ?? []);
            },
            remove: (computerId, at) => setup.lineRemove(computerId, at),
            removeTunnel: (computerId, relay) => setup.relayTunnelRemove(computerId, relay),
          },
          id,
          address,
        ),
      refresh: async (id) => {
        await setup.probe({ id, automatic: true });
      },
      store: new LineStore({ path: join(configDir, "remote-lines.json") }),
      pins: new LinePins({ dir: join(configDir, "remote-lines") }),
      onSwitched: broadcastSwitched,
      onLineInUse: (id, inUse, line) => void reporter.report(id, inUse, line),
    });
    const started = lines;
    onceOn(interconnect, () => void started.init().catch((error: unknown) => console.warn(`[remote] 线路初始化失败：${error instanceof Error ? error.message : String(error)}`)));
  }
  registerLinesIpc(lines, refused);
  ipcMain.handle(remoteSetupChannels.relayKey, async (_e, raw: unknown): Promise<RelayKeyResult> => {
    if (!isCloudComputerId(raw)) throw new Error("invalid linked computer id");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.relayKey(raw);
    await new Promise((resolve) => setTimeout(resolve, 700));
    return fixture.relayKey(raw);
  });
  ipcMain.handle(remoteSetupChannels.relayTunnelInstall, async (_e, raw: unknown): Promise<RelayTunnelInstallResult> => {
    if (!isRelayTunnelInstallArgs(raw)) throw new Error("invalid relay-tunnel-install args");
    const relay = { host: raw.relay.host, port: raw.relay.port, account: raw.relay.account };
    if (fixture === null) return route === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : route.tunnelInstall(raw.computerId, relay, raw.relaySshPort);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return fixture.relayTunnelInstall(raw.computerId, relay, raw.relaySshPort);
  });
  ipcMain.handle(remoteSetupChannels.relayTunnelStatus, async (_e, raw: unknown): Promise<RelayTunnelStatusResult> => {
    if (!isCloudComputerId(raw)) throw new Error("invalid linked computer id");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.relayTunnelStatus(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.relayTunnelStatus(raw);
  });
  ipcMain.handle(remoteSetupChannels.relayTunnelRemove, async (_e, raw: unknown): Promise<RelayTunnelRemoveResult> => {
    if (!isRelayTunnelRemoveArgs(raw)) throw new Error("invalid relay-tunnel-remove args");
    const relay = raw.relay === undefined ? undefined : { host: raw.relay.host, port: raw.relay.port };
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.relayTunnelRemove(raw.computerId, relay);
    await new Promise((resolve) => setTimeout(resolve, 600));
    return fixture.relayTunnelRemove(raw.computerId, relay);
  });
  ipcMain.handle(remoteSetupChannels.relayDrafts, (): CloudRelayDrafts | Promise<CloudRelayDrafts> =>
    fixture !== null ? fixture.relayDrafts() : route === null ? {} : route.drafts(),
  );
  ipcMain.handle(remoteSetupChannels.relayDraftSave, (_e, raw: unknown): CloudRelayDrafts | Promise<CloudRelayDrafts> => {
    if (!isCloudRelayDraftArgs(raw)) throw new Error("invalid relay-draft args");
    if (fixture !== null) return fixture.saveRelayDraft(raw.computerId, raw.draft);
    return route === null ? {} : route.saveDraft(raw.computerId, raw.draft);
  });
  return { links, lines };
}

function relayFailure(checked: Exclude<CloudRelayTestResult, { outcome: "match" }>): LineEditOutcome {
  const outcome = checked.outcome;
  if (outcome === "password-on" || outcome === "mismatch" || outcome === "refused" || outcome === "timeout" || outcome === "no-fingerprints") {
    return { ok: false, failure: outcome, detail: checked.detail };
  }
  return { ok: false, failure: outcome === "not-found" ? "offline" : "invalid", detail: checked.detail };
}

const LINES_OFF = "linked computer lines not available";

function registerLinesIpc(lines: LinesService | null, refused: () => Promise<string | null>): void {
  ipcMain.handle(remoteLinesChannels.list, (_e, raw: unknown): Promise<LinesView | null> => {
    if (!isLinesArgs(raw)) throw new Error("invalid lines args");
    return lines === null ? Promise.resolve(null) : lines.list(raw.computerId);
  });
  ipcMain.handle(remoteLinesChannels.add, (_e, raw: unknown): Promise<LineEditResult> => {
    if (!isLineAddArgs(raw)) throw new Error("invalid lines-add args");
    const choice = raw.line.kind === "relay" ? { kind: "relay" as const, relay: { host: raw.line.relay.host, port: raw.line.relay.port, account: raw.line.relay.account } } : { kind: raw.line.kind, address: raw.line.address };
    return lines === null ? Promise.resolve({ ok: false, failure: "offline", detail: LINES_OFF }) : lines.add(raw.computerId, choice);
  });
  ipcMain.handle(remoteLinesChannels.remove, (_e, raw: unknown): Promise<LineEditResult> => {
    if (!isLineAddressArgs(raw)) throw new Error("invalid lines-remove args");
    return lines === null ? Promise.resolve({ ok: false, failure: "offline", detail: LINES_OFF }) : lines.remove(raw.computerId, raw.address);
  });
  ipcMain.handle(remoteLinesChannels.choose, (_e, raw: unknown): Promise<LineChooseResult> => {
    if (!isLineAddressArgs(raw)) throw new Error("invalid lines-choose args");
    return lines === null ? Promise.resolve({ ok: false, failure: "not-found", detail: LINES_OFF }) : lines.choose(raw.computerId, raw.address);
  });
  ipcMain.handle(remoteLinesChannels.back, (_e, raw: unknown): Promise<LineChooseResult> => {
    if (!isLinesArgs(raw)) throw new Error("invalid lines-back args");
    return lines === null ? Promise.resolve({ ok: false, failure: "not-found", detail: LINES_OFF }) : lines.back(raw.computerId);
  });
  ipcMain.handle(remoteLinesChannels.invitation, async (event, raw: unknown): Promise<LineInvitationResult> => {
    if (!isLineInvitationArgs(raw)) throw new Error("invalid lines-invitation args");
    const args = {
      lines: raw.lines.map((line) => ({ kind: line.kind, ssh: line.ssh })),
      fingerprints: [...raw.fingerprints],
      ...(raw.joinedOver === undefined ? {} : { joinedOver: raw.joinedOver }),
    };
    const sink = progressSinkOf(raw.run, progressTo(event.sender));
    const refusal = await refused();
    if (lines !== null && refusal === null) return lines.invitation(args, sink);
    sink?.({ type: "end", cancelled: false });
    return { outcome: "invalid", detail: refusal ?? LINES_OFF };
  });
}

/** fixture 开着时不连 ssh、不读本机 tailscale */
function lineChecks(fixture: RemoteSetupFixture | null, setup: CloudSetupService | null, lines: () => LinesService | null): LineCheckService {
  let duplex: SshDuplexer | null = null;
  const realMeasure: LineServiceDeps["measure"] = (target, signal, onEcho) => {
    duplex ??= createLineCheckDuplexer();
    return measureLine(target, { duplex, tailscale: (host) => readTailscalePath(host, { run: runLocal }) }, signal, onEcho);
  };
  const measure = fixture !== null ? fixtureMeasure() : realMeasure;
  return new LineCheckService({
    computer: async (id) => {
      const settings = fixture !== null ? fixture.get() : setup === null ? null : await setup.get();
      const found = settings?.computers.find((computer) => computer.id === id);
      if (found === undefined) return null;
      const recorded = fixture !== null ? fixtureLinesOf(found.name) : linesComputerOf(found).lines;
      return {
        ssh: found.ssh,
        route: found.roster?.route ?? null,
        ...(recorded === null ? {} : { lines: recorded }),
        pinned: () => lines()?.pinOptions(id) ?? [],
      };
    },
    measure: async (target, signal, onEcho): Promise<LineCheckDone> => {
      const result = await measure(target, signal, onEcho);
      void lines()?.observe(result).catch(() => undefined);
      return result;
    },
  });
}

/** 进度只回发起的那个窗口：别的窗口收不到，同一个窗口里的两次靠各自的 run 分开 */
function progressTo(sender: WebContents): (event: LineProgressEvent) => void {
  return (event) => {
    if (!sender.isDestroyed()) sender.send(remoteLinePushChannels.progress, event);
  };
}

function registerLineCheckIpc(service: LineCheckService, refused: () => Promise<string | null>): void {
  const handlers = lineCheckHandlers(service);
  ipcMain.handle(remoteLineChannels.check, async (event, raw: unknown): Promise<LineCheckResult> => {
    // 还没加的那台（按地址量）：同探测，remote.json 读不出来就不连；已加的那台按 id 找，读不出来时找不到它
    const refusal = typeof raw === "object" && raw !== null && "ssh" in raw ? await refused() : null;
    if (refusal !== null) return { outcome: "invalid", detail: refusal };
    return handlers.check(raw, progressTo(event.sender));
  });
  ipcMain.handle(remoteLineChannels.compare, (event, raw: unknown): Promise<LineCompareResult> => handlers.compare(raw, progressTo(event.sender)));
  ipcMain.handle(remoteLineChannels.cancel, (_e, raw: unknown): Promise<boolean> => handlers.cancel(raw));
  ipcMain.handle(remoteLineChannels.last, (_e, raw: unknown): Promise<LineLast> => handlers.last(raw));
}

const MIRROR_OFF = "workspace sharing service not available";

const SETUP_OFF = "linked computer setup service not available";
const offlineName: CloudNameResult = { ok: false, failure: "offline", detail: SETUP_OFF };

export interface MyNameStore {
  read: () => Promise<string | null>;
  write: (name: string) => Promise<void>;
}

function memoryMyName(): MyNameStore {
  let name: string | null = null;
  return {
    read: () => Promise.resolve(name),
    write: (next) => {
      name = next;
      return Promise.resolve();
    },
  };
}

export function broadcastMeProfile(profile: MeProfile): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(meProfilePushChannels.changed, profile);
  }
}

function registerMeProfileIpc(me: MeNames): void {
  ipcMain.handle(meProfileChannels.get, (): Promise<MeProfile> => me.view());
  ipcMain.handle(meProfileChannels.setName, (_e, raw: unknown): Promise<MeSetNameResult> => {
    if (!isMeSetNameArgs(raw)) return Promise.resolve({ ok: false, failure: "invalid", detail: "invalid name" });
    return me.setName(raw.name);
  });
}

const READ_ONLY = "this session runs on its owner's computer; only they can send to it or stop it";

const NOT_MINE = "this session was not started by you; only the person who started it can send to it or stop it";

/** 句子由 renderer 按语言拼 */
const CHAT_OFF = "remote chat not available (no remote.json)";

/** 入参一律当不可信。「工作区必须在当前快照里」：fixture 查它的快照、真实服务查侧栏快照。 */
function registerRemoteChatIpc(scene: RemoteFixtureScene | null, chat: RemoteChatService | null, fixture: RemoteChatFixture | null, viewCache: ViewCache | null, configPath: string): void {
  if (fixture !== null) console.log(`[remote] 对话区用 fixture 合成数据（ORBITA_REMOTE_FIXTURE=${scene}），发话 / 停都是假响应`);
  const watching = new Map<WebContents, () => void>();
  const known = (ref: { host: string; dir: string }): boolean => fixture !== null && fixture.knowsWorkspace(ref);

  ipcMain.handle(remoteChatChannels.read, (_event, raw: unknown): RemoteReadResult | Promise<RemoteReadResult> => {
    if (!isRemoteReadArgs(raw)) throw new Error("invalid remote read args");
    if (fixture === null) return chat?.read(raw, raw.cursor) ?? { ok: false, failure: "offline", detail: CHAT_OFF };
    if (!known(raw)) throw new Error("unknown workspace");
    return fixture.read(raw, raw.cursor);
  });
  ipcMain.handle(remoteChatChannels.send, (_event, raw: unknown): RemoteSendResult | Promise<RemoteSendResult> => {
    if (!isRemoteSendArgs(raw)) throw new Error("invalid remote send args");
    // 「智能体交来的」只由主进程的交接自己标（main/handoff/）：界面递来的同名字段不往下传
    const { byAgent: _byAgent, ...args } = raw as typeof raw & { byAgent?: unknown };
    if (fixture === null) return chat?.send(args) ?? { started: false, failure: "offline", detail: CHAT_OFF };
    if (!known(raw)) return { started: false, failure: "unknown-workspace", detail: `${raw.host}:${raw.dir}` };
    const readOnly = fixture.readOnlyReason(raw);
    if (readOnly !== null) return { started: false, failure: "read-only", detail: readOnly === "mirror" ? READ_ONLY : NOT_MINE };
    if (raw.agent !== undefined) {
      const host = raw.host;
      return fixture.sendAgent(raw, (state) => broadcastRunnerInstall({ host, state }));
    }
    return fixture.send(raw);
  });
  if (fixture !== null) {
    setInterval(() => {
      for (const update of fixtureStandingInstalls()) broadcastRunnerInstall(update);
    }, 2_000).unref();
  }
  ipcMain.handle(remoteRunnerChannels.prepare, async (_event, raw: unknown): Promise<RunnerPrepareResult> => {
    if (!isRunnerPrepareArgs(raw) || !parseSshAddress(raw.ssh).ok) throw new Error("invalid runner prepare args");
    const { ssh, name } = raw;
    if (fixture !== null) return fixture.prepareRunner(name, (state) => broadcastRunnerInstall({ host: name, state }));
    if (chat === null) return { ok: false, failure: "offline", detail: CHAT_OFF };
    const refusal = await unknownHostRefusal(configPath, ssh);
    if (refusal !== null) return { ok: false, failure: "offline", detail: refusal };
    const result = await chat.prepareRunner({ ssh, name });
    return result.ok ? { ok: true } : { ok: false, failure: result.failure, detail: result.detail };
  });
  ipcMain.handle(remoteChatChannels.stop, (_event, raw: unknown): RemoteStopResult | Promise<RemoteStopResult> => {
    if (!isRemoteStopArgs(raw)) throw new Error("invalid remote stop args");
    if (fixture === null) return chat?.stop(raw) ?? { stopped: false, reason: "offline", detail: CHAT_OFF };
    if (!known(raw)) throw new Error("unknown workspace");
    const readOnly = fixture.readOnlyReason(raw);
    if (readOnly !== null) return { stopped: false, reason: "read-only", detail: readOnly === "mirror" ? READ_ONLY : NOT_MINE };
    return fixture.stop(raw);
  });
  ipcMain.handle(remoteChatChannels.renameSession, async (_event, raw: unknown): Promise<RemoteSessionEditResult> => {
    if (!isRemoteRenameSessionArgs(raw)) throw new Error("invalid remote rename args");
    if (fixture === null) return chat?.renameSession(raw) ?? { ok: false, failure: "offline", detail: CHAT_OFF };
    if (!known(raw)) return { ok: false, failure: "missing", detail: `${raw.host}:${raw.dir}` };
    await new Promise((resolve) => setTimeout(resolve, 300));
    return fixture.renameSession(raw);
  });
  ipcMain.handle(remoteChatChannels.deleteSession, async (_event, raw: unknown): Promise<RemoteSessionEditResult> => {
    if (!isRemoteDeleteSessionArgs(raw)) throw new Error("invalid remote delete args");
    if (fixture === null) return chat?.deleteSession(raw) ?? { ok: false, failure: "offline", detail: CHAT_OFF };
    if (!known(raw)) return { ok: false, failure: "missing", detail: `${raw.host}:${raw.dir}` };
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.deleteSession(raw);
  });
  ipcMain.handle(remoteChatChannels.watch, (event, raw: unknown): void => {
    if (!isRemoteSessionRef(raw)) throw new Error("invalid remote session ref");
    const sender = event.sender;
    watching.get(sender)?.();
    // 镜像会话的 ref 带 mirror（读的是互联电脑上的副本，不是 Claude Code 的会话文件）
    const ref: RemoteSessionRef = {
      host: raw.host,
      dir: raw.dir,
      sessionId: raw.sessionId,
      ...(raw.mirror === undefined ? {} : { mirror: { linkId: raw.mirror.linkId } }),
    };
    if (fixture === null && chat === null) {
      const update: RemoteTranscriptUpdate = { ...ref, result: { ok: false, failure: "offline", detail: CHAT_OFF } };
      sender.send(remoteChatChannels.transcript, update);
      return;
    }
    let stopTicking: () => void;
    if (fixture === null) {
      // watcher 按 sender 记在 chat 里，退订时同一条会话没人看了就停掉 follow
      void chat?.watch(sender, ref, (update) => {
        if (!sender.isDestroyed()) sender.send(remoteChatChannels.transcript, update);
      });
      stopTicking = () => chat?.unwatch(sender);
    } else {
      if (!known(ref)) {
        const update: RemoteTranscriptUpdate = {
          ...ref,
          result: { ok: false, failure: "offline", detail: "unknown workspace (fixture)" },
        };
        sender.send(remoteChatChannels.transcript, update);
        return;
      }
      stopTicking = watchFixture(fixture, viewCache, ref, (result) => {
        if (!sender.isDestroyed()) sender.send(remoteChatChannels.transcript, { ...ref, result });
      });
    }
    const onNavigation = (_e: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame && !isInPlace) drop();
    };
    const drop = (): void => {
      stopTicking();
      watching.delete(sender);
      sender.removeListener("did-start-navigation", onNavigation);
      sender.removeListener("render-process-gone", drop);
      // 每打开一条会话都挂一份：摘掉，不然开到第 11 条 Electron 报 MaxListenersExceededWarning
      sender.removeListener("destroyed", drop);
    };
    watching.set(sender, drop);
    sender.on("did-start-navigation", onNavigation);
    sender.on("render-process-gone", drop);
    sender.once("destroyed", drop);
  });
  ipcMain.handle(remoteChatChannels.unwatch, (event): void => {
    watching.get(event.sender)?.();
  });
}

const FIXTURE_CHECK_MS = 1200;

/** 缓存目录与真的分开；键里的互联电脑用主机名（fixture 没有 id） */
function watchFixture(
  fixture: RemoteChatFixture,
  cache: ViewCache | null,
  ref: RemoteSessionRef,
  push: (result: RemoteReadResult) => void,
): () => void {
  const key: ViewCacheKey = { hostId: ref.host, dir: ref.dir, sessionId: ref.sessionId, linkId: ref.mirror?.linkId ?? null };
  let stopped = false;
  let stopFixture: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  void (async () => {
    const cached = cache === null ? null : await cache.load(key);
    if (stopped) return;
    if (cached !== null) push({ ...cached, fixture: true });
    timer = setTimeout(() => {
      if (stopped) return;
      stopFixture = fixture.watch(ref, (result) => {
        cache?.observe(key, result);
        push(result);
      });
    }, FIXTURE_CHECK_MS);
  })();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    stopFixture?.();
    cache?.release(key);
  };
}
