/**
 * 邀请码在互联电脑那一头：真的助手源码，HOME 恒为 test-rig 在 TMPDIR 下新建的目录（这台机器真的 ~/.ssh 与 ~/.orbita-shared 碰不到）。
 * sshd 的那一步由 runForced 扮演：从 authorized_keys 里那一行取出 command="…"，照 sshd 的做法交给 sh -c 跑、stdin 是公钥。
 * 真 sshd 认不认这一行、restrict 有没有生效不在这里证（没有 ssh 连接）。
 */
import { realpathSync } from "node:fs";
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, readFile, rm, stat, writeFile, mkdir, readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { inviteKeyPair } from "./invite-keys.ts";
import { POSIX_ONLY, makeTestRig, testPersonId, type TestRig } from "./test-rig.ts";

let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const MANAGER = testPersonId("a");
const INVITER = testPersonId("b");
const MEMBER = testPersonId("c");

const OTHER_LINES = [
  "# keep me exactly\n",
  `from="10.0.0.0/8",no-pty ${inviteKeyPair(secretOf(201)).publicLine} ops@box\n`,
  `${inviteKeyPair(secretOf(202)).publicLine}\n`,
  "\n",
];

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

beforeEach(async () => {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
  assert.ok(home.startsWith(realpathSync(tmpdir())) && !home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${home}`);
  helperPath = await ensureHelper(rig.exec, "local");
  await call("name-set", { identityId: MANAGER, name: "Alex" });
  await call("name-set", { identityId: INVITER, name: "Sam" });
  await call("name-set", { identityId: MEMBER, name: "Kai" });
  await call("mark-set", { identityId: MANAGER, personId: INVITER, mark: "invite", value: true });
  await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
  await writeFile(akPath(), OTHER_LINES.join(""), { mode: 0o600 });
});

after(async () => {
  for (const each of rigs) await each.cleanup();
});

function akPath(): string {
  return join(home, ".ssh", "authorized_keys");
}

function parseReply(stdout: string): Reply {
  const line = stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  return JSON.parse(line) as Reply;
}

async function call(cmd: string, args: Record<string, unknown>): Promise<Reply> {
  assert.ok(rig !== null);
  const result = await rig.exec({ target: "local", command: helperCommand(helperPath), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
  try {
    return parseReply(result.stdout);
  } catch {
    throw new Error(`helper printed no JSON: ${result.stdout}\n${result.stderr}`);
  }
}

function dataOf(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return reply.data as Record<string, unknown>;
}

function secretOf(seed: number): Uint8Array {
  return Uint8Array.from({ length: 16 }, (_v, i) => (seed * 31 + i * 7) & 0xff);
}

/** 被邀请方自己的公钥（形状真实即可） */
function ownKey(seed: number, comment = ""): string {
  const line = inviteKeyPair(secretOf(100 + seed)).publicLine;
  return comment === "" ? line : `${line} ${comment}`;
}

async function createInvite(identityId = MANAGER, seed = 1): Promise<{ id: string; expiresAt: number; publicLine: string }> {
  const { publicLine } = inviteKeyPair(secretOf(seed));
  const reply = await call("invite-create", { identityId, key: publicLine });
  const data = dataOf(reply);
  const invite = data["invite"] as { id: string; expiresAt: number };
  return { ...invite, publicLine };
}

async function lines(): Promise<string[]> {
  return (await readFile(akPath(), "utf8")).split("\n");
}

async function inviteLineOf(id: string): Promise<string | undefined> {
  return (await lines()).find((line) => line.includes(`--enrol ${id}"`));
}

/** sshd 的做法：取出 command="…" 里的值（\" 还原成 "），交给账号的 shell 跑；客户端要跑什么都在 SSH_ORIGINAL_COMMAND 里、不被理会 */
async function runForced(line: string, stdin: string, original = "cat ~/.ssh/authorized_keys; touch $HOME/pwned"): Promise<{ code: number | null; reply: Reply; stdout: string }> {
  const match = /^restrict,command="((?:[^"\\]|\\.)*)" /.exec(line);
  assert.ok(match !== null, `not a forced-command line: ${line}`);
  const command = (match[1] ?? "").replace(/\\(.)/g, "$1");
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { env: { HOME: home, PATH: "/usr/bin:/bin", SSH_ORIGINAL_COMMAND: original } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, reply: parseReply(stdout), stdout });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

