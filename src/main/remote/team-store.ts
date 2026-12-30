/**
 * 本机的团队缓存：<配置目录>/remote-teams.json（0600，原子写）。连不上时团队照样显示，也是「手里较新的那份」的来处：
 * 同步时把它交给落后的电脑，那边的助手合并（合并只在助手里做）。旧版 Orbita 不读这个文件。
 *
 * {"v": 1, "teams": [{"record": <团队记录，同 team.json 去掉 self / projected>, "me": "<我的 id>" | null,
 *   "hosts": {"<团队电脑 id>": "<本机 remote.json 的 host id>"}, "seenAt": <本机钟> | null,
 *   "writer": "pc-…"（还没有电脑的团队在本机改名时用的写者 id）, "invites": [{"id", "expiresAt", "at": {"<团队电脑 id>": "<那台的邀请 id>"}, "key"?: "<临时公钥>"}],
 *   "closedInvites"?: [<团队电脑报来的邀请事实，同助手 team-put 的 closedInvites>]}]}
 * closedInvites 是团队的码只许全队用一次的那一半：同步时从每台收、交给每台，本机记着，下一次同步再带给这次没连上的。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  isTeamComputerId,
  isTeamId,
  isTeamRole,
  provisionalTeamId,
  type CloudTeam,
  type CloudTeams,
  type TeamComputer,
  type TeamConflict,
  type TeamContact,
  type TeamInvite,
  type TeamMember,
  type TeamRemoval,
  type TeamRole,
} from "../../shared/remote-team.ts";
import { isCanonicalPublicKey, isPersonId, type CloudMember, type CloudPerson, type CloudUnreachable } from "../../shared/remote-setup.ts";
import { readStoreFile } from "../store-file.ts";

export const TEAM_STORE_VERSION = 1;

export type TeamRecord = Record<string, unknown> & { id: string };

export interface StoredTeamInvite {
  id: string;
  expiresAt: number;
  at: Record<string, string>;
  /** 临时公钥：撤回时连不上的电脑由同步带去「撤回了」 */
  key?: string;
}

export interface InviteUse {
  by: string;
  at: number;
  added: boolean;
}

/** 一份团队邀请（按临时公钥认）在团队里用过 / 撤回了；uses 是各台记下的每一次用 */
export interface InviteFact {
  key: string;
  state: "used" | "withdrawn";
  expiresAt: number;
  uses: InviteUse[];
}

export interface StoredTeam {
  record: TeamRecord;
  me: string | null;
  hosts: Record<string, string>;
  seenAt: number | null;
  writer: string;
  invites: StoredTeamInvite[];
  closedInvites?: InviteFact[];
}

export interface TeamStoreFile {
  teams: StoredTeam[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stampValue(raw: unknown): unknown {
  return isRecord(raw) ? raw["v"] : undefined;
}

/** 骨架对：v、id、名字戳。细处由助手在合并前再收一遍 */
export function parseTeamRecord(raw: unknown): TeamRecord | null {
  if (!isRecord(raw) || raw["v"] !== 1 || !isTeamId(raw["id"]) || typeof stampValue(raw["name"]) !== "string") return null;
  const copy: Record<string, unknown> = { ...raw };
  delete copy["projected"];
  delete copy["self"];
  return { ...copy, id: raw["id"] };
}

function parseInvites(raw: unknown): StoredTeamInvite[] {
  const out: StoredTeamInvite[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!isRecord(item) || typeof item["id"] !== "string" || !/^[0-9a-f]{32}$/.test(item["id"])) continue;
    const expiresAt = item["expiresAt"];
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) continue;
    const at: Record<string, string> = {};
    for (const [computer, invite] of Object.entries(isRecord(item["at"]) ? item["at"] : {})) {
      if (isTeamComputerId(computer) && typeof invite === "string" && /^[0-9a-f]{32}$/.test(invite)) at[computer] = invite;
    }
    const key = item["key"];
    out.push({ id: item["id"], expiresAt, at, ...(typeof key === "string" && isCanonicalPublicKey(key) ? { key } : {}) });
  }
  return out;
}

const MAX_INVITE_FACTS = 64;
const MAX_INVITE_USES = 16;
/** 同助手：关上的邀请过了到期再留 7 天 */
const INVITE_FACT_KEEP_MS = 7 * 24 * 3600 * 1000;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseUses(raw: unknown): InviteUse[] {
  const out: InviteUse[] = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, MAX_INVITE_USES) : []) {
    if (!isRecord(item) || typeof item["by"] !== "string" || !isCanonicalPublicKey(item["by"]) || !isCount(item["at"])) continue;
    out.push({ by: item["by"], at: item["at"], added: item["added"] === true });
  }
  return out;
}

