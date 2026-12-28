/**
 * 助手记「谁从 Orbita 开的登录」、探测回登录事实、问 Claude Code 的模型表：真助手、临时 HOME（TMPDIR 下）、不连 ssh。
 * 命令行智能体一律是假的可执行文件；它们只在问模型表时被运行（那是假 claude）
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cliAgentsOf } from "../../shared/remote-cli-agents.ts";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { CloudSetupService } from "./setup-service.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";

const SAM = testPersonId("a");
const KAI = testPersonId("b");
const MIN = 60_000;

interface Reply {
  [key: string]: unknown;
}

async function helper(rig: TestRig, cmd: string, args: Record<string, unknown>): Promise<Reply> {
  const path = await ensureHelper(rig.exec, "local");
  return callHelper<Reply>(rig.exec, "local", path, { cmd, args }, 60_000);
}

async function put(path: string, value: unknown, mtimeMs?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  if (mtimeMs !== undefined) await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

function setupOn(rig: TestRig): CloudSetupService {
  return new CloudSetupService({ configPath: join(rig.root, "remote.json"), exec: rig.exec, requestSidebarSync: () => undefined });
}

async function viewsOn(rig: TestRig) {
  const probe = await setupOn(rig).probe({ draft: { name: "x", ssh: "local", claudeConfigDir: null } });
  assert.ok(probe.reachable, JSON.stringify(probe));
  return { probe, views: cliAgentsOf(probe) };
}

const claudeLogin = (account: string) => ({ claudeAiOauth: { accessToken: "a", refreshToken: `r-${account}`, expiresAt: Date.now() + 3_600_000 } });

describe("从 Orbita 开的登录记在谁名下", { skip: POSIX_ONLY }, () => {
  test("还没起名的人说不了；不认得的智能体拒", async () => {
    const rig = await makeTestRig();
    try {
      await assert.rejects(helper(rig, "sign-in-start", { identityId: SAM, agent: "codex" }), (error) => error instanceof HelperCallError && error.code === "no-identity");
      await nameOnRig(rig, SAM, "Sam");
      await assert.rejects(helper(rig, "sign-in-start", { identityId: SAM, agent: "vim" }), (error) => error instanceof HelperCallError && error.code === "invalid");
    } finally {
      await rig.cleanup();
    }
  });

  test("Claude Code：开始之后登录文件变了才记；记的是那个人、文件变的时刻；探测给出 by", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      const credentials = join(rig.home, ".claude", ".credentials.json");
      await put(credentials, claudeLogin("old"), Date.now() - 60 * MIN);
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "claude-code", claudeConfigDir: "" });
      let { views } = await viewsOn(rig);
      assert.deepEqual(views.find((view) => view.id === "claude-code")?.by, null, "文件还没变：没有记录");
      const changed = Date.now() - 1000;
      await put(credentials, claudeLogin("new"), changed);
      ({ views } = await viewsOn(rig));
      const claude = views.find((view) => view.id === "claude-code");
      assert.equal(claude?.signedIn, true);
      assert.equal(claude?.by?.name, "Sam");
      assert.ok(Math.abs((claude?.by?.at ?? 0) - changed) < 1000, "记的是文件变的时刻");
      const stored = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "sign-ins.json"), "utf8")) as { records: Record<string, unknown>; pending: Record<string, unknown> };
      assert.deepEqual(Object.keys(stored.pending), [], "转成记录之后 pending 清掉");
      assert.ok("claude-code" in stored.records);
      assert.ok(!JSON.stringify(stored).includes("r-new"), "令牌不进共享文件夹");
    } finally {
      await rig.cleanup();
    }
  });

  test("最后一次为准：两个人先后登录，记的是后一个", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      await nameOnRig(rig, KAI, "Kai");
      const auth = join(rig.home, ".codex", "auth.json");
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "codex" });
      await put(auth, { tokens: { access_token: "x", account_id: "acct-1" } }, Date.now() - 20 * MIN);
      await viewsOn(rig);
      await helper(rig, "sign-in-start", { identityId: KAI, agent: "codex" });
      await put(auth, { tokens: { access_token: "y", account_id: "acct-2" } }, Date.now() - 1000);
      const { views } = await viewsOn(rig);
      assert.equal(views.find((view) => view.id === "codex")?.by?.name, "Kai");
    } finally {
      await rig.cleanup();
    }
  });

  test("Codex：令牌续期改写了文件、账号没变 → 仍是那个人；换了账号 → 不知道是谁", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      const auth = join(rig.home, ".codex", "auth.json");
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "codex" });
      await put(auth, { tokens: { access_token: "x", refresh_token: "r", account_id: "acct-1" } }, Date.now() - 60 * MIN);
      // pending 的开始时刻在文件时刻之后：这次不算（文件早就是这样）
      let { views } = await viewsOn(rig);
      assert.equal(views.find((view) => view.id === "codex")?.by, null);
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "codex" });
      const signedAt = Date.now() - 1000;
      await put(auth, { tokens: { access_token: "x2", refresh_token: "r", account_id: "acct-1" } }, signedAt);
      ({ views } = await viewsOn(rig));
      assert.equal(views.find((view) => view.id === "codex")?.by?.name, "Sam");
      await put(auth, { tokens: { access_token: "x3", refresh_token: "r", account_id: "acct-1" } }, signedAt + 30 * MIN);
      ({ views } = await viewsOn(rig));
      assert.equal(views.find((view) => view.id === "codex")?.by?.name, "Sam", "续期：同一个账号");
      await put(auth, { tokens: { access_token: "z", refresh_token: "r", account_id: "acct-other" } }, signedAt + 40 * MIN);
      const probed = await viewsOn(rig);
      assert.equal(probed.views.find((view) => view.id === "codex")?.by, null, "换了账号");
      assert.equal(probed.probe.signIns?.codex?.sameAccount, false);
    } finally {
      await rig.cleanup();
    }
  });

  test("开始了登录却没换账号、令牌续期改写了文件：记录还是原来那个人，pending 丢掉", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      await nameOnRig(rig, KAI, "Kai");
      const auth = join(rig.home, ".codex", "auth.json");
      const path = join(rig.home, ".orbita-shared", "sign-ins.json");
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "codex" });
      await put(auth, { tokens: { access_token: "x", refresh_token: "r", account_id: "acct-1" } }, Date.now() - 1000);
      assert.equal((await viewsOn(rig)).views.find((view) => view.id === "codex")?.by?.name, "Sam");
      await helper(rig, "sign-in-start", { identityId: KAI, agent: "codex" });
      await put(auth, { tokens: { access_token: "x2", refresh_token: "r", account_id: "acct-1" } }, Date.now() + 1000);
      const { views } = await viewsOn(rig);
      assert.equal(views.find((view) => view.id === "codex")?.by?.name, "Sam", "同一个账号：不记成 Kai");
      const stored = JSON.parse(await readFile(path, "utf8")) as { records: Record<string, { personId: string }>; pending: object };
      assert.deepEqual(stored.pending, {});
      assert.equal(stored.records["codex"]?.personId, SAM);
    } finally {
      await rig.cleanup();
    }
  });

  test("先前没有记录、或看不出账号（Kimi）：开始之后文件变了就记成开始的那个人", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      await nameOnRig(rig, KAI, "Kai");
      const credentials = join(rig.home, ".kimi-code", "credentials", "kimi-code.json");
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "kimi" });
      await put(credentials, { access_token: "a", refresh_token: "r" }, Date.now() - 1000);
      assert.equal((await viewsOn(rig)).views.find((view) => view.id === "kimi")?.by?.name, "Sam", "没有先前的记录");
      await helper(rig, "sign-in-start", { identityId: KAI, agent: "kimi" });
      await put(credentials, { access_token: "a2", refresh_token: "r" }, Date.now() + 1000);
      assert.equal((await viewsOn(rig)).views.find((view) => view.id === "kimi")?.by?.name, "Kai", "看不出账号：照旧记成后一个");
    } finally {
      await rig.cleanup();
    }
  });

  test("为另一个登录目录开的 Claude Code 登录：等的是那个目录里的文件、记在那个目录上；探测回的记录只有谁、何时", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      const other = join(rig.root, "login-a");
      const home = join(rig.home, ".claude");
      await put(join(other, ".credentials.json"), claudeLogin("a"), Date.now() - 60 * MIN);
      await put(join(home, ".credentials.json"), claudeLogin("h"), Date.now() - 60 * MIN);
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "codex" });
      await put(join(rig.home, ".codex", "auth.json"), { tokens: { access_token: "x", account_id: "acct-1" } }, Date.now() + 1000);
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "claude-code", claudeConfigDir: other });
      const path = join(rig.home, ".orbita-shared", "sign-ins.json");
      const stored = async () => JSON.parse(await readFile(path, "utf8")) as { records: Record<string, Record<string, unknown>>; pending: Record<string, Record<string, unknown>> };
      await put(join(home, ".credentials.json"), claudeLogin("h2"), Date.now() + 1000);
      await helper(rig, "probe", { claudeConfigDir: other });
      let state = await stored();
      assert.ok(!("claude-code" in state.records), "默认目录的文件变了不算");
      assert.equal(state.pending["claude-code"]?.["dir"], other);
      await put(join(other, ".credentials.json"), claudeLogin("a2"), Date.now() + 2000);
      const probe = await helper(rig, "probe", { claudeConfigDir: other, identityId: SAM });
      state = await stored();
      assert.equal(state.records["claude-code"]?.["dir"], other, "记在那个目录上");
      assert.ok("account" in (state.records["codex"] ?? {}), "账号摘要只在共享文件里");
      const dirs = probe["loginDirs"] as { dir: string; recorded: boolean }[];
      assert.equal(dirs.find((entry) => entry.dir === other)?.recorded, true);
      assert.equal(dirs.find((entry) => entry.dir === home)?.recorded, false, "别的目录上不显示这条记录");
      const signIns = probe["agentSignIns"] as Record<string, { record: Record<string, unknown> | null }>;
      for (const agent of ["claude-code", "codex"]) assert.deepEqual(Object.keys(signIns[agent]?.record ?? {}).sort(), ["at", "name", "personId"], agent);
      const text = JSON.stringify(probe);
      assert.ok(!text.includes('"account"'), "账号摘要不出那台电脑");
      assert.ok(!text.includes(String(state.records["codex"]?.["account"])), "摘要的值也不在");
    } finally {
      await rig.cleanup();
    }
  });

  test("登录文件：Codex 的 auth.json（API key 也算）、Kimi 的 credentials/kimi-code.json；Antigravity 看不见", async () => {
    const rig = await makeTestRig();
    try {
      let { views } = await viewsOn(rig);
      const signedIn = (id: string) => views.find((view) => view.id === id)?.signedIn;
      assert.equal(signedIn("codex"), false);
      assert.equal(signedIn("kimi"), false);
      assert.equal(signedIn("antigravity"), null);
      await put(join(rig.home, ".codex", "auth.json"), { OPENAI_API_KEY: "sk-test" });
      await put(join(rig.home, ".kimi-code", "credentials", "kimi-code.json"), { access_token: "a", refresh_token: "r", expires_at: 1 });
      ({ views } = await viewsOn(rig));
      assert.equal(signedIn("codex"), true);
      assert.equal(signedIn("kimi"), true);
      await put(join(rig.home, ".kimi-code", "credentials", "kimi-code.json"), { access_token: "a", expires_at: Math.floor(Date.now() / 1000) - 60 });
      ({ views } = await viewsOn(rig));
      assert.equal(signedIn("kimi"), false, "只有过期的访问令牌");
    } finally {
      await rig.cleanup();
    }
  });

  test("Codex 配置成存在系统钥匙串、又没有 auth.json：看不出（null），不说没登录", async () => {
    const rig = await makeTestRig();
    try {
      await put(join(rig.home, ".codex", "config.toml"), 'model = "x"\ncli_auth_credentials_store = "keyring"\n');
      const { views } = await viewsOn(rig);
      assert.equal(views.find((view) => view.id === "codex")?.signedIn, null);
    } finally {
      await rig.cleanup();
    }
  });

  test("开始了两个小时还没变的登录丢掉，不再等", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, SAM, "Sam");
      await helper(rig, "sign-in-start", { identityId: SAM, agent: "kimi" });
      const path = join(rig.home, ".orbita-shared", "sign-ins.json");
      const stored = JSON.parse(await readFile(path, "utf8")) as { records: object; pending: Record<string, { startedAt: number }> };
      const pending = stored.pending["kimi"];
      assert.ok(pending !== undefined);
      pending.startedAt = Date.now() - 3 * 3_600_000;
      await writeFile(path, JSON.stringify(stored));
      await put(join(rig.home, ".kimi-code", "credentials", "kimi-code.json"), { refresh_token: "r" });
      const { views } = await viewsOn(rig);
      assert.equal(views.find((view) => view.id === "kimi")?.by, null);
      const after = JSON.parse(await readFile(path, "utf8")) as { records: object; pending: object };
      assert.deepEqual(after.pending, {});
      assert.deepEqual(after.records, {});
    } finally {
      await rig.cleanup();
    }
  });

  test("旧的、坏的 sign-ins.json：当没有记录，探测照常", async () => {
    const rig = await makeTestRig();
    try {
      await put(join(rig.home, ".orbita-shared", "sign-ins.json"), "{not json");
      const { probe, views } = await viewsOn(rig);
      assert.ok(probe.signIns !== undefined);
      assert.ok(views.every((view) => view.by === null));
    } finally {
      await rig.cleanup();
    }
  });
});

async function fakeClaude(rig: TestRig, body: string): Promise<string> {
  const path = join(rig.fakeBin, "claude");
  await writeFile(
    path,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > "${rig.root}/argv"`,
      `echo $$ > "${rig.root}/pid"`,
      `printf '%s' "$CLAUDE_CONFIG_DIR" > "${rig.root}/config-dir"`,
      `cat > "${rig.root}/stdin"`,
      `id=$(sed -n 's/.*"request_id": *"\\([^"]*\\)".*/\\1/p' "${rig.root}/stdin" | head -n 1)`,
      body,
      "",
    ].join("\n"),
  );
  await chmod(path, 0o755);
  return path;
}

