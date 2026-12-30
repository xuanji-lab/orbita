/**
 * 装好一份执行器之后删哪些（助手的 prune_runners），以及刚起步的回合手里的执行器不会被删：
 * 对临时 home 调真的助手；起步窗口那一条用真的第二个进程在窗口里跑收尾。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNNER_VERSION } from "../../shared/remote-agent.ts";
import { runnerPackage } from "./agent-test-rig.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { installRunner } from "./runner-install.ts";
import { makeTestRig, POSIX_ONLY, testPersonId, type TestRig } from "./test-rig.ts";

const DAY = 24 * 3600;

function runnerDir(rig: TestRig): string {
  return join(rig.home, ".orbita-shared", "runner");
}

async function runners(rig: TestRig): Promise<string[]> {
  return (await readdir(runnerDir(rig)).catch(() => [])).filter((name) => /^orbita-runner-v\d+-[a-z]+-[a-z0-9]+-[0-9a-f]{16}$/.test(name)).sort();
}

async function install(rig: TestRig, tag: string): Promise<string> {
  const result = await installRunner({ exec: rig.exec, target: "local", source: async () => runnerPackage(`#!/bin/sh\n# ${tag}\ncat >/dev/null\n`), onState: () => undefined });
  assert.ok(result.ok, JSON.stringify(result));
  return result.name;
}

/** 摆一份别的应用传的执行器：名字合格、可执行，mtime 设成 ageSec 秒以前 */
async function placeRunner(rig: TestRig, version: number, hex: string, ageSec: number): Promise<string> {
  const name = `orbita-runner-v${String(version)}-linux-x64-${hex.repeat(16).slice(0, 16)}`;
  await mkdir(runnerDir(rig), { recursive: true, mode: 0o700 });
  const path = join(runnerDir(rig), name);
  await writeFile(path, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o700 });
  await chmod(path, 0o700);
  const at = Date.now() / 1000 - ageSec;
  await utimes(path, at, at);
  return name;
}

describe("助手：装好执行器之后的收尾", { skip: POSIX_ONLY }, () => {
  test("同一版本、内容不同的别的份：最近用过的留着，装我这份不删它", async () => {
    const rig = await makeTestRig();
    try {
      const other = await placeRunner(rig, RUNNER_VERSION, "a", 3600);
      const mine = await install(rig, "mine");
      assert.deepEqual(await runners(rig), [other, mine].sort());
      const again = await install(rig, "third");
      assert.deepEqual(await runners(rig), [other, mine, again].sort());
    } finally {
      await rig.cleanup();
    }
  });

  test("同一版本的别的份 14 天没用过才删；13 天的留着", async () => {
    const rig = await makeTestRig();
    try {
      const stale = await placeRunner(rig, RUNNER_VERSION, "b", 15 * DAY);
      const recent = await placeRunner(rig, RUNNER_VERSION, "c", 13 * DAY);
      const mine = await install(rig, "mine");
      assert.deepEqual(await runners(rig), [recent, mine].sort());
      assert.ok(!(await runners(rig)).includes(stale));
    } finally {
      await rig.cleanup();
    }
  });

  test("同一版本的别的份至多留两份（最近用过的），多出来的按最久没用的先删", async () => {
    const rig = await makeTestRig();
    try {
      const oldest = await placeRunner(rig, RUNNER_VERSION, "d", 3 * DAY);
      const middle = await placeRunner(rig, RUNNER_VERSION, "e", 2 * DAY);
      const newest = await placeRunner(rig, RUNNER_VERSION, "f", 1 * DAY);
      const mine = await install(rig, "mine");
      assert.deepEqual(await runners(rig), [middle, newest, mine].sort());
      assert.ok(!(await runners(rig)).includes(oldest));
    } finally {
      await rig.cleanup();
    }
  });

  test("更老的版本没人在用就删（刚装上的也删）；在用的、更新版本的留着", async () => {
    const rig = await makeTestRig();
    try {
      const older = await placeRunner(rig, RUNNER_VERSION - 1, "1", 0);
      const olderInUse = await placeRunner(rig, RUNNER_VERSION - 1, "2", 30 * DAY);
      const newer = await placeRunner(rig, RUNNER_VERSION + 1, "3", 30 * DAY);
      const runs = join(rig.home, ".orbita-shared", "runs", "cccccccc-3333-4333-8333-cccccccccccc");
      await mkdir(runs, { recursive: true, mode: 0o700 });
      await writeFile(join(runs, "aaaaaaaaaaaa.pid"), JSON.stringify({ pid: process.pid, runner: olderInUse }));
      const mine = await install(rig, "mine");
      assert.deepEqual(await runners(rig), [olderInUse, newer, mine].sort());
      assert.ok(!(await runners(rig)).includes(older));
    } finally {
      await rig.cleanup();
    }
  });

  test("runs/ 下一条是悬空软链（看不清哪个执行器在用）：两次装都不删更老的那份；软链拿掉后再装照常删", async () => {
    const rig = await makeTestRig();
    try {
      const older = await placeRunner(rig, RUNNER_VERSION - 1, "4", 30 * DAY);
      const runs = join(rig.home, ".orbita-shared", "runs");
      await mkdir(runs, { recursive: true, mode: 0o700 });
      const dangling = join(runs, "dddddddd-4444-4444-8444-dddddddddddd");
      await symlink(join(rig.home, "nowhere", "run"), dangling);
      const first = await install(rig, "first");
      assert.ok((await runners(rig)).includes(older), "call 1 keeps it");
      const second = await install(rig, "second");
      assert.ok((await runners(rig)).includes(older), "call 2 keeps it");
      await rm(dangling);
      const third = await install(rig, "third");
      assert.ok(!(await runners(rig)).includes(older), "deleted once the runs can be read");
      assert.ok([first, second, third].every((name) => name.length > 0));
    } finally {
      await rig.cleanup();
    }
  });
});

