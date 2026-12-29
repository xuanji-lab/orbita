/**
 * authorized_keys 的并发改写：几个真进程同时等同一把 flock（rewrite_authorized 删行、append_authorized 加钥），
 * 放开之后谁先谁后都不许丢掉别人刚加的钥，也不许把别人刚删的行写回来。
 * HOME 是 test-rig 在 TMPDIR 下新建的目录，这台机器真正的 ~/.ssh 碰不到。
 */
import { realpathSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { makeTestRig, POSIX_ONLY } from "./test-rig.ts";

const ROUNDS = 300;

const SCRIPT = String.raw`
import base64, fcntl, importlib.util, json, os, sys, time
spec = importlib.util.spec_from_file_location("h", sys.argv[1])
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
home = os.path.expanduser("~")
rounds = int(sys.argv[2])
ssh = os.path.join(home, ".ssh")
os.makedirs(ssh, mode=0o700, exist_ok=True)
path = os.path.join(ssh, "authorized_keys")

def body(tag, n):
    return base64.b64encode(("%s-%06d" % (tag, n)).encode("ascii").ljust(32, b"x")).decode("ascii")

def child(role, n):
    if role == "drop-a":
        h.rewrite_authorized(home, lambda line: b" drop-a" in line)
    elif role == "drop-b":
        h.rewrite_authorized(home, lambda line: b" drop-b" in line)
    else:
        key = body("new", n)
        h.append_authorized(home, "ssh-ed25519", key, "ssh-ed25519 " + key + " fresh")

def seed(text):
    temp = path + ".seed"
    with open(temp, "w") as handle:
        handle.write(text)
    os.chmod(temp, 0o600)
    os.replace(temp, path)

def spawn(role, n):
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(r)
        os.write(w, b"x")
        os.close(w)
        try:
            child(role, n)
            os._exit(0)
        except BaseException:
            os._exit(3)
    os.close(w)
    os.read(r, 1)
    os.close(r)
    return pid

def settle(pids, report):
    for pid in pids:
        _, status = os.waitpid(pid, 0)
        if os.WEXITSTATUS(status) != 0:
            report["errors"] += 1

def check(report, n, wanted):
    with open(path) as handle:
        final = handle.read()
    if any(item not in final for item in wanted):
        report["lostKey"] += 1
    if " drop-a" in final or " drop-b" in final:
        report["resurrected"] += 1

report = {"rounds": 0, "lostKey": 0, "resurrected": 0, "errors": 0}
for n in range(rounds):
    keep = body("keep", n)
    # 同一把锁上三个人一起等：放开之后的先后由内核定
    seed("ssh-ed25519 %s keep\nssh-ed25519 %s drop-a\nssh-ed25519 %s drop-b\n" % (keep, body("a", n), body("b", n)))
    gate = os.open(path, os.O_RDONLY)
    fcntl.flock(gate, fcntl.LOCK_EX)
    pids = [spawn(role, n) for role in ("drop-a", "drop-b", "add")]
    time.sleep(0.02)
    fcntl.flock(gate, fcntl.LOCK_UN)
    os.close(gate)
    settle(pids, report)
    check(report, n, [keep, body("new", n)])
    # 第三方持锁：删行的那位在旧文件上等着，这期间文件被换成新的一份（drop-a 已删）并在新的一份上加了钥
    seed("ssh-ed25519 %s keep\nssh-ed25519 %s drop-a\nssh-ed25519 %s drop-b\n" % (keep, body("a", n), body("b", n)))
    gate = os.open(path, os.O_RDONLY)
    fcntl.flock(gate, fcntl.LOCK_EX)
    pids = [spawn("drop-b", n)]
    time.sleep(0.02)
    seed("ssh-ed25519 %s keep\nssh-ed25519 %s drop-b\n" % (keep, body("b", n)))
    later = body("later", n)
    h.append_authorized(home, "ssh-ed25519", later, "ssh-ed25519 " + later + " later")
    fcntl.flock(gate, fcntl.LOCK_UN)
    os.close(gate)
    settle(pids, report)
    check(report, n, [keep, later])
    report["rounds"] += 1
print(json.dumps(report))
`;

test(`authorized_keys：三个进程同时等同一把锁（两次删行 + 一次加钥）${String(ROUNDS)} 轮，不丢新钥、不复活删掉的行`, { timeout: 240_000, skip: POSIX_ONLY }, async () => {
  const rig = await makeTestRig();
  try {
    assert.ok(rig.home.startsWith(realpathSync(tmpdir())) && !rig.home.startsWith(join(homedir(), ".ssh")), `test HOME must live under TMPDIR: ${rig.home}`);
    const helperFile = join(rig.root, "helper.py");
    await writeFile(helperFile, HELPER_SOURCE, "utf8");
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn("python3", ["-c", SCRIPT, helperFile, String(ROUNDS)], { env: { HOME: rig.home, PATH: "/usr/bin:/bin" } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`exit ${String(code)}: ${stderr}`))));
    });
    assert.deepEqual(JSON.parse(out), { rounds: ROUNDS, lostKey: 0, resurrected: 0, errors: 0 });
  } finally {
    await rig.cleanup();
  }
});
