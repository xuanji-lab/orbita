/**
 * 命令行智能体的纯函数与主进程那一份状态：每一份（B1）、谁登录的（B3）、更新（B4）、模型表（B5）。
 * ssh 由假执行器扮演，命令行智能体一律是假的可执行文件
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  cliAgentsOf,
  FALLBACK_CLAUDE_MODELS,
  SIGN_IN_GRACE_MS,
  signedByOf,
  type AgentModelsResult,
  type AgentUpdateEntry,
  type AgentVersions,
} from "../../shared/remote-cli-agents.ts";
import type { RemoteSnapshot, RemoteSessionSummary } from "../../shared/remote-sessions.ts";
import type { CloudProbe, CloudSignInFacts } from "../../shared/remote-setup.ts";
import { busyOn, parseClaudeModels, parseStoredModels, parseVersions, updateOutcomeOf, updateScript, versionOf, versionScript, helpScript, helpListsUpdate } from "./cli-agent-run.ts";
import { AgentUpdateStore, CliAgentsService, MODELS_REFRESH_MS, VERSIONS_REFRESH_MS, type CliAgentsDeps } from "./cli-agents.ts";
import type { RemoteHostConfig } from "./config.ts";
import { signInsOf, withRosterNames } from "./sign-ins.ts";
import { quotePosix, type SshExecRequest, type SshExecResult } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, testPersonId, waitFor } from "./test-rig.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

const HOME = "/home/dev";
const SAM = { personId: testPersonId("a"), name: "Sam", at: 1_000_000 };

function probeOf(extra: Partial<Reachable> = {}): Reachable {
  return {
    reachable: true,
    me: null,
    people: [],
    home: HOME,
    claudePath: `${HOME}/.local/bin/claude`,
    python3: true,
    os: "linux",
    loginDirs: [{ dir: `${HOME}/.claude`, state: "usable", expiresAt: null }],
    loginDir: { dir: `${HOME}/.claude`, state: "usable", expiresAt: null },
    ...extra,
  };
}

const facts = (over: Partial<CloudSignInFacts> = {}): CloudSignInFacts => ({ signedIn: true, fileAt: SAM.at, record: SAM, ...over });

describe("B3：登录的是谁（signedByOf）", () => {
  test("有记录、登录文件就是那一次：是他", () => {
    assert.deepEqual(signedByOf(facts()), SAM);
  });

  test("五分钟的宽限：晚五分钟整还算，再晚一毫秒就不知道是谁", () => {
    assert.deepEqual(signedByOf(facts({ fileAt: SAM.at + SIGN_IN_GRACE_MS })), SAM);
    assert.equal(signedByOf(facts({ fileAt: SAM.at + SIGN_IN_GRACE_MS + 1 })), null);
    assert.equal(SIGN_IN_GRACE_MS, 5 * 60_000);
  });

  test("晚过宽限、但确认还是同一个账号（令牌续期）：还是他；不是同一个账号：哪怕没晚也不知道", () => {
    assert.deepEqual(signedByOf(facts({ fileAt: SAM.at + 3_600_000, sameAccount: true })), SAM);
    assert.equal(signedByOf(facts({ fileAt: SAM.at + 3_600_000, sameAccount: false })), null);
    assert.equal(signedByOf(facts({ sameAccount: false })), null);
  });

  test("没有记录、看不见（钥匙串）、没登录、没有登录文件：null；旧助手不回：undefined", () => {
    assert.equal(signedByOf(facts({ record: null })), null);
    assert.equal(signedByOf(facts({ signedIn: null })), null);
    assert.equal(signedByOf(facts({ signedIn: false })), null);
    assert.equal(signedByOf(facts({ fileAt: null })), null);
    assert.equal(signedByOf(undefined), undefined);
  });
});

describe("B1 / B3：页面读的那一份（cliAgentsOf）", () => {
  test("每一份按探测的先后，第一份在用；两份 = copies.length > 1", () => {
    const views = cliAgentsOf(
      probeOf({ agents: { tools: ["codex"], runner: false, copies: { "claude-code": [`${HOME}/.local/bin/claude`, "/usr/local/bin/claude"], codex: ["/x/codex"], kimi: [], antigravity: [] } } }),
    );
    assert.deepEqual(views.map((view) => view.id), ["claude-code", "codex", "kimi", "antigravity"]);
    assert.deepEqual(views[0]?.copies, [
      { path: `${HOME}/.local/bin/claude`, inUse: true },
      { path: "/usr/local/bin/claude", inUse: false },
    ]);
    assert.deepEqual(views[1]?.copies, [{ path: "/x/codex", inUse: true }]);
    assert.deepEqual(views[2]?.copies, []);
  });

  test("旧的探测（没有 copies）：Claude Code 用 claudePath，其余用 paths；助手不回登录事实时 by 不在，Claude Code 照登录目录说", () => {
    const views = cliAgentsOf(probeOf({ agents: { tools: ["kimi"], runner: false, paths: { kimi: "/k/kimi" } } }));
    assert.deepEqual(views[0]?.copies, [{ path: `${HOME}/.local/bin/claude`, inUse: true }]);
    assert.deepEqual(views[2]?.copies, [{ path: "/k/kimi", inUse: true }]);
    assert.ok(views.every((view) => !("by" in view)));
    assert.equal(views[0]?.signedIn, true);
    assert.equal(views[1]?.signedIn, null);
    const expired = cliAgentsOf(probeOf({ loginDir: null, loginDirs: [{ dir: `${HOME}/.claude`, state: "expired", expiresAt: 1 }] }));
    assert.equal(expired[0]?.signedIn, false);
  });

  test("新助手：每一种按它的事实；Antigravity 看不见", () => {
    const views = cliAgentsOf(
      probeOf({ signIns: { "claude-code": facts(), codex: facts({ fileAt: SAM.at + SIGN_IN_GRACE_MS + 1 }), kimi: facts({ signedIn: false, record: null }), antigravity: facts({ signedIn: null }) } }),
    );
    assert.deepEqual(
      views.map((view) => [view.id, view.signedIn, view.by]),
      [
        ["claude-code", true, SAM],
        ["codex", true, null],
        ["kimi", false, null],
        ["antigravity", null, null],
      ],
    );
  });
});

describe("B3：过了 ssh 的登录事实（signInsOf）", () => {
  const raw = {
    "claude-code": { record: { personId: SAM.personId, name: "Sam", at: 5 } },
    codex: { signedIn: true, fileAt: 9, record: { personId: SAM.personId, name: "Sam", at: 5 }, sameAccount: true },
    kimi: { signedIn: "yes", fileAt: -1, record: { personId: "nope", name: "Sam", at: 5 } },
    antigravity: { signedIn: true, fileAt: null, record: null },
  };
  const dirs = [
    { dir: "/a", state: "usable", signedAt: 7, recorded: true, sameAccount: false },
    { dir: "/b", state: "usable", signedAt: 8, recorded: false },
  ];

  test("Claude Code 跟着选中的那个登录目录：记录记的是别的目录就不算", () => {
    const atA = signInsOf(raw, { dir: "/a", state: "usable", expiresAt: null }, dirs, true);
    assert.deepEqual(atA?.["claude-code"], { signedIn: true, fileAt: 7, record: { personId: SAM.personId, name: "Sam", at: 5 }, sameAccount: false });
    const atB = signInsOf(raw, { dir: "/b", state: "usable", expiresAt: null }, dirs, true);
    assert.deepEqual(atB?.["claude-code"], { signedIn: true, fileAt: 8, record: null });
    assert.deepEqual(signInsOf(raw, null, dirs, null)?.["claude-code"], { signedIn: null, fileAt: null, record: null });
  });

  test("坏值不收：signedIn 不是布尔是 null，负的时刻是 null，id 不对的记录是 null；Antigravity 恒 null", () => {
    const parsed = signInsOf(raw, null, [], null);
    assert.deepEqual(parsed?.codex, { signedIn: true, fileAt: 9, record: { personId: SAM.personId, name: "Sam", at: 5 }, sameAccount: true });
    assert.deepEqual(parsed?.kimi, { signedIn: null, fileAt: null, record: null });
    assert.deepEqual(parsed?.antigravity, { signedIn: null, fileAt: null, record: null });
  });

  test("旧助手（没有这一项、或不是对象）：undefined", () => {
    assert.equal(signInsOf(undefined, null, [], null), undefined);
    assert.equal(signInsOf([], null, [], null), undefined);
    assert.equal(signInsOf("x", null, [], null), undefined);
  });

  test("记下之后改过名：按名册里现在的名字；名册里没有了：照记下的", () => {
    const parsed = signInsOf(raw, null, [], null);
    const renamed = withRosterNames(parsed, [{ id: SAM.personId, name: "Samuel", manager: false, mayInvite: false, hasKey: false }]);
    assert.equal(renamed?.codex?.record?.name, "Samuel");
    assert.equal(withRosterNames(parsed, [])?.codex?.record?.name, "Sam");
  });
});

describe("B2：版本", () => {
  test("版本号只从输出里读，读不出就是 null", () => {
    const table: [string, string | null][] = [
      ["2.1.5 (Claude Code)", "2.1.5"],
      ["codex-cli 0.46.0", "0.46.0"],
      ["kimi, version 0.5.0", "0.5.0"],
      ["v1.4.0-beta.2", "1.4.0-beta.2"],
      ["Antigravity CLI 1.4", "1.4"],
      ["error: unknown option '--version'", null],
      ["", null],
      ["build 20251010", null],
    ];
    for (const [output, version] of table) assert.equal(versionOf(output), version, output);
  });

  test("真用 sh 跑：每份 --version，非零退出与超时是读不出；问过的才回；路径里的引号不会变成命令", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      const write = async (name: string, body: string): Promise<string> => {
        const path = join(rig.root, "agents", name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `#!/bin/sh\n${body}\n`);
        await chmod(path, 0o755);
        return path;
      };
      const good = await write("claude", 'echo "2.1.5 (Claude Code)"');
      const failing = await write("codex", 'echo "codex-cli 0.46.0"; exit 3');
      const slow = await write("kimi", "sleep 20; echo 9.9.9");
      const quoted = await write("it's", "echo 1.0.0");
      const paths = [good, failing, slow, quoted];
      const result = await rig.exec({ target: "local", command: versionScript(paths.map((path) => ({ path, isolate: false }))), timeoutMs: 30_000 });
      const read = parseVersions(result.stdout, paths);
      assert.deepEqual([...read], [
        [good, "2.1.5"],
        [failing, null],
        [slow, null],
        [quoted, "1.0.0"],
      ]);
      assert.deepEqual([...parseVersions(result.stdout, [good])], [[good, "2.1.5"]]);
    } finally {
      await rig.cleanup();
    }
  });

  test("真用 sh 跑：Claude Code 的 --version 用一个当场建的空目录当 CLAUDE_CONFIG_DIR，跑完就删；建不出来就不跑", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      const claude = join(rig.root, "agents", "claude");
      const seen = join(rig.root, "seen");
      await mkdir(dirname(claude), { recursive: true });
      await writeFile(claude, `#!/bin/sh\nn=$(ls -A "$CLAUDE_CONFIG_DIR" 2>/dev/null | wc -l)\nprintf '%s\\t%s\\n' "$CLAUDE_CONFIG_DIR" "$n" >> "${seen}"\necho "2.1.5 (Claude Code)"\n`);
      await chmod(claude, 0o755);
      const login = join(rig.home, ".claude");
      const result = await rig.exec({ target: "local", command: `export CLAUDE_CONFIG_DIR=${quotePosix(login)}; ${versionScript([{ path: claude, isolate: true }])}`, timeoutMs: 30_000 });
      assert.deepEqual([...parseVersions(result.stdout, [claude])], [[claude, "2.1.5"]]);
      const [dir = "", count = ""] = (await readFile(seen, "utf8")).trim().split("\t");
      assert.ok(dir.startsWith("/") && dir !== login, dir);
      assert.equal(count.trim(), "0", "空目录");
      await assert.rejects(stat(dir), "跑完就删了");
      await rm(seen);
      // 建不出临时目录：mktemp 自己失败（GNU 与 BSD 的 mktemp 遇到不在的 TMPDIR 一个失败一个退回 /tmp，所以不靠 TMPDIR 造）
      await writeFile(join(rig.fakeBin, "mktemp"), "#!/bin/sh\nexit 1\n");
      await chmod(join(rig.fakeBin, "mktemp"), 0o755);
      const noTmp = await rig.exec({ target: "local", command: versionScript([{ path: claude, isolate: true }]), timeoutMs: 30_000 });
      assert.deepEqual([...parseVersions(noTmp.stdout, [claude])], [[claude, null]]);
      await assert.rejects(stat(seen), "建不出空目录就没跑");
    } finally {
      await rig.cleanup();
    }
  });
});

const ok = (stdout: string, extra: Partial<SshExecResult> = {}): SshExecResult => ({ code: 0, stdout, stderr: "", timedOut: false, spawnError: null, ...extra });

describe("B4：更新的结果（updateOutcomeOf）", () => {
  test("前后版本不同：updated；相同：current；读不出前后都一样算 current", () => {
    assert.deepEqual(updateOutcomeOf(ok("orbita-before:0\t/p\t2.1.3\nUpdating...\norbita-update-exit:0\norbita-after:0\t/p\t2.1.5\n")), {
      kind: "done",
      state: { state: "updated", from: "2.1.3", to: "2.1.5" },
    });
    assert.deepEqual(updateOutcomeOf(ok("orbita-before:0\t/p\t2.1.5\norbita-update-exit:0\norbita-after:0\t/p\t2.1.5\n")), { kind: "done", state: { state: "current", version: "2.1.5" } });
    assert.deepEqual(updateOutcomeOf(ok("orbita-before:0\t/p\t2.1.3\norbita-update-exit:0\norbita-after:137\t/p\t\n")), { kind: "done", state: { state: "updated", from: "2.1.3", to: null } });
  });

  test("非零退出、超时、没跑到：failed，detail 是那边最后说的 400 个字符，不含标记行", () => {
    const long = `${"x".repeat(500)}\nEACCES: permission denied`;
    const failed = updateOutcomeOf(ok(`orbita-before:0\t/p\t2.1.3\n${long}\norbita-update-exit:1\norbita-after:0\t/p\t2.1.3\n`));
    assert.equal(failed.kind, "done");
    const state = failed.kind === "done" ? failed.state : null;
    assert.equal(state?.state, "failed");
    const detail = state?.state === "failed" ? state.detail : "";
    assert.equal(detail.length, 400);
    assert.ok(detail.endsWith("EACCES: permission denied"));
    assert.ok(!detail.includes("orbita-"));
    assert.equal(updateOutcomeOf(ok("orbita-before:0\t/p\t2.1.3\nDownloading", { timedOut: true, code: null })).kind, "done");
    const timed = updateOutcomeOf(ok("", { timedOut: true, code: null }));
    assert.ok(timed.kind === "done" && timed.state.state === "failed" && timed.state.detail.includes("120"));
    assert.deepEqual(updateOutcomeOf(ok("", { code: 255, stderr: "ssh: connect to host x: Connection refused" })), {
      kind: "done",
      state: { state: "failed", detail: "ssh: connect to host x: Connection refused" },
    });
  });

  test("Codex 的帮助里没有 update：manual", () => {
    assert.deepEqual(updateOutcomeOf(ok("orbita-before:0\t/p\t0.46.0\norbita-update-manual\n")), { kind: "manual" });
  });

  test("真用 sh 跑：Claude Code 带着登录目录跑 update，前后各读一次版本；Codex 先看帮助", { skip: POSIX_ONLY }, async () => {
    const rig = await makeTestRig();
    try {
      const claude = join(rig.root, "agents", "claude");
      await mkdir(dirname(claude), { recursive: true });
      await writeFile(
        claude,
        `#!/bin/sh\nv=$(cat "${rig.root}/v" 2>/dev/null || echo 2.1.3)\ncase "$1" in --version) printf '%s\\n' "$CLAUDE_CONFIG_DIR" >> "${rig.root}/version-dirs"; echo "$v (Claude Code)";; update) printf '%s' "$CLAUDE_CONFIG_DIR" > "${rig.root}/dir"; echo "Updating from $v"; echo 2.1.5 > "${rig.root}/v";; *) touch "${rig.root}/other";; esac\n`,
      );
      await chmod(claude, 0o755);
      const result = await rig.exec({ target: "local", command: updateScript("claude-code", claude, "/srv/login dir"), timeoutMs: 30_000 });
      assert.deepEqual(updateOutcomeOf(result), { kind: "done", state: { state: "updated", from: "2.1.3", to: "2.1.5" } });
      assert.equal(await readFile(join(rig.root, "dir"), "utf8"), "/srv/login dir");
      const versionDirs = (await readFile(join(rig.root, "version-dirs"), "utf8")).trim().split("\n");
      assert.equal(versionDirs.length, 2, "前后各一次");
      for (const dir of versionDirs) {
        assert.ok(dir.startsWith("/") && dir !== "/srv/login dir", dir);
        await assert.rejects(stat(dir), "读版本用的空目录跑完就删了");
      }
      const again = await rig.exec({ target: "local", command: updateScript("claude-code", claude, null), timeoutMs: 30_000 });
      assert.deepEqual(updateOutcomeOf(again), { kind: "done", state: { state: "current", version: "2.1.5" } });
      const codex = join(rig.root, "agents", "codex");
      await writeFile(codex, `#!/bin/sh\ncase "$1" in --help) printf 'Commands:\\n  exec    Run\\n  login   Log in\\n';; --version) echo "codex-cli 0.46.0";; *) touch "${rig.root}/codex-ran-$1";; esac\n`);
      await chmod(codex, 0o755);
      const codexRun = await rig.exec({ target: "local", command: updateScript("codex", codex, null), timeoutMs: 30_000 });
      assert.deepEqual(updateOutcomeOf(codexRun), { kind: "manual" });
      assert.equal(helpListsUpdate((await rig.exec({ target: "local", command: helpScript(codex), timeoutMs: 10_000 })).stdout), false);
      await writeFile(codex, `#!/bin/sh\ncase "$1" in --help) printf 'Commands:\\n  exec    Run\\n  update  Update Codex\\n';; *) echo ok;; esac\n`);
      assert.equal(helpListsUpdate((await rig.exec({ target: "local", command: helpScript(codex), timeoutMs: 10_000 })).stdout), true);
      assert.equal(helpListsUpdate(""), null);
    } finally {
      await rig.cleanup();
    }
  });
});

const session = (state: RemoteSessionSummary["state"], mirror = false): RemoteSessionSummary => ({
  host: "box",
  dir: "/w",
  id: "s",
  title: "",
  author: null,
  state,
  lastActiveAt: 0,
  ...(mirror ? { origin: { kind: "mirror", linkId: "lk-0000000000000000", syncedAt: 0, ownerOnline: true, readable: true } } : {}),
});

function snapshotWith(host: string, sessions: RemoteSessionSummary[]): RemoteSnapshot {
  return {
    workspaces: [
      {
        id: "w",
        host,
        dir: "/w",
        name: "w",
        me: null,
        connection: { status: "online", syncedAt: 0 },
        sessions,
        notes: { people: [], threads: [] } as unknown as RemoteSnapshot["workspaces"][number]["notes"],
      },
    ],
  };
}

describe("B4：这台电脑上有会话在跑（busyOn）", () => {
  test("这台上任何一条在跑：是；副本（跑在主人自己电脑上）不算；别的电脑上的不算；没有快照不算", () => {
    assert.equal(busyOn(snapshotWith("box", [session("idle"), session("running")]), "box"), true);
    assert.equal(busyOn(snapshotWith("box", [session("running", true)]), "box"), false);
    assert.equal(busyOn(snapshotWith("other", [session("running")]), "box"), false);
    assert.equal(busyOn(snapshotWith("box", [session("waiting"), session("failed")]), "box"), false);
    assert.equal(busyOn(null, "box"), false);
  });
});

describe("B5：Claude Code 回的模型表（parseClaudeModels）", () => {
  const reply = (payload: unknown, subtype = "success"): unknown => ({ type: "control_response", response: { subtype, request_id: "orbita-models-1", response: payload } });

  test("预期的样子：value 是 id，名字取 displayName、再 resolvedModel、再 value；思考档只收认得的、按深浅排", () => {
    const models = parseClaudeModels(
      reply({
        models: [
          { value: "default", displayName: "Default (recommended)", description: "x", supportedEffortLevels: ["max", "low", "medium", "high", "xhigh"], supportsFastMode: false, resolvedModel: "claude-x" },
          { value: "opus", displayName: "", resolvedModel: "Opus 9", supportedEffortLevels: ["high", "ultra", "low", 3] },
          { value: "haiku" },
          { value: "opus", displayName: "dupe" },
          { value: "Bad Model" },
          { value: "-p" },
          "garbage",
        ],
      }),
    );
    assert.deepEqual(models, [
      { id: "default", name: "Default (recommended)", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: true, resolves: "claude-x" },
      { id: "opus", name: "Opus 9", levels: ["low", "high"], isDefault: false },
      { id: "haiku", name: "haiku", levels: [], isDefault: false },
    ]);
  });

  test("表直接是数组也认；没有「默认」那项就在最前面补一项（不传 --model）", () => {
    const models = parseClaudeModels(reply([{ value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low"] }]));
    assert.deepEqual(models?.[0], { id: "default", name: "Default", levels: ["low", "medium", "high", "xhigh", "max"], isDefault: true });
    assert.deepEqual(models?.[1], { id: "sonnet", name: "Sonnet", levels: ["low"], isDefault: false });
    assert.equal(models?.filter((model) => model.isDefault).length, 1);
  });

  test("出错的回答、垃圾、空表、没有一项能用：null（用备用表）", () => {
    const cases: unknown[] = [
      reply({ models: [] }),
      { type: "control_response", response: { subtype: "error", request_id: "orbita-models-1", error: "Unknown control request subtype: list_models" } },
      reply({ models: [{ value: 3 }, { displayName: "x" }] }),
      reply({ nothing: true }),
      reply("models"),
      "garbage",
      null,
      42,
      { type: "control_response" },
      { response: { subtype: "success" } },
    ];
    for (const raw of cases) assert.equal(parseClaudeModels(raw), null, JSON.stringify(raw));
    assert.equal(parseClaudeModels(reply({ models: [{ value: "opus", displayName: "Opus" }] }, "error")), null, "出错的回答里带着表也不收");
  });

  test("「默认」指向的型号：只在默认那项上、只收 id 或别名的样子；存下来再读回来还在", () => {
    const models = parseClaudeModels(
      reply({
        models: [
          { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5" },
          { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5" },
        ],
      }),
    );
    assert.equal(models?.[0]?.resolves, "claude-opus-5-5");
    assert.equal(models?.[1]?.resolves, undefined, "only the default row says where it points");
    assert.equal(parseClaudeModels(reply({ models: [{ value: "default", resolvedModel: "Opus 5.5 · Most capable" }] }))?.[0]?.resolves, undefined);
    assert.deepEqual(parseStoredModels(JSON.parse(JSON.stringify(models))), models);
    assert.equal(parseStoredModels([{ id: "default", name: "Default", levels: [], isDefault: true, resolves: "Not An Id" }])?.[0]?.resolves, undefined);
  });

  test("默认那项说自己指向 default 时不当成它指向的型号", () => {
    const models = parseClaudeModels(reply({ models: [{ value: "default", displayName: "Default", resolvedModel: "default" }] }));
    assert.equal(models?.[0]?.id, "default");
    assert.equal(models?.[0]?.resolves, undefined);
  });

  test("存下来的表里，不是默认那项带着的 resolves 读回来时丢掉", () => {
    const models = parseStoredModels([
      { id: "default", name: "Default", levels: [], isDefault: true, resolves: "claude-opus-5-5" },
      { id: "opus", name: "Opus", levels: [], isDefault: false, resolves: "claude-opus-5-5" },
    ]);
    assert.equal(models?.[0]?.resolves, "claude-opus-5-5");
    assert.equal(models?.[1]?.id, "opus");
    assert.equal(models?.[1]?.resolves, undefined);
  });

  test.skip("录下来的真实回答（等主人从一台真的 Claude Code 上录一份发来再填）", () => {
    // 填法：把那一行 control_response 原样贴成 RECORDED，断言 parseClaudeModels(RECORDED) 不是 null、默认那项在、各项名字与思考档对得上
  });

  test("备用表：默认（全部思考档）、Fable、Opus、Sonnet（全部思考档）、Haiku（没有思考档）", () => {
    assert.deepEqual(
      FALLBACK_CLAUDE_MODELS.map((model) => [model.id, model.levels.length, model.isDefault]),
      [
        ["default", 5, true],
        ["fable", 5, false],
        ["opus", 5, false],
        ["sonnet", 5, false],
        ["haiku", 0, false],
      ],
    );
  });
});

describe("B4：状态一份一份记（AgentUpdateStore）", () => {
  test("跑完的留到看过；看过回 idle 并推一次；在跑的看过不动；不是 idle 的才列", () => {
    const pushed: AgentUpdateEntry[] = [];
    const store = new AgentUpdateStore((entry) => pushed.push(entry));
    store.set("c1", "claude-code", { state: "running", startedAt: 1 });
    store.seen("c1", "claude-code");
    assert.equal(store.get("c1", "claude-code").state, "running");
    store.set("c1", "claude-code", { state: "updated", from: "1", to: "2" });
    store.set("c2", "codex", { state: "failed", detail: "x" });
    assert.deepEqual(store.entries().map((entry) => [entry.computerId, entry.state.state]), [
      ["c1", "updated"],
      ["c2", "failed"],
    ]);
    store.seen("c1", "claude-code");
    assert.equal(store.get("c1", "claude-code").state, "idle");
    assert.deepEqual(pushed.at(-1), { computerId: "c1", agent: "claude-code", state: { state: "idle" } });
    assert.deepEqual(store.entries().map((entry) => entry.computerId), ["c2"]);
    assert.equal(store.get("c9", "kimi").state, "idle");
  });
});

// ---- 主进程那一份，假 ssh ----

const HOST: RemoteHostConfig = { id: "c1", name: "box", ssh: "dev@box", claudeConfigDir: null, claudePath: null, me: { id: SAM.personId, name: "Sam" } };

interface Rig {
  deps: CliAgentsDeps;
  calls: SshExecRequest[];
  pushes: { versions: AgentVersions[]; update: AgentUpdateEntry[]; models: AgentModelsResult[] };
  probe: { current: CloudProbe | null };
  snapshot: { current: RemoteSnapshot | null };
  clock: { now: number };
  handlers: { helper: (cmd: string, args: Record<string, unknown>) => unknown | Promise<unknown>; shell: (command: string) => SshExecResult | Promise<SshExecResult> };
}

function serviceRig(modelsPath: string | null = null): Rig {
  const rig: Rig = {
    calls: [],
    pushes: { versions: [], update: [], models: [] },
    probe: { current: probeOf({ agents: { tools: ["codex", "kimi"], runner: false, copies: { "claude-code": [`${HOME}/.local/bin/claude`], codex: ["/x/codex"], kimi: ["/x/kimi"], antigravity: [] } } }) },
    snapshot: { current: null },
    clock: { now: 1_000_000 },
    handlers: {
      helper: () => ({ response: null, reason: "exit" }),
      shell: () => ok(""),
    },
    deps: undefined as unknown as CliAgentsDeps,
  };
  rig.deps = {
    loadConfig: async () => ({ hosts: [HOST], links: [] }),
    exec: async (request) => {
      rig.calls.push(request);
      if (request.command.startsWith("test -f ")) return ok("");
      const helper = helperRequestOf(request);
      if (helper !== null) return ok(`${JSON.stringify({ ok: true, data: await rig.handlers.helper(helper.cmd, helper.args) })}\n`);
      return rig.handlers.shell(request.command);
    },
    cachedProbe: () => rig.probe.current,
    probe: async () => rig.probe.current ?? { reachable: false, reason: "timeout", detail: "timed out" },
    snapshot: () => rig.snapshot.current,
    push: {
      versions: (versions) => rig.pushes.versions.push(versions),
      update: (entry) => rig.pushes.update.push(entry),
      models: (models) => rig.pushes.models.push(models),
    },
    modelsPath,
    now: () => rig.clock.now,
  };
  return rig;
}

const helperCalls = (rig: Rig, cmd: string): number => rig.calls.filter((call) => helperRequestOf(call)?.cmd === cmd).length;

describe("B4：agent-update", () => {
  test("拒：没有这台、连不上、没装、没有写明的更新命令（Kimi、Antigravity、帮助里没有 update 的 Codex）、有会话在跑；拒了不留状态", async () => {
    const rig = serviceRig();
    const service = new CliAgentsService(rig.deps);
    assert.equal((await service.update({ computerId: "nope", agent: "claude-code" })).ok, false);
    const reason = async (agent: "claude-code" | "codex" | "kimi" | "antigravity"): Promise<string> => {
      const result = await service.update({ computerId: "c1", agent });
      return result.ok ? "ok" : result.reason;
    };
    assert.equal(await reason("antigravity"), "not-installed");
    assert.equal(await reason("kimi"), "manual");
    rig.snapshot.current = snapshotWith("box", [session("running")]);
    assert.equal(await reason("claude-code"), "busy");
    rig.snapshot.current = snapshotWith("box", [session("running", true)]);
    rig.handlers.shell = (command) => ok(command.includes("--help") ? "orbita-help:no\n" : "");
    assert.equal(await reason("codex"), "manual");
    rig.probe.current = { reachable: false, reason: "timeout", detail: "x" };
    assert.equal(await reason("claude-code"), "unreachable");
    assert.deepEqual(service.updateStates(), []);
    assert.deepEqual(rig.pushes.update, [], "拒了不推状态");
    assert.ok(!rig.calls.some((call) => / update /.test(call.command) || call.command.includes("update </dev/null")), "一次都没跑 update");
  });

  test("跑：先回 running，跑完推 updated，留到看过；第二次请求拿到同一次、不再跑；更新之后版本与模型表的缓存都扔掉", async () => {
    const rig = serviceRig();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let updates = 0;
    rig.handlers.shell = async (command) => {
      if (command.includes(" update ")) {
        updates += 1;
        await gate;
        return ok(`orbita-before:0\t/p\t2.1.3\nUpdated\norbita-update-exit:0\norbita-after:0\t/p\t2.1.5\n`);
      }
      return ok(`orbita-version:0\t${HOME}/.local/bin/claude\t2.1.3\n`);
    };
    rig.handlers.helper = (cmd) => (cmd === "claude-models" ? { response: { type: "control_response", response: { subtype: "success", request_id: "x", response: { models: [{ value: "opus", displayName: "Opus" }] } } }, reason: "answered" } : {});
    const service = new CliAgentsService(rig.deps);
    await service.versions({ computerId: "c1" });
    await waitFor(async () => rig.pushes.versions.length > 0, 5_000, "版本问完");
    assert.equal((await service.versions({ computerId: "c1" })).versions[0]?.version, "2.1.3");
    const [first, during] = await Promise.all([service.update({ computerId: "c1", agent: "claude-code" }), service.update({ computerId: "c1", agent: "claude-code" })]);
    assert.deepEqual(first.ok && first.state.state, "running");
    assert.deepEqual(during, first, "还在查的时候来的第二次");
    const second = await service.update({ computerId: "c1", agent: "claude-code" });
    assert.deepEqual(second, first, "在跑的时候来的");
    await waitFor(async () => updates === 1, 5_000, "开始跑");
    assert.equal(service.updateStates()[0]?.state.state, "running");
    release();
    await waitFor(async () => service.updateStates()[0]?.state.state === "updated", 5_000, "跑完");
    assert.equal(updates, 1);
    assert.deepEqual(rig.pushes.update.at(-1)?.state, { state: "updated", from: "2.1.3", to: "2.1.5" });
    assert.deepEqual(service.updateStates()[0]?.state, { state: "updated", from: "2.1.3", to: "2.1.5" }, "没看过就一直留着");
    assert.ok(rig.pushes.versions.length >= 2, "版本缓存扔了、重新问");
    await waitFor(async () => helperCalls(rig, "claude-models") === 1, 5_000, "模型表重新问");
    service.updateSeen({ computerId: "c1", agent: "claude-code" });
    assert.deepEqual(service.updateStates(), []);
    assert.deepEqual(rig.pushes.update.at(-1), { computerId: "c1", agent: "claude-code", state: { state: "idle" } });
  });

  test("Claude Code 的登录不能用（过期、没有、看不出）：manual，一次都不连去跑", async () => {
    const cases: Partial<Reachable>[] = [
      { loginDir: null, loginDirs: [{ dir: `${HOME}/.claude`, state: "expired", expiresAt: 1 }] },
      { loginDir: null, loginDirs: [] },
      { loginDir: { dir: `${HOME}/.claude`, state: "unknown", expiresAt: null } },
    ];
    for (const extra of cases) {
      const rig = serviceRig();
      rig.probe.current = probeOf(extra);
      const result = await new CliAgentsService(rig.deps).update({ computerId: "c1", agent: "claude-code" });
      assert.deepEqual(result.ok ? "ok" : result.reason, "manual", JSON.stringify(extra));
      assert.ok(!result.ok && result.detail.includes("sign-in"), "说的是登录不能用");
      assert.equal(rig.calls.length, 0, "一次都没连");
      assert.deepEqual(rig.pushes.update, []);
    }
  });

  test("Claude Code 的登录目录不是默认的那个时，update 带着它跑", async () => {
    const rig = serviceRig();
    rig.probe.current = probeOf({ loginDir: { dir: "/srv/profile", state: "usable", expiresAt: null } });
    rig.handlers.shell = (command) => ok(command.includes(" update ") ? "orbita-update-exit:1\nboom\n" : "");
    const service = new CliAgentsService(rig.deps);
    await service.update({ computerId: "c1", agent: "claude-code" });
    await waitFor(async () => service.updateStates()[0]?.state.state === "failed", 5_000, "跑完");
    assert.ok(rig.calls.some((call) => call.command.includes("CLAUDE_CONFIG_DIR='/srv/profile'") && call.timeoutMs === 120_000));
  });
});

describe("B2：agent-versions", () => {
  test("先回已知的并在后台问；问完推一份；一分钟内不重问；探测里路径没了那一份就不回", async () => {
    const rig = serviceRig();
    rig.handlers.shell = () => ok(`orbita-version:0\t${HOME}/.local/bin/claude\t2.1.3 (Claude Code)\norbita-version:0\t/x/codex\tcodex-cli 0.46.0\norbita-version:1\t/x/kimi\t\n`);
    const service = new CliAgentsService(rig.deps);
    const first = await service.versions({ computerId: "c1" });
    assert.deepEqual(first, { computerId: "c1", versions: [], refreshing: true });
    await waitFor(async () => rig.pushes.versions.length === 1, 5_000, "推");
    assert.deepEqual(rig.pushes.versions[0]?.versions, [
      { agent: "claude-code", path: `${HOME}/.local/bin/claude`, version: "2.1.3" },
      { agent: "codex", path: "/x/codex", version: "0.46.0" },
      { agent: "kimi", path: "/x/kimi", version: null },
    ]);
    await service.versions({ computerId: "c1" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(rig.calls.filter((call) => call.command.includes("--version")).length, 1, "一分钟内不重问");
    rig.clock.now += VERSIONS_REFRESH_MS;
    await service.versions({ computerId: "c1" });
    await waitFor(async () => rig.calls.filter((call) => call.command.includes("--version")).length === 2, 5_000, "过了一分钟再问");
    await waitFor(async () => rig.pushes.versions.length === 2, 5_000, "第二次推");
    rig.probe.current = probeOf({ agents: { tools: ["codex"], runner: false, copies: { "claude-code": ["/elsewhere/claude"], codex: ["/x/codex"], kimi: [], antigravity: [] } } });
    const moved = await service.versions({ computerId: "c1" });
    assert.deepEqual(moved.versions.map((version) => version.path), ["/x/codex"]);
    assert.ok(rig.calls.every((call) => !call.command.includes(" update")), "版本只跑 --version");
  });
});

describe("B2：agent-versions 问的是什么、没回的那几份", () => {
  test("Claude Code 那份带 isolate（空的登录目录）读版本，Codex、Kimi 不带", async () => {
    const rig = serviceRig();
    const service = new CliAgentsService(rig.deps);
    await service.versions({ computerId: "c1" });
    await waitFor(async () => rig.pushes.versions.length === 1, 5_000, "推");
    const command = rig.calls.find((call) => call.command.includes("--version"))?.command ?? "";
    assert.ok(command.includes(`v version '${HOME}/.local/bin/claude' isolate`), command);
    assert.ok(command.includes("v version '/x/codex';"), command);
    assert.ok(command.includes("v version '/x/kimi';"), command);
  });

  test("那边没回到的那几份（中途断了）：不当成「问过、读不出」，留着没问过", async () => {
    const rig = serviceRig();
    rig.handlers.shell = () => ok(`orbita-version:0\t${HOME}/.local/bin/claude\t2.1.3 (Claude Code)\n`, { code: 255 });
    const service = new CliAgentsService(rig.deps);
    await service.versions({ computerId: "c1" });
    await waitFor(async () => rig.pushes.versions.length === 1, 5_000, "推");
    assert.deepEqual(rig.pushes.versions[0]?.versions, [{ agent: "claude-code", path: `${HOME}/.local/bin/claude`, version: "2.1.3" }]);
  });
});

describe("B4：更新之后旧的版本与模型表立刻不在（含存下的文件）", () => {
  test("重新问还没回来时：版本里没有旧的那份，模型表回备用表，文件里也没有这台", async () => {
    const files = await makeTestRig();
    try {
      const path = join(files.root, "remote-agent-models.json");
      const rig = serviceRig(path);
      let blocked = false;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      rig.handlers.helper = async (cmd) => {
        if (blocked) await gate;
        return cmd === "claude-models"
          ? { response: { type: "control_response", response: { subtype: "success", request_id: "x", response: { models: [{ value: "opus", displayName: "Opus" }] } } }, reason: "answered" }
          : {};
      };
      rig.handlers.shell = async (command) => {
        if (command.includes(" update ")) return ok("orbita-before:0\t/p\t2.1.3\norbita-update-exit:0\norbita-after:0\t/p\t2.1.5\n");
        if (blocked) await gate;
        return ok(`orbita-version:0\t${HOME}/.local/bin/claude\t2.1.3\n`);
      };
      const service = new CliAgentsService(rig.deps);
      await service.versions({ computerId: "c1" });
      await service.models({ computerId: "c1", agent: "claude-code" });
      await waitFor(async () => rig.pushes.versions.length === 1 && rig.pushes.models.length === 1, 5_000, "先有缓存");
      assert.equal((await service.versions({ computerId: "c1" })).versions.length, 1);
      assert.equal((await service.models({ computerId: "c1", agent: "claude-code" })).source, "agent");
      blocked = true;
      await service.update({ computerId: "c1", agent: "claude-code" });
      await waitFor(async () => service.updateStates()[0]?.state.state === "updated", 5_000, "跑完");
      assert.deepEqual((await service.versions({ computerId: "c1" })).versions, [], "旧的版本不在");
      assert.equal((await service.models({ computerId: "c1", agent: "claude-code" })).source, "fallback", "旧的模型表不在");
      const stored = JSON.parse(await readFile(path, "utf8")) as { computers: Record<string, unknown> };
      assert.ok(!("c1" in stored.computers), "文件里也扔了");
      release();
    } finally {
      await files.cleanup();
    }
  });
});

describe("B5：agent-models", () => {
  const agentReply = (names: string[]) => ({
    response: { type: "control_response", response: { subtype: "success", request_id: "x", response: { models: names.map((value) => ({ value, displayName: value.toUpperCase() })) } } },
    reason: "answered",
  });

  test("没有缓存：先回备用表（refreshing），问来的表不一样就推；之后回缓存；十分钟内不重问", async () => {
    const rig = serviceRig();
    rig.handlers.helper = (cmd, args) => {
      assert.equal(cmd, "claude-models");
      assert.equal(args["claudePath"], `${HOME}/.local/bin/claude`);
      return agentReply(["default", "opus"]);
    };
    const service = new CliAgentsService(rig.deps);
    const first = await service.models({ computerId: "c1", agent: "claude-code" });
    assert.equal(first.source, "fallback");
    assert.equal(first.refreshing, true);
    await waitFor(async () => rig.pushes.models.length === 1, 5_000, "推");
    assert.equal(rig.pushes.models[0]?.source, "agent");
    assert.deepEqual(rig.pushes.models[0]?.models.map((model) => model.id), ["default", "opus"]);
    const second = await service.models({ computerId: "c1", agent: "claude-code" });
    assert.equal(second.source, "agent");
    assert.equal(second.refreshing, false);
    rig.clock.now += MODELS_REFRESH_MS - 1;
    await service.models({ computerId: "c1", agent: "claude-code" });
    assert.equal(helperCalls(rig, "claude-models"), 1);
    rig.clock.now += 1;
    await service.models({ computerId: "c1", agent: "claude-code" });
    await waitFor(async () => helperCalls(rig, "claude-models") === 2, 5_000, "过了十分钟再问");
    assert.equal(rig.pushes.models.length, 1, "表没变不推");
  });

  test("存进文件，下次启动先回它；读不懂的文件当没有", async () => {
    const rig = await makeTestRig();
    try {
      const path = join(rig.root, "remote-agent-models.json");
      const a = serviceRig(path);
      a.handlers.helper = () => agentReply(["default", "sonnet"]);
      await new CliAgentsService(a.deps).models({ computerId: "c1", agent: "claude-code" });
      await waitFor(async () => a.pushes.models.length === 1, 5_000, "推");
      const b = serviceRig(path);
      b.handlers.helper = () => {
        throw new Error("不该问");
      };
      const restored = await new CliAgentsService(b.deps).models({ computerId: "c1", agent: "claude-code" });
      assert.equal(restored.source, "agent");
      assert.deepEqual(restored.models.map((model) => model.id), ["default", "sonnet"]);
      assert.equal(restored.refreshing, false);
      await writeFile(path, "{broken");
      const c = serviceRig(path);
      assert.equal((await new CliAgentsService(c.deps).models({ computerId: "c1", agent: "claude-code" })).source, "fallback");
    } finally {
      await rig.cleanup();
    }
  });

  test("问不到能用的表（出错、旧助手不认、没有 python3）：备用表；连不上：留着原来的不动", async () => {
    const rig = serviceRig();
    rig.handlers.helper = () => ({ response: { type: "control_response", response: { subtype: "error", request_id: "x", error: "no" } }, reason: "answered" });
    const service = new CliAgentsService(rig.deps);
    await service.models({ computerId: "c1", agent: "claude-code" });
    await waitFor(async () => helperCalls(rig, "claude-models") === 1, 5_000, "问");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await service.models({ computerId: "c1", agent: "claude-code" })).source, "fallback");
    const old = serviceRig();
    old.deps.exec = async (request) => {
      old.calls.push(request);
      if (request.command.startsWith("test -f ")) return ok("");
      return { code: 1, stdout: `${JSON.stringify({ ok: false, error: { code: "unknown-command", message: "unknown cmd: claude-models" } })}\n`, stderr: "", timedOut: false, spawnError: null };
    };
    const oldService = new CliAgentsService(old.deps);
    await oldService.models({ computerId: "c1", agent: "claude-code" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await oldService.models({ computerId: "c1", agent: "claude-code" })).source, "fallback");
    const kept = serviceRig();
    kept.handlers.helper = () => agentReply(["default", "opus"]);
    const keptService = new CliAgentsService(kept.deps);
    await keptService.models({ computerId: "c1", agent: "claude-code" });
    await waitFor(async () => kept.pushes.models.length === 1, 5_000, "推");
    kept.probe.current = { reachable: false, reason: "timeout", detail: "x" };
    kept.clock.now += MODELS_REFRESH_MS;
    await keptService.models({ computerId: "c1", agent: "claude-code" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await keptService.models({ computerId: "c1", agent: "claude-code" })).source, "agent", "连不上：留着原来的");
    const nopy = serviceRig();
    nopy.probe.current = probeOf({ python3: false });
    const nopyService = new CliAgentsService(nopy.deps);
    await nopyService.models({ computerId: "c1", agent: "claude-code" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(helperCalls(nopy, "claude-models"), 0);
  });

  test("Claude Code 的登录不能用（过期、没有）：回备用表，不去问", async () => {
    for (const extra of [{ loginDir: null, loginDirs: [{ dir: `${HOME}/.claude`, state: "expired" as const, expiresAt: 1 }] }, { loginDir: null, loginDirs: [] }]) {
      const rig = serviceRig();
      rig.probe.current = probeOf(extra);
      rig.handlers.helper = () => agentReply(["default", "opus"]);
      const service = new CliAgentsService(rig.deps);
      await service.models({ computerId: "c1", agent: "claude-code" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal((await service.models({ computerId: "c1", agent: "claude-code" })).source, "fallback");
      assert.equal(helperCalls(rig, "claude-models"), 0, JSON.stringify(extra));
    }
  });

  test("探测连得上、问的时候 ssh 断了：留着原来的表，不换成备用表", async () => {
    const files = await makeTestRig();
    try {
      const path = join(files.root, "remote-agent-models.json");
      const first = serviceRig(path);
      first.handlers.helper = () => agentReply(["default", "opus"]);
      await new CliAgentsService(first.deps).models({ computerId: "c1", agent: "claude-code" });
      await waitFor(async () => first.pushes.models.length === 1, 5_000, "推");
      const rig = serviceRig(path);
      let failed = 0;
      const exec = rig.deps.exec;
      rig.deps.exec = async (request) => {
        if (helperRequestOf(request) === null) return exec(request);
        failed += 1;
        return { code: 255, stdout: "", stderr: "ssh: connect to host box: Connection timed out", timedOut: false, spawnError: null };
      };
      const service = new CliAgentsService(rig.deps);
      assert.equal((await service.models({ computerId: "c1", agent: "claude-code" })).source, "agent");
      rig.clock.now += MODELS_REFRESH_MS;
      await service.models({ computerId: "c1", agent: "claude-code" });
      await waitFor(async () => failed >= 1, 5_000, "问了、断了");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal((await service.models({ computerId: "c1", agent: "claude-code" })).source, "agent", "断了：留着原来的");
      assert.deepEqual(rig.pushes.models, []);
    } finally {
      await files.cleanup();
    }
  });

  test("Codex、Kimi、Antigravity：备用、空表，不连", async () => {
    const rig = serviceRig();
    const service = new CliAgentsService(rig.deps);
    for (const agent of ["codex", "kimi", "antigravity"] as const) {
      assert.deepEqual(await service.models({ computerId: "c1", agent }), { source: "fallback", models: [], computerId: "c1", agent, refreshing: false });
    }
    assert.equal(rig.calls.length, 0);
  });
});

describe("B3：sign-in-start", () => {
  test("带上我在这台上的 id 与配置的登录目录；没起名不连", async () => {
    const rig = serviceRig();
    let seen: Record<string, unknown> = {};
    rig.handlers.helper = (cmd, args) => {
      assert.equal(cmd, "sign-in-start");
      seen = args;
      return { agent: args["agent"] };
    };
    const service = new CliAgentsService(rig.deps);
    assert.deepEqual(await service.signInStart({ computerId: "c1", agent: "codex" }), { ok: true });
    assert.deepEqual(seen, { identityId: SAM.personId, agent: "codex", claudeConfigDir: "" });
    rig.deps.loadConfig = async () => ({ hosts: [{ ...HOST, me: null }], links: [] });
    const before = rig.calls.length;
    assert.deepEqual(await new CliAgentsService(rig.deps).signInStart({ computerId: "c1", agent: "codex" }), { ok: false, reason: "no-name", detail: "no name chosen on box yet" });
    assert.equal(rig.calls.length, before);
  });
});
