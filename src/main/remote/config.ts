/**
 * `<configDir>/remote.json`。工作区名单在互联电脑上（`~/.orbita-shared/workspaces.json`），不在本地。
 * `ssh` 可带端口（`user@host:2201`）：spawn 前拆成 `-p 2201` 与 `user@host`（ssh-exec.ts sshTargetArgs），端口没有单独的字段。
 * 每台主机的 `me` 以互联电脑上的名册为准；本机记一份是为了连不上时也不丢、在别的互联电脑起名时当默认值。
 * 每条会话传到哪不记在本机：续传游标与数据一起提交在互联电脑上（shared/cloud-mirror.ts）。
 *
 * 文件不存在 = 功能没开（list 回 null）；文件在但不是 JSON 对象，或有读不出来的 host / link 条目 = 坏了：
 * 读的一侧按读得出的那部分列（快照带 configUnreadable，界面不把空着说成「还没有」），坏的那份原样留在旁边（readStoreFile）；
 * 写的一侧谁都不写（mutateRemoteConfig 抛 RemoteConfigDamaged），用户亲手加电脑也一样：修好或移走它再来。
 * 远端路径一律由助手用服务器上自己的 $HOME 展开：各台的登录用户、家目录可以不同。
 */
import { isCloudWorkspaceId, isLinkId } from "../../shared/cloud-mirror.ts";
import { currentHostName, type RemoteSnapshot } from "../../shared/remote-sessions.ts";
import { isPersonId, isPersonName, isSshTarget, type CloudPerson } from "../../shared/remote-setup.ts";
import { ioErrorCode, isUnreadable } from "../fs-errors.ts";
import { writeTextAtomic } from "../atomic-write.ts";
import { readStoreFile } from "../store-file.ts";
import type { MeRename } from "./me-names.ts";

export interface RemoteHostConfig {
  id: string;
  name: string;
  ssh: string;
  claudeConfigDir: string | null;
  /** 没配是 null：远端依次试 ~/.local/bin/claude、PATH、~/.claude/local/claude、Homebrew 的两个目录 */
  claudePath: string | null;
  /** null = 还没在这台上起名 */
  me: CloudPerson | null;
  /** 跟着「我」的名字要改、还没改成（me-names.ts）。旧版读到不认识的键照常用这台，只是不再接着改 */
  meRename?: MeRename;
  /**
   * 在设置里改名之前用过的名字，最近的在最后。改名前开着的会话、记下的草稿与交接都按名字认电脑，据此跟到现在的名字。
   * 旧版读到不认识的键照常用这台；它写回去时会丢掉这一项，之后旧名字就跟不过来了
   */
  formerNames?: string[];
}

/** 记这么多个就够：再早的名字早就没有开着的东西指着了 */
export const FORMER_NAMES_KEEP = 8;

export interface RemoteLinkConfig {
  /** `lk-` + 16 位十六进制：互联电脑上 mirrors/<linkId>/ */
  linkId: string;
  /** 本机工作区的 id，或单独共享一条会话的关联键（session:<会话 id>） */
  localWorkspaceId: string;
  computerId: string;
  cloudWorkspaceId: string;
  /** 共享时记下的共享工作区名字（连不上时界面照样能说「共享到 X」） */
  cloudWorkspaceName: string;
  /** 共享时我在那台互联电脑上的身份 id（link.json 的 ownerId）；之后上传、删除都用它 */
  ownerId: string;
  linkedAt: number;
  /** 已停止共享、互联电脑上的副本还没删掉（连不上）：不再上传，连上之后删 */
  pendingUnlink: boolean;
  /**
   * 这条关联的云端副本已按第几版逐行改写核对过（mirror.ts 的 MIRROR_TRANSFORM_REV）。缺席 = 0：升级前建的关联，
   * 云端可能还有老版本改写传上去的行（读别的会话的工具结果），启动后清扫一遍、换掉受影响的副本，清完才记上
   */
  transformRev?: number;
  /**
   * 本机记着的「停止共享」读不出来时，用户点了「立即同步」、确认这条照常共享的时刻：那之前记下的停止共享都不算它的。
   * 旧版不认识它、写回时丢掉：那时这条又暂停，再确认一次
   */
  resumedAt?: number;
}

