/**
 * 互联电脑上我开的会话：改名记在 titles.json、删除挪进 deleted/ 过 30 天才真删。
 * HOME 恒为 TMPDIR 下新建的临时目录。
 */
import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";
import { childEnv, NO_PERMISSION_BITS, NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

const ME = "aa".repeat(16);
const SAM = "bb".repeat(16);
const MINE = "11111111-1111-4111-8111-111111111111";
const SAMS = "22222222-2222-4222-8222-222222222222";
const UNSIGNED = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";
const DAY = 24 * 3600 * 1000;

let root = "";
let home = "";
let helperPath = "";
let ws = "";
const roots: string[] = [];
const sleepers: ChildProcess[] = [];

interface Reply {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function run(cmd: string, args: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, "--stdin"], { env: { PATH: "/usr/bin:/bin", HOME: home, ...extraEnv } });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      const line = stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
      try {
        resolve(JSON.parse(line) as Reply);
      } catch {
        reject(new Error(`helper printed no JSON: ${stdout}`));
      }
    });
    child.stdin.end(`${JSON.stringify({ cmd, args })}\n`);
  });
}

function ok(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data ?? {};
}

function failed(reply: Reply, code: string): void {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.error?.code, code, JSON.stringify(reply));
}

const shared = (): string => join(home, ".orbita-shared");
const projectDir = (): string => join(home, ".claude", "projects", "-srv-ws");

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value), "utf8");
}

