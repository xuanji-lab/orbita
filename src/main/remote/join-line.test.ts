import { spawnSync } from "node:child_process";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInviteCode } from "../../shared/invite-code.ts";
import type { InvitationLine, LineProgressBody } from "../../shared/remote-line.ts";
import type { CloudInviteRedeemResult } from "../../shared/remote-setup.ts";
import { FIXTURE_JOIN_LINES, fixtureJoinFingerprints, fixtureJoinInvitationText, fixtureOfferedHostKey, fixturePendingAdditions } from "./fixture.ts";
import { HostKeyService, sshFingerprint, type OfferedHostKey } from "./host-key.ts";
import { inviteKeyPair, InviteKeyStore } from "./invite-keys.ts";
import { HeldInvites } from "./invite-redeem.ts";
import { pickJoinLine } from "./join-line.ts";
import type { LocalRunResult } from "./local-run.ts";
import { PendingAdditionsStore } from "./pending-additions.ts";
import { childEnv } from "../../shared/test-env.test-util.ts";

const roots: string[] = [];
after(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true });
});

const LINES: InvitationLine[] = [
  { kind: "direct", ssh: "dev@labbox" },
  { kind: "tailscale", ssh: "dev@labbox.example.ts.net" },
  { kind: "relay", ssh: "dev@relay.example.net:2223" },
];
const BODY = inviteKeyPair(Uint8Array.from({ length: 16 }, (_v, i) => i + 1)).publicLine.split(" ")[1] ?? "";
const KEY = `ssh-ed25519 ${BODY}`;
const FP = sshFingerprint(BODY);
const OTHER_BODY = inviteKeyPair(Uint8Array.from({ length: 16 }, (_v, i) => 90 - i)).publicLine.split(" ")[1] ?? "";
const OTHER = `ssh-ed25519 ${OTHER_BODY}`;

const ok = (key: string): OfferedHostKey => ({ ok: true, type: "ssh-ed25519", fingerprint: sshFingerprint(key.split(" ")[1] ?? ""), key });
const down = (reason: "timeout" | "refused" | "not-found" | "unknown" | "no-key", detail = `ssh: ${reason}`): OfferedHostKey => ({ ok: false, reason, detail });

function offeredBy(table: Record<string, OfferedHostKey>): { offered: (ssh: string) => Promise<OfferedHostKey>; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    offered: async (ssh) => {
      asked.push(ssh);
      return table[ssh] ?? down("timeout");
    },
  };
}

