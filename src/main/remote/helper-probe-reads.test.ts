/**
 * list 的 probe 读盘量：每条在的会话只读头部窗口、读到第一条带 cwd 的那一行就停；问不在的会话不随条数多问盘。
 * 在一个 python 进程里直接调助手的 probe_sessions，open / stat / listdir 经一层包装记下每条路径读了多少、问了几次。
 * HOME 恒为 TMPDIR 下新建的临时目录。
 */
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { NO_PERMISSION_BITS } from "../../shared/test-env.test-util.ts";

const COUNTER = String.raw`import builtins, json, os, sys
ns = {"__name__": "orbita_helper", "__file__": sys.argv[1]}
with open(sys.argv[1], "r", encoding="utf-8") as handle:
    exec(compile(handle.read(), sys.argv[1], "exec"), ns)
request = json.loads(sys.argv[2])
read_bytes = {}
asked = {}
def note(kind, path):
    key = kind + " " + str(path)
    asked[key] = asked.get(key, 0) + 1
class Counted:
    def __init__(self, inner, path):
        self.inner = inner
        self.path = path
    def __getattr__(self, name):
        return getattr(self.inner, name)
    def __enter__(self):
        return self
    def __exit__(self, *args):
        self.inner.close()
    def __iter__(self):
        for line in self.inner:
            read_bytes[self.path] = read_bytes.get(self.path, 0) + len(line)
            yield line
    def read(self, *args):
        data = self.inner.read(*args)
        read_bytes[self.path] = read_bytes.get(self.path, 0) + len(data)
        return data
    def readline(self, *args):
        data = self.inner.readline(*args)
        read_bytes[self.path] = read_bytes.get(self.path, 0) + len(data)
        return data
real_open = builtins.open
def opener(file, *args, **kwargs):
    note("open", file)
    return Counted(real_open(file, *args, **kwargs), str(file))
ns["open"] = opener
real_pread = os.pread
def pread(fd, n, offset):
    data = real_pread(fd, n, offset)
    read_bytes["fd"] = read_bytes.get("fd", 0) + len(data)
    return data
os.pread = pread
for name in ("stat", "lstat", "listdir", "scandir"):
    def wrap(real, name=name):
        def inner(path=".", *args, **kwargs):
            note(name, path)
            return real(path, *args, **kwargs)
        return inner
    setattr(os, name, wrap(getattr(os, name)))
out = ns["probe_sessions"](os.path.expanduser("~"), request["sids"], request["dirs"])
print(json.dumps({"out": out, "read": read_bytes, "asked": asked}))
`;

interface Counted {
  out: Record<string, string>;
  read: Record<string, number>;
  asked: Record<string, number>;
}

let root = "";
let home = "";
let ws = "";
const roots: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), "orbita-probe-reads-"));
  roots.push(root);
  home = join(root, "home");
  ws = join(home, "ws");
  await mkdir(ws, { recursive: true });
  await writeFile(join(root, "helper.py"), HELPER_SOURCE, "utf8");
  await writeFile(join(root, "counter.py"), COUNTER, "utf8");
});

after(async () => {
  for (const each of roots) {
    await chmod(join(each, "home", ".claude", "projects", "-closed"), 0o700).catch(() => undefined);
    await rm(each, { recursive: true, force: true });
  }
});

function probe(sids: string[]): Promise<Counted> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [join(root, "counter.py"), join(root, "helper.py"), JSON.stringify({ sids, dirs: [ws] })], { env: { PATH: "/usr/bin:/bin", HOME: home } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Counted);
      } catch {
        reject(new Error(`no JSON: ${stdout} ${stderr}`));
      }
    });
  });
}

