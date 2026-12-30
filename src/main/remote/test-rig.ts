/**
 * 本地 shell 执行器扮演 ssh + 远端 shell：helper-client 拼出来的远端命令串原样交给 `sh -c`，HOME 指向临时目录，
 * 上传助手、$HOME 展开、quoting、脱离进程存活走的全是生产同一条路（只是没有网络）。
 */
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnLineStream, type SshDuplexer, type SshExecRequest, type SshExecResult, type SshExecutor } from "./ssh-exec.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { parseMirrorSessionMeta } from "../../shared/cloud-mirror.ts";
import { isNotFound } from "../fs-errors.ts";

export interface TestRig {
  home: string;
  root: string;
  fakeBin: string;
  /**
   * 「互联电脑」的系统目录：远端命令串与上传的助手里写死的 /opt/homebrew/、/usr/local/ 都换到这下面。
   * 跑测试的这台自己的 /usr/local/bin 里可能就有真的 claude，测试绝不能找到、更不能运行它
   */
  sysroot: string;
  exec: SshExecutor;
  /**
   * 流式执行器：远端命令串原样交给 `sh -c`，分行与 kill 走生产同一份 spawnLineStream。
   * kill 等于「ssh 断了」：stdin 关、sh 被杀，远端（这里是 sh 的子进程 python）只能靠 stdin EOF /
   * stdout EPIPE 自己发现——与真 sshd 关通道时远端进程看到的一样。命令后缀 `; exit $?` 让 sh 不把
   * 最后一条命令 exec 掉（不然 kill sh 等于直接给 python 发信号，测不到断线发现的那条路）
   */
  stream: SshDuplexer;
  /** 执行器被调了几次（校验失败的入参不该产生任何调用） */
  calls: () => number;
  cleanup: () => Promise<void>;
}

/** 互联电脑那头只会是 Linux / macOS：靠 sh、python3、shebang 脚本扮演它的测试在 Windows 上跑不起来 */
export const POSIX_ONLY: string | false = process.platform === "win32" ? "要 sh / python3 扮演互联电脑，Windows 上不跑" : false;

/** 远端命令串里引用助手的只许这三种形状：探测、上传、`--stdin` 调用。请求（含人写的字）一个字节都不许进命令行 */
const HELPER_PATH = String.raw`"\$HOME/\.orbita-shared/bin/helper-[0-9a-f]{12}\.py"`;
const HELPER_COMMAND_SHAPES: readonly RegExp[] = [
  new RegExp(`^test -f ${HELPER_PATH}$`),
  new RegExp(String.raw`^mkdir -p "\$HOME/\.orbita-shared/bin" && cat > "\$HOME/\.orbita-shared/bin/helper-[0-9a-f]{12}\.py\.[0-9a-f]{16}\.tmp" && mv "[^"]+" ${HELPER_PATH}$`),
  new RegExp(`^python3 ${HELPER_PATH} --stdin$`),
];

/** 命令串引用了助手却不是上面三种形状 = 请求漏到了命令行上（ps 对同机所有账号可见）：当场抛 */
export function assertNoRequestOnCommandLine(command: string): void {
  if (!command.includes("helper-")) return;
  if (HELPER_COMMAND_SHAPES.some((shape) => shape.test(command))) return;
  throw new Error(`helper command line carries more than the helper path: ${command.slice(0, 200)}`);
}

export function helperRequestOf(request: { command: string; stdin?: string }): { cmd: string; args: Record<string, unknown> } | null {
  if (!/^python3 "[^"]+" --stdin$/.test(request.command) || request.stdin === undefined) return null;
  const newline = request.stdin.indexOf("\n");
  if (newline < 0) return null;
  const parsed: unknown = JSON.parse(request.stdin.slice(0, newline));
  if (typeof parsed !== "object" || parsed === null) return null;
  const cmd = Reflect.get(parsed, "cmd");
  const args = Reflect.get(parsed, "args");
  if (typeof cmd !== "string" || typeof args !== "object" || args === null) return null;
  return { cmd, args: args as Record<string, unknown> };
}

