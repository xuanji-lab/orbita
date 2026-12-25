import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import type { CloudProbe, CloudRelay, CloudRoute } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import {
  authCheckCommand,
  guideModeOf,
  inviteAddressOf,
  inviteRouteNoteOf,
  isPrivateAddress,
  joinRouteSentenceOf,
  looksTailscale,
  managerRowsOf,
  memberStatementOf,
  passwordOffCommands,
  RELAY_FIELDS,
  relayAskTitle,
  relayFieldsOf,
  relayKeyCommand,
  relayOwnerMessage,
  relayTunnelCommand,
  relayTunnelFull,
  routeOf,
  routeRowOf,
  sshdPortOf,
  tailscalePingCommand,
  tailscaleStepsText,
} from "./route-guide.ts";

const TAILSCALE: CloudRoute = { kind: "tailscale", address: "dev@studio.example.ts.net" };
const DIRECT: CloudRoute = { kind: "direct", address: "dev@gpu-lab" };
const RELAY: CloudRoute = { kind: "relay", address: "alex@relay.example.net:2222", relay: { host: "relay.example.net", port: 2222, account: "tunnel" } };
const relay: CloudRelay = { host: "relay.example.net", port: 2222, account: "tunnel" };

/** 不执行，只让 bash 读一遍语法：复制出去的整段要能原样贴进终端 */
function bashParses(script: string): boolean {
  return spawnSync("bash", ["-n", "-c", script]).status === 0;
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

  it("状态里「线路」一行：定了——管理员「同事怎么连」、成员「我这边要做什么」；没定——管理员能选、成员不能", () => {
    deepStrictEqual(routeRowOf(TAILSCALE, "manager"), { kind: "set", route: "tailscale", link: "team" });
    deepStrictEqual(routeRowOf(RELAY, "member"), { kind: "set", route: "relay", link: "mine" });
    deepStrictEqual(routeRowOf(null, "manager"), { kind: "unset", pick: true });
    deepStrictEqual(routeRowOf(null, "member"), { kind: "unset", pick: false });
    strictEqual(zh.cloud.route.unsetMember, "管理员还没定");
    strictEqual(`${zh.cloud.route.unset}　${zh.cloud.route.unsetPick}`, "还没定　选一条");
    strictEqual(zh.cloud.route.linkTeam, "同事怎么连");
    strictEqual(zh.cloud.route.linkMine, "我这边要做什么");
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
    strictEqual(zh.cloud.route.inviteTailscale("studio"), "studio 走 Tailscale，同事还要先做 4 步。");
    strictEqual(zh.cloud.route.inviteRelay("mac-mini"), "mac-mini 走中转站，同事什么都不用装。");
    strictEqual(zh.cloud.route.invitePrivate("dev@192.168.1.20"), "邀请里的地址 dev@192.168.1.20 是内网地址，不在同一个网里的同事连不上。");
    strictEqual(zh.cloud.route.askManager("Sam Lee"), "请管理员 Sam Lee 先定线路。");
    strictEqual(zh.cloud.route.copySteps, "复制这 4 步");
  });

  it("管理员页展开哪一行：存下的那条；没存过、地址像 Tailscale 的只带一句提示，不替人选", () => {
    deepStrictEqual(managerRowsOf(RELAY, "dev@100.64.0.10"), { open: "relay", looks: null });
    deepStrictEqual(managerRowsOf(null, "dev@100.64.0.10"), { open: null, looks: "tailscale" });
    deepStrictEqual(managerRowsOf(null, "dev@box.example.ts.net"), { open: null, looks: "tailscale" });
    deepStrictEqual(managerRowsOf(null, "dev@192.168.1.20"), { open: null, looks: null });
  });

  it("线路页是哪一种：连不上只读；连上了按我是谁", () => {
    deepStrictEqual([guideModeOf("manager", true), guideModeOf("member", true), guideModeOf("manager", false), guideModeOf("member", false)], ["manager", "member", "offline", "offline"]);
    strictEqual(zh.cloud.route.offline("gpu-lab"), "连不上 gpu-lab，现在改不了线路。");
  });

  it("成员页开头那一句与添加第 1 步连不上时那一句；没写线路的邀请照旧（null）", () => {
    strictEqual(memberStatementOf(zh.cloud.route, "relay", "mac-mini"), "mac-mini 走中转站。你这边不用做任何事。");
    strictEqual(memberStatementOf(zh.cloud.route, "tailscale", "studio"), "studio 走 Tailscale。你这边要做 4 步：");
    strictEqual(memberStatementOf(zh.cloud.route, "direct", "gpu-lab"), "gpu-lab 要在同一个内网里才能连。");
    strictEqual(zh.cloud.route.memberTell("Alex Lin"), "连不上时请告诉管理员 Alex Lin。");
    strictEqual(zh.cloud.route.memberTell("周航"), "连不上时请告诉管理员周航。");
    strictEqual(joinRouteSentenceOf(zh.cloud.route, undefined, "studio"), null);
    strictEqual(joinRouteSentenceOf(zh.cloud.route, "tailscale", "studio"), "studio 走 Tailscale。先做完这 3 步，再点「再试一次」：");
    strictEqual(joinRouteSentenceOf(en.cloud.route, "tailscale", "studio"), "studio uses Tailscale. Do these 3 steps first, then click Try again:");
    strictEqual(joinRouteSentenceOf(zh.cloud.route, "relay", "mac-mini"), "mac-mini 走中转站，你这边不用装东西。连不上多半是中转站那头的问题，请告诉邀请你的人。");
    strictEqual(joinRouteSentenceOf(zh.cloud.route, "direct", "gpu-lab"), "gpu-lab 要在同一个网里才能连。");
    strictEqual(joinRouteSentenceOf(en.cloud.route, "direct", "gpu-lab"), "gpu-lab has to be on the same network as you to connect.");
  });
});