async function claudeSession(sid: string, text: string, mtimeMs = Date.now() - DAY, last: "assistant" | "user" = "assistant"): Promise<string> {
  await mkdir(projectDir(), { recursive: true });
  const path = join(projectDir(), `${sid}.jsonl`);
  const lines: unknown[] = [{ type: "user", message: { role: "user", content: text }, cwd: ws, uuid: "u1" }];
  if (last === "assistant") lines.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好" }] }, cwd: ws, uuid: "a1" });
  await writeFile(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
  await utimes(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

async function agentSession(sid: string, title: string): Promise<void> {
  const dir = join(shared(), "agent", sid);
  await mkdir(dir, { recursive: true });
  await writeJson(join(dir, "session.json"), { sessionId: sid, dir: ws, title, createdAt: 1, by: { id: ME } });
  await writeFile(join(dir, "log.jsonl"), `${JSON.stringify({ orbita: "session-jsonl", version: 1 })}\n`, "utf8");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-session-edit-"));
  roots.push(root);
  home = join(root, "home");
  ws = join(home, "ws");
  helperPath = join(root, "helper.py");
  await mkdir(ws, { recursive: true });
  await mkdir(shared(), { recursive: true });
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
  await writeJson(join(shared(), "people.json"), {
    people: [
      { id: ME, name: "Alex Lin", createdAt: 1, updatedAt: 1 },
      { id: SAM, name: "Sam Lee", createdAt: 1, updatedAt: 1 },
    ],
  });
  await writeJson(join(shared(), "workspaces.json"), { workspaces: [{ id: "ws-0123456789ab", dir: ws, name: "ws", createdBy: { id: ME }, createdAt: 1 }] });
  await writeJson(join(shared(), "owners.json"), {
    owners: [
      { sessionId: MINE, id: ME, at: 1 },
      { sessionId: SAMS, id: SAM, at: 1 },
      { sessionId: AGENT, id: ME, at: 1 },
    ],
  });
  await claudeSession(MINE, "我开的那条");
  await claudeSession(SAMS, "Sam 开的那条");
  await claudeSession(UNSIGNED, "终端里开的那条");
  await agentSession(AGENT, "用我自己的模型跑的");
});

after(async () => {
  for (const sleeper of sleepers) sleeper.kill("SIGKILL");
  for (const each of roots) await rm(each, { recursive: true, force: true });
});

async function titles(): Promise<Map<string, string>> {
  const data = ok(await run("list", { identityId: ME }));
  const workspaces = data["workspaces"] as { sessions: { id: string; title: string }[] }[];
  return new Map(workspaces.flatMap((w) => w.sessions).map((s) => [s.id, s.title]));
}

describe("改名：记在 Orbita 自己的记录里，list 拿它盖住自动的标题", { skip: POSIX_ONLY }, () => {
  test("Claude Code 与 Orbita 跑的会话一样能改；空名回到自动的标题；会话文件与 session.json 都不动", async () => {
    const before = await readFile(join(projectDir(), `${MINE}.jsonl`), "utf8");
    const sessionJson = await readFile(join(shared(), "agent", AGENT, "session.json"), "utf8");
    assert.deepEqual(ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "  训练\n脚本  " })), { title: "训练 脚本" });
    ok(await run("session-rename", { identityId: ME, sessionId: AGENT, title: "我的模型那条" }));
    let listed = await titles();
    assert.equal(listed.get(MINE), "训练 脚本");
    assert.equal(listed.get(AGENT), "我的模型那条");
    assert.equal(listed.get(SAMS), "Sam 开的那条");
    assert.equal(await readFile(join(projectDir(), `${MINE}.jsonl`), "utf8"), before);
    assert.equal(await readFile(join(shared(), "agent", AGENT, "session.json"), "utf8"), sessionJson);
    assert.deepEqual(ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "   " })), { title: null });
    listed = await titles();
    assert.equal(listed.get(MINE), "我开的那条");
    assert.equal(listed.get(AGENT), "我的模型那条");
  });

  test("只有开它的人能改：别人的、未署名的拒；没起名的拒；不在共享工作区里的、没有的会话找不到；超长拒", async () => {
    failed(await run("session-rename", { identityId: ME, sessionId: SAMS, title: "x" }), "not-owner");
    failed(await run("session-rename", { identityId: ME, sessionId: UNSIGNED, title: "x" }), "not-owner");
    failed(await run("session-rename", { identityId: SAM, sessionId: MINE, title: "x" }), "not-owner");
    failed(await run("session-rename", { identityId: "ee".repeat(16), sessionId: MINE, title: "x" }), "no-identity");
    failed(await run("session-rename", { identityId: ME, sessionId: "55555555-5555-4555-8555-555555555555", title: "x" }), "not-found");
    failed(await run("session-rename", { identityId: ME, sessionId: MINE, title: "字".repeat(301) }), "invalid");
    assert.equal((await titles()).get(SAMS), "Sam 开的那条");
  });

  test("别人不能给我用 Orbita 跑的会话改名、删掉它", async () => {
    failed(await run("session-rename", { identityId: SAM, sessionId: AGENT, title: "x" }), "not-owner");
    failed(await run("session-delete", { identityId: SAM, sessionId: AGENT }), "not-owner");
    assert.equal((await titles()).get(AGENT), "用我自己的模型跑的");
    await stat(join(shared(), "agent", AGENT, "log.jsonl"));
  });

  test("不在任何登记的工作区里的 Claude Code 会话：就算 owners.json 记着是我的，也找不到、不改不删", async () => {
    const OUTSIDE = "66666666-6666-4666-8666-666666666666";
    const dir = join(home, ".claude", "projects", "-elsewhere");
    await mkdir(dir, { recursive: true });
    const line = { type: "user", message: { role: "user", content: "别处的会话" }, cwd: join(home, "elsewhere"), uuid: "u1" };
    await writeFile(join(dir, `${OUTSIDE}.jsonl`), `${JSON.stringify(line)}\n`, "utf8");
    const owners = JSON.parse(await readFile(join(shared(), "owners.json"), "utf8")) as { owners: unknown[] };
    owners.owners.push({ sessionId: OUTSIDE, id: ME, at: 1 });
    await writeJson(join(shared(), "owners.json"), owners);
    failed(await run("session-rename", { identityId: ME, sessionId: OUTSIDE, title: "x" }), "not-found");
    failed(await run("session-delete", { identityId: ME, sessionId: OUTSIDE }), "not-found");
    await stat(join(dir, `${OUTSIDE}.jsonl`));
  });

  test("改回空名：titles.json 里不留它那一条", async () => {
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "有名字" }));
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "" }));
    const raw = JSON.parse(await readFile(join(shared(), "titles.json"), "utf8")) as unknown;
    assert.ok(!JSON.stringify(raw).includes(MINE), JSON.stringify(raw));
  });

  test("list 说它会改名、删除（sessionEdits: true）：客户端只凭这个出菜单项", async () => {
    assert.equal(ok(await run("list", { identityId: ME }))["sessionEdits"], true);
  });
});

