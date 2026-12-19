import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parsePublicKey, type PublicKeyParse } from "../../../../shared/remote-setup.ts";
import {
  authorizeKeyCommand,
  clientShellOf,
  createAccountCommand,
  isAccountName,
  isServerHost,
  KEYGEN_COMMAND,
  passwordInstallCommand,
  sshTargetFor,
  switchAccountCommand,
} from "./setup-guide.ts";

type ValidPublicKey = Extract<PublicKeyParse, { ok: true }>;

function field(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** 现生成的 ed25519 公钥一行 */
function edLine(comment = ""): string {
  const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const body = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(der.subarray(der.length - 32))]).toString("base64");
  return comment === "" ? `ssh-ed25519 ${body}` : `ssh-ed25519 ${body} ${comment}`;
}

function valid(text: string): ValidPublicKey {
  const parsed = parsePublicKey(text);
  if (!parsed.ok) throw new Error(`not a key: ${parsed.problem}`);
  return parsed;
}

/** PowerShell 单引号串的字面值：去掉外层单引号，两个单引号还原成一个（PowerShell 的规则；单引号里别的字符都不特殊） */
function powershellSingleQuoted(literal: string): string {
  ok(literal.startsWith("'") && literal.endsWith("'"), literal);
  const inner = literal.slice(1, -1);
  // 里面落单的单引号会提前闭合字符串
  ok(!inner.replaceAll("''", "").includes("'"), inner);
  return inner.replaceAll("''", "'");
}

describe("搭建引导的命令：平台", () => {
  it("win32 用 PowerShell，其余（darwin、linux、未知）用 POSIX shell", () => {
    deepStrictEqual(["win32", "darwin", "linux", ""].map(clientShellOf), ["powershell", "posix", "posix", "posix"]);
  });
});