function sid(n: number): string {
  return `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
}

const line = (value: Record<string, unknown>): string => `${JSON.stringify(value)}\n`;
const filler = (bytes: number): string => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(bytes) }] } });

const readOf = (counted: Counted, path: string): number => counted.read[path] ?? 0;
const askedAbout = (counted: Counted, fragment: string): number =>
  Object.entries(counted.asked)
    .filter(([key]) => key.includes(fragment))
    .reduce((sum, [, count]) => sum + count, 0);

describe("助手 probe 的读盘量", { skip: POSIX_ONLY }, () => {
  test("1 MiB 的会话文件、cwd 在第一行：答 present，只读了一块（≤ 8 KiB），不读尾部", async () => {
    const project = join(home, ".claude", "projects", "-ws");
    await mkdir(project, { recursive: true });
    const path = join(project, `${sid(1)}.jsonl`);
    await writeFile(path, line({ type: "user", cwd: ws, message: { role: "user", content: "hi" } }) + filler(1 << 20), "utf8");
    const counted = await probe([sid(1)]);
    assert.deepEqual(counted.out, { [sid(1)]: "present" });
    assert.ok(readOf(counted, path) > 0 && readOf(counted, path) <= 8192, `read ${String(readOf(counted, path))} bytes`);
    assert.equal(counted.read["fd"] ?? 0, 0);
  });

  test("头部窗口（64 KiB）里没有 cwd：答 unreadable（同 list 的口径），读的不超过 64 KiB", async () => {
    const project = join(home, ".claude", "projects", "-ws");
    await mkdir(project, { recursive: true });
    const path = join(project, `${sid(2)}.jsonl`);
    await writeFile(path, filler(70_000) + line({ type: "user", cwd: ws }) + filler(300_000), "utf8");
    const counted = await probe([sid(2)]);
    assert.deepEqual(counted.out, { [sid(2)]: "unreadable" });
    assert.ok(readOf(counted, path) <= 65536, `read ${String(readOf(counted, path))} bytes`);
  });

  test("cwd 在头部窗口里靠后（第 60 KiB 处的整行）：照样 present；恰好跨过窗口边上的那半行不算", async () => {
    const project = join(home, ".claude", "projects", "-ws");
    await mkdir(project, { recursive: true });
    const inside = join(project, `${sid(3)}.jsonl`);
    await writeFile(inside, filler(60_000) + line({ type: "user", cwd: ws }) + filler(200_000), "utf8");
    const across = join(project, `${sid(4)}.jsonl`);
    const head = filler(65_380);
    await writeFile(across, head + line({ type: "user", cwd: ws, pad: "y".repeat(200) }) + filler(200_000), "utf8");
    assert.ok(Buffer.byteLength(head) < 65536 && Buffer.byteLength(head) + 300 > 65536);
    const counted = await probe([sid(3), sid(4)]);
    assert.deepEqual(counted.out, { [sid(3)]: "present", [sid(4)]: "unreadable" });
  });

  test("40 个项目目录、问 20 条不在的会话：答 gone；每个目录只列一次，不按会话逐条去 stat / open", async () => {
    for (let n = 0; n < 40; n += 1) await mkdir(join(home, ".claude", "projects", `-p${String(n)}`), { recursive: true });
    const sids = Array.from({ length: 20 }, (_unused, n) => sid(100 + n));
    const counted = await probe(sids);
    assert.deepEqual(counted.out, Object.fromEntries(sids.map((each) => [each, "gone"])));
    for (const each of sids) assert.equal(askedAbout(counted, `${each}.jsonl`), 0, `${each} was looked up path by path`);
    const listings = Object.entries(counted.asked).filter(([key]) => key.startsWith("listdir ") || key.startsWith("scandir "));
    assert.ok(listings.every(([, count]) => count === 1), JSON.stringify(listings));
    assert.ok(listings.length <= 41, `listed ${String(listings.length)} folders`);
  });

  test("在、读不出（文件夹占着名字）、不在登记的工作区里：答案不变", async () => {
    const project = join(home, ".claude", "projects", "-ws");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, `${sid(5)}.jsonl`), line({ type: "user", cwd: ws }), "utf8");
    await mkdir(join(project, `${sid(6)}.jsonl`));
    await writeFile(join(project, `${sid(7)}.jsonl`), line({ type: "user", cwd: join(home, "elsewhere") }), "utf8");
    await writeFile(join(project, `${sid(8)}.jsonl`), line({ type: "user", cwd: ws }).trimEnd(), "utf8");
    const counted = await probe([sid(5), sid(6), sid(7), sid(8)]);
    assert.deepEqual(counted.out, { [sid(5)]: "present", [sid(6)]: "unreadable", [sid(7)]: "gone", [sid(8)]: "present" });
  });
});

describe("助手 probe：列不出的项目目录", { skip: POSIX_ONLY || NO_PERMISSION_BITS }, () => {
  test("projects/-closed 列不出（0300）却放着问的那条会话：按路径去问，答 present 不答 gone；真不在的仍答 gone", async () => {
    const project = join(home, ".claude", "projects", "-closed");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, `${sid(9)}.jsonl`), line({ type: "user", cwd: ws }), "utf8");
    await chmod(project, 0o300);
    const counted = await probe([sid(9), sid(10)]);
    assert.deepEqual(counted.out, { [sid(9)]: "present", [sid(10)]: "gone" });
  });
});

describe("助手 probe：头部窗口（65536 字节）的边上", { skip: POSIX_ONLY }, () => {
  /** 恰好 bytes 字节的一行填充 */
  const fillerOf = (bytes: number): string => filler(bytes - Buffer.byteLength(filler(0)));

  test("带 cwd 的那一行的换行恰好是第 65536 个字节：present；整份恰好 65536 字节、最后一行不带换行：present；65537 字节、那一行跨出窗口：unreadable", async () => {
    const project = join(home, ".claude", "projects", "-ws");
    await mkdir(project, { recursive: true });
    const cwdLine = line({ type: "user", cwd: ws });
    const ending = fillerOf(65536 - Buffer.byteLength(cwdLine)) + cwdLine;
    const over = fillerOf(65537 - Buffer.byteLength(cwdLine) + 1) + cwdLine.slice(0, -1);
    assert.equal(Buffer.byteLength(ending), 65536);
    const exactFull = fillerOf(65536 - Buffer.byteLength(cwdLine) + 1) + cwdLine.slice(0, -1);
    assert.equal(Buffer.byteLength(exactFull), 65536);
    assert.equal(Buffer.byteLength(over), 65537);
    await writeFile(join(project, `${sid(20)}.jsonl`), ending + filler(1000), "utf8");
    await writeFile(join(project, `${sid(21)}.jsonl`), exactFull, "utf8");
    await writeFile(join(project, `${sid(22)}.jsonl`), over, "utf8");
    const counted = await probe([sid(20), sid(21), sid(22)]);
    assert.deepEqual(counted.out, { [sid(20)]: "present", [sid(21)]: "present", [sid(22)]: "unreadable" });
  });
});
