/**
 * 共享工作区的附加文件夹，经本地 shell 执行器跑真的 python 助手（同生产一条命令路径，没有网络）：
 * workspace-attach / workspace-detach 的拒绝与并发、list 里每一行的毛病、start 交给 claude 的 --add-dir、
 * 老格式的 workspaces.json 与老助手共用的那两条写路径、会话产出里附加文件夹中的文件。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { startTurn, tailTurn } from "./turns.ts";
import { addRemoteWorkspace, attachRemoteDir, detachRemoteDir, removeRemoteWorkspace } from "./workspaces.ts";
import { POSIX_ONLY, installFakeClaude, makeTestRig, nameOnRig, testPersonId, waitFor, type TestRig } from "./test-rig.ts";

const ME = testPersonId("a");
const SAM = testPersonId("b");
const SID = "aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa";

interface Attached {
  dir: string;
  addedBy: { id: string; name: string } | null;
  addedAt: number;
  problem?: string;
}

interface Listed {
  id: string;
  dir: string;
  missing: boolean;
  attached?: Attached[];
}

async function withRig(body: (rig: TestRig) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
  const rig = await makeTestRig(env);
  try {
    await body(rig);
  } finally {
    await rig.cleanup();
  }
}

/** 两个人起名，登记一个工作区；回工作区 id 与 realpath 过的主文件夹 */
async function prepare(rig: TestRig): Promise<{ id: string; main: string }> {
  await nameOnRig(rig, ME, "Alex");
  await nameOnRig(rig, SAM, "Sam");
  const main = join(rig.home, "proj");
  await mkdir(main, { recursive: true });
  const entry = await addRemoteWorkspace(rig.exec, "local", { dir: main, name: "proj", identityId: ME });
  return { id: entry.id, main: await realpath(main) };
}

async function folder(rig: TestRig, ...parts: string[]): Promise<string> {
  const path = join(rig.home, ...parts);
  await mkdir(path, { recursive: true });
  return realpath(path);
}

async function list(rig: TestRig): Promise<Listed[]> {
  const helperPath = await ensureHelper(rig.exec, "local");
  const data = await callHelper<{ workspaces: Listed[] }>(rig.exec, "local", helperPath, { cmd: "list", args: { identityId: ME } });
  return data.workspaces;
}

async function attachedOf(rig: TestRig, id: string): Promise<Attached[]> {
  const found = (await list(rig)).find((w) => w.id === id);
  assert.ok(found !== undefined);
  assert.ok(found.attached !== undefined, "new helper always answers attached");
  return found.attached;
}

async function refusedWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof HelperCallError && error.code === code);
}

async function registry(rig: TestRig): Promise<{ workspaces: Record<string, unknown>[] }> {
  return JSON.parse(await readFile(join(rig.home, ".orbita-shared", "workspaces.json"), "utf8")) as { workspaces: Record<string, unknown>[] };
}

