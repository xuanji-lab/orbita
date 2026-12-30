import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { passwordOffRemote, passwordOffScript, relayPrepareCommand, relayPrepareRemote, relayPrepareScript } from "./relay-prepare.ts";
import { PASSWORD_OFF_FILE, relayKeyOptions, relaySshdSnippet } from "./route-guide.ts";
import { childEnv } from "../../../../shared/test-env.test-util.ts";
import { fitsTerminalLines, longestLineBytes } from "../terminal/terminal-input.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
const BLOB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
const W = en.cloud.relayPrepare;

function script(account = "orbita", port = 2222, words = W): string {
  const text = relayPrepareScript({ account, port, sshPort: 22, publicKey: KEY }, words);
  ok(text !== null);
  return text;
}

function which(name: string): string {
  return spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8", env: childEnv() }).stdout.trim();
}

function bashParses(text: string): boolean {
  return spawnSync("bash", ["-n", "-c", text], { env: childEnv() }).status === 0;
}

/**
 * 替身：id / getent / useradd / chown / sshd / systemctl / service / ufw 记账，不碰这台机器；
 * /etc/ssh 换成临时目录。PATH 里没有 /usr/sbin，真的 sshd 找不到。
 * state 里放一个 mixed-case：sshd -T 照 OpenSSH 10.4 起的样子打（GatewayPorts yes），不放是之前的全小写
 */
interface Bench {
  root: string;
  etc: string;
  state: string;
  run: (text: string, env?: Record<string, string>) => { status: number | null; last: string; out: string };
  calls: () => string[];
  home: (account: string) => string;
}

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const STUBS: Record<string, string> = {
  id: `#!/bin/sh
echo "id $*" >> "$STATE/calls"
if [ "$#" -eq 1 ] && [ "$1" = -u ]; then cat "$STATE/uid" 2>/dev/null || echo 0; exit 0; fi
[ -f "$STATE/users/$2" ] && { echo 1001; exit 0; }
exit 1
`,
  getent: `#!/bin/sh
[ -f "$STATE/users/$2" ] || exit 2
cat "$STATE/users/$2"
`,
  useradd: `#!/bin/sh
echo "useradd $*" >> "$STATE/calls"
shell=""
comment=""
while [ "$#" -gt 1 ]; do
  case "$1" in -s) shell="$2"; shift 2 ;; -c) comment="$2"; shift 2 ;; -p) shift 2 ;; *) shift ;; esac
done
mkdir -p "$ROOT/home/$1"
echo "$1:x:1001:1001:$comment:$ROOT/home/$1:$shell" > "$STATE/users/$1"
`,
  chown: `#!/bin/sh
echo "chown $*" >> "$STATE/calls"
exit "$(cat "$STATE/chown-exit" 2>/dev/null || echo 0)"
`,
  sshd: `#!/bin/sh
echo "sshd $*" >> "$STATE/calls"
if [ "$1" = -T ]; then
  [ -f "$STATE/dump-exit" ] && exit 1
  spec="$3"
  if [ -f "$STATE/mixed-case" ]; then
    exec 3>&1
    exec > "$STATE/dump"
  fi
  if grep -rqs '^Match User' "$ETC" && [ ! -f "$STATE/unscoped" ] && case "$spec" in user=orbita,*) true ;; *) false ;; esac; then
    printf 'gatewayports yes\\nallowtcpforwarding remote\\n'
  else
    printf 'gatewayports no\\nallowtcpforwarding yes\\n'
  fi
  if grep -qs '^Match Address 127.0.0.1' "$ETC/sshd_config.d/00-orbita-no-password.conf" && [ ! -f "$STATE/unread" ] && case "$spec" in *addr=127.0.0.1) true ;; *) false ;; esac; then
    printf 'passwordauthentication %s\\nkbdinteractiveauthentication %s\\n' "$([ -f "$STATE/half-pw" ] && echo yes || echo no)" "$([ -f "$STATE/half-kbd" ] && echo yes || echo no)"
  else
    printf 'passwordauthentication yes\\nkbdinteractiveauthentication yes\\n'
  fi
  if [ -f "$STATE/leaky" ] && grep -rqs '^Match ' "$ETC"; then echo 'subsystem none'; fi
  if [ -f "$STATE/mixed-case" ]; then
    sed -e 's/^gatewayports /GatewayPorts /' -e 's/^allowtcpforwarding /AllowTcpForwarding /' -e 's/^passwordauthentication /PasswordAuthentication /' -e 's/^kbdinteractiveauthentication /KbdInteractiveAuthentication /' -e 's/^subsystem /Subsystem /' "$STATE/dump" >&3
  fi
  exit 0
fi
exit "$(cat "$STATE/sshd-exit" 2>/dev/null || echo 0)"
`,
  sudo: `#!/bin/sh
echo "sudo $*" >> "$STATE/calls"
[ -f "$STATE/sudo-exit" ] && exit 1
[ -f "$STATE/uid-sticky" ] || echo 0 > "$STATE/uid"
exec "$@"
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$STATE/calls"
[ ! -f "$STATE/reload-fails" ]
`,
  service: `#!/bin/sh
echo "service $*" >> "$STATE/calls"
[ ! -f "$STATE/reload-fails" ]
`,
  nologin: `#!/bin/sh
exit 1
`,
};