describe("删除：挪进 deleted/，三十天后随便哪次调用顺手删掉；能列、能挪回来", { skip: POSIX_ONLY }, () => {
  test("删掉之后 list 与读记录都没有它，文件原样在 deleted/<id>.<毫秒>/ 里；标题改过的照样记着", async () => {
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "改过的名字" }));
    await mkdir(join(projectDir(), MINE, "subagents"), { recursive: true });
    const done = ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    assert.equal(done["deleted"], MINE);
    assert.equal(typeof done["purgeAt"], "number");
    assert.equal((await titles()).has(MINE), false);
    failed(await run("transcript", { sessionId: MINE, offset: 0 }), "not-found");
    const folders = await readdir(join(shared(), "deleted"));
    assert.equal(folders.length, 1);
    assert.match(folders[0] ?? "", new RegExp(`^${MINE}\\.[0-9]+$`));
    const inside = await readdir(join(shared(), "deleted", folders[0] ?? ""));
    assert.deepEqual(inside.sort(), ["0-" + MINE + ".jsonl", "1-" + MINE, "deleted.json"].sort());
    const manifest = JSON.parse(await readFile(join(shared(), "deleted", folders[0] ?? "", "deleted.json"), "utf8")) as Record<string, unknown>;
    assert.equal(manifest["by"], ME);
    assert.equal(manifest["title"], "改过的名字");
    const listed = ok(await run("deleted-list", { identityId: SAM }))["deleted"] as { sessionId: string; title: string; by: { name: string }; purgeAt: number; deletedAt: number }[];
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.sessionId, MINE);
    assert.equal(listed[0]?.by.name, "Alex Lin");
    assert.equal((listed[0]?.purgeAt ?? 0) - (listed[0]?.deletedAt ?? 0), 30 * DAY);
  });

  test("Orbita 跑的会话：agent/<id>/ 与 runs/<id>/ 一起挪走", async () => {
    await mkdir(join(shared(), "runs", AGENT), { recursive: true });
    await writeFile(join(shared(), "runs", AGENT, "abc.log"), "x", "utf8");
    ok(await run("session-delete", { identityId: ME, sessionId: AGENT }));
    await assert.rejects(stat(join(shared(), "agent", AGENT)));
    await assert.rejects(stat(join(shared(), "runs", AGENT)));
    assert.equal((await titles()).has(AGENT), false);
  });

  test("只有开它的人能删；别人的、未署名的拒，文件不动", async () => {
    failed(await run("session-delete", { identityId: SAM, sessionId: MINE }), "not-owner");
    failed(await run("session-delete", { identityId: ME, sessionId: SAMS }), "not-owner");
    failed(await run("session-delete", { identityId: ME, sessionId: UNSIGNED }), "not-owner");
    const listed = await titles();
    assert.ok(listed.has(MINE) && listed.has(SAMS) && listed.has(UNSIGNED));
  });

  test("有一轮在跑时拒（回合锁拿不到、有活着的回合、终端里刚动过停在用户行上），什么都不挪", async () => {
    await mkdir(join(shared(), "locks"), { recursive: true });
    const lockPath = join(shared(), "locks", `${MINE}.lock`);
    const holder = spawn("python3", ["-c", `import fcntl,os,time,sys\nfd=os.open(${JSON.stringify(lockPath)},os.O_RDWR|os.O_CREAT)\nfcntl.flock(fd,fcntl.LOCK_EX)\nprint("held",flush=True)\ntime.sleep(30)`], { env: childEnv() });
    sleepers.push(holder);
    await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
    failed(await run("session-delete", { identityId: ME, sessionId: MINE }), "running");
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => holder.once("close", () => resolve()));

    const turn = spawn("sleep", ["30"]);
    sleepers.push(turn);
    await mkdir(join(shared(), "runs", AGENT), { recursive: true });
    await writeJson(join(shared(), "runs", AGENT, "0123456789ab.pid"), { pid: turn.pid, pgid: turn.pid });
    failed(await run("session-delete", { identityId: ME, sessionId: AGENT }), "running");
    turn.kill("SIGKILL");

    await claudeSession(MINE, "我开的那条", Date.now(), "user");
    failed(await run("session-delete", { identityId: ME, sessionId: MINE }), "running");
    assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), []);
    const listed = await titles();
    assert.ok(listed.has(MINE) && listed.has(AGENT));
  });

  test("满三十天的在下一次随便什么调用里删掉（连同改过的名字），不满的留着", async () => {
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "要被删的" }));
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    ok(await run("session-delete", { identityId: ME, sessionId: AGENT }));
    const folders = await readdir(join(shared(), "deleted"));
    const age = async (sid: string, days: number): Promise<void> => {
      const folder = folders.find((name) => name.startsWith(sid)) ?? "";
      const path = join(shared(), "deleted", folder, "deleted.json");
      const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      await writeJson(path, { ...manifest, deletedAt: Date.now() - days * DAY });
    };
    await age(MINE, 30.01);
    await age(AGENT, 29.9);
    ok(await run("whoami", { identityId: ME }));
    const left = await readdir(join(shared(), "deleted"));
    assert.equal(left.length, 1);
    assert.ok(left[0]?.startsWith(AGENT));
    const titleFile = JSON.parse(await readFile(join(shared(), "titles.json"), "utf8")) as { titles: { sessionId: string }[] };
    assert.equal(titleFile.titles.some((entry) => entry.sessionId === MINE), false);
  });

  test("~/.claude/projects 是悬空软链：删、改名两次都拒（点名 ~/.claude/projects），不回 not-found、不进 deleted/，问它在不在回 unreadable；放回后照常删", async () => {
    const projects = join(home, ".claude", "projects");
    await rename(projects, `${projects}.saved`);
    await symlink(join(home, "nowhere", "projects"), projects);
    for (const round of [1, 2]) {
      const reply = await run("session-delete", { identityId: ME, sessionId: MINE });
      failed(reply, "unreadable-file");
      assert.match(reply.error?.message ?? "", /~\/\.claude\/projects exists but could not be read/, `call ${String(round)}`);
      failed(await run("session-rename", { identityId: ME, sessionId: MINE, title: "新名字" }), "unreadable-file");
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), []);
      const listed = ok(await run("list", { identityId: ME, probe: [MINE] }));
      assert.equal((listed["probed"] as Record<string, string>)[MINE], "unreadable");
      assert.equal(listed["unreadableMore"], true, "the listing says it is not complete");
      assert.deepEqual(listed["unreadableRecords"], ["~/.claude/projects"]);
    }
    await rm(projects);
    await rename(`${projects}.saved`, projects);
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    assert.equal((await readdir(join(shared(), "deleted"))).length, 1);
  });

  test("~/.claude/projects 下那个目录是悬空软链：两次 list 都不默默少列（unreadableMore）、问它回 unreadable；放回后列出", async () => {
    const folder = projectDir();
    const saved = join(home, "saved-project");
    await rename(folder, saved);
    await symlink(join(home, "nowhere", "-srv-ws"), folder);
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME, probe: [MINE] }));
      assert.equal(listed["unreadableMore"], true, `call ${String(round)}`);
      assert.deepEqual(listed["unreadableRecords"], ["~/.claude/projects/-srv-ws"]);
      assert.equal((listed["probed"] as Record<string, string>)[MINE], "unreadable");
    }
    await rm(folder);
    await rename(saved, folder);
    const listed = ok(await run("list", { identityId: ME, probe: [MINE] }));
    assert.equal("unreadableMore" in listed, false);
    assert.equal((listed["probed"] as Record<string, string>)[MINE], "present");
    assert.ok((await titles()).has(MINE));
  });

  test("满三十天时 ~/.claude/projects 是悬空软链（看不清别处还有没有这条）：两次调用都不删那一份、改过的名字留着；放回后下一次照常删、名字一起清", async () => {
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "要被删的" }));
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    const [folder] = await readdir(join(shared(), "deleted"));
    const path = join(shared(), "deleted", folder ?? "", "deleted.json");
    const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeJson(path, { ...manifest, deletedAt: Date.now() - 30.01 * DAY });
    const projects = join(home, ".claude", "projects");
    await rename(projects, `${projects}.saved`);
    await symlink(join(home, "nowhere", "projects"), projects);
    const named = async (): Promise<boolean> => {
      const file = JSON.parse(await readFile(join(shared(), "titles.json"), "utf8")) as { titles: { sessionId: string }[] };
      return file.titles.some((entry) => entry.sessionId === MINE);
    };
    for (const round of [1, 2]) {
      ok(await run("whoami", { identityId: ME }));
      assert.equal((await readdir(join(shared(), "deleted"))).length, 1, `call ${String(round)}: the folder waits`);
      assert.equal(await named(), true, `call ${String(round)}: the title stays`);
    }
    await rm(projects);
    await rename(`${projects}.saved`, projects);
    ok(await run("whoami", { identityId: ME }));
    assert.deepEqual(await readdir(join(shared(), "deleted")), []);
    assert.equal(await named(), false);
  });

  test("挪回来：只有开它的人；原处已经有东西时拒；挪回来之后列表里又有它、改过的名字还在", async () => {
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "回来的那条" }));
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    failed(await run("session-restore", { identityId: SAM, sessionId: MINE }), "not-owner");
    failed(await run("session-restore", { identityId: ME, sessionId: SAMS }), "not-found");
    await writeFile(join(projectDir(), `${MINE}.jsonl`), "", "utf8");
    failed(await run("session-restore", { identityId: ME, sessionId: MINE }), "exists");
    await rm(join(projectDir(), `${MINE}.jsonl`));
    assert.deepEqual(ok(await run("session-restore", { identityId: ME, sessionId: MINE })), { restored: MINE });
    assert.equal((await titles()).get(MINE), "回来的那条");
    assert.deepEqual(await readdir(join(shared(), "deleted")), []);
    assert.deepEqual(ok(await run("deleted-list", { identityId: ME }))["deleted"], []);
  });

  test("记录被改成指到别处的不挪", async () => {
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    const folder = (await readdir(join(shared(), "deleted")))[0] ?? "";
    const path = join(shared(), "deleted", folder, "deleted.json");
    const manifest = JSON.parse(await readFile(path, "utf8")) as { moves: { from: string; name: string }[] };
    await writeJson(path, { ...manifest, moves: manifest.moves.map((move) => ({ ...move, from: join(home, "elsewhere", "x.jsonl") })) });
    failed(await run("session-restore", { identityId: ME, sessionId: MINE }), "invalid");
    await assert.rejects(stat(join(home, "elsewhere")));
  });
});