export function parseInviteFacts(raw: unknown): InviteFact[] {
  const out: InviteFact[] = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, MAX_INVITE_FACTS) : []) {
    if (!isRecord(item) || typeof item["key"] !== "string" || !isCanonicalPublicKey(item["key"]) || !isCount(item["expiresAt"])) continue;
    const state = item["state"];
    if (state !== "used" && state !== "withdrawn") continue;
    out.push({ key: item["key"], state, expiresAt: item["expiresAt"], uses: parseUses(item["uses"]) });
  }
  return out;
}

function mergeUses(a: readonly InviteUse[], b: readonly InviteUse[]): InviteUse[] {
  const merged = new Map<string, InviteUse>();
  for (const use of [...a, ...b]) {
    const have = merged.get(use.by);
    merged.set(use.by, have === undefined ? { ...use } : { by: use.by, at: Math.min(have.at, use.at), added: have.added || use.added });
  }
  return [...merged.values()].sort((x, y) => x.at - y.at || (x.by < y.by ? -1 : x.by > y.by ? 1 : 0)).slice(0, MAX_INVITE_USES);
}

/** 同助手的 invite_merge_facts；到期过了保留期的丢掉 */
export function mergeInviteFacts(facts: readonly InviteFact[], now: number): InviteFact[] {
  const merged = new Map<string, InviteFact>();
  for (const fact of facts) {
    if (fact.expiresAt + INVITE_FACT_KEEP_MS < now) continue;
    const have = merged.get(fact.key);
    merged.set(
      fact.key,
      have === undefined
        ? { ...fact, uses: mergeUses([], fact.uses) }
        : { key: fact.key, state: have.state === "withdrawn" || fact.state === "withdrawn" ? "withdrawn" : "used", expiresAt: Math.min(have.expiresAt, fact.expiresAt), uses: mergeUses(have.uses, fact.uses) },
    );
  }
  return [...merged.values()].sort((x, y) => x.expiresAt - y.expiresAt || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)).slice(-MAX_INVITE_FACTS);
}

export function parseTeamStore(raw: unknown): TeamStoreFile {
  const teams: StoredTeam[] = [];
  if (!isRecord(raw) || raw["v"] !== TEAM_STORE_VERSION || !Array.isArray(raw["teams"])) return { teams };
  for (const item of raw["teams"]) {
    if (!isRecord(item)) continue;
    const record = parseTeamRecord(item["record"]);
    if (record === null || teams.some((team) => team.record.id === record.id)) continue;
    const hosts: Record<string, string> = {};
    for (const [computer, host] of Object.entries(isRecord(item["hosts"]) ? item["hosts"] : {})) {
      if (isTeamComputerId(computer) && typeof host === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(host)) hosts[computer] = host;
    }
    const seenAt = item["seenAt"];
    const writer = item["writer"];
    teams.push({
      record,
      me: isPersonId(item["me"]) ? item["me"] : null,
      hosts,
      seenAt: typeof seenAt === "number" && Number.isFinite(seenAt) ? seenAt : null,
      writer: isTeamComputerId(writer) ? writer : newTeamComputerId(),
      invites: parseInvites(item["invites"]),
      ...(Array.isArray(item["closedInvites"]) ? { closedInvites: parseInviteFacts(item["closedInvites"]) } : {}),
    });
  }
  return { teams };
}

export function newTeamComputerId(): string {
  return `pc-${randomBytes(6).toString("hex")}`;
}

export function newTeamId(): string {
  return `tm-${randomBytes(8).toString("hex")}`;
}

export function stamp(value: unknown, writer: string, n: number, now: number): Record<string, unknown> {
  return { v: value, c: writer, n, t: now };
}

/** 还没有电脑的团队：只在本机，我是唯一的成员、管理员 */
export function localTeamRecord(args: { name: string; me: CloudPerson; keys: readonly string[]; writer: string; now: number; id?: string }): TeamRecord {
  const { writer, now } = args;
  return {
    v: 1,
    id: args.id ?? newTeamId(),
    name: stamp(args.name, writer, 1, now),
    members: [
      {
        id: args.me.id,
        createdAt: now,
        keys: [...args.keys].slice(0, 8),
        name: stamp(args.me.name, writer, 2, now),
        role: stamp("manager", writer, 3, now),
        picture: stamp(null, writer, 4, now),
      },
    ],
    removed: [],
    computers: [],
    dropped: [],
    clock: { [writer]: 4 },
    conflicts: [],
  };
}

