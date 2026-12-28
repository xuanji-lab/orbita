import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeInviteCode } from "../../shared/invite-code.ts";
import { CloudSetupService } from "./setup-service.ts";
import { inviteKeyPair } from "./invite-keys.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, makeTestRig, type TestRig } from "./test-rig.ts";

async function withService(run: (rig: TestRig, setup: CloudSetupService, id: string) => Promise<void>, exec?: (rig: TestRig) => SshExecutor): Promise<void> {
  const rig = await makeTestRig();
  try {
    const setup = new CloudSetupService({ configPath: join(rig.root, "config", "remote.json"), exec: exec === undefined ? rig.exec : exec(rig), requestSidebarSync: () => undefined });
    const added = await setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null });
    const id = added.computers[0]?.id ?? "";
    const named = await setup.setName({ computerId: id, name: "Alex" });
    assert.ok(named.ok, JSON.stringify(named));
    await run(rig, setup, id);
  } finally {
    await rig.cleanup();
  }
}

describe("邀请码：设置服务经真助手开、列、撤", { skip: POSIX_ONLY }, () => {
  test("开一份：码解得开、推出的公钥就是装进 authorized_keys 的那一行（带 restrict 与固定命令）；探测列出它；撤回后行与列表都没了", async () => {
    await withService(async (rig, setup, id) => {
      const made = await setup.inviteCreate(id);
      assert.ok(made.ok, JSON.stringify(made));
      const decoded = decodeInviteCode(made.code);
      assert.ok(decoded !== null);
      assert.equal(decoded.expiresAt, made.invite.expiresAt);
      const [, body] = inviteKeyPair(decoded.secret).publicLine.split(" ");
      const keys = await readFile(join(rig.home, ".ssh", "authorized_keys"), "utf8");
      const line = keys.split("\n").find((each) => each.includes(body ?? "?"));
      assert.ok(line !== undefined);
      assert.match(line, new RegExp(`^restrict,command="python3 \\\\"\\$HOME/\\.orbita-shared/bin/invite-enrol\\.py\\\\" --enrol ${made.invite.id}" ssh-ed25519 `));
      const probe = await setup.probe({ id, automatic: false });
      assert.ok(probe.reachable);
      assert.deepEqual(probe.invites, [made.invite]);
      const withdrawn = await setup.inviteWithdraw(id, made.invite.id);
      assert.deepEqual(withdrawn, { ok: true, invites: [] });
      assert.equal((await readFile(join(rig.home, ".ssh", "authorized_keys"), "utf8")).includes(body ?? "?"), false);
    });
  });

  test("那边的助手不认 invite-create（旧版）：unsupported，界面照旧给不带码的邀请", async () => {
    await withService(
      async (_rig, setup, id) => {
        const made = await setup.inviteCreate(id);
        assert.equal(made.ok, false);
        assert.equal(made.ok === false && made.failure, "unsupported");
      },
      (rig) => (request) =>
        /"cmd":\s*"invite-create"/.test(request.stdin ?? "") && (request.stdin ?? "").length < 4000
          ? Promise.resolve({ code: 1, stdout: '{"ok": false, "error": {"code": "unknown-command", "message": "unknown cmd: invite-create"}}\n', stderr: "", timedOut: false, spawnError: null })
          : rig.exec(request),
    );
  });

  test("探测回来的 invites 里坏的丢掉，旧助手不报就是 undefined（界面据此直接给不带码的邀请）", async () => {
    await withService(
      async (_rig, setup, id) => {
        const probe = await setup.probe({ id, automatic: false });
        assert.ok(probe.reachable);
        assert.equal(probe.invites, undefined);
      },
      (rig) => async (request) => {
        const result = await rig.exec(request);
        if (!/"cmd":\s*"probe"/.test(request.stdin ?? "") || (request.stdin ?? "").length >= 4000) return result;
        return { ...result, stdout: result.stdout.replace(/, "invites": \[[^\]]*\]/, "") };
      },
    );
  });
});
