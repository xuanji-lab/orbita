import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { relayPrepareCommand, relayPrepareRemote, relayPrepareScript } from "./relay-prepare.ts";
import { relayKeyOptions, relaySshdSnippet } from "./route-guide.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
const BLOB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
const W = en.cloud.relayPrepare;

function script(account = "orbita", port = 2222, words = W): string {
  const text = relayPrepareScript({ account, port, publicKey: KEY }, words);
  ok(text !== null);
  return text;
}

function bashParses(text: string): boolean {
  return spawnSync("bash", ["-n", "-c", text]).status === 0;
}

/**
 * 替身：id / getent / useradd / chown / sshd / systemctl / service / ufw 记账，不碰这台机器；
 * /etc/ssh 换成临时目录。PATH 里没有 /usr/sbin，真的 sshd 找不到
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
if [ "$#" -eq 1 ] && [ "$1" = -u ]; then echo 0; exit 0; fi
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
while [ "$#" -gt 1 ]; do
  case "$1" in -s) shell="$2"; shift 2 ;; -p) shift 2 ;; *) shift ;; esac
done
mkdir -p "$ROOT/home/$1"
echo "$1:x:1001:1001::$ROOT/home/$1:$shell" > "$STATE/users/$1"
`,
  chown: `#!/bin/sh
echo "chown $*" >> "$STATE/calls"
`,
  sshd: `#!/bin/sh
echo "sshd $*" >> "$STATE/calls"
exit "$(cat "$STATE/sshd-exit" 2>/dev/null || echo 0)"
`,
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$STATE/calls"
`,
  service: `#!/bin/sh
echo "service $*" >> "$STATE/calls"
`,
  nologin: `#!/bin/sh
exit 1
`,
};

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
  for (const dir of [bin, join(state, "users"), join(etc, "sshd_config.d"), join(root, "home")]) mkdirSync(dir, { recursive: true });
  const stubs = { ...STUBS, ...(options.ufw === "absent" ? {} : { ufw: UFW }) };
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(state, "ufw-status"), options.ufw === "inactive" ? "Status: inactive\n" : "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n");
  const include = options.include === false ? [] : [`Include ${etc}/sshd_config.d/*.conf`];
  writeFileSync(join(etc, "sshd_config"), [...include, "PasswordAuthentication yes", "Subsystem sftp internal-sftp", ""].join("\n"));
  return {
    root,
    etc,
    state,
    run: (text, env = {}) => {
      const done = spawnSync("bash", ["-c", text.replaceAll("/etc/ssh", etc)], {
        encoding: "utf8",
        env: { PATH: `${bin}:/usr/bin:/bin`, STATE: state, ROOT: root, SUDO_USER: "alex", ...env },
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

describe("在中转站上配转发的那一段：拼出来的样子", () => {
  it("bash 读得通；每个值都在单引号里；不合格的账号、端口、公钥一律不出", () => {
    for (const words of [en.cloud.relayPrepare, zh.cloud.relayPrepare]) ok(bashParses(script("orbita", 2222, words)));
    const text = script();
    ok(text.includes(`KEYLINE='restrict,port-forwarding,permitlisten="2222" ${KEY}'`));
    ok(text.includes(`BLOB='${BLOB}'`));
    ok(text.includes(`BLOCK='${relaySshdSnippet("orbita")}'`));
    ok(text.includes("DROP=/etc/ssh/sshd_config.d/orbita-relay-orbita.conf"));
    for (const account of ["Orbita", "o'b", "a b", "$(id)", "-l", ""]) strictEqual(relayPrepareScript({ account, port: 2222, publicKey: KEY }, W), null, account);
    for (const port of [0, 65536, 22.5]) strictEqual(relayPrepareScript({ account: "orbita", port, publicKey: KEY }, W), null, String(port));
    strictEqual(relayPrepareScript({ account: "orbita", port: 2222, publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----" }, W), null);
    const hostile = relayPrepareScript({ account: "orbita", port: 2222, publicKey: `${BLOB} x' ; reboot` }, W);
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

describe("在中转站上配转发的那一段：真跑一遍（替身、临时目录）", () => {
  it("第一次：建账号（不能登录、没有密码）、放钥匙、写 drop-in、sshd -t 过了才重载、ufw 开着就放行；最后一行说配好了", () => {
    const b = bench();
    const first = b.run(script());
    strictEqual(first.status, 0, first.out);
    strictEqual(first.last, W.done);
    const calls = b.calls();
    ok(calls.some((call) => /^useradd -m -s \S*nologin -p \* orbita$/.test(call)), calls.join("\n"));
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
    deepStrictEqual(b.calls().filter((call) => !call.startsWith("ufw status")), []);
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

describe("终端里那一行", () => {
  it("用人自己的账号登录中转站；ssh 端口不是 22 时带 -p；整段在一行里，解出来就是那段", () => {
    const text = script();
    const posix = relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 2200, text, "posix");
    ok(posix !== null && !posix.includes("\n"));
    ok(posix.startsWith("ssh -t -p 2200 -- alex@relay.example.net 'f=$(mktemp) && echo "), posix);
    ok(posix.endsWith(" | base64 -d > $f && sudo bash $f; rm -f $f'"), posix);
    strictEqual(relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, text, "posix")?.startsWith("ssh -t -- alex@relay.example.net "), true);
    const b64 = /echo (\S+) \|/.exec(relayPrepareRemote(text))?.[1] ?? "";
    strictEqual(Buffer.from(b64, "base64").toString("utf8"), text);
    const zhText = script("orbita", 2222, zh.cloud.relayPrepare);
    const zh64 = /echo (\S+) \|/.exec(relayPrepareRemote(zhText))?.[1] ?? "";
    strictEqual(Buffer.from(zh64, "base64").toString("utf8"), zhText);
    ok(relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, text, "cmd") !== null);
    ok(relayPrepareCommand({ account: "alex", host: "relay.example.net" }, 22, text, "powershell") !== null);
    ok(bashParses(posix));
  });
});