export interface RemoteConfig {
  hosts: RemoteHostConfig[];
  links: RemoteLinkConfig[];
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
  const me = parseMe(raw["me"]);
  const meRename = me === null ? null : parseMeRename(raw["meRename"]);
  const formerNames = parseFormerNames(raw["formerNames"], name);
  return { id, name, ssh, claudeConfigDir, claudePath, me, ...(meRename === null ? {} : { meRename }), ...(formerNames.length === 0 ? {} : { formerNames }) };
}

/** 坏了就当没有：改名跟随是锦上添花，不该让整台电脑消失 */
function parseFormerNames(raw: unknown, name: string): string[] {
  if (!Array.isArray(raw)) return [];
  const names = raw.map(nonEmptyString).filter((each): each is string => each !== null && each !== name && each.length <= 200);
  return [...new Set(names)].slice(-FORMER_NAMES_KEEP);
}

function parseMeRename(raw: unknown): MeRename | null {
  if (!isRecord(raw)) return null;
  const name = raw["name"];
  const state = raw["state"];
  if (!isPersonName(name) || (state !== "waiting" && state !== "taken" && state !== "failed")) return null;
  return { name: name.trim(), state };
}

/** 本机记着的身份：形状不对就当没起名（主机本身照用——身份坏了不该让整台互联电脑消失） */
function parseMe(raw: unknown): CloudPerson | null {
  if (!isRecord(raw)) return null;
  const id = raw["id"];
  const name = raw["name"];
  if (!isPersonId(id) || !isPersonName(name)) return null;
  return { id, name: name.trim() };
}