async function invitesFile(): Promise<{ invites: Record<string, unknown>[] }> {
  return JSON.parse(await readFile(join(home, ".orbita-shared", "invites.json"), "utf8")) as { invites: Record<string, unknown>[] };
}

async function setExpiry(id: string, expiresAt: number): Promise<void> {
  const file = await invitesFile();
  for (const entry of file.invites) if (entry["id"] === id) entry["expiresAt"] = expiresAt;
  await writeFile(join(home, ".orbita-shared", "invites.json"), JSON.stringify(file), { mode: 0o600 });
}

function untouched(after: string): void {
  for (const line of OTHER_LINES) assert.ok(after.includes(line), `a line that is not ours changed or went away: ${JSON.stringify(line)}`);
  assert.ok(after.startsWith(OTHER_LINES.join("")), "the lines before ours must stay byte for byte, in order");
}

describe("邀请码：发出去", { skip: POSIX_ONLY }, () => {
  test("authorized_keys 里写的就是这一行：restrict + 固定命令 + 临时公钥；别的行逐字节不动；记一条 open、24 小时", async () => {
    const before = Date.now();
    const invite = await createInvite();
    assert.match(invite.id, /^[0-9a-f]{32}$/);
    // 整秒：与码里的到期时刻（Unix 秒）一致
    assert.equal(invite.expiresAt % 1000, 0);
    assert.ok(invite.expiresAt >= Math.floor((before + 24 * 3600_000) / 1000) * 1000 && invite.expiresAt <= Date.now() + 24 * 3600_000);
    const line = await inviteLineOf(invite.id);
    assert.equal(line, `restrict,command="python3 \\"$HOME/.orbita-shared/bin/invite-enrol.py\\" --enrol ${invite.id}" ${invite.publicLine} orbita-invite-${invite.id}`);
    untouched(await readFile(akPath(), "utf8"));
    const file = await invitesFile();
    assert.equal(file.invites.length, 1);
    assert.equal(file.invites[0]?.["state"], "open");
    assert.equal(file.invites[0]?.["key"], invite.publicLine);
    assert.equal("by" in (file.invites[0] ?? {}), false, "who sent it is not recorded");
  });

  test("登记命令装在固定的名字下，内容就是助手本身，0600", async () => {
    await createInvite();
    const installed = join(home, ".orbita-shared", "bin", "invite-enrol.py");
    const helperOnDisk = join(home, ".orbita-shared", "bin", (await readdir(join(home, ".orbita-shared", "bin"))).find((n) => /^helper-[0-9a-f]{12}\.py$/.test(n)) ?? "");
    assert.equal(await readFile(installed, "utf8"), await readFile(helperOnDisk, "utf8"));
    assert.equal((await stat(installed)).mode & 0o777, 0o600);
  });

  test("管理员、可以邀请的人能发；普通成员与还没起名的拒（not-allowed / no-identity），什么都不写", async () => {
    await createInvite(MANAGER, 1);
    await createInvite(INVITER, 2);
    const before = await readFile(akPath(), "utf8");
    const member = await call("invite-create", { identityId: MEMBER, key: inviteKeyPair(secretOf(3)).publicLine });
    assert.equal(member.error?.code, "not-allowed");
    const stranger = await call("invite-create", { identityId: testPersonId("f"), key: inviteKeyPair(secretOf(4)).publicLine });
    assert.equal(stranger.error?.code, "no-identity");
    assert.equal(await readFile(akPath(), "utf8"), before);
  });

  test("只收光秃秃的一把 ssh-ed25519：带注释、带选项、别的类型、坏的都拒", async () => {
    const base = inviteKeyPair(secretOf(5)).publicLine;
    const rsa = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC7";
    for (const key of [`${base} hello`, `restrict ${base}`, rsa, "ssh-ed25519 AAAA", "", 42]) {
      const reply = await call("invite-create", { identityId: MANAGER, key });
      assert.equal(reply.error?.code, "invalid", String(key));
    }
    assert.equal((await lines()).some((line) => line.includes("--enrol")), false);
  });

  test("probe 列出还开着的邀请（id 与到期时刻），按到期先后", async () => {
    const first = await createInvite(MANAGER, 1);
    const second = await createInvite(INVITER, 2);
    const probe = dataOf(await call("probe", { identityId: MANAGER }));
    assert.deepEqual(probe["invites"], [
      { id: first.id, expiresAt: first.expiresAt },
      { id: second.id, expiresAt: second.expiresAt },
    ].sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1)));
  });
});