/**
 * 脚本里的 /etc/ssh 换成这个相对路径，在 bench 的根目录里跑：临时目录带空格时（macOS 上常见）替进去的绝对路径会把脚本拆坏，
 * 那是 bench 的事，真机上的 /etc/ssh 没有空格
 */
const ETC_IN_SCRIPT = "./etc/ssh";

const UFW = `#!/bin/sh
echo "ufw $*" >> "$STATE/calls"
if [ "$1" = status ]; then
  cat "$STATE/ufw-status"
  exit 0
fi
if [ "$1" = allow ]; then printf '%s                   ALLOW       Anywhere\\n' "$2" >> "$STATE/ufw-status"; fi
`;

function bench(options: { include?: boolean; ufw?: "active" | "inactive" | "absent" } = {}): Bench {
  const root = mkdtempSync(join(tmpdir(), "orbita-relay-prepare-"));
  roots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  const etc = join(root, "etc", "ssh");
  for (const dir of [bin, join(state, "users"), join(etc, "sshd_config.d"), join(root, "home"), join(root, "me")]) mkdirSync(dir, { recursive: true });
  const stubs = { ...STUBS, ...(options.ufw === "absent" ? {} : { ufw: UFW }) };
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(state, "ufw-status"), options.ufw === "inactive" ? "Status: inactive\n" : "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n");
  const include = options.include === false ? [] : [`Include ${ETC_IN_SCRIPT}/sshd_config.d/*.conf`];
  writeFileSync(join(etc, "sshd_config"), [...include, "PasswordAuthentication yes", "Subsystem sftp internal-sftp", ""].join("\n"));
  return {
    root,
    etc,
    state,
    run: (text, env = {}) => {
      const done = spawnSync("bash", ["-c", text.replaceAll("/etc/ssh", ETC_IN_SCRIPT)], {
        encoding: "utf8",
        cwd: root,
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, "me"), STATE: state, ROOT: root, ETC: etc, TMPDIR: root, SUDO_USER: "alex", ...env },
      });
      const lines = done.stdout.split("\n").filter((line) => line !== "");
      return { status: done.status, last: lines.at(-1) ?? "", out: done.stdout + done.stderr };
    },
    calls: () => (existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("id ")) : []),
    home: (account) => join(root, "home", account),
  };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[path] = `${String(statSync(path).mtimeMs)}:${readFileSync(path, "utf8")}`;
    }
  };
  walk(dir);
  return out;
}

const KEYLINE = `${relayKeyOptions("2222")} ${KEY}`;