export function relocateSystemDirs(text: string, sysroot: string): string {
  return text.replace(/(^|[\s"'(=:\[])\/(opt\/homebrew|usr\/local)\//g, (_match, lead: string, dir: string) => `${lead}${sysroot}/${dir}/`);
}

export async function makeTestRig(extraEnv: Record<string, string> = {}): Promise<TestRig> {
  // 助手按真实路径记目录：临时目录本身经软链（macOS 的 /tmp → /private/tmp）时，比路径的测试要拿真实路径比
  const root = await realpath(await mkdtemp(join(tmpdir(), "orbita-turns-test-")));
  const home = join(root, "home");
  const fakeBin = join(root, "bin");
  const sysroot = join(root, "sysroot");
  await mkdir(home, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await mkdir(sysroot, { recursive: true });
  let calls = 0;
  const env = { PATH: `${fakeBin}:/usr/bin:/bin:/opt/homebrew/bin`, HOME: home, ...extraEnv };
  const relocate = (request: SshExecRequest): SshExecRequest => ({
    ...request,
    command: relocateSystemDirs(request.command, sysroot),
    ...(request.stdin !== undefined && request.command.includes("cat > ") ? { stdin: relocateSystemDirs(request.stdin, sysroot) } : {}),
  });
  const stream: SshDuplexer = (request) => {
    assertNoRequestOnCommandLine(request.command);
    return spawnLineStream("sh", ["-c", `${relocateSystemDirs(request.command, sysroot)}; exit $?`], { env }, request);
  };
  const exec = (original: SshExecRequest): Promise<SshExecResult> => {
    calls += 1;
    assertNoRequestOnCommandLine(original.command);
    const request = relocate(original);
    return new Promise((resolve, reject) => {
      // 一组进程：超时掐断时连 sh 起的助手一起掐（同 ssh 断开），不然助手攥着输出的管道，这一问永远等不到 close
      const group = process.platform !== "win32";
      const child = spawn("sh", ["-c", request.command], { env, detached: group });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const watchdog = setTimeout(() => {
        timedOut = true;
        if (group && child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            // 那一组已经没了：照下面只掐 sh
          }
        }
        child.kill("SIGKILL");
      }, request.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", (error) => {
        clearTimeout(watchdog);
        resolve({ code: null, stdout, stderr, timedOut, spawnError: error.message });
      });
      child.on("close", (code) => {
        clearTimeout(watchdog);
        resolve({ code, stdout, stderr, timedOut, spawnError: null });
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(request.stdin ?? "");
    });
  };
  return {
    home,
    root,
    fakeBin,
    sysroot,
    exec,
    stream,
    calls: () => calls,
    // 收尾可能撞上还在写的子进程（刚超时被杀的助手）：rm 遇 ENOTEMPTY / EBUSY 重试几次
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

/**
 * 假 claude：记下 argv / CLAUDE_CONFIG_DIR / cwd / stdin 的提示词，吐两行 stream-json，
 * 睡 FAKE_CLAUDE_SLEEP 秒（给 stop 一个靶子），再吐 result 行收尾。
 */
export async function installFakeClaude(rig: TestRig, recordPath: string): Promise<string> {
  const claudePath = join(rig.fakeBin, "claude");
  await writeFile(
    claudePath,
    [
      "#!/bin/sh",
      "{",
      '  printf "argv:"',
      '  printf " %s" "$@"',
      '  printf "\\nCLAUDE_CONFIG_DIR=%s\\nPWD=%s\\n" "$CLAUDE_CONFIG_DIR" "$(pwd)"',
      // 同一份 argv 一个参数一个 tab，参数里带空格（临时目录带空格时）也分得开
      '  printf "argtab:"',
      '  printf "%s\\t" "$@"',
      '  printf "\\n"',
      `} > "${recordPath}"`,
      `cat > "${recordPath}.stdin"`,
      'echo \'{"type":"system","subtype":"init"}\'',
      'echo \'{"type":"assistant","message":{"content":[{"type":"text","text":"假回复"}]}}\'',
      'sleep "${FAKE_CLAUDE_SLEEP:-3}"',
      'echo \'{"type":"result","subtype":"success"}\'',
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(claudePath, 0o755);
  return claudePath;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 测试里问「这个文件在不在」只问这里：lstat 说没有（ENOENT / ENOTDIR）才算不在；读不了、没权限、别的错都不是
 * 「不在」，直接抛出来——拿一个说不准的答案当「已经没了」，等待就会在东西还在的时候放行
 */
export async function pathThere(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * 等一回合结束：先有它起过的凭据（.started，助手不删），再等 pid 文件不在。
 * 只等「pid 不在」会在回合还没写出 pid 时当场放行——那时它还没开始，不是已经结束
 */
export async function waitTurnEnded(home: string, sessionId: string, turnId: string, timeoutMs: number, what: string): Promise<void> {
  const runs = join(home, ".orbita-shared", "runs", sessionId);
  await waitFor(async () => (await pathThere(join(runs, `${turnId}.started`))) && !(await pathThere(join(runs, `${turnId}.pid`))), timeoutMs, what);
}

/**
 * 扮演那台电脑上别的进程正拿着账本锁：包装进程记 start 时卡在那里，报到（.started）一定晚于起回合的那一等，不靠机器忙不忙。
 * release 放开并等那个进程退出；放不开就按它的 pid 杀掉
 */
export async function holdLedgerLock(home: string): Promise<{ release: () => Promise<void> }> {
  const shared = join(home, ".orbita-shared");
  await mkdir(shared, { recursive: true, mode: 0o700 });
  const script = ["import fcntl, sys", "handle = open(sys.argv[1], 'a')", "fcntl.flock(handle.fileno(), fcntl.LOCK_EX)", "print('held', flush=True)", "sys.stdin.read()"].join("\n");
  const child = spawn("python3", ["-c", script, join(shared, "ledger.jsonl")], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`the ledger lock holder exited (${String(code)})`)));
  });
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      child.stdin.end();
      const late = setTimeout(() => {
        if (child.pid !== undefined && child.exitCode === null) process.kill(child.pid, "SIGKILL");
      }, 5_000);
      await exited;
      clearTimeout(late);
    },
  };
}

/** 等真的助手（本地 shell 扮 ssh）把一件事做完：只够空闲机器的预算在一台忙着的机器上就是红的，等这类事一律用它 */
export const HELPER_WAIT_MS = 30_000;

export async function waitFor(condition: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(60);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/**
 * 会吐逐字增量的假 claude（python3）：按 `$HOME/fake-plan.json` 的步骤走，步骤是
 * `{"out": <对象>}`（写一行到 stdout，即回合的 ndjson）、`{"session": <对象>}`（往会话文件追加一行，
 * 扮演 Claude Code 落盘；自动补 cwd 与 sessionId）、`{"sleep": 秒}`、`{"stderr": <一行文字>}`（写一行原话到 stderr，
 * 扮演 claude 没走到 stream-json 就报错）、`{"exit": 退出码}`。会话 id 取自 argv 的
 * --session-id / --resume，会话文件写在 $HOME/.claude/projects/-proj/<id>.jsonl。
 * 同时把 argv 记到 recordPath（断言 --include-partial-messages 用）。
 */
export async function installStreamingFakeClaude(rig: TestRig, recordPath: string): Promise<string> {
  const claudePath = join(rig.fakeBin, "claude");
  await writeFile(
    claudePath,
    [
      "#!/usr/bin/env python3",
      "import json, os, sys, time",
      `open(${JSON.stringify(recordPath)}, "w").write("argv: " + " ".join(sys.argv[1:]) + "\\n")`,
      "sys.stdin.read()",
      "argv = sys.argv[1:]",
      "sid = None",
      "for flag in ('--session-id', '--resume'):",
      "    if flag in argv:",
      "        sid = argv[argv.index(flag) + 1]",
      "home = os.environ['HOME']",
      "sdir = os.path.join(home, '.claude', 'projects', '-proj')",
      "os.makedirs(sdir, exist_ok=True)",
      "spath = os.path.join(sdir, sid + '.jsonl')",
      "plan = json.load(open(os.path.join(home, 'fake-plan.json')))",
      "for step in plan:",
      "    if 'sleep' in step:",
      "        time.sleep(step['sleep'])",
      "    elif 'out' in step:",
      "        sys.stdout.write(json.dumps(step['out']) + '\\n')",
      "        sys.stdout.flush()",
      "    elif 'stderr' in step:",
      "        sys.stderr.write(step['stderr'] + '\\n')",
      "        sys.stderr.flush()",
      "    elif 'exit' in step:",
      "        sys.exit(step['exit'])",
      "    elif 'session' in step:",
      "        row = dict(step['session'])",
      "        row.setdefault('cwd', os.path.realpath(os.getcwd()))",
      "        row.setdefault('sessionId', sid)",
      "        with open(spath, 'a') as handle:",
      "            handle.write(json.dumps(row) + '\\n')",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(claudePath, 0o755);
  return claudePath;
}

export function testPersonId(seed: string): string {
  return seed.repeat(32).slice(0, 32);
}

/** 写路径（起回合、登记工作区）要求名册里有这个 id */
export async function nameOnRig(rig: TestRig, identityId: string, name: string): Promise<void> {
  const helperPath = await ensureHelper(rig.exec, "local");
  await callHelper(rig.exec, "local", helperPath, { cmd: "name-set", args: { identityId, name } });
}

/**
 * 只有开会话的人能续、能停（助手的 require_owner）：测试里直接摆出来的会话文件（像命令行开的）
 * 先记上主人，才能以「续」的方式接着聊
 */
export async function ownSessionOnRig(rig: TestRig, sessionId: string, identityId: string): Promise<void> {
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true, mode: 0o700 });
  const line = JSON.stringify({ t: 1, sessionId, turnId: "000000000000", kind: "start", by: { id: identityId }, cwd: "", title: "" });
  await writeFile(join(shared, "ledger.jsonl"), `${line}\n`, { flag: "a", mode: 0o600 });
}

/**
 * 云端副本的读者（shared/cloud-mirror.ts 文件头「读一条副本的完整步骤」的可执行版本）：
 * meta → 打开那一代的日志（ENOENT 回去重读 meta，至多 5 次）→ 从句柄读恰好 meta.bytes 字节。
 * null = 副本不在。between 在「读完 meta」与「打开日志之后、读之前」各调一次，测试拿它把写方插进这两个缝里
 */
export async function readMirrorCopy(
  sessionsDir: string,
  id: string,
  between?: (point: "meta-read" | "log-open") => Promise<void>,
): Promise<{ text: string; generation: number } | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let raw: string;
    try {
      raw = await readFile(join(sessionsDir, `${id}.meta.json`), "utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const meta = parseMirrorSessionMeta(JSON.parse(raw));
    if (meta === null) throw new Error(`malformed meta for ${id}`);
    await between?.("meta-read");
    let handle: FileHandle;
    try {
      handle = await open(join(sessionsDir, `${id}.g${String(meta.generation)}.jsonl`), "r");
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
    try {
      await between?.("log-open");
      const buffer = Buffer.alloc(meta.bytes);
      let filled = 0;
      while (filled < meta.bytes) {
        const { bytesRead } = await handle.read(buffer, filled, meta.bytes - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled < meta.bytes) continue;
      return { text: buffer.toString("utf8"), generation: meta.generation };
    } finally {
      await handle.close();
    }
  }
  throw new Error(`mirror copy of ${id} kept changing under the reader`);
}
