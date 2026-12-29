/**
 * agent-read / agent-write 不碰的地方（~/.ssh、~/.orbita-shared、~/.claude*\/projects）里任意深处的软链：
 * 它指向的东西同样受保护；看不清（列不出的文件夹、查不了目标的软链）时只拒共享工作区外的文件，条目多少不算看不清；
 * 指到这几个目录上级的软链不把整个家目录封掉；绕圈的软链不挂。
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
    await chmod(join(each, "home", "closed"), 0o700).catch(() => undefined);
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

const IN_PROCESS = String.raw`import json, os, sys, time
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
request = json.loads(sys.argv[2])
calls = [0]
real_scandir = os.scandir
def scandir(*args, **kwargs):
    calls[0] += 1
    return real_scandir(*args, **kwargs)
os.scandir = scandir
home = os.path.expanduser("~")
out = {}
times = []
for path in request["paths"]:
    began = time.perf_counter()
    why = ns["agent_protected"](os.path.realpath(path), home, path)
    times.append((time.perf_counter() - began) * 1000)
    out[path] = why if isinstance(why, str) else bool(why)
print(json.dumps({"out": out, "scandir": calls[0], "ms": times}))
`;

async function inProcess(paths: string[]): Promise<{ out: Record<string, boolean | string>; scandir: number; ms: number[] }> {
  await writeFile(join(root, "in-process.py"), IN_PROCESS, "utf8");
  return spawnJson([join(root, "in-process.py"), join(root, "helper.py"), JSON.stringify({ paths })], "");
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

describe("看不清的时候：只拒共享工作区外的文件，说出是哪一个、怎么办", { skip: POSIX_ONLY || NO_PERMISSION_BITS }, () => {
  test("~/.ssh 里一个列不出、却进得去的文件夹（0300）：工作区外的文件拒并点名 ~/.ssh/locked；工作区里的照常；工作区外的文件夹当 cwd 跑命令照常", async () => {
    await mkdir(join(home, ".ssh", "locked"), { recursive: true });
    await mkdir(join(home, "outside-dir"), { recursive: true });
    await writeFile(join(home, "loose.txt"), "l");
    await writeFile(join(ws, "plain.txt"), "p");
    await chmod(join(home, ".ssh", "locked"), 0o300);
    const message = refused(await run("agent-read", { path: "~/loose.txt" }));
    assert.match(message, /~\/\.ssh\/locked cannot be listed/);
    assert.match(message, /Make it readable to this account \(or remove it\)/);
    refused(await run("agent-write", { path: "~/loose.txt" }, "x"));
    assert.equal(await readFile(join(home, "loose.txt"), "utf8"), "l");
    ok(await run("agent-read", { path: "~/ws/plain.txt" }));
    ok(await run("agent-write", { path: "~/ws/new.md" }, "x"));
    ok(await run("agent-run", { command: "true", timeout: 10 }));
    ok(await run("agent-run", { command: "true", cwd: "~/outside-dir", timeout: 10 }));
  });

  test("~/.ssh/k 指向 ~/closed/key，~/closed 是 0000（stat 回 EACCES）：看不清，工作区外的文件拒并点名 ~/.ssh/k；工作区里的照常", async () => {
    await mkdir(join(home, "closed"), { recursive: true });
    await writeFile(join(home, "closed", "key"), "K");
    await symlink(join(home, "closed", "key"), join(home, ".ssh", "k"));
    await writeFile(join(home, "loose.txt"), "l");
    await writeFile(join(ws, "plain.txt"), "p");
    await chmod(join(home, "closed"), 0o000);
    assert.match(refused(await run("agent-read", { path: "~/loose.txt" })), /~\/\.ssh\/k is a link whose target cannot be checked/);
    ok(await run("agent-read", { path: "~/ws/plain.txt" }));
  });

  test("列不出也进不去（0000）：里面的软链谁都走不通，不算看漏，工作区外的文件照常", async () => {
    await mkdir(join(home, ".ssh", "locked"), { recursive: true });
    await writeFile(join(home, "loose.txt"), "l");
    await chmod(join(home, ".ssh", "locked"), 0o000);
    ok(await run("agent-read", { path: "~/loose.txt" }));
  });
});

describe("条目多少不算看不清", { skip: POSIX_ONLY }, () => {
  test("平常用了一阵的家目录：40 个项目文件夹 520 份会话（各带 30 个工具输出）、50 个镜像各 200 个产出，两万七千多条：工作区外的普通文件照常；排在最后的软链照样认得出", async () => {
    const projects = join(home, ".claude", "projects");
    let entries = 0;
    for (let p = 0; p < 40; p += 1) {
      for (let n = 0; n < 13; n += 1) {
        const sid = `${String(p).padStart(4, "0")}${String(n).padStart(4, "0")}-0000-4000-8000-000000000000`;
        const results = join(projects, `-home-me-p${String(p)}`, sid, "tool-results");
        await mkdir(results, { recursive: true });
        await writeFile(join(projects, `-home-me-p${String(p)}`, `${sid}.jsonl`), "{}\n");
        await Promise.all(Array.from({ length: 30 }, (_, k) => writeFile(join(results, `r${String(k)}.txt`), "")));
        entries += 33;
      }
      entries += 1;
    }
    const mirrors = join(home, ".orbita-shared", "mirrors");
    for (let m = 0; m < 50; m += 1) {
      const link = join(mirrors, `lk-${String(m).padStart(16, "0")}`);
      const sid = `${String(m).padStart(8, "0")}-0000-4000-8000-000000000000`;
      const files = join(link, "files", sid);
      await mkdir(files, { recursive: true });
      await mkdir(join(link, "sessions"), { recursive: true });
      await writeFile(join(link, "link.json"), "{}");
      await writeFile(join(link, "sessions", `${sid}.meta.json`), "{}");
      await writeFile(join(link, "sessions", `${sid}.g1.jsonl`), "");
      await Promise.all(Array.from({ length: 200 }, (_, k) => writeFile(join(files, `${String(k).padStart(64, "0")}`), "")));
      entries += 208;
    }
    assert.ok(entries > 25000, String(entries));
    await mkdir(join(home, "late"), { recursive: true });
    await writeFile(join(home, "late", "secret"), "S");
    await symlink(join(home, "late", "secret"), join(mirrors, `lk-${String(49).padStart(16, "0")}`, "files", "zz-link"));
    const outsidePath = join(home, "loose.txt");
    await writeFile(outsidePath, "l");
    ok(await run("agent-read", { path: "~/loose.txt" }));
    refused(await run("agent-read", { path: "~/late/secret" }));
    const { out, ms } = await inProcess([outsidePath, outsidePath, outsidePath, join(home, "late", "secret")]);
    assert.deepEqual(out, { [outsidePath]: false, [join(home, "late", "secret")]: true });
    console.log(`agent_protected over ${String(entries)} entries: ${ms.map((each) => each.toFixed(1)).join(" / ")} ms`);
    assert.ok(Math.min(...ms) < 2000, ms.join(","));
  });

  test("每个文件夹只列一次：~/.claude/projects 下 300 个文件夹，工作区外的普通文件照常", async () => {
    for (let n = 0; n < 300; n += 1) await mkdir(join(home, ".claude", "projects", `p${String(n)}`, "s"), { recursive: true });
    const outsidePath = join(home, "loose.txt");
    await writeFile(outsidePath, "l");
    const { out, scandir } = await inProcess([outsidePath]);
    assert.equal(out[outsidePath], false);
    assert.ok(scandir <= 600 + 4, `scandir ran ${String(scandir)} times`);
  });
});