describe("附加文件夹：添加与拿掉（F1、F2）", { skip: POSIX_ONLY }, () => {
  test("添加的人记在条目上，list 给每个人同一份、带名字；存的是 realpath", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      const viaLink = join(rig.root, "data-link");
      await symlink(data, viaLink);
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: viaLink, identityId: SAM });
      const rows = await attachedOf(rig, ws.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.dir, data);
      assert.deepEqual(rows[0]?.addedBy, { id: SAM, name: "Sam" });
      assert.ok((rows[0]?.addedAt ?? 0) > 0);
      assert.equal(rows[0]?.problem, undefined);
    });
  });

  test("拒：主文件夹本身、主文件夹里面、已经附加过（换个软链路径也算）；不在、不是文件夹；没起名；工作区不在名单里", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const inner = await folder(rig, "proj", "sub");
      const data = await folder(rig, "data");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: ws.main, identityId: ME }), "main-folder");
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: inner, identityId: ME }), "main-folder");
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: SAM }), "duplicate");
      const again = join(rig.root, "again");
      await symlink(data, again);
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: again, identityId: SAM }), "duplicate");
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: join(rig.root, "nope"), identityId: ME }), "missing");
      const file = join(rig.root, "plain.txt");
      await writeFile(file, "x");
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: file, identityId: ME }), "not-directory");
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: await folder(rig, "other"), identityId: testPersonId("c") }), "no-identity");
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: "ws-000000000000", dir: await folder(rig, "other"), identityId: ME }), "not-found");
      const helperPath = await ensureHelper(rig.exec, "local");
      await refusedWith(callHelper(rig.exec, "local", helperPath, { cmd: "workspace-attach", args: { workspaceId: "../x", dir: data, identityId: ME } }), "invalid");
      assert.equal((await attachedOf(rig, ws.id)).length, 1, "被拒的一条都没写进去");
    });
  });

  test("可以附加：另一个工作区的主文件夹、包含本工作区的上级文件夹", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const other = await folder(rig, "other-proj");
      await addRemoteWorkspace(rig.exec, "local", { dir: other, name: "other", identityId: SAM });
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: other, identityId: ME });
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: rig.root, identityId: ME });
      assert.deepEqual((await attachedOf(rig, ws.id)).map((row) => row.dir), [other, await realpath(rig.root)]);
    });
  });

  test("拿掉只动名单：文件夹和里面的文件都还在；再拿一次不报错（removed: false）；只拿掉那一条", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      const keep = await folder(rig, "keep");
      await writeFile(join(data, "a.txt"), "留着");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: keep, identityId: SAM });
      assert.equal(await detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data }), true);
      assert.equal(await detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data }), false);
      assert.equal(await readFile(join(data, "a.txt"), "utf8"), "留着");
      assert.deepEqual((await attachedOf(rig, ws.id)).map((row) => row.dir), [keep]);
      await refusedWith(detachRemoteDir(rig.exec, "local", { workspaceId: "ws-000000000000", dir: data }), "not-found");
    });
  });

  test("不在了的文件夹照样能拿掉", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
      await rm(data, { recursive: true });
      assert.equal(await detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data }), true);
      assert.deepEqual(await attachedOf(rig, ws.id), []);
    });
  });

  test("至多 32 个：第 33 个被拒（invalid），名单不变", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const reg = await registry(rig);
      const entry = reg.workspaces.find((w) => w["id"] === ws.id);
      assert.ok(entry !== undefined);
      const dirs = await Promise.all(Array.from({ length: 32 }, (_, i) => folder(rig, "many", `d${String(i)}`)));
      entry["attached"] = dirs.map((dir) => ({ dir, addedBy: { id: ME }, addedAt: 1 }));
      await writeFile(join(rig.home, ".orbita-shared", "workspaces.json"), JSON.stringify(reg));
      await refusedWith(attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: await folder(rig, "one-more"), identityId: ME }), "invalid");
      assert.equal((await attachedOf(rig, ws.id)).length, 32);
    });
  });

  test("经软链换一条路径拿掉同一个文件夹：那一条照样拿掉", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
      const viaLink = join(rig.root, "data-link");
      await symlink(data, viaLink);
      assert.equal(await detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: viaLink }), true);
      assert.deepEqual(await attachedOf(rig, ws.id), []);
    });
  });

  test("文件里同一个文件夹记了两遍（老文件或手改的）：只列一次", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      const reg = await registry(rig);
      const entry = reg.workspaces.find((w) => w["id"] === ws.id);
      assert.ok(entry !== undefined);
      entry["attached"] = [
        { dir: data, addedBy: { id: ME }, addedAt: 1 },
        { dir: data, addedBy: { id: SAM }, addedAt: 2 },
      ];
      await writeFile(join(rig.home, ".orbita-shared", "workspaces.json"), JSON.stringify(reg));
      const rows = await attachedOf(rig, ws.id);
      assert.deepEqual(rows.map((row) => row.dir), [data]);
      assert.equal(rows[0]?.addedBy?.id, ME);
    });
  });

  test("两个人同时加、同时拿：谁的改动都不丢", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const dirs = await Promise.all(Array.from({ length: 8 }, (_, i) => folder(rig, `d${String(i)}`)));
      const gone = await folder(rig, "gone");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: gone, identityId: ME });
      await Promise.all([
        ...dirs.map((dir, i) => attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir, identityId: i % 2 === 0 ? ME : SAM })),
        detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: gone }),
      ]);
      const rows = await attachedOf(rig, ws.id);
      assert.deepEqual(rows.map((row) => row.dir).sort(), [...dirs].sort());
    });
  });
});

describe("附加文件夹：坏的一行（F5）", { skip: POSIX_ONLY }, () => {
  test("不在了、变成文件、读不了：各自那一行带原因，别的照常，工作区本身不算 missing", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const good = await folder(rig, "good");
      const gone = await folder(rig, "gone");
      const file = await folder(rig, "becomes-file");
      const locked = await folder(rig, "locked");
      for (const dir of [good, gone, file, locked]) await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir, identityId: ME });
      await rm(gone, { recursive: true });
      await rm(file, { recursive: true });
      await writeFile(file, "now a file");
      await chmod(locked, 0o000);
      try {
        const listed = (await list(rig)).find((w) => w.id === ws.id);
        assert.ok(listed?.attached !== undefined);
        assert.equal(listed.missing, false);
        const problems = Object.fromEntries(listed.attached.map((row) => [row.dir, row.problem ?? null]));
        assert.equal(problems[good], null);
        assert.equal(problems[gone], "missing");
        assert.equal(problems[file], "not-directory");
        // root 什么都读得了：那时这一条没法演
        if (process.getuid?.() !== 0) assert.equal(problems[locked], "unreadable");
      } finally {
        await chmod(locked, 0o755);
      }
    });
  });
});

