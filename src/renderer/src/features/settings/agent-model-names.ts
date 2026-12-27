/**
 * 命令行智能体报来的模型，对上 Orbita 自己认得的型号：认得的用 Orbita 的显示名与头像（与 Orbita 自己那一栏里同一个型号一样），
 * 认不得的照它自己的名字与它的厂商标。发给它的永远是它报来的 id 或别名，这里只管长什么样。
 * 纯模块：不 import React，可被 node --test 直接加载。
 */
import type { BuiltinProvider } from "@shared/agent-ipc";
import { KNOWN_MODELS } from "../../../../shared/known-models.ts";
import { modelDisplayName } from "../../../../shared/model-defaults.ts";
import type { AgentRunnerId } from "./picker-card-model.ts";

/** 一家命令行智能体报模型的写法。新的一家只要在 AGENT_MODEL_DIALECTS 里加一条 */
export interface AgentModelDialect {
  /** 别名 → 型号 id 的家族前缀：认成 Orbita 认得的这一家族里最新的那个 */
  aliases: Readonly<Record<string, string>>;
  /** 具体 id 后面可能多出来的快照日期；去掉之后再对一次 */
  dateSuffix: RegExp | null;
}

export const AGENT_MODEL_DIALECTS: Readonly<Partial<Record<AgentRunnerId, AgentModelDialect>>> = {
  "claude-code": {
    aliases: { fable: "claude-fable-", opus: "claude-opus-", sonnet: "claude-sonnet-", haiku: "claude-haiku-" },
    dateSuffix: /-\d{8}$/,
  },
};

/** 末尾方括号里的是同一个型号的另一种用法（如 [1m] 上下文），不是另一个型号 */
const VARIANT_RE = /^(.+?)(\[[^\]]+\])$/;
const FAMILY_VERSION_RE = /^\d{1,3}(?:-\d{1,3})*$/;

export interface AgentModelMatch {
  /** Orbita 认得的那个型号 id */
  modelId: string;
  /** 智能体写在 id 末尾的方括号（含括号）；没有是 null */
  variant: string | null;
  via: "id" | "dated" | "alias";
}

/** Orbita 认得的型号：白名单里写了的，加上目录里有的 */
export function orbitaKnownModelIds(catalog: readonly BuiltinProvider[]): string[] {
  const ids = new Set(Object.keys(KNOWN_MODELS));
  for (const provider of catalog) for (const model of provider.models) ids.add(model.id);
  return [...ids];
}

function familyVersion(id: string, prefix: string): number[] | null {
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  return FAMILY_VERSION_RE.test(rest) ? rest.split("-").map(Number) : null;
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 家族里版本号最大的那个（只看 前缀 + 数字段 的写法：带日期、带别的尾巴的不算） */
export function newestOfFamily(prefix: string, known: readonly string[]): string | null {
  let best: { id: string; version: number[] } | null = null;
  for (const id of known) {
    const version = familyVersion(id, prefix);
    if (version !== null && (best === null || compareVersions(version, best.version) > 0)) best = { id, version };
  }
  return best?.id ?? null;
}

/**
 * 智能体报来的一个 id 或别名对上 Orbita 认得的哪个型号：先按 id 原样对，再去掉快照日期对，再按别名认成家族里最新的。
 * 末尾的方括号先摘下来，对上之后原样带回。这家智能体没有写法表、或都对不上：null
 */
export function matchAgentModel(agent: AgentRunnerId, reported: string, known: readonly string[]): AgentModelMatch | null {
  const dialect = AGENT_MODEL_DIALECTS[agent];
  if (dialect === undefined) return null;
  const split = VARIANT_RE.exec(reported);
  const base = split?.[1] ?? reported;
  const variant = split?.[2] ?? null;
  const ids = new Set(known);
  if (ids.has(base)) return { modelId: base, variant, via: "id" };
  if (dialect.dateSuffix !== null && dialect.dateSuffix.test(base)) {
    const undated = base.replace(dialect.dateSuffix, "");
    if (ids.has(undated)) return { modelId: undated, variant, via: "dated" };
  }
  const prefix = Object.hasOwn(dialect.aliases, base) ? dialect.aliases[base] : undefined;
  if (prefix === undefined) return null;
  const newest = newestOfFamily(prefix, known);
  return newest === null ? null : { modelId: newest, variant, via: "alias" };
}

/** 方括号那一段怎么写：智能体自己名字末尾的括号（如「Sonnet (1M context)」里的 (1M context)），没有就照方括号原样 */
function variantWords(label: string, variant: string): string {
  const said = /\([^()]+\)$/.exec(label.trim());
  return said?.[0] ?? variant;
}

/** 一行的样子：主文字，头像按哪个型号 id 取（null = 用这家智能体的厂商标） */
export interface AgentModelLook {
  name: string;
  avatarModelId: string | null;
}

export function agentModelLook(agent: AgentRunnerId, model: { id: string; label: string }, catalog: readonly BuiltinProvider[], known: readonly string[]): AgentModelLook {
  const match = matchAgentModel(agent, model.id, known);
  if (match === null) return { name: model.label, avatarModelId: null };
  const name = modelDisplayName(catalog, match.modelId);
  return { name: match.variant === null ? name : `${name} ${variantWords(model.label, match.variant)}`, avatarModelId: match.modelId };
}

/** 「默认」指向的型号用 Orbita 的名字说；认不得就照它说的原样；它没说是 null */
export function agentDefaultTarget(agent: AgentRunnerId, resolves: string | null, catalog: readonly BuiltinProvider[], known: readonly string[]): string | null {
  if (resolves === null) return null;
  const match = matchAgentModel(agent, resolves, known);
  if (match === null) return resolves;
  const name = modelDisplayName(catalog, match.modelId);
  return match.variant === null ? name : `${name} ${match.variant}`;
}