describe("搭建引导的命令：服务器上（POSIX，管理员）", () => {
  it("建账号、切换账号；账号名不合法不出命令", () => {
    strictEqual(createAccountCommand("team"), "sudo useradd --create-home --shell /bin/bash team");
    strictEqual(switchAccountCommand("team"), "sudo -iu team");
    for (const bad of ["", "Team", "-team", "team;id", "te am", "$(id)", "team'", "a".repeat(33), "root\n"]) {
      strictEqual(isAccountName(bad), false, bad);
      strictEqual(createAccountCommand(bad), null, bad);
      strictEqual(switchAccountCommand(bad), null, bad);
    }
  });

  it("发给队友的 SSH 目标：账号@地址；地址不能带用户、空白与元字符（同 isSshTarget）", () => {
    strictEqual(sshTargetFor("team", "labbox"), "team@labbox");
    strictEqual(sshTargetFor("team", "100.64.0.7"), "team@100.64.0.7");
    for (const bad of ["", "x@labbox", "lab box", "labbox;id", "-oProxyCommand=x", "$(id)"]) {
      strictEqual(isServerHost(bad), false, bad);
      strictEqual(sshTargetFor("team", bad), null, bad);
    }
    strictEqual(sshTargetFor("Bad", "labbox"), null);
  });

  it("拼进命令的目标只许 ASCII 字母数字与 . _ : % -：IPv4、带 zone id 的 IPv6、ssh 别名照过", () => {
    for (const good of ["labbox", "lab-box.example", "100.64.0.7", "fe80::1%eth0", "gpu_box"]) {
      strictEqual(sshTargetFor("team", good), `team@${good}`, good);
    }
  });

  it("弯引号（两种）、逗号、! ^ = /、非 ASCII、不间断空格：isSshTarget 放得过，但不进可复制的命令", () => {
    const line = edLine("me@laptop");
    for (const host of ["lab\u2019box", "lab\u2018box", "lab,box", "lab!box", "lab^box", "lab=box", "lab/box", "實驗室", "labbox\u00e9", "lab\u00a0box"]) {
      strictEqual(isServerHost(host), false, host);
      strictEqual(sshTargetFor("team", host), null, host);
      for (const shell of ["posix", "powershell"] as const) {
        strictEqual(passwordInstallCommand(shell, `alice@${host}`, "id_ed25519.pub", line), null, `${shell} ${host}`);
        strictEqual(passwordInstallCommand(shell, host, "id_ed25519.pub", line), null, `${shell} ${host}`);
      }
    }
    // 用户部分同样收窄
    for (const user of ["al\u2019ice", "a,b", "a!b", "a=b", "\u00e9"]) {
      strictEqual(passwordInstallCommand("powershell", `${user}@labbox`, "id_ed25519.pub", line), null, user);
    }
  });

  it("加公钥的命令：建 ~/.ssh 与 authorized_keys、按「类型 本体」查重、补换行；不含双引号与 $", () => {
    const line = edLine("alex@laptop");
    const [type, body] = line.split(" ");
    const command = authorizeKeyCommand(valid(line));
    strictEqual(
      command,
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && " +
        `{ grep -v '^[[:space:]]*#' ~/.ssh/authorized_keys | grep -qF -- '${type} ${body}' || { if tail -c1 ~/.ssh/authorized_keys | grep -q .; then echo >> ~/.ssh/authorized_keys; fi; ` +
        `printf '%s\\n' '${line}' >> ~/.ssh/authorized_keys; }; }`,
    );
    ok(!command.includes('"') && !command.includes("$") && !command.includes("`"));
  });

  it("恶意注释贴进来：注释整段丢掉，命令里只有密钥本身", () => {
    const clean = edLine();
    for (const comment of ["x'; rm -rf ~; echo '", "$(reboot)", "`id`", "a;b", "a && b", "a|b", "‘q’"]) {
      const command = authorizeKeyCommand(valid(`${clean} ${comment}`));
      ok(!command.includes(comment), comment);
      ok(command.includes(`'${clean}'`), comment);
    }
  });

  // 真的跑一遍（本机 sh、假 HOME，不连任何服务器）：建目录与权限、跑两遍不重复、末尾没换行的旧文件不被弄坏
  it("在假 HOME 里跑：权限 700 / 600、跑两遍只有一行、旧文件末尾缺换行时补上", { skip: process.platform === "win32" }, () => {
    const home = mkdtempSync(join(tmpdir(), "orbita-authkeys-test-"));
    try {
      const first = edLine("first@box");
      const second = edLine("second@box");
      const run = (line: string): void => {
        execFileSync("sh", ["-c", authorizeKeyCommand(valid(line))], { env: { PATH: process.env["PATH"] ?? "", HOME: home } });
      };
      run(first);
      strictEqual(statSync(join(home, ".ssh")).mode & 0o777, 0o700);
      strictEqual(statSync(join(home, ".ssh", "authorized_keys")).mode & 0o777, 0o600);
      run(first);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${first}\n`);
      // 同一把钥、换了注释：按本体查重，不再加
      run(first.replace("first@box", "renamed"));
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${first}\n`);
      // 别人手改过、末尾没换行
      writeFileSync(join(home, ".ssh", "authorized_keys"), first);
      run(second);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${first}\n${second}\n`);
      // 被注释掉的（服务器主人收回过）不算已有：重新加要真加上
      const third = edLine("pat@laptop");
      writeFileSync(join(home, ".ssh", "authorized_keys"), `# ${third}\n  # ${third}\n`);
      run(third);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `# ${third}\n  # ${third}\n${third}\n`);
      // 前面带选项的同一把钥算已有，不动
      writeFileSync(join(home, ".ssh", "authorized_keys"), `no-pty ${third}\n`);
      run(third);
      strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `no-pty ${third}\n`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("搭建引导的命令：这台电脑上", () => {
  const line = edLine("me@laptop");

  it("生成密钥：终端与 PowerShell 同一条", () => {
    strictEqual(KEYGEN_COMMAND, "ssh-keygen -t ed25519");
  });

  it("macOS / Linux：已能用密码登录时用 ssh-copy-id，指明哪一把", () => {
    strictEqual(passwordInstallCommand("posix", "team@labbox", "id_ed25519.pub", line), "ssh-copy-id -i ~/.ssh/id_ed25519.pub team@labbox");
  });

  it("Windows：绝不出 ssh-copy-id；ssh 登录一次跑同一条服务器命令，整串在 PowerShell 单引号里、没有双引号", () => {
    const command = passwordInstallCommand("powershell", "team@labbox", "id_ed25519.pub", line);
    ok(command !== null);
    ok(!command.includes("ssh-copy-id"));
    ok(!command.includes('"'));
    ok(command.startsWith("ssh team@labbox '"));
    strictEqual(powershellSingleQuoted(command.slice("ssh team@labbox ".length)), authorizeKeyCommand(valid(line)));
  });

  it("目标、文件名、公钥任一不合法：不出命令", () => {
    for (const shell of ["posix", "powershell"] as const) {
      strictEqual(passwordInstallCommand(shell, "team@labbox;id", "id_ed25519.pub", line), null);
      strictEqual(passwordInstallCommand(shell, "-oProxyCommand=x", "id_ed25519.pub", line), null);
      strictEqual(passwordInstallCommand(shell, "team@labbox", "../../etc/passwd", line), null);
      strictEqual(passwordInstallCommand(shell, "team@labbox", "id_ed25519", line), null);
      strictEqual(passwordInstallCommand(shell, "team@labbox", "id_ed25519.pub", `${line}\nrm -rf ~`), null);
      strictEqual(passwordInstallCommand(shell, "team@labbox", "id_ed25519.pub", "-----BEGIN OPENSSH PRIVATE KEY-----"), null);
    }
  });
});
