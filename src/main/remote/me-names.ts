/**
 * 一台跟不跟着「我」的名字：有 meRename 记录的跟着（它该叫记录里的名字，只是还没改成）；没有记录的看名字一不一样。
 * 不跟着只有一个来由：本人在那台的成员页改了名或认领了别人（setup-service 的 rememberMe 清掉记录）。
 * 没改成（连不上、名字被占、助手没存下）不算本人的选择，所以记录留着，下次改「我」的名字时照样去试。
 * 改名只用各台早就有的 name-set，对助手没有新要求。
 */
import type { MeProfile, MeRenameState, MeSetNameResult } from "../../shared/me-profile.ts";
import { personNameKey, personNameProblem, type CloudNameResult, type CloudPerson } from "../../shared/remote-setup.ts";
import { loadRemoteConfig, mutateRemoteConfig, readWritableConfig, type RemoteConfig, type RemoteHostConfig } from "./config.ts";

export interface MeRename {
  name: string;
  state: MeRenameState;
}

export interface MeHost {
  id: string;
  name: string;
  me: CloudPerson | null;
  rename: MeRename | null;
}

/** 名字不一样时取出现最多的；一样多时取先加的那台的（remote.json 里的先后） */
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

/** 有记录的按记录里的名字算：它眼下叫的名字是没改成留下的，不是本人选的 */
function heldName(host: MeHost): string | null {
  if (host.me === null) return null;
  return host.rename?.name ?? host.me.name;
}

export function followsMyName(host: MeHost, myName: string | null): boolean {
  const held = heldName(host);
  return myName !== null && held !== null && personNameKey(held) === personNameKey(myName);
}

function sameRename(a: MeRename | null, b: MeRename | null): boolean {
  return a === b || (a !== null && b !== null && a.name === b.name && a.state === b.state);
}

/** undefined = 不动 */
export function renameOnChange(host: MeHost, from: string | null, to: string): MeRename | null | undefined {
  const next: MeRename | null = host.me !== null && host.me.name !== to && followsMyName(host, from) ? { name: to, state: "waiting" } : null;
  return sameRename(host.rename, next) ? undefined : next;
}

/**
 * 连不上不记 failed：那是暂时的，连上就该改。别的失败记下来，免得每次连上都去试同一个必然失败的名字；
 * 下次改「我」的名字时照样再试。记录已经不是这一次的（期间又改过）就不动
 */
export function renameAfterAttempt(current: MeRename | null, target: string, result: CloudNameResult): MeRename | null | undefined {
  if (current === null || current.state !== "waiting" || current.name !== target) return undefined;
  if (result.ok) return null;
  if (result.failure === "offline" || result.failure === "config-damaged") return undefined;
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
  /** 记录所在的地方在却读不出来：回为什么（这一刻什么都不写），读得出来或还没有是 null */
  refused?(): Promise<string | null>;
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
    return this.serial(async (): Promise<MeSetNameResult> => {
      // 名字与跟着改的那几台的记录一起落：记录写不进就连名字也不存
      const refused = (await this.backend.refused?.()) ?? null;
      if (refused !== null) return { ok: false, failure: "config-damaged", detail: refused };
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
    refused: async () => {
      const read = await readWritableConfig(deps.configPath);
      return read.ok ? null : read.detail;
    },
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
