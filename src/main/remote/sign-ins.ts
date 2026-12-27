/**
 * 探测回来的登录事实（助手的 agentSignIns 与登录目录上的 signedAt / recorded / sameAccount）过了 ssh 边界，按不可信的再验一遍。
 * Claude Code 那一份跟着客户端选中的登录目录走：记录记的是别的目录就不算
 */
import { LINKED_AGENT_IDS, type LinkedAgentId } from "../../shared/remote-agent.ts";
import { isPersonId, isPersonName, type CloudLoginDir, type CloudMember, type CloudSignInFacts, type CloudSignInRecord } from "../../shared/remote-setup.ts";

type SignIns = Partial<Record<LinkedAgentId, CloudSignInFacts>>;

function isStamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function recordOf(raw: unknown): CloudSignInRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const personId: unknown = Reflect.get(raw, "personId");
  const name: unknown = Reflect.get(raw, "name");
  const at: unknown = Reflect.get(raw, "at");
  return isPersonId(personId) && isPersonName(name) && isStamp(at) ? { personId, name, at } : null;
}

function signedInOf(raw: unknown): boolean | null {
  return typeof raw === "boolean" ? raw : null;
}

function withSame(facts: CloudSignInFacts, raw: unknown): CloudSignInFacts {
  return typeof raw === "boolean" ? { ...facts, sameAccount: raw } : facts;
}

function loginDirEntry(loginDir: CloudLoginDir | null, rawLoginDirs: unknown): object | null {
  if (loginDir === null || !Array.isArray(rawLoginDirs)) return null;
  for (const item of rawLoginDirs as unknown[]) {
    if (typeof item === "object" && item !== null && Reflect.get(item, "dir") === loginDir.dir) return item;
  }
  return null;
}

/** undefined = 那边的助手不回这一项（旧助手） */
export function signInsOf(raw: unknown, loginDir: CloudLoginDir | null, rawLoginDirs: unknown, claudeSignedIn: boolean | null): SignIns | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const result: SignIns = {};
  for (const id of LINKED_AGENT_IDS) {
    const entry: unknown = Reflect.get(raw, id);
    if (typeof entry !== "object" || entry === null) continue;
    if (id === "claude-code") {
      const dir = loginDirEntry(loginDir, rawLoginDirs);
      if (dir === null) {
        result[id] = { signedIn: claudeSignedIn, fileAt: null, record: null };
        continue;
      }
      const fileAt: unknown = Reflect.get(dir, "signedAt");
      const recorded = Reflect.get(dir, "recorded") === true;
      const facts: CloudSignInFacts = { signedIn: claudeSignedIn, fileAt: isStamp(fileAt) ? fileAt : null, record: recorded ? recordOf(Reflect.get(entry, "record")) : null };
      result[id] = recorded ? withSame(facts, Reflect.get(dir, "sameAccount")) : facts;
      continue;
    }
    const fileAt: unknown = Reflect.get(entry, "fileAt");
    const facts: CloudSignInFacts = {
      signedIn: id === "antigravity" ? null : signedInOf(Reflect.get(entry, "signedIn")),
      fileAt: isStamp(fileAt) ? fileAt : null,
      record: recordOf(Reflect.get(entry, "record")),
    };
    result[id] = withSame(facts, Reflect.get(entry, "sameAccount"));
  }
  return result;
}

/** 记下之后改过名的，按名册里现在的名字说；名册里已经没有他的照记下时的名字 */
export function withRosterNames(signIns: SignIns | undefined, people: readonly CloudMember[]): SignIns | undefined {
  if (signIns === undefined) return undefined;
  const names = new Map(people.map((person) => [person.id, person.name]));
  const result: SignIns = {};
  for (const id of LINKED_AGENT_IDS) {
    const facts = signIns[id];
    if (facts === undefined) continue;
    const name = facts.record === null ? undefined : names.get(facts.record.personId);
    result[id] = facts.record === null || name === undefined ? facts : { ...facts, record: { ...facts.record, name } };
  }
  return result;
}