describe("中转站那几格", () => {
  const OK = { host: false, port: false, account: false, sshPort: false };
  it("地址、端口、账号都合格才有中转站；填了不合格的标出来，空着的不算；中转站自己的 ssh 端口空着是 22", () => {
    deepStrictEqual(relayFieldsOf({ host: " relay.example.net ", port: "2222", account: "tunnel" }), { relay, sshPort: 22, bad: OK });
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222", account: "tunnel", sshPort: " 2200 " }), { relay, sshPort: 2200, bad: OK });
    deepStrictEqual(relayFieldsOf({ host: "", port: "", account: "", sshPort: "" }), { relay: null, sshPort: 22, bad: OK });
    deepStrictEqual(relayFieldsOf({ host: "-oProxyCommand=x", port: "0", account: "Tunnel", sshPort: "0" }), {
      relay: null,
      sshPort: null,
      bad: { host: true, port: true, account: true, sshPort: true },
    });
    for (const sshPort of ["65536", "22x", "-p", "2 2"]) deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222", account: "tunnel", sshPort }).sshPort, null, sshPort);
  });

  it("只有一格不合格也没有中转站（账号、地址、端口各试一次）", () => {
    for (const account of ["Tunnel", "t$(id)", "-l", "a b"]) deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222", account }).relay, null, account);
    for (const host of ["-relay.example.net", "relay.example.net;id"]) deepStrictEqual(relayFieldsOf({ host, port: "2222", account: "tunnel" }).relay, null, host);
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "70000", account: "tunnel" }).relay, null);
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net;rm", port: "65536", account: "a b" }).bad, { host: true, port: true, account: true, sshPort: false });
    deepStrictEqual(relayFieldsOf({ host: "relay.example.net", port: "2222x", account: "tunnel" }).relay, null);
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

  it("关掉密码登录：一份 drop-in，再检查、重载", () => {
    deepStrictEqual(passwordOffCommands(), {
      write: "printf 'PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n' | sudo tee /etc/ssh/sshd_config.d/00-orbita-no-password.conf >/dev/null",
      reload: "sudo sshd -t && { sudo systemctl reload ssh 2>/dev/null || sudo systemctl reload sshd; }",
    });
    ok(bashParses(passwordOffCommands().write));
    ok(bashParses(passwordOffCommands().reload));
  });

  it("自己查密码登录：只问不登录；拼不进命令的地址不出", () => {
    strictEqual(authCheckCommand("dev@gpubox:2201"), "ssh -p 2201 -o PreferredAuthentications=none -o BatchMode=yes -o ControlPath=none dev@gpubox");
    strictEqual(authCheckCommand("192.168.1.20"), "ssh -o PreferredAuthentications=none -o BatchMode=yes -o ControlPath=none 192.168.1.20");
    strictEqual(authCheckCommand("dev@-oProxyCommand=x"), null);
    strictEqual(authCheckCommand("dev@-oProxy"), null);
    strictEqual(authCheckCommand("-gpubox"), null);
  });

  it("转发用的钥匙：单独的文件、已有就不动、打印公钥", () => {
    strictEqual(
      relayKeyCommand(),
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && { test -e ~/.ssh/orbita_relay || ssh-keygen -q -t ed25519 -N '' -C orbita-relay -f ~/.ssh/orbita_relay; } && cat ~/.ssh/orbita_relay.pub",
    );
    ok(!relayKeyCommand().includes("id_ed25519"));
    ok(bashParses(relayKeyCommand()));
  });

  it("常驻转发：核心那一行；Linux 的完整版是 systemd 用户服务；别的系统只有那一行", () => {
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

  it("中转站自己的 ssh 端口不是 22：命令与 systemd 服务里都带 -p，就在账号@地址前面", () => {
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

describe("要问中转站主人的话", () => {
  const SNIPPET = (account: string): string =>
    [`Match User ${account}`, "    AllowTcpForwarding remote", "    GatewayPorts yes", "    PermitTTY no", "    X11Forwarding no", "    AllowAgentForwarding no", "    ForceCommand /bin/false"].join("\n");

  it("三格填好了：照填（中文）", () => {
    strictEqual(
      relayOwnerMessage(zh.cloud.route, { host: "relay.example.net", port: "2222", account: "tunnel" }),
      [
        "你好！我想借你的服务器 relay.example.net 做个中转站，让同事不用装任何东西就能用 ssh 连到我的一台机器。能帮我配一下吗？",
        "",
        "1. 建一个只用来转发的账号，名字叫 tunnel：不能登录进去执行命令，也不要密码，只放我发给你的那把公钥。",
        "2. 允许它为外面来的连接转发 2222 端口（GatewayPorts）。把下面这段加到 /etc/ssh/sshd_config 的最后，然后重新加载 ssh：",
        "",
        SNIPPET("tunnel"),
        "",
        "3. 把我的公钥按下面这一行放进 ~tunnel/.ssh/authorized_keys，这把钥匙就只能转发 2222 端口：",
        "",
        'restrict,port-forwarding,permitlisten="2222" <我发给你的公钥>',
        "",
        "4. 在服务器的防火墙和云厂商的安全组里都放行 2222 端口。",
        "",
        "弄好之后，请告诉我服务器的地址、端口（2222）和账号名（tunnel）；服务器自己的 ssh 如果不在 22 端口，也告诉我是哪个。谢谢！",
      ].join("\n"),
    );
  });

  it("没填 / 填坏了：用占位，不合格的值进不了这段话（英文）", () => {
    const text = relayOwnerMessage(en.cloud.route, { host: "relay.example.net;reboot", port: "99999", account: "Tunnel$(id)" });
    strictEqual(
      text,
      [
        "Hi! I'd like to use your server as a relay, so colleagues can reach one of my machines over ssh without installing anything. Could you set this up?",
        "",
        "1. A forwarding-only account named <account>: no shell and no password, just the public key I'll send you.",
        "2. Allow it to forward port <port> for connections from outside (GatewayPorts). Add this at the end of /etc/ssh/sshd_config, then reload ssh:",
        "",
        SNIPPET("<account>"),
        "",
        "3. Put my public key in ~<account>/.ssh/authorized_keys as this one line, so the key can only forward port <port>:",
        "",
        'restrict,port-forwarding,permitlisten="<port>" <public key I\'ll send you>',
        "",
        "4. Open TCP port <port> in the server's firewall and in your hosting provider's security group.",
        "",
        "Then please tell me the server's address, the port (<port>) and the account name (<account>). If your server's own ssh doesn't listen on port 22, tell me that port too. Thank you!",
      ].join("\n"),
    );
    ok(!/reboot|99999|\$\(id\)/.test(text));
  });
});

describe("试一次的几种结果（文案）", () => {
  it("中文原话", () => {
    const r = zh.cloud.route.result;
    strictEqual(r.match("mac-mini", "alex@relay.example.net:2222"), "通了，对面就是 mac-mini。之后的邀请会写 alex@relay.example.net:2222，同事那边 0 步。");
    strictEqual(r.mismatch("mac-mini"), "连上了，但对面不是 mac-mini（主机指纹不一样）。");
    strictEqual(r.refused, "连接被拒绝。多半是转发没起来，或者中转站没允许外面连进来（GatewayPorts）。");
    strictEqual(r.timeout, "没有回应。多半是端口没放行（防火墙或云厂商的安全组），或者地址不对。");
    strictEqual(zh.cloud.route.passwordOff("lab-pc"), "Orbita 查过了：lab-pc 现在只收密钥。");
    strictEqual(zh.cloud.route.titleManager("gpubox"), "同事怎么连到 gpubox");
    strictEqual(zh.cloud.route.titleMember("studio"), "怎么连到 studio");
  });
});

describe("中转站第二步：标题说的几样与下面的输入框对得上", () => {
  it("下面是四个输入框，中英文标题都说四样", () => {
    deepStrictEqual([...RELAY_FIELDS], ["host", "port", "account", "sshPort"]);
    strictEqual(relayAskTitle(zh.cloud.route), "向中转站的主人要四样东西");
    strictEqual(relayAskTitle(en.cloud.route), "Ask the relay's owner for four things");
  });

  it("每一样在两种语言里都有标签与占位字", () => {
    for (const m of [zh.cloud.route, en.cloud.route]) {
      for (const key of RELAY_FIELDS) {
        ok(m.field[key].trim() !== "", `${key} 没有标签`);
        ok(m.fieldPlaceholder[key].trim() !== "", `${key} 没有占位字`);
      }
    }
  });

  it("线路页的标题与输入框都从同一份 RELAY_FIELDS 来", () => {
    const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "RouteGuide.tsx"), "utf8");
    const step = page.slice(page.indexOf("<RelayStep n={2}"), page.indexOf("<RelayStep n={3}"));
    ok(step.includes("title={relayAskTitle(r)}"), "第二步的标题不是按字段数说的");
    ok(step.includes("{RELAY_FIELDS.map((key) => ("), "第二步的输入框不是从 RELAY_FIELDS 画的");
  });
});
