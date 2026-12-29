/**
 * 引用者在不在按它自己答（list 的 probe）：工作区到了 500 条上限、unlisted 截断也答得出；
 * 真的助手 → RemoteService → LinkedReferrerSweep 一路走。HOME 是 TMPDIR 下的临时目录（test-rig）。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "../../shared/session.ts";
import type { RemoteConfig } from "./config.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { LinkedReferrerSweep } from "./linked-referrers.ts";
import { RemoteService } from "./service.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { addRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";

const ME = { id: testPersonId("a"), name: "Alex" };
const REFERRER = "99999999-9999-4999-8999-999999999999";
const NO_CWD = "88888888-8888-4888-8888-888888888888";
const OUTSIDE = "77777777-7777-4777-8777-777777777777";
const AGENT_OK = "66666666-6666-4666-8666-666666666666";
const AGENT_BAD = "55555555-5555-4555-8555-555555555555";
const AGENT_NO_LOG = "44444444-4444-4444-8444-444444444444";
const NEVER = "33333333-3333-4333-8333-333333333333";
const AGENT_OUTSIDE = "22222222-2222-4222-8222-222222222222";
const CAP = 500;

const rigs: TestRig[] = [];
const dirs: string[] = [];
after(async () => {
  for (const rig of rigs) await rig.cleanup();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function filler(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

async function claudeSession(rig: TestRig, id: string, cwd: string | null, mtimeMs: number): Promise<string> {
  const folder = join(rig.home, ".claude", "projects", "-proj");
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${id}.jsonl`);
  const line = { uuid: "u0", parentUuid: null, type: "user", message: { role: "user", content: "引用了本机那条" }, ...(cwd === null ? {} : { cwd }) };
  await writeFile(path, `${JSON.stringify(line)}\n`);
  await utimes(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

async function agentSession(rig: TestRig, id: string, session: string | null, log: boolean): Promise<void> {
  const folder = join(rig.home, ".orbita-shared", "agent", id);
  await mkdir(folder, { recursive: true });
  if (session !== null) await writeFile(join(folder, "session.json"), session);
  if (log) await writeFile(join(folder, "log.jsonl"), `${JSON.stringify({ orbita: "session-jsonl", version: 1 })}\n`);
}

/** 一个到了上限的共享工作区：500 条更新的会话把引用者挤出名单 */
async function cappedComputer(): Promise<{ rig: TestRig; workDir: string; referrerFile: string }> {
  const rig = await makeTestRig();
  rigs.push(rig);
  await mkdir(join(rig.home, "proj"), { recursive: true });
  const workDir = await realpath(join(rig.home, "proj"));
  await nameOnRig(rig, ME.id, ME.name);
  await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "proj", identityId: ME.id });
  const now = Date.now();
  for (let index = 0; index < CAP; index += 1) await claudeSession(rig, filler(index), workDir, now - index * 1000);
  const referrerFile = await claudeSession(rig, REFERRER, workDir, now - 10 * 86_400_000);
  return { rig, workDir, referrerFile };
}

interface ListReply {
  workspaces: { sessions: { id: string }[] }[];
  probed?: Record<string, string>;
}

describe("助手 list 的 probe：逐条答在不在，与名单上限无关", { skip: POSIX_ONLY }, () => {
  test("到了上限没列出来的也答 present；读不出、还没有 cwd 的答 unreadable；不在、不在登记的工作区里、日志不在的答 gone；Orbita 自己的会话同一个口径", async () => {
    const { rig, workDir } = await cappedComputer();
    await claudeSession(rig, NO_CWD, null, Date.now());
    await claudeSession(rig, OUTSIDE, join(rig.home, "elsewhere"), Date.now());
    await agentSession(rig, AGENT_OK, JSON.stringify({ sessionId: AGENT_OK, dir: workDir, title: "t" }), true);
    await agentSession(rig, AGENT_BAD, '{"sessionId": "', true);
    await agentSession(rig, AGENT_NO_LOG, JSON.stringify({ sessionId: AGENT_NO_LOG, dir: workDir, title: "t" }), false);
    await agentSession(rig, AGENT_OUTSIDE, JSON.stringify({ sessionId: AGENT_OUTSIDE, dir: join(rig.home, "elsewhere"), title: "t" }), true);
    const helper = await ensureHelper(rig.exec, "local");
    const asked = [REFERRER, NO_CWD, OUTSIDE, AGENT_OK, AGENT_BAD, AGENT_NO_LOG, AGENT_OUTSIDE, NEVER, "not-a-uuid"];
    const reply = await callHelper<ListReply>(rig.exec, "local", helper, { cmd: "list", args: { identityId: ME.id, probe: asked } });
    const listed = reply.workspaces.flatMap((workspace) => workspace.sessions.map((session) => session.id));
    assert.ok(!listed.includes(REFERRER), "the referrer is pushed out of the capped list");
    assert.deepEqual(reply.probed, {
      [REFERRER]: "present",
      [NO_CWD]: "unreadable",
      [OUTSIDE]: "gone",
      [AGENT_OK]: "present",
      [AGENT_BAD]: "unreadable",
      [AGENT_NO_LOG]: "gone",
      [AGENT_OUTSIDE]: "gone",
      [NEVER]: "gone",
    });
    await agentSession(rig, AGENT_OUTSIDE, JSON.stringify({ sessionId: AGENT_OUTSIDE, dir: workDir, title: "t" }), true);
    const moved = await callHelper<ListReply>(rig.exec, "local", helper, { cmd: "list", args: { identityId: ME.id, probe: [AGENT_OUTSIDE] } });
    assert.deepEqual(moved.probed, { [AGENT_OUTSIDE]: "present" }, "the same Orbita session inside a registered workspace is present");
    const plain = await callHelper<ListReply>(rig.exec, "local", helper, { cmd: "list", args: { identityId: ME.id } });
    assert.equal("probed" in plain, false, "no probe asked: no key (what an older client sees)");
    const many = Array.from({ length: 205 }, (_, index) => filler(10_000 + index));
    const capped = await callHelper<ListReply>(rig.exec, "local", helper, { cmd: "list", args: { identityId: ME.id, probe: many } });
    assert.equal(Object.keys(capped.probed ?? {}).length, 200, "at most 200 ids are answered");
  });
});

