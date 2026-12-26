/**
 * 把执行器放上互联电脑：问清系统与处理器 → 取本机这边对应的那一份 → 按互联电脑上已有的长度续传压缩包 →
 * 助手核对 sha256、解压、改名。断了下次从已传的长度接着传；两个人同时传同一份，助手的锁与「只接在现有长度之后」
 * 让各自从对方传到的地方续，不会写坏。
 */
import { runnerFileName, runnerTargetOfUname, RUNNER_CHUNK_BYTES, type RunnerBuild, type RunnerInstallFailure, type RunnerInstallState, type RunnerTarget } from "../../shared/remote-agent.ts";
import { callHelper, ensureHelper, HelperCallError, HelperTransportError } from "./helper-client.ts";
import type { SshExecutor } from "./ssh-exec.ts";

export interface RunnerPackage {
  build: RunnerBuild;
  /** 压缩包里 [offset, offset + length) 那一段 */
  readGz: (offset: number, length: number) => Promise<Buffer>;
}

/** 本机这边的执行器：开发时现做，打包后取随包带的；null = 这个平台没有 */
export type RunnerSource = (target: RunnerTarget) => Promise<RunnerPackage | null>;

/** 开发时现做执行器超过了时限 */
export class RunnerBuildTimeout extends Error {
  constructor(seconds: number) {
    super(`building the runner took longer than ${String(seconds)} s`);
    this.name = "RunnerBuildTimeout";
  }
}

export type RunnerInstallResult = { ok: true; name: string } | { ok: false; failure: RunnerInstallFailure; detail: string };

export interface InstallRunnerOptions {
  exec: SshExecutor;
  target: string;
  source: RunnerSource;
  onState: (state: RunnerInstallState) => void;
  chunkBytes?: number;
}

const PUT_TIMEOUT_MS = 120_000;
const COMMIT_TIMEOUT_MS = 120_000;
/** 对方也在传时，一轮又一轮被告知「从这里续」；进展停住这么多轮就当出了毛病 */
const MAX_STALLED_PUTS = 8;

interface RunnerStateReply {
  system?: unknown;
  machine?: unknown;
  installed?: unknown;
  partBytes?: unknown;
}

function failureOf(error: unknown): { failure: RunnerInstallFailure; detail: string } {
  if (error instanceof HelperTransportError) return { failure: "offline", detail: error.detail };
  if (error instanceof HelperCallError) {
    if (error.code === "unknown-command") return { failure: "old-helper", detail: error.message };
    if (error.code === "checksum") return { failure: "checksum", detail: error.message };
    return { failure: "upload", detail: error.message };
  }
  return { failure: "upload", detail: error instanceof Error ? error.message : String(error) };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

export async function installRunner(options: InstallRunnerOptions): Promise<RunnerInstallResult> {
  const { exec, target, onState } = options;
  const chunkBytes = options.chunkBytes ?? RUNNER_CHUNK_BYTES;
  const fail = (failure: RunnerInstallFailure, detail: string): RunnerInstallResult => {
    onState({ phase: "failed", failure, detail });
    return { ok: false, failure, detail };
  };
  onState({ phase: "preparing" });
  let helperPath: string;
  let platform: RunnerTarget | null;
  try {
    helperPath = await ensureHelper(exec, target);
    const probe = await callHelper<RunnerStateReply>(exec, target, helperPath, { cmd: "runner-state", args: {} });
    platform = runnerTargetOfUname(String(probe.system ?? ""), String(probe.machine ?? ""));
    if (platform === null) return fail("unsupported-platform", `${String(probe.system)} ${String(probe.machine)}`);
  } catch (error) {
    const { failure, detail } = failureOf(error);
    return fail(failure, detail);
  }
  let pkg: RunnerPackage | null;
  onState({ phase: "local" });
  try {
    pkg = await options.source(platform);
  } catch (error) {
    return fail(error instanceof RunnerBuildTimeout ? "build-timeout" : "build", error instanceof Error ? error.message : String(error));
  }
  if (pkg === null) return fail("build", `no runner for ${platform.os}-${platform.arch}`);
  const { build } = pkg;
  const name = runnerFileName(build);
  try {
    const state = await callHelper<RunnerStateReply>(exec, target, helperPath, { cmd: "runner-state", args: { name } });
    if (state.installed === true) {
      onState({ phase: "ready" });
      return { ok: true, name };
    }
    let sent = count(state.partBytes);
    if (sent > build.gzBytes) sent = 0;
    let stalled = 0;
    // 每一段要么写进去、要么得知对方已传到哪；轮数超过这个数说明回执在原地打转
    let budget = Math.ceil(build.gzBytes / chunkBytes) * 3 + MAX_STALLED_PUTS;
    onState({ phase: "uploading", sent, total: build.gzBytes });
    while (sent < build.gzBytes) {
      if (budget <= 0) return fail("upload", "the upload went round in circles");
      budget -= 1;
      const length = Math.min(chunkBytes, build.gzBytes - sent);
      const chunk = await pkg.readGz(sent, length);
      const reply = await callHelper<RunnerStateReply>(
        exec,
        target,
        helperPath,
        { cmd: "runner-put", args: { name, offset: sent, total: build.gzBytes } },
        PUT_TIMEOUT_MS,
        chunk.toString("base64"),
      );
      if (reply.installed === true) {
        onState({ phase: "ready" });
        return { ok: true, name };
      }
      const next = count(reply.partBytes);
      if (next > build.gzBytes) return fail("upload", "the linked computer holds more than the whole file");
      stalled = next > sent ? 0 : stalled + 1;
      if (stalled >= MAX_STALLED_PUTS) return fail("upload", "the upload made no progress");
      sent = next;
      onState({ phase: "uploading", sent, total: build.gzBytes });
    }
    onState({ phase: "verifying" });
    await callHelper(
      exec,
      target,
      helperPath,
      { cmd: "runner-commit", args: { name, sha256: build.sha256, gzSha256: build.gzSha256, total: build.gzBytes } },
      COMMIT_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof HelperCallError && error.code === "incomplete") return fail("upload", error.message);
    const { failure, detail } = failureOf(error);
    return fail(failure, detail);
  }
  onState({ phase: "ready" });
  return { ok: true, name };
}

/** 同一台互联电脑同一时刻只跑一次安装：第二个发话的人等第一个的结果 */
export function singleFlight<K, R>(): (key: K, run: () => Promise<R>) => Promise<R> {
  const running = new Map<K, Promise<R>>();
  return (key, run) => {
    const existing = running.get(key);
    if (existing !== undefined) return existing;
    const next = run().finally(() => running.delete(key));
    running.set(key, next);
    return next;
  };
}
