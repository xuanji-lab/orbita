import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseRelayTunnelReport, sameRelayTarget, type RelayTunnelTarget } from "./remote-relay.ts";

const TARGET: RelayTunnelTarget = { relay: { host: "relay.example.net", port: 2222, account: "tunnel" }, relaySshPort: 22, sshdPort: 22 };

describe("中转站常驻转发的契约", () => {
  test("同一个转发：中转站、端口、账号、两头的 ssh 端口都一样才算；换了账号就不是装着的那一个", () => {
    assert.equal(sameRelayTarget(TARGET, { ...TARGET, relay: { ...TARGET.relay } }), true);
    assert.equal(sameRelayTarget(TARGET, { ...TARGET, relay: { ...TARGET.relay, account: "fwd" } }), false);
    assert.equal(sameRelayTarget(TARGET, { ...TARGET, relay: { ...TARGET.relay, host: "relay2.example.net" } }), false);
    assert.equal(sameRelayTarget(TARGET, { ...TARGET, relay: { ...TARGET.relay, port: 2223 } }), false);
    assert.equal(sameRelayTarget(TARGET, { ...TARGET, relaySshPort: 2200 }), false);
    assert.equal(sameRelayTarget(TARGET, { ...TARGET, sshdPort: 2201 }), false);
  });

  test("unsupported 只认四种原因，别的整段不收", () => {
    for (const reason of ["not-linux", "no-systemd", "no-user-manager", "no-ssh"]) {
      assert.deepEqual(parseRelayTunnelReport({ state: "unsupported", reason, detail: "d" }), { state: "unsupported", reason, detail: "d" });
    }
    for (const reason of ["no-launchd", "", null, undefined, 1]) {
      assert.equal(parseRelayTunnelReport({ state: "unsupported", reason, detail: "d" }), null, String(reason));
    }
  });
});
