import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, type TestRig } from "./test-rig.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
const RELAY = { host: "relay.example.net", port: 2222, account: "tunnel" };
const TARGET = { relay: RELAY, relaySshPort: 22, sshdPort: 22 };

type Answer = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };

/** relay-* 由 answer 回（记下请求），别的命令照真助手跑 */
async function withRelayAnswers(answer: (cmd: string) => Answer, run: (setup: CloudSetupService, id: string, seen: { cmd: string; args: Record<string, unknown> }[]) => Promise<void>): Promise<void> {
  const rig: TestRig = await makeTestRig();
  const seen: { cmd: string; args: Record<string, unknown> }[] = [];
  const exec: SshExecutor = (request): Promise<SshExecResult> => {
    const call = helperRequestOf(request);
    if (call === null || !call.cmd.startsWith("relay-")) return rig.exec(request);
    seen.push(call);
    const reply = answer(call.cmd);
    return Promise.resolve({ code: reply.ok ? 0 : 1, stdout: `${JSON.stringify(reply)}\n`, stderr: "", timedOut: false, spawnError: null });
  };
  try {
    const setup = new CloudSetupService({ configPath: join(rig.root, "config", "remote.json"), exec, requestSidebarSync: () => undefined });
    const added = await setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null });
    const id = added.computers[0]?.id ?? "";
    const named = await setup.setName({ computerId: id, name: "Alex" });
    assert.ok(named.ok, JSON.stringify(named));
    await run(setup, id, seen);
  } finally {
    await rig.cleanup();
  }
}

describe("设置服务：中转站的几个新命令", { skip: POSIX_ONLY }, () => {
  test("旧助手不认得（unknown-command）：四个都回 unavailable", async () => {
    await withRelayAnswers(
      (cmd) => ({ ok: false, error: { code: "unknown-command", message: `unknown cmd: ${cmd}` } }),
      async (setup, id) => {
        const failures = [
          await setup.relayKey(id),
          await setup.relayTunnelInstall(id, TARGET),
          await setup.relayTunnelStatus(id),
          await setup.relayTunnelRemove(id, { host: RELAY.host, port: RELAY.port }),
        ].map((result) => (result.ok ? "ok" : result.failure));
        assert.deepEqual(failures, ["unavailable", "unavailable", "unavailable", "unavailable"]);
      },
    );
  });

  test("带上身份与值；回的照白名单收", async () => {
    await withRelayAnswers(
      (cmd) =>
        cmd === "relay-key"
          ? { ok: true, data: { publicKey: KEY, created: true } }
          : cmd === "relay-tunnel-install"
            ? { ok: true, data: { changed: true, tunnel: { state: "not-connected", target: TARGET, atBoot: false, detail: `x${"y".repeat(500)}`, extra: 1 } } }
            : cmd === "relay-tunnel-status"
              ? { ok: true, data: { tunnel: { state: "running", target: { relay: { ...RELAY, account: "Root" }, relaySshPort: 22, sshdPort: 22 }, atBoot: "yes" } } }
              : { ok: true, data: { removed: true, tunnel: { state: "absent" } } },
      async (setup, id, seen) => {
        assert.deepEqual(await setup.relayKey(id), { ok: true, publicKey: KEY, created: true });
        const installed = await setup.relayTunnelInstall(id, { ...TARGET, relaySshPort: 2200, sshdPort: 2201 });
        assert.ok(installed.ok && installed.tunnel.state === "not-connected");
        assert.equal(installed.tunnel.detail.length, 300);
        assert.deepEqual(Object.keys(installed.tunnel).sort(), ["atBoot", "detail", "state", "target"]);
        assert.deepEqual(await setup.relayTunnelStatus(id), { ok: true, tunnel: { state: "running", target: null, atBoot: null } });
        assert.deepEqual(await setup.relayTunnelRemove(id, { host: RELAY.host, port: RELAY.port }), { ok: true, removed: true, tunnel: { state: "absent" } });
        const identityId = seen[0]?.args["identityId"];
        assert.equal(typeof identityId, "string");
        assert.deepEqual(
          seen.map((call) => [call.cmd, call.args]),
          [
            ["relay-key", { identityId }],
            ["relay-tunnel-install", { identityId, relay: RELAY, relaySshPort: 2200, sshdPort: 2201 }],
            ["relay-tunnel-status", { identityId }],
            ["relay-tunnel-remove", { identityId, relay: { host: RELAY.host, port: RELAY.port } }],
          ],
        );
      },
    );
  });

  test("回的公钥不是规范的一行（夹着私钥）：invalid，不往界面递", async () => {
    await withRelayAnswers(
      () => ({ ok: true, data: { publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----", created: true } }),
      async (setup, id) => {
        const result = await setup.relayKey(id);
        assert.equal(result.ok, false);
        assert.ok(!JSON.stringify(result).includes("PRIVATE KEY"));
      },
    );
  });

  test("助手说的几种失败照样转过来", async () => {
    const codes: Record<string, string> = { "relay-key": "conflict", "relay-tunnel-install": "no-key", "relay-tunnel-status": "no-identity", "relay-tunnel-remove": "not-manager" };
    await withRelayAnswers(
      (cmd) => ({ ok: false, error: { code: codes[cmd] ?? "internal", message: "m" } }),
      async (setup, id) => {
        const failures = [
          await setup.relayKey(id),
          await setup.relayTunnelInstall(id, TARGET),
          await setup.relayTunnelStatus(id),
          await setup.relayTunnelRemove(id),
        ].map((result) => (result.ok ? "ok" : result.failure));
        assert.deepEqual(failures, ["conflict", "no-key", "no-name", "not-manager"]);
      },
    );
  });

  test("install 回的是 absent 或缺 changed：invalid", async () => {
    await withRelayAnswers(
      () => ({ ok: true, data: { changed: true, tunnel: { state: "absent" } } }),
      async (setup, id) => {
        const result = await setup.relayTunnelInstall(id, TARGET);
        assert.equal(result.ok ? "ok" : result.failure, "invalid");
      },
    );
  });
});
