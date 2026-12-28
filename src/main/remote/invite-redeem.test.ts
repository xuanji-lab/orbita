import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInviteCode } from "../../shared/invite-code.ts";
import type { CloudInviteRedeemResult } from "../../shared/remote-setup.ts";
import { inviteKeyPair, InviteKeyStore } from "./invite-keys.ts";
import { HeldInvites, inviteSshArgs, redeemOutcome, redeemWithKey } from "./invite-redeem.ts";
import type { LocalRunResult } from "./local-run.ts";
import { PendingAdditionsStore } from "./pending-additions.ts";

const roots: string[] = [];
after(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true });
});

const EXPIRES = Date.UTC(2026, 11, 26, 12);
const CODE = encodeInviteCode({ secret: Uint8Array.from({ length: 16 }, (_v, i) => 200 - i), expiresAt: EXPIRES });
const MINE = `${inviteKeyPair(Uint8Array.from({ length: 16 }, (_v, i) => 50 + i)).publicLine} kai@laptop`;

function run(partial: Partial<LocalRunResult>): LocalRunResult {
  return { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null, ...partial };
}

describe("被邀请方的 ssh 命令行", () => {
  it("只用临时钥匙、不问 agent、不复用连接、主机密钥严格检查、只开公钥登录、不转发；端口走 -p；远端命令是 true", () => {
    const args = inviteSshArgs("dev@box:2201", "/data/remote-invites/abc.key", "linux");
    assert.ok(args !== null);
    assert.deepEqual(args, [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=15",
      "-o", 'IdentityFile="/data/remote-invites/abc.key"',
      "-o", "IdentitiesOnly=yes",
      "-o", "IdentityAgent=none",
      "-o", "PubkeyAuthentication=yes",
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      "-o", "HostbasedAuthentication=no",
      "-o", "GSSAPIAuthentication=no",
      "-o", "StrictHostKeyChecking=yes",
      "-o", "UpdateHostKeys=no",
      "-o", "ControlMaster=no",
      "-o", "ControlPath=none",
      "-o", "ClearAllForwardings=yes",
      "-o", "ForwardAgent=no",
      "-o", "ForwardX11=no",
      "-o", "PermitLocalCommand=no",
      "-o", "RequestTTY=no",
      "-T", "-p", "2201", "--", "dev@box", "true",
    ]);
    assert.equal(args.some((arg) => arg.includes("accept-new")), false);
  });

  it("路径里有 % 写成 %%；带双引号的放不进去", () => {
    assert.ok(inviteSshArgs("dev@box", "/data/100%/k.key", "linux")?.includes('IdentityFile="/data/100%%/k.key"'));
    assert.equal(inviteSshArgs("dev@box", '/data/"x"/k.key', "linux"), null);
  });

  it("stdin 只有本机公钥一行；连上之前超时的再试一次", async () => {
    const seen: { args: readonly string[]; input: string }[] = [];
    let tries = 0;
    const result = await redeemWithKey(
      {
        run: (_file, args, input) => {
          seen.push({ args, input });
          tries += 1;
          return Promise.resolve(
            tries === 1
              ? run({ code: 255, stderr: "ssh: connect to host box port 22: Connection timed out" })
              : run({ stdout: '{"ok": true, "data": {"enrolled": true, "added": true}}\n' }),
          );
        },
        now: () => EXPIRES - 1,
        platform: "linux",
      },
      "dev@box",
      "/data/k.key",
      MINE,
      EXPIRES,
    );
    assert.deepEqual(result, { ok: true, added: true });
    assert.equal(seen.length, 2);
    assert.equal(seen[0]?.input, `${MINE}\n`);
  });

  it("超时了但那边已经回了一行 JSON（登记可能已经做了）：不再试", async () => {
    let tries = 0;
    await redeemWithKey(
      {
        run: () => {
          tries += 1;
          return Promise.resolve(run({ code: null, timedOut: true, stdout: '{"ok": true, "data": {"enrolled": true, "added": true}}\n', stderr: "ssh: connect to host box port 22: Connection timed out" }));
        },
        now: () => 0,
      },
      "dev@box",
      "/data/k.key",
      MINE,
      EXPIRES,
    );
    assert.equal(tries, 1);
  });

  it("认证之后才失败的不再试", async () => {
    let tries = 0;
    await redeemWithKey(
      { run: () => ((tries += 1), Promise.resolve(run({ code: 255, stderr: "dev@box: Permission denied (publickey)." }))), now: () => 0 },
      "dev@box",
      "/data/k.key",
      MINE,
      EXPIRES,
    );
    assert.equal(tries, 1);
  });
});

