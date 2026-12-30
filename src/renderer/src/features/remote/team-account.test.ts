import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { CloudComputer, CloudOs } from "../../../../shared/remote-setup.ts";
import { encodeInviteCode } from "../../../../shared/invite-code.ts";
import type { CloudTeam, TeamFailure, TeamJoinResult } from "../../../../shared/remote-team.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { fitsTerminalLines } from "../terminal/terminal-input.ts";
import {
  addPathOf,
  refusedLinksOf,
  resumedPathOf,
  knownOsOf,
  teamAccountChoicesOf,
  teamAccountCommand,
  teamAccountName,
  teamAccountResultOf,
  teamAccountScript,
  teamAddStageOf,
  teamFailureActionOf,
  teamFailureSentenceOf,
  teamJoinFailureSentenceOf,
  teamJoinDoneOf,
  teamJoinSummaryOf,
  teamLoginCheckOf,
} from "./team-account.ts";
import { configUnreadableLine } from "./config-unreadable.ts";
import { relayPrepareRemote } from "./relay-prepare.ts";
import { childEnv, NO_SYMLINKS } from "../../../../shared/test-env.test-util.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-device";
const BLOB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
const TEAM = "tm-0123456789abcdef";
const ACCOUNT = "orbita-01234567";
const W = en.cloud.teamAccount.script;

function script(teamId = TEAM, words = W, key = KEY): string {
  const text = teamAccountScript({ teamId, publicKey: key }, words);
  ok(text !== null);
  return text;
}

describe("团队账号的名字与团队 id", () => {
  it("orbita- 加团队 id 的前 8 位；不是团队 id 的样子就没有名字", () => {
    strictEqual(teamAccountName(TEAM), ACCOUNT);
    strictEqual(teamAccountName("tm-ffffffffffffffff"), "orbita-ffffffff");
    for (const bad of ["", "pv-gpubox", "tm-0123", "tm-0123456789ABCDEF", "0123456789abcdef", "tm-0123456789abcdef0", " tm-0123456789abcdef"]) strictEqual(teamAccountName(bad), null, bad);
  });
});

function computer(ssh: string, name: string, os: CloudOs): Pick<CloudComputer, "ssh" | "roster" | "name"> {
  return { ssh, name, roster: { people: [], seenAt: 1, os } };
}

describe("填的登录：拒绝什么、算出什么", () => {
  const computers = [computer("dev@mac-box", "mac-box", "macos"), computer("dev@lin-box", "lin-box", "linux")];
  const T = { teamId: TEAM };

  it("空着不说话；不是地址、端口不对、没写账号各有一句", () => {
    deepStrictEqual(teamLoginCheckOf("", computers, T), { kind: "empty" });
    deepStrictEqual(teamLoginCheckOf("   ", computers, T), { kind: "empty" });
    const problem = (text: string): string | null => {
      const got = teamLoginCheckOf(text, computers, T);
      return got.kind === "refused" ? got.problem : null;
    };
    strictEqual(problem("a b@host"), "invalid");
    strictEqual(problem("alex@host;reboot"), "invalid");
    strictEqual(problem("alex@host:99999"), "port");
    strictEqual(problem("alex@[::1]:22"), "ipv6-port");
    strictEqual(problem("host.example"), "no-account");
  });

  it("账号就是要建的那个、团队账号已经加过：拒，说出是哪个", () => {
    const account = ACCOUNT;
    const same = teamLoginCheckOf(`${ACCOUNT}@box.example`, [], { teamId: TEAM });
    deepStrictEqual(same, { kind: "refused", problem: "same", account: ACCOUNT, computer: null });
    const added = teamLoginCheckOf("alex@box.example", [computer(`${account}@box.example:22`, "box", "linux")], T);
    deepStrictEqual(added, { kind: "refused", problem: "added", account, computer: "box" });
  });

  it("合格：账号来自团队 id，接着加用的地址（端口照带）；换一个团队是另一个账号；不是团队 id 就拒", () => {
    const got = teamLoginCheckOf(" alex@box.example:2222 ", computers, T);
    ok(got.kind === "ok");
    strictEqual(got.teamId, TEAM);
    strictEqual(got.address, `${ACCOUNT}@box.example:2222`);
    const other = teamLoginCheckOf("alex@box.example", computers, { teamId: "tm-fedcba9876543210" });
    ok(other.kind === "ok");
    strictEqual(other.account, "orbita-fedcba98");
    const given = teamLoginCheckOf("alex@box.example", computers, { teamId: TEAM });
    ok(given.kind === "ok");
    deepStrictEqual([given.account, given.address, given.teamId], [ACCOUNT, `${ACCOUNT}@box.example`, TEAM]);
    strictEqual(teamLoginCheckOf("alex@box.example", computers, { teamId: "pv-x" }).kind, "refused");
  });

  it("同一台电脑（主机与端口）上加过的别的账号记着不是 Linux，或这一次跑出来不是：不建", () => {
    strictEqual(teamLoginCheckOf("alex@mac-box", computers, T).kind, "not-linux");
    strictEqual(teamLoginCheckOf("alex@mac-box:22", computers, T).kind, "not-linux");
    strictEqual(teamLoginCheckOf("alex@mac-box:2200", computers, T).kind, "ok");
    strictEqual(teamLoginCheckOf("alex@lin-box", computers, T).kind, "ok");
    strictEqual(teamLoginCheckOf("alex@fresh-box", computers, { teamId: TEAM, notLinux: ["alex@fresh-box:22"] }).kind, "not-linux");
    strictEqual(knownOsOf([computer("dev@x", "x", "unknown")], { user: "a", host: "x", port: null }), null);
    strictEqual(knownOsOf([{ ssh: "dev@x", roster: null }], { user: "a", host: "x", port: null }), null);
  });

  it("两个选项：系统不是 Linux 时只剩「用已经建好的」；看不出时两个都在", () => {
    deepStrictEqual(teamAccountChoicesOf(null), ["new", "existing"]);
    deepStrictEqual(teamAccountChoicesOf("unknown"), ["new", "existing"]);
    deepStrictEqual(teamAccountChoicesOf("linux"), ["new", "existing"]);
    for (const os of ["macos", "windows", "harmony"] as const) deepStrictEqual(teamAccountChoicesOf(os), ["existing"]);
  });
});

