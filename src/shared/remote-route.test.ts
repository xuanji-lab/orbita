import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  copyCloudRelayDraft,
  isCloudRelay,
  isCloudRelayDraftArgs,
  isCloudRelayTestArgs,
  isCloudRouteSetArgs,
  isRelayAccount,
  isRelayHost,
  isRelayPort,
  parseCloudRoute,
} from "./remote-setup.ts";

describe("线路的值：会拼进命令，一律白名单", () => {
  it("中转站地址：字母数字点连字符，1–253 个，不以 - 开头", () => {
    for (const ok of ["relay.example.net", "203.0.113.7", "a", "a-b.c", "x".repeat(253)]) strictEqual(isRelayHost(ok), true, ok);
    for (const bad of ["", "-oProxyCommand", "x".repeat(254), "relay example", "relay;rm", "relay$x", "dev@relay", "relay:22", "中转.example.net", "relay\n", "[::1]", "a_b"]) {
      strictEqual(isRelayHost(bad), false, bad);
    }
    strictEqual(isRelayHost(1), false);
  });

  it("账号：小写字母或 _ 开头，至多 32 个", () => {
    for (const ok of ["tunnel", "_t", "relay-1", "a".repeat(32)]) strictEqual(isRelayAccount(ok), true, ok);
    for (const bad of ["", "Tunnel", "1relay", "-relay", "a".repeat(33), "re lay", "re;lay", "root$", "rélay"]) strictEqual(isRelayAccount(bad), false, bad);
  });

  it("端口：1–65535 的整数", () => {
    for (const ok of [1, 22, 2222, 65535]) strictEqual(isRelayPort(ok), true);
    for (const bad of [0, 65536, -1, 22.5, Number.NaN, "2222", null]) strictEqual(isRelayPort(bad), false, String(bad));
  });

  it("一条线路：形状不对、值不合格都读成 null；多余的键不留", () => {
    deepStrictEqual(parseCloudRoute({ kind: "tailscale", address: "dev@gpubox.example.ts.net", extra: 1 }), { kind: "tailscale", address: "dev@gpubox.example.ts.net" });
    deepStrictEqual(parseCloudRoute({ kind: "direct", address: "dev@10.0.0.5:2201" }), { kind: "direct", address: "dev@10.0.0.5:2201" });
    const relay = { kind: "relay", address: "dev@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel", x: 1 } };
    deepStrictEqual(parseCloudRoute(relay), { kind: "relay", address: "dev@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } });
    for (const bad of [
      null,
      "direct",
      { kind: "vpn", address: "dev@x" },
      { kind: "direct", address: "dev@x; rm -rf ~" },
      { kind: "direct", address: "-oProxyCommand=x" },
      { kind: "relay", address: "dev@relay.example.net:2222" },
      { kind: "relay", address: "dev@relay.example.net:2222", relay: { host: "relay.example.net", port: 0, account: "tunnel" } },
      { kind: "relay", address: "dev@relay.example.net:2222", relay: { host: "-x", port: 2222, account: "tunnel" } },
    ]) {
      strictEqual(parseCloudRoute(bad), null, JSON.stringify(bad));
    }
  });

  it("IPC 入参：定线路只收直接连与 Tailscale；中转站只能经「试一次」", () => {
    strictEqual(isCloudRouteSetArgs({ computerId: "gpubox", route: { kind: "direct", address: "dev@10.0.0.5" } }), true);
    strictEqual(isCloudRouteSetArgs({ computerId: "gpubox", route: { kind: "tailscale", address: "dev@100.64.0.10" } }), true);
    strictEqual(isCloudRouteSetArgs({ computerId: "gpubox", route: { kind: "relay", address: "dev@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } } }), false);
    strictEqual(isCloudRouteSetArgs({ computerId: "gpubox", route: { kind: "direct", address: "dev@x y" } }), false);
    strictEqual(isCloudRouteSetArgs({ computerId: "../x", route: { kind: "direct", address: "dev@x" } }), false);
    strictEqual(isCloudRelayTestArgs({ computerId: "gpubox", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } }), true);
    strictEqual(isCloudRelayTestArgs({ computerId: "gpubox", relay: { host: "relay.example.net", port: "2222", account: "tunnel" } }), false);
    strictEqual(isCloudRelay({ host: "relay.example.net", port: 2222, account: "Tunnel" }), false);
  });

  it("草稿：三格原样的字符串（可以不合格），各自有长度上限", () => {
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "relay.example.net", port: "22a", account: "" } }), true);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "x".repeat(301), port: "", account: "" } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "a", port: 2222, account: "" } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "a", port: "1" } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "a", port: "1", account: "t", sshPort: "2200" } }), true);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "a", port: "1", account: "t", sshPort: 2200 } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { host: "a", port: "1", account: "t", sshPort: "9".repeat(301) } }), false);
  });

  it("草稿里人做过的几步与贴回来的公钥：可以没有；有就得是布尔与规范的一行公钥；拷贝时不带别的", () => {
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f orbita-relay";
    const base = { host: "a", port: "1", account: "t", sshPort: "" };
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, marks: { sent: true, replied: false }, pastedKey: key } }), true);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, marks: { sent: "yes" } } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, marks: null } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, pastedKey: "-----BEGIN OPENSSH PRIVATE KEY-----" } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, pastedKey: `restrict ${key}` } }), false);
    const extra = { ...base, marks: { sent: true, replied: false, ranTunnel: true, other: true }, pastedKey: key, secret: "x" };
    deepStrictEqual(copyCloudRelayDraft(extra), { ...base, marks: { sent: true, ranTunnel: true }, pastedKey: key });
    deepStrictEqual(copyCloudRelayDraft({ host: "a", port: "1", account: "t", marks: {} }), base);
  });

  it("草稿里中转站谁来配、自己的登录、配好了的记号：可以没有；有就得合格；拷贝时带上", () => {
    const base = { host: "a", port: "1", account: "t", sshPort: "" };
    for (const side of ["owner", "self"]) strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, side } }), true);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, side: "both" } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, login: "me@relay" } }), true);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, login: 7 } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, login: "x".repeat(301) } }), false);
    strictEqual(isCloudRelayDraftArgs({ computerId: "gpubox", draft: { ...base, marks: { prepared: "yes" } } }), false);
    const draft = { ...base, side: "self" as const, login: "me@relay", marks: { prepared: true, sent: false } };
    deepStrictEqual(copyCloudRelayDraft(draft), { ...base, side: "self", login: "me@relay", marks: { prepared: true } });
  });
});