describe("那边怎么说 → 界面怎么说", () => {
  const before = EXPIRES - 1;
  it("登记成了", () => {
    assert.deepEqual(redeemOutcome(run({ stdout: 'noise from .bashrc\n{"ok": true, "data": {"enrolled": true, "added": false}}\n' }), EXPIRES, before), { ok: true, added: false });
  });
  it("那边说用过了、过期了、撤回了", () => {
    for (const code of ["used", "expired", "withdrawn"] as const) {
      const result = redeemOutcome(run({ code: 1, stdout: `{"ok": false, "error": {"code": "${code}", "message": "m"}}\n` }), EXPIRES, before);
      assert.equal(result.ok === false && result.failure, code);
    }
  });
  it("临时钥被拒（那一行已经不在）：没到期算用过了，到了期算过期了", () => {
    const denied = run({ code: 255, stderr: "dev@box: Permission denied (publickey)." });
    assert.equal((redeemOutcome(denied, EXPIRES, before) as Extract<CloudInviteRedeemResult, { ok: false }>).failure, "used");
    assert.equal((redeemOutcome(denied, EXPIRES, EXPIRES) as Extract<CloudInviteRedeemResult, { ok: false }>).failure, "expired");
  });
  it("那边不认得这个 id（没有记录指着的那一行）：同上", () => {
    const result = redeemOutcome(run({ code: 1, stdout: '{"ok": false, "error": {"code": "not-found", "message": "no such invitation"}}' }), EXPIRES, before);
    assert.equal(result.ok === false && result.failure, "used");
  });
  it("主机密钥不认、连不上、别的", () => {
    const failure = (partial: Partial<LocalRunResult>): string => {
      const result = redeemOutcome(run(partial), EXPIRES, before);
      return result.ok ? "ok" : result.failure;
    };
    assert.equal(failure({ code: 255, stderr: "Host key verification failed." }), "host-key");
    assert.equal(failure({ code: 255, stderr: "ssh: connect to host box port 22: Connection refused" }), "offline");
    assert.equal(failure({ code: null, timedOut: true }), "offline");
    assert.equal(failure({ code: 1, stdout: '{"ok": false, "error": {"code": "invalid", "message": "bad key"}}' }), "failed");
    assert.equal(failure({ code: 127, stderr: "python3: not found" }), "failed");
    assert.equal(failure({ code: null, spawnError: "spawn ssh ENOENT" }), "failed");
  });
  it("别的钥匙进去了、跑了 true（退出 0、没有 JSON）：当它本来就认得", () => {
    assert.deepEqual(redeemOutcome(run({ code: 0 }), EXPIRES, before), { ok: true, added: false });
  });
});

async function setup(attempt: (keyPath: string) => Promise<CloudInviteRedeemResult>, publicKey: string | null = MINE) {
  const dir = await mkdtemp(join(tmpdir(), "orbita-held-"));
  roots.push(dir);
  const keys = new InviteKeyStore(join(dir, "remote-invites"));
  const pending = new PendingAdditionsStore(join(dir, "remote-pending.json"));
  const seen: { mode: number; publicKey: string; expiresAt: number }[] = [];
  const held = new HeldInvites({
    keys,
    pending,
    ownPublicKey: () => Promise.resolve(publicKey),
    attempt: async (_ssh, keyPath, key, expiresAt) => {
      seen.push({ mode: (await stat(keyPath)).mode & 0o777, publicKey: key, expiresAt });
      return attempt(keyPath);
    },
  });
  const ssh = "dev@box";
  const hold = await held.hold(ssh, CODE);
  assert.ok(hold.ok);
  await held.save({ ssh, name: "box", fingerprints: [], verified: null, invite: { expiresAt: hold.expiresAt } });
  return { held, keys, pending, ssh, seen, dir };
}