describe("邀请码：用（sshd 只跑那条固定命令）", { skip: POSIX_ONLY }, () => {
  test("登记成功：补上一行普通的公钥、删掉临时钥那一行，别的行逐字节不动，文件权限不变，记成 used", async () => {
    await chmod(akPath(), 0o640);
    const invite = await createInvite();
    const line = await inviteLineOf(invite.id);
    assert.ok(line !== undefined);
    const mine = ownKey(1, "kai@laptop");
    const { reply } = await runForced(line, `${mine}\n`);
    assert.deepEqual(reply, { ok: true, data: { enrolled: true, added: true } });
    const after = await readFile(akPath(), "utf8");
    untouched(after);
    assert.ok(after.endsWith(`${mine}\n`), "the new key is a plain line at the end");
    assert.equal(after.includes(invite.publicLine), false, "the temporary key line is gone");
    assert.equal((await stat(akPath())).mode & 0o777, 0o640);
    assert.equal((await invitesFile()).invites[0]?.["state"], "used");
  });

  test("客户端要跑什么都不理：SSH_ORIGINAL_COMMAND 里的东西没有被执行", async () => {
    const invite = await createInvite();
    const line = (await inviteLineOf(invite.id)) ?? "";
    const { reply, stdout } = await runForced(line, `${ownKey(2)}\n`);
    assert.equal(reply.ok, true);
    assert.equal(stdout.includes("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqq"), false);
    await assert.rejects(stat(join(home, "pwned")));
  });

  test("第二次用同一份：used，authorized_keys 不再变", async () => {
    const invite = await createInvite();
    const line = (await inviteLineOf(invite.id)) ?? "";
    assert.equal((await runForced(line, `${ownKey(1)}\n`)).reply.ok, true);
    const before = await readFile(akPath(), "utf8");
    const second = await runForced(line, `${ownKey(2)}\n`);
    assert.equal(second.reply.error?.code, "used");
    assert.notEqual(second.code, 0);
    assert.equal(await readFile(akPath(), "utf8"), before);
  });

  test("两个人同时拿同一份来：恰好一个成，另一个 used；authorized_keys 里只多了成的那一把", async () => {
    for (let round = 0; round < 3; round += 1) {
      await writeFile(akPath(), OTHER_LINES.join(""), { mode: 0o600 });
      const invite = await createInvite(MANAGER, 10 + round);
      const line = (await inviteLineOf(invite.id)) ?? "";
      const a = ownKey(20 + round * 2);
      const b = ownKey(21 + round * 2);
      const results = await Promise.all([runForced(line, `${a}\n`), runForced(line, `${b}\n`)]);
      const winners = results.filter((r) => r.reply.ok);
      assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.reply)));
      assert.equal(results.find((r) => !r.reply.ok)?.reply.error?.code, "used");
      const after = await readFile(akPath(), "utf8");
      assert.equal([a, b].filter((key) => after.includes(key)).length, 1);
      untouched(after);
    }
  });

  test("把临时公钥（这一份的、或另一份邀请的）报上来登记：拒，什么都不写", async () => {
    const invite = await createInvite(MANAGER, 1);
    const other = await createInvite(MANAGER, 2);
    const line = (await inviteLineOf(invite.id)) ?? "";
    for (const key of [invite.publicLine, other.publicLine]) {
      const before = await readFile(akPath(), "utf8");
      const { reply } = await runForced(line, `${key}\n`);
      assert.equal(reply.error?.code, "invalid");
      assert.equal(await readFile(akPath(), "utf8"), before);
    }
    assert.equal((await invitesFile()).invites.find((e) => e["id"] === invite.id)?.["state"], "open");
  });
});