describe("在中转站上配转发的那一段：拼出来的样子", { skip: process.platform === "win32" }, () => {
  it("bash 读得通；每个值都在单引号里；不合格的账号、端口、公钥一律不出", () => {
    for (const words of [en.cloud.relayPrepare, zh.cloud.relayPrepare]) ok(bashParses(script("orbita", 2222, words)));
    const text = script();
    ok(text.includes(`KEYLINE='restrict,port-forwarding,permitlisten="2222" ${KEY}'`));
    ok(text.includes(`BLOB='${BLOB}'`));
    ok(text.includes(`BLOCK='${relaySshdSnippet("orbita")}'`));
    ok(text.includes("DROP=/etc/ssh/sshd_config.d/orbita-relay-orbita.conf"));
    for (const account of ["Orbita", "o'b", "a b", "$(id)", "-l", ""]) strictEqual(relayPrepareScript({ account, port: 2222, sshPort: 22, publicKey: KEY }, W), null, account);
    for (const port of [0, 65536, 22.5]) strictEqual(relayPrepareScript({ account: "orbita", port, sshPort: 22, publicKey: KEY }, W), null, String(port));
    for (const [port, sshPort] of [[22, 22], [2200, 2200], [80, 2200], [1023, 22]] as const) strictEqual(relayPrepareScript({ account: "orbita", port, sshPort, publicKey: KEY }, W), null, `${String(port)}/${String(sshPort)}`);
    ok(relayPrepareScript({ account: "orbita", port: 1024, sshPort: 22, publicKey: KEY }, W) !== null);
    strictEqual(relayPrepareScript({ account: "orbita", port: 2222, sshPort: 22, publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----" }, W), null);
    const hostile = relayPrepareScript({ account: "orbita", port: 2222, sshPort: 22, publicKey: `${BLOB} x' ; reboot` }, W);
    ok(hostile !== null && !hostile.includes("reboot") && hostile.includes(`KEYLINE='restrict,port-forwarding,permitlisten="2222" ${BLOB}'`));
  });

  it("带单引号的话（英文的 didn't）原样打出来", () => {
    const b = bench();
    writeFileSync(join(b.state, "users", "orbita"), `orbita:x:1001:1001::${b.home("orbita")}:/bin/bash\n`);
    const done = b.run(script());
    strictEqual(done.status, 1);
    strictEqual(done.last, W.failed.taken("orbita"));
  });
});

describe("在中转站上配转发的那一段：真跑一遍（替身、临时目录）", { skip: process.platform === "win32" }, () => {
  it("第一次：建账号（不能登录、没有密码）、放钥匙、写 drop-in、sshd -t 过了才重载、ufw 开着就放行；最后一行说配好了", () => {
    const b = bench();
    const first = b.run(script());
    strictEqual(first.status, 0, first.out);
    strictEqual(first.last, W.done);
    const calls = b.calls();
    ok(calls.some((call) => /^useradd -m -s (\S*|.+\/bin)\/nologin -c Orbita relay -p \* orbita$/.test(call)), calls.join("\n"));
    strictEqual(readFileSync(join(b.home("orbita"), ".ssh", "authorized_keys"), "utf8"), `${KEYLINE}\n`);
    strictEqual(readFileSync(join(b.etc, "sshd_config.d", "orbita-relay-orbita.conf"), "utf8"), `${relaySshdSnippet("orbita")}\n`);
    ok(!readFileSync(join(b.etc, "sshd_config"), "utf8").includes("Match"));
    const sshdAt = calls.indexOf("sshd -t");
    const reloadAt = calls.indexOf("systemctl reload ssh");
    ok(sshdAt >= 0 && reloadAt > sshdAt, calls.join("\n"));
    ok(calls.includes("ufw allow 2222/tcp"), calls.join("\n"));
    ok(calls.includes("chown orbita: " + join(b.home("orbita"), ".ssh")));
  });

  it("第二次：什么都不改（不建账号、文件字节与时间不变、不 sshd -t、不重载、不放行）；最后一行照样说配好了", () => {
    const b = bench();
    strictEqual(b.run(script()).status, 0);
    const before = snapshot(join(b.root, "etc"));
    const homeBefore = snapshot(b.home("orbita"));
    writeFileSync(join(b.state, "calls"), "");
    const second = b.run(script());
    strictEqual(second.status, 0, second.out);
    strictEqual(second.last, W.done);
    deepStrictEqual(b.calls().filter((call) => !call.startsWith("ufw status") && !call.startsWith("sshd -T ")), []);
    deepStrictEqual(snapshot(join(b.root, "etc")), before);
    deepStrictEqual(snapshot(b.home("orbita")), homeBefore);
  });

  it("authorized_keys 里别的行一行不少；同一把钥匙已经在就不重复；同一把钥匙换了端口的那一行换成新的", () => {
    const b = bench();
    strictEqual(b.run(script()).status, 0);
    const ak = join(b.home("orbita"), ".ssh", "authorized_keys");
    const other = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP7x other-admin";
    writeFileSync(ak, `${other}\n${relayKeyOptions("2300")} ${KEY}\n${KEYLINE}`);
    strictEqual(b.run(script()).status, 0);
    strictEqual(readFileSync(ak, "utf8"), `${other}\n${KEYLINE}\n`);
    strictEqual(b.run(script("orbita", 2400)).status, 0);
    strictEqual(readFileSync(ak, "utf8"), `${other}\n${relayKeyOptions("2400")} ${KEY}\n`);
  });

  it("sshd_config 不 Include 那个目录：追加到 sshd_config 末尾一次，跑两次也只一次", () => {
    const b = bench({ include: false });
    strictEqual(b.run(script()).status, 0);
    strictEqual(b.run(script()).status, 0);
    const conf = readFileSync(join(b.etc, "sshd_config"), "utf8");
    strictEqual(conf.split("Match User orbita").length - 1, 1, conf);
    ok(conf.endsWith(`\n# orbita relay: orbita\n${relaySshdSnippet("orbita")}\n`), conf);
    strictEqual(existsSync(join(b.etc, "sshd_config.d", "orbita-relay-orbita.conf")), false);
  });

  it("sshd -t 没过：改回去（drop-in 删掉 / sshd_config 换回原样），不重载；最后一行说是哪一步", () => {
    for (const include of [true, false]) {
      const b = bench({ include });
      writeFileSync(join(b.state, "sshd-exit"), "1");
      const conf = readFileSync(join(b.etc, "sshd_config"), "utf8");
      const done = b.run(script());
      strictEqual(done.status, 1);
      strictEqual(done.last, W.failed.test);
      strictEqual(readFileSync(join(b.etc, "sshd_config"), "utf8"), conf);
      strictEqual(existsSync(join(b.etc, "sshd_config.d", "orbita-relay-orbita.conf")), false);
      ok(!b.calls().some((call) => call.startsWith("systemctl reload") || call.startsWith("service")));
    }
  });

  it("ufw 没装或没开：不动防火墙", () => {
    for (const ufw of ["inactive", "absent"] as const) {
      const b = bench({ ufw });
      strictEqual(b.run(script()).last, W.done);
      ok(!b.calls().some((call) => call.startsWith("ufw allow")), ufw);
    }
  });

  it("写之前、写之后各问一次别的账号看到的 sshd -T：一样才往下；转发账号看到的是 Match 里的那两样", () => {
    const b = bench();
    strictEqual(b.run(script()).last, W.done);
    const calls = b.calls();
    const other = "sshd -T -C user=orbita-check-orbita,host=x,addr=203.0.113.1";
    const mine = "sshd -T -C user=orbita,host=x,addr=203.0.113.1";
    deepStrictEqual(
      calls.filter((call) => call.startsWith("sshd")),
      [other, "sshd -t", other, mine],
    );
    ok(calls.indexOf(mine) < calls.indexOf("systemctl reload ssh"));
  });

  it("Match 没在文件末尾收住（写之后别的账号看到的变了）：退回原样、不建账号、不重载；最后一行说这台服务器做不到、什么都没改", () => {
    for (const include of [true, false]) {
      const b = bench({ include });
      writeFileSync(join(b.state, "leaky"), "");
      const etc = snapshot(join(b.root, "etc"));
      const done = b.run(script());
      strictEqual(done.status, 1);
      strictEqual(done.last, W.failed.scope);
      deepStrictEqual(Object.fromEntries(Object.entries(snapshot(join(b.root, "etc"))).map(([k, v]) => [k, v.split(":").slice(1).join(":")])), Object.fromEntries(Object.entries(etc).map(([k, v]) => [k, v.split(":").slice(1).join(":")])));
      const calls = b.calls();
      ok(!calls.some((call) => call.startsWith("useradd") || call.startsWith("systemctl") || call.startsWith("service") || call.startsWith("ufw allow")), calls.join("\n"));
      strictEqual(existsSync(b.home("orbita")), false);
    }
  });

  it("转发账号看不到 GatewayPorts yes、AllowTcpForwarding remote：同样退回、不重载", () => {
    const b = bench();
    writeFileSync(join(b.state, "unscoped"), "");
    const done = b.run(script());
    strictEqual(done.last, W.failed.scope);
    strictEqual(existsSync(join(b.etc, "sshd_config.d", "orbita-relay-orbita.conf")), false);
    ok(!b.calls().some((call) => call.startsWith("systemctl") || call.startsWith("useradd")));
  });

  it("drop-in 原来就有（旧的一份）：没过时换回原来的字节", () => {
    const b = bench();
    const drop = join(b.etc, "sshd_config.d", "orbita-relay-orbita.conf");
    writeFileSync(drop, "Match User orbita\n    GatewayPorts no\n");
    writeFileSync(join(b.state, "unscoped"), "");
    strictEqual(b.run(script()).last, W.failed.scope);
    strictEqual(readFileSync(drop, "utf8"), "Match User orbita\n    GatewayPorts no\n");
  });

  it("sshd -T 问不出来：一步不做就停", () => {
    const b = bench();
    writeFileSync(join(b.state, "dump-exit"), "");
    const etc = snapshot(join(b.root, "etc"));
    strictEqual(b.run(script()).last, W.failed.scope);
    deepStrictEqual(snapshot(join(b.root, "etc")), etc);
    ok(!b.calls().some((call) => call.startsWith("useradd")));
  });

  it("同名账号已经在、不能登录、但不是 Orbita 建的（www-data、nobody 这类）：什么都不改，说换一个名字", () => {
    for (const ak of [null, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP7x someone\n"]) {
      const b = bench();
      writeFileSync(join(b.state, "users", "orbita"), `orbita:x:33:33::${b.home("orbita")}:/usr/sbin/nologin\n`);
      if (ak !== null) {
        mkdirSync(join(b.home("orbita"), ".ssh"), { recursive: true });
        writeFileSync(join(b.home("orbita"), ".ssh", "authorized_keys"), ak);
      }
      const etc = snapshot(join(b.root, "etc"));
      const done = b.run(script());
      strictEqual(done.last, W.failed.taken("orbita"));
      deepStrictEqual(snapshot(join(b.root, "etc")), etc);
      deepStrictEqual(b.calls(), []);
    }
  });

  it("同名账号已经在、不能登录、authorized_keys 里有 Orbita 转发的那一行（以前跑过）：接着用，不再建", () => {
    const b = bench();
    writeFileSync(join(b.state, "users", "orbita"), `orbita:x:1001:1001::${b.home("orbita")}:/usr/sbin/nologin\n`);
    mkdirSync(join(b.home("orbita"), ".ssh"), { recursive: true });
    writeFileSync(join(b.home("orbita"), ".ssh", "authorized_keys"), `${relayKeyOptions("2300")} ${KEY}\n`);
    const done = b.run(script());
    strictEqual(done.last, W.done, done.out);
    ok(!b.calls().some((call) => call.startsWith("useradd")));
    strictEqual(readFileSync(join(b.home("orbita"), ".ssh", "authorized_keys"), "utf8"), `${KEYLINE}\n`);
  });

  it("不是 root 跑起来的：先 sudo 一次，成了就以 root 重跑；sudo 不成就说去请主人给密码或免密 sudo", () => {
    const file = (b: Bench, text: string): string => {
      const path = join(b.root, "prepare.sh");
      writeFileSync(path, text.replaceAll("/etc/ssh", ETC_IN_SCRIPT));
      return path;
    };
    const ok1 = bench();
    writeFileSync(join(ok1.state, "uid"), "1000");
    const run1 = spawnSync("bash", [file(ok1, script())], { encoding: "utf8", cwd: ok1.root, env: { PATH: `${join(ok1.root, "bin")}:/usr/bin:/bin`, HOME: join(ok1.root, "me"), STATE: ok1.state, ROOT: ok1.root, ETC: ok1.etc, TMPDIR: ok1.root } });
    strictEqual(run1.stdout.trim().split("\n").at(-1), W.done, run1.stdout + run1.stderr);
    ok(ok1.calls().includes("sudo true") && ok1.calls().some((call) => call.startsWith("sudo bash ")));
    const no = bench();
    writeFileSync(join(no.state, "uid"), "1000");
    writeFileSync(join(no.state, "sudo-exit"), "1");
    const etc = snapshot(join(no.root, "etc"));
    const run2 = spawnSync("bash", [file(no, script())], { encoding: "utf8", cwd: no.root, env: { PATH: `${join(no.root, "bin")}:/usr/bin:/bin`, HOME: join(no.root, "me"), STATE: no.state, ROOT: no.root, ETC: no.etc, TMPDIR: no.root } });
    strictEqual(run2.status, 1);
    strictEqual(run2.stdout.trim(), W.failed.root);
    ok(zh.cloud.relayPrepare.failed.root.includes("设一个密码") && zh.cloud.relayPrepare.failed.root.includes("不用输密码"));
    ok(W.failed.root.includes("password") && W.failed.root.includes("without"));
    deepStrictEqual(snapshot(join(no.root, "etc")), etc);
  });

  it("sudo 之后还不是 root：停在开头那一句，什么都不碰", () => {
    const b = bench();
    writeFileSync(join(b.state, "uid"), "1000");
    writeFileSync(join(b.state, "uid-sticky"), "");
    const path = join(b.root, "prepare.sh");
    writeFileSync(path, script().replaceAll("/etc/ssh", ETC_IN_SCRIPT));
    const before = snapshot(join(b.root, "etc"));
    const done = spawnSync("bash", [path], { encoding: "utf8", timeout: 20_000, cwd: b.root, env: { PATH: `${join(b.root, "bin")}:/usr/bin:/bin`, HOME: join(b.root, "me"), STATE: b.state, ROOT: b.root, ETC: b.etc, TMPDIR: b.root } });
    strictEqual(done.status, 1, done.stdout + done.stderr);
    strictEqual(done.stdout.trim(), W.failed.root);
    deepStrictEqual(b.calls(), ["sudo true", `sudo bash ${path} again`]);
    deepStrictEqual(snapshot(join(b.root, "etc")), before);
    strictEqual(existsSync(b.home("orbita")), false);
  });

  it("同名账号能登录、哪怕 authorized_keys 里有 Orbita 转发那一行或备注是 Orbita 的：照样不用", () => {
    for (const comment of ["", "Orbita relay"]) {
      const b = bench();
      writeFileSync(join(b.state, "users", "orbita"), `orbita:x:1001:1001:${comment}:${b.home("orbita")}:/bin/bash\n`);
      mkdirSync(join(b.home("orbita"), ".ssh"), { recursive: true });
      writeFileSync(join(b.home("orbita"), ".ssh", "authorized_keys"), `${KEYLINE}\n`);
      const etc = snapshot(join(b.root, "etc"));
      strictEqual(b.run(script()).last, W.failed.taken("orbita"), comment);
      deepStrictEqual(snapshot(join(b.root, "etc")), etc);
      deepStrictEqual(b.calls(), []);
    }
  });

  it("上一次建了账号、没放上钥匙就停了（备注是 Orbita 的、没有 authorized_keys）：接着用，不再建", () => {
    const b = bench();
    writeFileSync(join(b.state, "users", "orbita"), `orbita:x:1001:1001:Orbita relay:${b.home("orbita")}:/usr/sbin/nologin\n`);
    mkdirSync(b.home("orbita"), { recursive: true });
    const done = b.run(script());
    strictEqual(done.last, W.done, done.out);
    ok(!b.calls().some((call) => call.startsWith("useradd")));
    strictEqual(readFileSync(join(b.home("orbita"), ".ssh", "authorized_keys"), "utf8"), `${KEYLINE}\n`);
  });

  it("重载失败：ssh 配置换回原样，下一次重新写、重载一次、才说配好", () => {
    for (const include of [true, false]) {
      const b = bench({ include });
      const conf = readFileSync(join(b.etc, "sshd_config"), "utf8");
      const drop = join(b.etc, "sshd_config.d", "orbita-relay-orbita.conf");
      writeFileSync(join(b.state, "reload-fails"), "");
      const first = b.run(script());
      strictEqual(first.last, W.failed.reload);
      strictEqual(readFileSync(join(b.etc, "sshd_config"), "utf8"), conf);
      strictEqual(existsSync(drop), false);
      rmSync(join(b.state, "reload-fails"));
      writeFileSync(join(b.state, "calls"), "");
      const second = b.run(script());
      strictEqual(second.last, W.done, second.out);
      ok(include ? readFileSync(drop, "utf8") === `${relaySshdSnippet("orbita")}\n` : readFileSync(join(b.etc, "sshd_config"), "utf8").includes("Match User orbita"));
      deepStrictEqual(b.calls().filter((call) => call.startsWith("systemctl") || call.startsWith("service")), ["systemctl reload ssh"]);
    }
  });

  it("钥匙那步失败停下后再跑一次：认得是自己建的账号，这次配好", () => {
    const b = bench();
    writeFileSync(join(b.state, "chown-exit"), "1");
    strictEqual(b.run(script()).last, W.failed.key);
    ok(b.calls().some((call) => call.startsWith("useradd")));
    rmSync(join(b.state, "chown-exit"));
    writeFileSync(join(b.state, "calls"), "");
    strictEqual(b.run(script()).last, W.done);
    ok(!b.calls().some((call) => call.startsWith("useradd")));
  });

  it("同名账号已经在、能登录（比如 root、别人的账号）：什么都不改，说换一个名字", () => {
    const b = bench();
    writeFileSync(join(b.state, "users", "orbita"), `orbita:x:1001:1001::${b.home("orbita")}:/bin/bash\n`);
    const etc = snapshot(join(b.root, "etc"));
    const done = b.run(script());
    strictEqual(done.last, W.failed.taken("orbita"));
    deepStrictEqual(snapshot(join(b.root, "etc")), etc);
    deepStrictEqual(b.calls(), []);
  });

  it("转发用的账号就是 sudo 进来的那个人：一步不做就停", () => {
    const b = bench();
    const done = b.run(script(), { SUDO_USER: "orbita" });
    strictEqual(done.last, W.failed.same);
    deepStrictEqual(b.calls(), []);
  });

  it("不碰人自己的账号：sudo 进来的人的家目录一个字节不动", () => {
    const b = bench();
    const mine = join(b.root, "home", "alex", ".ssh");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "authorized_keys"), "ssh-ed25519 AAAA mine\n");
    const before = snapshot(join(b.root, "home", "alex"));
    strictEqual(b.run(script()).status, 0);
    deepStrictEqual(snapshot(join(b.root, "home", "alex")), before);
    ok(!script().includes("SUDO_USER\"/") && !script().includes("~"));
  });

  it("中文的那几句同样是最后一行", () => {
    const b = bench();
    strictEqual(b.run(script("orbita", 2222, zh.cloud.relayPrepare)).last, zh.cloud.relayPrepare.done);
  });
});

describe("终端里那一行", { skip: process.platform === "win32" }, () => {
  it("用人自己的账号登录中转站；ssh 端口不是 22 时带 -p；一行放不下就折成几行，sh 读出来的参数就是那段，解出来就是那段脚本", () => {
    const text = script();
    const posix = relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 2200, text, "posix");
    ok(posix !== null && posix.startsWith("ssh -t -p 2200 -- alex@relay.example.net \\\n"), posix ?? "");
    ok(fitsTerminalLines(posix), String(longestLineBytes(posix)));
    const args = spawnSync("sh", ["-c", `set -- ${posix.slice(4)}; printf '%s\\0' "$@"`], { encoding: "utf8", env: childEnv() }).stdout.split("\0").slice(0, -1);
    deepStrictEqual(args, ["-t", "-p", "2200", "--", "alex@relay.example.net", relayPrepareRemote(text)]);
    strictEqual(relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, text, "posix")?.startsWith("ssh -t -- alex@relay.example.net "), true);
    const b64 = /echo (\S+) \|/.exec(relayPrepareRemote(text))?.[1] ?? "";
    strictEqual(Buffer.from(b64, "base64").toString("utf8"), text);
    const zhText = script("orbita", 2222, zh.cloud.relayPrepare);
    const zh64 = /echo (\S+) \|/.exec(relayPrepareRemote(zhText))?.[1] ?? "";
    strictEqual(Buffer.from(zh64, "base64").toString("utf8"), zhText);
    strictEqual(relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, text, "cmd"), null);
    const powershell = relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, text, "powershell");
    ok(powershell !== null && fitsTerminalLines(powershell));
    ok(bashParses(posix));
  });
});

