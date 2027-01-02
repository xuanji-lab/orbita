/**
 * 本机智能体在互联电脑上动手，走测试用执行器（test-rig：本机 sh 扮演 ssh，HOME 是临时目录）：
 * 上传助手、经 stdin 传请求、助手的 agent-run / agent-read / agent-write 与文件面板的 tree-read 都是生产同一条路，只是没有网络。
 */
import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { HelperCallError, HelperTransportError, callHelper, ensureHelper, helperSha } from "./helper-client.ts";
import { failureText, LinkedComputersService, looksBinary } from "./linked-computers.ts";
import { PROTECTED_REFUSAL, type LinkedComputerFacts } from "./linked-rules.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, type TestRig } from "./test-rig.ts";
import { missingTool } from "../../shared/test-env.test-util.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";
import type { ComputerLinks } from "../../shared/remote-links.ts";
import { LINK_WORDS_EN } from "../../shared/remote-link-words.ts";
import { LINKED_READ_MAX_BYTES, type LinkedAction, type LinkedOutcome } from "../../shared/linked-computer.ts";

const SSH = "lab@gpu-box.example";
const ALL_OK: ComputerLinks = {
  links: (["reachable", "host", "admitted", "named", "agent"] as const).map((id) => ({ id, state: "ok", reason: null })),
  firstNotOk: null,
  okCount: 5,
};

let rig: TestRig;
let outsideRoot = "";
const main = (): string => join(rig.home, "srv", "gen");
const attached = (): string => join(rig.home, "data", "cifar");

function facts(): LinkedComputerFacts {
  return {
    id: "c1",
    name: "gpu-box",
    ssh: SSH,
    team: "Lab",
    account: "lab",
    os: "linux",
    line: { kind: "direct", address: SSH },
    links: ALL_OK,
    workspaces: [{ name: "gen", dir: main(), attached: [attached()] }],
  };
}

interface Recorder {
  exec: SshExecutor;
  helperCalls: string[];
}

/** 记下每一次助手调用的 cmd（断言走的是哪一个助手命令） */
function recording(inner: SshExecutor): Recorder {
  const helperCalls: string[] = [];
  return {
    helperCalls,
    exec: (request: SshExecRequest): Promise<SshExecResult> => {
      const parsed = helperRequestOf(request);
      if (parsed !== null) helperCalls.push(parsed.cmd);
      return inner(request);
    },
  };
}

function service(exec: SshExecutor | null): LinkedComputersService {
  return new LinkedComputersService({ facts: async () => [facts()], exec, words: async () => LINK_WORDS_EN });
}

async function ok(outcome: Promise<LinkedOutcome>): Promise<string> {
  const result = await outcome;
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  return result.ok ? result.text : "";
}

async function fails(outcome: Promise<LinkedOutcome>): Promise<string> {
  const result = await outcome;
  assert.equal(result.ok, false, result.ok ? result.text : "");
  return result.ok ? "" : result.error;
}

const run = (command: string, extra: Partial<Extract<LinkedAction, { action: "run" }>> = {}): LinkedAction => ({ action: "run", computer: "gpu-box", command, timeoutS: 20, ...extra });

before(async () => {
  rig = await makeTestRig();
  outsideRoot = await mkdtemp(join(tmpdir(), "orbita-linked-outside-"));
});

after(async () => {
  await rig.cleanup();
  await rm(outsideRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const name of ["srv", "data", "notes", "bg.pid", "svc.pid", ".ssh", ".claude", ".claude-team", "keys-link", "rec-link", "rec2-link", "big.log", "blob.bin", "link-to-shared", "link-dir"]) await rm(join(rig.home, name), { recursive: true, force: true });
  const shared = join(rig.home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await mkdir(join(main(), "src"), { recursive: true });
  await mkdir(attached(), { recursive: true });
  await writeFile(join(main(), "README.md"), "# gen\n");
  await writeFile(join(attached(), "labels.csv"), "a,b\n");
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: [] }));
  await writeFile(
    join(shared, "workspaces.json"),
    JSON.stringify({ workspaces: [{ id: "ws-0123456789ab", dir: main(), name: "gen", attached: [{ dir: attached(), addedBy: { id: "aa".repeat(16) }, addedAt: 1 }] }] }),
  );
});