async function argvOf(record: string): Promise<string> {
  await waitFor(async () => (await readFile(record, "utf8").catch(() => "")).includes("argtab:"), 6000, "假 claude 起来");
  return await readFile(record, "utf8");
}

function addDirsIn(record: string): string[] {
  const line = record.split("\n").find((each) => each.startsWith("argtab:")) ?? "";
  const words = line.slice("argtab:".length).split("\t");
  const out: string[] = [];
  words.forEach((word, i) => {
    if (word === "--add-dir") out.push(words[i + 1] ?? "");
  });
  return out;
}

async function finished(rig: TestRig, turnId: string): Promise<void> {
  await waitFor(async () => (await tailTurn(rig.exec, "local", { sessionId: SID, turnId, offset: 0 })).done, 8000, "这一轮跑完");
}

describe("附加文件夹：智能体用得上（F3）", { skip: POSIX_ONLY }, () => {
  test("开回合时每个好的附加文件夹一个 --add-dir（argv，不进 shell），坏的跳过、回合照起；续聊读现在的名单", async () => {
    await withRig(
      async (rig) => {
        const ws = await prepare(rig);
        const data = await folder(rig, "data");
        const gone = await folder(rig, "gone");
        await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
        await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: gone, identityId: SAM });
        await rm(gone, { recursive: true });
        const first = join(rig.root, "first.txt");
        const claudePath = await installFakeClaude(rig, first);
        const one = await startTurn(rig.exec, "local", { dir: ws.main, sessionId: SID, prompt: "第一轮", claudePath, identityId: ME });
        assert.ok(one.started);
        assert.deepEqual(addDirsIn(await argvOf(first)), [data]);
        assert.ok((await readFile(first, "utf8")).includes(`PWD=${ws.main}`));
        await finished(rig, one.turnId);

        const later = await folder(rig, "later");
        await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: later, identityId: SAM });
        await detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data });
        const second = join(rig.root, "second.txt");
        const claudeAgain = await installFakeClaude(rig, second);
        const two = await startTurn(rig.exec, "local", { dir: ws.main, sessionId: SID, prompt: "续", resume: true, claudePath: claudeAgain, identityId: ME });
        assert.ok(two.started);
        const argv = await argvOf(second);
        assert.ok(argv.includes(`--resume ${SID}`), argv);
        assert.deepEqual(addDirsIn(argv), [later]);
        await finished(rig, two.turnId);
      },
      { FAKE_CLAUDE_SLEEP: "0" },
    );
  });

  test("在主文件夹的子目录里开：主文件夹也给上；一个附加文件夹都没有、又在主文件夹里开：没有 --add-dir", async () => {
    await withRig(
      async (rig) => {
        const ws = await prepare(rig);
        const sub = await folder(rig, "proj", "sub");
        const record = join(rig.root, "sub.txt");
        const claudePath = await installFakeClaude(rig, record);
        const one = await startTurn(rig.exec, "local", { dir: sub, sessionId: SID, prompt: "子目录", claudePath, identityId: ME });
        assert.ok(one.started);
        assert.deepEqual(addDirsIn(await argvOf(record)), [ws.main]);
        await finished(rig, one.turnId);
        const plain = join(rig.root, "plain.txt");
        const claudePlain = await installFakeClaude(rig, plain);
        const sid = "aaaaaaaa-3333-4333-8333-aaaaaaaaaaaa";
        const two = await startTurn(rig.exec, "local", { dir: ws.main, sessionId: sid, prompt: "主文件夹", claudePath: claudePlain, identityId: ME });
        assert.ok(two.started);
        assert.deepEqual(addDirsIn(await argvOf(plain)), []);
      },
      { FAKE_CLAUDE_SLEEP: "0" },
    );
  });
});

