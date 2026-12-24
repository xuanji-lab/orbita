/**
 * 共享工作区的 IPC —— 四层契约的第 2 层（契约在 shared/remote-sessions.ts）。
 *
 * 数据源二选一：
 * - ORBITA_REMOTE_FIXTURE=<场景名> 打开 fixture（原型 / 截图用），优先于真实数据源；
 * - 否则走 RemoteService（经 SSH 读服务器，service.ts）。没配置 remote.json 时 list 回 null，
 *   侧栏不出现共享工作区，行为与没有这个功能时一样。
 *
 * 推送（remotePushChannels）：订阅按 webContents 记（service 不 import electron，这里把
 * sender 的生命周期翻成退订）：sender 销毁、主框架整页导航（重载 / Cmd+R）、渲染进程没了，
 * 都自动退订——页面重载不会跑 renderer 的清理函数，靠 renderer 自觉退订会只涨不降。
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BrowserWindow, ipcMain, type WebContents } from "electron";
import {
  isRemoteReadArgs,
  isRemoteSendArgs,
  isRemoteSessionRef,
  isRemoteStopArgs,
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
  isRemoteFixtureScene,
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
  remoteNotesChannels,
  type RemoteNotePostResult,
  type RemoteNoteUpdateResult,
} from "../../shared/remote-notes.ts";
import type { RemoteNotesService } from "./notes.ts";
import {
  isPersonPictureBytes,
  remotePictureChannels,
  remotePicturePushChannels,
  type PersonPictureResult,
  type PersonPictures,
} from "../../shared/remote-pictures.ts";
import type { PersonPictureStore } from "./pictures.ts";
import {
  isCloudAddNamedArgs,
  isCloudAddWorkspaceArgs,
  isCloudAdoptArgs,
  isCloudRemovePersonArgs,
  isCloudSetMarkArgs,
  isCloudPendingAddition,
  isCloudPendingForgetArgs,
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
  isCloudSetNameArgs,
  isCloudRelayDraftArgs,
  isCloudRelayTestArgs,
  isCloudRouteSetArgs,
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
  type CloudSettings,
  type CloudWorkspaceResult,
  type CloudAuthMethods,
  type CloudRelayDrafts,
  type CloudRelayTestResult,
  type CloudRouteSetResult,
} from "../../shared/remote-setup.ts";
import type { RemoteChatService } from "./chat-service.ts";
import { generateLocalKey, readLocalPublicKeys } from "./local-keys.ts";
import { HostKeyService } from "./host-key.ts";
import { PendingAdditionsStore } from "./pending-additions.ts";
import { RouteService } from "./route.ts";
import { runLocal } from "./local-run.ts";
import { loadRemoteConfig } from "./config.ts";
import type { MirrorService } from "./mirror.ts";
import { createCloudSessionsReader, createFixtureCloudSessionsReader, type CloudSessionsReader } from "./read-others.ts";
import type { CloudSetupService } from "./setup-service.ts";
import type { RemoteService } from "./service.ts";
import type { ViewCache, ViewCacheKey } from "./view-cache.ts";
import { fixtureHandoffCloud, realHandoffCloud } from "../handoff/cloud.ts";
import type { HandoffCloud } from "../handoff/service.ts";

/** 读环境变量里的场景名；不认识的当没开，并在主进程日志里说一句（不静默吞掉拼错的名字） */
export function remoteFixtureSceneFromEnv(raw: string | undefined): RemoteFixtureScene | null {
  if (raw === undefined || raw === "") return null;
  if (isRemoteFixtureScene(raw)) return raw;
  console.warn(`[remote] ORBITA_REMOTE_FIXTURE=${raw} 不认识，共享工作区不开（可选 full / typical / empty / offline）`);
  return null;
}