describe("该是文件夹的地方是个普通文件 / 往下看不了：算在却读不出，不当成没有", { skip: POSIX_ONLY }, () => {
  /** agent/ 换成一个普通文件（原来的挪到 ~/.orbita-shared 外面）；回「放回去」 */
  async function agentIsAFile(): Promise<() => Promise<void>> {
    const agent = join(shared(), "agent");
    const saved = join(home, "saved-agent");
    await rename(agent, saved);
    await writeFile(agent, "not a folder");
    return async () => {
      await rm(agent);
      await rename(saved, agent);
    };
  }

  test("agent 是个普通文件：两次 list 都说 Orbita 的会话没列全、问那条回 unreadable；两次改名、删我开的 Claude Code 会话都拒（点名 agent/），不进 deleted/；放回后照常", async () => {
    const repair = await agentIsAFile();
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME, probe: [AGENT] }));
      assert.equal((listed["probed"] as Record<string, string>)[AGENT], "unreadable", `call ${String(round)}`);
      assert.equal(listed["unreadableMore"], true);
      for (const cmd of ["session-rename", "session-delete"]) {
        const reply = await run(cmd, { identityId: ME, sessionId: MINE, title: "新名字" });
        failed(reply, "unreadable-file");
        assert.match(reply.error?.message ?? "", /~\/\.orbita-shared\/agent\/ exists but could not be read/, `${cmd} call ${String(round)}`);
      }
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), []);
    }
    await repair();
    assert.equal((ok(await run("list", { identityId: ME, probe: [AGENT] }))["probed"] as Record<string, string>)[AGENT], "present");
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "新名字" }));
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
  });

  test("满三十天时 agent 是个普通文件：两次调用都不删那一份、改过的名字留着；放回后下一次照常删", async () => {
    ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "要被删的" }));
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    const [folder] = await readdir(join(shared(), "deleted"));
    const path = join(shared(), "deleted", folder ?? "", "deleted.json");
    const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeJson(path, { ...manifest, deletedAt: Date.now() - 30.01 * DAY });
    const named = async (): Promise<boolean> => {
      const file = JSON.parse(await readFile(join(shared(), "titles.json"), "utf8")) as { titles: { sessionId: string }[] };
      return file.titles.some((entry) => entry.sessionId === MINE);
    };
    const repair = await agentIsAFile();
    for (const round of [1, 2]) {
      ok(await run("whoami", { identityId: ME }));
      assert.equal((await readdir(join(shared(), "deleted"))).length, 1, `call ${String(round)}`);
      assert.equal(await named(), true);
    }
    await repair();
    ok(await run("whoami", { identityId: ME }));
    assert.deepEqual(await readdir(join(shared(), "deleted")), []);
    assert.equal(await named(), false);
  });

  test("~/.claude/projects 下那个目录能列不能往下看（0600，助手不改那里的权限）：两次删都拒（点名那份会话文件），不回 not-found；改回 0700 后照常删", { skip: NO_PERMISSION_BITS }, async () => {
    const folder = projectDir();
    await chmod(folder, 0o600);
    try {
      for (const round of [1, 2]) {
        const reply = await run("session-delete", { identityId: ME, sessionId: MINE });
        failed(reply, "unreadable-file");
        assert.match(reply.error?.message ?? "", new RegExp(`~/\\.claude/projects/-srv-ws/${MINE}\\.jsonl exists but could not be read`), `call ${String(round)}`);
        assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), []);
      }
    } finally {
      await chmod(folder, 0o700);
    }
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
  });
});