describe("邀请码：报上来的公钥逐条校验，不合格就什么都不写", { skip: POSIX_ONLY }, () => {
  const good = ownKey(7);
  const body = good.split(" ")[1] ?? "";
  const refusals: [string, string][] = [
    ["两行", `${good}\n${ownKey(8)}\n`],
    ["行末带 CR", `${good}\r\n`],
    ["结尾多了一行空行", `${good}\n\n`],
    ["带选项", `command="sh" ${good}\n`],
    ["带 restrict 选项", `restrict ${good}\n`],
    ["不认得的类型", `ssh-dss ${body}\n`],
    ["本体不是 base64", `ssh-ed25519 ${body.slice(0, -4)}!!!!\n`],
    ["本体长度不是 4 的倍数", `ssh-ed25519 ${body.slice(0, -1)}\n`],
    ["本体里的类型与开头不符", `ssh-rsa ${body}\n`],
    ["ed25519 本体不是 32 字节", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAEAAAAAAAAAAAAAAAAAAAAAA=\n"],
    ["备注里有引号", `${good} "x"\n`],
    ["备注里有分号", `${good} a;b\n`],
    ["备注里有制表符", `${good}\tx\n`],
    ["两个空格", `ssh-ed25519  ${body}\n`],
    ["备注太长", `${good} ${"x".repeat(101)}\n`],
    ["不是 ASCII", `${good} 名字\n`],
    ["控制字符", `${good}\u0001\n`],
    ["空的", ""],
    ["私钥", "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n"],
    ["太长", `ssh-ed25519 ${"A".repeat(17000)}\n`],
  ];
  for (const [what, stdin] of refusals) {
    test(`拒：${what}`, async () => {
      const invite = await createInvite();
      const line = (await inviteLineOf(invite.id)) ?? "";
      const before = await readFile(akPath(), "utf8");
      const { reply } = await runForced(line, stdin);
      assert.equal(reply.ok, false);
      assert.equal(reply.error?.code, "invalid", JSON.stringify(reply));
      assert.equal(await readFile(akPath(), "utf8"), before);
      assert.equal((await invitesFile()).invites[0]?.["state"], "open");
    });
  }

  test("收：没有备注、带普通备注、末尾不带换行", async () => {
    for (const [index, stdin] of [`${ownKey(30)}\n`, `${ownKey(31, "kai@laptop-2")}\n`, ownKey(32)].entries()) {
      const invite = await createInvite(MANAGER, 40 + index);
      const { reply } = await runForced((await inviteLineOf(invite.id)) ?? "", stdin);
      assert.equal(reply.ok, true, `${stdin}: ${JSON.stringify(reply)}`);
    }
  });
});

describe("邀请码：到期、撤回、收拾", { skip: POSIX_ONLY }, () => {
  test("到了期：登记命令说 expired、什么都不写；助手下一次运行（随便哪个命令）删掉那一行、记成 expired", async () => {
    const invite = await createInvite();
    const line = (await inviteLineOf(invite.id)) ?? "";
    await setExpiry(invite.id, Date.now() - 1);
    const { reply } = await runForced(line, `${ownKey(1)}\n`);
    assert.equal(reply.error?.code, "expired");
    assert.equal((await readFile(akPath(), "utf8")).includes(ownKey(1)), false);
    assert.equal(await inviteLineOf(invite.id), undefined, "the enrol run itself sweeps first");
    await writeFile(akPath(), `${OTHER_LINES.join("")}${line}\n`, { mode: 0o600 });
    await call("whoami", { identityId: MANAGER });
    assert.equal(await inviteLineOf(invite.id), undefined);
    untouched(await readFile(akPath(), "utf8"));
    assert.equal((await invitesFile()).invites[0]?.["state"], "expired");
    assert.deepEqual(dataOf(await call("probe", { identityId: MANAGER }))["invites"], []);
  });

  test("还差一点到期：照样能用", async () => {
    const invite = await createInvite();
    await setExpiry(invite.id, Date.now() + 5_000);
    const { reply } = await runForced((await inviteLineOf(invite.id)) ?? "", `${ownKey(1)}\n`);
    assert.equal(reply.ok, true);
  });

  test("到期的边界：expiresAt 前 1 毫秒还开着，等于 expiresAt 就关了（按助手里的同一条判断）", async () => {
    const script = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)",
      "e = {'v': 1, 'id': 'a' * 32, 'key': sys.argv[2], 'createdAt': 1, 'expiresAt': 1000, 'state': 'open'}",
      "print(json.dumps([h.invite_is_open(dict(e), 999), h.invite_is_open(dict(e), 1000), h.invite_is_open(dict(e), 1001)]))",
    ].join("\n");
    const file = join(home, ".orbita-shared", "bin", (await readdir(join(home, ".orbita-shared", "bin"))).find((n) => n.startsWith("helper-")) ?? "");
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn("python3", ["-c", script, file, inviteKeyPair(secretOf(9)).publicLine], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", () => resolve(text.trim()));
    });
    assert.equal(out, "[true, false, false]");
  });

  test("撤回：状态与那一行一起去掉，别的行不动；撤回之后登记命令说 withdrawn；再撤一次什么都不做", async () => {
    const keep = await createInvite(MANAGER, 1);
    const gone = await createInvite(MANAGER, 2);
    const goneLine = (await inviteLineOf(gone.id)) ?? "";
    const reply = dataOf(await call("invite-withdraw", { identityId: INVITER, inviteId: gone.id }));
    assert.deepEqual(reply["invites"], [{ id: keep.id, expiresAt: keep.expiresAt }]);
    assert.equal(await inviteLineOf(gone.id), undefined);
    assert.ok((await inviteLineOf(keep.id)) !== undefined);
    untouched(await readFile(akPath(), "utf8"));
    // 撤回之前已经登录进来、还没登记的那一位
    const late = await runForced(goneLine, `${ownKey(3)}\n`);
    assert.equal(late.reply.error?.code, "withdrawn");
    assert.equal((await readFile(akPath(), "utf8")).includes(ownKey(3)), false);
    assert.equal(dataOf(await call("invite-withdraw", { identityId: MANAGER, inviteId: gone.id }))["invites"] instanceof Array, true);
  });

  test("普通成员撤不了；id 不合格的拒", async () => {
    const invite = await createInvite();
    assert.equal((await call("invite-withdraw", { identityId: MEMBER, inviteId: invite.id })).error?.code, "not-allowed");
    assert.equal((await call("invite-withdraw", { identityId: MANAGER, inviteId: "x" })).error?.code, "invalid");
    assert.ok((await inviteLineOf(invite.id)) !== undefined);
  });

  test("没有记录指着的邀请行（写记录失败留下的）：助手下一次运行删掉；登记命令对它说 not-found", async () => {
    const orphan = "f".repeat(32);
    const line = `restrict,command="python3 \\"$HOME/.orbita-shared/bin/invite-enrol.py\\" --enrol ${orphan}" ${inviteKeyPair(secretOf(9)).publicLine} orbita-invite-${orphan}`;
    await createInvite();
    const ran = await runForced(line, `${ownKey(1)}\n`);
    assert.equal(ran.reply.error?.code, "not-found");
    await writeFile(akPath(), `${OTHER_LINES.join("")}${line}\n`, { mode: 0o600 });
    await call("whoami", { identityId: MANAGER });
    assert.equal(await inviteLineOf(orphan), undefined);
    untouched(await readFile(akPath(), "utf8"));
  });

  test("没有 invites.json 时，助手每次运行不建它、不碰 authorized_keys", async () => {
    const before = await stat(akPath());
    await call("whoami", { identityId: MANAGER });
    await assert.rejects(stat(join(home, ".orbita-shared", "invites.json")));
    assert.equal((await stat(akPath())).mtimeMs, before.mtimeMs);
  });
});