describe("加入时挑一条线路", () => {
  it("第一条连不上：按邀请里的先后试；出示的钥不在邀请里的跳过（理由留着），用第一条钥对得上的", async () => {
    const deps = offeredBy({ [LINES[0]?.ssh ?? ""]: down("timeout", "ssh: connect to host labbox port 22: Operation timed out"), [LINES[1]?.ssh ?? ""]: ok(OTHER), [LINES[2]?.ssh ?? ""]: ok(KEY) });
    const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, deps);
    assert.equal(result.ssh, "dev@relay.example.net:2223");
    assert.equal(result.line, 2);
    assert.deepEqual(deps.asked, LINES.map((line) => line.ssh));
    assert.deepEqual(
      result.tries.map((each) => [each.line, each.ssh, each.kind, each.outcome, each.reason]),
      [
        [0, "dev@labbox", "direct", "unreachable", "timeout"],
        [1, "dev@labbox.example.ts.net", "tailscale", "mismatch", null],
        [2, "dev@relay.example.net:2223", "relay", "offered", null],
      ],
    );
    assert.equal(result.tries[0]?.detail, "ssh: connect to host labbox port 22: Operation timed out");
    assert.equal(result.tries[1]?.fingerprint, sshFingerprint(OTHER_BODY));
    assert.equal(result.tries[2]?.fingerprint, FP);
  });

  it("第一条被拒、找不到主机：也换着试", async () => {
    for (const reason of ["refused", "not-found"] as const) {
      const deps = offeredBy({ [LINES[0]?.ssh ?? ""]: down(reason), [LINES[1]?.ssh ?? ""]: ok(KEY) });
      const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, deps);
      assert.equal(result.line, 1, reason);
    }
  });

  it("第一条连得上：就用第一条，别的不试——钥对不上（主机密钥的问题）也一样，留给第 2 步照旧处理", async () => {
    for (const [first, outcome] of [
      [ok(KEY), "offered"],
      [ok(OTHER), "mismatch"],
    ] as const) {
      const deps = offeredBy({ [LINES[0]?.ssh ?? ""]: first, [LINES[1]?.ssh ?? ""]: ok(KEY) });
      const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, deps);
      assert.equal(result.line, 0);
      assert.equal(result.ssh, "dev@labbox");
      assert.deepEqual(deps.asked, ["dev@labbox"]);
      assert.equal(result.tries[0]?.outcome, outcome);
    }
  });

  it("第一条的问题不是连不上（unknown 之类）：不换", async () => {
    const deps = offeredBy({ [LINES[0]?.ssh ?? ""]: down("unknown"), [LINES[1]?.ssh ?? ""]: ok(KEY) });
    const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, deps);
    assert.equal(result.line, 0);
    assert.deepEqual(deps.asked, ["dev@labbox"]);
  });

  it("邀请没写指纹、或只有一条（手填的地址）：没有替补，连都不先连，同以前", async () => {
    const none = offeredBy({});
    assert.deepEqual(await pickJoinLine({ lines: LINES, fingerprints: [] }, none), { ssh: "dev@labbox", line: 0, tries: [] });
    assert.deepEqual(await pickJoinLine({ lines: LINES.slice(0, 1), fingerprints: [FP] }, none), { ssh: "dev@labbox", line: 0, tries: [] });
    assert.deepEqual(none.asked, []);
  });

  it("都不行：还是第一条，每条试的结果都在；每条至多试一次，同一个地址写了两遍只试一次", async () => {
    const lines: InvitationLine[] = [...LINES, { kind: "direct", ssh: "dev@labbox.example.ts.net:22" }];
    const deps = offeredBy({ [LINES[1]?.ssh ?? ""]: ok(OTHER) });
    const result = await pickJoinLine({ lines, fingerprints: [FP] }, deps);
    assert.equal(result.line, 0);
    assert.equal(result.ssh, "dev@labbox");
    assert.equal(result.tries.length, 3);
    assert.deepEqual(deps.asked, LINES.map((line) => line.ssh));
  });

  it("读钥那一下抛错：算 unknown，接着试下一条", async () => {
    const result = await pickJoinLine(
      { lines: LINES, fingerprints: [FP] },
      {
        offered: async (ssh) => {
          if (ssh === "dev@labbox") return down("timeout");
          if (ssh === "dev@labbox.example.ts.net") throw new Error("spawn failed");
          return ok(KEY);
        },
      },
    );
    assert.equal(result.tries[1]?.reason, "unknown");
    assert.equal(result.line, 2);
  });
});