describe("认终端里的最后一行", () => {
  const done = (state: string): string => `orbita-team-account: ok ${ACCOUNT} ${state} home=700 ssh=700 keys=600`;
  it("成了、没成；带颜色和 \\r 也认；只认这个账号的；最后一行算数", () => {
    deepStrictEqual(teamAccountResultOf(`x\r\n${done("new")}\r\n$ `, ACCOUNT), { kind: "ok", state: "new" });
    deepStrictEqual(teamAccountResultOf(`\u001b[0m${done("same")}\u001b[K\r\n`, ACCOUNT), { kind: "ok", state: "same" });
    deepStrictEqual(teamAccountResultOf(`orbita-team-account: fail key ${ACCOUNT}\n`, ACCOUNT), { kind: "failed", failure: "key" });
    deepStrictEqual(teamAccountResultOf(`orbita-team-account: fail key ${ACCOUNT}\n${done("fixed")}\n`, ACCOUNT), { kind: "ok", state: "fixed" });
    deepStrictEqual(teamAccountResultOf(`${done("new")}\norbita-team-account: fail check ${ACCOUNT}\n`, ACCOUNT), { kind: "failed", failure: "check" });
    strictEqual(teamAccountResultOf(done("new"), "orbita-ffffffff"), null);
    strictEqual(teamAccountResultOf(`orbita-team-account: fail reboot ${ACCOUNT}`, ACCOUNT), null);
    strictEqual(teamAccountResultOf(`orbita-team-account: ok ${ACCOUNT} new home=755 ssh=700 keys=600`, ACCOUNT), null);
    strictEqual(teamAccountResultOf("echo orbita-team-account: ok", ACCOUNT), null);
    strictEqual(teamAccountResultOf("", ACCOUNT), null);
  });
});