/**
 * 注册 remote:* 的全部 handler，回 agent 工具 read_others 用的只读读者，与交接（main/handoff/）用的互联电脑接口——
 * 与侧栏、对话区同一个数据源：fixture 开着就读同一份合成数据（同一个 RemoteChatFixture），否则包住同一个
 * RemoteService / RemoteChatService。configPath = remote.json（读者每次现读，判断配没配互联电脑）
 */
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
): { reader: CloudSessionsReader; handoffCloud: HandoffCloud } {
  // 只给原型截「读取中」用：ORBITA_REMOTE_FIXTURE_DELAY_MS 让 fixture 晚这么久才回（真实数据源不读它）
  const delayMs = Number(process.env["ORBITA_REMOTE_FIXTURE_DELAY_MS"] ?? "0");
  const fixtureDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  /** sender → 它的退订清理（摘监听 + 从 service 退订）。同一个 sender 只挂一份 */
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
      // fixture：订阅即推一份给这个窗口（延迟同样生效，与 list 一致）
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

  // fixture 里镜像会话停止共享时快照会变：推给所有窗口（真实一支由 RemoteService 的订阅推）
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
  registerRemoteChatIpc(scene, chat, chatFixture, viewCache);
  // 还没加完的互联电脑（pending-additions.ts）：remote.json 旁边另一个文件；fixture 用另一个文件，合成的地址不混进真的名单
  const pending = new PendingAdditionsStore(join(dirname(configPath), scene === null ? "remote-pending.json" : "remote-pending-fixture.json"));
  registerRemoteSetupIpc(scene, setup, mirror, pending, join(dirname(configPath), "remote-relay-drafts.json"));
  registerRemoteNotesIpc(scene, service, notes);
  registerRemotePicturesIpc(scene, pictures);
  if (scene === null || chatFixture === null) {
    const reader = createCloudSessionsReader({ loadConfig: () => loadRemoteConfig(configPath), service, chat });
    return { reader, handoffCloud: realHandoffCloud({ listing: () => reader.listing(), chat }) };
  }
  return { reader: createFixtureCloudSessionsReader(scene, chatFixture), handoffCloud: fixtureHandoffCloud(scene, chatFixture) };
}

/** 留言服务没建（没配 remote.json 的老路径；index.ts 恒建）时回这句（英文技术事实） */
const NOTES_OFF = "shared workspace notes not available";

/**
 * 留言（remoteNotesChannels）：fixture 开时走 RemoteNotesFixture（内存里的一份，改完推快照给所有窗口），否则发 / 改走
 * RemoteNotesService（notes.ts：主进程先按快照拒，再经 ssh 交给助手），看过走 RemoteService（只写本机，推订阅者）。
 * 入参一律先过 shared/remote-notes.ts 的校验函数。留言本身跟着快照推，没有读通道
 */
function registerRemoteNotesIpc(scene: RemoteFixtureScene | null, service: RemoteService, notes: RemoteNotesService | null): void {
  const fixture =
    scene === null
      ? null
      : new RemoteNotesFixture(scene, (snapshot) => {
          for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) window.webContents.send(remotePushChannels.snapshot, snapshot);
          }
        });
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
}

/** 头像图（整份）推给所有窗口：头像存储（index.ts 建它时传进去）与 fixture 共用 */
export function broadcastPersonPictures(pictures: PersonPictures): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(remotePicturePushChannels.changed, pictures);
  }
}

const PICTURES_OFF: PersonPictures = { mine: null, people: [] };

/**
 * 头像图（remotePictureChannels）：fixture 开时走 PersonPicturesFixture（内存里的一份，不连互联电脑），否则走 PersonPictureStore。
 * 换图的入参先过 isPersonPictureBytes（渲染进程已经裁好、缩好）
 */
