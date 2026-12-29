import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PASSWORD_OFF_FILE, relaySshdSnippet } from "./route-guide.ts";
import { childEnv } from "../../../../shared/test-env.test-util.ts";

/**
 * 只让 sshd 读配置（sshd -T -f 临时文件 -C 假想的连接），不起服务、不连任何地方、不碰 /etc/ssh。
 * 这台没有 sshd 就跳过
 */
const SSHD = ["/usr/sbin/sshd", "/usr/bin/sshd", "/sbin/sshd"].find((path) => existsSync(path)) ?? null;
const KEYGEN = ["/usr/bin/ssh-keygen", "/bin/ssh-keygen"].find((path) => existsSync(path)) ?? null;
const skip = SSHD === null || KEYGEN === null ? "no sshd / ssh-keygen on this machine" : false;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** dropIns 放进 Include 的目录；main 是 Include 之后的那几行（Subsystem 在 Match 里不许出现，能看出 Match 有没有在文件末尾结束） */
function bench(dropIns: Record<string, string>, main: string[], include = true): string {
  const root = mkdtempSync(join(tmpdir(), "orbita-sshd-"));
  roots.push(root);
  mkdirSync(join(root, "sshd_config.d"));
  for (const [name, text] of Object.entries(dropIns)) writeFileSync(join(root, "sshd_config.d", name), text);
  spawnSync(KEYGEN ?? "", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, "hostkey")], { env: childEnv() });
  // 临时目录可能带空格：sshd_config 里的路径加双引号
  const head = include ? [`Include "${join(root, "sshd_config.d")}/*.conf"`] : [];
  writeFileSync(join(root, "sshd_config"), [...head, `HostKey "${join(root, "hostkey")}"`, ...main, ""].join("\n"));
  return join(root, "sshd_config");
}

/** 这几条测试看的键，OpenSSH 10.4 起 sshd -T 打出来的写法 */
const MIXED = ["PasswordAuthentication", "KbdInteractiveAuthentication", "AllowTcpForwarding", "GatewayPorts", "PermitTTY", "X11Forwarding", "AllowAgentForwarding", "ForceCommand", "Subsystem"];

/** 这台 sshd 打的是哪种都换成另一种：两种写法各读一遍 */
function otherCase(dump: string): string {
  const mixed = new Map(MIXED.map((key) => [key.toLowerCase(), key]));
  return dump
    .split("\n")
    .map((line) => {
      const at = line.indexOf(" ");
      if (at <= 0) return line;
      const key = line.slice(0, at);
      const other = key === key.toLowerCase() ? (mixed.get(key) ?? key) : key.toLowerCase();
      return `${other}${line.slice(at)}`;
    })
    .join("\n");
}

function parse(dump: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of dump.split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0) out[line.slice(0, at).toLowerCase()] = line.slice(at + 1);
  }
  return out;
}

/** 键按小写读：OpenSSH 10.4 之前全小写，之后是 GatewayPorts 这样；这台打的与换过的另一种读出来必须一样 */
function effective(config: string, spec: string): Record<string, string> {
  const run = spawnSync(SSHD ?? "", ["-T", "-f", config, "-C", spec], { encoding: "utf8", env: childEnv() });
  strictEqual(run.status, 0, run.stderr);
  const other = otherCase(run.stdout);
  notStrictEqual(other, run.stdout);
  const out = parse(run.stdout);
  deepStrictEqual(parse(other), out);
  return out;
}

function passwords(config: string, addr: string): string {
  const seen = effective(config, `addr=${addr},user=dev,host=client,laddr=127.0.0.1,lport=22`);
  return `${seen["passwordauthentication"] ?? "?"}/${seen["kbdinteractiveauthentication"] ?? "?"}`;
}

describe("sshd 真读一遍：关密码那份文件只管本机来的连接", { skip }, () => {
  it("本机来的（经中转站进来的）不收密码；局域网、Tailscale、外网地址照服务器原来的", () => {
    const config = bench({ "00-orbita-no-password.conf": PASSWORD_OFF_FILE }, ["PasswordAuthentication yes", "KbdInteractiveAuthentication yes", "Subsystem sftp internal-sftp"]);
    strictEqual(passwords(config, "127.0.0.1"), "no/no");
    strictEqual(passwords(config, "::1"), "no/no");
    for (const addr of ["192.168.1.5", "10.0.0.7", "100.64.0.10", "203.0.113.9", "fd7a:115c:a1e0::1"]) strictEqual(passwords(config, addr), "yes/yes", addr);
  });

  it("服务器原来就不收密码的，别的地址也还是不收", () => {
    const config = bench({ "00-orbita-no-password.conf": PASSWORD_OFF_FILE }, ["PasswordAuthentication no", "KbdInteractiveAuthentication no", "Subsystem sftp internal-sftp"]);
    strictEqual(passwords(config, "192.168.1.5"), "no/no");
    strictEqual(passwords(config, "127.0.0.1"), "no/no");
  });

  it("旧版写的整台关的那份：本机来的也不收，所以这一步算已经做好", () => {
    const config = bench({ "00-orbita-no-password.conf": "PasswordAuthentication no\nKbdInteractiveAuthentication no\n" }, ["PasswordAuthentication yes", "Subsystem sftp internal-sftp"]);
    strictEqual(passwords(config, "127.0.0.1"), "no/no");
  });
});

