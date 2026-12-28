import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { personNameKey } from "../../shared/remote-setup.ts";
import { POSIX_ONLY } from "./test-rig.ts";

let root = "";
let home = "";
let helperPath = "";
let fakeBin = "";
const sleepers: ChildProcess[] = [];

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-helper-test-"));
  home = join(root, "home");
  helperPath = join(root, "helper.py");
  fakeBin = join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await writeFile(helperPath, HELPER_SOURCE, "utf8");
});

after(async () => {
  for (const sleeper of sleepers) sleeper.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

interface HelperReply {
  code: number | null;
  json: { ok: boolean; data?: unknown; error?: { code: string; message: string } } | null;
  raw: string;
}

function runHelper(payload: unknown, env: Record<string, string> = {}): Promise<HelperReply> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [helperPath, "--stdin"], {
      env: { PATH: `${fakeBin}:/usr/bin:/bin:/opt/homebrew/bin`, HOME: home, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      const line = stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
      let json: HelperReply["json"] = null;
      try {
        json = JSON.parse(line) as HelperReply["json"];
      } catch {
        json = null;
      }
      resolve({ code, json, raw: `${stdout}\n${stderr}` });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${JSON.stringify(payload)}\n`);
  });
}

/** mtimeMs 决定「多久没动」 */
async function makeSession(project: string, sid: string, lines: unknown[], mtimeMs: number): Promise<void> {
  const dir = join(home, ".claude", "projects", project);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${sid}.jsonl`);
  await writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  const at = new Date(mtimeMs);
  await utimes(path, at, at);
}

/** transcript 测试要控制结尾有没有换行 */
async function makeSessionRaw(project: string, sid: string, raw: string): Promise<void> {
  const dir = join(home, ".claude", "projects", project);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sid}.jsonl`), raw, "utf8");
}

async function writeRegistry(dirs: { id: string; dir: string; name: string }[]): Promise<void> {
  const shared = join(home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(
    join(shared, "workspaces.json"),
    JSON.stringify({
      workspaces: dirs.map((d) => ({ ...d, createdBy: { id: ID_ME }, createdAt: 1 })),
    }),
    "utf8",
  );
}

/** 名册里的身份 id（客户端随机生成的 32 位十六进制；这里取好认的定值） */
const ID_ME = "aa".repeat(16);
const ID_SAM = "bb".repeat(16);
const ID_ALEX = "cc".repeat(16);

function idName(reply: HelperReply): { id: unknown; name: unknown } {
  const data = (reply.json as { data: Record<string, unknown> }).data;
  return { id: data["id"], name: data["name"] };
}

async function writePeople(people: { id: string; name: string }[]): Promise<void> {
  const shared = join(home, ".orbita-shared");
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, "people.json"), JSON.stringify({ people: people.map((p) => ({ ...p, createdAt: 1, updatedAt: 1 })) }), "utf8");
}

const SID_A = "11111111-1111-4111-8111-111111111111";
const SID_B = "22222222-2222-4222-8222-222222222222";
const SID_C = "33333333-3333-4333-8333-333333333333";
const SID_D = "44444444-4444-4444-8444-444444444444";

function userLine(cwd: string, text: string): unknown {
  return { type: "user", message: { role: "user", content: text }, cwd, uuid: "u1", timestamp: "2026-12-01T00:00:00Z" };
}
function assistantText(cwd: string): unknown {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "说完了" }] },
    cwd,
    uuid: "a1",
    timestamp: "2026-12-01T00:00:10Z",
  };
}

describe("helper 身份：名册、起名、改名", { skip: POSIX_ONLY }, () => {
  test("没起名：whoami 的 me 是 null；起名后 me 与名册都有；不再查 Tailscale、不拿任何东西兜底", async () => {
    await rm(join(home, ".orbita-shared"), { recursive: true, force: true });
    // 就算环境里有 SSH_CONNECTION 与一个会回身份的 tailscale，也不该被用上
    const fake = join(fakeBin, "tailscale");
    await writeFile(fake, '#!/bin/sh\nprintf \'{"UserProfile":{"LoginName":"me@example.com","DisplayName":"Alex Lin"}}\'\n', "utf8");
    await chmod(fake, 0o755);
    const env = { SSH_CONNECTION: "100.64.1.5 51234 100.64.0.10 22" };
    const before = await runHelper({ cmd: "whoami", args: { identityId: ID_ME } }, env);
    assert.deepEqual((before.json as { data: unknown }).data, { me: null, people: [], removed: false });
    const listed = await runHelper({ cmd: "list", args: { identityId: ID_ME } }, env);
    const listedData = (listed.json as { data: Record<string, unknown> }).data;
    assert.equal(typeof listedData["now"], "number"); // 互联电脑的钟（镜像会话判断主人在不在线用）
    assert.deepEqual(
      { ...listedData, now: 0 },
      { workspaces: [], me: null, now: 0, sessionEdits: true, people: [], former: [], notes: { sig: "none", items: [], truncated: false } },
    );
    const set = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: "  Alex Lin  " } }, env);
    assert.equal(set.code, 0);
    assert.deepEqual(idName(set), { id: ID_ME, name: "Alex Lin" }); // 存去掉首尾空白的
    const after = await runHelper({ cmd: "whoami", args: { identityId: ID_ME } }, env);
    // 第一个起名的是管理员
    assert.deepEqual((after.json as { data: unknown }).data, {
      me: { id: ID_ME, name: "Alex Lin" },
      people: [{ id: ID_ME, name: "Alex Lin", manager: true, mayInvite: false, hasKey: false }],
      removed: false,
    });
    const path = join(home, ".orbita-shared", "people.json");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const onDisk = JSON.parse(await readFile(path, "utf8")) as { people: { id: string; name: string }[] };
    assert.deepEqual(onDisk.people.map((p) => [p.id, p.name]), [[ID_ME, "Alex Lin"]]);
    await rm(fake);
  });

  test("重名拒绝：去首尾空白、不分大小写、Unicode 规范化（全角）之后相同都算被占；回 name-taken，名册不变", async () => {
    await writePeople([{ id: ID_SAM, name: "Sam Lee" }]);
    for (const attempt of ["Sam Lee", "  sam lee ", "SAM   LEE", "Ｓａｍ Ｌｅｅ"]) {
      const reply = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: attempt } });
      assert.equal(reply.code, 1, attempt);
      assert.equal(reply.json?.error?.code, "name-taken", attempt);
    }
    const whoami = await runHelper({ cmd: "whoami", args: { identityId: ID_ME } });
    assert.deepEqual((whoami.json as { data: { people: unknown } }).data.people, [{ id: ID_SAM, name: "Sam Lee", manager: true, mayInvite: false, hasKey: false }]);
    // 自己改自己名字的大小写不算撞（撞的是别人）
    const own = await runHelper({ cmd: "name-set", args: { identityId: ID_SAM, name: "sam lee" } });
    assert.equal(own.code, 0);
  });

  test("空白全不算（2026-12-20）：小林 = 小 林 = 小　林、Sam Lee = samlee，不换行空格等 Unicode 空白同样不算；存的名字保留本人写的空格", async () => {
    await writePeople([
      { id: ID_SAM, name: "Sam Lee" },
      { id: ID_ALEX, name: "小林" },
    ]);
    for (const attempt of ["SamLee", "samlee", "S a m L e e", "Sam\u3000Lee", "Sam\u00a0Lee", "Sam\u2009Lee", "小 林", "小　林", " 小\u00a0林 "]) {
      const reply = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: attempt } });
      assert.equal(reply.json?.error?.code, "name-taken", JSON.stringify(attempt));
    }
    // 自己改成自己名字的空格变体：允许，存本人写的样子
    const own = await runHelper({ cmd: "name-set", args: { identityId: ID_SAM, name: "SamLee" } });
    assert.deepEqual(idName(own), { id: ID_SAM, name: "SamLee" });
    const spaced = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: "Jo  Ann" } });
    assert.deepEqual(idName(spaced), { id: ID_ME, name: "Jo  Ann" });
  });

  test("旧名册里已经同时有「小林」与「小 林」：不迁移，两条照常认；新的认领撞上任何一条都拒", async () => {
    await writePeople([
      { id: ID_SAM, name: "小林" },
      { id: ID_ALEX, name: "小 林" },
    ]);
    const whoami = await runHelper({ cmd: "whoami", args: { identityId: ID_ALEX } });
    const data = (whoami.json as { data: { me: unknown; people: { id: string }[] } }).data;
    assert.deepEqual(data.me, { id: ID_ALEX, name: "小 林" });
    assert.deepEqual(data.people.map((p) => p.id).sort(), [ID_ALEX, ID_SAM].sort());
    const third = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: "小林" } });
    assert.equal(third.json?.error?.code, "name-taken");
    const moved = await runHelper({ cmd: "name-set", args: { identityId: ID_ALEX, name: "林小" } });
    assert.equal(moved.code, 0);
  });

  test("客户端的 personNameKey 与助手的 name_key 一致（真 Python 查重结果对照）", async () => {
    const pairs: [string, string][] = [
      ["小林", "小 林"],
      ["小林", "小　林"],
      ["Sam Lee", "samlee"],
      ["Sam Lee", "Ｓａｍ\u00a0Ｌｅｅ"],
      ["Sam Lee", "Sam\u200bLee"],
      ["Straße", "STRASSE"],
      ["Sam Lee", "Sam Li"],
      ["小林", "小森"],
      ["Ann", "Anne"],
    ];
    for (const [held, attempt] of pairs) {
      await writePeople([{ id: ID_SAM, name: held }]);
      const reply = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: attempt } });
      const helperSame = reply.json?.error?.code === "name-taken";
      assert.equal(personNameKey(held) === personNameKey(attempt), helperSame, `${held} / ${attempt}`);
    }
  });

  test("只差看不见的格式字符（零宽空格 / 连接符 / 不连接符、BOM、方向记号、软连字符）也算同名；emoji 里的零宽连接符照存", async () => {
    await writePeople([{ id: ID_SAM, name: "Sam Lee" }]);
    for (const attempt of ["Sam Lee\u200b", "S\u200dam\u200c Lee", "\ufeffSam Lee", "Sam\u200e Lee", "Sam Le\u00ade"]) {
      const reply = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: attempt } });
      assert.equal(reply.json?.error?.code, "name-taken", JSON.stringify(attempt));
    }
    // 反过来：名册里那条夹着零宽字符，干净的名字同样撞上
    await writePeople([{ id: ID_SAM, name: "Sam\u200b Lee" }]);
    const clean = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: "Sam Lee" } });
    assert.equal(clean.json?.error?.code, "name-taken");
    // 存的是本人写的样子（格式字符不删）：👩‍💻 的零宽连接符删了就拆成两个 emoji
    const emoji = "\u{1F469}\u200d\u{1F4BB} Alex";
    const saved = await runHelper({ cmd: "name-set", args: { identityId: ID_ME, name: emoji } });
    assert.deepEqual(idName(saved), { id: ID_ME, name: emoji });
  });

  test("坏入参：id 不是 32 位十六进制、名字空 / 超过 40 个字符 / 含控制字符 / 落单代理项 / 只有看不见的字符 / 改写方向的控制符 → invalid", async () => {
    for (const args of [
      { identityId: "me@example.com", name: "Alex" },
      { identityId: ID_ME, name: "   " },
      { identityId: ID_ME, name: "x".repeat(41) },
      { identityId: ID_ME, name: "Al\u0007ex" },
      { identityId: ID_ME, name: "Alex\ud800" }, // 落单的代理项：JSON.stringify 转义后送到，写文件会编码失败
      { identityId: ID_ME, name: "\u200b" }, // 只有零宽空格：看着是空名字
      { identityId: ID_ME, name: " \u200b\u200d\ufeff " }, // 只有格式字符与空白
      { identityId: ID_ME, name: "Alex\u202eniL" }, // 改写文字方向的控制符
      { identityId: ID_ME, name: "\u2066Alex\u2069" },
    ]) {
      const reply = await runHelper({ cmd: "name-set", args });
      assert.equal(reply.json?.error?.code, "invalid", JSON.stringify(args));
    }
  });

  test("两个客户端同时抢同一个空着的名字：恰好一个成功，其余都是 name-taken；名册里只有一条", async () => {
    await rm(join(home, ".orbita-shared"), { recursive: true, force: true });
    const ids = Array.from({ length: 8 }, (_, i) => String(i).repeat(32));
    const replies = await Promise.all(ids.map((identityId) => runHelper({ cmd: "name-set", args: { identityId, name: "Jordan" } })));
    const winners = replies.filter((reply) => reply.code === 0);
    assert.equal(winners.length, 1, replies.map((r) => r.raw).join("\n"));
    for (const reply of replies.filter((r) => r.code !== 0)) assert.equal(reply.json?.error?.code, "name-taken");
    const onDisk = JSON.parse(await readFile(join(home, ".orbita-shared", "people.json"), "utf8")) as { people: { name: string }[] };
    assert.deepEqual(onDisk.people.map((p) => p.name), ["Jordan"]);
  });

  test("写路径要名字：start / workspace-add 的 identityId 不在名册里 → no-identity，什么都不写", async () => {
    await writePeople([{ id: ID_SAM, name: "Sam Lee" }]);
    const workDir = join(home, "needs-name");
    await mkdir(workDir, { recursive: true });
    const add = await runHelper({ cmd: "workspace-add", args: { dir: workDir, name: "要名字", identityId: ID_ME } });
    assert.equal(add.json?.error?.code, "no-identity");
    const bare = await runHelper({ cmd: "workspace-add", args: { dir: workDir, name: "要名字" } });
    assert.equal(bare.json?.error?.code, "no-identity");
    const ok = await runHelper({ cmd: "workspace-add", args: { dir: workDir, name: "要名字", identityId: ID_SAM } });
    assert.equal(ok.code, 0);
    assert.deepEqual((ok.json as { data: { createdBy: unknown } }).data.createdBy, { id: ID_SAM });
    const start = await runHelper({
      cmd: "start",
      args: { dir: workDir, sessionId: "88888888-8888-4888-8888-888888888888", prompt: "hi", identityId: ID_ME },
    });
    assert.equal(start.json?.error?.code, "no-identity");
  });
});

describe("helper list", { skip: POSIX_ONLY }, () => {
  test("名单空 / 没有名单文件：workspaces 是空", async () => {
    await rm(join(home, ".orbita-shared"), { recursive: true, force: true });
    const reply = await runHelper({ cmd: "list", args: {} });
    assert.equal(reply.code, 0);
    const data = (reply.json as { data: Record<string, unknown> }).data;
    assert.ok(Math.abs(Number(data["now"]) - Date.now()) < 60_000);
    assert.deepEqual({ ...data, now: 0 }, { workspaces: [], me: null, now: 0, sessionEdits: true, people: [], former: [], notes: { sig: "none", items: [], truncated: false } });
  });

  test("归属按会话的 cwd（不靠目录名转义猜），嵌套取最长；标题三级兜底；坏行跳过；非 UUID 跳过", async () => {
    const now = Date.now();
    // 登记的目录得真存在（不存在会带 missing 标记）：在临时 HOME 旁边造真的
    const workDir = join(root, "work");
    const nestedDir = join(workDir, "nested");
    await mkdir(join(nestedDir, "deep"), { recursive: true });
    await mkdir(join(workDir, "other"), { recursive: true });
    await writeRegistry([
      { id: "ws-a", dir: workDir, name: "大目录" },
      { id: "ws-b", dir: nestedDir, name: "嵌套" },
      { id: "ws-c", dir: join(root, "gone"), name: "没了的目录" }, // 故意不建
    ]);
    // 项目目录名是转义出来的，故意与 cwd 对不上：归属必须看 cwd
    await makeSession("-work", SID_A, [
      { type: "queue-operation", operation: "enqueue" }, // 非消息行
      userLine(join(nestedDir, "deep"), "嵌套目录里的会话"),
      { type: "ai-title", aiTitle: "AI 起的名" },
      { type: "custom-title", customTitle: "用户改的名" },
      { type: "broken json 行" },
      assistantText(join(nestedDir, "deep")),
    ], now - 3 * 60 * 60 * 1000);
    await makeSession("-work", SID_B, [userLine(join(workDir, "other"), "大目录的会话"), assistantText(join(workDir, "other"))], now - 30 * 60 * 1000);
    await makeSession("-work", "not-a-uuid", [userLine(workDir, "不是会话文件")], now);
    const reply = await runHelper({ cmd: "list", args: {} });
    assert.equal(reply.code, 0);
    const data = (reply.json as { data: { workspaces: unknown[] } }).data;
    assert.deepEqual(data.workspaces, [
      {
        id: "ws-a",
        dir: workDir,
        name: "大目录",
        missing: false,
        mirrors: [],
        attached: [],
        sessionRefs: true,
        sessions: [
          {
            id: SID_B,
            dir: workDir,
            title: "大目录的会话",
            state: "waiting",
            lastActiveAt: now - 30 * 60 * 1000,
            author: null,
          },
        ],
      },
      {
        id: "ws-b",
        dir: nestedDir,
        name: "嵌套",
        missing: false,
        mirrors: [],
        attached: [],
        sessionRefs: true,
        sessions: [
          {
            id: SID_A,
            dir: nestedDir,
            title: "用户改的名", // custom-title 赢过 ai-title
            state: "waiting",
            lastActiveAt: now - 3 * 60 * 60 * 1000,
            author: null,
          },
        ],
      },
      { id: "ws-c", dir: join(root, "gone"), name: "没了的目录", missing: true, sessions: [], mirrors: [], attached: [], sessionRefs: true },
    ]);
  });

  test("状态口径：API 错误收尾 failed；新鲜用户行 running；陈旧用户行 / 正常说完 waiting", async () => {
    const now = Date.now();
    await writeRegistry([{ id: "ws-s", dir: "/states", name: "状态" }]);
    await makeSession("-states", SID_A, [userLine("/states", "问"), { type: "assistant", isApiErrorMessage: true, message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: 500" }] }, cwd: "/states" }], now - 10 * 60 * 1000);
    await makeSession("-states", SID_B, [userLine("/states", "刚发的话")], now - 30 * 1000);
    await makeSession("-states", SID_C, [userLine("/states", "三天前发的话，没人理")], now - 3 * 24 * 60 * 60 * 1000);
    await makeSession("-states", SID_D, [
      userLine("/states", "问"),
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] }, cwd: "/states" },
    ], now - 20 * 1000);
    const reply = await runHelper({ cmd: "list", args: {} });
    const data = (reply.json as { data: { workspaces: { sessions: { id: string; state: string }[] }[] } }).data;
    const states = new Map(data.workspaces[0]?.sessions.map((s) => [s.id, s.state]));
    assert.equal(states.get(SID_A), "failed");
    assert.equal(states.get(SID_B), "running"); // 用户行 + 2 分钟内
    assert.equal(states.get(SID_C), "waiting"); // 用户行但陈旧（主进程再按 24h 降 idle）
    assert.equal(states.get(SID_D), "running"); // tool_use + 2 分钟内
  });

  test("署名来自账本的第一个 start；活着的回合 = running；不再回共同驾驶时代的 drivenBy / lastDrivenBy", async () => {
    const now = Date.now();
    await writeRegistry([{ id: "ws-l", dir: "/ledger", name: "账本" }]);
    await makeSession("-ledger", SID_A, [userLine("/ledger", "问"), assistantText("/ledger")], now - 60 * 1000);
    const shared = join(home, ".orbita-shared");
    await writePeople([
      { id: ID_ME, name: "Alex Lin" },
      { id: ID_SAM, name: "Sam Lee" },
    ]);
    const me = { id: ID_ME, name: "Alex Lin" };
    await writeFile(
      join(shared, "ledger.jsonl"),
      [
        JSON.stringify({ t: 1, sessionId: SID_A, turnId: "t1", kind: "start", by: { id: ID_ME }, cwd: "/ledger", title: "问" }),
        JSON.stringify({ t: 2, sessionId: SID_A, turnId: "t2", kind: "turn", by: { id: ID_SAM }, cwd: "/ledger", title: "问" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const sleeper = spawn("sleep", ["30"]);
    sleepers.push(sleeper);
    await mkdir(join(shared, "runs", SID_A), { recursive: true });
    await writeFile(join(shared, "runs", SID_A, "t3.pid"), JSON.stringify({ pid: sleeper.pid, turnId: "t3", by: { id: ID_SAM } }), "utf8");
    const reply = await runHelper({ cmd: "list", args: { identityId: ID_ME } });
    const data = (reply.json as { data: { workspaces: { sessions: Record<string, unknown>[] }[]; me: unknown } }).data;
    assert.deepEqual(data.me, me);
    const found = data.workspaces[0]?.sessions[0];
    assert.equal(found?.["state"], "running"); // 活着的回合压过文件尾口径
    assert.deepEqual(found?.["author"], me); // 第一个 start = 署名（后面的 turn 是谁的不影响）
    // 只有开会话的人能接着聊：不回「谁在让它干活」「最后一轮谁发的」
    assert.equal(Object.hasOwn(found ?? {}, "drivenBy"), false);
    assert.equal(Object.hasOwn(found ?? {}, "lastDrivenBy"), false);

    // 改名：名册一改，这个人的名字处处换新——包括他自己看到的、读记录时活回合上的署名
    const renamed = await runHelper({ cmd: "name-set", args: { identityId: ID_SAM, name: "Samantha" } });
    assert.equal(renamed.code, 0);
    const again = await runHelper({ cmd: "list", args: { identityId: ID_SAM } });
    const data2 = (again.json as { data: { workspaces: { sessions: Record<string, unknown>[] }[]; me: unknown } }).data;
    assert.deepEqual(data2.me, { id: ID_SAM, name: "Samantha" });
    assert.deepEqual(data2.workspaces[0]?.sessions[0]?.["author"], me);
    const transcript = await runHelper({ cmd: "transcript", args: { sessionId: SID_A, offset: 0 } });
    assert.deepEqual((transcript.json as { data: { live: { by: unknown } } }).data.live.by, { id: ID_SAM, name: "Samantha" });
  });

  test("改版前的旧账本条目（Tailscale 登录名 / claimed:<名字>，带 device / verified）：不崩、不署名，新条目照常", async () => {
    const now = Date.now();
    await writeRegistry([{ id: "ws-old", dir: "/old-ledger", name: "旧账本" }]);
    await makeSession("-old-ledger", SID_A, [userLine("/old-ledger", "旧的"), assistantText("/old-ledger")], now - 60 * 1000);
    await makeSession("-old-ledger", SID_B, [userLine("/old-ledger", "新的"), assistantText("/old-ledger")], now - 2 * 60 * 1000);
    await writePeople([{ id: ID_ME, name: "Alex Lin" }]);
    const shared = join(home, ".orbita-shared");
    // 上一条测试的 list 已把 SID_A 的主人登记进 owners.json（只增不删）；这里演的是一台只有旧账本的机器
    await rm(join(shared, "owners.json"), { force: true });
    await writeFile(
      join(shared, "ledger.jsonl"),
      [
        JSON.stringify({ t: 1, sessionId: SID_A, turnId: "o1", kind: "start", by: { id: "claimed:Alex", name: "Alex", device: "test-mac", verified: false }, cwd: "/old-ledger", title: "旧的" }),
        JSON.stringify({ t: 2, sessionId: SID_A, turnId: "o2", kind: "turn", by: { id: "me@example.com", name: "Alex Lin", device: "mac", verified: true }, cwd: "/old-ledger", title: "旧的" }),
        JSON.stringify({ t: 3, sessionId: SID_B, turnId: "n1", kind: "start", by: { id: ID_ME }, cwd: "/old-ledger", title: "新的" }),
        "{坏行",
      ].join("\n") + "\n",
      "utf8",
    );
    const reply = await runHelper({ cmd: "list", args: { identityId: ID_ME } });
    assert.equal(reply.code, 0, reply.raw);
    const data = (reply.json as { data: { workspaces: { sessions: Record<string, unknown>[] }[] } }).data;
    const byId = new Map(data.workspaces[0]?.sessions.map((s) => [s["id"], s]));
    assert.equal(byId.get(SID_A)?.["author"], null); // 旧条目：不署名（归进「未署名」），不显示里面记着的名字 / 邮箱
    assert.deepEqual(byId.get(SID_B)?.["author"], { id: ID_ME, name: "Alex Lin" });
    const transcript = await runHelper({ cmd: "transcript", args: { sessionId: SID_A, offset: 0 } });
    assert.deepEqual((transcript.json as { data: { turns: unknown[] } }).data.turns, []);
  });

  test("~/.orbita-shared 权限收紧：775 / 664 的老树，跑一次助手就收成 0700 / 0600", async () => {
    const shared = join(home, ".orbita-shared");
    await mkdir(join(shared, "bin"), { recursive: true });
    await mkdir(join(shared, "runs", SID_A), { recursive: true });
    await writeFile(join(shared, "ledger.jsonl"), "", "utf8");
    await writeFile(join(shared, "runs", SID_A, "t1.ndjson"), "", "utf8");
    // 故意放宽（老版本 umask 落出来的样子）
    await chmod(shared, 0o775);
    await chmod(join(shared, "bin"), 0o775);
    await chmod(join(shared, "runs", SID_A), 0o775);
    await chmod(join(shared, "ledger.jsonl"), 0o664);
    await chmod(join(shared, "runs", SID_A, "t1.ndjson"), 0o664);
    const reply = await runHelper({ cmd: "list", args: {} });
    assert.equal(reply.code, 0);
    assert.equal((await stat(shared)).mode & 0o777, 0o700);
    assert.equal((await stat(join(shared, "bin"))).mode & 0o777, 0o700);
    assert.equal((await stat(join(shared, "runs", SID_A))).mode & 0o777, 0o700);
    assert.equal((await stat(join(shared, "ledger.jsonl"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(shared, "runs", SID_A, "t1.ndjson"))).mode & 0o777, 0o600);
  });

  test("坏调用：请求放在命令行 / stdin 第一行不是 JSON / 没有换行 / 未知命令 → ok:false，退出码 1", async () => {
    const invoke = (argv: string[], stdin: string): Promise<HelperReply> =>
      new Promise<HelperReply>((resolve, reject) => {
        const child = spawn("python3", [helperPath, ...argv], { env: { PATH: "/usr/bin:/bin", HOME: home } });
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, json: JSON.parse(stdout) as HelperReply["json"], raw: stdout }));
        child.stdin.on("error", () => undefined);
        child.stdin.end(stdin);
      });
    // 老客户端的调法（base64url 的请求放在 argv）：新助手不认，请求只能走 stdin
    const oldStyle = Buffer.from(JSON.stringify({ cmd: "whoami", args: {} }), "utf8").toString("base64url");
    for (const [argv, stdin] of [
      [[oldStyle], ""],
      [["!!!not-base64!!!"], ""],
      [["--stdin", oldStyle], `${JSON.stringify({ cmd: "whoami", args: {} })}\n`],
      [["--stdin"], "not json\n"],
      [["--stdin"], JSON.stringify({ cmd: "whoami", args: {} })],
      [["--stdin"], ""],
    ] as const) {
      const bad = await invoke([...argv], stdin);
      assert.equal(bad.code, 1, JSON.stringify(argv));
      assert.equal(bad.json?.ok, false);
      assert.equal(bad.json?.error?.code, "bad-invocation", JSON.stringify([argv, stdin]));
    }
    const unknown = await runHelper({ cmd: "rm-rf", args: {} });
    assert.equal(unknown.code, 1);
    assert.equal(unknown.json?.error?.code, "unknown-command");
  });
});

describe("helper transcript", { skip: POSIX_ONLY }, () => {
  const SID_T = "55555555-5555-4555-8555-555555555555";
  const SID_OUTSIDE = "66666666-6666-4666-8666-666666666666";
  const SID_MISSING = "77777777-7777-4777-8777-777777777777";

  test("从偏移回完整行（不切半行）、偏移前进、带账本回合；没读完的半行留给下次", async () => {
    const now = Date.now();
    const workDir = join(root, "t-work");
    await mkdir(workDir, { recursive: true });
    await writeRegistry([{ id: "ws-t", dir: workDir, name: "看记录" }]);
    const line1 = JSON.stringify(userLine(workDir, "第一句"));
    const line2 = JSON.stringify(assistantText(workDir));
    // 最后一条故意不写换行（正在写入的半行）
    await makeSessionRaw("-t-work", SID_T, `${line1}\n${line2}\n{"type":"user","message":{"role":"user","content":"写一半`);
    await writePeople([{ id: ID_ME, name: "Alex Lin" }]);
    const me = { id: ID_ME, name: "Alex Lin" };
    const shared = join(home, ".orbita-shared");
    await writeFile(
      join(shared, "ledger.jsonl"),
      `${JSON.stringify({ t: now - 5000, sessionId: SID_T, turnId: "t1abc1234567", kind: "start", by: { id: ID_ME }, cwd: workDir, title: "第一句" })}\n`,
      "utf8",
    );
    const first = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset: 0 } });
    assert.equal(first.code, 0);
    const data = (first.json as { data: { lines: string[]; offset: number; size: number; live: unknown; turns: unknown[] } }).data;
    assert.deepEqual(data.lines, [line1, line2]);
    assert.ok(data.offset < data.size); // 半行还在服务器上没读
    assert.equal(data.live, null);
    assert.deepEqual(data.turns, [{ turnId: "t1abc1234567", t: now - 5000, by: me, title: "第一句" }]);
    const line3 = JSON.stringify(userLine(workDir, "写完了"));
    await makeSessionRaw("-t-work", SID_T, `${line1}\n${line2}\n${line3}\n`);
    const second = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset: data.offset } });
    const data2 = (second.json as { data: { lines: string[]; offset: number; size: number } }).data;
    assert.deepEqual(data2.lines, [line3]);
    assert.equal(data2.offset, data2.size);
  });

  test("一行比一批（2 MiB）还大（粘贴的截图、Read 读的图）：照样整行读出来，偏移往前走，后面的行接着来", async () => {
    const workDir = join(root, "t-big");
    await mkdir(workDir, { recursive: true });
    await writeRegistry([{ id: "ws-big", dir: workDir, name: "大行" }]);
    const picture = "iVBORw0KGgo".padEnd(3 * 1024 * 1024, "A");
    const line1 = JSON.stringify(userLine(workDir, "看图"));
    const big = JSON.stringify({ ...(userLine(workDir, "") as object), message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: picture } }] } });
    const line3 = JSON.stringify(assistantText(workDir));
    await makeSessionRaw("-t-big", SID_T, `${line1}\n${big}\n${line3}\n`);
    const got: string[] = [];
    let offset = 0;
    for (let call = 0; call < 3 && got.length < 3; call++) {
      const reply = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset } });
      assert.equal(reply.code, 0, reply.raw.slice(0, 300));
      const data = (reply.json as { data: { lines: string[]; offset: number; size: number } }).data;
      assert.ok(data.offset > offset, `第 ${String(call + 1)} 次读偏移没往前走（${String(offset)}）：会话会一直停在这张图前面`);
      got.push(...data.lines);
      offset = data.offset;
    }
    assert.equal(got.length, 3);
    assert.equal(got[0], line1);
    assert.equal(got[1], big);
    assert.equal(got[2], line3);
  });

  test("一行超过单行上限（12 MiB）：跳过它，偏移照样往前走，后面的普通行在之后的读里送到", async () => {
    const workDir = join(root, "t-huge");
    await mkdir(workDir, { recursive: true });
    await writeRegistry([{ id: "ws-huge", dir: workDir, name: "超大行" }]);
    const picture = "iVBORw0KGgo".padEnd(13 * 1024 * 1024, "A");
    const line1 = JSON.stringify(userLine(workDir, "看图"));
    const huge = JSON.stringify({ ...(userLine(workDir, "") as object), message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: picture } }] } });
    const line3 = JSON.stringify(assistantText(workDir));
    await makeSessionRaw("-t-huge", SID_T, `${line1}\n${huge}\n${line3}\n`);
    const got: string[] = [];
    let offset = 0;
    let size = Number.POSITIVE_INFINITY;
    for (let call = 0; call < 4 && offset < size; call++) {
      const reply = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset } });
      assert.equal(reply.code, 0, reply.raw.slice(0, 300));
      const data = (reply.json as { data: { lines: string[]; offset: number; size: number } }).data;
      assert.ok(data.offset > offset, `第 ${String(call + 1)} 次读偏移没往前走（${String(offset)}）：会话会一直停在这一行前面`);
      got.push(...data.lines);
      offset = data.offset;
      size = data.size;
    }
    assert.equal(offset, size);
    assert.equal(got[0], line1);
    assert.equal(got.at(-1), line3);
    assert.ok(!got.includes(huge));
  });

  test("不属于任何已登记工作区的会话：forbidden；不存在：not-found；活回合带 turnId 与署名", async () => {
    const workDir = join(root, "t-work2");
    await mkdir(workDir, { recursive: true });
    await writeRegistry([{ id: "ws-t2", dir: workDir, name: "看记录2" }]);
    await makeSession("-elsewhere", SID_OUTSIDE, [userLine("/not/registered", "别处的会话")], Date.now());
    const forbidden = await runHelper({ cmd: "transcript", args: { sessionId: SID_OUTSIDE, offset: 0 } });
    assert.equal(forbidden.json?.error?.code, "forbidden");
    const missing = await runHelper({ cmd: "transcript", args: { sessionId: SID_MISSING, offset: 0 } });
    assert.equal(missing.json?.error?.code, "not-found");
    await makeSession("-t-work2", SID_T, [userLine(workDir, "在看")], Date.now());
    const sleeper = spawn("sleep", ["30"]);
    sleepers.push(sleeper);
    await writePeople([{ id: ID_SAM, name: "Sam Lee" }]);
    const shared = join(home, ".orbita-shared");
    await mkdir(join(shared, "runs", SID_T), { recursive: true });
    await writeFile(join(shared, "runs", SID_T, "t9abc1234567.pid"), JSON.stringify({ pid: sleeper.pid, turnId: "t9abc1234567", by: { id: ID_SAM } }), "utf8");
    const live = await runHelper({ cmd: "transcript", args: { sessionId: SID_T, offset: 0 } });
    const liveData = (live.json as { data: { live: { turnId: string; by: { id: string; name: string } } } }).data;
    assert.equal(liveData.live.turnId, "t9abc1234567");
    assert.deepEqual(liveData.live.by, { id: ID_SAM, name: "Sam Lee" });
  });
});
