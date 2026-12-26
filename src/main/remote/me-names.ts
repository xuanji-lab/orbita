/**
 * 「我」的名字与各台互联电脑上的名字。一台跟不跟着它不另记：那台上我的名字与「我」的名字相同（personNameKey 口径）就跟着，
 * 在成员页改成别的就不跟了，改回一样的又跟上。只有「要改、还没改成」的那几台在 remote.json 里记一条 meRename。
 * 改名只用各台早就有的 name-set（setup-service 的 setName），对助手没有新要求。
 */
import type { MeProfile, MeRenameState, MeSetNameResult } from "../../shared/me-profile.ts";
import { personNameKey, personNameProblem, type CloudNameResult, type CloudPerson } from "../../shared/remote-setup.ts";
import { loadRemoteConfig, mutateRemoteConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";

export interface MeRename {
  /** 要改成的名字 */
  name: string;
  state: MeRenameState;
}

export interface MeHost {
  id: string;
  name: string;
  me: CloudPerson | null;
  rename: MeRename | null;
}

/**
 * 还没有「我」的名字时它从哪来：各台上我的名字里出现最多的那个；一样多时取 remote.json 里排得靠前（先加的）那台的。
 * 已经有了就不动
 */
export function inheritedMyName(current: string | null, hosts: readonly MeHost[]): string | null {
  if (current !== null) return current;
  const tally = new Map<string, { name: string; count: number }>();
  for (const host of hosts) {
    if (host.me === null) continue;
    const key = personNameKey(host.me.name);
    const seen = tally.get(key);
    if (seen === undefined) tally.set(key, { name: host.me.name, count: 1 });
    else seen.count += 1;
  }
  let best: { name: string; count: number } | null = null;
  for (const entry of tally.values()) if (best === null || entry.count > best.count) best = entry;
  return best?.name ?? null;
}

/** 还在等着改的那台按它要改成的名字算：连不上的那段时间里它仍然跟着 */
function heldName(host: MeHost): string | null {
  if (host.me === null) return null;
  return host.rename?.state === "waiting" ? host.rename.name : host.me.name;
}

export function followsMyName(host: MeHost, myName: string | null): boolean {
  const held = heldName(host);
  return myName !== null && held !== null && personNameKey(held) === personNameKey(myName);
}

function sameRename(a: MeRename | null, b: MeRename | null): boolean {
  return a === b || (a !== null && b !== null && a.name === b.name && a.state === b.state);
}

/**
 * 「我」的名字从 from 改成 to 时这台的记录：跟着 from 的记成「等着改成 to」；名字已经就是 to 的、不跟着的，旧记录清掉
 * （上一次的 taken / failed 说的是上一个名字）。undefined = 不动
 */
export function renameOnChange(host: MeHost, from: string | null, to: string): MeRename | null | undefined {
  const next: MeRename | null = host.me !== null && host.me.name !== to && followsMyName(host, from) ? { name: to, state: "waiting" } : null;
  return sameRename(host.rename, next) ? undefined : next;
}

/**
 * 去那台改名（改成 target）回来之后这台的记录。那边已有人叫这个名字：那台留着原来的名字，记 taken；
 * 连不上：照旧等着；别的失败：记 failed，不再每次连上都去试。期间又改过（记录不再是这一次的）就不动
 */
export function renameAfterAttempt(current: MeRename | null, target: string, result: CloudNameResult): MeRename | null | undefined {
  if (current === null || current.state !== "waiting" || current.name !== target) return undefined;
  if (result.ok) return null;
  if (result.failure === "offline") return undefined;
  return { name: target, state: result.failure === "taken" ? "taken" : "failed" };
}

/** renaming：此刻正在去改的那几台。它们还没有结果，不算「连不上」 */
export function meProfileOf(name: string | null, hosts: readonly MeHost[], renaming: ReadonlySet<string> = new Set()): MeProfile {
  const renames: MeProfile["renames"] = [];
  for (const host of hosts) {
    if (host.rename === null || host.me === null) continue;
    if (host.rename.state === "waiting" && renaming.has(host.id)) continue;
    renames.push({ computerId: host.id, computerName: host.name, state: host.rename.state, kept: host.me.name });
  }
  return { name, renames };
}

export interface MeNamesBackend {
  readName(): Promise<string | null>;
  writeName(name: string): Promise<void>;
  hosts(): Promise<MeHost[]>;
  /** 一次读改写：change 拿到这一刻的每台，回 undefined 的不动 */
  updateRenames(change: (host: MeHost) => MeRename | null | undefined): Promise<void>;
  rename(computerId: string, name: string): Promise<CloudNameResult>;
}

export class MeNames {
  private readonly backend: MeNamesBackend;
  private readonly onChange: (profile: MeProfile) => void;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Set<string>();

  constructor(backend: MeNamesBackend, onChange: (profile: MeProfile) => void) {
    this.backend = backend;
    this.onChange = onChange;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async view(): Promise<MeProfile> {
    return meProfileOf(await this.backend.readName(), await this.backend.hosts(), this.inFlight);
  }

  private async emit(): Promise<MeProfile> {
    const profile = await this.view();
    this.onChange(profile);
    return profile;
  }

  /** 启动时、每次在某台上起名 / 认领 / 改名成功后：还没有「我」的名字就按 inheritedMyName 定一个 */
  refresh(): Promise<MeProfile> {
    return this.serial(async () => {
      const current = await this.backend.readName();
      const inherited = inheritedMyName(current, await this.backend.hosts());
      if (inherited !== null && inherited !== current) await this.backend.writeName(inherited);
      return this.emit();
    });
  }

  setName(raw: string): Promise<MeSetNameResult> {
    const problem = personNameProblem(raw);
    if (problem !== null) return Promise.resolve({ ok: false, failure: "invalid", detail: `name is ${problem}` });
    const to = raw.trim();
    return this.serial(async () => {
      const from = await this.backend.readName();
      if (from === to) return { ok: true, profile: await this.view() };
      await this.backend.writeName(to);
      await this.backend.updateRenames((host) => renameOnChange(host, from, to));
      for (const host of await this.backend.hosts()) if (host.rename?.state === "waiting") void this.attempt(host.id);
      return { ok: true, profile: await this.emit() };
    });
  }

  /** 连上了这台（侧栏同步、设置页探测）：有等着的改名就去改 */
  reached(hostId: string): Promise<void> {
    return this.attempt(hostId);
  }

  /** 进来那一刻同步记进 inFlight：调用方紧接着 emit 时它已经算「正在改」 */
  private async attempt(hostId: string): Promise<void> {
    if (this.inFlight.has(hostId)) return;
    this.inFlight.add(hostId);
    let tried = false;
    try {
      const host = (await this.backend.hosts()).find((each) => each.id === hostId);
      if (host?.rename?.state !== "waiting") return;
      tried = true;
      const target = host.rename.name;
      const result = await this.backend.rename(hostId, target).catch(
        (error: unknown): CloudNameResult => ({ ok: false, failure: "invalid", detail: error instanceof Error ? error.message : String(error) }),
      );
      await this.backend.updateRenames((each) => (each.id === hostId ? renameAfterAttempt(each.rename, target, result) : undefined));
    } catch (error) {
      console.warn(`[remote] 跟着「我」的名字改名没成：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.inFlight.delete(hostId);
    }
    if (tried) await this.emit().catch(() => undefined);
  }
}

function meHostOf(host: RemoteHostConfig): MeHost {
  return { id: host.id, name: host.name, me: host.me, rename: host.meRename ?? null };
}

function withRename(host: RemoteHostConfig, rename: MeRename | null): RemoteHostConfig {
  const next: RemoteHostConfig = { ...host };
  if (rename === null) delete next.meRename;
  else next.meRename = rename;
  return next;
}

/** 记录在 remote.json 里。没有 remote.json（一台互联电脑都没加过）时什么都不写：写了就等于把互联打开了 */
export function remoteConfigMeBackend(deps: {
  configPath: string;
  readName: () => Promise<string | null>;
  writeName: (name: string) => Promise<void>;
  rename: (computerId: string, name: string) => Promise<CloudNameResult>;
}): MeNamesBackend {
  const hostsOf = (config: RemoteConfig | null): MeHost[] => (config?.hosts ?? []).map(meHostOf);
  return {
    readName: deps.readName,
    writeName: deps.writeName,
    rename: deps.rename,
    hosts: async () => hostsOf(await loadRemoteConfig(deps.configPath)),
    updateRenames: async (change) => {
      const current = await loadRemoteConfig(deps.configPath);
      if (!hostsOf(current).some((host) => change(host) !== undefined)) return;
      await mutateRemoteConfig(deps.configPath, (config) => ({
        ...config,
        hosts: config.hosts.map((host) => {
          const next = change(meHostOf(host));
          return next === undefined ? host : withRename(host, next);
        }),
      }));
    },
  };
}