describe("互联电脑上第 1 步那一段：真跑一遍（替身、临时目录）", () => {
  const P = en.cloud.passwordOff;
  const dropOf = (b: Bench): string => join(b.etc, "sshd_config.d", "00-orbita-no-password.conf");
  const reloaded = (b: Bench): boolean => b.calls().some((call) => call.startsWith("systemctl reload") || call.startsWith("service"));

  it("写下那份文件、sshd -t、外面来的看到的前后一样、本机来的不收密码，才重载；最后一行说好了", { skip: process.platform === "win32" }, () => {
    const b = bench();
    const done = b.run(passwordOffScript(P));
    strictEqual(done.status, 0, done.out);
    strictEqual(done.last, P.done);
    strictEqual(readFileSync(dropOf(b), "utf8"), PASSWORD_OFF_FILE);
    const outside = "sshd -T -C user=orbita-check,host=x,addr=203.0.113.1";
    deepStrictEqual(
      b.calls().filter((call) => call.startsWith("sshd")),
      [outside, "sshd -t", outside, "sshd -T -C user=orbita-check,host=x,addr=127.0.0.1"],
    );
    ok(reloaded(b));
    ok(bashParses(passwordOffScript(zh.cloud.passwordOff)));
  });

  it("外面来的看到的变了（Match 没收住）：文件删掉、不重载；最后一行说这台电脑做不到、什么都没改", { skip: process.platform === "win32" }, () => {
    const b = bench();
    writeFileSync(join(b.state, "leaky"), "");
    const done = b.run(passwordOffScript(P));
    strictEqual(done.status, 1);
    strictEqual(done.last, P.failed.scope);
    strictEqual(existsSync(dropOf(b)), false);
    ok(!reloaded(b));
  });

  it("本机来的还收密码（文件没被读进去）：同样退回；原来就有的那份换回原来的字节", { skip: process.platform === "win32" }, () => {
    const b = bench();
    writeFileSync(dropOf(b), "PasswordAuthentication no\n");
    writeFileSync(join(b.state, "unread"), "");
    strictEqual(b.run(passwordOffScript(P)).last, P.failed.scope);
    strictEqual(readFileSync(dropOf(b), "utf8"), "PasswordAuthentication no\n");
    ok(!reloaded(b));
  });

  it("本机来的只关了一样（密码还收、或键盘交互还收）：同样退回、不重载", { skip: process.platform === "win32" }, () => {
    for (const half of ["half-pw", "half-kbd"]) {
      const b = bench();
      writeFileSync(join(b.state, half), "");
      const done = b.run(passwordOffScript(P));
      strictEqual(done.status, 1, half);
      strictEqual(done.last, P.failed.scope, half);
      strictEqual(existsSync(dropOf(b)), false, half);
      ok(!reloaded(b), half);
    }
  });

  it("sshd -t 没过：退回、不重载；sshd -T 问不出来：一个字不写", { skip: process.platform === "win32" }, () => {
    const b = bench();
    writeFileSync(join(b.state, "sshd-exit"), "1");
    strictEqual(b.run(passwordOffScript(P)).last, P.failed.test);
    strictEqual(existsSync(dropOf(b)), false);
    ok(!reloaded(b));
    const c = bench();
    writeFileSync(join(c.state, "dump-exit"), "");
    strictEqual(c.run(passwordOffScript(P)).last, P.failed.scope);
    strictEqual(existsSync(dropOf(c)), false);
  });

  it("以登录的账号起头：sudo 成了以 root 重跑、做完；没有 sudo、sudo 不让：最后一行说这个登录用不了 sudo，什么都没动", () => {
    const asFile = (b: Bench, path = `${join(b.root, "bin")}:/usr/bin:/bin`): { status: number | null; last: string; out: string } => {
      const file = join(b.root, "password-off.sh");
      writeFileSync(file, passwordOffScript(P).replaceAll("/etc/ssh", ETC_IN_SCRIPT));
      const run = spawnSync(which("bash"), [file], { encoding: "utf8", cwd: b.root, env: { PATH: path, HOME: join(b.root, "me"), STATE: b.state, ROOT: b.root, ETC: b.etc, TMPDIR: b.root } });
      return { status: run.status, last: run.stdout.trim().split("\n").at(-1) ?? "", out: run.stdout + run.stderr };
    };
    const yes = bench();
    writeFileSync(join(yes.state, "uid"), "1000");
    const done = asFile(yes);
    strictEqual(done.last, P.done, done.out);
    ok(yes.calls().includes("sudo true") && yes.calls().some((call) => call.startsWith("sudo bash ")));
    for (const how of ["refused", "missing"] as const) {
      const no = bench();
      writeFileSync(join(no.state, "uid"), "1000");
      if (how === "refused") writeFileSync(join(no.state, "sudo-exit"), "1");
      else {
        rmSync(join(no.root, "bin", "sudo"));
        symlinkSync(which("cat"), join(no.root, "bin", "cat"));
      }
      const etc = snapshot(join(no.root, "etc"));
      // 没有 sudo 的那一次 PATH 里只有替身：这台机器上真的 sudo 一次也不碰
      const run = how === "refused" ? asFile(no) : asFile(no, join(no.root, "bin"));
      strictEqual(run.status, 1, how);
      strictEqual(run.last, P.failed.root, `${how}: ${run.out}`);
      deepStrictEqual(snapshot(join(no.root, "etc")), etc, how);
    }
  });

  it("终端里那一段：以登录的账号交给 bash，脚本自己去 sudo；解出来就是那段", () => {
    const remote = passwordOffRemote(zh.cloud.passwordOff);
    ok(remote.startsWith("f=$(mktemp) && echo ") && remote.endsWith(" | base64 -d > $f && bash $f; rm -f $f"), remote);
    const b64 = /echo (\S+) \|/.exec(remote)?.[1] ?? "";
    strictEqual(Buffer.from(b64, "base64").toString("utf8"), passwordOffScript(zh.cloud.passwordOff));
  });
});

