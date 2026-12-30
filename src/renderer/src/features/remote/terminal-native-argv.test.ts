/**
 * 每一条交给终端的 ssh 命令，经 PowerShell 5.1、PowerShell 7（Legacy、Standard、Windows 三种传参）与 cmd，
 * ssh.exe 拿到的参数和 POSIX 上一字不差。PowerShell 与 C 运行库的做法是注入的模型（native-argv.test-util.ts），
 * POSIX 的参照另有一条对着真的 sh 核对。
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { childEnv, noPosixShell } from "../../../../shared/test-env.test-util.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { argvThrough, crtArgv, OutsideModel, POWERSHELL_MODES, powershellArgs, powershellCommandLine, posixArgs, type TypedShell } from "./native-argv.test-util.ts";
import { everyCommand, OWN_KEY, type RemotePaths } from "./terminal-builders.test-util.ts";
import { setTerminalOwnKey, sshSessionCommand } from "./terminal-command.ts";

const LANGS = [
  ["en", en],
  ["zh", zh],
] as const;

/** 那边报回来的路径里有双引号、反斜杠、空格；或者弯的单引号：都是合法的 POSIX 路径 */
const QUOTED: RemotePaths = { path: `/opt/a "b"/c\\d/it's/claude`, configDir: `/srv/x"y\\/.claude`, home: `/home/a b"\\` };
const CURLY: RemotePaths = { path: "/opt/it’s ‘q’/claude", configDir: "/srv/‚x‛/.claude", home: "/home/it’s" };
const HOSTILE = [
  ["那边的路径带双引号与反斜杠", QUOTED],
  ["那边的路径带弯单引号", CURLY],
] as const;
/** 本机钥匙的路径（开发版）：Windows 上是反斜杠的；带空格、带弯引号 */
const KEY_PATHS = [null, OWN_KEY, "C:\\Users\\someone\\AppData\\Roaming\\Orbita Dev\\remote\\own-ssh-key\\id_ed25519", "C:\\Users\\it’s me\\key"];
const SHELLS_THROUGH: readonly TypedShell[] = [...POWERSHELL_MODES, "cmd"];

function withKey<T>(path: string | null, run: () => T): T {
  setTerminalOwnKey(path);
  try {
    return run();
  } finally {
    setTerminalOwnKey(null);
  }
}

describe("模型自己：照规则说出已知的样子", () => {
  it("5.1 与 7 Legacy：带空格的参数包上双引号、里面的双引号原样，C 运行库在那里断开（审查在 5.1 上看到的那种）", () => {
    for (const mode of ["5.1", "7-legacy"] as const) deepStrictEqual(crtArgv(powershellCommandLine(["-t", "h", 'echo "a b"'], mode)), ["-t", "h", "echo a", "b"], mode);
    deepStrictEqual(crtArgv(powershellCommandLine(["-t", "h", 'echo "a b"'], "7-standard")), ["-t", "h", 'echo "a b"']);
    deepStrictEqual(crtArgv(powershellCommandLine(["-t", "h", 'echo "a b"'], "7-windows")), ["-t", "h", 'echo "a b"']);
  });

  it("末尾的反斜杠：5.1 包上引号后把收尾的引号吃掉；7 Legacy 与 Standard 重一遍", () => {
    deepStrictEqual(crtArgv(powershellCommandLine(["C:\\a b\\", "x"], "5.1")), ['C:\\a b" x']);
    deepStrictEqual(crtArgv(powershellCommandLine(["C:\\a b\\", "x"], "7-legacy")), ["C:\\a b\\", "x"]);
    deepStrictEqual(crtArgv(powershellCommandLine(["C:\\a b\\", "x"], "7-standard")), ["C:\\a b\\", "x"]);
  });

  it("空串：Legacy 不交，Standard 交一个空的", () => {
    deepStrictEqual(crtArgv(powershellCommandLine(["a", "", "b"], "5.1")), ["a", "b"]);
    deepStrictEqual(crtArgv(powershellCommandLine(["a", "", "b"], "7-standard")), ["a", "", "b"]);
  });

  it("PowerShell 读：弯单引号也收尾、两个连着是一个字；括号里 + 连的是一个参数；不带引号的 --、带逗号的词不认", () => {
    deepStrictEqual(powershellArgs("ssh 'it’’s' 'x'''"), ["it’s", "x'"]);
    throws(() => powershellArgs("ssh 'a’b'"), OutsideModel);
    deepStrictEqual(powershellArgs("ssh -t ('ab' +\n'c d')"), ["-t", "abc d"]);
    deepStrictEqual(powershellArgs("ssh -t '--' 'a b'"), ["-t", "--", "a b"]);
    throws(() => powershellArgs("ssh -- h"), OutsideModel);
    throws(() => powershellArgs("ssh a,b"), OutsideModel);
  });

  it("POSIX 的参照与真的 sh 读出来的一样", { skip: noPosixShell() }, () => {
    for (const [, m] of LANGS) {
      for (const paths of [undefined, QUOTED, CURLY]) {
        for (const built of everyCommand("posix", m, paths)) {
          if (!built.ssh || built.text === null) continue;
          const run = spawnSync("sh", ["-c", `set -- ${built.text.slice(4)}; printf '%s\\0' "$@"`], { encoding: "utf8", env: childEnv() });
          strictEqual(run.status, 0, run.stderr);
          deepStrictEqual(posixArgs(built.text), run.stdout.split("\0").slice(0, -1), built.site);
        }
      }
    }
  });
});