describe("邀请码：发出之后助手升级了", { skip: POSIX_ONLY }, () => {
  test("发邀请的那份 helper-<哈希>.py 没了、换了一份新的助手：那一行照样能用", async () => {
    const invite = await createInvite();
    const bin = join(home, ".orbita-shared", "bin");
    for (const name of await readdir(bin)) if (name.startsWith("helper-")) await rm(join(bin, name));
    assert.ok(rig !== null);
    const newer = await ensureHelper(rig.exec, "local", `${await readFile(join(bin, "invite-enrol.py"), "utf8")}\n# a newer helper\n`);
    assert.notEqual(newer, helperPath);
    helperPath = newer;
    await call("whoami", { identityId: MANAGER });
    const { reply } = await runForced((await inviteLineOf(invite.id)) ?? "", `${ownKey(1)}\n`);
    assert.equal(reply.ok, true);
  });

  test("还有开着的邀请、登记命令的文件却不在了：助手下一次运行补上", async () => {
    await createInvite();
    const installed = join(home, ".orbita-shared", "bin", "invite-enrol.py");
    await rm(installed);
    await call("whoami", { identityId: MANAGER });
    assert.ok((await stat(installed)).isFile());
  });
});

describe("别的行一个字节都不动：首尾空白、制表符、CRLF、最后一行没换行", { skip: POSIX_ONLY }, () => {
  const TRICKY = [
    "  # indented comment with trailing spaces   \n",
    `\t${inviteKeyPair(secretOf(203)).publicLine} tabbed\t\n`,
    `${inviteKeyPair(secretOf(204)).publicLine} crlf\r\n`,
    `no-pty ${inviteKeyPair(secretOf(205)).publicLine}   spaced   \n`,
    `${inviteKeyPair(secretOf(206)).publicLine} last-without-newline`,
  ].join("");

  async function bytes(): Promise<Buffer> {
    return readFile(akPath());
  }

  test("发出去、用掉、撤回、到期被收拾：每一步之后原来那几行的字节都原样在最前面", async () => {
    await writeFile(akPath(), TRICKY, { mode: 0o600 });
    const head = Buffer.from(`${TRICKY}\n`, "utf8");
    const keepsHead = async (when: string): Promise<void> => {
      const now = await bytes();
      assert.ok(now.subarray(0, head.length).equals(head), `${when}: the other lines changed:\n${JSON.stringify(now.toString("utf8"))}`);
    };

    const used = await createInvite(MANAGER, 30);
    await keepsHead("after create");
    const usedLine = (await inviteLineOf(used.id)) ?? "";
    const mine = ownKey(31);
    assert.equal((await runForced(usedLine, `${mine}\n`)).reply.ok, true);
    await keepsHead("after enrol");
    assert.ok((await bytes()).equals(Buffer.from(`${TRICKY}\n${mine}\n`, "utf8")), "enrol adds exactly one plain line and removes ours");

    const withdrawn = await createInvite(MANAGER, 32);
    dataOf(await call("invite-withdraw", { identityId: MANAGER, inviteId: withdrawn.id }));
    await keepsHead("after withdraw");
    assert.ok((await bytes()).equals(Buffer.from(`${TRICKY}\n${mine}\n`, "utf8")));

    const expired = await createInvite(MANAGER, 33);
    await setExpiry(expired.id, Date.now() - 1000);
    await call("whoami", { identityId: MANAGER });
    await keepsHead("after sweep");
    assert.ok((await bytes()).equals(Buffer.from(`${TRICKY}\n${mine}\n`, "utf8")));
  });
});