describe("sshd -T 的两种大小写：OpenSSH 10.4 起的 GatewayPorts、之前的 gatewayports，两段命令判得一样", { skip: process.platform === "win32" }, () => {
  for (const mixed of [false, true]) {
    const label = mixed ? "新版（GatewayPorts yes）" : "旧版（gatewayports yes）";
    const caseOf = (b: Bench): void => {
      if (mixed) writeFileSync(join(b.state, "mixed-case"), "");
    };

    it(`${label}：中转站那一段配好，重载一次；转发账号看不到那两样时照样退回`, () => {
      const b = bench();
      caseOf(b);
      const done = b.run(script());
      strictEqual(done.last, W.done, done.out);
      ok(b.calls().includes("systemctl reload ssh"));
      const c = bench();
      caseOf(c);
      writeFileSync(join(c.state, "unscoped"), "");
      strictEqual(c.run(script()).last, W.failed.scope);
      strictEqual(existsSync(join(c.etc, "sshd_config.d", "orbita-relay-orbita.conf")), false);
    });

    it(`${label}：互联电脑上第 1 步配好；本机来的还收一样密码时照样退回`, () => {
      const P = en.cloud.passwordOff;
      const b = bench();
      caseOf(b);
      const done = b.run(passwordOffScript(P));
      strictEqual(done.last, P.done, done.out);
      for (const half of ["half-pw", "half-kbd"]) {
        const c = bench();
        caseOf(c);
        writeFileSync(join(c.state, half), "");
        strictEqual(c.run(passwordOffScript(P)).last, P.failed.scope, half);
        strictEqual(existsSync(join(c.etc, "sshd_config.d", "00-orbita-no-password.conf")), false, half);
      }
    });
  }

  it("替身真打出了新版的大小写（不然上面那几条测不到什么）", () => {
    const b = bench();
    writeFileSync(join(b.state, "mixed-case"), "");
    const dumped = b.run(`PATH="${join(b.root, "bin")}:$PATH" sshd -T -C user=orbita,host=x,addr=127.0.0.1`);
    ok(dumped.out.includes("GatewayPorts ") && dumped.out.includes("PasswordAuthentication ") && !dumped.out.includes("gatewayports "), dumped.out);
  });
});