describe("PowerShell 5.1 / 7（三种传参）与 cmd：ssh 拿到的参数与 POSIX 一字不差", () => {
  for (const [lang, m] of LANGS) {
    for (const [label, paths] of [["最长的输入", undefined] as const, ...HOSTILE]) {
      it(`${lang} · ${label}`, () => {
        const bad: string[] = [];
        for (const key of KEY_PATHS) {
          withKey(key, () => {
            const posix = everyCommand("posix", m, paths);
            const powershell = everyCommand("powershell", m, paths);
            const cmd = everyCommand("cmd", m, paths);
            posix.forEach((built, index) => {
              if (!built.ssh) return;
              const want = built.text === null ? null : posixArgs(built.text);
              for (const shell of SHELLS_THROUGH) {
                const text = (shell === "cmd" ? cmd : powershell)[index]?.text ?? null;
                if (text === null) {
                  if (shell !== "cmd" && want !== null) bad.push(`${built.site} · ${shell} · 钥匙 ${String(key)}：POSIX 有命令，PowerShell 没有`);
                  continue;
                }
                if (want === null) {
                  bad.push(`${built.site} · ${shell} · 钥匙 ${String(key)}：PowerShell / cmd 有命令，POSIX 没有`);
                  continue;
                }
                try {
                  const got = argvThrough(text, shell);
                  if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${built.site} · ${shell} · 钥匙 ${String(key)}：${String(got.length)} 个参数，应为 ${String(want.length)}`);
                } catch (error) {
                  if (!(error instanceof OutsideModel)) throw error;
                  bad.push(`${built.site} · ${shell} · 钥匙 ${String(key)}：模型说不准（${error.message}）`);
                }
              }
            });
          });
        }
        deepStrictEqual(bad, []);
      });
    }
  }
});

/**
 * ssh 的参数只用这些字。每个参数在 PowerShell 里不是不带引号的词（P1）就是单引号串，单引号串里只有 ' ‘ ’ ‚ ‛ 有意思（重一遍）；
 * 拼成命令行、C 运行库拆开时只有空白、双引号、紧挨在双引号前与末尾的反斜杠有意思：没有双引号，反斜杠就只在不是末尾时出现
 * （那边的 printf '%s\n'），空白靠整个包上的那对双引号。汉字与「。」是中文的提示语
 */
const SAFE_ARG = /^[A-Za-z0-9 #$%&'()*+,\-./:;=>?@[\\\]^_{|}~\p{Script=Han}\u3002\u2018-\u201b]+$/u;

describe("守门：每一个交给终端的 ssh 命令，参数都在安全的字里", () => {
  for (const [lang, m] of LANGS) {
    for (const [label, paths] of [["最长的输入", undefined] as const, ...HOSTILE]) {
      it(`${lang} · ${label}`, () => {
        for (const built of everyCommand("posix", m, paths)) {
          if (!built.ssh || built.text === null) continue;
          for (const arg of posixArgs(built.text)) ok(SAFE_ARG.test(arg) && !arg.endsWith("\\"), `${built.site}：${arg.slice(0, 80)}`);
        }
      });
    }
  }

  it("本机钥匙的路径带双引号、以反斜杠结尾：不出命令", () => {
    for (const key of ['C:\\a "b"\\key', "C:\\keys\\", "/a/b\\"]) {
      withKey(key, () => {
        for (const shell of ["posix", "powershell", "cmd"] as const) strictEqual(sshSessionCommand("dev@192.0.2.10", shell), null, `${key} · ${shell}`);
      });
    }
  });
});
