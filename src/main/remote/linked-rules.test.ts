/**
 * 本机智能体在互联电脑上动手的纯规则：认哪台、哪些地方不碰、输出怎么截、回给模型的那段字。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ComputerLinks, Link } from "../../shared/remote-links.ts";
import { LINK_WORDS_EN, LINK_WORDS_ZH } from "../../shared/remote-link-words.ts";
import { LINKED_OUTPUT_MAX_CHARS } from "../../shared/linked-computer.ts";
import {
  capText,
  commandTouchesProtected,
  joinPart,
  listText,
  pickComputer,
  protectedPathText,
  readText,
  reachableOf,
  resolvePath,
  runText,
  workspaceNamed,
  workspacePlace,
  type LinkedComputerFacts,
} from "./linked-rules.ts";

const OK: Pick<Link, "state" | "reason"> = { state: "ok", reason: null };

function links(cells: Pick<Link, "state" | "reason">[]): ComputerLinks {
  const ids = ["reachable", "host", "admitted", "named", "agent"] as const;
  const all = ids.map((id, index): Link => ({ id, ...(cells[index] ?? OK) }));
  const first = all.findIndex((link) => link.state !== "ok");
  return { links: all, firstNotOk: first < 0 ? null : first, okCount: all.filter((link) => link.state === "ok").length };
}

function facts(name: string, team: string | null, extra: Partial<LinkedComputerFacts> = {}): LinkedComputerFacts {
  return {
    id: `id-${name}-${team ?? "none"}`,
    name,
    ssh: `lab@${name}.example`,
    team,
    account: "lab",
    os: "linux",
    line: { kind: "direct", address: `lab@${name}.example` },
    links: links([]),
    workspaces: [],
    ...extra,
  };
}

describe("pickComputer：按名字认，同名的用团队分，认不出各一句", () => {
  const all = [facts("gpu-box", "Lab"), facts("gpu-box", "Studio"), facts("mini", null)];

  test("一台都没配：指到 设置 › 互联", () => {
    const picked = pickComputer([], "gpu-box", undefined);
    assert.equal(picked.ok, false);
    assert.match(picked.ok ? "" : picked.error, /No linked computer is set up.*Settings › Interconnect/);
  });

  test("名字不分大小写、去两头空白", () => {
    const picked = pickComputer(all, "  MINI ", undefined);
    assert.equal(picked.ok && picked.computer.name, "mini");
  });

  test("没有这个名字：说没有，并列出有哪些（同名的带团队）", () => {
    const picked = pickComputer(all, "laptop", undefined);
    assert.equal(picked.ok, false);
    const error = picked.ok ? "" : picked.error;
    assert.match(error, /no linked computer called "laptop"/);
    assert.match(error, /gpu-box \(team Lab\), gpu-box \(team Studio\), mini/);
  });

  test("同名两台不给团队：要求说哪个团队，列出团队名", () => {
    const picked = pickComputer(all, "gpu-box", undefined);
    assert.equal(picked.ok, false);
    assert.match(picked.ok ? "" : picked.error, /More than one.*say which team: Lab, Studio/);
  });

  test("给了团队：认出那一台；团队里没有：说不在那个团队", () => {
    const picked = pickComputer(all, "gpu-box", "studio");
    assert.equal(picked.ok && picked.computer.team, "Studio");
    const missing = pickComputer(all, "mini", "Lab");
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? "" : missing.error, /"mini" is not in team "Lab"/);
  });
});

describe("不碰的地方：~/.orbita-shared、~/.claude*/projects、~/.ssh", () => {
  test("路径：~ 开头的按家目录里的位置判，绝对路径按字面判", () => {
    for (const path of ["~/.orbita-shared", "~/.orbita-shared/people.json", "~/.ssh/authorized_keys", "~/.claude/projects/-x/a.jsonl", "~/.claude-team/projects", "/home/lab/.orbita-shared/bin/x", "/home/lab/.claude/projects"]) {
      assert.equal(protectedPathText(path), true, path);
    }
    for (const path of ["~", "~/.claude/settings.json", "~/.claude", "~/projects", "~/work/.sshx", "/srv/data/train.py", "~/.orbita-sharedx"]) {
      assert.equal(protectedPathText(path), false, path);
    }
  });

  test("命令：点了那几个名字的拦下，平常的命令放行", () => {
    for (const command of [
      "cat ~/.orbita-shared/people.json",
      "rm -rf ~/.claude/projects/-x",
      "echo k >> ~/.ssh/authorized_keys",
      "ls $HOME/.claude-team/projects",
      "cat ~/.ssh/config",
      "ls ~/.ssh",
      "cat ~/.ssh/id_ed25519",
      'cat "$HOME/.ssh/id_ed25519"',
      "tar czf k.tgz ${HOME}/.ssh",
      "cd /home/lab/.ssh && ls",
      "cp /root/.ssh/id_rsa .",
      "ls -la ~/.ssh;",
      "find / -path '*/x' -o -path /home/lab/.ssh/",
    ]) {
      assert.equal(commandTouchesProtected(command), true, command);
    }
    for (const command of ["ls ~/.claude", "python3 train.py", "ls ~/projects", "cat ~/work/.sshx", "ls ~/notes/.sshrc", "echo build.ssh", "ssh-keygen -l -f key.pub", "ls /etc/ssh"]) {
      assert.equal(commandTouchesProtected(command), false, command);
    }
  });
});