describe("加进团队：走哪条路、到了哪一步、没成说什么", () => {
  const secret = Uint8Array.from({ length: 16 }, (_v, i) => i + 1);
  const at = Date.UTC(2026, 11, 26, 9);
  const teamCode = encodeInviteCode({ secret, expiresAt: at, team: "0123456789" });
  const oldCode = encodeInviteCode({ secret, expiresAt: at });

  it("给了团队就是团队里加电脑（贴什么都一样）；没给团队时，带团队的码是加入团队，其余照旧一台一台加", () => {
    strictEqual(addPathOf({ id: TEAM }, undefined), "team-add");
    strictEqual(addPathOf({ id: TEAM }, teamCode), "team-add");
    strictEqual(addPathOf({ id: TEAM }, oldCode), "team-add");
    strictEqual(addPathOf(null, teamCode), "team-join");
    strictEqual(addPathOf(undefined, teamCode), "team-join");
    strictEqual(addPathOf(null, oldCode), "single");
    strictEqual(addPathOf(undefined, undefined), "single");
    strictEqual(addPathOf(null, "not a code"), "single");
  });

  const holding = { kind: "empty" as const };
  const check = (fit: "fits" | "same" | "other-team") => ({ ok: true as const, holding, fit });
  const added = { ok: true as const, teams: { teams: [] }, computerId: "pc-000000000001", localId: "cloud-1" };
  const failed = (failure: TeamFailure) => ({ ok: false as const, failure, detail: "" });
  const checkFailed = (failure: "offline" | "not-found" | "invalid") => ({ ok: false as const, failure, detail: "" });

  it("前三步没过不问；过了先问账号；别的团队停下；空的或同一个团队就加；加的结果说了算", () => {
    deepStrictEqual(teamAddStageOf({ admitted: false, check: check("fits"), add: null }), { kind: "steps" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: null, add: null }), { kind: "check" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: "pending", add: null }), { kind: "check" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("other-team"), add: null }), { kind: "other-team" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("fits"), add: null }), { kind: "add" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("same"), add: null }), { kind: "add" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("fits"), add: "pending" }), { kind: "add" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: checkFailed("offline"), add: null }), { kind: "failed", failure: "offline" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("fits"), add: added }), { kind: "done", computerId: "pc-000000000001", localId: "cloud-1" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("fits"), add: failed("other-team") }), { kind: "other-team" });
    deepStrictEqual(teamAddStageOf({ admitted: true, check: check("fits"), add: failed("not-manager") }), { kind: "failed", failure: "not-manager" });
  });

  const FAILURES: TeamFailure[] = ["offline", "not-found", "not-manager", "not-allowed", "last-manager", "self", "other-team", "duplicate", "provisional", "taken", "removed", "config-damaged", "invalid"];

  it("每一种没成各有一句（中英都是），说得出是哪台；别的团队就是「换一个账号」那一句；本机 remote.json 读不出来就是侧栏那一句；之后能做的只有一个", () => {
    for (const all of [en, zh]) {
      const words = all.cloud.teamAccount;
      const unreadable = configUnreadableLine(all);
      const said = FAILURES.map((failure) => teamFailureSentenceOf(failure, "gpubox", words.team, words.taken, unreadable));
      strictEqual(new Set(said).size, FAILURES.length);
      for (const text of said) ok(text.length > 0 && !text.includes("undefined"), text);
      strictEqual(teamFailureSentenceOf("other-team", "gpubox", words.team, words.taken, unreadable), words.taken);
      strictEqual(teamFailureSentenceOf("config-damaged", "gpubox", words.team, words.taken, unreadable), all.remote.configUnreadable);
      for (const failure of ["offline", "duplicate", "invalid"] as const) ok(teamFailureSentenceOf(failure, "gpubox", words.team, words.taken, unreadable).includes("gpubox"), failure);
    }
    deepStrictEqual(
      FAILURES.map((failure) => [failure, teamFailureActionOf(failure)]),
      FAILURES.map((failure) => [failure, failure === "other-team" ? "change" : failure === "offline" || failure === "invalid" ? "retry" : "back"]),
    );
  });

  it("加入没成、码在另一台上先被别人用了：说的是用码那一步的「已经用过了」；别的没成照旧", () => {
    for (const words of [en.cloud, zh.cloud]) {
      strictEqual(teamJoinFailureSentenceOf("used", "gpubox", words.teamAccount.team, words.teamAccount.taken, words.join.inviteGone.used, "x"), words.join.inviteGone.used);
      strictEqual(
        teamJoinFailureSentenceOf("offline", "gpubox", words.teamAccount.team, words.teamAccount.taken, words.join.inviteGone.used, "x"),
        teamFailureSentenceOf("offline", "gpubox", words.teamAccount.team, words.teamAccount.taken, "x"),
      );
      strictEqual(teamJoinFailureSentenceOf("config-damaged", "gpubox", words.teamAccount.team, words.teamAccount.taken, words.join.inviteGone.used, "x"), "x");
    }
  });

  it("加入之后：按团队里的名字说哪几台能用了、哪几台等队友带过去；交给页面的是团队、第一台与它在本机的 id", () => {
    const team: CloudTeam = {
      id: TEAM,
      name: "Orbit Lab",
      members: [],
      computers: [
        { id: "pc-000000000001", name: "gpubox", account: "dev", addresses: ["dev@gpubox"], localId: "cloud-1", contact: { state: "online", at: 1 } },
        { id: "pc-000000000002", name: "labbox", account: "dev", addresses: ["dev@labbox"], localId: null, contact: { state: "not-set-up" } },
        { id: "pc-000000000003", name: "nas", account: "dev", addresses: ["dev@nas"], localId: "cloud-3", contact: { state: "online", at: 1 } },
      ],
      removals: [],
      conflicts: [],
      invites: [],
      me: null,
      seenAt: 1,
    };
    const result: Extract<TeamJoinResult, { ok: true }> = {
      ok: true,
      teams: { teams: [team] },
      teamId: TEAM,
      computers: [
        { computerId: "pc-000000000001", outcome: "joined" },
        { computerId: "pc-000000000002", outcome: "waiting" },
        { computerId: "pc-000000000003", outcome: "joined" },
        { computerId: "pc-00000000000f", outcome: "waiting" },
      ],
    };
    deepStrictEqual(teamJoinSummaryOf(result), { team: "Orbit Lab", joined: ["gpubox", "nas"], waiting: ["labbox"] });
    deepStrictEqual(teamJoinDoneOf(result), { teamId: TEAM, computerId: "pc-000000000001", localId: "cloud-1" });
    deepStrictEqual(teamJoinDoneOf({ ...result, computers: [] }), { teamId: TEAM, computerId: null, localId: null });
    deepStrictEqual(teamJoinSummaryOf({ ...result, teams: { teams: [] } }), { team: "", joined: [], waiting: [] });
    strictEqual(zh.cloud.teamAccount.team.joined("Orbit Lab", ["gpubox"], ["labbox"]), "加入「Orbit Lab」了。gpubox 能用了。labbox 这次没连上，等队友的 Orbita 把团队名单带过去就能用，不用再要邀请码。");
    strictEqual(en.cloud.teamAccount.team.joined("Orbit Lab", ["gpubox", "nas"], []), "You joined Orbit Lab. gpubox, nas are ready.");
  });
});

