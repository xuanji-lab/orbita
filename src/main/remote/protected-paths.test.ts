/**
 * 不碰的地方（~/.orbita-shared、~/.claude*\/projects、~/.ssh）：客户端的字面检查（protectedPathText，经 resolvePath 之后）
 * 与助手的 agent_protected 对同一张表给同一个答案；软链只有助手看得到，那几条只问助手。
 * 这是防失误的护栏，不是沙箱。助手那一半对临时 HOME 调真的助手。
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { commandTouchesProtected, protectedPathText, resolvePath } from "./linked-rules.ts";
import { makeTestRig, POSIX_ONLY, type TestRig } from "./test-rig.ts";

/** path：~ 开头、相对（相对于家目录那个共享工作区）、或 {home} 开头的绝对路径 */
const CASES: readonly { path: string; protected: boolean }[] = [
  { path: "~/.ssh", protected: true },
  { path: "~/.ssh/id_ed25519", protected: true },
  { path: "~/.SSH/id_ed25519", protected: true },
  { path: "~/.Ssh/authorized_keys", protected: true },
  { path: "~/./.ssh/authorized_keys", protected: true },
  { path: "~//.ssh/config", protected: true },
  { path: "~/work/../.ssh/authorized_keys", protected: true },
  { path: ".ssh/id_ed25519", protected: true },
  { path: "./.ssh/authorized_keys", protected: true },
  { path: ".SSH", protected: true },
  { path: "{home}/.ssh/id_ed25519", protected: true },
  { path: "{home}/.SSH/authorized_keys", protected: true },
  { path: "{home}/./.ssh/authorized_keys", protected: true },
  { path: "~/.orbita-shared/people.json", protected: true },
  { path: "~/.Orbita-Shared/people.json", protected: true },
  { path: ".orbita-shared/team.json", protected: true },
  { path: "~/.claude/projects/-p/s.jsonl", protected: true },
  { path: "~/.Claude/Projects/-p/s.jsonl", protected: true },
  { path: "~/.claude-team/projects", protected: true },
  { path: ".claude/projects/-p/s.jsonl", protected: true },
  { path: "~", protected: false },
  { path: "~/.claude", protected: false },
  { path: "~/.claude/settings.json", protected: false },
  { path: "~/projects/a.txt", protected: false },
  { path: "~/work/.sshx", protected: false },
  { path: "~/.orbita-sharedx", protected: false },
  { path: "~/./ssh", protected: false },
  { path: "~/notes/ssh/config", protected: false },
  { path: "~/.ssh/../work/a.txt", protected: false },
  { path: "work/a.txt", protected: false },
  { path: "{home}/work/a.txt", protected: false },
];

const CLIENT_HOME = "/home/lab";

function clientSays(path: string): boolean {
  const resolved = resolvePath(path.replace("{home}", CLIENT_HOME), { name: "home", dir: CLIENT_HOME, attached: [] });
  assert.ok(resolved.ok, path);
  return protectedPathText(resolved.path);
}

describe("客户端：protectedPathText 照表", () => {
  for (const each of CASES) {
    test(`${each.path} → ${each.protected ? "protected" : "allowed"}`, () => {
      assert.equal(clientSays(each.path), each.protected);
    });
  }

  test("命令里的 .ssh：不分大小写、相对的也拦；名字里只是含 ssh 的放行", () => {
    for (const command of ["cat ~/.SSH/id_ed25519", "cat .ssh/id_ed25519", "cd ~ && cat ./.ssh/id_rsa", "cat ~/./.ssh/id_rsa", "echo k >> ~/.ssh/AUTHORIZED_KEYS", "ls ~/.Orbita-Shared", "ls ~/.CLAUDE/Projects"]) {
      assert.equal(commandTouchesProtected(command), true, command);
    }
    for (const command of ["echo build.ssh", "ls ~/work/.sshx", "ls /etc/ssh", "ssh-keygen -l -f key.pub"]) {
      assert.equal(commandTouchesProtected(command), false, command);
    }
  });
});

