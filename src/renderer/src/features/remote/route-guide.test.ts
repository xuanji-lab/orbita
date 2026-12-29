import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import type { CloudProbe, CloudRelay, CloudRoute } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  hostOfLogin,
  inviteAddressOf,
  inviteRouteNoteOf,
  isPrivateAddress,
  joinRouteSentenceOf,
  looksTailscale,
  loopbackAuthCommand,
  PASSWORD_OFF_FILE,
  PASSWORD_OFF_PATH,
  parseRelayLogin,
  relayFieldsOf,
  relayKeyCommand,
  relayTunnelCommand,
  relayTunnelFull,
  routeOf,
  sshdPortOf,
  tailscalePingCommand,
  tailscaleStepsText,
} from "./route-guide.ts";
import { childEnv } from "../../../../shared/test-env.test-util.ts";

const TAILSCALE: CloudRoute = { kind: "tailscale", address: "dev@studio.example.ts.net" };
const DIRECT: CloudRoute = { kind: "direct", address: "dev@gpu-lab" };
const RELAY: CloudRoute = { kind: "relay", address: "alex@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } };
const relay: CloudRelay = { host: "relay.example.net", port: 2222, account: "tunnel" };

/** 不执行，只让 bash 读一遍语法：复制出去的整段要能原样贴进终端 */
function bashParses(script: string): boolean {
  return spawnSync("bash", ["-n", "-c", script], { env: childEnv() }).status === 0;
}

describe("地址看起来是什么", () => {
  it("内网地址（表）", () => {
    const table: [string, boolean][] = [
      ["dev@10.0.0.5", true],
      ["10.255.255.255:2201", true],
      ["dev@172.16.0.1", true],
      ["172.31.9.9", true],
      ["172.15.0.1", false],
      ["172.32.0.1", false],
      ["dev@192.168.1.20", true],
      ["192.169.1.1", false],
      ["169.254.3.4", true],
      ["127.0.0.1", true],
      ["dev@nuc.lan", true],
      ["dev@Studio.LOCAL:22", true],
      ["dev@100.64.0.10", false],
      ["dev@gpubox", false],
      ["dev@relay.example.net", false],
      ["dev@example.lan.net", false],
      ["10.0.0.256", false],
      ["010.0.0.1", false],
      ["", false],
    ];
    deepStrictEqual(
      table.map(([address]) => [address, isPrivateAddress(address)]),
      table,
    );
  });

  it("看起来像 Tailscale（表）：100.64.0.0/10 与 .ts.net", () => {
    const table: [string, boolean][] = [
      ["dev@100.64.0.10", true],
      ["100.127.255.255", true],
      ["100.63.0.1", false],
      ["100.128.0.1", false],
      ["dev@studio.example.ts.net", true],
      ["dev@STUDIO.EXAMPLE.TS.NET:2201", true],
      ["dev@ts.net.example.net", false],
      ["dev@gpubox", false],
      ["dev@10.0.0.5", false],
    ];
    deepStrictEqual(
      table.map(([address]) => [address, looksTailscale(address)]),
      table,
    );
  });
});

describe("线路此刻是什么、谁看到什么", () => {
  const probe = (route: CloudRoute | null | undefined): CloudProbe => ({
    reachable: true,
    me: null,
    people: [],
    home: "/home/a",
    claudePath: null,
    python3: true,
    os: "linux",
    loginDirs: [],
    loginDir: null,
    ...(route === undefined ? {} : { route }),
  });
  const cached = { roster: { people: [], seenAt: 1, os: "linux" as const, route: RELAY } };

  it("连上了用这次读到的（旧助手不回这一项：没定）；连不上用本机记着的", () => {
    deepStrictEqual(routeOf(cached, probe(TAILSCALE)), TAILSCALE);
    deepStrictEqual(routeOf(cached, probe(null)), null);
    deepStrictEqual(routeOf(cached, probe(undefined)), null);
    deepStrictEqual(routeOf(cached, { reachable: false, reason: "timeout", detail: "" }), RELAY);
    deepStrictEqual(routeOf(cached, undefined), RELAY);
    deepStrictEqual(routeOf({ roster: null }, undefined), null);
  });

  it("邀请里的地址：定了线路写同事用的，没定写我自己的", () => {
    strictEqual(inviteAddressOf("dev@192.168.1.20", null), "dev@192.168.1.20");
    strictEqual(inviteAddressOf("dev@100.64.0.20", TAILSCALE), "dev@studio.example.ts.net");
    strictEqual(inviteAddressOf("dev@10.0.0.7", RELAY), "alex@relay.example.net:2222");
  });

  it("邀请下面那一句：Tailscale、中转站各一句，直接连不说；没定又是内网地址——管理员能选、可以邀请的成员请管理员定", () => {
    deepStrictEqual(inviteRouteNoteOf(TAILSCALE, TAILSCALE.address, "manager"), { kind: "tailscale" });
    deepStrictEqual(inviteRouteNoteOf(TAILSCALE, TAILSCALE.address, "member"), { kind: "tailscale" });
    deepStrictEqual(inviteRouteNoteOf(RELAY, RELAY.address, "member"), { kind: "relay" });
    strictEqual(inviteRouteNoteOf(DIRECT, "dev@10.0.0.5", "manager"), null);
    deepStrictEqual(inviteRouteNoteOf(null, "dev@192.168.1.20", "manager"), { kind: "private", address: "dev@192.168.1.20", pick: true });
    deepStrictEqual(inviteRouteNoteOf(null, "dev@nuc.lan", "member"), { kind: "private", address: "dev@nuc.lan", pick: false });
    strictEqual(inviteRouteNoteOf(null, "dev@gpubox", "manager"), null);
    strictEqual(inviteRouteNoteOf(null, "dev@100.64.0.10", "manager"), null);
    strictEqual(zh.cloud.route.inviteTailscale("studio"), "它走 Tailscale，队友还要先做 4 步。");
    strictEqual(zh.cloud.route.inviteRelay("mac-mini"), "它走中转站，队友什么都不用装。");
    strictEqual(zh.cloud.route.invitePrivate("dev@192.168.1.20"), "邀请里的地址 dev@192.168.1.20 是内网地址，不在同一个网里的队友连不上。");
    strictEqual(zh.cloud.route.askManager("Sam Lee"), "请管理员 Sam Lee 先定线路。");
    strictEqual(zh.cloud.route.copySteps, "复制这 4 步");
  });

  it("添加第 1 步连不上时那一句；没写线路的邀请照旧（null）", () => {
    strictEqual(joinRouteSentenceOf(zh.cloud.route, undefined, "studio"), null);
    strictEqual(joinRouteSentenceOf(zh.cloud.route, "tailscale", "studio"), "它走 Tailscale。先做完这 3 步，再点「再试一次」：");
    strictEqual(joinRouteSentenceOf(en.cloud.route, "tailscale", "studio"), "It uses Tailscale. Do these 3 steps first, then click Try again:");
    strictEqual(joinRouteSentenceOf(zh.cloud.route, "relay", "mac-mini"), "它走中转站，你这边不用装东西。连不上多半是中转站那头的问题，请告诉邀请你的人。");
    strictEqual(joinRouteSentenceOf(zh.cloud.route, "direct", "gpu-lab"), "它要在同一个网里才能连。");
    strictEqual(joinRouteSentenceOf(en.cloud.route, "direct", "gpu-lab"), "It has to be on the same network as you to connect.");
  });
});

describe("中转站那几格", () => {
  const OK = { host: false, port: false, account: false, sshPort: false, login: false };
  it("地址、端口、账号都合格才有中转站；填了不合格的标出来，空着的不算；中转站自己的 ssh 端口空着是 22", () => {
    deepStrictEqual(relayFieldsOf({ host: " relay.example.net ", port: "2222", account: "tunnel" }), { relay, sshPort: 22, bad: OK, portRefused: null });
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222", account: "tunnel", sshPort: " 2200 " }), { relay, sshPort: 2200, bad: OK, portRefused: null });
    deepStrictEqual(relayFieldsOf({ host: "", port: "", account: "", sshPort: "" }), { relay: null, sshPort: 22, bad: OK, portRefused: null });
    deepStrictEqual(relayFieldsOf({ host: "-oProxyCommand=x", port: "0", account: "Tunnel", sshPort: "0" }), {
      relay: null,
      sshPort: null,
      bad: { host: true, port: true, account: true, sshPort: true, login: false },
      portRefused: null,
    });
    for (const sshPort of ["65536", "22x", "-p", "2 2"]) deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222", account: "tunnel", sshPort }).sshPort, null, sshPort);
  });

  it("转发端口和中转站自己的 ssh 端口相同、或在 1024 以下：标出来、说为什么、没有中转站", () => {
    const at = (port: string, sshPort: string) => relayFieldsOf({ host: "relay.example.net", port, account: "tunnel", sshPort });
    for (const [port, sshPort] of [["22", ""], ["2200", "2200"], ["2222", " 2222 "]] as const) {
      const fields = at(port, sshPort);
      strictEqual(fields.portRefused, "own", `${port}/${sshPort}`);
      strictEqual(fields.bad.port, true);
      strictEqual(fields.relay, null);
    }
    for (const port of ["80", "443", "1023"]) {
      strictEqual(at(port, "2200").portRefused, "low", port);
      strictEqual(at(port, "2200").relay, null);
    }
    strictEqual(at("1024", "").portRefused, null);
    ok(at("1024", "").relay !== null);
    strictEqual(at("2222", "x").portRefused, null);
    strictEqual(zh.cloud.route.portRefused.own, "这个端口是中转站自己登录用的，换一个 1024 以上的。");
    strictEqual(zh.cloud.route.portRefused.low, "转发用的端口要在 1024 以上。");
  });

  it("只有一格不合格也没有中转站（账号、地址、端口各试一次）", () => {
    for (const account of ["Tunnel", "t$(id)", "-l", "a b"]) deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222", account }).relay, null, account);
    for (const host of ["-relay.example.net", "relay.example.net;id"]) deepStrictEqual(relayFieldsOf({ host, port: "2222", account: "tunnel" }).relay, null, host);
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "70000", account: "tunnel" }).relay, null);
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net;rm", port: "65536", account: "a b" }).bad, { host: true, port: true, account: true, sshPort: false, login: false });
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222x", account: "tunnel" }).relay, null);
  });

  it("自己在中转站上的登录：账号@地址；地址同中转站地址的白名单；填了不合格的标出来", () => {
    deepStrictEqual(parseRelayLogin(" alex.lin@relay.example.net "), { account: "alex.lin", host: "relay.example.net" });
    for (const bad of ["relay.example.net", "@relay.example.net", "alex@", "alex@-oProxyCommand=x", "a b@relay", "al$(id)@relay", "-l@relay", "alex@relay;id"]) strictEqual(parseRelayLogin(bad), null, bad);
    strictEqual(hostOfLogin("alex@relay.example.net"), "relay.example.net");
    strictEqual(hostOfLogin("alex"), "");
    strictEqual(relayFieldsOf({ host: "", port: "", account: "", login: "alex" }).bad.login, true);
    strictEqual(relayFieldsOf({ host: "", port: "", account: "", login: "" }).bad.login, false);
  });

  it("这台的 sshd 端口：我自己的地址里写了就用它，否则 22", () => {
    deepStrictEqual([sshdPortOf("dev@gpubox:2201"), sshdPortOf("dev@gpubox"), sshdPortOf("not an address")], [2201, 22, 22]);
  });
});