describe("linked_run：经同一个执行器、非交互、输出有上限、有退出码、到点整组杀掉", () => {
  test("stdout、stderr、退出码都回来；默认在家目录", { skip: POSIX_ONLY }, async () => {
    const text = await ok(service(rig.exec).handle(run("echo hi; echo oops >&2; exit 3")));
    assert.match(text, new RegExp(`^On gpu-box in ${rig.home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: echo hi`));
    assert.match(text, /Exit status 3\./);
    assert.match(text, /stdout:\nhi\n/);
    assert.match(text, /stderr:\noops/);
  });

  test("cwd 给共享工作区的名字：在它的主文件夹里跑；给 ~/ 路径也认", { skip: POSIX_ONLY }, async () => {
    assert.match(await ok(service(rig.exec).handle(run("pwd", { cwd: "gen" }))), new RegExp(`stdout:\n${main().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n`));
    assert.match(await ok(service(rig.exec).handle(run("pwd", { cwd: "~/srv" }))), /stdout:\n.*\/home\/srv\n/);
  });

  test("没有终端也没有输入：等输入的命令读到文件尾就结束，不挂住", { skip: POSIX_ONLY }, async () => {
    const started = Date.now();
    const text = await ok(service(rig.exec).handle(run('read line; echo "got:[$line]"; tty || true')));
    assert.match(text, /got:\[\]/);
    assert.match(text, /not a tty/);
    assert.ok(Date.now() - started < 10_000);
  });

  test("到点：说超时、没有退出码；命令和它起的子进程都没了", { skip: POSIX_ONLY }, async () => {
    const text = await ok(service(rig.exec).handle(run("sleep 300 & echo $! > ~/bg.pid; wait", { timeoutS: 1 })));
    assert.match(text, /Stopped after 1 s \(timeout\)/);
    assert.doesNotMatch(text, /Exit status/);
    const pid = Number((await readFile(join(rig.home, "bg.pid"), "utf8")).trim());
    assert.throws(() => process.kill(pid, 0));
  });

  test("命令退了留在后台的也收掉（不让它在那台电脑上悄悄跑下去）", { skip: POSIX_ONLY }, async () => {
    const text = await ok(service(rig.exec).handle(run("nohup sleep 300 >/dev/null 2>&1 & echo $! > ~/bg.pid; echo started")));
    assert.match(text, /Exit status 0\.[\s\S]*started/);
    const pid = Number((await readFile(join(rig.home, "bg.pid"), "utf8")).trim());
    assert.throws(() => process.kill(pid, 0));
  });

  test("有意留下的服务：在自己的会话里起的（setsid）活过命令；同一条命令里普通的后台子进程照样收掉", { skip: POSIX_ONLY || missingTool("setsid") }, async () => {
    const text = await ok(service(rig.exec).handle(run("setsid sleep 300 >/dev/null 2>&1 </dev/null & echo $! > ~/svc.pid; sleep 300 & echo $! > ~/bg.pid; echo started")));
    assert.match(text, /Exit status 0\.[\s\S]*started/);
    const svc = Number((await readFile(join(rig.home, "svc.pid"), "utf8")).trim());
    const bg = Number((await readFile(join(rig.home, "bg.pid"), "utf8")).trim());
    try {
      assert.doesNotThrow(() => process.kill(svc, 0), "setsid 起的那个该还在");
      assert.throws(() => process.kill(bg, 0), "普通后台子进程该被收掉");
    } finally {
      try {
        process.kill(svc, "SIGKILL");
      } catch {
        // 已经没了
      }
    }
  });

  test("输出很多：头尾都在，中间说掐了多少", { skip: POSIX_ONLY }, async () => {
    const text = await ok(service(rig.exec).handle(run("echo FIRST; head -c 300000 /dev/zero | tr '\\0' a; echo; echo LAST")));
    assert.match(text, /stdout:\nFIRST\n/);
    assert.match(text, /LAST\n?$/);
    assert.match(text, /cut from the middle/);
    assert.ok(text.length < 40_000, String(text.length));
  });

  test("sudo 要密码：不会挂在密码提示上，回的话里说把命令给人在终端里跑", { skip: POSIX_ONLY }, async () => {
    const fakeSudo = join(rig.fakeBin, "sudo");
    await writeFile(fakeSudo, "#!/bin/sh\necho 'sudo: a password is required' >&2\nexit 1\n");
    await chmod(fakeSudo, 0o755);
    try {
      const text = await ok(service(rig.exec).handle(run("sudo -n apt-get install -y htop")));
      assert.match(text, /Exit status 1\.[\s\S]*needs sudo[\s\S]*Orbita's terminal/);
    } finally {
      await rm(fakeSudo, { force: true });
    }
  });

  test("点了不碰的地方：不连那台电脑就拒；cwd 落在那里也拒", async () => {
    const before = rig.calls();
    assert.equal(await fails(service(rig.exec).handle(run("cat ~/.orbita-shared/people.json"))), PROTECTED_REFUSAL);
    for (const command of ["ls ~/.ssh", 'cat "$HOME/.ssh/id_ed25519"', "tar czf /tmp/k.tgz /home/team/.ssh"]) {
      assert.equal(await fails(service(rig.exec).handle(run(command))), PROTECTED_REFUSAL, command);
    }
    assert.equal(await fails(service(rig.exec).handle(run("ls", { cwd: "~/.ssh" }))), PROTECTED_REFUSAL);
    assert.equal(rig.calls(), before);
  });

  test("cwd 经软链接落进 ~/.orbita-shared：字面上看不出，助手按 realpath 拒", { skip: POSIX_ONLY }, async () => {
    await symlink(join(rig.home, ".orbita-shared"), join(rig.home, "link-dir"));
    assert.equal(await fails(service(rig.exec).handle(run("ls", { cwd: "~/link-dir" }))), PROTECTED_REFUSAL);
  });

  test("认不出那台、工作目录不是工作区也不是路径：各一句，不连", async () => {
    const before = rig.calls();
    assert.match(await fails(service(rig.exec).handle(run("ls", { computer: "laptop" }))), /no linked computer called "laptop"/);
    assert.match(await fails(service(rig.exec).handle(run("ls", { cwd: "games" }))), /neither a shared workspace on gpu-box nor an absolute or ~\/ path/);
    assert.equal(rig.calls(), before);
  });
});

describe("linked_read_file：共享工作区里走文件面板的 tree-read，别处走 agent-read；有大小上限，二进制说清楚", () => {
  test("工作区里（相对路径 + workspace，或附加文件夹的绝对路径）：tree-read", { skip: POSIX_ONLY }, async () => {
    const recorder = recording(rig.exec);
    const svc = service(recorder.exec);
    assert.match(await ok(svc.handle({ action: "read", computer: "gpu-box", path: "README.md", workspace: "gen" })), /README\.md on gpu-box \(6 bytes\):\n# gen\n/);
    assert.match(await ok(svc.handle({ action: "read", computer: "gpu-box", path: join(attached(), "labels.csv") })), /a,b/);
    assert.deepEqual(recorder.helperCalls.filter((cmd) => cmd.startsWith("tree-") || cmd.startsWith("agent-")), ["tree-read", "tree-read"]);
  });

  test("别处：agent-read；超过上限只给前面一段并说怎么读其余的", { skip: POSIX_ONLY }, async () => {
    await mkdir(join(rig.home, "notes"), { recursive: true });
    await writeFile(join(rig.home, "notes", "todo.md"), "buy gpu\n");
    await writeFile(join(rig.home, "big.log"), "x".repeat(LINKED_READ_MAX_BYTES + 10));
    const recorder = recording(rig.exec);
    const svc = service(recorder.exec);
    assert.match(await ok(svc.handle({ action: "read", computer: "gpu-box", path: "~/notes/todo.md" })), /todo\.md on gpu-box \(8 bytes\):\nbuy gpu/);
    const big = await ok(svc.handle({ action: "read", computer: "gpu-box", path: "~/big.log" }));
    assert.match(big, new RegExp(`\\(${String(LINKED_READ_MAX_BYTES + 10)} bytes\\)`));
    assert.match(big, new RegExp(`only the first ${String(LINKED_READ_MAX_BYTES)} bytes are shown`));
    assert.ok(recorder.helperCalls.includes("agent-read"));
  });

  test("二进制：只报大小，不把字节塞给模型", { skip: POSIX_ONLY }, async () => {
    await writeFile(join(rig.home, "blob.bin"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2, 3]));
    assert.match(await ok(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "~/blob.bin" })), /is a binary file \(8 bytes\); it is not shown/);
  });

  test("不在、是文件夹：各一句", { skip: POSIX_ONLY }, async () => {
    assert.match(await fails(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "~/nope.txt" })), /^Not found on gpu-box/);
    assert.match(await fails(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "~/srv" })), /not a regular file on gpu-box/);
  });

  test("助手的数据：字面上的不连就拒；经软链接的助手按 realpath 拒", { skip: POSIX_ONLY }, async () => {
    assert.equal(await fails(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "~/.orbita-shared/people.json" })), PROTECTED_REFUSAL);
    await symlink(join(rig.home, ".orbita-shared", "people.json"), join(rig.home, "link-to-shared"));
    assert.equal(await fails(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "~/link-to-shared" })), PROTECTED_REFUSAL);
  });

  test("没有这个工作区、相对路径不给工作区：各一句", async () => {
    assert.match(await fails(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "a.txt", workspace: "games" })), /no shared workspace called "games".*Its shared workspaces: gen/);
    assert.match(await fails(service(rig.exec).handle({ action: "read", computer: "gpu-box", path: "a.txt" })), /is relative/);
  });
});