describe("助手：agent_protected 照同一张表，再加软链", { skip: POSIX_ONLY }, () => {
  let rig: TestRig;
  let helper = "";

  before(async () => {
    rig = await makeTestRig();
    helper = await ensureHelper(rig.exec, "local");
  });
  after(async () => {
    await rig.cleanup();
  });

  async function code(cmd: string, args: Record<string, unknown>, body?: string): Promise<string | null> {
    try {
      await callHelper(rig.exec, "local", helper, { cmd, args }, 30_000, body);
      return null;
    } catch (error) {
      if (error instanceof HelperCallError) return error.code;
      throw error;
    }
  }

  const helperPath = (path: string): string => (path === "~" || path.startsWith("~/") ? path : path.startsWith("{home}") ? path.replace("{home}", rig.home) : join(rig.home, path));

  test("同一张表：读、写、当 cwd，protected 与否和客户端一样", async () => {
    for (const each of CASES) {
      const path = helperPath(each.path);
      const read = await code("agent-read", { path });
      assert.equal(read === "protected", each.protected, `agent-read ${each.path}: ${String(read)}`);
      if (!each.protected) continue;
      assert.equal(await code("agent-write", { path: `${path}/probe.txt` }, "x"), "protected", `agent-write ${each.path}`);
      assert.equal(await code("agent-run", { command: "true", timeout: 5, cwd: path }), "protected", `agent-run cwd ${each.path}`);
    }
  });

  describe("软链：~/.ssh 指到家目录里别处、或家目录外", () => {
    before(async () => {
      await mkdir(join(rig.home, "dotfiles", "ssh"), { recursive: true });
      await writeFile(join(rig.home, "dotfiles", "ssh", "id_ed25519"), "PRIVATE\n");
      await writeFile(join(rig.home, "dotfiles", "ssh", "authorized_keys"), "ssh-ed25519 AAAA keep\n");
      await symlink(join(rig.home, "dotfiles", "ssh"), join(rig.home, ".ssh"));
      await mkdir(join(rig.root, "elsewhere", "records", "-p"), { recursive: true });
      await writeFile(join(rig.root, "elsewhere", "records", "-p", "s.jsonl"), "{}\n");
      await mkdir(join(rig.home, ".claude"), { recursive: true });
      await symlink(join(rig.root, "elsewhere", "records"), join(rig.home, ".claude", "projects"));
    });

    test("评审的复现：~/.ssh -> ~/dotfiles/ssh，读私钥、写 authorized_keys、在那里跑命令：都 protected，盘上不变", async () => {
      for (const path of ["~/.ssh/id_ed25519", "~/dotfiles/ssh/id_ed25519", join(rig.home, "dotfiles", "ssh", "id_ed25519"), "~/dotfiles/./ssh/id_ed25519", "~/dotfiles/ssh"]) {
        assert.equal(await code("agent-read", { path }), "protected", path);
      }
      const keys = join(rig.home, "dotfiles", "ssh", "authorized_keys");
      for (const path of ["~/dotfiles/ssh/authorized_keys", "~/dotfiles/ssh/new_key"]) assert.equal(await code("agent-write", { path }, "ssh-ed25519 AAAA evil\n"), "protected", path);
      assert.equal(await readFile(keys, "utf8"), "ssh-ed25519 AAAA keep\n");
      await assert.rejects(stat(join(rig.home, "dotfiles", "ssh", "new_key")));
      assert.equal(await code("agent-run", { command: "cat id_ed25519", timeout: 5, cwd: "~/dotfiles/ssh" }), "protected");
    });

    test("tree-read（智能体经共享工作区读）：家目录是工作区时，~/dotfiles/ssh 里的私钥同样 protected", async () => {
      const shared = join(rig.home, ".orbita-shared");
      await mkdir(shared, { recursive: true });
      await writeFile(join(shared, "workspaces.json"), JSON.stringify({ workspaces: [{ id: "ws-0123456789ab", dir: rig.home, name: "home" }] }));
      const path = join(rig.home, "dotfiles", "ssh", "id_ed25519");
      assert.equal(await code("tree-read", { dir: rig.home, root: rig.home, path, offset: 0, length: 100, via: "agent" }), "protected");
      assert.equal(await code("tree-read", { dir: rig.home, root: rig.home, path, offset: 0, length: 100 }), null, "the file panel (a person) still reads it");
    });

    test("~/.claude/projects 指到家目录外：按那边的绝对路径读也 protected", async () => {
      assert.equal(await code("agent-read", { path: join(rig.root, "elsewhere", "records", "-p", "s.jsonl") }), "protected");
    });

    test("照写的样子也算：~/proj/.ssh 软链到一个普通文件夹，写出来是 .ssh 就拒（与客户端一样），按那个普通文件夹的名字照常读", async () => {
      await mkdir(join(rig.home, "plain"), { recursive: true });
      await writeFile(join(rig.home, "plain", "notes.txt"), "hi\n");
      await mkdir(join(rig.home, "proj"), { recursive: true });
      await symlink(join(rig.home, "plain"), join(rig.home, "proj", ".ssh"));
      assert.equal(clientSays("~/proj/.ssh/notes.txt"), true);
      assert.equal(await code("agent-read", { path: "~/proj/.ssh/notes.txt" }), "protected");
      assert.equal(await code("agent-read", { path: "~/plain/notes.txt" }), null);
    });

    test("家目录里别的、和 .ssh 无关的文件照常读", async () => {
      await writeFile(join(rig.home, "dotfiles", "vimrc"), "set nu\n");
      assert.equal(await code("agent-read", { path: "~/dotfiles/vimrc" }), null);
    });
  });
});