describe("临时私钥文件在每一种出口上的去留", () => {
  const finals: [string, CloudInviteRedeemResult][] = [
    ["登记成了", { ok: true, added: true }],
    ["那边说用过了", { ok: false, failure: "used", detail: "" }],
    ["那边说过期了", { ok: false, failure: "expired", detail: "" }],
    ["那边说撤回了", { ok: false, failure: "withdrawn", detail: "" }],
  ];
  for (const [what, outcome] of finals) {
    it(`${what}：删掉文件，记录留着但不再带码`, async () => {
      const { held, keys, pending, ssh, seen } = await setup(() => Promise.resolve(outcome));
      assert.deepEqual(await held.redeem(ssh), outcome);
      if (process.platform !== "win32") assert.equal(seen[0]?.mode, 0o600);
      assert.equal(seen[0]?.publicKey, MINE);
      assert.equal(seen[0]?.expiresAt, EXPIRES);
      assert.equal(await keys.pathIfHeld(ssh), null);
      const list = await pending.list();
      assert.equal(list.length, 1);
      assert.equal(list[0]?.invite, undefined);
    });
  }
  for (const failure of ["offline", "host-key", "failed"] as const) {
    it(`${failure}：文件与记录都留着，之后还能接着用`, async () => {
      const { held, keys, pending, ssh } = await setup(() => Promise.resolve({ ok: false, failure, detail: "" }));
      await held.redeem(ssh);
      assert.ok((await keys.pathIfHeld(ssh)) !== null);
      assert.deepEqual((await pending.list())[0]?.invite, { expiresAt: EXPIRES });
    });
  }
  it("不加了：删掉", async () => {
    const { held, keys, ssh } = await setup(() => Promise.resolve({ ok: true, added: true }));
    await held.forget(ssh);
    assert.equal(await keys.pathIfHeld(ssh), null);
  });
  it("起好了名字：删掉，记录也忘掉", async () => {
    const { held, keys, pending, ssh } = await setup(() => Promise.resolve({ ok: true, added: true }));
    await held.named(ssh);
    assert.equal(await keys.pathIfHeld(ssh), null);
    assert.deepEqual(await pending.list(), []);
  });
  it("同一个地址存了一条不带码的：删掉", async () => {
    const { held, keys, ssh } = await setup(() => Promise.resolve({ ok: true, added: true }));
    await held.save({ ssh, name: "box", fingerprints: [], verified: null });
    assert.equal(await keys.pathIfHeld(ssh), null);
  });
  it("启动时：没有记录指着的删掉，有的留着", async () => {
    const { held, keys, ssh } = await setup(() => Promise.resolve({ ok: true, added: true }));
    await keys.hold("dev@orphan", CODE);
    await held.prune();
    assert.equal(await keys.pathIfHeld("dev@orphan"), null);
    assert.ok((await keys.pathIfHeld(ssh)) !== null);
  });
  it("没有存着的码：no-code，不去连", async () => {
    const { held, keys, ssh, seen } = await setup(() => Promise.resolve({ ok: true, added: true }));
    await keys.drop(ssh);
    const result = await held.redeem(ssh);
    assert.equal(result.ok === false && result.failure, "no-code");
    assert.equal(seen.length, 0);
  });
  it("本机没有公钥、也生成不了：no-key，文件留着", async () => {
    const { held, keys, ssh, seen } = await setup(() => Promise.resolve({ ok: true, added: true }), null);
    const result = await held.redeem(ssh);
    assert.equal(result.ok === false && result.failure, "no-key");
    assert.equal(seen.length, 0);
    assert.ok((await keys.pathIfHeld(ssh)) !== null);
  });
  it("落盘的记录里只有到期时刻，没有码", async () => {
    const { dir } = await setup(() => Promise.resolve({ ok: true, added: true }));
    const text = await readFile(join(dir, "remote-pending.json"), "utf8");
    assert.equal(text.includes(CODE), false);
    assert.equal(text.includes(CODE.replace(/-/g, "")), false);
    assert.match(text, /"expiresAt": \d+/);
  });
});
