import { ipcRenderer } from "electron";
import {
  remoteSetupChannels,
  remoteSetupPushChannels,
  type CloudAddNamedArgs,
  type CloudAddWorkspaceArgs,
  type CloudPendingAddition,
  type CloudPendingForgetArgs,
  type CloudLinkArgs,
  type CloudLinkResult,
  type CloudLinkView,
  type CloudUnlinkArgs,
  type CloudUnlinkResult,
  type CloudAdoptArgs,
  type CloudRemovePersonArgs,
  type CloudRemovePersonResult,
  type CloudSetMarkArgs,
  type CloudSetMarkResult,
  type CloudAuthorizeKeyArgs,
  type CloudAuthorizeKeyResult,
  type CloudGenerateKeyResult,
  type CloudHostFingerprints,
  type CloudHostKeyScan,
  type CloudHostKeyScanArgs,
  type CloudHostKeyTrustArgs,
  type CloudHostKeyRecorded,
  type CloudHostKeyRecordedArgs,
  type CloudHostKeyTrustResult,
  type CloudComputerDraft,
  type CloudComputerUpdate,
  type CloudListDirsArgs,
  type CloudListDirsResult,
  type CloudNameResult,
  type CloudProbe,
  type CloudProbeArgs,
  type CloudPublicKey,
  type CloudRemoveWorkspaceArgs,
  type CloudAttachDirArgs,
  type CloudAttachDirResult,
  type CloudSetNameArgs,
  type CloudSettings,
  type CloudWorkspaceResult,
  type CloudAuthMethods,
  type CloudAuthMethodsAtArgs,
  type CloudRelayDraftArgs,
  type CloudRelayDrafts,
  type CloudRelayTestArgs,
  type CloudRelayTestResult,
  type CloudRouteSetArgs,
  type CloudRouteSetResult,
  type CloudInviteCreateArgs,
  type CloudInviteCreateResult,
  type CloudInviteHoldArgs,
  type CloudInviteHoldResult,
  type CloudInviteRedeemArgs,
  type CloudInviteRedeemResult,
  type CloudInviteWithdrawArgs,
  type CloudInviteWithdrawResult,
} from "../../shared/remote-setup.ts";
import type {
  RelayKeyResult,
  RelayTunnelInstallArgs,
  RelayTunnelInstallResult,
  RelayTunnelRemoveArgs,
  RelayTunnelRemoveResult,
  RelayTunnelStatusResult,
} from "../../shared/remote-relay.ts";
import {
  remoteLineChannels,
  remoteLinePushChannels,
  remoteLinesChannels,
  remoteLinesPushChannels,
  type JoinLineArgs,
  type JoinLineResult,
  type LineAddArgs,
  type LineAddressArgs,
  type LineCheckArgs,
  type LineCheckResult,
  type LineChooseResult,
  type LineCompareArgs,
  type LineCompareResult,
  type LineEditResult,
  type LineInvitationArgs,
  type LineInvitationResult,
  type LineLast,
  type LineProgressEvent,
  type LineSwitchedEvent,
  type LinesArgs,
  type LinesView,
} from "../../shared/remote-line.ts";