describe("试线路的进度：正在试哪一条", () => {
  function brief(event: LineProgressBody): string {
    if (event.type === "start") return `start ${String(event.line)}/${String(event.lines)} ${event.ssh} ${event.kind}`;
    if (event.type === "tried") return `tried ${String(event.line)} ${event.result.outcome}`;
    if (event.type === "end") return `end${event.cancelled ? " cancelled" : ""}`;
    return event.type;
  }

  it("每条试之前 start、试完 tried（同结果里的那一项），最后一个 end；start 时那一条还没开始连", async () => {
    const deps = offeredBy({ [LINES[0]?.ssh ?? ""]: down("timeout"), [LINES[1]?.ssh ?? ""]: ok(OTHER), [LINES[2]?.ssh ?? ""]: ok(KEY) });
    const events: LineProgressBody[] = [];
    const askedAtStart: number[] = [];
    const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, deps, (event) => {
      if (event.type === "start") askedAtStart.push(deps.asked.length);
      events.push(event);
    });
    assert.deepEqual(events.map(brief), [
      "start 0/3 dev@labbox direct",
      "tried 0 unreachable",
      "start 1/3 dev@labbox.example.ts.net tailscale",
      "tried 1 mismatch",
      "start 2/3 dev@relay.example.net:2223 relay",
      "tried 2 offered",
      "end",
    ]);
    assert.deepEqual(askedAtStart, [0, 1, 2]);
    const tried = events.flatMap((event) => (event.type === "tried" ? [event.result] : []));
    assert.deepEqual(tried, result.tries);
    assert.deepEqual(await pickJoinLine({ lines: LINES, fingerprints: [FP] }, offeredBy({ [LINES[0]?.ssh ?? ""]: down("timeout"), [LINES[1]?.ssh ?? ""]: ok(OTHER), [LINES[2]?.ssh ?? ""]: ok(KEY) })), result);
  });

  it("什么都不试（没有指纹、只有一条）：只有一个 end", async () => {
    for (const args of [
      { lines: LINES, fingerprints: [] },
      { lines: LINES.slice(0, 1), fingerprints: [FP] },
    ]) {
      const events: LineProgressBody[] = [];
      await pickJoinLine(args, offeredBy({}), (event) => events.push(event));
      assert.deepEqual(events, [{ type: "end", cancelled: false }]);
    }
  });

  it("同一个地址写了两遍：跳过的那条什么都不报", async () => {
    const lines: InvitationLine[] = [LINES[0] ?? { kind: "direct", ssh: "x@y" }, { kind: "direct", ssh: "dev@labbox:22" }, LINES[2] ?? { kind: "direct", ssh: "x@y" }];
    const events: LineProgressBody[] = [];
    await pickJoinLine({ lines, fingerprints: [FP] }, offeredBy({ [LINES[2]?.ssh ?? ""]: ok(KEY) }), (event) => events.push(event));
    assert.deepEqual(events.map(brief), ["start 0/3 dev@labbox direct", "tried 0 unreachable", "start 2/3 dev@relay.example.net:2223 relay", "tried 2 offered", "end"]);
  });

  it("出错（邀请里没有线路、挪码与记录时出错）：照样抛，事件以一个 end 收尾", async () => {
    const empty: LineProgressBody[] = [];
    await assert.rejects(pickJoinLine({ lines: [], fingerprints: [FP] }, offeredBy({}), (event) => empty.push(event)));
    assert.deepEqual(empty, [{ type: "end", cancelled: false }]);

    const moving: LineProgressBody[] = [];
    const deps = {
      ...offeredBy({ [LINES[1]?.ssh ?? ""]: ok(KEY) }),
      rehome: async (): Promise<void> => {
        throw new Error("disk full");
      },
    };
    await assert.rejects(pickJoinLine({ lines: LINES, fingerprints: [FP] }, deps, (event) => moving.push(event)), /disk full/);
    assert.deepEqual(moving.map(brief), ["start 0/3 dev@labbox direct", "tried 0 unreachable", "start 1/3 dev@labbox.example.ts.net tailscale", "tried 1 offered", "end"]);
  });

  it("用的还是第一条：不挪码与记录", async () => {
    const moved: string[] = [];
    await pickJoinLine({ lines: LINES, fingerprints: [FP] }, { ...offeredBy({ [LINES[0]?.ssh ?? ""]: ok(KEY) }), rehome: async (from) => void moved.push(from) });
    await pickJoinLine({ lines: LINES, fingerprints: [FP] }, { ...offeredBy({}), rehome: async (from) => void moved.push(from) });
    assert.deepEqual(moved, []);
  });

  it("收进度的一方抛错：照样试完、结果照样回", async () => {
    const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, offeredBy({ [LINES[2]?.ssh ?? ""]: ok(KEY) }), () => {
      throw new Error("renderer gone");
    });
    assert.equal(result.line, 2);
  });

  it("ssh 的原话太长：只留前 300 个字", async () => {
    const long = `ssh: ${"x".repeat(1000)}`;
    const result = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, offeredBy({ [LINES[0]?.ssh ?? ""]: down("timeout", long) }));
    assert.equal(result.tries[0]?.detail, long.slice(0, 300));
  });
});

function result(partial: Partial<LocalRunResult>): LocalRunResult {
  return { code: 255, stdout: "", stderr: "", timedOut: false, spawnError: null, ...partial };
}