/** 本机工作区的 id，或单独共享一条会话的关联键（shared/cloud-mirror.ts 的 sessionLinkKey） */
const LOCAL_WORKSPACE_ID = /^(?:session:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** hostIds 为 null：只看这一条本身的形状，不问它指的互联电脑在不在 */
export function parseLink(raw: unknown, hostIds: ReadonlySet<string> | null, seen: Set<string>): RemoteLinkConfig | null {
  if (!isRecord(raw)) return null;
  const { linkId, localWorkspaceId, computerId, cloudWorkspaceId, cloudWorkspaceName, ownerId, linkedAt } = raw;
  if (!isLinkId(linkId) || typeof localWorkspaceId !== "string" || !LOCAL_WORKSPACE_ID.test(localWorkspaceId)) return null;
  if (typeof computerId !== "string" || (hostIds !== null && !hostIds.has(computerId)) || !isCloudWorkspaceId(cloudWorkspaceId) || !isPersonId(ownerId)) return null;
  if (seen.has(linkId) || seen.has(localWorkspaceId)) return null;
  seen.add(linkId);
  seen.add(localWorkspaceId);
  return {
    linkId,
    localWorkspaceId,
    computerId,
    cloudWorkspaceId,
    cloudWorkspaceName: typeof cloudWorkspaceName === "string" ? cloudWorkspaceName.slice(0, 80) : "",
    ownerId,
    linkedAt: typeof linkedAt === "number" && Number.isFinite(linkedAt) ? linkedAt : 0,
    pendingUnlink: raw["pendingUnlink"] === true,
    ...(typeof raw["transformRev"] === "number" && Number.isSafeInteger(raw["transformRev"]) && raw["transformRev"] > 0
      ? { transformRev: raw["transformRev"] }
      : {}),
    ...(typeof raw["resumedAt"] === "number" && Number.isFinite(raw["resumedAt"]) && raw["resumedAt"] > 0 ? { resumedAt: raw["resumedAt"] } : {}),
  };
}

/** 按 id、现在的名字、改名前的名字认电脑（按这个先后：别的电脑后来起了同一个名字时，现在叫这个名字的那台赢） */
export function findRemoteHost(config: RemoteConfig | null, nameOrId: string): RemoteHostConfig | undefined {
  if (config === null) return undefined;
  return (
    config.hosts.find((host) => host.id === nameOrId) ??
    config.hosts.find((host) => host.name === nameOrId) ??
    config.hosts.find((host) => host.formerNames?.includes(nameOrId) === true)
  );
}

/** 快照里带的那份：改名前的名字 → 现在的名字；没有改过名的电脑时是 undefined */
export function renamedOf(config: RemoteConfig): Record<string, string> | undefined {
  const current = new Set(config.hosts.map((host) => host.name));
  const renamed: Record<string, string> = {};
  for (const host of config.hosts) {
    for (const former of host.formerNames ?? []) if (!current.has(former) && !Object.hasOwn(renamed, former)) renamed[former] = host.name;
  }
  return Object.keys(renamed).length === 0 ? undefined : renamed;
}

/** 改名：旧名字记进这台的足迹；新名字从所有电脑的足迹里拿掉（它现在明确指这台） */
export function withRename(config: RemoteConfig, id: string, name: string): RemoteConfig {
  return {
    ...config,
    hosts: config.hosts.map((host) => {
      const others = (host.formerNames ?? []).filter((former) => former !== name);
      const trail = host.id === id && host.name !== name ? [...others.filter((former) => former !== host.name), host.name].slice(-FORMER_NAMES_KEEP) : others;
      const next: RemoteHostConfig = { ...host, ...(host.id === id ? { name } : {}) };
      if (trail.length === 0) delete next.formerNames;
      else next.formerNames = trail;
      return next;
    }),
  };
}

/** 这个名字是不是指这台：现在的名字或改名前的 */
export function answersTo(host: RemoteHostConfig, name: string): boolean {
  return host.name === name || host.formerNames?.includes(name) === true;
}

/** 快照里的两个名字指不指同一台（改名前后的名字算同一台） */
export function sameHostIn(snapshot: Pick<RemoteSnapshot, "renamed"> | null | undefined, a: string, b: string): boolean {
  return a === b || currentHostName(snapshot?.renamed, a) === currentHostName(snapshot?.renamed, b);
}

export function parseRemoteConfig(raw: unknown, warn: (message: string) => void = console.warn): RemoteConfig {
  return parseRemoteConfigReport(raw, warn).config;
}

/**
 * unparsed = 在却读不出来的条目个数（hosts / links 不是数组也算一个）：这样的配置不是「少了几条」，是不知道，
 * 读它的要按 damaged 处理（readRemoteConfigState）。指向没有的互联电脑、重复的那几条照旧丢掉，不算
 */
function parseRemoteConfigReport(raw: unknown, warn: (message: string) => void): { config: RemoteConfig; unparsed: number } {
  if (!isRecord(raw)) {
    warn("[remote] remote.json 不是 JSON 对象，按空配置处理");
    return { config: { hosts: [], links: [] }, unparsed: 1 };
  }
  let unparsed = 0;
  if (raw["workspaces"] !== undefined) {
    warn("[remote] 本地 remote.json 不再存工作区名单（已挪到服务器上的 ~/.orbita-shared/workspaces.json），workspaces 键被忽略");
  }
  const hosts: RemoteHostConfig[] = [];
  const seen = new Set<string>();
  if (raw["hosts"] !== undefined && !Array.isArray(raw["hosts"])) {
    warn("[remote] hosts 不是数组，忽略");
    unparsed += 1;
  }
  for (const entry of Array.isArray(raw["hosts"]) ? raw["hosts"] : []) {
    const host = parseHost(entry, seen);
    if (host !== null) {
      hosts.push(host);
      continue;
    }
    warn(`[remote] 丢掉一条坏 host：${JSON.stringify(entry)?.slice(0, 200)}`);
    if (parseHost(entry, new Set()) === null) unparsed += 1;
  }
  const hostIds = new Set(hosts.map((host) => host.id));
  const links: RemoteLinkConfig[] = [];
  const seenLinks = new Set<string>();
  if (raw["links"] !== undefined && !Array.isArray(raw["links"])) {
    warn("[remote] links 不是数组，忽略");
    unparsed += 1;
  }
  for (const entry of Array.isArray(raw["links"]) ? raw["links"] : []) {
    const link = parseLink(entry, hostIds, seenLinks);
    if (link !== null) {
      links.push(link);
      continue;
    }
    warn(`[remote] 丢掉一条坏的或指向没有的互联电脑的共享关联：${JSON.stringify(entry)?.slice(0, 200)}`);
    if (parseLink(entry, null, new Set()) === null) unparsed += 1;
  }
  return { config: { hosts, links }, unparsed };
}

/** 每个文件上一次读到的内容：5 秒一轮的重读，内容没变就不把同样的警告再说一遍 */
const warnedText = new Map<string, string>();

interface ConfigRead {
  config: RemoteConfig | null;
  /** 不是 JSON 对象：旁边留的那份副本（原件原样不动） */
  damaged: string | null;
  /** 是 JSON 对象，有几条读不出来（parseRemoteConfigReport） */
  unparsed: number;
}

async function readRemoteConfig(filePath: string, warn: (message: string) => void): Promise<ConfigRead> {
  const read = await readStoreFile(filePath, {
    log: warn,
    damagedNote: (name, keptAs) => `${name} 不是一份能读的 JSON：原样留着，修好或移走它之前谁都不往上写（副本在 ${keptAs}）`,
  });
  if (read.state === "missing") return { config: null, damaged: null, unparsed: 0 };
  if (read.state === "damaged") return { config: { hosts: [], links: [] }, damaged: read.keptAs, unparsed: 0 };
  const repeat = warnedText.get(filePath) === read.text;
  warnedText.set(filePath, read.text);
  const parsed = parseRemoteConfigReport(read.value, repeat ? () => undefined : warn);
  return { config: parsed.config, damaged: null, unparsed: parsed.unparsed };
}

export type RemoteConfigState =
  | { state: "missing" }
  | { state: "ok"; config: RemoteConfig }
  /**
   * keptAs：不是 JSON 时旁边留的那份副本（有读不出的条目、打不开时没有副本，null），原件都原样不动；partial：读得出来的那几条；
   * unopened：文件在却打不开、读不了（被别的程序独占、没权限、是个目录……）时系统报的码
   */
  | { state: "damaged"; keptAs: string | null; partial: RemoteConfig; unopened?: string };

/** 每份文件上一次打不开时的码：5 秒一轮的重读，同一个码只说一次 */
const unopenedSaid = new Map<string, string>();

/** 读一次 remote.json：在却打不开、读不了的（ENOENT 之外系统报的每一个错）同坏了一样回 damaged；程序错照抛 */
async function readRemoteConfigOnce(filePath: string, warn: (message: string) => void): Promise<ConfigRead | { unopened: string }> {
  try {
    const read = await readRemoteConfig(filePath, warn);
    unopenedSaid.delete(filePath);
    return read;
  } catch (error) {
    if (!isUnreadable(error)) throw error;
    const code = ioErrorCode(error) ?? "EIO";
    if (unopenedSaid.get(filePath) !== code) warn(`[remote] remote.json 在却打不开（${code}）：按读不出来处理，谁都不往上写，能打开了自动接上`);
    unopenedSaid.set(filePath, code);
    return { unopened: code };
  }
}

/**
 * 要据此删、传、收摊的调用方用它：damaged（文件在、不是 JSON 对象、有读不出来的条目，或打不开）不是「一台都没有」「没有这条」，是不知道
 */
export async function readRemoteConfigState(filePath: string, warn: (message: string) => void = console.warn): Promise<RemoteConfigState> {
  const read = await readRemoteConfigOnce(filePath, warn);
  if ("unopened" in read) return { state: "damaged", keptAs: null, partial: { hosts: [], links: [] }, unopened: read.unopened };
  if (read.damaged !== null) return { state: "damaged", keptAs: read.damaged, partial: { hosts: [], links: [] } };
  if (read.config === null) return { state: "missing" };
  if (read.unparsed > 0) return { state: "damaged", keptAs: null, partial: read.config };
  return { state: "ok", config: read.config };
}

/** 界面能叫到的读都按它说：damaged 时 config 是读得出来的那部分（打不开时是空的），unreadable 为 true */
export function configViewOf(read: RemoteConfigState): { config: RemoteConfig | null; unreadable: boolean } {
  if (read.state === "missing") return { config: null, unreadable: false };
  return read.state === "ok" ? { config: read.config, unreadable: false } : { config: read.partial, unreadable: true };
}

export async function readRemoteConfigView(filePath: string, warn: (message: string) => void = console.warn): Promise<{ config: RemoteConfig | null; unreadable: boolean }> {
  return configViewOf(await readRemoteConfigState(filePath, warn));
}

/** 每次同步都重读：手改 remote.json 不用重启。打不开抛 RemoteConfigDamaged（不带系统原话） */
export async function loadRemoteConfig(
  filePath: string,
  warn: (message: string) => void = console.warn,
): Promise<RemoteConfig | null> {
  const read = await readRemoteConfigOnce(filePath, warn);
  if ("unopened" in read) throw new RemoteConfigDamaged(null, read.unopened);
  return read.config;
}

export function serializeRemoteConfig(config: RemoteConfig): string {
  const hosts = config.hosts.map((host) => ({
    id: host.id,
    name: host.name,
    ssh: host.ssh,
    ...(host.claudeConfigDir === null ? {} : { claudeConfigDir: host.claudeConfigDir }),
    ...(host.claudePath === null ? {} : { claudePath: host.claudePath }),
    ...(host.me === null ? {} : { me: { id: host.me.id, name: host.me.name } }),
    ...(host.me === null || host.meRename === undefined ? {} : { meRename: { name: host.meRename.name, state: host.meRename.state } }),
    ...(host.formerNames === undefined || host.formerNames.length === 0 ? {} : { formerNames: host.formerNames }),
  }));
  const links = config.links.map((link) => ({
    linkId: link.linkId,
    localWorkspaceId: link.localWorkspaceId,
    computerId: link.computerId,
    cloudWorkspaceId: link.cloudWorkspaceId,
    cloudWorkspaceName: link.cloudWorkspaceName,
    ownerId: link.ownerId,
    linkedAt: link.linkedAt,
    ...(link.pendingUnlink ? { pendingUnlink: true } : {}),
    ...(link.transformRev === undefined ? {} : { transformRev: link.transformRev }),
    ...(link.resumedAt === undefined ? {} : { resumedAt: link.resumedAt }),
  }));
  return `${JSON.stringify(links.length === 0 ? { hosts } : { hosts, links }, null, 2)}\n`;
}

/** 写之前过一遍 parseRemoteConfig 的同一套校验：写进去的东西读回来一定还在。 */
export async function saveRemoteConfig(filePath: string, config: RemoteConfig): Promise<void> {
  const text = serializeRemoteConfig(config);
  const reparsed = parseRemoteConfig(JSON.parse(text) as unknown, () => undefined);
  if (reparsed.hosts.length !== config.hosts.length) throw new Error("refusing to write a host that would not parse back");
  if (reparsed.links.length !== config.links.length) throw new Error("refusing to write a link that would not parse back");
  await writeTextAtomic(filePath, text, { mode: 0o600, durable: true });
}

/** remote.json 读不出来（或有读不出来的条目）：谁都不往上写，修好或移走它之后才写 */
export class RemoteConfigDamaged extends Error {
  readonly keptAs: string | null;
  /** 在却打不开时系统报的码（只进日志与测试，不进 message） */
  readonly unopened: string | null;
  constructor(keptAs: string | null, unopened: string | null = null) {
    super(
      unopened !== null
        ? "remote.json is there but can't be opened; not writing over it until it can be read"
        : keptAs === null
          ? "remote.json has entries that do not parse; not writing over it until it is fixed or moved away"
          : `remote.json does not parse; not writing over it until it is fixed or moved away (a copy is kept at ${keptAs})`,
    );
    this.keptAs = keptAs;
    this.unopened = unopened;
  }
}

/** remote.json 读不出来，什么都没发 */
export type ConfigRefused = { ok: false; failure: "config-damaged"; detail: string };

/**
 * 先改互联电脑上的东西、再记进 remote.json 的每一步，发出第一个请求之前都从这里读：它要用的配置与「能不能写」出自同一次读（文件不在 = 空配置）；
 * 读不出来就回 config-damaged，什么都不发。之后真写的时候又坏了，mutateRemoteConfig 照样抛 RemoteConfigDamaged
 */
export async function readWritableConfig(filePath: string): Promise<{ ok: true; config: RemoteConfig } | ConfigRefused> {
  const current = await readRemoteConfigOnce(filePath, console.warn);
  if ("unopened" in current) return { ok: false, failure: "config-damaged", detail: new RemoteConfigDamaged(null, current.unopened).message };
  if (current.damaged !== null || current.unparsed > 0) return { ok: false, failure: "config-damaged", detail: new RemoteConfigDamaged(current.damaged).message };
  return { ok: true, config: current.config ?? { hosts: [], links: [] } };
}

/** updateRemoteLink：配置里没有这条关联（文件不在、这条读不出来、已经删了）。什么都没写；missing = 文件不在，不是「读得出来、里面没有」 */
export class LinkNotInConfig extends Error {
  readonly missing: boolean;
  constructor(message: string, missing: boolean) {
    super(message);
    this.missing = missing;
  }
}

/** 每个配置文件一条写入链：设置页（setup-service）与共享上传（mirror）都写 remote.json，读改写不能交错 */
const writeChains = new Map<string, Promise<unknown>>();

const writeListeners = new Map<string, Set<() => void>>();

/** 本进程经 mutateRemoteConfig 写过这份配置之后叫一声；回的是退订 */
export function onRemoteConfigWritten(filePath: string, listener: () => void): () => void {
  const listeners = writeListeners.get(filePath) ?? new Set<() => void>();
  writeListeners.set(filePath, listeners);
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * 改一条已有的关联（change 回 null = 去掉它）。这条不在配置里（文件不在、这条读不出来、已经删了）就抛 LinkNotInConfig、什么都不写：
 * 不拿一份空配置去建文件，也不把读不出来的那条当成没有。remote.json 坏着照 mutateRemoteConfig 抛 RemoteConfigDamaged
 */
export function updateRemoteLink(filePath: string, linkId: string, change: (link: RemoteLinkConfig) => RemoteLinkConfig | null): Promise<RemoteConfig> {
  return updateRemoteLinkWhere(filePath, (candidate) => candidate.linkId === linkId, `link ${linkId}`, change);
}

/** 同 updateRemoteLink，按别的认这一条（如工作区 id） */
export function updateRemoteLinkWhere(
  filePath: string,
  pick: (link: RemoteLinkConfig) => boolean,
  what: string,
  change: (link: RemoteLinkConfig) => RemoteLinkConfig | null,
): Promise<RemoteConfig> {
  return mutateRemoteConfig(filePath, (current, { missing }) => {
    const link = missing ? undefined : current.links.find(pick);
    if (link === undefined) throw new LinkNotInConfig(missing ? "remote.json is not there" : `${what} is not in remote.json`, missing);
    const next = change(link);
    return { ...current, links: next === null ? current.links.filter((candidate) => candidate !== link) : current.links.map((candidate) => (candidate === link ? next : candidate)) };
  });
}

/**
 * 按文件串行。change 拿到的是这一刻盘上的配置（文件不在 = 空配置，missing 为 true）；抛错 = 不写。
 * 文件在却读不出来（不是 JSON、有读不出来的条目，或打不开）谁都不写，抛 RemoteConfigDamaged：读不出来不等于空，修好或移走它才能再写
 */
export function mutateRemoteConfig(filePath: string, change: (config: RemoteConfig, read: { missing: boolean }) => RemoteConfig): Promise<RemoteConfig> {
  const previous = writeChains.get(filePath) ?? Promise.resolve();
  const task = previous.then(async () => {
    const current = await readRemoteConfigOnce(filePath, console.warn);
    if ("unopened" in current) throw new RemoteConfigDamaged(null, current.unopened);
    if (current.damaged !== null || current.unparsed > 0) throw new RemoteConfigDamaged(current.damaged);
    const next = change(current.config ?? { hosts: [], links: [] }, { missing: current.config === null });
    await saveRemoteConfig(filePath, next);
    for (const listener of [...(writeListeners.get(filePath) ?? [])]) {
      try {
        listener();
      } catch (error) {
        console.warn(`[remote] remote.json 写后通知出错：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return next;
  });
  writeChains.set(
    filePath,
    task.catch(() => undefined),
  );
  return task;
}