describe("输出：头尾都在、掐掉的说一声", () => {
  test("joinPart：没掐的头尾直接接上；掐了的标出掐掉多少字节；只有头就是头", () => {
    assert.equal(joinPart({ head: "abc", tail: "", total: 3 }), "abc");
    assert.equal(joinPart({ head: "ab", tail: "cd", total: 4 }), "abcd");
    assert.equal(joinPart({ head: "ab", tail: "yz", total: 104 }), "ab\n[… 100 bytes cut from the middle …]\nyz");
  });

  test("capText：不超不动；超了留头 40%、尾 60%，中间说掐了多少字", () => {
    assert.equal(capText("short", 10), "short");
    const text = "H".repeat(50) + "M".repeat(100) + "T".repeat(50);
    const capped = capText(text, 100);
    assert.ok(capped.startsWith("H".repeat(40) + "\n"));
    assert.ok(capped.endsWith("\n" + "M".repeat(10) + "T".repeat(50)));
    assert.match(capped, /\[… 100 characters cut from the middle …\]/);
  });

  test("runText：命令、目录、退出码、stdout / stderr 都在；空 stdout 说空", () => {
    const text = runText("gpu-box", "ls", { exit: 2, timedOut: false, ms: 1234, cwd: "/home/lab", stdout: "", stderr: "ls: nope\n" }, 60);
    assert.match(text, /^On gpu-box in \/home\/lab: ls\n/);
    assert.match(text, /Exit status 2\. \(1\.2 s\)/);
    assert.match(text, /stdout: \(empty\)/);
    assert.match(text, /stderr:\nls: nope/);
  });

  test("runText：到点被杀说超时、说整组都杀了、指到 handoff_to_cloud；没有退出码", () => {
    const text = runText("gpu-box", "sleep 99", { exit: null, timedOut: true, ms: 5000, cwd: "/home/lab", stdout: "", stderr: "" }, 5);
    assert.match(text, /Stopped after 5 s \(timeout\).*killed.*handoff_to_cloud/);
    assert.doesNotMatch(text, /Exit status/);
  });

  test("runText：要 sudo 的报错带上「别要密码、把命令给人在终端里跑」", () => {
    const sudo = runText("gpu-box", "sudo -n apt install x", { exit: 1, timedOut: false, ms: 10, cwd: "/home/lab", stdout: "", stderr: "sudo: a password is required\n" }, 60);
    assert.match(sudo, /needs sudo.*never be given a password.*Orbita's terminal/);
    const plain = runText("gpu-box", "false", { exit: 1, timedOut: false, ms: 10, cwd: "/home/lab", stdout: "", stderr: "" }, 60);
    assert.doesNotMatch(plain, /sudo/);
  });

  test("runText：两路都很长时各占一半，合起来不超上限多少", () => {
    const long = "x".repeat(LINKED_OUTPUT_MAX_CHARS * 2);
    const text = runText("gpu-box", "yes", { exit: 0, timedOut: false, ms: 1, cwd: "/", stdout: long, stderr: long }, 60);
    assert.ok(text.length < LINKED_OUTPUT_MAX_CHARS + 500, String(text.length));
    assert.equal((text.match(/characters cut from the middle/g) ?? []).length, 2);
  });
});

describe("listText：名字、团队、系统、线路、五个环节、第一个没成立的那一句、共享工作区", () => {
  test("一台全成立、一台缺 Claude Code：后者带卡上那一句；连不上的说动不了", () => {
    const ready = facts("gpu-box", "Lab", {
      workspaces: [{ name: "gen", dir: "/srv/gen", attached: ["/data/cifar"] }],
      line: { kind: "tailscale", address: "lab@gpu-box.example" },
    });
    const noClaude = facts("mini", null, { os: "macos", links: links([OK, OK, OK, OK, { state: "broken", reason: "no-claude" }]) });
    const offline = facts("old", null, { links: links([{ state: "broken", reason: "timeout" }, { state: "todo", reason: null }]) });
    const text = listText([ready, noClaude, offline], LINK_WORDS_EN);
    assert.match(text, /^Linked computers \(3\):/);
    assert.match(text, /- gpu-box · team Lab\n {2}team account: lab\n {2}system: Linux\n {2}line in use: Tailscale · lab@gpu-box\.example/);
    assert.match(text, /\(5\/5\)\n {2}shared workspaces: gen \(\/srv\/gen; also \/data\/cifar\)/);
    assert.match(text, /- mini\n[\s\S]*system: macOS[\s\S]*The agent there works: broken now \(4\/5\)\n {2}not in place — The agent there works: The team account lab on mini has no Claude Code/);
    assert.match(text, /- old[\s\S]*not in place — Reachable: Can't connect[\s\S]*can't reach it until the first links hold again/);
    assert.doesNotMatch(text.split("- old")[0] ?? "", /can't reach it/);
  });

  test("那一句按界面语言（中文卡上的话）；没有共享工作区说 none", () => {
    const named = facts("gpu-box", "Lab", { links: links([OK, OK, OK, { state: "todo", reason: null }, OK]) });
    const text = listText([named], LINK_WORDS_ZH);
    assert.match(text, /not in place — 你有名字: 起个名字/);
    assert.match(text, /shared workspaces: none/);
  });

  test("命令行智能体一行：路径、Claude Code 登没登录、没装、不知道；没给就不讲这一行", () => {
    const text = listText(
      [
        facts("gpu-box", "Lab", {
          agents: [
            { id: "claude-code", present: true, path: "/home/lab/.local/bin/claude", loggedIn: true },
            { id: "codex", present: false },
            { id: "kimi", present: null },
            { id: "antigravity", present: true },
          ],
        }),
      ],
      LINK_WORDS_EN,
    );
    assert.match(text, /\n {2}command-line agents: Claude Code \/home\/lab\/\.local\/bin\/claude \(logged in\); Codex not installed; Kimi unknown; Antigravity installed, path unknown\n/);
    assert.doesNotMatch(listText([facts("gpu-box", "Lab")], LINK_WORDS_EN), /command-line agents/);
  });

  test("一台都没有：指到 设置 › 互联", () => {
    assert.match(listText([], LINK_WORDS_EN), /Settings › Interconnect/);
  });

  test("不带钥匙、邀请码之类：只有名字、账号、地址", () => {
    const text = listText([facts("gpu-box", "Lab")], LINK_WORDS_EN);
    assert.doesNotMatch(text, /key:|token|invite|BEGIN/i);
  });

  test("reachableOf：前三个环节成立才算连得上，第四个不挡", () => {
    assert.equal(reachableOf(facts("a", null, { links: links([OK, OK, OK, { state: "todo", reason: null }]) })), true);
    assert.equal(reachableOf(facts("a", null, { links: links([OK, OK, { state: "broken", reason: "no-key" }]) })), false);
  });
});

describe("路径", () => {
  const gen = { name: "gen", dir: "/srv/gen", attached: ["/data/cifar"] };
  const gen2 = { name: "gen-sub", dir: "/srv/gen/sub", attached: [] };

  test("resolvePath：绝对与 ~/ 原样（折掉 . 和 ..）；相对的按工作区主文件夹；不给工作区的相对路径不认", () => {
    assert.deepEqual(resolvePath("/srv/gen/./a/../b.txt", null), { ok: true, path: "/srv/gen/b.txt" });
    assert.deepEqual(resolvePath("~/notes/../todo.md", null), { ok: true, path: "~/todo.md" });
    assert.deepEqual(resolvePath("~", null), { ok: true, path: "~" });
    assert.deepEqual(resolvePath("src/train.py", gen), { ok: true, path: "/srv/gen/src/train.py" });
    const relative = resolvePath("train.py", null);
    assert.equal(relative.ok, false);
    assert.match(relative.ok ? "" : relative.error, /is relative/);
  });

  test("resolvePath：~ 往上爬出家目录不替它猜；带 NUL 的不认", () => {
    assert.equal(resolvePath("~/../other/x", null).ok, false);
    assert.equal(resolvePath("a\u0000b", gen).ok, false);
    assert.deepEqual(resolvePath("/../etc/hostname", null), { ok: true, path: "/etc/hostname" });
  });

  test("workspacePlace：落在哪个工作区的哪个文件夹（最长的根赢）；外面的是 null", () => {
    assert.deepEqual(workspacePlace([gen, gen2], "/srv/gen/a.txt"), { dir: "/srv/gen", root: "/srv/gen" });
    assert.deepEqual(workspacePlace([gen, gen2], "/srv/gen/sub/a.txt"), { dir: "/srv/gen/sub", root: "/srv/gen/sub" });
    assert.deepEqual(workspacePlace([gen, gen2], "/data/cifar/labels.csv"), { dir: "/srv/gen", root: "/data/cifar" });
    assert.equal(workspacePlace([gen], "/srv/general/a.txt"), null);
    assert.equal(workspacePlace([gen], "~/a.txt"), null);
  });

  test("workspaceNamed：按名字认、不分大小写", () => {
    const computer = facts("gpu-box", "Lab", { workspaces: [gen] });
    assert.equal(workspaceNamed(computer, "GEN")?.dir, "/srv/gen");
    assert.equal(workspaceNamed(computer, "games"), null);
  });

  test("readText：二进制只报大小；只给了前面一段的说明怎么读其余的", () => {
    assert.match(readText("gpu-box", { path: "/x.bin", size: 9, binary: true, text: "", shown: 9 }), /binary file \(9 bytes\); it is not shown/);
    const cut = readText("gpu-box", { path: "/big.log", size: 1000, binary: false, text: "head", shown: 4 });
    assert.match(cut, /^\/big\.log on gpu-box \(1000 bytes\):\nhead\n\[… only the first 4 bytes are shown/);
    assert.doesNotMatch(readText("gpu-box", { path: "/a", size: 4, binary: false, text: "head", shown: 4 }), /only the first/);
  });
});
