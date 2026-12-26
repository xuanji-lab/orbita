import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { HelperCallError, HelperTransportError } from "./helper-client.ts";
import { parseHelperAttached, syncRemote } from "./source.ts";
import { attachFailure, CloudSetupService } from "./setup-service.ts";
import type { RemoteConfig } from "./config.ts";
import type { SshExecRequest, SshExecResult } from "./ssh-exec.ts";
import { helperRequestOf, makeTestRig } from "./test-rig.ts";
import { remoteFixture, RemoteSetupFixture } from "./fixture.ts";

describe("parseHelperAttached：助手回的附加文件夹过一遍形状", () => {
  test("键缺席（老助手）= null，不是空数组；空数组照样是空数组", () => {
    assert.equal(parseHelperAttached(undefined), null);
    assert.equal(parseHelperAttached({ dir: "/x" }), null);
    assert.deepEqual(parseHelperAttached([]), []);
  });

  test("坏条目丢掉、同一路径只留第一条；不认识的毛病当没毛病；名字只认 id + name", () => {
    const parsed = parseHelperAttached([
      { dir: "/srv/a", addedBy: { id: "a".repeat(32), name: "Sam" }, addedAt: 10, problem: "missing" },
      { dir: "/srv/a", addedBy: null, addedAt: 20 },
      { dir: "relative", addedAt: 1 },
      { dir: "/srv/\u0000bad" },
      "junk",
      { dir: "/srv/b", addedBy: { id: 3 }, addedAt: -5, problem: "on-fire" },
      { dir: "/srv/c", problem: "unreadable" },
      { dir: "/srv/d", problem: "not-directory" },
    ]);
    assert.deepEqual(parsed, [
      { dir: "/srv/a", addedBy: { id: "a".repeat(32), name: "Sam" }, addedAt: 10, problem: "missing" },
      { dir: "/srv/b", addedBy: null, addedAt: 0 },
      { dir: "/srv/c", addedBy: null, addedAt: 0, problem: "unreadable" },
      { dir: "/srv/d", addedBy: null, addedAt: 0, problem: "not-directory" },
    ]);
  });
});

describe("attachFailure：助手的拒绝码到界面的失败码", () => {
  test("拒绝码原样；没起名 → no-name；助手不认识这条命令 → unavailable；连不上 → offline；别的 → invalid", () => {
    for (const code of ["main-folder", "duplicate", "missing", "not-directory", "unreadable", "invalid", "not-found"] as const) {
      assert.equal(attachFailure(new HelperCallError(code, "x")).failure, code);
    }
    assert.equal(attachFailure(new HelperCallError("no-identity", "x")).failure, "no-name");
    assert.equal(attachFailure(new HelperCallError("unknown-command", "x")).failure, "unavailable");
    assert.equal(attachFailure(new HelperTransportError("timeout", "x")).failure, "offline");
    assert.equal(attachFailure(new HelperCallError("something-else", "x")).failure, "invalid");
    assert.equal(attachFailure(new Error("boom")).failure, "invalid");
  });
});

describe("fixture：生成模型有两个附加文件夹，一个不在了，两个人加的", () => {
  test("快照里的样子；太旧的助手那台（studio）的工作区没有 attached 键", () => {
    const snapshot = remoteFixture("full", Date.now());
    const generative = snapshot.workspaces.find((w) => w.dir === "/home/shared/generative-models");
    assert.ok(generative?.attached !== undefined);
    assert.equal(generative.attached.length, 2);
    const people = new Set(generative.attached.map((row) => row.addedBy?.name));
    assert.equal(people.size, 2);
    assert.ok(![...people].includes(undefined));
    assert.deepEqual(generative.attached.map((row) => row.problem ?? null), [null, "missing"]);
    for (const w of snapshot.workspaces) {
      if (w.host === "studio") assert.equal(w.attached, undefined);
      else assert.ok(w.attached !== undefined, w.name);
    }
  });

  test("加、拒、拿掉走快照", () => {
    const setup = new RemoteSetupFixture("full", "full");
    const generative = remoteFixture("full", Date.now()).workspaces.find((w) => w.dir === "/home/shared/generative-models");
    assert.ok(generative !== undefined);
    const ref = { host: generative.host, workspaceId: generative.id };
    assert.deepEqual(setup.attachDir({ ...ref, dir: "/home/shared/paper" }), { ok: true });
    const after = (): string[] =>
      (remoteFixture("full", Date.now()).workspaces.find((w) => w.id === generative.id)?.attached ?? []).map((row) => row.dir);
    assert.ok(after().includes("/home/shared/paper"));
    assert.equal(setup.attachDir({ ...ref, dir: "/home/shared/paper" }).ok, false);
    const inside = setup.attachDir({ ...ref, dir: "/home/shared/generative-models/src" });
    assert.ok(!inside.ok && inside.failure === "main-folder");
    assert.deepEqual(setup.detachDir({ ...ref, dir: "/home/shared/paper" }), { ok: true });
    assert.ok(!after().includes("/home/shared/paper"));
  });
});

describe("快照里的附加时刻换到本机钟", () => {
  test("互联电脑的钟快 1 小时：addedAt 减掉钟差；没记的 0 保持 0", async () => {
    const NOW = 1_800_000_000_000;
    const CLOUD_NOW = NOW + 3_600_000;
    const me = { id: "a".repeat(32), name: "Alex" };
    const exec = (request: SshExecRequest): Promise<SshExecResult> => {
      const ok = (data: unknown): SshExecResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, data })}\n`, stderr: "", timedOut: false, spawnError: null });
      if (helperRequestOf(request)?.cmd === "list") {
        return Promise.resolve(
          ok({
            me,
            now: CLOUD_NOW,
            workspaces: [
              {
                id: "ws-0123456789ab",
                dir: "/srv/proj",
                name: "proj",
                missing: false,
                sessions: [],
                attached: [
                  { dir: "/srv/data", addedBy: me, addedAt: CLOUD_NOW - 60_000 },
                  { dir: "/srv/old", addedBy: null, addedAt: 0 },
                ],
              },
            ],
          }),
        );
      }
      return Promise.resolve(ok(null));
    };
    const config: RemoteConfig = { hosts: [{ id: "gpubox", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me }], links: [] };
    const snapshot = await syncRemote(exec, { config, now: NOW, previous: null });
    const attached = snapshot.workspaces[0]?.attached ?? [];
    assert.equal(attached[0]?.addedAt, NOW - 60_000);
    assert.equal(attached[1]?.addedAt, 0);
  });
});

describe("CloudSetupService.attachDir：本机还没在这台上起名", () => {
  test("回 no-name，不发 ssh 去问助手", async () => {
    const rig = await makeTestRig();
    try {
      const setup = new CloudSetupService({ configPath: join(rig.root, "config", "remote.json"), exec: rig.exec, requestSidebarSync: () => undefined });
      await setup.add({ name: "gpubox", ssh: "local", claudeConfigDir: null });
      const before = rig.calls();
      const result = await setup.attachDir({ host: "gpubox", workspaceId: "ws-0123456789ab", dir: "/srv/data" });
      assert.deepEqual(result.ok ? null : result.failure, "no-name");
      assert.equal(rig.calls(), before);
    } finally {
      await rig.cleanup();
    }
  });
});
