/**
 * 互联电脑设置与共享工作区登记的 contextBridge 面 —— 四层契约的第 3 层（契约在 shared/remote-setup.ts）。
 */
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
  type CloudSetNameArgs,
  type CloudSettings,
  type CloudWorkspaceResult,
  type CloudAuthMethods,
  type CloudRelayDraftArgs,
  type CloudRelayDrafts,
  type CloudRelayTestArgs,
  type CloudRelayTestResult,
  type CloudRouteSetArgs,
  type CloudRouteSetResult,
} from "../../shared/remote-setup.ts";

export const remoteSetupApi = {
  get: (): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.get),
  add: (draft: CloudComputerDraft): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.add, draft),
  update: (next: CloudComputerUpdate): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.update, next),
  /** 只是本机不再连它，互联电脑上的东西不动 */
  remove: (id: string): Promise<CloudSettings> => ipcRenderer.invoke(remoteSetupChannels.remove, id),
  /** 在一台互联电脑上起名 / 改名（名字被占回 taken） */
  setName: (args: CloudSetNameArgs): Promise<CloudNameResult> => ipcRenderer.invoke(remoteSetupChannels.setName, args),
  /** 「这是我」：认领名册里已有的一条 */
  adopt: (args: CloudAdoptArgs): Promise<CloudNameResult> => ipcRenderer.invoke(remoteSetupChannels.adopt, args),
  /** 设上 / 去掉名册标记：管理员、可以邀请（取消最后一位管理员回 last-manager） */
  setMark: (args: CloudSetMarkArgs): Promise<CloudSetMarkResult> => ipcRenderer.invoke(remoteSetupChannels.setMark, args),
  /** 把一个人从这台互联电脑移除，连同只记在他名下的公钥 */
  removePerson: (args: CloudRemovePersonArgs): Promise<CloudRemovePersonResult> => ipcRenderer.invoke(remoteSetupChannels.removePerson, args),
  probe: (args: CloudProbeArgs): Promise<CloudProbe> => ipcRenderer.invoke(remoteSetupChannels.probe, args),
  listDirs: (args: CloudListDirsArgs): Promise<CloudListDirsResult> => ipcRenderer.invoke(remoteSetupChannels.listDirs, args),
  addWorkspace: (args: CloudAddWorkspaceArgs): Promise<CloudWorkspaceResult> => ipcRenderer.invoke(remoteSetupChannels.addWorkspace, args),
  removeWorkspace: (args: CloudRemoveWorkspaceArgs): Promise<CloudWorkspaceResult> =>
    ipcRenderer.invoke(remoteSetupChannels.removeWorkspace, args),
  /** 把本地工作区共享到互联电脑上的一个共享工作区（之后自动上传、追平） */
  linkWorkspace: (args: CloudLinkArgs): Promise<CloudLinkResult> => ipcRenderer.invoke(remoteSetupChannels.linkWorkspace, args),
  /** 停止共享并删除互联电脑上的副本（连不上时记着，连上再删） */
  unlinkWorkspace: (args: CloudUnlinkArgs): Promise<CloudUnlinkResult> => ipcRenderer.invoke(remoteSetupChannels.unlinkWorkspace, args),
  links: (): Promise<CloudLinkView[]> => ipcRenderer.invoke(remoteSetupChannels.links),
  syncNow: (args: CloudUnlinkArgs): Promise<void> => ipcRenderer.invoke(remoteSetupChannels.syncNow, args),
  /** 本机 ~/.ssh 下 ssh 默认身份的公钥（只读 *.pub，给人看、复制给管互联电脑的人） */
  localKeys: (): Promise<CloudPublicKey[]> => ipcRenderer.invoke(remoteSetupChannels.localKeys),
  /** 本机还没有密钥时生成一把（ed25519、默认位置、无口令；已有就不动） */
  generateKey: (): Promise<CloudGenerateKeyResult> => ipcRenderer.invoke(remoteSetupChannels.generateKey),
  /** 第一次连：读出主机密钥的指纹（先不信任） */
  hostKeyScan: (args: CloudHostKeyScanArgs): Promise<CloudHostKeyScan> => ipcRenderer.invoke(remoteSetupChannels.hostKeyScan, args),
  /** 人确认了指纹：记下读出来的那一把 */
  hostKeyTrust: (args: CloudHostKeyTrustArgs): Promise<CloudHostKeyTrustResult> => ipcRenderer.invoke(remoteSetupChannels.hostKeyTrust, args),
  /** 贴了带指纹的邀请、本机早就记着这台：拿记着的那几把跟邀请比（只读） */
  hostKeyRecorded: (args: CloudHostKeyRecordedArgs): Promise<CloudHostKeyRecorded> => ipcRenderer.invoke(remoteSetupChannels.hostKeyRecorded, args),
  /** 邀请同事：把公钥追加到互联电脑那个账号的 authorized_keys */
  authorizeKey: (args: CloudAuthorizeKeyArgs): Promise<CloudAuthorizeKeyResult> => ipcRenderer.invoke(remoteSetupChannels.authorizeKey, args),
  /** 互联电脑自己的主机密钥指纹（邀请消息里给同事核对） */
  hostFingerprints: (computerId: string): Promise<CloudHostFingerprints> => ipcRenderer.invoke(remoteSetupChannels.hostFingerprints, computerId),
  /** 起好名字才加上：在互联电脑上起名 / 认领，成功了才写进本机配置 */
  addNamed: (args: CloudAddNamedArgs): Promise<CloudNameResult> => ipcRenderer.invoke(remoteSetupChannels.addNamed, args),
  /** 还没加完的互联电脑（本机记着，重启也在） */
  pendingList: (): Promise<CloudPendingAddition[]> => ipcRenderer.invoke(remoteSetupChannels.pendingList),
  pendingSave: (addition: CloudPendingAddition): Promise<CloudPendingAddition[]> => ipcRenderer.invoke(remoteSetupChannels.pendingSave, addition),
  pendingForget: (args: CloudPendingForgetArgs): Promise<CloudPendingAddition[]> => ipcRenderer.invoke(remoteSetupChannels.pendingForget, args),
  /** 管理员定线路（直接连 / Tailscale） */
  routeSet: (args: CloudRouteSetArgs): Promise<CloudRouteSetResult> => ipcRenderer.invoke(remoteSetupChannels.routeSet, args),
  /** 这台互联电脑的 sshd 还收不收密码（不登录） */
  authMethods: (computerId: string): Promise<CloudAuthMethods> => ipcRenderer.invoke(remoteSetupChannels.authMethods, computerId),
  /** 从中转站连一次；对上了才存成中转站 */
  relayTest: (args: CloudRelayTestArgs): Promise<CloudRelayTestResult> => ipcRenderer.invoke(remoteSetupChannels.relayTest, args),
  relayDrafts: (): Promise<CloudRelayDrafts> => ipcRenderer.invoke(remoteSetupChannels.relayDrafts),
  relayDraftSave: (args: CloudRelayDraftArgs): Promise<CloudRelayDrafts> => ipcRenderer.invoke(remoteSetupChannels.relayDraftSave, args),
  /** 共享状态变了（整份）；回退订函数 */
  onLinks: (listener: (views: CloudLinkView[]) => void): (() => void) => {
    const handler = (_event: unknown, views: CloudLinkView[]): void => listener(views);
    ipcRenderer.on(remoteSetupPushChannels.links, handler);
    return () => ipcRenderer.removeListener(remoteSetupPushChannels.links, handler);
  },
};