export const remoteSetupApi = {
  get: (): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.get),
  add: (draft: CloudComputerDraft): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.add, draft),
  update: (next: CloudComputerUpdate): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.update, next),
  /** 只是本机不再连它，互联电脑上的东西不动 */
  remove: (id: string): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.remove, id),
  setName: (args: CloudSetNameArgs): Promise<CloudNameResult> => ipcRenderer.invoke(remoteSetupChannels.setName, args),
  /** 「这是我」：认领名册里已有的一条 */
  adopt: (args: CloudAdoptArgs): Promise<CloudNameResult> => ipcRenderer.invoke(remoteSetupChannels.adopt, args),
  setMark: (args: CloudSetMarkArgs): Promise<CloudSetMarkResult> => ipcRenderer.invoke(remoteSetupChannels.setMark, args),
  /** 连同只记在他名下的公钥 */
  removePerson: (args: CloudRemovePersonArgs): Promise<CloudRemovePersonResult> => ipcRenderer.invoke(remoteSetupChannels.removePerson, args),
  probe: (args: CloudProbeArgs): Promise<CloudProbe> => ipcRenderer.invoke(remoteSetupChannels.probe, args),
  listDirs: (args: CloudListDirsArgs): Promise<CloudListDirsResult> => ipcRenderer.invoke(remoteSetupChannels.listDirs, args),
  addWorkspace: (args: CloudAddWorkspaceArgs): Promise<CloudWorkspaceResult> => ipcRenderer.invoke(remoteSetupChannels.addWorkspace, args),
  removeWorkspace: (args: CloudRemoveWorkspaceArgs): Promise<CloudWorkspaceResult> =>
    ipcRenderer.invoke(remoteSetupChannels.removeWorkspace, args),
  /** 全队一份；拿掉只动名单，文件夹本身不动 */
  attachDir: (args: CloudAttachDirArgs): Promise<CloudAttachDirResult> => ipcRenderer.invoke(remoteSetupChannels.attachDir, args),
  detachDir: (args: CloudAttachDirArgs): Promise<CloudAttachDirResult> => ipcRenderer.invoke(remoteSetupChannels.detachDir, args),
  linkWorkspace: (args: CloudLinkArgs): Promise<CloudLinkResult> => ipcRenderer.invoke(remoteSetupChannels.linkWorkspace, args),
  /** 连不上时记着，连上再删 */
  unlinkWorkspace: (args: CloudUnlinkArgs): Promise<CloudUnlinkResult> => ipcRenderer.invoke(remoteSetupChannels.unlinkWorkspace, args),
  links: (): Promise<CloudLinkView[]> => ipcRenderer.invoke(remoteSetupChannels.links),
  syncNow: (args: CloudUnlinkArgs): Promise<void> => ipcRenderer.invoke(remoteSetupChannels.syncNow, args),
  /** 只读 ~/.ssh 下的 *.pub */
  localKeys: (): Promise<CloudPublicKey[]> => ipcRenderer.invoke(remoteSetupChannels.localKeys),
  /** ed25519、默认位置、无口令；已有就不动 */
  generateKey: (): Promise<CloudGenerateKeyResult> => ipcRenderer.invoke(remoteSetupChannels.generateKey),
  /** 读出主机密钥的指纹，先不信任 */
  hostKeyScan: (args: CloudHostKeyScanArgs): Promise<CloudHostKeyScan> => ipcRenderer.invoke(remoteSetupChannels.hostKeyScan, args),
  hostKeyTrust: (args: CloudHostKeyTrustArgs): Promise<CloudHostKeyTrustResult> => ipcRenderer.invoke(remoteSetupChannels.hostKeyTrust, args),
  /** 贴了带指纹的邀请、本机早就记着这台：拿记着的那几把跟邀请比（只读） */
  hostKeyRecorded: (args: CloudHostKeyRecordedArgs): Promise<CloudHostKeyRecorded> => ipcRenderer.invoke(remoteSetupChannels.hostKeyRecorded, args),
  authorizeKey: (args: CloudAuthorizeKeyArgs): Promise<CloudAuthorizeKeyResult> => ipcRenderer.invoke(remoteSetupChannels.authorizeKey, args),
  hostFingerprints: (computerId: string): Promise<CloudHostFingerprints> => ipcRenderer.invoke(remoteSetupChannels.hostFingerprints, computerId),
  /** 在互联电脑上起名 / 认领成功了才写进本机配置 */
  addNamed: (args: CloudAddNamedArgs): Promise<CloudNameResult> => ipcRenderer.invoke(remoteSetupChannels.addNamed, args),
  pendingList: (): Promise<CloudPendingAddition[]> => ipcRenderer.invoke(remoteSetupChannels.pendingList),
  pendingSave: (addition: CloudPendingAddition): Promise<CloudPendingAddition[]> => ipcRenderer.invoke(remoteSetupChannels.pendingSave, addition),
  pendingForget: (args: CloudPendingForgetArgs): Promise<CloudPendingAddition[]> => ipcRenderer.invoke(remoteSetupChannels.pendingForget, args),
  routeSet: (args: CloudRouteSetArgs): Promise<CloudRouteSetResult> => ipcRenderer.invoke(remoteSetupChannels.routeSet, args),
  /** sshd 还收不收密码（不登录） */
  authMethods: (computerId: string): Promise<CloudAuthMethods> => ipcRenderer.invoke(remoteSetupChannels.authMethods, computerId),
  /** 同上，问一个还没存下的地址 */
  authMethodsAt: (args: CloudAuthMethodsAtArgs): Promise<CloudAuthMethods> => ipcRenderer.invoke(remoteSetupChannels.authMethodsAt, args),
  /** 从中转站连一次；对上了才存成中转站 */
  relayTest: (args: CloudRelayTestArgs): Promise<CloudRelayTestResult> => ipcRenderer.invoke(remoteSetupChannels.relayTest, args),
  relayDrafts: (): Promise<CloudRelayDrafts> => ipcRenderer.invoke(remoteSetupChannels.relayDrafts),
  relayDraftSave: (args: CloudRelayDraftArgs): Promise<CloudRelayDrafts> => ipcRenderer.invoke(remoteSetupChannels.relayDraftSave, args),
  relayKey: (computerId: string): Promise<RelayKeyResult> => ipcRenderer.invoke(remoteSetupChannels.relayKey, computerId),
  relayTunnelInstall: (args: RelayTunnelInstallArgs): Promise<RelayTunnelInstallResult> => ipcRenderer.invoke(remoteSetupChannels.relayTunnelInstall, args),
  relayTunnelStatus: (computerId: string): Promise<RelayTunnelStatusResult> => ipcRenderer.invoke(remoteSetupChannels.relayTunnelStatus, computerId),
  relayTunnelRemove: (args: RelayTunnelRemoveArgs): Promise<RelayTunnelRemoveResult> => ipcRenderer.invoke(remoteSetupChannels.relayTunnelRemove, args),
  /** 一条线路来回十次；同一个地址正在量时拿到的是正在量的那一次 */
  lineCheck: (args: LineCheckArgs): Promise<LineCheckResult> => ipcRenderer.invoke(remoteLineChannels.check, args),
  /** 这台记着的每条线路一条接一条量完，排好序一起给 */
  lineCompare: (args: LineCompareArgs): Promise<LineCompareResult> => ipcRenderer.invoke(remoteLineChannels.compare, args),
  /** true = 停下了正在量的 */
  lineCheckCancel: (args: LineCheckArgs): Promise<boolean> => ipcRenderer.invoke(remoteLineChannels.cancel, args),
  /** 这次运行里最近一次的结果（只在内存里） */
  lineCheckLast: (args: LineCheckArgs): Promise<LineLast> => ipcRenderer.invoke(remoteLineChannels.last, args),
  /** 没有这台是 null */
  lines: (args: LinesArgs): Promise<LinesView | null> => ipcRenderer.invoke(remoteLinesChannels.list, args),
  lineAdd: (args: LineAddArgs): Promise<LineEditResult> => ipcRenderer.invoke(remoteLinesChannels.add, args),
  lineRemove: (args: LineAddressArgs): Promise<LineEditResult> => ipcRenderer.invoke(remoteLinesChannels.remove, args),
  lineChoose: (args: LineAddressArgs): Promise<LineChooseResult> => ipcRenderer.invoke(remoteLinesChannels.choose, args),
  lineBack: (args: LinesArgs): Promise<LineChooseResult> => ipcRenderer.invoke(remoteLinesChannels.back, args),
  lineInvitation: (args: LineInvitationArgs): Promise<LineInvitationResult> => ipcRenderer.invoke(remoteLinesChannels.invitation, args),
  /** 加一台之前挑一条走：第一条连不上时按邀请里的先后试别的（只读主机密钥）；回接着用哪一条、每条试的结果 */
  lineJoin: (args: JoinLineArgs): Promise<JoinLineResult> => ipcRenderer.invoke(remoteLinesChannels.join, args),
  /** lineCheck / lineCompare / lineInvitation / addNamed 带了 run 的，量线路的进度（只发给发起的这个窗口） */
  onLineProgress: (listener: (event: LineProgressEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: LineProgressEvent): void => listener(payload);
    ipcRenderer.on(remoteLinePushChannels.progress, handler);
    return () => ipcRenderer.removeListener(remoteLinePushChannels.progress, handler);
  },
  /** 只报本机自己换的（默认选最好的、正在用的连不上），人自己选的不报 */
  onLineSwitched: (listener: (event: LineSwitchedEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: LineSwitchedEvent): void => listener(payload);
    ipcRenderer.on(remoteLinesPushChannels.switched, handler);
    return () => ipcRenderer.removeListener(remoteLinesPushChannels.switched, handler);
  },
  /** 邀请方：在互联电脑上登记一份带码的邀请，码只给这一次的消息 */
  inviteCreate: (args: CloudInviteCreateArgs): Promise<CloudInviteCreateResult> => ipcRenderer.invoke(remoteSetupChannels.inviteCreate, args),
  inviteWithdraw: (args: CloudInviteWithdrawArgs): Promise<CloudInviteWithdrawResult> => ipcRenderer.invoke(remoteSetupChannels.inviteWithdraw, args),
  /** 被邀请方：码交给主进程存成临时私钥文件，只回到期时刻 */
  inviteHold: (args: CloudInviteHoldArgs): Promise<CloudInviteHoldResult> => ipcRenderer.invoke(remoteSetupChannels.inviteHold, args),
  inviteRedeem: (args: CloudInviteRedeemArgs): Promise<CloudInviteRedeemResult> => ipcRenderer.invoke(remoteSetupChannels.inviteRedeem, args),
  onLinks: (listener: (views: CloudLinkView[]) => void): (() => void) => {
    const handler = (_event: unknown, views: CloudLinkView[]): void => listener(views);
    ipcRenderer.on(remoteSetupPushChannels.links, handler);
    return () => ipcRenderer.removeListener(remoteSetupPushChannels.links, handler);
  },
};
