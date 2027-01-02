/**
 * 测试按这台机器真能做什么来跳过，而不是按平台猜：建不了软链、没有某个命令时给 `{ skip }` 一个原因。
 * 只给测试用（文件名里的 `.test-util`），不进任何打包入口。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

function codeOf(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "unknown";
}

function probeSymlinks(): string | false {
  const dir = mkdtempSync(join(tmpdir(), "orbita-link-probe-"));
  try {
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), join(dir, "link"), "file");
    return false;
  } catch (error) {
    return `这台机器建不了软链（${codeOf(error)}；Windows 没开开发者模式时就是 EPERM）`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 建不了文件 / 目录软链时的跳过原因；目录链接改用 junction 的测试不需要它 */
export const NO_SYMLINKS: string | false = probeSymlinks();

function probeNonUtf8Names(): string | false {
  const dir = mkdtempSync(join(tmpdir(), "orbita-name-probe-"));
  try {
    writeFileSync(Buffer.concat([Buffer.from(join(dir, "bad-")), Buffer.from([0xff, 0xfe])]), "");
    return false;
  } catch (error) {
    return `临时目录所在的卷不收不是 UTF-8 的文件名（${codeOf(error)}；APFS 就是 EILSEQ）`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 临时目录所在的卷建不出名字不是 UTF-8 的文件时的跳过原因 */
export const NO_NON_UTF8_NAMES: string | false = probeNonUtf8Names();

function probePermissionBits(): string | false {
  const dir = mkdtempSync(join(tmpdir(), "orbita-mode-probe-"));
  try {
    const file = join(dir, "f");
    writeFileSync(file, "", { mode: 0o600 });
    return (statSync(file).mode & 0o777) === 0o600 ? false : "这台机器上文件没有 POSIX 权限位（Windows 上 stat 一律报 0666）";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 文件的权限位不起作用（读回来不是写下的 0600）时的原因：这种机器上不比权限位 */
export const NO_PERMISSION_BITS: string | false = probePermissionBits();

/** 这台机器上找不到 name 这个命令时的跳过原因 */
export function missingTool(name: string): string | false {
  const probe = spawnSync(name, ["--version"], { stdio: "ignore", timeout: 10_000 });
  return probe.error === undefined ? false : `这台机器上没有 ${name}`;
}

let pythonSays: string | false | undefined;

/**
 * 这台的 python3 不认为自己在 Linux 上时的跳过原因：助手只在 Linux 上做的事（常驻转发这类）在别处它会照实回 not-linux，
 * 那几条测的是 Linux 上的样子
 */
export function pythonNotLinux(): string | false {
  if (pythonSays !== undefined) return pythonSays;
  const probe = spawnSync("python3", ["-I", "-c", "import platform, sys; print(platform.system().lower(), sys.platform)"], { encoding: "utf8", timeout: 20_000, env: childEnv() });
  const said = probe.status === 0 ? probe.stdout.trim() : "";
  pythonSays = said.startsWith("linux ") ? false : said === "" ? "这台机器上没有能跑的 python3" : `这台的 python3 说自己在 ${said} 上，助手只在 Linux 上做这件事`;
  return pythonSays;
}

let home: string | null = null;

/** 测试起的子进程用的家目录：这个测试进程里一份临时空目录，进程退出时删掉 */
export function testHome(): string {
  if (home !== null) return home;
  const made = mkdtempSync(join(tmpdir(), "orbita-test-home-"));
  process.on("exit", () => rmSync(made, { recursive: true, force: true }));
  home = made;
  return made;
}

/** 让 shell、git、python 去读家目录之外某个真文件的那几个变量：子进程一概不带 */
const POINTS_AT_REAL_FILES = ["BASH_ENV", "ENV", "ZDOTDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "GIT_CONFIG_GLOBAL", "PYTHONSTARTUP", "PYTHONUSERBASE"];

/**
 * 子进程据以找家目录的那几个变量，全指到 home。Windows 上 Node 的 os.homedir() 先读 USERPROFILE，
 * Python 的 expanduser 读 USERPROFILE、再读 HOMEDRIVE + HOMEPATH，只换 HOME 等于没换
 */
export function homeVariables(home: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== "win32") return { HOME: home };
  const root = win32.parse(home).root;
  const drive = root.replace(/[\\/]+$/, "");
  return { HOME: home, USERPROFILE: home, HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) };
}

/**
 * 测试起子进程时给的环境：照这个进程的，家目录换成 testHome()（不是跑测试的人自己的家），
 * 再去掉会指到真文件的那几个变量；extra 最后盖上去
 */
export function childEnv(extra: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const home = homeVariables(testHome(), platform);
  const replaced = Object.keys(home);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || POINTS_AT_REAL_FILES.includes(key)) continue;
    if (platform === "win32" && replaced.includes(key.toUpperCase())) continue;
    env[key] = value;
  }
  return { ...env, ...home, ...extra };
}

/**
 * sh 在它的 PATH 上找到的 name，并且这个进程照这个路径真能用；sh 起不来、找不到、是内建的、
 * 路径这个进程用不了（Windows 上 Git 的 sh 报的 /usr/bin/…）都是 null。从不抛
 */
export function toolPath(name: string): string | null {
  const probe = spawnSync("sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8", timeout: 10_000, env: childEnv() });
  const found = probe.status === 0 && typeof probe.stdout === "string" ? probe.stdout.trim() : "";
  return found !== "" && isAbsolute(found) && existsSync(found) ? found : null;
}

let posixSays: string | false | undefined;

/** 测试要真跑 sh / bash（或写 #!/bin/sh 的替身）时的跳过原因：这台没有这个进程照路径起得来的 sh 与 bash */
export function noPosixShell(): string | false {
  if (posixSays !== undefined) return posixSays;
  const sh = toolPath("sh");
  const ran = sh === null || toolPath("bash") === null ? null : spawnSync(sh, ["-c", "exit 7"], { timeout: 10_000, env: childEnv() });
  posixSays = ran?.status === 7 ? false : "这台机器上没有这个进程起得来的 sh 与 bash（Windows 上就是：没有，或 Git 的 sh 报的路径这个进程用不了）";
  return posixSays;
}