describe("账号给了别的团队", () => {
  it("第一环停下，后面四环回到还没开始：方块只有第一格是坏的，没有一格是好的", () => {
    const all = { links: (["reachable", "host", "admitted", "named", "agent"] as const).map((id, at) => ({ id, state: at === 4 ? ("broken" as const) : ("ok" as const), reason: at === 4 ? ("no-claude" as const) : null })), firstNotOk: 4, okCount: 4 };
    const shown = refusedLinksOf(all);
    deepStrictEqual(shown.links.map((link) => link.state), ["broken", "todo", "todo", "todo", "todo"]);
    deepStrictEqual(shown.links.slice(1).map((link) => link.reason), [null, null, null, null]);
    strictEqual(shown.okCount, 0);
    strictEqual(shown.firstNotOk, 0);
  });

  it("接着加一份团队邀请：码不在了也照团队邀请走；在团队里加、一台一台加照旧", () => {
    strictEqual(resumedPathOf("single", true), "team-join");
    strictEqual(resumedPathOf("single", false), "single");
    strictEqual(resumedPathOf("team-add", true), "team-add");
  });
});

describe("建账号的那一段：拼出来的样子", () => {
  it("bash 读得通；中英两份；不合格的团队 id、公钥一律不出；公钥只用校验后重拼的那一行", { skip: process.platform === "win32" }, () => {
    for (const words of [en.cloud.teamAccount.script, zh.cloud.teamAccount.script]) strictEqual(spawnSync("bash", ["-n", "-c", script(TEAM, words)], { env: childEnv() }).status, 0);
    const text = script();
    ok(text.includes(`ACCOUNT=${ACCOUNT}`));
    ok(text.includes(`MARK='Orbita team ${TEAM}'`));
    ok(text.includes(`BLOB='${BLOB}'`));
    for (const bad of ["pv-x", "tm-1", "", "tm-0123456789abcdef'"]) strictEqual(teamAccountScript({ teamId: bad, publicKey: KEY }, W), null, bad);
    strictEqual(teamAccountScript({ teamId: TEAM, publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----" }, W), null);
    const hostile = teamAccountScript({ teamId: TEAM, publicKey: `${BLOB} x' ; reboot` }, W);
    ok(hostile !== null && !hostile.includes("reboot") && hostile.includes(`KEY='${BLOB}'`));
    for (const forbidden of ["usermod", "gpasswd", "sudoers", "visudo", "sshd_config", "ufw", "iptables", "passwd -", "userdel", "rm -rf"]) ok(!text.includes(forbidden), forbidden);
  });

  it("第一件事是清屏（连同回滚）并说一句在给哪个账号做什么，再轮到 sudo 问密码", { skip: process.platform === "win32" }, () => {
    const first = script().split("\n")[0] ?? "";
    strictEqual(first, `[ "\${1:-}" = again ] || printf '\\033[H\\033[2J\\033[3J%s\\n' '${W.start(ACCOUNT)}'`);
    const out = spawnSync("bash", ["-c", `${first}`], { encoding: "utf8", env: childEnv() }).stdout;
    strictEqual(out, `\u001b[H\u001b[2J\u001b[3J${W.start(ACCOUNT)}\n`);
    ok(zh.cloud.teamAccount.script.start(ACCOUNT).includes(ACCOUNT));
  });

  it("终端里那一条：用人自己的登录（端口照带）；一行放不下就折行，每行都在上限之内；解出来就是那段", () => {
    const text = script();
    const posix = teamAccountCommand({ user: "alex", host: "box.example", port: 2200 }, text, "posix");
    ok(posix !== null && fitsTerminalLines(posix));
    ok(posix.startsWith("ssh -t -p 2200 -- alex@box.example \\\n'f=$(mktemp) && echo "), posix);
    strictEqual(teamAccountCommand({ user: "alex", host: "box.example", port: null }, text, "posix")?.startsWith("ssh -t -- alex@box.example "), true);
    const b64 = /echo (\S+) \|/.exec(relayPrepareRemote(text))?.[1] ?? "";
    strictEqual(Buffer.from(b64, "base64").toString("utf8"), text);
    ok(teamAccountCommand({ user: "alex", host: "box.example", port: null }, text, "powershell") !== null);
  });
});

/**
 * 替身：uname / id / getent / useradd / install / chown / stat / sudo 记账，不碰这台机器的账号。
 * 归属记在 state/owner 里（chown、install、useradd 写；sudo -u 之后它新建的东西归那个账号），stat 从那里读 %U、真读 %a
 * （GNU 的 stat -c %a；跑测试的是 macOS 时用 BSD 的 stat -f %Lp，脚本看到的都是 GNU 那样）
 */
interface Bench {
  root: string;
  state: string;
  run: (text: string, env?: Record<string, string>) => { status: number | null; last: string; lines: string[]; out: string };
  file: (text: string, env?: Record<string, string>) => { status: number | null; last: string; out: string };
  calls: () => string[];
  home: (account: string) => string;
  owner: (path: string) => string;
  setOwner: (path: string, who: string) => void;
}

const roots: string[] = [];
after(() => {
  for (const root of roots) {
    try {
      chmodSync(root, 0o755);
    } catch {
      // 已经没了
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const OWNER_OF = 'owner_file() { printf "%s/owner/%s" "$STATE" "$(printf "%s" "$1" | tr "/" "%")"; }';

const STUBS: Record<string, string> = {
  uname: `#!/bin/sh
cat "$STATE/uname" 2>/dev/null || echo Linux
`,
  id: `#!/bin/sh
if [ "$#" -eq 1 ] && [ "$1" = -u ]; then cat "$STATE/uid" 2>/dev/null || echo 0; exit 0; fi
echo "id $*" >> "$STATE/calls"
case "$1" in
  -gn) [ -f "$STATE/users/$2" ] && { echo "$2"; exit 0; }; exit 1 ;;
  -nG) [ -f "$STATE/users/$2" ] && { cat "$STATE/groups-$2" 2>/dev/null || echo "$2"; exit 0; }; exit 1 ;;
esac
exit 1
`,
  getent: `#!/bin/sh
[ "$1" = passwd ] && [ -f "$STATE/users/$2" ] || exit 2
cat "$STATE/users/$2"
`,
  useradd: `#!/bin/sh
${OWNER_OF}
echo "useradd $*" >> "$STATE/calls"
[ -f "$STATE/useradd-fails" ] && exit 1
shell=""; comment=""
while [ "$#" -gt 1 ]; do
  case "$1" in -s) shell="$2"; shift 2 ;; -c) comment="$2"; shift 2 ;; -p) shift 2 ;; *) shift ;; esac
done
echo "$1:x:1001:1001:$comment:$ROOT/home/$1:$shell" > "$STATE/users/$1"
[ -f "$STATE/useradd-half" ] && exit 1
mkdir -p "$ROOT/home/$1" && chmod 755 "$ROOT/home/$1"
printf '%s' "$1" > "$(owner_file "$ROOT/home/$1")"
`,
  install: `#!/bin/sh
${OWNER_OF}
echo "install $*" >> "$STATE/calls"
mode=""; who=""
while [ "$#" -gt 1 ]; do
  case "$1" in -d) shift ;; -m) mode="$2"; shift 2 ;; -o) who="$2"; shift 2 ;; -g) shift 2 ;; *) break ;; esac
done
mkdir -p "$1" && chmod "$mode" "$1" && printf '%s' "$who" > "$(owner_file "$1")"
`,
  chown: `#!/bin/sh
${OWNER_OF}
echo "chown $*" >> "$STATE/calls"
[ -f "$STATE/chown-noop" ] && exit 0
printf '%s' "\${1%%:*}" > "$(owner_file "$2")"
`,
  stat: `#!/bin/sh
${OWNER_OF}
[ "$1" = -c ] || exit 2
fmt="$2"; shift 2; rc=0
for p in "$@"; do
  if [ ! -e "$p" ] && [ ! -L "$p" ]; then echo "stat: cannot statx '$p'" >&2; rc=1; continue; fi
  if /usr/bin/stat -c %a / >/dev/null 2>&1; then mode=$(/usr/bin/stat -c %a "$p"); else mode=$(/usr/bin/stat -f %Lp "$p"); fi
  who=$(cat "$(owner_file "$p")" 2>/dev/null || echo root)
  printf '%s\\n' "$fmt" | sed "s/%a/$mode/; s/%U/$who/"
done
exit $rc
`,
  sudo: `#!/bin/sh
${OWNER_OF}
if [ "$1" = -u ]; then
  echo "sudo -u $2 $3 $4 $5" >> "$STATE/calls"
  who="$2"; shift 3
  [ -f "$STATE/sudo-u-fails" ] && exit 1
  "$@"; rc=$?
  find "$5/.ssh" 2>/dev/null | while read -r p; do f=$(owner_file "$p"); [ -f "$f" ] || printf '%s' "$who" > "$f"; done
  exit $rc
fi
echo "sudo $*" >> "$STATE/calls"
[ -f "$STATE/sudo-exit" ] && exit 1
[ -f "$STATE/uid-sticky" ] || echo 0 > "$STATE/uid"
exec "$@"
`,
};

function bench(): Bench {
  const root = mkdtempSync(join(tmpdir(), "orbita-team-account-"));
  roots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  for (const dir of [bin, join(state, "users"), join(state, "owner"), join(root, "home"), join(root, "me")]) mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  const env = (extra: Record<string, string>): Record<string, string> => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, "me"), STATE: state, ROOT: root, TMPDIR: root, SUDO_USER: "alex", ...extra });
  const ownerFile = (path: string): string => join(state, "owner", path.replaceAll("/", "%"));
  const lastOf = (stdout: string): string[] => stdout.split(/\r?\n/).filter((line) => line !== "");
  return {
    root,
    state,
    run: (text, extra = {}) => {
      const done = spawnSync("bash", ["-c", text], { encoding: "utf8", env: env(extra), timeout: 20_000 });
      const lines = lastOf(done.stdout);
      return { status: done.status, last: lines.at(-1) ?? "", lines, out: done.stdout + done.stderr };
    },
    file: (text, extra = {}) => {
      const path = join(root, "team-account.sh");
      writeFileSync(path, text);
      const done = spawnSync("bash", [path], { encoding: "utf8", env: env(extra), timeout: 20_000 });
      return { status: done.status, last: lastOf(done.stdout).at(-1) ?? "", out: done.stdout + done.stderr };
    },
    calls: () => (existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("id ")) : []),
    home: (account) => join(root, "home", account),
    owner: (path) => (existsSync(ownerFile(path)) ? readFileSync(ownerFile(path), "utf8") : "root"),
    setOwner: (path, who) => writeFileSync(ownerFile(path), who),
  };
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    const info = lstatSync(at);
    out[at] = `${(info.mode & 0o7777).toString(8)}:${String(info.mtimeMs)}:${info.isFile() ? readFileSync(at, "utf8") : ""}`;
    if (info.isDirectory()) for (const name of readdirSync(at)) walk(join(at, name));
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

const mode = (path: string): number => statSync(path).mode & 0o777;
const doneLine = (state: string): string => `orbita-team-account: ok ${ACCOUNT} ${state} home=700 ssh=700 keys=600`;

function ours(b: Bench, homeMode = 0o700): string {
  const home = b.home(ACCOUNT);
  writeFileSync(join(b.state, "users", ACCOUNT), `${ACCOUNT}:x:1001:1001:Orbita team ${TEAM}:${home}:/bin/bash\n`);
  mkdirSync(home, { recursive: true });
  chmodSync(home, homeMode);
  b.setOwner(home, ACCOUNT);
  return home;
}

describe("建账号的那一段：真跑一遍（替身、临时目录）", { skip: process.platform === "win32" }, () => {
  it("第一次：建账号（备注是团队标记、能登录的 shell、没有密码、带家目录），家目录 700、.ssh 700、钥匙 600 都归它；倒数第二行一句话，最后一行认得", () => {
    const b = bench();
    const first = b.run(script());
    strictEqual(first.status, 0, first.out);
    strictEqual(first.last, doneLine("new"));
    strictEqual(first.lines.at(-2), W.new(ACCOUNT));
    deepStrictEqual(teamAccountResultOf(first.out, ACCOUNT), { kind: "ok", state: "new" });
    const calls = b.calls();
    ok(calls.some((call) => new RegExp(`^useradd -m -s /bin/(ba)?sh -c Orbita team ${TEAM} -p \\* ${ACCOUNT}$`).test(call)), calls.join("\n"));
    const home = b.home(ACCOUNT);
    strictEqual(mode(home), 0o700);
    strictEqual(mode(join(home, ".ssh")), 0o700);
    strictEqual(mode(join(home, ".ssh", "authorized_keys")), 0o600);
    strictEqual(readFileSync(join(home, ".ssh", "authorized_keys"), "utf8"), `${KEY}\n`);
    for (const path of [home, join(home, ".ssh"), join(home, ".ssh", "authorized_keys")]) strictEqual(b.owner(path), ACCOUNT, path);
    ok(calls.some((call) => call === `sudo -u ${ACCOUNT} -- sh -c`), calls.join("\n"));
    deepStrictEqual(
      calls.map((call) => call.split(" ")[0]).filter((name) => name !== "sudo" && name !== "useradd" && name !== "chown" && name !== "install"),
      [],
    );
  });

  it("第二次：什么都不改（不建账号、家目录里字节与时间不变）；最后一行说 same", () => {
    const b = bench();
    strictEqual(b.run(script()).status, 0);
    const before = snapshot(b.home(ACCOUNT));
    writeFileSync(join(b.state, "calls"), "");
    const second = b.run(script());
    strictEqual(second.status, 0, second.out);
    strictEqual(second.last, doneLine("same"));
    strictEqual(second.lines.at(-2), W.same(ACCOUNT));
    deepStrictEqual(snapshot(b.home(ACCOUNT)), before);
    ok(!b.calls().some((call) => call.startsWith("useradd") || call.startsWith("chown") || call.startsWith("install")), b.calls().join("\n"));
  });

  it("同名账号已经在、备注不是这个团队的（别的团队、别人的、空的）：什么都不改，说名字被占了", () => {
    for (const comment of ["", "Alex", "Orbita team tm-ffffffffffffffff", "Orbita relay"]) {
      const b = bench();
      const home = b.home(ACCOUNT);
      mkdirSync(home, { recursive: true });
      chmodSync(home, 0o755);
      writeFileSync(join(b.state, "users", ACCOUNT), `${ACCOUNT}:x:1001:1001:${comment}:${home}:/bin/bash\n`);
      const before = snapshot(home);
      const done = b.run(script());
      strictEqual(done.status, 1, comment);
      strictEqual(done.last, `orbita-team-account: fail taken ${ACCOUNT}`, comment);
      strictEqual(done.lines.at(-2), W.failed.taken(ACCOUNT));
      deepStrictEqual(snapshot(home), before, comment);
      deepStrictEqual(b.calls(), [], comment);
    }
  });

  it("另一个团队：另一个账号名，互不相干；两个家目录都只有自己能进", () => {
    const b = bench();
    strictEqual(b.run(script()).status, 0);
    const other = "tm-fedcba9876543210";
    const done = b.run(script(other));
    strictEqual(done.last, "orbita-team-account: ok orbita-fedcba98 new home=700 ssh=700 keys=600", done.out);
    strictEqual(mode(b.home(ACCOUNT)), 0o700);
    strictEqual(mode(b.home("orbita-fedcba98")), 0o700);
    strictEqual(b.owner(b.home("orbita-fedcba98")), "orbita-fedcba98");
  });

  it("不是 Linux：一步不做，连 sudo 都不问", () => {
    const b = bench();
    writeFileSync(join(b.state, "uname"), "Darwin\n");
    writeFileSync(join(b.state, "uid"), "501");
    const done = b.file(script());
    strictEqual(done.status, 1);
    strictEqual(done.last, `orbita-team-account: fail not-linux ${ACCOUNT}`);
    deepStrictEqual(b.calls(), []);
  });

  it("不是 root 跑起来的：先 sudo true，成了以 root 重跑；sudo 不成、sudo 之后还不是 root：停在开头，什么都不碰", () => {
    const yes = bench();
    writeFileSync(join(yes.state, "uid"), "1000");
    const run1 = yes.file(script());
    strictEqual(run1.last, doneLine("new"), run1.out);
    deepStrictEqual(yes.calls().slice(0, 2).map((call) => call.split(" ").slice(0, 2).join(" ")), ["sudo true", "sudo bash"]);
    for (const flag of ["sudo-exit", "uid-sticky"]) {
      const no = bench();
      writeFileSync(join(no.state, "uid"), "1000");
      writeFileSync(join(no.state, flag), "");
      const done = no.file(script());
      strictEqual(done.status, 1, flag);
      strictEqual(done.last, `orbita-team-account: fail root ${ACCOUNT}`, flag);
      ok(!no.calls().some((call) => call.startsWith("useradd")), flag);
      strictEqual(existsSync(no.home(ACCOUNT)), false, flag);
    }
  });

  it("sudo 进来的人登录用的就是这个账号：一步不做", () => {
    const b = bench();
    const done = b.run(script(), { SUDO_USER: ACCOUNT });
    strictEqual(done.last, `orbita-team-account: fail same ${ACCOUNT}`);
    deepStrictEqual(b.calls(), []);
  });

  it("没有 useradd：不建，说清楚", () => {
    const b = bench();
    rmSync(join(b.root, "bin", "useradd"));
    ok(!existsSync("/usr/bin/useradd") && !existsSync("/bin/useradd"));
    const done = b.run(script());
    strictEqual(done.last, `orbita-team-account: fail no-useradd ${ACCOUNT}`);
    strictEqual(existsSync(b.home(ACCOUNT)), false);
  });

  it("建账号没成：不往下做；建了账号、家目录没建出来就停的：下一次认得是这个团队的，补上家目录，说 fixed", () => {
    const b = bench();
    writeFileSync(join(b.state, "useradd-fails"), "");
    strictEqual(b.run(script()).last, `orbita-team-account: fail create ${ACCOUNT}`);
    ok(!b.calls().some((call) => call.startsWith("sudo -u") || call.startsWith("install")));
    const half = bench();
    writeFileSync(join(half.state, "useradd-half"), "");
    strictEqual(half.run(script()).last, `orbita-team-account: fail create ${ACCOUNT}`);
    rmSync(join(half.state, "useradd-half"));
    writeFileSync(join(half.state, "calls"), "");
    const again = half.run(script());
    strictEqual(again.last, doneLine("fixed"), again.out);
    strictEqual(again.lines.at(-2), W.fixed(ACCOUNT));
    ok(!half.calls().some((call) => call.startsWith("useradd")));
    ok(half.calls().some((call) => call.startsWith("install -d -m 700 -o")));
    strictEqual(mode(half.home(ACCOUNT)), 0o700);
  });

  it("放钥匙那步停了（账号已经建了）：这一次不说好；下一次接着做完，说 fixed", () => {
    const b = bench();
    writeFileSync(join(b.state, "sudo-u-fails"), "");
    const first = b.run(script());
    strictEqual(first.status, 1);
    strictEqual(first.last, `orbita-team-account: fail key ${ACCOUNT}`);
    deepStrictEqual(teamAccountResultOf(first.out, ACCOUNT), { kind: "failed", failure: "key" });
    ok(b.calls().some((call) => call.startsWith("useradd")));
    rmSync(join(b.state, "sudo-u-fails"));
    writeFileSync(join(b.state, "calls"), "");
    const again = b.run(script());
    strictEqual(again.last, doneLine("fixed"), again.out);
    ok(!b.calls().some((call) => call.startsWith("useradd")));
    strictEqual(readFileSync(join(b.home(ACCOUNT), ".ssh", "authorized_keys"), "utf8"), `${KEY}\n`);
  });

  it("这个团队的账号家目录被改成 755、归属不对：改回 700、归它，说 fixed", () => {
    const b = bench();
    const home = ours(b, 0o755);
    b.setOwner(home, "root");
    const done = b.run(script());
    strictEqual(done.last, doneLine("fixed"), done.out);
    strictEqual(mode(home), 0o700);
    strictEqual(b.owner(home), ACCOUNT);
  });

  it("钥匙文件里别的行一行不少；这把钥匙已经在（哪怕带选项、换了备注）就不重复；末尾没换行的先补一个；权限不对改回 600", () => {
    const b = bench();
    const home = ours(b);
    mkdirSync(join(home, ".ssh"), { mode: 0o755 });
    const ak = join(home, ".ssh", "authorized_keys");
    writeFileSync(ak, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP7x teammate");
    chmodSync(ak, 0o644);
    b.setOwner(join(home, ".ssh"), ACCOUNT);
    b.setOwner(ak, ACCOUNT);
    strictEqual(b.run(script()).last, doneLine("fixed"));
    strictEqual(readFileSync(ak, "utf8"), `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP7x teammate\n${KEY}\n`);
    strictEqual(mode(ak), 0o600);
    strictEqual(mode(join(home, ".ssh")), 0o700);
    writeFileSync(ak, `no-pty ${BLOB} another-comment\n`);
    strictEqual(b.run(script()).last, doneLine("same"));
    strictEqual(readFileSync(ak, "utf8"), `no-pty ${BLOB} another-comment\n`);
    writeFileSync(ak, `# ${KEY}\n`);
    strictEqual(b.run(script()).last, doneLine("fixed"));
    strictEqual(readFileSync(ak, "utf8"), `# ${KEY}\n${KEY}\n`);
  });

  it("团队账号里的 .ssh 被换成软链：不跟过去，停下；软链指着的地方一个字节不动", { skip: NO_SYMLINKS }, () => {
    const b = bench();
    const home = ours(b);
    const elsewhere = join(b.root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "authorized_keys"), "untouched\n");
    chmodSync(join(elsewhere, "authorized_keys"), 0o644);
    symlinkSync(elsewhere, join(home, ".ssh"));
    const before = snapshot(elsewhere);
    const done = b.run(script());
    strictEqual(done.last, `orbita-team-account: fail key ${ACCOUNT}`);
    deepStrictEqual(snapshot(elsewhere), before);
  });

  it("钥匙文件被换成指向家目录外的软链：不跟过去，停下；软链指着的文件一个字节、权限都不动", { skip: NO_SYMLINKS }, () => {
    for (const holds of [false, true]) {
      const b = bench();
      const home = ours(b);
      mkdirSync(join(home, ".ssh"), { mode: 0o700 });
      b.setOwner(join(home, ".ssh"), ACCOUNT);
      const elsewhere = join(b.root, "elsewhere");
      mkdirSync(elsewhere);
      const target = join(elsewhere, "keys");
      writeFileSync(target, holds ? `${KEY}\n` : "untouched\n");
      chmodSync(target, 0o644);
      symlinkSync(target, join(home, ".ssh", "authorized_keys"));
      const before = snapshot(elsewhere);
      const done = b.run(script());
      strictEqual(done.last, `orbita-team-account: fail key ${ACCOUNT}`, `${String(holds)}\n${done.out}`);
      deepStrictEqual(snapshot(elsewhere), before, String(holds));
      ok(lstatSync(join(home, ".ssh", "authorized_keys")).isSymbolicLink(), String(holds));
    }
  });

  it("钥匙已经在、只是钥匙文件是 644：内容不动，改回 600，说 fixed", () => {
    const b = bench();
    const home = ours(b);
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    const ak = join(home, ".ssh", "authorized_keys");
    writeFileSync(ak, `${KEY}\n`);
    chmodSync(ak, 0o644);
    b.setOwner(join(home, ".ssh"), ACCOUNT);
    b.setOwner(ak, ACCOUNT);
    const done = b.run(script());
    strictEqual(done.last, doneLine("fixed"), done.out);
    strictEqual(mode(ak), 0o600);
    strictEqual(readFileSync(ak, "utf8"), `${KEY}\n`);
  });

  it("家目录是软链：不跟过去，停下；软链指着的目录里什么都没建、权限不动", { skip: NO_SYMLINKS }, () => {
    const b = bench();
    const elsewhere = join(b.root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    chmodSync(elsewhere, 0o755);
    const home = b.home(ACCOUNT);
    symlinkSync(elsewhere, home);
    writeFileSync(join(b.state, "users", ACCOUNT), `${ACCOUNT}:x:1001:1001:Orbita team ${TEAM}:${home}:/bin/bash\n`);
    const before = snapshot(elsewhere);
    const done = b.run(script());
    strictEqual(done.last, `orbita-team-account: fail home ${ACCOUNT}`, done.out);
    deepStrictEqual(snapshot(elsewhere), before);
    ok(!b.calls().some((call) => call.startsWith("sudo -u") || call.startsWith("chown") || call.startsWith("install")), b.calls().join("\n"));
  });

  it("最后一查没过（归属没改成）：不说好", () => {
    const b = bench();
    const home = ours(b);
    b.setOwner(home, "root");
    writeFileSync(join(b.state, "chown-noop"), "");
    const done = b.run(script());
    strictEqual(done.last, `orbita-team-account: fail check ${ACCOUNT}`, done.out);
    deepStrictEqual(teamAccountResultOf(done.out, ACCOUNT), { kind: "failed", failure: "check" });
  });

  it("账号落在能 sudo 的组里：不说好（组一个都不改）", () => {
    for (const group of ["sudo", "wheel", "admin"]) {
      const b = bench();
      ours(b);
      writeFileSync(join(b.state, `groups-${ACCOUNT}`), `${ACCOUNT} ${group}\n`);
      strictEqual(b.run(script()).last, `orbita-team-account: fail sudo-group ${ACCOUNT}`, group);
    }
    const fine = bench();
    ours(fine);
    writeFileSync(join(fine.state, `groups-${ACCOUNT}`), `${ACCOUNT} sudoku users\n`);
    strictEqual(fine.run(script()).last, doneLine("fixed"));
  });

  it("不碰 sudo 进来的人自己的家目录；中文那几句同样在倒数第二行", () => {
    const b = bench();
    const mine = join(b.root, "home", "alex", ".ssh");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "authorized_keys"), "ssh-ed25519 AAAA mine\n");
    const before = snapshot(join(b.root, "home", "alex"));
    const done = b.run(script(TEAM, zh.cloud.teamAccount.script));
    strictEqual(done.last, doneLine("new"));
    strictEqual(done.lines.at(-2), zh.cloud.teamAccount.script.new(ACCOUNT));
    deepStrictEqual(snapshot(join(b.root, "home", "alex")), before);
    ok(!script().includes("SUDO_USER\"/") && !script().includes("~"));
  });
});
