/**
 * 线路的主进程那几样（契约在 shared/remote-setup.ts 的「线路」一节）：
 * - 密码登录关了没有：一次不登录的 ssh（PreferredAuthentications=none），读 sshd 在「Permission denied (…)」里列的登录方式；
 * - 中转站「试一次」：先查这台互联电脑还收不收密码登录（还收就停在这里），再读 中转站:端口 上亮出来的主机密钥
 *   （不认证、不写 known_hosts），和这台互联电脑自己的指纹比，一致才把线路存成中转站；
 * - 中转站的草稿：还没连通之前人填的三格，存在本机 <配置目录>/remote-relay-drafts.json（原子写），连通了就删掉。
 * Orbita 从不登录中转站。
 */
import { readFile } from "node:fs/promises";
import {
  isCloudRelayDraft,
  type CloudAuthMethods,
  type CloudHostFingerprints,
  type CloudRelay,
  type CloudRelayDraft,
  type CloudRelayDrafts,
  type CloudRelayTestResult,
  type CloudRouteSetResult,
} from "../../shared/remote-setup.ts";
import { writeJsonAtomic } from "../atomic-write.ts";
import type { OfferedHostKey } from "./host-key.ts";
import type { LocalRunner } from "./local-run.ts";
import { PATIENT_CONNECT_TIMEOUT_S, sshTargetArgs } from "./ssh-exec.ts";

/** 问登录方式的那一次 ssh：不认证、不复用别的连接、不转发；主机密钥照用户平时的 known_hosts 严格查 */
export function authMethodsArgs(target: string): string[] {
  const options = [
    "BatchMode=yes",
    "PreferredAuthentications=none",
    `ConnectTimeout=${String(PATIENT_CONNECT_TIMEOUT_S)}`,
    "ControlMaster=no",
    "ControlPath=none",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "PermitLocalCommand=no",
  ];
  return [...options.flatMap((option) => ["-o", option]), "-T", ...sshTargetArgs(target), "true"];
}

/**
 * ssh 的原话 → 登录方式。认的是 OpenSSH 的「Permission denied (publickey,password).」（取最后一处）；
 * password 或 keyboard-interactive 在里面就是还开着密码登录。没有这一句（连不上、竟然进去了）是 unknown
 */
export function parseAuthMethods(stderr: string): CloudAuthMethods {
  const found = [...stderr.matchAll(/Permission denied \(([^)]*)\)/g)].at(-1);
  if (found === undefined) return { state: "unknown", detail: stderr.trim().slice(0, 300) };
  const methods = (found[1] ?? "")
    .split(",")
    .map((method) => method.trim())
    .filter((method) => /^[a-z0-9@.-]{1,64}$/.test(method));
  if (methods.length === 0) return { state: "unknown", detail: stderr.trim().slice(0, 300) };
  return { state: methods.includes("password") || methods.includes("keyboard-interactive") ? "on" : "off", methods };
}

export interface RouteServiceDeps {
  /** 一台的地址（没有这台是 null） */
  computer: (computerId: string) => Promise<{ ssh: string } | null>;
  /** 这台互联电脑自己的主机密钥指纹（经已有的连接读；读不到是空） */
  fingerprints: (computerId: string) => Promise<CloudHostFingerprints>;
  /** 对上了：把线路存成中转站 */
  saveRelay: (computerId: string, relay: CloudRelay) => Promise<CloudRouteSetResult>;
  /** 读某个地址上亮出来的主机密钥 */
  offered: (target: string) => Promise<OfferedHostKey>;
  run: LocalRunner;
  /** 草稿存在哪 */
  draftsPath: string;
}

const AUTH_TIMEOUT_MS = 27_000;

function copyDraft(draft: CloudRelayDraft): CloudRelayDraft {
  return { host: draft.host, port: draft.port, account: draft.account, sshPort: draft.sshPort ?? "" };
}

export class RouteService {
  private readonly deps: RouteServiceDeps;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(deps: RouteServiceDeps) {
    this.deps = deps;
  }

  async authMethods(computerId: string): Promise<CloudAuthMethods> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) return { state: "unknown", detail: `no linked computer with id ${computerId}` };
    const result = await this.deps.run("ssh", authMethodsArgs(computer.ssh), AUTH_TIMEOUT_MS);
    if (result.spawnError !== null) return { state: "unknown", detail: result.spawnError };
    if (result.code === 0) return { state: "unknown", detail: "the server let this connection in without any authentication" };
    return parseAuthMethods(result.stderr);
  }

  /** 试一次：中转站那个端口上的主机密钥是不是这台互联电脑的；是才存线路（并删掉草稿）。还收密码登录时不试；问不出照试 */
  async relayTest(computerId: string, relay: CloudRelay): Promise<CloudRelayTestResult> {
    const computer = await this.deps.computer(computerId);
    if (computer === null) return { outcome: "failed", detail: `no linked computer with id ${computerId}` };
    const auth = await this.authMethods(computerId);
    if (auth.state === "on") return { outcome: "password-on", detail: `this linked computer still accepts: ${auth.methods.join(", ")}` };
    const own = await this.deps.fingerprints(computerId);
    if (own.length === 0) return { outcome: "no-fingerprints", detail: "could not read this linked computer's own host fingerprints" };
    const offered = await this.deps.offered(`${relay.host}:${String(relay.port)}`);
    if (!offered.ok) {
      const reason = offered.reason;
      return { outcome: reason === "refused" || reason === "timeout" || reason === "not-found" ? reason : "failed", detail: offered.detail };
    }
    if (!own.some((key) => key.fingerprint === offered.fingerprint)) {
      return {
        outcome: "mismatch",
        detail: [`host key at ${relay.host}:${String(relay.port)}: ${offered.fingerprint} (${offered.type})`, ...own.map((key) => `host key of this linked computer: ${key.fingerprint} (${key.type})`)].join("\n"),
      };
    }
    const saved = await this.deps.saveRelay(computerId, relay);
    if (!saved.ok) return { outcome: "save-failed", detail: `${saved.failure}: ${saved.detail}` };
    await this.forgetDraft(computerId);
    return { outcome: "match", settings: saved.settings, route: saved.route };
  }

  async drafts(): Promise<CloudRelayDrafts> {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.deps.draftsPath, "utf8"));
    } catch {
      return {};
    }
    const entries: unknown = typeof raw === "object" && raw !== null ? Reflect.get(raw, "drafts") : null;
    const out: CloudRelayDrafts = {};
    if (typeof entries !== "object" || entries === null) return out;
    for (const [id, draft] of Object.entries(entries)) {
      if (/^[A-Za-z0-9_-]{1,64}$/.test(id) && isCloudRelayDraft(draft)) out[id] = copyDraft(draft);
    }
    return out;
  }

  saveDraft(computerId: string, draft: CloudRelayDraft): Promise<CloudRelayDrafts> {
    return this.mutate((drafts) => ({ ...drafts, [computerId]: copyDraft(draft) }));
  }

  private async forgetDraft(computerId: string): Promise<void> {
    await this.mutate((drafts) => Object.fromEntries(Object.entries(drafts).filter(([id]) => id !== computerId)));
  }

  private mutate(change: (drafts: CloudRelayDrafts) => CloudRelayDrafts): Promise<CloudRelayDrafts> {
    const task = this.writing.then(async () => {
      const next = change(await this.drafts());
      await writeJsonAtomic(this.deps.draftsPath, { drafts: next });
      return next;
    });
    this.writing = task.catch(() => undefined);
    return task;
  }
}
