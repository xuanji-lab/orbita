/**
 * agent-read / agent-write 不碰的地方（~/.ssh、~/.orbita-shared、~/.claude*\/projects）里任意深处的软链：
 * 它指向的东西同样受保护；看不完的时候只拒共享工作区外的文件；指到这几个目录上级的软链不把整个家目录封掉；绕圈的软链不挂。
 * HOME 恒为 TMPDIR 下新建的临时目录，直接调真的助手（看扫了多少的那几条在一个 python 进程里调 agent_protected）。
 */
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { NO_PERMISSION_BITS } from "../../shared/test-env.test-util.ts";

const ME = "aa".repeat(16);
const WS = "ws-0123456789ab";

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

let root = "";
let home = "";
let ws = "";
const roots: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), "orbita-protected-scan-"));
  roots.push(root);
  home = join(root, "home");
  ws = join(home, "ws");
  await mkdir(ws, { recursive: true });
  await mkdir(join(home, ".orbita-shared"), { recursive: true });
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(root, "helper.py"), HELPER_SOURCE, "utf8");
  await writeFile(join(home, ".orbita-shared", "people.json"), JSON.stringify({ people: [{ id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 }] }));
  await writeFile(join(home, ".orbita-shared", "workspaces.json"), JSON.stringify({ workspaces: [{ id: WS, dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 }] }));
});

after(async () => {
  for (const each of roots) {
    await chmod(join(each, "home", ".ssh", "locked"), 0o700).catch(() => undefined);
    await rm(each, { recursive: true, force: true });
  }
});

function spawnJson<T>(argv: string[], stdin: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", argv, { env: { PATH: "/usr/bin:/bin", HOME: home } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as T);
      } catch {
        reject(new Error(`no JSON: ${stdout} ${stderr}`));
      }
    });
    child.stdin.end(stdin);
  });
}

function run(cmd: string, args: Record<string, unknown>, body = ""): Promise<Reply> {
  return spawnJson<Reply>([join(root, "helper.py"), "--stdin"], `${JSON.stringify({ cmd, args })}\n${body}`);
}

const IN_PROCESS = String.raw`import json, os, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
request = json.loads(sys.argv[2])
if request.get("budget") is not None:
    ns["AGENT_PROTECTED_BUDGET"] = request["budget"]
calls = [0]
real_scandir = os.scandir
def scandir(*args, **kwargs):
    calls[0] += 1
    return real_scandir(*args, **kwargs)
os.scandir = scandir
home = os.path.expanduser("~")
out = {}
for path in request["paths"]:
    why = ns["agent_protected"](os.path.realpath(path), home, path)
    out[path] = why if isinstance(why, str) else bool(why)
print(json.dumps({"out": out, "scandir": calls[0]}))
`;

async function inProcess(paths: string[], budget?: number): Promise<{ out: Record<string, boolean | string>; scandir: number }> {
  await writeFile(join(root, "in-process.py"), IN_PROCESS, "utf8");
  return spawnJson([join(root, "in-process.py"), join(root, "helper.py"), JSON.stringify({ paths, budget })], "");
}

function refused(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, "protected", JSON.stringify(reply));
  return reply.error?.message ?? "";
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data ?? {};
}

describe("受保护目录里任意深处的软链", { skip: POSIX_ONLY }, () => {
  test("嵌套一层：~/.ssh/sub/x → ~/outside/secret，经 ~/outside/secret 读、写都拒；旁边的普通文件照常", async () => {
    await mkdir(join(home, ".ssh", "sub"), { recursive: true });
    await mkdir(join(home, "outside"), { recursive: true });
    await writeFile(join(home, "outside", "secret"), "PRIVATE");
    await writeFile(join(home, "outside", "plain.txt"), "plain");
    await symlink(join(home, "outside", "secret"), join(home, ".ssh", "sub", "x"));
    refused(await run("agent-read", { path: "~/outside/secret" }));
    refused(await run("agent-write", { path: "~/outside/secret" }, "evil"));
    assert.equal(await readFile(join(home, "outside", "secret"), "utf8"), "PRIVATE");
    ok(await run("agent-read", { path: "~/outside/plain.txt" }));
  });

  test("多层：~/.claude/projects/p/a/b/link → ~/o2/dir，那个目录里的文件拒", async () => {
    await mkdir(join(home, ".claude", "projects", "p", "a", "b"), { recursive: true });
    await mkdir(join(home, "o2", "dir"), { recursive: true });
    await writeFile(join(home, "o2", "dir", "f"), "x");
    await symlink(join(home, "o2", "dir"), join(home, ".claude", "projects", "p", "a", "b", "link"));
    refused(await run("agent-read", { path: "~/o2/dir/f" }));
    ok(await run("agent-write", { path: "~/o2/other.md" }, "x"));
  });

  test("软链指到的目录里又有软链：~/.ssh/conf → ~/dot/conf，~/dot/conf/inner → ~/deeper/key，key 也拒", async () => {
    await mkdir(join(home, "dot", "conf"), { recursive: true });
    await mkdir(join(home, "deeper"), { recursive: true });
    await writeFile(join(home, "deeper", "key"), "K");
    await symlink(join(home, "dot", "conf"), join(home, ".ssh", "conf"));
    await symlink(join(home, "deeper", "key"), join(home, "dot", "conf", "inner"));
    refused(await run("agent-read", { path: "~/deeper/key" }));
  });

  test("直接子项超过 2000 条：排在后面的软链照样认得出（4000 条软链，抽 40 个目标，全拒）", async () => {
    await mkdir(join(home, "targets"), { recursive: true });
    const paths: string[] = [];
    for (let n = 0; n < 4000; n += 1) {
      const target = join(home, "targets", `t${String(n)}`);
      await writeFile(target, "");
      await symlink(target, join(home, ".ssh", `l${String(n)}`));
      if (n % 100 === 7) paths.push(target);
    }
    const { out } = await inProcess(paths);
    assert.deepEqual(out, Object.fromEntries(paths.map((each) => [each, true])));
  });

  test("绕圈的软链（~/.ssh/loop → ~/.ssh、~/.ssh/a → ~/.ssh/b → ~/.ssh/a、~/.ssh/c → ~/ring，~/ring/back → ~/.ssh）：不挂，普通文件照常", async () => {
    await mkdir(join(home, "ring"), { recursive: true });
    await symlink(join(home, ".ssh"), join(home, ".ssh", "loop"));
    await symlink(join(home, ".ssh", "b"), join(home, ".ssh", "a"));
    await symlink(join(home, ".ssh", "a"), join(home, ".ssh", "b"));
    await symlink(join(home, "ring"), join(home, ".ssh", "c"));
    await symlink(join(home, ".ssh"), join(home, "ring", "back"));
    await writeFile(join(home, "notes.md"), "n");
    ok(await run("agent-read", { path: "~/notes.md" }));
    refused(await run("agent-read", { path: "~/ring/back/x" }));
  });
});