const MODELS_REPLY =
  'echo \'{"type":"system","subtype":"init"}\'; echo "not json"; ' +
  `printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"models":[{"value":"default","displayName":"Default"},{"value":"opus","displayName":"Opus","supportedEffortLevels":["low","high"]}]}}}\\n' "$id"`;

async function usableLogin(rig: TestRig, dir = join(rig.home, ".claude")): Promise<string> {
  await put(join(dir, ".credentials.json"), claudeLogin("x"));
  return dir;
}

const ran = async (rig: TestRig): Promise<boolean> =>
  readFile(join(rig.root, "pid"), "utf8").then(
    () => true,
    () => false,
  );

describe("问 Claude Code 它认哪些模型", { skip: POSIX_ONLY }, () => {
  test("只写一行 list_models 控制请求、不发用户消息；带上登录目录；回那一行原样", async () => {
    const rig = await makeTestRig();
    try {
      const claude = await fakeClaude(rig, MODELS_REPLY);
      const login = await usableLogin(rig, join(rig.root, "srv-login"));
      const reply = await helper(rig, "claude-models", { claudePath: claude, claudeConfigDir: login });
      assert.equal(reply["reason"], "answered");
      const response = reply["response"] as { response: { subtype: string; response: { models: unknown[] } } };
      assert.equal(response.response.subtype, "success");
      assert.equal(response.response.response.models.length, 2);
      assert.deepEqual((await readFile(join(rig.root, "argv"), "utf8")).trim().split("\n"), ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]);
      const stdin = (await readFile(join(rig.root, "stdin"), "utf8")).trim().split("\n");
      assert.equal(stdin.length, 1, "只有一行");
      const sent = JSON.parse(stdin[0] ?? "") as { type: string; request: { subtype: string } };
      assert.equal(sent.type, "control_request");
      assert.equal(sent.request.subtype, "list_models");
      assert.equal(await readFile(join(rig.root, "config-dir"), "utf8"), login);
    } finally {
      await rig.cleanup();
    }
  });

  test("要用的登录目录不能用（过期、没有凭据）：不启动 claude，回 not-usable", async () => {
    const rig = await makeTestRig();
    try {
      const claude = await fakeClaude(rig, MODELS_REPLY);
      const expired = join(rig.root, "expired-login");
      await put(join(expired, ".credentials.json"), { claudeAiOauth: { accessToken: "a", expiresAt: Date.now() - 60_000 } });
      for (const dir of [expired, join(rig.root, "empty-login"), ""]) {
        const reply = await helper(rig, "claude-models", { claudePath: claude, claudeConfigDir: dir });
        assert.deepEqual(reply, { response: null, reason: "not-usable" }, dir);
        assert.equal(await ran(rig), false, `没有跑 claude：${dir}`);
      }
    } finally {
      await rig.cleanup();
    }
  });

  test("别的请求的回答不算；它自己退出了、没回：response 为空", async () => {
    const rig = await makeTestRig();
    try {
      const claude = await fakeClaude(rig, `printf '{"type":"control_response","response":{"subtype":"success","request_id":"other","response":{"models":[]}}}\\n'; exit 1`);
      await usableLogin(rig);
      const reply = await helper(rig, "claude-models", { claudePath: claude, claudeConfigDir: "" });
      assert.equal(reply["response"], null);
      assert.equal(reply["reason"], "exit");
    } finally {
      await rig.cleanup();
    }
  });

  test("一直不回：到时限就连它一起杀掉", async () => {
    const rig = await makeTestRig();
    try {
      const claude = await fakeClaude(rig, "sleep 30");
      await usableLogin(rig);
      const started = Date.now();
      const reply = await helper(rig, "claude-models", { claudePath: claude, claudeConfigDir: "", timeoutSec: 1 });
      assert.equal(reply["reason"], "timeout");
      assert.ok(Date.now() - started < 15_000);
      const pid = Number((await readFile(join(rig.root, "pid"), "utf8")).trim());
      assert.throws(() => process.kill(pid, 0), "假 claude 已经被杀掉");
    } finally {
      await rig.cleanup();
    }
  });
});