describe("linked_write_file：整份写、补上级文件夹，只在家目录或共享工作区里，不碰助手的数据", () => {
  test("新文件连上级一起建；再写一次是替换，原来的权限留着", { skip: POSIX_ONLY }, async () => {
    const svc = service(rig.exec);
    assert.match(await ok(svc.handle({ action: "write", computer: "gpu-box", path: "~/notes/deep/plan.md", content: "# plan\n" })), /^Created .*notes\/deep\/plan\.md on gpu-box \(7 bytes\)/);
    const file = join(rig.home, "notes", "deep", "plan.md");
    assert.equal(await readFile(file, "utf8"), "# plan\n");
    await chmod(file, 0o640);
    assert.match(await ok(svc.handle({ action: "write", computer: "gpu-box", path: "~/notes/deep/plan.md", content: "v2" })), /^Replaced /);
    assert.equal(await readFile(file, "utf8"), "v2");
    assert.equal((await stat(file)).mode & 0o777, 0o640);
  });

  test("相对路径 + 工作区：写进它的主文件夹", { skip: POSIX_ONLY }, async () => {
    await ok(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: "src/train.py", workspace: "gen", content: "print(1)\n" }));
    assert.equal(await readFile(join(main(), "src", "train.py"), "utf8"), "print(1)\n");
  });

  test("家目录和工作区之外：拒", { skip: POSIX_ONLY }, async () => {
    const target = join(outsideRoot, "x.txt");
    assert.match(await fails(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: target, content: "x" })), /only inside the team account's home folder or a shared workspace/);
    await assert.rejects(stat(target));
  });

  test("助手的数据：字面上的拒；经软链接的文件夹写进去也拒，原文件不变", { skip: POSIX_ONLY }, async () => {
    const people = join(rig.home, ".orbita-shared", "people.json");
    const before = await readFile(people, "utf8");
    assert.equal(await fails(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: "~/.orbita-shared/people.json", content: "{}" })), PROTECTED_REFUSAL);
    await symlink(join(rig.home, ".orbita-shared"), join(rig.home, "link-dir"));
    assert.equal(await fails(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: "~/link-dir/people.json", content: "{}" })), PROTECTED_REFUSAL);
    assert.equal(await fails(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: "~/link-dir/new.json", content: "{}" })), PROTECTED_REFUSAL);
    assert.equal(await readFile(people, "utf8"), before);
    await assert.rejects(stat(join(rig.home, ".orbita-shared", "new.json")));
  });

  test("没有这个工作区：什么都不发，那一句列出有哪些", async () => {
    const before = rig.calls();
    const error = await fails(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: "a.txt", workspace: "games", content: "x" }));
    assert.match(error, /gpu-box has no shared workspace called "games"\. Its shared workspaces: gen\./);
    assert.equal(rig.calls(), before);
  });

  test("目标是文件夹：拒", { skip: POSIX_ONLY }, async () => {
    assert.match(await fails(service(rig.exec).handle({ action: "write", computer: "gpu-box", path: "~/srv", content: "x" })), /not a regular file/);
  });
});