describe("指到受保护目录上级的软链不把家目录封掉", { skip: POSIX_ONLY }, () => {
  test("~/.ssh/up → ..：~/ws/plain.txt 照常读写；~/.ssh 里的与真正指到外面的软链目标照样拒", async () => {
    await symlink("..", join(home, ".ssh", "up"));
    await symlink("/", join(home, ".ssh", "top"));
    await writeFile(join(home, ".ssh", "id_ed25519"), "PRIVATE");
    await mkdir(join(home, "outside"), { recursive: true });
    await writeFile(join(home, "outside", "k"), "K");
    await symlink(join(home, "outside", "k"), join(home, ".ssh", "k"));
    await writeFile(join(ws, "plain.txt"), "p");
    await writeFile(join(home, "loose.txt"), "l");
    ok(await run("agent-read", { path: "~/ws/plain.txt" }));
    ok(await run("agent-write", { path: "~/ws/plain.txt" }, "q"));
    ok(await run("agent-read", { path: "~/loose.txt" }));
    refused(await run("agent-read", { path: "~/.ssh/id_ed25519" }));
    refused(await run("agent-read", { path: "~/outside/k" }));
  });
});

describe("看不完的时候：只拒共享工作区外的文件，说清楚为什么", { skip: POSIX_ONLY || NO_PERMISSION_BITS }, () => {
  test("~/.ssh 里一个列不出、却进得去的文件夹（0300）：工作区外的文件拒并点名 ~/.ssh；工作区里的照常；当 cwd 跑命令照常", async () => {
    await mkdir(join(home, ".ssh", "locked"), { recursive: true });
    await writeFile(join(home, "loose.txt"), "l");
    await writeFile(join(ws, "plain.txt"), "p");
    await chmod(join(home, ".ssh", "locked"), 0o300);
    assert.match(refused(await run("agent-read", { path: "~/loose.txt" })), /could not finish checking ~\/\.ssh/);
    refused(await run("agent-write", { path: "~/loose.txt" }, "x"));
    assert.equal(await readFile(join(home, "loose.txt"), "utf8"), "l");
    ok(await run("agent-read", { path: "~/ws/plain.txt" }));
    ok(await run("agent-write", { path: "~/ws/new.md" }, "x"));
    ok(await run("agent-run", { command: "true", timeout: 10 }));
  });

  test("列不出也进不去（0000）：里面的软链谁都走不通，不算看漏，工作区外的文件照常", async () => {
    await mkdir(join(home, ".ssh", "locked"), { recursive: true });
    await writeFile(join(home, "loose.txt"), "l");
    await chmod(join(home, ".ssh", "locked"), 0o000);
    ok(await run("agent-read", { path: "~/loose.txt" }));
  });
});

describe("扫的量有上限", { skip: POSIX_ONLY }, () => {
  test("~/.claude/projects 下 300 个文件夹、上限压到 50 条：scandir 不超过 50 次，工作区外的文件拒（点名），工作区里的照常", async () => {
    for (let n = 0; n < 300; n += 1) await mkdir(join(home, ".claude", "projects", `p${String(n)}`, "s"), { recursive: true });
    const outsidePath = join(home, "loose.txt");
    const insidePath = join(ws, "plain.txt");
    await writeFile(outsidePath, "l");
    await writeFile(insidePath, "p");
    const { out, scandir } = await inProcess([outsidePath, insidePath], 50);
    assert.ok(scandir <= 50 * 2, `scandir ran ${String(scandir)} times for 2 checks`);
    assert.match(String(out[outsidePath]), /could not finish checking ~\/\.claude\/projects/);
    assert.equal(out[insidePath], false);
  });

  test("默认上限下同一棵树看得完：每个文件夹只列一次，工作区外的普通文件照常", async () => {
    for (let n = 0; n < 300; n += 1) await mkdir(join(home, ".claude", "projects", `p${String(n)}`, "s"), { recursive: true });
    const outsidePath = join(home, "loose.txt");
    await writeFile(outsidePath, "l");
    const { out, scandir } = await inProcess([outsidePath]);
    assert.equal(out[outsidePath], false);
    assert.ok(scandir <= 600 + 4, `scandir ran ${String(scandir)} times`);
  });
});