/**
 * 经 sitecustomize 换掉 open：名字以 FAIL_NAME 结尾的文件在 open 那一下（FAIL_AT=open）或读的那一下（FAIL_AT=read）失败。
 * 错误摆在要测的那一处，不靠哪个平台对目录、权限怎么报
 */
const FAILING_OPEN = `import builtins, os
_name = os.environ.get("FAIL_NAME")
_at = os.environ.get("FAIL_AT")
_open = builtins.open
class _Unreadable:
    def __init__(self, inner):
        self._inner = inner
    def read(self, *args):
        raise OSError(5, "Input/output error")
    def __getattr__(self, name):
        return getattr(self._inner, name)
    def __enter__(self):
        return self
    def __exit__(self, *args):
        self._inner.close()
def _patched(file, *args, **kwargs):
    if _name and isinstance(file, str) and file.endswith(_name):
        if _at == "open":
            raise PermissionError(13, "Permission denied", file)
        return _Unreadable(_open(file, *args, **kwargs))
    return _open(file, *args, **kwargs)
builtins.open = _patched
`;

describe("一份 Claude Code 会话文件在却读不出：不当成没有这条", { skip: POSIX_ONLY }, () => {
  async function failingEnv(at: "open" | "read"): Promise<Record<string, string>> {
    const site = join(root, "site");
    await mkdir(site, { recursive: true });
    await writeFile(join(site, "sitecustomize.py"), FAILING_OPEN, "utf8");
    return { PYTHONPATH: site, FAIL_NAME: `${MINE}.jsonl`, FAIL_AT: at };
  }

  const shown = `~/.claude/projects/-srv-ws/${MINE}.jsonl`;

  async function assertRefusedTwice(env: Record<string, string>): Promise<void> {
    const titlesBefore = await readFile(join(shared(), "titles.json"), "utf8").catch(() => null);
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME, probe: [MINE] }, env));
      const ids = (listed["workspaces"] as { sessions: { id: string }[] }[]).flatMap((w) => w.sessions).map((s) => s.id);
      assert.equal(ids.includes(MINE), false, `call ${String(round)}: not listed`);
      assert.ok(ids.includes(SAMS), `call ${String(round)}: the others are listed`);
      assert.deepEqual(listed["unreadableRecords"], [shown], `call ${String(round)}: the listing names the file`);
      assert.deepEqual(listed["unreadable"], [MINE], `call ${String(round)}`);
      assert.equal((listed["probed"] as Record<string, string>)[MINE], "unreadable", `call ${String(round)}`);
      for (const cmd of ["session-delete", "session-rename"]) {
        const reply = await run(cmd, { identityId: ME, sessionId: MINE, title: "新名字" }, env);
        failed(reply, "unreadable-file");
        assert.equal(reply.error?.message, `${shown} exists but could not be read; it was left as it is`, `${cmd} call ${String(round)}`);
      }
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), [], `call ${String(round)}: nothing moved`);
      assert.equal(await readFile(join(shared(), "titles.json"), "utf8").catch(() => null), titlesBefore, `call ${String(round)}: no title written`);
      await stat(join(projectDir(), `${MINE}.jsonl`));
    }
  }

  for (const at of ["open", "read"] as const) {
    test(`在 ${at} 那一下失败：两次 list 都点名那份文件、问它回 unreadable；两次删、改名都回读不出（点名它），不回 not-found、什么都不动；好了之后照常`, async () => {
      await assertRefusedTwice(await failingEnv(at));
      const listed = ok(await run("list", { identityId: ME }));
      assert.equal("unreadableRecords" in listed, false);
      ok(await run("session-rename", { identityId: ME, sessionId: MINE, title: "新名字" }));
      ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
    });
  }

  test("会话文件是悬空软链：同上；放回后照常", { skip: NO_SYMLINKS }, async () => {
    const path = join(projectDir(), `${MINE}.jsonl`);
    const saved = join(home, "saved.jsonl");
    await rename(path, saved);
    await symlink(join(home, "nowhere", "x.jsonl"), path);
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME, probe: [MINE] }));
      assert.deepEqual(listed["unreadableRecords"], [shown], `call ${String(round)}`);
      assert.equal((listed["probed"] as Record<string, string>)[MINE], "unreadable");
      for (const cmd of ["session-delete", "session-rename"]) {
        const reply = await run(cmd, { identityId: ME, sessionId: MINE, title: "新名字" });
        failed(reply, "unreadable-file");
        assert.equal(reply.error?.message, `${shown} exists but could not be read; it was left as it is`, `${cmd} call ${String(round)}`);
      }
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), []);
    }
    await rm(path);
    await rename(saved, path);
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }));
  });

  test("会话文件是指到别处一份普通文件的软链：list 列出它、转录与引用定位经它读；删、改名两次都拒（点名它），链接与那份文件都不动", { skip: NO_SYMLINKS }, async () => {
    const path = join(projectDir(), `${MINE}.jsonl`);
    const target = join(home, "elsewhere", `${MINE}.jsonl`);
    await mkdir(dirname(target), { recursive: true });
    await rename(path, target);
    await symlink(target, path);
    const content = await readFile(target, "utf8");
    for (const round of [1, 2]) {
      const listed = ok(await run("list", { identityId: ME, probe: [MINE] }));
      const ids = (listed["workspaces"] as { sessions: { id: string }[] }[]).flatMap((w) => w.sessions).map((s) => s.id);
      assert.ok(ids.includes(MINE), `call ${String(round)}: listed`);
      assert.equal("unreadableRecords" in listed, false, `call ${String(round)}`);
      assert.equal((listed["probed"] as Record<string, string>)[MINE], "present", `call ${String(round)}`);
      const transcript = ok(await run("transcript", { identityId: ME, sessionId: MINE, offset: 0 }));
      assert.equal(transcript["size"], Buffer.byteLength(content), `call ${String(round)}: read through the link`);
      assert.equal(ok(await run("ref-locate", { identityId: ME, sessionId: MINE }))["path"], realpathSync(target));
      for (const cmd of ["session-delete", "session-rename"]) {
        const reply = await run(cmd, { identityId: ME, sessionId: MINE, title: "新名字" });
        failed(reply, "unreadable-file");
        assert.equal(reply.error?.message, `${shown} exists but could not be read; it was left as it is`, `${cmd} call ${String(round)}`);
      }
      assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), [], `call ${String(round)}: nothing moved`);
      assert.equal((await lstat(path)).isSymbolicLink(), true);
      assert.equal(await readFile(target, "utf8"), content);
    }
  });

  test("对照：同一个 id 另有一份读得出、在共享工作区里的：照常删，两份一起挪走", async () => {
    const other = join(home, ".claude", "projects", "-other");
    await mkdir(other, { recursive: true });
    const lines = [
      { type: "user", message: { role: "user", content: "分叉的那份" }, cwd: ws, uuid: "u1" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好" }] }, cwd: ws, uuid: "a1" },
    ];
    await writeFile(join(other, `${MINE}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
    const site = join(root, "site");
    await mkdir(site, { recursive: true });
    await writeFile(join(site, "sitecustomize.py"), FAILING_OPEN, "utf8");
    const env = { PYTHONPATH: site, FAIL_NAME: `-srv-ws/${MINE}.jsonl`, FAIL_AT: "open" };
    ok(await run("session-delete", { identityId: ME, sessionId: MINE }, env));
    const [folder] = await readdir(join(shared(), "deleted"));
    const inside = await readdir(join(shared(), "deleted", folder ?? ""));
    assert.equal(inside.filter((name) => name.endsWith(".jsonl")).length, 2, JSON.stringify(inside));
  });

  test("对照：会话文件读得出、只是还没有 cwd 的：删、改名两次都同本轮之前一样回 not-found，不点名那份文件、什么都不动", async () => {
    const path = join(projectDir(), `${MINE}.jsonl`);
    const content = `${JSON.stringify({ type: "summary", summary: "x" })}\n`;
    await writeFile(path, content, "utf8");
    for (const round of [1, 2]) {
      for (const cmd of ["session-delete", "session-rename"]) {
        const reply = await run(cmd, { identityId: ME, sessionId: MINE, title: "新名字" });
        failed(reply, "not-found");
        assert.ok(!(reply.error?.message ?? "").includes(".jsonl"), `${cmd} call ${String(round)}: ${reply.error?.message ?? ""}`);
      }
    }
    assert.deepEqual(await readdir(join(shared(), "deleted")).catch(() => []), []);
    assert.equal(await readFile(join(shared(), "titles.json"), "utf8").catch(() => null), null);
    assert.equal(await readFile(path, "utf8"), content);
  });

  test("对照：会话文件读得出、只是还没有 cwd 的：list 只记进 unreadable，不当成读不出来点名", async () => {
    await writeFile(join(projectDir(), `${MINE}.jsonl`), `${JSON.stringify({ type: "summary", summary: "x" })}\n`, "utf8");
    const listed = ok(await run("list", { identityId: ME }));
    assert.deepEqual(listed["unreadable"], [MINE]);
    assert.equal("unreadableRecords" in listed, false);
  });
});

/**
 * 助手里读 Claude Code 会话记录的函数（经 read_windows / head_cwd / claude_session_paths、或直接拼 ~/.claude/projects）：
 * 每个接住 OSError / FileNotFoundError 的地方要么问 absent()、要么失败，不把在却读不出的悄悄当成没有。
 * 不按这条的只有下面几处，各有缘故；新的一处要么照这条，要么写进来说清为什么
 */
const READS_ALLOWED_TO_SKIP: Readonly<Record<string, string>> = {
  session_used: "起回合时认这个 id 用没用过（不在 list / 删 / 改名 / probe 里）",
  find_session_file: "读记录、跟读、产出、引用定位那一路（不在 list / 删 / 改名 / probe 里）",
  session_running: "会话文件已经读出来过，这里只看它是不是正停在一轮里",
  cmd_session_delete: "挪走之前给 deleted.json 记标题与目录，读不出只少记这两样",
};

describe("守卫：读不出的 Claude Code 会话记录不悄悄当成没有", () => {
  test("读会话记录的函数里，接住 OSError 的地方都问 absent() 或失败；例外只有名单上的", () => {
    const funcs: { name: string; body: string[] }[] = [];
    for (const line of HELPER_SOURCE.split("\n")) {
      const head = /^def ([a-z_0-9]+)\(/.exec(line);
      if (head !== null) funcs.push({ name: head[1] ?? "", body: [] });
      else if (/^\S/.test(line)) funcs.push({ name: "", body: [] });
      else funcs.at(-1)?.body.push(line);
    }
    const readers = funcs.filter((fn) => /read_windows\(|head_cwd\(|claude_session_paths\(|"\.claude", "projects"/.test(fn.body.join("\n")));
    assert.ok(readers.some((fn) => fn.name === "scan_session") && readers.some((fn) => fn.name === "own_session"), "the scan still finds the readers");
    const skipping = new Set<string>();
    for (const fn of readers) {
      fn.body.forEach((line, index) => {
        const caught = /^(\s*)except\b(.*):/.exec(line);
        if (caught === null || !/OSError|FileNotFoundError/.test(caught[2] ?? "")) return;
        const indent = (caught[1] ?? "").length;
        const handler: string[] = [];
        for (const next of fn.body.slice(index + 1)) {
          if (next.trim() === "") continue;
          if (next.search(/\S/) <= indent) break;
          handler.push(next);
        }
        if (!/absent\(|\braise\b/.test(handler.join("\n"))) skipping.add(fn.name);
      });
    }
    assert.deepEqual([...skipping].sort(), Object.keys(READS_ALLOWED_TO_SKIP).sort());
  });
});