describe("助手自己按 realpath 拒 ~/.ssh 与 Claude Code 的会话记录（主进程那道字面检查之外的一道）", { skip: POSIX_ONLY }, () => {
  /** 直接调助手：绕过主进程的字面检查，看助手本身拒不拒 */
  async function helperCode(cmd: string, path: string, body?: string): Promise<string | null> {
    const helper = await ensureHelper(rig.exec, SSH);
    try {
      await callHelper(rig.exec, SSH, helper, { cmd, args: { path } }, 30_000, body);
      return null;
    } catch (error) {
      if (error instanceof HelperCallError) return error.code;
      throw error;
    }
  }

  beforeEach(async () => {
    for (const dir of [join(rig.home, ".ssh"), join(rig.home, ".claude", "projects", "-p"), join(rig.home, ".claude-team", "projects", "-p")]) await mkdir(dir, { recursive: true });
    await writeFile(join(rig.home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAA test\n");
    await writeFile(join(rig.home, ".claude", "projects", "-p", "s.jsonl"), "{}\n");
    await writeFile(join(rig.home, ".claude-team", "projects", "-p", "s.jsonl"), "{}\n");
    await symlink(join(rig.home, ".ssh"), join(rig.home, "keys-link"));
    await symlink(join(rig.home, ".claude", "projects"), join(rig.home, "rec-link"));
    await symlink(join(rig.home, ".claude-team", "projects"), join(rig.home, "rec2-link"));
  });

  const cases = (): [string, string, string][] => [
    [".ssh 绝对路径", join(rig.home, ".ssh", "authorized_keys"), join(rig.home, ".ssh", "new_key")],
    [".ssh 经软链接", join(rig.home, "keys-link", "authorized_keys"), join(rig.home, "keys-link", "new_key")],
    [".claude/projects 绝对路径", join(rig.home, ".claude", "projects", "-p", "s.jsonl"), join(rig.home, ".claude", "projects", "-p", "new.jsonl")],
    [".claude/projects 经软链接", join(rig.home, "rec-link", "-p", "s.jsonl"), join(rig.home, "rec-link", "-p", "new.jsonl")],
    [".claude-team/projects 绝对路径", join(rig.home, ".claude-team", "projects", "-p", "s.jsonl"), join(rig.home, ".claude-team", "projects", "-p", "new.jsonl")],
    [".claude-team/projects 经软链接", join(rig.home, "rec2-link", "-p", "s.jsonl"), join(rig.home, "rec2-link", "-p", "new.jsonl")],
  ];

  test("读：一律 protected", async () => {
    for (const [what, existing] of cases()) assert.equal(await helperCode("agent-read", existing), "protected", what);
  });

  test("写（改已有的、建新的）：一律 protected，盘上不变", async () => {
    for (const [what, existing, fresh] of cases()) {
      const before = await readFile(existing, "utf8");
      assert.equal(await helperCode("agent-write", existing, "x"), "protected", `${what}（已有）`);
      assert.equal(await helperCode("agent-write", fresh, "x"), "protected", `${what}（新建）`);
      assert.equal(await readFile(existing, "utf8"), before, what);
      await assert.rejects(stat(fresh), what);
    }
  });

  test("共享工作区就是家目录、或把 ~/.ssh 附加进来：智能体经 tree-read 读那里同样 protected；文件面板（人）照旧能读", async () => {
    await writeFile(join(rig.home, ".ssh", "id_test"), "PRIVATE\n");
    const shared = join(rig.home, ".orbita-shared", "workspaces.json");
    const before = await readFile(shared, "utf8");
    try {
      await writeFile(
        shared,
        JSON.stringify({ workspaces: [{ id: "ws-0123456789ab", dir: rig.home, name: "home", attached: [{ dir: join(rig.home, ".ssh"), addedBy: { id: "aa".repeat(16) }, addedAt: 1 }] }] }),
      );
      const homeFacts = (): LinkedComputerFacts => ({ ...facts(), workspaces: [{ name: "home", dir: rig.home, attached: [join(rig.home, ".ssh")] }] });
      const recorder = recording(rig.exec);
      const svc = new LinkedComputersService({ facts: async () => [homeFacts()], exec: recorder.exec, words: async () => LINK_WORDS_EN });
      for (const [path, workspace] of [[join(rig.home, ".ssh", "id_test"), undefined], [".ssh/id_test", "home"], [join(rig.home, ".claude", "projects", "-p", "s.jsonl"), undefined]] as const) {
        const error = await fails(svc.handle({ action: "read", computer: "gpu-box", path, ...(workspace === undefined ? {} : { workspace }) }));
        assert.equal(error, PROTECTED_REFUSAL, path);
      }
      assert.ok(!recorder.helperCalls.includes("tree-read"), "the literal check refuses these before any ssh");
      for (const [path, workspace] of [[join(rig.home, "keys-link", "id_test"), undefined], ["keys-link/id_test", "home"], [join(rig.home, "rec-link", "-p", "s.jsonl"), undefined]] as const) {
        const error = await fails(svc.handle({ action: "read", computer: "gpu-box", path, ...(workspace === undefined ? {} : { workspace }) }));
        assert.equal(error, PROTECTED_REFUSAL, path);
      }
      assert.ok(recorder.helperCalls.includes("tree-read"), "a link the literal check cannot see went through tree-read and the helper refused it");
      const helper = await ensureHelper(rig.exec, SSH);
      const asPerson = await callHelper<{ data: string }>(rig.exec, SSH, helper, {
        cmd: "tree-read",
        args: { dir: rig.home, root: join(rig.home, ".ssh"), path: join(rig.home, ".ssh", "id_test"), offset: 0, length: 100 },
      });
      assert.equal(Buffer.from(asPerson.data, "base64").toString("utf8"), "PRIVATE\n");
    } finally {
      await writeFile(shared, before);
    }
  });

  test("对照：家目录里旁边的 .claude 设置文件照常能读写", async () => {
    await writeFile(join(rig.home, ".claude", "settings.json"), "{}");
    assert.equal(await helperCode("agent-read", join(rig.home, ".claude", "settings.json")), null);
    assert.equal(await helperCode("agent-write", join(rig.home, ".claude", "notes.md"), "x"), null);
  });
});

describe("旧助手、连不上、不让进：各一句", () => {
  test("那边的助手比这个应用旧（没有 agent-*）：说更新", { skip: POSIX_ONLY }, async () => {
    const oldRig = await makeTestRig();
    try {
      const helperPath = await ensureHelper(oldRig.exec, SSH);
      assert.match(helperPath, new RegExp(helperSha().slice(0, 12)));
      const oldSource = HELPER_SOURCE.replace(/^ {8}"agent-run": cmd_agent_run,\n {8}"agent-read": cmd_agent_read,\n/m, "").replace(/^ {4}if cmd == "agent-write":\n(?: {8}.*\n)+/m, "");
      assert.notEqual(oldSource, HELPER_SOURCE);
      assert.doesNotMatch(oldSource, /"agent-run": cmd_agent_run|commands\["agent-write"\]/);
      await writeFile(join(oldRig.home, ".orbita-shared", "bin", `helper-${helperSha().slice(0, 12)}.py`), oldSource);
      const svc = service(oldRig.exec);
      for (const action of [run("ls"), { action: "read", computer: "gpu-box", path: "~/x" }, { action: "write", computer: "gpu-box", path: "~/x", content: "x" }] as LinkedAction[]) {
        assert.match(await fails(svc.handle(action)), /helper on gpu-box is older than this app.*Updating Orbita/);
      }
    } finally {
      await oldRig.cleanup();
    }
  });

  test("连不上（超时 / 拒绝）、不让进（钥匙不认）、主机密钥没认过：各一句，都说什么都没跑或没发", async () => {
    const answer = (stderr: string): SshExecutor => async () => ({ code: 255, stdout: "", stderr, timedOut: false, spawnError: null });
    const svc = (stderr: string): LinkedComputersService => service(answer(stderr));
    assert.match(await fails(svc("ssh: connect to host gpu-box.example port 22: Connection timed out").handle(run("ls"))), /Can't reach gpu-box right now \(the connection timed out\).*nothing ran/);
    assert.match(await fails(svc("ssh: connect to host gpu-box.example port 22: Connection refused").handle(run("ls"))), /Can't reach gpu-box right now \(ssh: connect.*refused\).*nothing ran/);
    assert.match(await fails(svc("lab@gpu-box.example: Permission denied (publickey).").handle(run("ls"))), /not let in on gpu-box.*does not accept this device's key/);
    assert.match(await fails(svc("No ED25519 host key is known for gpu-box.example and you have requested strict checking.\nHost key verification failed.").handle(run("ls"))), /host key isn't confirmed on this device yet.*nothing was sent/);
  });

  test("failureText：助手的错误码各对一句", () => {
    const say = (code: string, message = "x"): string => failureText("gpu-box", new HelperCallError(code, message));
    assert.equal(say("protected"), PROTECTED_REFUSAL);
    assert.match(say("outside"), /only inside the team account's home folder/);
    assert.match(say("unknown-command"), /older than this app/);
    assert.match(say("permission"), /Permission denied on gpu-box/);
    assert.match(say("bad-output"), /python3 is missing/);
    assert.match(say("unknown-workspace"), /no longer registered/);
    assert.match(say("too-large", "content over 1048576 bytes"), /^Too large: content over 1048576 bytes\.$/);
    assert.match(say("not-found", "no such file"), /^Not found on gpu-box: no such file$/);
    assert.match(say("weird", "boom"), /answered with an error: boom$/);
    assert.match(failureText("gpu-box", new HelperTransportError("auth", "Permission denied", "no-key")), /not let in/);
    assert.match(failureText("gpu-box", new Error("odd")), /on the way to gpu-box: odd/);
  });
});

describe("开发用合成数据（ORBITA_REMOTE_FIXTURE）：不连任何电脑，回的话标明是假的", () => {
  test("run / read / write 都不经执行器；写说什么都没写", async () => {
    const svc = service(null);
    assert.match(await ok(svc.handle(run("ls", { cwd: "gen" }))), /Exit status 0\.[\s\S]*README\.md/);
    assert.match(await ok(svc.handle(run("python3 train.py"))), /development data: nothing ran/);
    assert.match(await ok(svc.handle({ action: "read", computer: "gpu-box", path: "README.md", workspace: "gen" })), /development data: this file was not read/);
    assert.match(await ok(svc.handle({ action: "write", computer: "gpu-box", path: "~/a.md", content: "x" })), /nothing was written anywhere/);
  });

  test("列出：同卡片那几样，一台都没有时指到设置", async () => {
    const listed = await ok(service(null).handle({ action: "list" }));
    assert.match(listed, /- gpu-box · team Lab[\s\S]*shared workspaces: gen/);
    const none = new LinkedComputersService({ facts: async () => [], exec: null, words: async () => LINK_WORDS_EN });
    assert.match(await ok(none.handle({ action: "list" })), /Settings › Interconnect/);
    assert.match(await fails(none.handle(run("ls"))), /No linked computer is set up/);
  });
});

describe("looksBinary", () => {
  test("有 NUL 或不是 UTF-8 是二进制；末尾截断的半个字不算", () => {
    assert.equal(looksBinary(Buffer.from("plain text\n")), false);
    assert.equal(looksBinary(Buffer.from([0x61, 0, 0x62])), true);
    assert.equal(looksBinary(Buffer.concat([Buffer.from([0xff, 0xfe, 0x41]), Buffer.from("x".repeat(20))])), true);
    assert.equal(looksBinary(Buffer.from("中文").subarray(0, 5)), false);
  });
});