/** 在本机改团队名（只有还没有电脑的团队这样改；有电脑的交给助手盖戳） */
export function renameLocal(record: TeamRecord, name: string, writer: string, now: number): TeamRecord {
  const clock = isRecord(record["clock"]) ? { ...record["clock"] } : {};
  const n = (typeof clock[writer] === "number" ? (clock[writer] as number) : 0) + 1;
  clock[writer] = n;
  return { ...record, name: stamp(name, writer, n, now), clock };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** 两份记录内容一样（键的先后不算）：一样就不用再交给那台 */
export function sameRecord(a: TeamRecord, b: TeamRecord): boolean {
  return canonical(parseTeamRecord(a)) === canonical(parseTeamRecord(b));
}

export interface RecordView {
  id: string;
  name: string;
  members: TeamMember[];
  removals: TeamRemoval[];
  computers: { id: string; name: string; account: string | null; addresses: string[] }[];
  conflicts: TeamConflict[];
}

function arrayOf(raw: unknown): Record<string, unknown>[] {
  return Array.isArray(raw) ? raw.filter(isRecord) : [];
}

function strings(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

export function recordView(record: TeamRecord): RecordView {
  const members: TeamMember[] = [];
  for (const item of arrayOf(record["members"])) {
    const id = item["id"];
    const name = stampValue(item["name"]);
    const role = stampValue(item["role"]);
    const picture = stampValue(item["picture"]);
    if (!isPersonId(id) || typeof name !== "string" || !isTeamRole(role)) continue;
    members.push({ id, name, role, picture: typeof picture === "string" && /^[0-9a-f]{16}$/.test(picture) ? picture : null, hasKey: strings(item["keys"]).length > 0 });
  }
  members.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const removals: TeamRemoval[] = [];
  for (const item of arrayOf(record["removed"])) {
    const id = item["id"];
    const pending = strings(item["pending"]).filter(isTeamComputerId);
    if (!isPersonId(id) || pending.length === 0) continue;
    removals.push({ personId: id, name: typeof item["name"] === "string" ? item["name"] : "", removedAt: typeof item["at"] === "number" ? item["at"] : 0, pending });
  }
  const computers: RecordView["computers"] = [];
  for (const item of arrayOf(record["computers"])) {
    const id = item["id"];
    const name = stampValue(item["name"]);
    if (!isTeamComputerId(id) || typeof name !== "string") continue;
    const account = stampValue(item["account"]);
    computers.push({ id, name, account: typeof account === "string" ? account : null, addresses: strings(stampValue(item["addresses"])) });
  }
  const conflicts: TeamConflict[] = [];
  for (const item of arrayOf(record["conflicts"])) {
    const field = item["field"];
    if (field !== "name" && field !== "role" && field !== "picture" && field !== "team-name") continue;
    const person = item["person"];
    conflicts.push({
      personId: isPersonId(person) ? person : null,
      field,
      kept: typeof item["kept"] === "string" ? item["kept"] : "",
      lost: typeof item["lost"] === "string" ? item["lost"] : "",
      at: typeof item["at"] === "number" ? item["at"] : 0,
    });
  }
  const name = stampValue(record["name"]);
  return { id: record.id, name: typeof name === "string" ? name : "", members, removals, computers, conflicts };
}

export function recordFingerprints(record: TeamRecord, computerId: string): string[] {
  const item = arrayOf(record["computers"]).find((each) => each["id"] === computerId);
  return item === undefined ? [] : strings(stampValue(item["fingerprints"]));
}

/** 本机这次运行里连各台的情况（不落盘） */
export interface ContactNote {
  at: number;
  ok: boolean;
  reason: CloudUnreachable;
  lastOnlineAt: number | null;
}

export function contactOf(note: ContactNote | undefined): TeamContact {
  if (note === undefined) return { state: "unknown", lastOnlineAt: null };
  return note.ok ? { state: "online", at: note.at } : { state: "offline", at: note.at, reason: note.reason, lastOnlineAt: note.lastOnlineAt };
}

export interface LocalHost {
  id: string;
  name: string;
  ssh: string;
  me: CloudPerson | null;
}

function roleOfMember(member: CloudMember): TeamRole {
  return member.manager ? "manager" : member.mayInvite ? "inviter" : "member";
}

/** 升级前那台在本机拼出的一台电脑的 id：同一个本机 id 总是同一个（只在本机显示用，不写到任何电脑上） */
export function provisionalComputerId(hostId: string): string {
  return `pc-${createHash("sha256").update(hostId).digest("hex").slice(0, 12)}`;
}

/**
 * 页面看到的全部团队：缓存里的 + 还没连上过的旧互联电脑（provisional，成员取本机记着的名册）。
 * 一台本机电脑只进一个团队；缓存里指着已经不在 remote.json 里的本机 id 的，当本机还没有它
 */
export function teamsView(
  store: TeamStoreFile,
  hosts: readonly LocalHost[],
  rosters: ReadonlyMap<string, readonly CloudMember[]>,
  contacts: ReadonlyMap<string, ContactNote>,
  halfChanged: ReadonlyMap<string, readonly string[]> = new Map(),
): CloudTeams {
  const hostIds = new Set(hosts.map((host) => host.id));
  const claimed = new Set<string>();
  const teams: CloudTeam[] = [];
  for (const stored of store.teams) {
    const view = recordView(stored.record);
    const computers: TeamComputer[] = view.computers.map((computer) => {
      const mapped = stored.hosts[computer.id];
      const localId = mapped !== undefined && hostIds.has(mapped) && !claimed.has(mapped) ? mapped : null;
      if (localId !== null) claimed.add(localId);
      const half = localId === null ? undefined : halfChanged.get(localId);
      return {
        ...computer,
        localId,
        contact: localId === null ? { state: "not-set-up" } : contactOf(contacts.get(localId)),
        ...(half === undefined || half.length === 0 ? {} : { halfChanged: [...half] }),
      };
    });
    const me = stored.me !== null && view.members.some((member) => member.id === stored.me) ? stored.me : null;
    const now = Date.now();
    const invites: TeamInvite[] = stored.invites.filter((invite) => invite.expiresAt > now).map((invite) => ({ id: invite.id, expiresAt: invite.expiresAt, computers: Object.keys(invite.at) }));
    teams.push({ id: view.id, name: view.name, members: view.members, computers, removals: view.removals, conflicts: view.conflicts, invites, me, seenAt: stored.seenAt });
  }
  for (const host of hosts) {
    if (claimed.has(host.id)) continue;
    const roster = rosters.get(host.id) ?? [];
    const members: TeamMember[] = roster.map((member) => ({ id: member.id, name: member.name, role: roleOfMember(member), picture: null, hasKey: member.hasKey }));
    if (host.me !== null && !members.some((member) => member.id === host.me?.id)) members.push({ id: host.me.id, name: host.me.name, role: "member", picture: null, hasKey: false });
    members.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    teams.push({
      id: provisionalTeamId(host.id),
      name: host.name,
      members,
      computers: [{ id: provisionalComputerId(host.id), name: host.name, account: null, addresses: [host.ssh], localId: host.id, contact: contactOf(contacts.get(host.id)) }],
      removals: [],
      conflicts: [],
      invites: [],
      me: host.me?.id ?? null,
      seenAt: null,
      provisional: true,
    });
  }
  teams.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { teams };
}

/** 读的规矩同 readStoreFile：读不出来抛错，mutate 因此不写 */
export async function loadTeamStore(path: string): Promise<TeamStoreFile> {
  const read = await readStoreFile(path);
  return read.state === "ok" ? parseTeamStore(read.value) : { teams: [] };
}

export function serializeTeamStore(store: TeamStoreFile): string {
  return `${JSON.stringify({ v: TEAM_STORE_VERSION, teams: store.teams }, null, 2)}\n`;
}

async function saveTeamStore(path: string, store: TeamStoreFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(serializeTeamStore(store), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** 按文件串行；path 为 null 只在内存里（测试） */
export class TeamStore {
  private readonly path: string | null;
  private memory: TeamStoreFile = { teams: [] };
  private chain: Promise<unknown> = Promise.resolve();

  constructor(path: string | null) {
    this.path = path;
  }

  async read(): Promise<TeamStoreFile> {
    await this.chain.catch(() => undefined);
    return this.path === null ? this.memory : loadTeamStore(this.path);
  }

  mutate<T>(change: (store: TeamStoreFile) => { store: TeamStoreFile; result: T }): Promise<T> {
    const task = this.chain.catch(() => undefined).then(async () => {
      const current = this.path === null ? this.memory : await loadTeamStore(this.path);
      const { store, result } = change(current);
      if (this.path === null) this.memory = parseTeamStore(JSON.parse(serializeTeamStore(store)) as unknown);
      else await saveTeamStore(this.path, store);
      return result;
    });
    this.chain = task;
    return task;
  }
}