describe("试线路时不接受主机密钥、不用邀请码", () => {
  it("真的 HostKeyService.offered：每次都关掉所有登录方式、不带任何钥匙文件、主机密钥写进临时文件（用完就删），本机 known_hosts 一字不动", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbita-join-"));
    roots.push(root);
    const known = join(root, "known_hosts");
    await writeFile(known, "labbox ssh-ed25519 AAAA\n");
    const calls: string[][] = [];
    const service = new HostKeyService({
      home: root,
      tempRoot: root,
      run: async (_file, args) => {
        calls.push([...args]);
        const target = args.at(-2) ?? "";
        const fileArg = args.find((arg) => arg.startsWith("UserKnownHostsFile="));
        const temp = fileArg?.slice("UserKnownHostsFile=".length).replace(/^"|"$/g, "") ?? "";
        if (target === "dev@relay.example.net") {
          await writeFile(temp, `[relay.example.net]:2223 ${KEY}\n`);
          return result({ stderr: "dev@relay.example.net: Permission denied (publickey,password)." });
        }
        return result({ stderr: "ssh: connect to host labbox port 22: Connection timed out" });
      },
    });
    const picked = await pickJoinLine({ lines: LINES, fingerprints: [FP] }, { offered: (ssh) => service.offered(ssh) });
    assert.equal(picked.ssh, "dev@relay.example.net:2223");
    assert.ok(calls.length >= 3);
    for (const args of calls) {
      const options = args.filter((_v, i) => args[i - 1] === "-o");
      for (const off of ["PubkeyAuthentication=no", "PasswordAuthentication=no", "KbdInteractiveAuthentication=no", "BatchMode=yes", "ControlPath=none"]) {
        assert.ok(options.includes(off), `${off} in ${args.join(" ")}`);
      }
      assert.equal(options.some((option) => option.startsWith("IdentityFile")), false, "no key file of any kind, invitation key included");
      const file = options.find((option) => option.startsWith("UserKnownHostsFile="));
      // ssh 配置值里的路径在 Windows 上写成 / 分隔（sshConfigPath），按同样的写法比
      const slashed = (path: string): string => path.replaceAll("\\", "/");
      assert.ok(file !== undefined && slashed(file).includes(slashed(root)) && !slashed(file).includes(slashed(known)), file);
    }
    assert.deepEqual((await readdir(root)).sort(), ["known_hosts"]);
  });
});