function registerRemotePicturesIpc(scene: RemoteFixtureScene | null, store: PersonPictureStore | null): void {
  const fixture = scene === null ? null : new PersonPicturesFixture(broadcastPersonPictures);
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

/** 共享状态（整份）推给所有窗口：上传服务（index.ts 建它时传进去）与 fixture 共用 */
export function broadcastCloudLinks(views: CloudLinkView[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(remoteSetupPushChannels.links, views);
  }
}

/**
 * 互联电脑设置 / 新建共享工作区（remoteSetupChannels）：fixture 开时（ORBITA_REMOTE_FIXTURE，初始名单由
 * ORBITA_CLOUD_FIXTURE=empty|typical|full 定）走 RemoteSetupFixture；否则走 CloudSetupService
 * （setup-service.ts：读写 remote.json、经 ssh 探测与登记）。入参一律先过 shared/remote-setup.ts 的校验函数。
 */
function registerRemoteSetupIpc(
  scene: RemoteFixtureScene | null,
  setup: CloudSetupService | null,
  mirror: MirrorService | null,
  pending: PendingAdditionsStore,
  relayDraftsPath: string,
): void {
  const kindRaw = process.env["ORBITA_CLOUD_FIXTURE"];
  const kind = kindRaw === "empty" || kindRaw === "typical" || kindRaw === "full" ? kindRaw : null;
  const fixture = scene === null ? null : new RemoteSetupFixture(scene, kind, broadcastCloudLinks);
  /** 真实一支：没有设置服务（理论上不会，index.ts 恒建）时抛，界面按调用失败处理 */
  const real = (): CloudSetupService => {
    if (setup === null) throw new Error(SETUP_OFF);
    return setup;
  };
  ipcMain.handle(remoteSetupChannels.get, (): CloudSettings | Promise<CloudSettings> =>
    fixture !== null ? fixture.get() : setup === null ? { computers: [] } : setup.get(),
  );
  ipcMain.handle(remoteSetupChannels.add, (_e, raw: unknown): CloudSettings | Promise<CloudSettings> => {
    if (!isCloudComputerDraft(raw)) throw new Error("invalid linked computer draft");
    return fixture !== null ? fixture.add(raw) : real().add(raw);
  });
  ipcMain.handle(remoteSetupChannels.update, (_e, raw: unknown): CloudSettings | Promise<CloudSettings> => {
    if (!isCloudComputerUpdate(raw)) throw new Error("invalid linked computer update");
    return fixture !== null ? fixture.update(raw) : real().update(raw);
  });
  ipcMain.handle(remoteSetupChannels.remove, (_e, raw: unknown): CloudSettings | Promise<CloudSettings> => {
    if (!isCloudComputerId(raw)) throw new Error("invalid linked computer id");
    return fixture !== null ? fixture.remove(raw) : real().remove(raw);
  });
  /**
   * fixture 下起名 / 认领 / 设标记 / 移除成功：像真实一支的「改完同步侧栏」一样，给这个窗口补推一份快照
   * （「我」与署名跟着变；被移除的人不再是留言的收件人，他的会话里只剩「只能看」那一句）
   */
  const pushFixture = <T extends { ok: boolean }>(sender: WebContents, result: T): T => {
    if (scene !== null && result.ok && !sender.isDestroyed()) sender.send(remotePushChannels.snapshot, remoteFixture(scene, Date.now()));
    return result;
  };
  ipcMain.handle(remoteSetupChannels.setName, async (event, raw: unknown): Promise<CloudNameResult> => {
    if (!isCloudSetNameArgs(raw)) throw new Error("invalid set-name args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.setName(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return pushFixture(event.sender, fixture.setName(raw));
  });
  ipcMain.handle(remoteSetupChannels.adopt, async (event, raw: unknown): Promise<CloudNameResult> => {
    if (!isCloudAdoptArgs(raw)) throw new Error("invalid adopt args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.adopt(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return pushFixture(event.sender, fixture.adopt(raw));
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
  // 起好名字才加上：成功后忘掉还没加完的那一条（同一个地址）
  ipcMain.handle(remoteSetupChannels.addNamed, async (event, raw: unknown): Promise<CloudNameResult> => {
    if (!isCloudAddNamedArgs(raw)) throw new Error("invalid add-named args");
    let result: CloudNameResult;
    if (fixture === null) result = setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : await setup.addNamed(raw);
    else {
      await new Promise((resolve) => setTimeout(resolve, 400));
      result = pushFixture(event.sender, fixture.addNamed(raw));
    }
    if (result.ok) await pending.forget(raw.draft.ssh);
    return result;
  });
  ipcMain.handle(remoteSetupChannels.pendingList, (): Promise<CloudPendingAddition[]> => pending.list());
  ipcMain.handle(remoteSetupChannels.pendingSave, (_e, raw: unknown): Promise<CloudPendingAddition[]> => {
    if (!isCloudPendingAddition(raw)) throw new Error("invalid pending addition");
    return pending.save(raw);
  });
  ipcMain.handle(remoteSetupChannels.pendingForget, (_e, raw: unknown): Promise<CloudPendingAddition[]> => {
    if (!isCloudPendingForgetArgs(raw)) throw new Error("invalid pending-forget args");
    return pending.forget(raw.ssh);
  });
  ipcMain.handle(remoteSetupChannels.probe, async (_e, raw: unknown): Promise<CloudProbe> => {
    if (!isCloudProbeArgs(raw)) throw new Error("invalid probe args");
    if (fixture === null) return setup === null ? { reachable: false, reason: "unknown", detail: SETUP_OFF } : setup.probe(raw);
    // 一次网络往返的样子：fixture 也停半秒，界面的「正在测试」看得见；慢线路（slowlink / deadlink）另外再停
    await new Promise((resolve) => setTimeout(resolve, 600));
    return fixture.userProbe(raw);
  });
  ipcMain.handle(remoteSetupChannels.listDirs, async (_e, raw: unknown): Promise<CloudListDirsResult> => {
    if (!isCloudListDirsArgs(raw)) throw new Error("invalid list-dirs args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.listDirs(raw);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.listDirs(raw);
  });
  ipcMain.handle(remoteSetupChannels.addWorkspace, (_e, raw: unknown): CloudWorkspaceResult | Promise<CloudWorkspaceResult> => {
    if (!isCloudAddWorkspaceArgs(raw)) throw new Error("invalid add-workspace args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.addWorkspace(raw);
    return fixture.addWorkspace(raw);
  });
  ipcMain.handle(remoteSetupChannels.removeWorkspace, (_e, raw: unknown): CloudWorkspaceResult | Promise<CloudWorkspaceResult> => {
    if (!isCloudRemoveWorkspaceArgs(raw)) throw new Error("invalid remove-workspace args");
    if (fixture === null) return setup === null ? { ok: false, failure: "offline", detail: SETUP_OFF } : setup.removeWorkspace(raw);
    return fixture.removeWorkspace(raw);
  });
  // 共享本地工作区（主人侧上传，mirror.ts）。上传服务只在 fixture 关着时建；两者都没有时界面拿到空名单 / 连不上
  ipcMain.handle(remoteSetupChannels.links, (): CloudLinkView[] | Promise<CloudLinkView[]> =>
    fixture !== null ? fixture.links() : mirror === null ? [] : mirror.links(),
  );
  ipcMain.handle(remoteSetupChannels.linkWorkspace, async (_e, raw: unknown): Promise<CloudLinkResult> => {
    if (!isCloudLinkArgs(raw)) throw new Error("invalid link-workspace args");
    if (fixture === null) return mirror === null ? { ok: false, failure: "offline", detail: MIRROR_OFF } : mirror.link(raw);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fixture.link(raw);
  });
  ipcMain.handle(remoteSetupChannels.unlinkWorkspace, async (_e, raw: unknown): Promise<CloudUnlinkResult> => {
    if (!isCloudUnlinkArgs(raw)) throw new Error("invalid unlink-workspace args");
    if (fixture === null) return mirror === null ? { ok: true, deleted: true } : mirror.unlink(raw);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fixture.unlink(raw);
  });
  ipcMain.handle(remoteSetupChannels.syncNow, async (_e, raw: unknown): Promise<void> => {
    if (!isCloudUnlinkArgs(raw)) throw new Error("invalid sync-now args");
    if (fixture !== null) fixture.syncNow(raw);
    else await mirror?.syncNow(raw);
  });
  // 本机公钥 / 生成密钥 / 第一次连的主机指纹：fixture 开着时全是合成的（不读、不写本机 ~/.ssh，不跑 ssh），
  // 按 SSH 地址确定地给结果（见 fixture.ts 的说明）；关着时读写这台电脑自己的 ~/.ssh
  const hostKeys = fixture === null ? new HostKeyService({ home: homedir() }) : null;
  ipcMain.handle(remoteSetupChannels.localKeys, (): CloudPublicKey[] | Promise<CloudPublicKey[]> =>
    fixture !== null ? fixture.localKeys() : readLocalPublicKeys(homedir()),
  );
  ipcMain.handle(remoteSetupChannels.generateKey, async (): Promise<CloudGenerateKeyResult> => {
    if (fixture === null) return generateLocalKey(homedir());
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fixture.generateKey();
  });
  ipcMain.handle(remoteSetupChannels.hostKeyScan, async (_e, raw: unknown): Promise<CloudHostKeyScan> => {
    if (!isCloudHostKeyScanArgs(raw)) throw new Error("invalid host-key-scan args");
    if (hostKeys !== null) return hostKeys.scan(raw.ssh);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fixture === null ? { ok: false, failure: "unsupported", detail: SETUP_OFF } : fixture.hostKeyScan(raw.ssh);
  });
  ipcMain.handle(remoteSetupChannels.hostKeyTrust, (_e, raw: unknown): CloudHostKeyTrustResult | Promise<CloudHostKeyTrustResult> => {
    if (!isCloudHostKeyTrustArgs(raw)) throw new Error("invalid host-key-trust args");
    if (hostKeys !== null) return hostKeys.trust(raw.token, raw.expected);
    return fixture === null ? { ok: false, failure: "failed", detail: SETUP_OFF } : fixture.hostKeyTrust(raw.token, raw.expected);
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
  // 线路：fixture 开着时按主机名确定地给结果（fixture.ts），关着时问这台互联电脑 / 读中转站的主机密钥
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
  ipcMain.handle(remoteSetupChannels.relayTest, async (_e, raw: unknown): Promise<CloudRelayTestResult> => {
    if (!isCloudRelayTestArgs(raw)) throw new Error("invalid relay-test args");
    if (fixture === null) return route === null ? { outcome: "failed", detail: SETUP_OFF } : route.relayTest(raw.computerId, raw.relay);
    await new Promise((resolve) => setTimeout(resolve, 900));
    return fixture.relayTest(raw.computerId, raw.relay);
  });
  ipcMain.handle(remoteSetupChannels.relayDrafts, (): CloudRelayDrafts | Promise<CloudRelayDrafts> =>
    fixture !== null ? fixture.relayDrafts() : route === null ? {} : route.drafts(),
  );
  ipcMain.handle(remoteSetupChannels.relayDraftSave, (_e, raw: unknown): CloudRelayDrafts | Promise<CloudRelayDrafts> => {
    if (!isCloudRelayDraftArgs(raw)) throw new Error("invalid relay-draft args");
    if (fixture !== null) return fixture.saveRelayDraft(raw.computerId, raw.draft);
    return route === null ? {} : route.saveDraft(raw.computerId, raw.draft);
  });
}

/** 上传服务没建（理论上不会，index.ts 恒建）时共享回这句（英文技术事实） */
const MIRROR_OFF = "workspace sharing service not available";

/** 设置服务没建（理论上不会）时回这句（英文技术事实） */
const SETUP_OFF = "linked computer setup service not available";

/** 镜像会话的发话 / 停回这句（英文技术事实） */
const READ_ONLY = "this session runs on its owner's computer; only they can send to it or stop it";

/** 别人的 / 未署名的会话的发话 / 停回这句（英文技术事实；同 chat-service.ts 的口径） */
const NOT_MINE = "this session was not started by you; only the person who started it can send to it or stop it";

/** 对话区没开（没配 remote.json）时读 / 发 / 停都回这句（英文技术事实，句子由 renderer 按语言拼） */
const CHAT_OFF = "remote chat not available (no remote.json)";

/**
 * 对话区（remoteChatChannels）：fixture 开时走 RemoteChatFixture（合成数据、假响应），否则走
 * RemoteChatService（真实数据源，chat-service.ts）。入参一律当不可信（UUID、游标、文本字节上限、
 * turnId 形状由 shared 的校验函数查；「工作区必须在当前快照里」fixture 查它的快照、真实服务查
 * 侧栏快照）。订阅按 webContents 记，一个窗口同时只看一条，watch 新的即退订旧的；页面导航 /
 * 渲染进程没了自动退订。
 */
function registerRemoteChatIpc(scene: RemoteFixtureScene | null, chat: RemoteChatService | null, fixture: RemoteChatFixture | null, viewCache: ViewCache | null): void {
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
    // 不是我的（镜像 / 别人的 / 未署名的）：fixture 同真实一支，不论界面怎么问都拒
    const readOnly = fixture.readOnlyReason(raw);
    if (readOnly !== null) return { started: false, failure: "read-only", detail: readOnly === "mirror" ? READ_ONLY : NOT_MINE };
    return fixture.send(raw);
  });
  ipcMain.handle(remoteChatChannels.stop, (_event, raw: unknown): RemoteStopResult | Promise<RemoteStopResult> => {
    if (!isRemoteStopArgs(raw)) throw new Error("invalid remote stop args");
    if (fixture === null) return chat?.stop(raw) ?? { stopped: false, reason: "offline", detail: CHAT_OFF };
    if (!known(raw)) throw new Error("unknown workspace");
    const readOnly = fixture.readOnlyReason(raw);
    if (readOnly !== null) return { stopped: false, reason: "read-only", detail: readOnly === "mirror" ? READ_ONLY : NOT_MINE };
    return fixture.stop(raw);
  });
  ipcMain.handle(remoteChatChannels.watch, (event, raw: unknown): void => {
    if (!isRemoteSessionRef(raw)) throw new Error("invalid remote session ref");
    const sender = event.sender;
    watching.get(sender)?.();
    // 镜像会话的 ref 带 mirror（读的是互联电脑上的副本，不是 Claude Code 的会话文件）：一路带下去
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
      // 真实数据源：chat.watch 订阅即推全量，之后经 follow 长连接实时推（连不上时退回 2 秒轮询）；
      // watcher 登记在 chat 里按 sender 记，退订时同一条会话没人看了就停掉 follow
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

/** fixture 下「去互联电脑核对」的样子：第一推晚这么久才到（第一次打开看得见「读取中」，有缓存时看得见「正在检查」） */
const FIXTURE_CHECK_MS = 1200;

/**
 * fixture 的订阅也走本机缓存（同 RemoteChatService.watch 的口径，缓存目录与真的分开）：先推上次看到的（带 cached），
 * 停一会儿再开 fixture 的订阅（它第一推是整份）；推出去的每一份喂给缓存。键里的互联电脑用主机名（fixture 没有 id）
 */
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