const WINDOW_SCRIPT = String.raw`
import importlib.util, json, os, subprocess, sys, time
helper_file, mine, runner, person = sys.argv[1:5]
spec = importlib.util.spec_from_file_location("h", helper_file)
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
home = os.path.expanduser("~")
work = os.path.join(home, "proj")
os.makedirs(work, exist_ok=True)
h.cmd_name_set({"identityId": person, "name": "Alex"})
h.cmd_workspace_add({"dir": work, "name": "proj", "identityId": person})
prune_code = "import importlib.util, sys\nspec = importlib.util.spec_from_file_location('h', sys.argv[1])\nh = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(h)\nh.prune_runners(sys.argv[2], sys.argv[3])\n"
original = h.read_workspaces
state = {"prune": None}

def in_window(home_arg):
    # agent-start 核对过执行器在、还没写 run-info：此刻另一个进程装好了新的一份、开始收尾
    if state["prune"] is None:
        state["prune"] = subprocess.Popen([sys.executable, "-c", prune_code, helper_file, home, mine])
        time.sleep(1.0)
    return original(home_arg)

h.read_workspaces = in_window
out = {}
try:
    reply = h.cmd_agent_start({
        "dir": work, "sessionId": "cccccccc-3333-4333-8333-cccccccccccc", "prompt": "x", "runner": runner,
        "modelId": "canned-model", "thinkingLevel": "off", "identityId": person,
        "provider": {"id": "canned", "api": "openai-completions", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "k", "models": []},
        "label": {"name": "mine"},
    })
    out["started"] = reply.get("started") is True
except h.HelperError as error:
    out["started"] = False
    out["error"] = error.code + ": " + error.message
state["prune"].wait(30)
out["runnerThere"] = os.path.isfile(os.path.join(h.runner_dir(home), runner))
print(json.dumps(out))
`;

const START_SCRIPT = String.raw`
import importlib.util, json, os, sys, time
helper_file, runner, person = sys.argv[1:4]
spec = importlib.util.spec_from_file_location("h", helper_file)
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
home = os.path.expanduser("~")
work = os.path.join(home, "proj")
os.makedirs(work, exist_ok=True)
h.cmd_name_set({"identityId": person, "name": "Alex"})
h.cmd_workspace_add({"dir": work, "name": "proj", "identityId": person})
session = "dddddddd-4444-4444-8444-dddddddddddd"
reply = h.cmd_agent_start({
    "dir": work, "sessionId": session, "prompt": "x", "runner": runner,
    "modelId": "canned-model", "thinkingLevel": "off", "identityId": person,
    "provider": {"id": "canned", "api": "openai-completions", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "k", "models": []},
    "label": {"name": "mine"},
})
runs = os.path.join(home, ".orbita-shared", "runs", session)
deadline = time.time() + 20
while time.time() < deadline and runner in h.live_runner_names(home):
    time.sleep(0.2)
    for entry in os.listdir(runs) if os.path.isdir(runs) else []:
        if entry.endswith(".json"):
            old = time.time() - 3600
            os.utime(os.path.join(runs, entry), (old, old))
print(json.dumps({"started": reply.get("started") is True, "live": runner in h.live_runner_names(home)}))
`;

test("起步时把这份执行器记成刚用过：同一版本三份里装得最早的那份刚起了回合，再装第四份收尾时留下的是它", { timeout: 60_000, skip: POSIX_ONLY }, async () => {
  const rig = await makeTestRig();
  try {
    const used = await placeRunner(rig, RUNNER_VERSION, "4", 3 * DAY);
    const middle = await placeRunner(rig, RUNNER_VERSION, "5", 2 * DAY);
    const newest = await placeRunner(rig, RUNNER_VERSION, "6", 1 * DAY);
    const helperFile = join(rig.root, "helper.py");
    await writeFile(helperFile, HELPER_SOURCE, "utf8");
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn("python3", ["-c", START_SCRIPT, helperFile, used, testPersonId("a")], { env: { HOME: rig.home, PATH: "/usr/bin:/bin" } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(stdout.trim().split("\n").at(-1) ?? "") : reject(new Error(`exit ${String(code)}: ${stderr}`))));
    });
    assert.deepEqual(JSON.parse(out), { started: true, live: false });
    const mine = await install(rig, "mine");
    assert.deepEqual(await runners(rig), [used, newest, mine].sort());
    assert.ok(!(await runners(rig)).includes(middle));
  } finally {
    await rig.cleanup();
  }
});

test("起步窗口：agent-start 核对过执行器、还没写 run-info 时别处装好新版本并收尾，这一轮的旧执行器不被删，回合照常起来", { timeout: 60_000, skip: POSIX_ONLY }, async () => {
  const rig = await makeTestRig();
  try {
    const older = await placeRunner(rig, RUNNER_VERSION - 1, "9", 30 * DAY);
    const mine = `orbita-runner-v${String(RUNNER_VERSION)}-linux-x64-${"0".repeat(16)}`;
    const helperFile = join(rig.root, "helper.py");
    await writeFile(helperFile, HELPER_SOURCE, "utf8");
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn("python3", ["-c", WINDOW_SCRIPT, helperFile, mine, older, testPersonId("a")], { env: { HOME: rig.home, PATH: "/usr/bin:/bin" } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(stdout.trim().split("\n").at(-1) ?? "") : reject(new Error(`exit ${String(code)}: ${stderr}`))));
    });
    assert.deepEqual(JSON.parse(out), { started: true, runnerThere: true });
  } finally {
    await rig.cleanup();
  }
});