describe("给人复制的命令（整串比对）", () => {
  it("tailscale ping：只取主机；地址拼不进命令就不出", () => {
    strictEqual(tailscalePingCommand("dev@studio.example.ts.net:2201"), "tailscale ping studio.example.ts.net");
    strictEqual(tailscalePingCommand("100.64.0.20"), "tailscale ping 100.64.0.20");
    strictEqual(tailscalePingCommand("dev@[fd7a::1]"), null);
    strictEqual(tailscalePingCommand("dev@-oProxyCommand=x"), null);
    strictEqual(tailscalePingCommand("dev@-oProxy"), null);
    strictEqual(tailscalePingCommand("-gpubox"), null);
    strictEqual(tailscalePingCommand("dev@box;reboot"), null);
  });

  it("同事要做的 4 步（复制出去的那段）", () => {
    strictEqual(
      tailscaleStepsText(zh.cloud.route, "studio", "dev@studio.example.ts.net"),
      [
        "studio 走 Tailscale。你这边要做 4 步：",
        "1. 装 Tailscale，用自己的账号登录，一直开着",
        "2. 点开管理员发来的分享链接，同意",
        "3. 检查通不通：tailscale ping studio.example.ts.net",
        "4. 回到 Orbita，把邀请整段贴进「添加互联电脑」",
      ].join("\n"),
    );
    strictEqual(
      tailscaleStepsText(en.cloud.route, "studio", "dev@studio.example.ts.net"),
      [
        "studio uses Tailscale. You have 4 steps to do:",
        "1. Install Tailscale, sign in with your own account and keep it on",
        "2. Open the share link the manager sent you and accept it",
        "3. Check that it's reachable: tailscale ping studio.example.ts.net",
        "4. Back in Orbita, paste the whole invitation into Add linked computer",
      ].join("\n"),
    );
    ok(!tailscaleStepsText(zh.cloud.route, "box", "dev@box;reboot").includes("reboot"));
  });

  it("关密码：一份排在最前的 drop-in，只对本机来的连接（经中转站进来的）关", () => {
    strictEqual(PASSWORD_OFF_FILE, "Match Address 127.0.0.1,::1\n    PasswordAuthentication no\n    KbdInteractiveAuthentication no\n");
    strictEqual(PASSWORD_OFF_PATH, "/etc/ssh/sshd_config.d/00-orbita-no-password.conf");
  });

  it("查经中转站进来的收不收密码：在互联电脑上问本机，只问不登录，不读用户的 ssh 配置与 known_hosts", { skip: process.platform === "win32" }, () => {
    strictEqual(
      loopbackAuthCommand(2201),
      "ssh -F /dev/null -o PreferredAuthentications=none -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o GlobalKnownHostsFile=/dev/null -o LogLevel=ERROR -p 2201 localhost true",
    );
    ok(bashParses(loopbackAuthCommand(22)));
  });

  it("转发用的钥匙：单独的文件、已有就不动、打印公钥", { skip: process.platform === "win32" }, () => {
    strictEqual(
      relayKeyCommand(),
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && { test -e ~/.ssh/orbita_relay || ssh-keygen -q -t ed25519 -N '' -C orbita-relay -f ~/.ssh/orbita_relay; } && cat ~/.ssh/orbita_relay.pub",
    );
    ok(!relayKeyCommand().includes("id_ed25519"));
    ok(bashParses(relayKeyCommand()));
  });

  it("常驻转发：核心那一行；Linux 的完整版是 systemd 用户服务；别的系统只有那一行", { skip: process.platform === "win32" }, () => {
    const core =
      "ssh -N -R 0.0.0.0:2222:localhost:2201 -i ~/.ssh/orbita_relay -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new tunnel@relay.example.net";
    strictEqual(relayTunnelCommand(relay, 22, 2201), core);
    strictEqual(
      relayTunnelFull(relay, 22, 22, "linux"),
      [
        "mkdir -p ~/.config/systemd/user",
        "cat > ~/.config/systemd/user/orbita-relay.service <<'EOF'",
        "[Unit]",
        "Description=Orbita relay forward",
        "After=network-online.target",
        "",
        "[Service]",
        "ExecStart=/usr/bin/ssh -N -R 0.0.0.0:2222:localhost:22 -i %h/.ssh/orbita_relay -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new tunnel@relay.example.net",
        "Restart=always",
        "RestartSec=10",
        "",
        "[Install]",
        "WantedBy=default.target",
        "EOF",
        "systemctl --user daemon-reload",
        "systemctl --user enable --now orbita-relay.service",
        "loginctl enable-linger",
      ].join("\n"),
    );
    strictEqual(relayTunnelFull(relay, 22, 2201, "macos"), core);
    strictEqual(relayTunnelFull(relay, 22, 2201, "unknown"), core);
    ok(bashParses(relayTunnelFull(relay, 22, 22, "linux") ?? ""));
  });

  it("中转站自己的 ssh 端口不是 22：命令与 systemd 服务里都带 -p，就在账号@地址前面", { skip: process.platform === "win32" }, () => {
    strictEqual(
      relayTunnelCommand(relay, 2200, 22),
      "ssh -N -R 0.0.0.0:2222:localhost:22 -i ~/.ssh/orbita_relay -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -p 2200 tunnel@relay.example.net",
    );
    const full = relayTunnelFull(relay, 2200, 22, "linux") ?? "";
    ok(
      full.includes(
        "ExecStart=/usr/bin/ssh -N -R 0.0.0.0:2222:localhost:22 -i %h/.ssh/orbita_relay -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -p 2200 tunnel@relay.example.net\n",
      ),
    );
    ok(bashParses(full));
    ok(!(relayTunnelCommand(relay, 22, 22) ?? "").includes(" -p "));
    for (const bad of [0, 65536, 22.5, Number.NaN]) strictEqual(relayTunnelCommand(relay, bad, 22), null, String(bad));
  });

  it("不合格的中转站地址、账号、端口永远进不了命令", () => {
    const bad: CloudRelay[] = [
      { host: "-oProxyCommand=touch", port: 2222, account: "tunnel" },
      { host: "relay.example.net;reboot", port: 2222, account: "tunnel" },
      { host: "relay example.net", port: 2222, account: "tunnel" },
      { host: "relay.example.net", port: 0, account: "tunnel" },
      { host: "relay.example.net", port: 65536, account: "tunnel" },
      { host: "relay.example.net", port: 22.5, account: "tunnel" },
      { host: "relay.example.net", port: 2222, account: "Tunnel" },
      { host: "relay.example.net", port: 2222, account: "t$(id)" },
      { host: "relay.example.net", port: 2222, account: "-l" },
    ];
    for (const candidate of bad) {
      strictEqual(relayTunnelCommand(candidate, 22, 22), null, JSON.stringify(candidate));
      strictEqual(relayTunnelFull(candidate, 22, 22, "linux"), null, JSON.stringify(candidate));
    }
    strictEqual(relayTunnelCommand(relay, 22, 0), null);
    strictEqual(relayTunnelCommand(relay, 22, 70000), null);
  });
});

describe("试一次的几种结果（文案）", () => {
  it("中文原话", () => {
    const r = zh.cloud.route.result;
    strictEqual(r.match("mac-mini", "alex@relay.example.net:2222"), "通了，对面就是它。之后的邀请会写 alex@relay.example.net:2222，队友那边 0 步。");
    strictEqual(r.mismatch("mac-mini"), "连上了，但对面不是它（主机指纹不一样）。");
    strictEqual(r.refused, "连接被拒绝。多半是转发没起来，或者中转站没允许外面连进来（GatewayPorts）。");
    strictEqual(r.timeout, "没有回应。多半是端口没放行（防火墙或云厂商的安全组），或者地址不对。");
    strictEqual(zh.cloud.route.passwordOff("lab-pc"), "Orbita 查过了：经中转站进来的登录它只收密钥。");
    strictEqual(zh.cloud.route.titleMember("studio"), "怎么连到 studio");
  });
});