describe("附加文件夹：新老版本（F6）", { skip: POSIX_ONLY }, () => {
  test("老格式的 workspaces.json（条目没有 attached 键）：list 回空数组，开回合没有 --add-dir", async () => {
    await withRig(
      async (rig) => {
        await nameOnRig(rig, ME, "Alex");
        const main = await folder(rig, "old-proj");
        await mkdir(join(rig.home, ".orbita-shared"), { recursive: true });
        await writeFile(
          join(rig.home, ".orbita-shared", "workspaces.json"),
          JSON.stringify({ workspaces: [{ id: "ws-0123456789ab", dir: main, name: "old", createdBy: { id: ME }, createdAt: 1 }] }),
        );
        assert.deepEqual(await attachedOf(rig, "ws-0123456789ab"), []);
        const record = join(rig.root, "old.txt");
        const claudePath = await installFakeClaude(rig, record);
        await startTurn(rig.exec, "local", { dir: main, sessionId: SID, prompt: "老格式", claudePath, identityId: ME });
        assert.deepEqual(addDirsIn(await argvOf(record)), []);
      },
      { FAKE_CLAUDE_SLEEP: "0" },
    );
  });

  test("与老助手共用的写路径（workspace-add / workspace-remove）原样留着别的条目的 attached，连同不认识的键", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
      const before = await registry(rig);
      const entry = before.workspaces.find((w) => w["id"] === ws.id);
      assert.ok(entry !== undefined);
      const items = entry["attached"] as Record<string, unknown>[];
      items.push({ dir: "/from/a/newer/helper", addedBy: { id: SAM }, addedAt: 5, future: { kept: true } });
      await writeFile(join(rig.home, ".orbita-shared", "workspaces.json"), JSON.stringify(before));

      const another = await folder(rig, "another");
      await addRemoteWorkspace(rig.exec, "local", { dir: another, name: "another", identityId: SAM });
      await removeRemoteWorkspace(rig.exec, "local", { dir: another });
      const after = (await registry(rig)).workspaces.find((w) => w["id"] === ws.id);
      assert.deepEqual(after?.["attached"], items);

      const more = await folder(rig, "more");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: more, identityId: SAM });
      const kept = (await registry(rig)).workspaces.find((w) => w["id"] === ws.id)?.["attached"] as Record<string, unknown>[];
      assert.deepEqual(kept.slice(0, 2), items, "新助手自己写的时候也不动别的条目");
      assert.equal(kept.length, 3);
    });
  });

  test("老助手不认识的命令：unknown-command（主进程据此回 unavailable）", async () => {
    await withRig(async (rig) => {
      const helperPath = await ensureHelper(rig.exec, "local");
      await refusedWith(callHelper(rig.exec, "local", helperPath, { cmd: "workspace-attach-v9", args: {} }), "unknown-command");
    });
  });
});

describe("附加文件夹：会话产出（F4 里现有的那一处）", { skip: POSIX_ONLY }, () => {
  test("会话写在附加文件夹里的文件列在产出里、取得到；拿掉附加文件夹之后不再列", async () => {
    await withRig(async (rig) => {
      const ws = await prepare(rig);
      const data = await folder(rig, "data");
      await attachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data, identityId: ME });
      await writeFile(join(data, "table.csv"), "a,b\n");
      await writeFile(join(ws.main, "notes.md"), "# x\n");
      const outside = await folder(rig, "outside");
      await writeFile(join(outside, "secret.txt"), "no");
      const projects = join(rig.home, ".claude", "projects", "-proj");
      await mkdir(projects, { recursive: true });
      const write = (path: string): string =>
        JSON.stringify({ type: "assistant", cwd: ws.main, sessionId: SID, message: { content: [{ type: "tool_use", name: "Write", input: { file_path: path } }] } });
      await writeFile(
        join(projects, `${SID}.jsonl`),
        [JSON.stringify({ type: "user", cwd: ws.main, sessionId: SID, message: { content: "hi" } }), write(join(data, "table.csv")), write(join(ws.main, "notes.md")), write(join(outside, "secret.txt"))].join("\n") + "\n",
      );
      const helperPath = await ensureHelper(rig.exec, "local");
      const files = async (): Promise<{ id: string; name: string }[]> =>
        (await callHelper<{ files: { id: string; name: string }[] }>(rig.exec, "local", helperPath, { cmd: "files", args: { sessionId: SID, dir: ws.main } })).files;
      const listed = await files();
      assert.deepEqual(listed.map((f) => f.name).sort(), ["notes.md", "table.csv"]);
      const csv = listed.find((f) => f.name === "table.csv");
      assert.ok(csv !== undefined);
      const read = await callHelper<{ data: string }>(rig.exec, "local", helperPath, {
        cmd: "file-read",
        args: { sessionId: SID, dir: ws.main, fileId: csv.id, offset: 0, length: 1024 },
      });
      assert.equal(Buffer.from(read.data, "base64").toString("utf8"), "a,b\n");
      await detachRemoteDir(rig.exec, "local", { workspaceId: ws.id, dir: data });
      assert.deepEqual((await files()).map((f) => f.name), ["notes.md"]);
      assert.ok((await stat(join(data, "table.csv"))).isFile());
    });
  });
});