function meta(id: string, by: string[]): SessionMeta {
  return {
    id,
    title: "t",
    titleSource: "derived",
    stats: null,
    cwd: "/repo",
    providerId: "p",
    modelId: "m",
    thinkingLevel: "medium",
    createdAt: 1,
    updatedAt: 1,
    workspaceId: null,
    piSessionFile: null,
    pinned: false,
    archived: false,
    recentQueries: [],
    openedOnLinks: [{ linkId: "lk-0123456789abcdef", by }],
  };
}

/** 扮老助手：list 回来之前把 probed 抹掉（老助手不认这个参数） */
function withoutProbed(inner: SshExecutor): SshExecutor {
  return async (request: SshExecRequest): Promise<SshExecResult> => {
    const result = await inner(request);
    if (helperRequestOf(request)?.cmd !== "list") return result;
    const lines = result.stdout.split("\n");
    const last = lines.findLastIndex((line) => line.trim() !== "");
    const reply = JSON.parse(lines[last] ?? "{}") as { data?: Record<string, unknown> };
    if (reply.data !== undefined) delete reply.data["probed"];
    lines[last] = JSON.stringify(reply);
    return { ...result, stdout: lines.join("\n") };
  };
}

async function sweepRun(exec: SshExecutor): Promise<{ syncAt: (at: number) => Promise<void>; forgotten: string[]; stop: () => void; asked: string[][] }> {
  const local = await mkdtemp(join(tmpdir(), "orbita-referrer-probe-"));
  dirs.push(local);
  const forgotten: string[] = [];
  const asked: string[][] = [];
  const metas = [meta("local-a", [`cloud-1/${REFERRER}`])];
  const sweep = new LinkedReferrerSweep({
    metas: async () => metas,
    forget: async (key) => {
      forgotten.push(key);
      metas[0] = meta("local-a", []);
    },
    graceMs: 60_000,
  });
  const config: RemoteConfig = { hosts: [{ id: "cloud-1", name: "box", ssh: "local", claudeConfigDir: null, claudePath: null, me: ME }], links: [] };
  let clock = 0;
  let observed = Promise.resolve();
  const recording: SshExecutor = (request) => {
    const parsed = helperRequestOf(request);
    if (parsed?.cmd === "list") asked.push(Array.isArray(parsed.args["probe"]) ? (parsed.args["probe"] as string[]) : []);
    return exec(request);
  };
  const service = new RemoteService({
    configPath: join(local, "remote.json"),
    exec: recording,
    loadConfig: async () => config,
    now: () => clock,
    probeIds: () => sweep.waitingOn(),
    onHostsListed: (listed, at, failed) => {
      observed = sweep.observe(listed, at, failed);
    },
  });
  return {
    forgotten,
    asked,
    stop: () => service.stop(),
    syncAt: async (at: number) => {
      clock = at;
      await service.sync();
      await observed;
    },
  };
}

describe("引用者对账：那台名单一直到上限，引用者没了照样在宽限之后收回", { skip: POSIX_ONLY }, () => {
  test("在的时候不收；删了之后过了宽限收回；中间读不出（还没有 cwd）的那一次打断计时", async () => {
    const { rig, referrerFile } = await cappedComputer();
    const run = await sweepRun(rig.exec);
    try {
      await run.syncAt(1_000_000);
      assert.deepEqual(run.asked.at(-1), [REFERRER], "the referrer is asked about by id");
      await run.syncAt(1_000_000 + 120_000);
      assert.deepEqual(run.forgotten, [], "present: kept");
      await writeFile(referrerFile, `${JSON.stringify({ uuid: "u0", type: "user", message: { role: "user", content: "x" } })}\n`);
      await run.syncAt(1_200_000);
      await run.syncAt(1_400_000);
      assert.deepEqual(run.forgotten, [], "unreadable: kept");
      await rm(referrerFile);
      await run.syncAt(1_500_000);
      await run.syncAt(1_559_999);
      assert.deepEqual(run.forgotten, [], "gone, but still inside the grace");
      await run.syncAt(1_560_000);
      assert.deepEqual(run.forgotten, [`cloud-1/${REFERRER}`]);
      await run.syncAt(1_700_000);
      assert.deepEqual(run.asked.at(-1), [], "nothing left to ask about");
    } finally {
      run.stop();
    }
  });

  test("老助手（不答 probe）：名单一直到上限就一直不收（今天的口径，什么都不坏）", async () => {
    const { rig, referrerFile } = await cappedComputer();
    const run = await sweepRun(withoutProbed(rig.exec));
    try {
      await run.syncAt(1_000_000);
      await rm(referrerFile);
      for (let step = 1; step <= 5; step += 1) await run.syncAt(1_000_000 + step * 60_000);
      assert.deepEqual(run.forgotten, []);
    } finally {
      run.stop();
    }
  });
});
