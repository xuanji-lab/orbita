import { describe, test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { lineReportOf, type LineCheckDone } from "../../shared/remote-line.ts";
import type { CloudLineReport } from "../../shared/remote-setup.ts";
import { FIXTURE_STRANGER_LINES, fixtureLines } from "./fixture.ts";
import { ensureHelper, helperCommand, helperStdin } from "./helper-client.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { parseMembers } from "./roster-cache.ts";
import { CloudSetupService } from "./setup-service.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, type TestRig } from "./test-rig.ts";

let rig: TestRig | null = null;
let home = "";
let helperPath = "";
const rigs: TestRig[] = [];

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const NEW_SAM = "c".repeat(32);

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

beforeEach(async () => {
  rig = await makeTestRig();
  rigs.push(rig);
  home = rig.home;
  helperPath = await ensureHelper(rig.exec, "local");
});

after(async () => {
  for (const each of rigs) await each.cleanup();
});

async function runWith(path: string, cmd: string, args: Record<string, unknown>): Promise<Reply> {
  assert.ok(rig !== null);
  const result = await rig.exec({ target: "local", command: helperCommand(path), stdin: helperStdin({ cmd, args }), timeoutMs: 30_000 });
  const line = result.stdout.split("\n").filter((l) => l.trim() !== "").at(-1) ?? "";
  return JSON.parse(line) as Reply;
}

const run = (cmd: string, args: Record<string, unknown>): Promise<Reply> => runWith(helperPath, cmd, args);

function data(reply: Reply): Record<string, unknown> {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data as Record<string, unknown>;
}

function failure(reply: Reply): string {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  return reply.error?.code ?? "";
}

async function team(): Promise<void> {
  data(await run("name-set", { identityId: ALEX, name: "Alex Lin" }));
  data(await run("name-set", { identityId: SAM, name: "Sam Lee" }));
}

async function members(): Promise<Record<string, unknown>[]> {
  return data(await run("probe", { identityId: ALEX }))["people"] as Record<string, unknown>[];
}

async function lineOf(id: string): Promise<unknown> {
  return (await members()).find((person) => person["id"] === id)?.["line"];
}

const peopleFile = (): Promise<string> => readFile(join(home, ".orbita-shared", "people.json"), "utf8");

const GOOD: CloudLineReport = { kind: "tailscale", tailscale: "relayed", medianMs: 86, lost: 1, at: 1_700_000_000_000 };

/** fixture 里每一个像地址的值：完整地址、账号、主机、端口、中转站的主机 / 端口 / 账号 */
function fixtureAddressValues(): string[] {
  const values = new Set<string>();
  const addresses = ["labbox", "gpu-lab", "mac-mini", "studio"].flatMap((host) => fixtureLines(host));
  for (const line of addresses) {
    values.add(line.address);
    const [user, rest = ""] = line.address.includes("@") ? line.address.split("@") : ["", line.address];
    if (user !== undefined && user !== "") values.add(`${user}@`);
    const [host = "", port] = rest.split(":");
    values.add(host);
    if (port !== undefined) values.add(`:${port}`);
    if (line.kind === "relay") {
      values.add(line.relay.host);
      values.add(line.relay.account);
      values.add(String(line.relay.port));
    }
  }
  for (const each of FIXTURE_STRANGER_LINES) values.add(each);
  for (const each of ["dev@labbox", "dev@gpu-lab", "alex@mac-mini", "dev@studio", "fra"]) values.add(each);
  return [...values].filter((value) => value.length >= 3);
}

describe("助手：每个人报自己的设备走的线路", { skip: POSIX_ONLY }, () => {
  test("报了：名册里他那一条带上 line，大家读名册时一起拿到；存下的只有种类与数字", async () => {
    await team();
    assert.deepEqual(data(await run("line-report", { identityId: SAM, line: GOOD }))["line"], GOOD);
    assert.deepEqual(await lineOf(SAM), GOOD);
    assert.equal(await lineOf(ALEX), undefined);
    const stored = (JSON.parse(await peopleFile()) as { people: Record<string, unknown>[] }).people.find((person) => person["id"] === SAM)?.["line"];
    assert.deepEqual(stored, GOOD);
  });

  test("请求里夹带地址、主机名、端口、中转站账号：一样都不存", async () => {
    await team();
    const line = {
      ...GOOD,
      address: "dev@relay.example.net:2223",
      host: "relay.example.net",
      port: 2223,
      relay: { host: "relay.example.net", port: 2223, account: "tunnel" },
      region: "fra",
    };
    data(await run("line-report", { identityId: SAM, line, ssh: "dev@labbox" }));
    const text = await peopleFile();
    for (const value of fixtureAddressValues()) assert.ok(!text.includes(value), value);
    assert.deepEqual(await lineOf(SAM), GOOD);
  });

  test("只能写自己的：请求里点名别人也只写请求者自己那一条；管理员也一样", async () => {
    await team();
    data(await run("line-report", { identityId: ALEX, personId: SAM, id: SAM, line: GOOD }));
    assert.equal(await lineOf(SAM), undefined);
    assert.deepEqual(await lineOf(ALEX), GOOD);
  });

  test("名册里没有这个人、坏的记录：拒，什么都不写", async () => {
    await team();
    const before = await peopleFile();
    assert.equal(failure(await run("line-report", { identityId: "d".repeat(32), line: GOOD })), "no-identity");
    for (const bad of [{ ...GOOD, kind: "wormhole" }, { ...GOOD, lost: 11 }, { ...GOOD, medianMs: -1 }, { ...GOOD, at: "now" }, { ...GOOD, medianMs: 1.5 }, null]) {
      assert.equal(failure(await run("line-report", { identityId: SAM, line: bad })), "invalid", JSON.stringify(bad));
    }
    assert.equal(await peopleFile(), before);
  });

  test("时间不晚于互联电脑的钟；Tailscale 之外的种类不带 tailscale", async () => {
    await team();
    const future = Date.now() + 10 * 24 * 60 * 60 * 1000;
    const stored = data(await run("line-report", { identityId: SAM, line: { kind: "direct", tailscale: "relayed", medianMs: null, lost: null, at: future } }))["line"] as Record<string, unknown>;
    assert.ok(Number(stored["at"]) <= Date.now());
    assert.equal("tailscale" in stored, false);
  });

  test("移除一个人：他的记录随他那一条一起没了；同一个身份不能再起名，重新加入的是新身份、没有旧记录", async () => {
    await team();
    data(await run("line-report", { identityId: SAM, line: GOOD }));
    data(await run("person-remove", { identityId: ALEX, personId: SAM }));
    assert.ok(!(await peopleFile()).includes('"medianMs": 86'));
    assert.equal(failure(await run("name-set", { identityId: SAM, name: "Sam Lee" })), "removed");
    data(await run("name-set", { identityId: NEW_SAM, name: "Sam Lee" }));
    assert.equal(await lineOf(NEW_SAM), undefined);
  });

  test("名册里每个人的键：老的几样原样，只多一个 line（旧版 Orbita 按名字读，不认的不碍事）", async () => {
    await team();
    data(await run("line-report", { identityId: SAM, line: GOOD }));
    const sam = (await members()).find((person) => person["id"] === SAM) ?? {};
    assert.deepEqual(Object.keys(sam).sort(), ["hasKey", "id", "line", "manager", "mayInvite", "name"]);
    const alex = (await members()).find((person) => person["id"] === ALEX) ?? {};
    assert.deepEqual(Object.keys(alex).sort(), ["hasKey", "id", "manager", "mayInvite", "name"]);
  });

  test("新版读名册：line 读进来；坏的 line 丢掉、人照样在", () => {
    const parsed = parseMembers([
      { id: SAM, name: "Sam Lee", manager: false, mayInvite: false, hasKey: true, line: GOOD },
      { id: ALEX, name: "Alex Lin", manager: true, mayInvite: false, hasKey: true, line: { kind: "relay", medianMs: "fast", lost: 0, at: 1 } },
    ]);
    assert.deepEqual(parsed[0]?.line, GOOD);
    assert.equal(parsed[1] !== undefined && "line" in parsed[1], false);
  });
});

describe("报给互联电脑的请求里没有地址", { skip: POSIX_ONLY }, () => {
  test("fixture 每一条线路量出来的结果（Tailscale 带中转区域）变成报告、经设置服务发出去：请求里一个像地址的值都没有", async () => {
    assert.ok(rig !== null);
    const stdins: string[] = [];
    const exec = (request: SshExecRequest): Promise<SshExecResult> => {
      const call = helperRequestOf(request);
      if (call !== null) stdins.push(request.stdin ?? "");
      return Promise.resolve({ code: 0, stdout: `${JSON.stringify({ ok: true, data: { line: null } })}\n`, stderr: "", timedOut: false, spawnError: null });
    };
    const configPath = join(rig.root, "report-remote.json");
    await writeConfig(configPath);
    const setup = new CloudSetupService({ configPath, exec, requestSidebarSync: () => undefined });
    const lines = ["labbox", "gpu-lab", "mac-mini", "studio"].flatMap((host) => fixtureLines(host));
    assert.ok(lines.length >= 6);
    for (const line of lines) {
      const measured: LineCheckDone = {
        ssh: line.address,
        kind: line.kind,
        measuredAt: 1_700_000_000_000,
        outcome: "measured",
        readyMs: 300,
        sent: 10,
        failed: 0,
        timesMs: Array.from({ length: 10 }, () => 40),
        medianMs: 40,
        slowestMs: 41,
        end: "complete",
        tailscale: line.kind === "tailscale" ? { path: "relayed", via: "derp", region: "fra" } : null,
        verdict: { band: "good", severe: false, cause: null, suggestions: [] },
      };
      const report = lineReportOf(measured);
      assert.ok(report !== null);
      assert.equal(await setup.lineReport("labbox", report), "sent");
    }
    assert.equal(stdins.length, lines.length);
    const sent = stdins.join("\n");
    for (const value of fixtureAddressValues()) assert.ok(!sent.includes(value), value);
  });

  test("那边的助手不认这条命令：回 unsupported，不抛", async () => {
    assert.ok(rig !== null);
    const exec = (): Promise<SshExecResult> =>
      Promise.resolve({ code: 0, stdout: `${JSON.stringify({ ok: false, error: { code: "unknown-command", message: "unknown cmd: line-report" } })}\n`, stderr: "", timedOut: false, spawnError: null });
    const configPath = join(rig.root, "old-remote.json");
    await writeConfig(configPath);
    const setup = new CloudSetupService({ configPath, exec, requestSidebarSync: () => undefined });
    assert.equal(await setup.lineReport("labbox", GOOD), "unsupported");
    const offline = new CloudSetupService({
      configPath,
      exec: () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host labbox port 22: Connection timed out", timedOut: false, spawnError: null }),
      requestSidebarSync: () => undefined,
    });
    assert.equal(await offline.lineReport("labbox", GOOD), "failed");
  });
});

async function writeConfig(path: string): Promise<void> {
  await writeFile(path, JSON.stringify({ hosts: [{ id: "labbox", name: "labbox", ssh: "dev@labbox", me: { id: ALEX, name: "Alex" } }] }));
}

/** 这次之前的助手：去掉 line-report 命令和名册里的 line，别的一字不改 */
function helperBeforeLineReport(): string {
  let source = HELPER_SOURCE;
  for (const piece of [
    '\n        line = clean_line_report(entry.get("line"))\n        if line is not None:\n            members[-1]["line"] = line',
    '\n        "line-report": cmd_line_report,',
  ]) {
    assert.ok(source.includes(piece), piece);
    source = source.replace(piece, "");
  }
  return source;
}

describe("旧助手对着新的名册", { skip: POSIX_ONLY }, () => {
  test("旧助手：不认 line-report；改名时原样留着名册里的 line；读名册不带它；移除人时连同记录删掉", async () => {
    assert.ok(rig !== null);
    const old = await ensureHelper(rig.exec, "local", helperBeforeLineReport());
    await team();
    data(await run("line-report", { identityId: SAM, line: GOOD }));
    assert.equal(failure(await runWith(old, "line-report", { identityId: SAM, line: GOOD })), "unknown-command");
    data(await runWith(old, "name-set", { identityId: SAM, name: "Sam L" }));
    assert.deepEqual(await lineOf(SAM), GOOD);
    const oldSam = (data(await runWith(old, "probe", { identityId: ALEX }))["people"] as Record<string, unknown>[]).find((person) => person["id"] === SAM) ?? {};
    assert.equal(oldSam["name"], "Sam L");
    assert.equal("line" in oldSam, false);
    data(await runWith(old, "person-remove", { identityId: ALEX, personId: SAM }));
    assert.ok(!(await peopleFile()).includes('"medianMs": 86'));
  });
});