describe("sshd 真读一遍：中转站上那段 Match User 只管转发用的账号", { skip }, () => {
  const forwarding = (config: string, user: string): string => {
    const seen = effective(config, `addr=203.0.113.9,user=${user},host=client,laddr=10.0.0.2,lport=22`);
    return ["allowtcpforwarding", "gatewayports", "permittty", "x11forwarding", "allowagentforwarding", "forcecommand"].map((key) => `${key}=${seen[key] ?? "?"}`).join(" ");
  };

  it("单独一份 drop-in：转发用的账号只能转发；别的账号（包括 sudo 进来的人）照服务器原来的", () => {
    const config = bench({ "orbita-relay-orbita.conf": `${relaySshdSnippet("orbita")}\n` }, ["Subsystem sftp internal-sftp"]);
    strictEqual(forwarding(config, "orbita"), "allowtcpforwarding=remote gatewayports=yes permittty=no x11forwarding=no allowagentforwarding=no forcecommand=/bin/false");
    strictEqual(forwarding(config, "alex"), "allowtcpforwarding=yes gatewayports=no permittty=yes x11forwarding=no allowagentforwarding=yes forcecommand=none");
  });

  it("不 Include 那个目录、追加在 sshd_config 末尾：同样", () => {
    const config = bench({}, ["Subsystem sftp internal-sftp", "", "# orbita relay: orbita", relaySshdSnippet("orbita")], false);
    strictEqual(forwarding(config, "orbita").split(" ")[0], "allowtcpforwarding=remote");
    strictEqual(forwarding(config, "alex").split(" ")[0], "allowtcpforwarding=yes");
  });
});

describe("sshd 真读一遍：两段命令在写前写后比的那份 sshd -T", { skip }, () => {
  const dump = (config: string, spec: string): string => {
    const run = spawnSync(SSHD ?? "", ["-T", "-f", config, "-C", spec], { encoding: "utf8", env: childEnv() });
    strictEqual(run.status, 0, run.stderr);
    // 每个 bench 的 HostKey 路径不一样
    return run.stdout
      .split("\n")
      .map((line) => line.toLowerCase())
      .filter((line) => !line.startsWith("hostkey "))
      .join("\n");
  };
  const MAIN = ["PasswordAuthentication yes", "X11Forwarding yes", "Subsystem sftp internal-sftp"];

  it("命令里那样问（没有的账号、host=x、只给 addr）问得出；Match 在文件末尾收住时，别人看到的一个字不差", () => {
    const outside = "user=orbita-check,host=x,addr=203.0.113.1";
    strictEqual(dump(bench({ "00-orbita-no-password.conf": PASSWORD_OFF_FILE }, MAIN), outside), dump(bench({}, MAIN), outside));
    const other = "user=orbita-check-orbita,host=x,addr=203.0.113.1";
    strictEqual(dump(bench({ "orbita-relay-orbita.conf": `${relaySshdSnippet("orbita")}\n` }, MAIN), other), dump(bench({}, MAIN), other));
    const mine = dump(bench({ "orbita-relay-orbita.conf": `${relaySshdSnippet("orbita")}\n` }, MAIN), "user=orbita,host=x,addr=203.0.113.1").split("\n");
    ok(mine.includes("gatewayports yes") && mine.includes("allowtcpforwarding remote"));
    const loop = dump(bench({ "00-orbita-no-password.conf": PASSWORD_OFF_FILE }, MAIN), "user=orbita-check,host=x,addr=127.0.0.1").split("\n");
    ok(loop.includes("passwordauthentication no") && loop.includes("kbdinteractiveauthentication no"));
  });

  it("Match 没收住时（同样的块写在后面那几行前头）：别人看到的就变了，比得出来", () => {
    const runOn = (block: string): string => bench({}, [block, "PasswordAuthentication yes", "X11Forwarding yes"]);
    const outside = "user=orbita-check,host=x,addr=203.0.113.1";
    strictEqual(dump(runOn(PASSWORD_OFF_FILE), outside) === dump(bench({}, ["PasswordAuthentication yes", "X11Forwarding yes"]), outside), false);
    const other = "user=orbita-check-orbita,host=x,addr=203.0.113.1";
    strictEqual(dump(runOn(relaySshdSnippet("orbita")), other) === dump(bench({}, ["PasswordAuthentication yes", "X11Forwarding yes"]), other), false);
  });
});