describe("邀请码只在走通的那条上用一次", () => {
  const EXPIRES = Date.UTC(2026, 11, 26, 12);
  const CODE = encodeInviteCode({ secret: Uint8Array.from({ length: 16 }, (_v, i) => 200 - i), expiresAt: EXPIRES });

  async function world(outcomes: CloudInviteRedeemResult[]): Promise<{ held: HeldInvites; keys: InviteKeyStore; pending: PendingAdditionsStore; attempts: string[] }> {
    const dir = await mkdtemp(join(tmpdir(), "orbita-join-code-"));
    roots.push(dir);
    const keys = new InviteKeyStore(join(dir, "invites"));
    const pending = new PendingAdditionsStore(join(dir, "pending.json"));
    const attempts: string[] = [];
    const held = new HeldInvites({
      keys,
      pending,
      ownPublicKey: async () => `${KEY} kai@laptop`,
      attempt: async (ssh) => {
        attempts.push(ssh);
        return outcomes.shift() ?? { ok: false, failure: "failed", detail: "no more" };
      },
    });
    return { held, keys, pending, attempts };
  }

  it("码存在第一条名下、第一条连不上：试线路不碰码；挪到走通的那条，在那条上登记一次；用过之后再登记说没有码了", async () => {
    const { held, keys, pending, attempts } = await world([{ ok: true, added: true }]);
    const first = LINES[0]?.ssh ?? "";
    const chosenLine = LINES[2]?.ssh ?? "";
    const hold = await held.hold(first, CODE);
    assert.ok(hold.ok);
    await held.save({ ssh: first, name: "labbox", fingerprints: [FP], verified: null, invite: { expiresAt: hold.expiresAt }, invitationLines: LINES });
    const moved: string[][] = [];
    const picked = await pickJoinLine(
      { lines: LINES, fingerprints: [FP] },
      {
        ...offeredBy({ [first]: down("timeout"), [chosenLine]: ok(KEY) }),
        rehome: async (from, to) => {
          assert.deepEqual(attempts, [], "trying lines never presents the invitation key");
          assert.ok((await keys.pathIfHeld(first)) !== null, "the code is still held, unused");
          moved.push([from, to]);
          await held.rehome(from, to);
        },
      },
    );
    assert.equal(picked.ssh, chosenLine);
    assert.deepEqual(moved, [[first, chosenLine]]);
    assert.equal(await keys.pathIfHeld(first), null);
    assert.ok((await keys.pathIfHeld(chosenLine)) !== null);
    const records = await pending.list();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.ssh, chosenLine);
    assert.deepEqual(records[0]?.invite, { expiresAt: hold.expiresAt });
    assert.deepEqual(records[0]?.invitationLines, LINES);

    assert.deepEqual(await held.redeem(chosenLine), { ok: true, added: true });
    assert.deepEqual(attempts, [chosenLine]);
    assert.equal(await keys.pathIfHeld(chosenLine), null);
    const again = await held.redeem(chosenLine);
    assert.equal(again.ok ? "ok" : again.failure, "no-code");
    assert.deepEqual(attempts, [chosenLine], "a used code is never presented again");
  });

  it("在走通的那条上登记时连不上（offline）：码还留着，下一次照样能用", async () => {
    const { held, keys, attempts } = await world([{ ok: false, failure: "offline", detail: "timed out" }, { ok: true, added: true }]);
    const chosenLine = LINES[2]?.ssh ?? "";
    const hold = await held.hold(chosenLine, CODE);
    assert.ok(hold.ok);
    await held.save({ ssh: chosenLine, name: "labbox", fingerprints: [FP], verified: "invitation", invite: { expiresAt: hold.expiresAt } });
    const first = await held.redeem(chosenLine);
    assert.equal(first.ok ? "ok" : first.failure, "offline");
    assert.ok((await keys.pathIfHeld(chosenLine)) !== null);
    assert.deepEqual(await held.redeem(chosenLine), { ok: true, added: true });
    assert.equal(attempts.length, 2);
  });

  it("挪到同一个地址、原来没有码与记录：什么都不动", async () => {
    const { held, keys, pending } = await world([]);
    await held.rehome("dev@labbox", "dev@labbox:22");
    await held.rehome("dev@nothing", "dev@elsewhere");
    assert.deepEqual(await pending.list(), []);
    assert.equal(await keys.pathIfHeld("dev@elsewhere"), null);
  });
});

describe("fixture：第一条连不上的那份邀请", () => {
  it("三条线路：第一条超时，Tailscale 那条出示陌生钥被跳过，从中转站那条加", async () => {
    const picked = await pickJoinLine({ lines: [...FIXTURE_JOIN_LINES], fingerprints: fixtureJoinFingerprints() }, { offered: async (ssh) => fixtureOfferedHostKey(ssh) });
    assert.deepEqual(
      picked.tries.map((each) => `${each.ssh} ${each.outcome}`),
      ["dev@inviteteam-deadlink unreachable", "dev@inviteteam.example.ts.net mismatch", "dev@invite-relay.example.net:2231 offered"],
    );
    assert.equal(picked.ssh, "dev@invite-relay.example.net:2231");
    const seeded = fixturePendingAdditions()[0];
    assert.deepEqual(seeded?.invitationLines, [...FIXTURE_JOIN_LINES]);
  });
});

describe("fixture 的那份邀请读得出来", () => {
  it("名称、第一条、指纹、另外两条、邀请码都在", () => {
    const parser = new URL("../../shared/invitation.ts", import.meta.url).href;
    const ran = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import { readInvitation } from ${JSON.stringify(parser)}; console.log(JSON.stringify(readInvitation(process.argv[1])));`, fixtureJoinInvitationText(Date.UTC(2026, 11, 25))],
      { encoding: "utf8", timeout: 30_000, env: childEnv() },
    );
    assert.equal(ran.status, 0, ran.stderr);
    const read = JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "null") as { kind: string; name: string; ssh: string; fingerprints: string[]; lines: unknown; code?: string };
    assert.equal(read.kind, "ok");
    assert.equal(read.name, "teamhost");
    assert.equal(read.ssh, "dev@inviteteam-deadlink");
    assert.deepEqual(read.fingerprints, fixtureJoinFingerprints().slice(0, 1));
    assert.deepEqual(read.lines, FIXTURE_JOIN_LINES.slice(1));
    assert.ok(read.code !== undefined);
  });
});
