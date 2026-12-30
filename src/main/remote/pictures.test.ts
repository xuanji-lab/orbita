import { describe, test, beforeEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonPictures } from "../../shared/remote-pictures.ts";
import type { RemoteConfig, RemoteHostConfig } from "./config.ts";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { mineStepOf, PersonPictureStore } from "./pictures.ts";
import { syncRemote } from "./source.ts";
import type { SshExecutor } from "./ssh-exec.ts";
import { POSIX_ONLY, helperRequestOf, makeTestRig, nameOnRig, type TestRig } from "./test-rig.ts";

const ALEX = "a".repeat(32);
const SAM = "b".repeat(32);
const JORDAN = "c".repeat(32);

let rig: TestRig;
let dir = "";
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  rig = await makeTestRig();
  dir = await mkdtemp(join(tmpdir(), "orbita-pictures-"));
  const made = { rig, dir };
  cleanups.push(async () => {
    await made.rig.cleanup();
    await rm(made.dir, { recursive: true, force: true });
  });
});

after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

function png(seed: number, size = 80): Buffer {
  const bytes = Buffer.alloc(size, seed);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes;
}

function host(me: string | null, name = "gpubox"): RemoteHostConfig {
  return { id: "h1", name, ssh: "local", claudeConfigDir: null, claudePath: null, me: me === null ? null : { id: me, name: "Alex Lin" } };
}

function counting(exec: SshExecutor, log: string[]): SshExecutor {
  return async (request) => {
    const helper = helperRequestOf(request);
    if (helper !== null) log.push(helper.cmd);
    return exec(request);
  };
}

async function sync(store: PersonPictureStore, config: RemoteHostConfig, exec: SshExecutor = rig.exec): Promise<void> {
  const remote: RemoteConfig = { hosts: [config], links: [] };
  await syncRemote(exec, { config: remote, now: Date.now(), previous: null, pictures: store });
}

async function helper(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  return callHelper<unknown>(rig.exec, "local", await ensureHelper(rig.exec, "local"), { cmd, args });
}

async function theirs(id: string): Promise<string | null> {
  const got = (await helper("picture-get", { ids: [id] })) as { pictures: { data: string }[] };
  return got.pictures[0]?.data ?? null;
}

function bytesOf(pictures: PersonPictures, personId: string): Buffer | null {
  const found = pictures.people.find((p) => p.personId === personId);
  return found === undefined ? null : Buffer.from(found.bytes);
}

describe("我的图：跟着同步传到互联电脑", () => {
  test("换了图：本机存一份；同步时传上去；没变就不再传", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    const mine = png(1);
    const result = await store.setMine(mine);
    assert.equal(result.ok, true);
    assert.deepEqual(await readFile(join(dir, "remote-picture.bin")), mine);
    const log: string[] = [];
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.equal(await theirs(ALEX), mine.toString("base64"));
    assert.deepEqual(log, ["list", "picture-set"]);
    log.length = 0;
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list"]);
  });

  test("还没在这台上起名：不传；起名之后的第一次同步传上去", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, SAM, "Sam Lee");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(2));
    const log: string[] = [];
    await sync(store, host(null), counting(rig.exec, log));
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list", "list"]);
    await nameOnRig(rig, ALEX, "Alex Lin");
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(2).toString("base64"));
  });

  test("连不上的那一次不传，连上之后的同步补上", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(3));
    const offline: SshExecutor = async () => ({ code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Operation timed out", timedOut: false, spawnError: null });
    await sync(store, host(ALEX), offline);
    assert.equal(await theirs(ALEX), null);
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(3).toString("base64"));
  });

  test("去掉图：同步时互联电脑上也去掉；重启后本机记着没有图", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(4));
    await sync(store, host(ALEX));
    const cleared = await store.clearMine();
    assert.ok(cleared.ok && cleared.pictures.mine === null);
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), null);
    assert.equal((await new PersonPictureStore({ dir }).view()).mine, null);
  });

  test("重启后读回本机那一份；不合格的字节不收", async () => {
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(5));
    assert.deepEqual(Buffer.from((await new PersonPictureStore({ dir }).view()).mine ?? []), png(5));
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    assert.equal((await store.setMine(svg)).ok, false);
    assert.equal((await store.setMine(png(6, 48 * 1024 + 1))).ok, false);
  });

  test("换图后立刻要一次同步、推给窗口", async () => {
    let synced = 0;
    const pushed: PersonPictures[] = [];
    const store = new PersonPictureStore({ dir, requestSync: () => (synced += 1), onChange: (p) => pushed.push(p) });
    await store.setMine(png(7));
    await store.clearMine();
    assert.equal(synced, 2);
    assert.deepEqual(pushed.map((p) => p.mine === null), [false, true]);
  });

  test("助手明确拒了（不是连不上）：同一张图不再每次都试", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(8));
    const log: string[] = [];
    const refusing: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call?.cmd === "picture-set") {
        log.push("picture-set");
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "invalid", message: "no" } }), stderr: "", timedOut: false, spawnError: null };
      }
      return rig.exec(request);
    };
    await sync(store, host(ALEX), refusing);
    await sync(store, host(ALEX), refusing);
    assert.deepEqual(log, ["picture-set"]);
    await store.setMine(png(9));
    await sync(store, host(ALEX), refusing);
    assert.deepEqual(log, ["picture-set", "picture-set"]);
  });

  test("被拒的图换走又换回来：再试一次", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(21));
    let refuse = true;
    const sometimes: SshExecutor = async (request) => {
      if (refuse && helperRequestOf(request)?.cmd === "picture-set") {
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "busy", message: "no" } }), stderr: "", timedOut: false, spawnError: null };
      }
      return rig.exec(request);
    };
    await sync(store, host(ALEX), sometimes);
    refuse = false;
    await store.setMine(png(22));
    await store.setMine(png(21));
    await sync(store, host(ALEX), sometimes);
    assert.equal(await theirs(ALEX), png(21).toString("base64"));
  });

  test("传图那一下断了线（不是助手拒）：下一次同步照样传同一张", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(18));
    const dropping: SshExecutor = async (request) => {
      if (helperRequestOf(request)?.cmd === "picture-set") return { code: 255, stdout: "", stderr: "Connection reset by peer", timedOut: false, spawnError: null };
      return rig.exec(request);
    };
    await sync(store, host(ALEX), dropping);
    assert.equal(await theirs(ALEX), null);
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(18).toString("base64"));
  });
});

describe("同事的图：版本号变了才取，存在本机", () => {
  test("取到同事的图；没变不再取；换了再取；去掉了就不画", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await nameOnRig(rig, JORDAN, "jordan");
    await helper("picture-set", { identityId: SAM, data: png(10).toString("base64") });
    const store = new PersonPictureStore({ dir });
    const log: string[] = [];
    await sync(store, host(ALEX), counting(rig.exec, log));
    let view = await store.view();
    assert.deepEqual(bytesOf(view, SAM), png(10));
    assert.equal(view.people.find((p) => p.personId === JORDAN), undefined);
    assert.equal(view.people[0]?.host, "gpubox");
    assert.deepEqual(log, ["list", "picture-get"]);
    log.length = 0;
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list"]);
    await helper("picture-set", { identityId: SAM, data: png(11).toString("base64") });
    await sync(store, host(ALEX));
    assert.deepEqual(bytesOf(await store.view(), SAM), png(11));
    await helper("picture-remove", { identityId: SAM });
    await sync(store, host(ALEX));
    view = await store.view();
    assert.equal(bytesOf(view, SAM), null);
  });

  test("我自己在这台上的图不进同事那一份（画本机的 mine）", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(12).toString("base64") });
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX));
    assert.deepEqual((await store.view()).people, []);
  });

  test("连不上时照样画上次取到的；重启后从本机读回；移除的人不再画", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await helper("picture-set", { identityId: SAM, data: png(13).toString("base64") });
    await sync(new PersonPictureStore({ dir }), host(ALEX));
    const restarted = new PersonPictureStore({ dir });
    const offline: SshExecutor = async () => ({ code: 255, stdout: "", stderr: "timed out", timedOut: true, spawnError: null });
    await sync(restarted, host(ALEX), offline);
    assert.deepEqual(bytesOf(await restarted.view(), SAM), png(13));
    await helper("person-remove", { identityId: ALEX, personId: SAM });
    await sync(restarted, host(ALEX));
    assert.equal(bytesOf(await restarted.view(), SAM), null);
  });

  test("本机缓存文件里的字节不过检查（不是图、超上限）：读回时不画", async () => {
    const entry = (data: Buffer) => ({ mark: "0".repeat(16), data: data.toString("base64") });
    const cache = {
      version: 1,
      hosts: {
        h1: {
          name: "gpubox",
          people: {
            [SAM]: entry(Buffer.from("<svg onload='x'/>")),
            [JORDAN]: entry(png(19, 48 * 1024 + 1)),
            [ALEX]: entry(png(20)),
          },
        },
      },
    };
    await writeFile(join(dir, "remote-pictures.json"), JSON.stringify(cache));
    const view = await new PersonPictureStore({ dir }).view();
    assert.deepEqual(view.people.map((p) => p.personId), [ALEX]);
  });

  test("互联电脑改了显示名：图跟着新名字；移除这台互联电脑：它的图都不画", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await helper("picture-set", { identityId: SAM, data: png(14).toString("base64") });
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX));
    await sync(store, host(ALEX, "lab-gpu"));
    assert.deepEqual((await store.view()).people.map((p) => p.host), ["lab-gpu"]);
    await store.dropHost("h1");
    assert.deepEqual((await store.view()).people, []);
  });

  test("助手回来的字节不过检查（SVG、超上限、不是要的人）：不存", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await nameOnRig(rig, JORDAN, "jordan");
    await helper("picture-set", { identityId: SAM, data: png(15).toString("base64") });
    const hostile: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call?.cmd !== "picture-get") return rig.exec(request);
      const pictures = [
        { id: SAM, picture: "0".repeat(16), data: Buffer.from("<svg onload='x'/>").toString("base64") },
        { id: JORDAN, picture: "1".repeat(16), data: png(16).toString("base64") },
      ];
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { pictures } }), stderr: "", timedOut: false, spawnError: null };
    };
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX), hostile);
    assert.deepEqual((await store.view()).people, []);
    const big: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call?.cmd !== "picture-get") return rig.exec(request);
      const pictures = [{ id: SAM, picture: "0".repeat(16), data: png(17, 48 * 1024 + 1).toString("base64") }];
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { pictures } }), stderr: "", timedOut: false, spawnError: null };
    };
    await sync(new PersonPictureStore({ dir: join(dir, "b") }), host(ALEX), big);
    assert.deepEqual((await new PersonPictureStore({ dir: join(dir, "b") }).view()).people, []);
  });
});

describe("我的图：本机没有图时不去删互联电脑上的", () => {
  const there = (mark: string | null, at: number | null = null) => ({ mark, at });
  const picture = (mark: string, at: number | null = null) => ({ kind: "picture" as const, mark, at });
  const removed = (at: number | null = null) => ({ kind: "removed" as const, at });
  const A = "a".repeat(16);
  const B = "b".repeat(16);

  test("mineStepOf：从没有过图的拿那边的；只变了一边听变了的那边；都变了后设的算数", () => {
    assert.equal(mineStepOf({ kind: "empty" }, there(A), undefined), "adopt");
    assert.equal(mineStepOf({ kind: "empty" }, there(A), null), "adopt");
    assert.equal(mineStepOf({ kind: "empty" }, there(null), undefined), "agree");
    assert.equal(mineStepOf(picture(A), there(A), undefined), "agree");
    assert.equal(mineStepOf(removed(), there(null), A), "agree");
    assert.equal(mineStepOf(picture(B), there(A), A), "push");
    assert.equal(mineStepOf(removed(), there(A), A), "push");
    assert.equal(mineStepOf(picture(A), there(B), A), "adopt");
    assert.equal(mineStepOf(picture(A), there(null), A), "push");
    assert.equal(mineStepOf(picture(A, 100), there(null), A), "push");
    assert.equal(mineStepOf(picture(A), there(null, 200), A), "adopt");
    assert.equal(mineStepOf(picture(A, 100), there(null, 200), A), "adopt");
    assert.equal(mineStepOf(picture(A, 300), there(null, 200), A), "push");
    assert.equal(mineStepOf(picture(B, 300), there(null, 200), A), "push");
    assert.equal(mineStepOf(picture(B), there(null, 200), A), "push");
    assert.equal(mineStepOf(picture(B, 100), there(null, 200), undefined), "adopt");
    assert.equal(mineStepOf(picture(B), there(null, 200), undefined), "push");
    assert.equal(mineStepOf(picture(B, 100), there(null, 200), null), "push");
    assert.equal(mineStepOf(picture(B, 100), there(A, 200), A), "push");
    assert.equal(mineStepOf(removed(100), there(A, 200), A), "push");
    assert.equal(mineStepOf(removed(), there(A), null), "adopt");
    assert.equal(mineStepOf(picture(A, 100), there(B, 200), undefined), "adopt");
    assert.equal(mineStepOf(picture(A, 300), there(B, 200), undefined), "push");
    assert.equal(mineStepOf(picture(A), there(B, 200), undefined), "push");
    assert.equal(mineStepOf(picture(A, 100), there(B), undefined), "push");
    assert.equal(mineStepOf(picture(A, 100), there(B, 200), "c".repeat(16)), "adopt");
    assert.equal(mineStepOf(removed(100), there(B, 200), undefined), "adopt");
    assert.equal(mineStepOf(removed(300), there(B, 200), undefined), "push");
  });

  test("新装的一台（数据目录是空的）：不发 picture-remove，拿互联电脑上那张当自己的；重启后还在；之后就像在这台设的", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const first = new PersonPictureStore({ dir });
    await first.setMine(png(30));
    await sync(first, host(ALEX));
    const other = join(dir, "second-install");
    const pushed: PersonPictures[] = [];
    const fresh = new PersonPictureStore({ dir: other, onChange: (p) => pushed.push(p) });
    const log: string[] = [];
    await sync(fresh, host(ALEX), counting(rig.exec, log));
    assert.ok(!log.includes("picture-remove"), log.join(","));
    assert.equal(await theirs(ALEX), png(30).toString("base64"));
    assert.deepEqual(Buffer.from((await fresh.view()).mine ?? []), png(30));
    assert.deepEqual(Buffer.from(pushed.at(-1)?.mine ?? []), png(30));
    assert.deepEqual(await readFile(join(other, "remote-picture.bin")), png(30));
    const restarted = new PersonPictureStore({ dir: other });
    assert.deepEqual(Buffer.from((await restarted.view()).mine ?? []), png(30));
    log.length = 0;
    await sync(restarted, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list"]);
    await restarted.clearMine();
    await sync(restarted, host(ALEX));
    assert.equal(await theirs(ALEX), null);
  });

  test("老助手不给我的图的字节：不删、不拿，同一个版本号不每次都取", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(31).toString("base64") });
    const log: string[] = [];
    const old: SshExecutor = async (request) => {
      const call = helperRequestOf(request);
      if (call !== null) log.push(call.cmd);
      if (call?.cmd === "picture-get") return { code: 0, stdout: JSON.stringify({ ok: true, data: { pictures: [] } }), stderr: "", timedOut: false, spawnError: null };
      return rig.exec(request);
    };
    const fresh = new PersonPictureStore({ dir });
    await sync(fresh, host(ALEX), old);
    await sync(fresh, host(ALEX), old);
    assert.deepEqual(log, ["list", "picture-get", "list"]);
    assert.equal((await fresh.view()).mine, null);
    assert.equal(await theirs(ALEX), png(31).toString("base64"));
  });

  test("「去掉」时那台连不上：记成我去掉的，重启以后连上了照样去掉；再设一张图就不再是去掉", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(32));
    await sync(store, host(ALEX));
    await store.clearMine();
    const offline: SshExecutor = async () => ({ code: 255, stdout: "", stderr: "timed out", timedOut: true, spawnError: null });
    await sync(store, host(ALEX), offline);
    assert.equal(await theirs(ALEX), png(32).toString("base64"));
    const restarted = new PersonPictureStore({ dir });
    const log: string[] = [];
    await sync(restarted, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list", "picture-remove"]);
    assert.equal(await theirs(ALEX), null);
    await restarted.setMine(png(33));
    await sync(new PersonPictureStore({ dir }), host(ALEX));
    assert.equal(await theirs(ALEX), png(33).toString("base64"));
  });

  test("「去掉」后从没和那台对上过（数据目录换过）也照样去掉", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(34).toString("base64") });
    const store = new PersonPictureStore({ dir, now: () => Date.now() + 60_000 });
    await store.setMine(png(35));
    await store.clearMine();
    await sync(new PersonPictureStore({ dir }), host(ALEX));
    assert.equal(await theirs(ALEX), null);
  });

  test("同一个人两台各一张图：后设的那张留在互联电脑上；另一台换成它，原来那张留在 previous 文件里", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const a = new PersonPictureStore({ dir, now: () => 1_000_000 });
    const b = new PersonPictureStore({ dir: dirB, now: () => 2_000_000 });
    await a.setMine(png(36));
    await sync(a, host(ALEX));
    await b.setMine(png(37));
    await sync(b, host(ALEX));
    assert.equal(await theirs(ALEX), png(37).toString("base64"));
    await sync(a, host(ALEX));
    assert.deepEqual(Buffer.from((await a.view()).mine ?? []), png(37));
    assert.deepEqual(await readFile(join(dir, "remote-picture.previous.bin")), png(36));
    await sync(b, host(ALEX));
    await sync(a, host(ALEX));
    assert.equal(await theirs(ALEX), png(37).toString("base64"));
    assert.deepEqual(Buffer.from((await new PersonPictureStore({ dir }).view()).mine ?? []), png(37));
  });

  test("先设的那台后连上：不顶掉后设的那张，换成它；自己那张留在 previous 文件里", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const early = new PersonPictureStore({ dir: dirB, now: () => 1_000_000 });
    await early.setMine(png(38));
    const late = new PersonPictureStore({ dir, now: () => 2_000_000 });
    await late.setMine(png(39));
    await sync(late, host(ALEX));
    const log: string[] = [];
    await sync(early, host(ALEX), counting(rig.exec, log));
    assert.ok(!log.includes("picture-set"), log.join(","));
    assert.equal(await theirs(ALEX), png(39).toString("base64"));
    assert.deepEqual(Buffer.from((await early.view()).mine ?? []), png(39));
    assert.deepEqual(await readFile(join(dirB, "remote-picture.previous.bin")), png(38));
  });

  test("另一台按了「去掉」：这一台也去掉（原来那张留在 previous 文件里），之后不再把它传回去", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const a = new PersonPictureStore({ dir });
    await a.setMine(png(40));
    await sync(a, host(ALEX));
    const b = new PersonPictureStore({ dir: dirB });
    await sync(b, host(ALEX));
    await a.clearMine();
    await sync(a, host(ALEX));
    await sync(b, host(ALEX));
    assert.equal((await b.view()).mine, null);
    assert.deepEqual(await readFile(join(dirB, "remote-picture.previous.bin")), png(40));
    await sync(new PersonPictureStore({ dir: dirB }), host(ALEX));
    assert.equal(await theirs(ALEX), null);
  });

  test("老客户端去掉的（那边没有「去掉」的记录）：不跟着去掉，本机那张传回去，本机文件不动", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(60));
    await sync(store, host(ALEX));
    await helper("picture-remove", { identityId: ALEX });
    const log: string[] = [];
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.ok(log.includes("picture-set"), log.join(","));
    assert.equal(await theirs(ALEX), png(60).toString("base64"));
    assert.deepEqual(await readFile(join(dir, "remote-picture.bin")), png(60));
    await assert.rejects(readFile(join(dir, "remote-picture.previous.bin")));
  });

  test("另一台新的按了「去掉」，却早于我后来又设的那张：传我的", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    let clock = 1_000_000;
    const store = new PersonPictureStore({ dir, now: () => clock });
    await store.setMine(png(61));
    await sync(store, host(ALEX));
    await helper("picture-remove", { identityId: ALEX, at: 2_000_000 });
    clock = 3_000_000;
    await store.setMine(png(62));
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(62).toString("base64"));
    assert.deepEqual(Buffer.from((await store.view()).mine ?? []), png(62));
  });

  test("老助手记不下「去掉」：另一台按了也不跟着去掉", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const oldHelper: SshExecutor = async (request) => {
      const result = await rig.exec(request);
      if (helperRequestOf(request)?.cmd !== "list") return result;
      const parsed = JSON.parse(result.stdout) as { data?: { people?: Record<string, unknown>[] } };
      for (const person of parsed.data?.people ?? []) delete person["pictureRemovedAt"];
      return { ...result, stdout: JSON.stringify(parsed) };
    };
    const a = new PersonPictureStore({ dir });
    await a.setMine(png(63));
    await sync(a, host(ALEX), oldHelper);
    const b = new PersonPictureStore({ dir: join(dir, "install-b"), now: () => Date.now() + 60_000 });
    await sync(b, host(ALEX), oldHelper);
    await b.clearMine();
    await sync(b, host(ALEX), oldHelper);
    assert.equal(await theirs(ALEX), null);
    await sync(a, host(ALEX), oldHelper);
    assert.deepEqual(Buffer.from((await a.view()).mine ?? []), png(63));
    assert.equal(await theirs(ALEX), png(63).toString("base64"));
  });

  test("助手记下「去掉」的时间；再设一张图就不算去掉了；老客户端去掉不留记录", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const removedAt = async (): Promise<number | undefined> => {
      const listed = (await helper("list", { identityId: ALEX })) as { people: { id: string; pictureRemovedAt?: number }[] };
      return listed.people.find((p) => p.id === ALEX)?.pictureRemovedAt;
    };
    await helper("picture-remove", { identityId: ALEX, at: 1_500_000_000_000 });
    assert.equal(await removedAt(), 1_500_000_000_000);
    await helper("picture-set", { identityId: ALEX, data: png(64).toString("base64") });
    assert.equal(await removedAt(), undefined);
    await helper("picture-remove", { identityId: ALEX, at: 1_600_000_000_000 });
    await helper("picture-remove", { identityId: ALEX });
    assert.equal(await removedAt(), undefined);
  });

  test("取回来的字节和名册上的版本号对不上：不拿", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(65).toString("base64") });
    const swapped: SshExecutor = async (request) => {
      if (helperRequestOf(request)?.cmd === "picture-get") {
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { pictures: [{ id: ALEX, data: png(66).toString("base64") }] } }), stderr: "", timedOut: false, spawnError: null };
      }
      return rig.exec(request);
    };
    const fresh = new PersonPictureStore({ dir });
    await sync(fresh, host(ALEX), swapped);
    assert.equal((await fresh.view()).mine, null);
    await assert.rejects(readFile(join(dir, "remote-picture.bin")));
  });

  test("上次和每台对上的那一份重启后还记着：重启后那边换了（时间还更早），照样拿那边的", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(67));
    await sync(store, host(ALEX));
    await helper("picture-set", { identityId: ALEX, data: png(68).toString("base64"), at: 1_000 });
    const restarted = new PersonPictureStore({ dir });
    await sync(restarted, host(ALEX));
    assert.deepEqual(Buffer.from((await restarted.view()).mine ?? []), png(68));
  });

  test("助手记下设图的时间（pictureAt），不晚于它自己的钟", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(41).toString("base64"), at: 1_500_000_000_000 });
    const listed = (await helper("list", { identityId: ALEX })) as { people: { id: string; pictureAt?: number }[] };
    assert.equal(listed.people.find((p) => p.id === ALEX)?.pictureAt, 1_500_000_000_000);
    await helper("picture-set", { identityId: ALEX, data: png(42).toString("base64"), at: Date.now() + 10 * 86_400_000 });
    const later = (await helper("list", { identityId: ALEX })) as { people: { id: string; pictureAt?: number }[] };
    assert.ok((later.people.find((p) => p.id === ALEX)?.pictureAt ?? Infinity) <= Date.now() + 1000);
  });
});

describe("picture-remove 只在按了「去掉」之后发", { skip: POSIX_ONLY }, () => {
  test("空目录、记录在图不在、文件读不出、文件不是图、另一台没设过图、重启：都不发；按了「去掉」才发一次", async (t) => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const warned: string[] = [];
    t.mock.method(console, "warn", (line: unknown) => void warned.push(String(line)));
    const log: string[] = [];
    const watched = counting(rig.exec, log);
    const original = new PersonPictureStore({ dir });
    await original.setMine(png(50));
    await sync(original, host(ALEX), watched);

    await sync(new PersonPictureStore({ dir: join(dir, "empty") }), host(ALEX), watched);

    const lost = join(dir, "lost");
    await mkdir(lost);
    await writeFile(join(lost, "remote-picture-state.json"), JSON.stringify({ version: 1, mine: { mark: "d".repeat(16), at: 1 }, removed: null, synced: { h1: "d".repeat(16) } }));
    const restored = new PersonPictureStore({ dir: lost });
    await sync(restored, host(ALEX), watched);
    assert.ok(warned.some((line) => line.includes("却不在了")), warned.join("\n"));
    assert.deepEqual(await readFile(join(lost, "remote-picture.bin")), png(50));

    const locked = join(dir, "locked");
    await mkdir(join(locked, "remote-picture.bin"), { recursive: true });
    await sync(new PersonPictureStore({ dir: locked }), host(ALEX), watched);
    assert.ok(warned.some((line) => line.includes("读不出")), warned.join("\n"));

    const broken = join(dir, "broken");
    await mkdir(broken);
    await writeFile(join(broken, "remote-picture.bin"), "not a picture");
    await sync(new PersonPictureStore({ dir: broken }), host(ALEX), watched);
    assert.equal(await readFile(join(broken, "remote-picture.bin"), "utf8"), "not a picture");

    await sync(new PersonPictureStore({ dir }), host(ALEX), watched);
    assert.ok(!log.includes("picture-remove"), log.join(","));
    assert.equal(await theirs(ALEX), png(50).toString("base64"));

    await original.clearMine();
    await sync(original, host(ALEX), watched);
    assert.equal(log.filter((cmd) => cmd === "picture-remove").length, 1);
    assert.ok(warned.some((line) => line.includes("去掉我在那台上的图")), warned.join("\n"));
    assert.equal(await theirs(ALEX), null);
  });

  test("读不出的那份不被互联电脑上的盖掉，这一次运行也不传", async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await helper("picture-set", { identityId: ALEX, data: png(51).toString("base64") });
    await writeFile(join(dir, "remote-picture.bin"), "half a picture");
    const log: string[] = [];
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX), counting(rig.exec, log));
    assert.deepEqual(log, ["list"]);
    assert.equal(await readFile(join(dir, "remote-picture.bin"), "utf8"), "half a picture");
    await store.setMine(png(52));
    await sync(store, host(ALEX));
    assert.equal(await theirs(ALEX), png(52).toString("base64"));
  });
});

describe("同步的半路关了互联：图的这一步一样都不落盘，开回来下一轮照常", () => {
  /** list 的回话一到就把开关拨下去：之后图这一步拿到的都是关之前问到的 */
  function offAfterList(exec: SshExecutor, on: { value: boolean }): SshExecutor {
    return async (request) => {
      const result = await exec(request);
      if (helperRequestOf(request)?.cmd === "list") on.value = false;
      return result;
    };
  }

  async function syncLive(store: PersonPictureStore, config: RemoteHostConfig, exec: SshExecutor, on: { value: boolean }): Promise<void> {
    await syncRemote(exec, { config: { hosts: [config], links: [] }, now: Date.now(), previous: null, pictures: store, live: () => on.value });
  }

  const exists = (path: string): Promise<boolean> => readFile(path).then(() => true, () => false);

  test("同事的图：list 回来就关了 → 缓存文件与记录都不写、也不去取；开回来下一轮取到、写下", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await helper("picture-set", { identityId: SAM, data: png(10).toString("base64") });
    const store = new PersonPictureStore({ dir });
    const on = { value: true };
    const log: string[] = [];
    await syncLive(store, host(ALEX), offAfterList(counting(rig.exec, log), on), on);
    assert.deepEqual(log, ["list"], "关了以后不再为图去问");
    assert.equal(await exists(join(dir, "remote-pictures.json")), false);
    assert.equal(await exists(join(dir, "remote-picture-state.json")), false);
    assert.equal(bytesOf(await store.view(), SAM), null);
    on.value = true;
    await syncLive(store, host(ALEX), rig.exec, on);
    assert.deepEqual(bytesOf(await store.view(), SAM), png(10));
    assert.equal(await exists(join(dir, "remote-pictures.json")), true);
  });

  test("取同事的图的那一下关了（picture-get 回来时已经关了）：取回来的不落盘、不进内存；开回来再取", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await helper("picture-set", { identityId: SAM, data: png(12).toString("base64") });
    const store = new PersonPictureStore({ dir });
    const on = { value: true };
    const offOnGet: SshExecutor = async (request) => {
      const result = await rig.exec(request);
      if (helperRequestOf(request)?.cmd === "picture-get") on.value = false;
      return result;
    };
    await syncLive(store, host(ALEX), offOnGet, on);
    assert.equal(await exists(join(dir, "remote-pictures.json")), false);
    assert.equal(bytesOf(await store.view(), SAM), null);
    on.value = true;
    await syncLive(store, host(ALEX), rig.exec, on);
    assert.deepEqual(bytesOf(await store.view(), SAM), png(12));
  });

  test("已经有同事的图、取新图的那一下关了：内存里的那份也不动（换了的不换、去掉的不去掉）；开回来再换", { skip: POSIX_ONLY }, async () => {
    const JO = "c".repeat(32);
    await nameOnRig(rig, ALEX, "Alex Lin");
    await nameOnRig(rig, SAM, "Sam Lee");
    await nameOnRig(rig, JO, "Jo Park");
    await helper("picture-set", { identityId: SAM, data: png(12).toString("base64") });
    await helper("picture-set", { identityId: JO, data: png(14).toString("base64") });
    const store = new PersonPictureStore({ dir });
    await sync(store, host(ALEX));
    assert.deepEqual(bytesOf(await store.view(), SAM), png(12));
    const cacheBefore = await readFile(join(dir, "remote-pictures.json"), "utf8");
    await helper("picture-set", { identityId: SAM, data: png(13).toString("base64") });
    await helper("picture-remove", { identityId: JO });
    const on = { value: true };
    const offOnGet: SshExecutor = async (request) => {
      const result = await rig.exec(request);
      if (helperRequestOf(request)?.cmd === "picture-get") on.value = false;
      return result;
    };
    await syncLive(store, host(ALEX), offOnGet, on);
    assert.deepEqual(bytesOf(await store.view(), SAM), png(12), "换了的那张不换");
    assert.deepEqual(bytesOf(await store.view(), JO), png(14), "去掉的那张不去掉");
    assert.equal(await readFile(join(dir, "remote-pictures.json"), "utf8"), cacheBefore);
    on.value = true;
    await syncLive(store, host(ALEX), rig.exec, on);
    assert.deepEqual(bytesOf(await store.view(), SAM), png(13));
    assert.equal(bytesOf(await store.view(), JO), null);
  });

  test("另一台按了「去掉」、这一台 list 回来就关了：本机的图不删、不留 previous、记录不改；开回来下一轮才跟着去掉", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const a = new PersonPictureStore({ dir });
    await a.setMine(png(40));
    await sync(a, host(ALEX));
    const b = new PersonPictureStore({ dir: dirB });
    await sync(b, host(ALEX));
    assert.deepEqual(await readFile(join(dirB, "remote-picture.bin")), png(40));
    const stateBefore = await readFile(join(dirB, "remote-picture-state.json"), "utf8");
    await a.clearMine();
    await sync(a, host(ALEX));
    const on = { value: true };
    await syncLive(b, host(ALEX), offAfterList(rig.exec, on), on);
    assert.deepEqual(await readFile(join(dirB, "remote-picture.bin")), png(40), "关了：本机的图没被删");
    assert.equal(await exists(join(dirB, "remote-picture.previous.bin")), false);
    assert.equal(await readFile(join(dirB, "remote-picture-state.json"), "utf8"), stateBefore);
    assert.deepEqual(Buffer.from((await b.view()).mine ?? []), png(40));
    on.value = true;
    await syncLive(b, host(ALEX), rig.exec, on);
    assert.equal((await b.view()).mine, null, "开回来：照常跟着去掉");
  });

  /** 这条命令的回话一到就把开关拨下去 */
  function offAfter(cmd: string, on: { value: boolean }): SshExecutor {
    return async (request) => {
      const result = await rig.exec(request);
      if (helperRequestOf(request)?.cmd === cmd) on.value = false;
      return result;
    };
  }

  test("拿另一台后设的那张当自己的、picture-get 回来时已经关了：本机的图不换、不留 previous、记录不改", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const a = new PersonPictureStore({ dir });
    await a.setMine(png(40));
    await sync(a, host(ALEX));
    const b = new PersonPictureStore({ dir: dirB });
    await sync(b, host(ALEX));
    const stateBefore = await readFile(join(dirB, "remote-picture-state.json"), "utf8");
    await a.setMine(png(41));
    await sync(a, host(ALEX));
    const on = { value: true };
    await syncLive(b, host(ALEX), offAfter("picture-get", on), on);
    assert.deepEqual(await readFile(join(dirB, "remote-picture.bin")), png(40));
    assert.equal(await exists(join(dirB, "remote-picture.previous.bin")), false);
    assert.equal(await readFile(join(dirB, "remote-picture-state.json"), "utf8"), stateBefore);
    on.value = true;
    await syncLive(b, host(ALEX), rig.exec, on);
    assert.deepEqual(Buffer.from((await b.view()).mine ?? []), png(41));
  });

  test("拿另一台后设的那张当自己的：原来那张留了底、换本机的图之前关了——本机的图与记录不换，不推、不叫同步；开回来下一轮照换", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const a = new PersonPictureStore({ dir });
    await a.setMine(png(40));
    await sync(a, host(ALEX));
    let pushed = 0;
    let syncs = 0;
    const b = new PersonPictureStore({ dir: dirB, onChange: () => void (pushed += 1), requestSync: () => void (syncs += 1) });
    await sync(b, host(ALEX));
    const stateBefore = await readFile(join(dirB, "remote-picture-state.json"), "utf8");
    await a.setMine(png(41));
    await sync(a, host(ALEX));
    const on = { value: true };
    const previous = join(dirB, "remote-picture.previous.bin");
    const realRename = fsp.rename;
    mock.method(fsp, "rename", async (...args: Parameters<typeof realRename>) => {
      await realRename(...args);
      if (args[1] === previous) on.value = false;
    });
    syncBuiltinESMExports();
    const before = { pushed, syncs };
    try {
      await syncLive(b, host(ALEX), rig.exec, on);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(on.value, false, "留底那一笔写了、随后关掉");
    assert.deepEqual(await readFile(join(dirB, "remote-picture.bin")), png(40), "本机的图没换");
    assert.equal(await readFile(join(dirB, "remote-picture-state.json"), "utf8"), stateBefore, "记录没改");
    assert.deepEqual({ pushed, syncs }, before, "不推、不叫同步");
    on.value = true;
    await syncLive(b, host(ALEX), rig.exec, on);
    assert.deepEqual(Buffer.from((await b.view()).mine ?? []), png(41));
  });

  test("拿另一台后设的那张当自己的：图与记录都写下了、推之前关了——不推、不叫同步（换下的图和记录是一对，不拆开）", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const dirB = join(dir, "install-b");
    const a = new PersonPictureStore({ dir });
    await a.setMine(png(40));
    await sync(a, host(ALEX));
    let pushed = 0;
    let syncs = 0;
    const b = new PersonPictureStore({ dir: dirB, onChange: () => void (pushed += 1), requestSync: () => void (syncs += 1) });
    await sync(b, host(ALEX));
    await a.setMine(png(41));
    await sync(a, host(ALEX));
    const on = { value: true };
    const state = join(dirB, "remote-picture-state.json");
    const realRename = fsp.rename;
    mock.method(fsp, "rename", async (...args: Parameters<typeof realRename>) => {
      await realRename(...args);
      if (args[1] === state) on.value = false;
    });
    syncBuiltinESMExports();
    const before = { pushed, syncs };
    try {
      await syncLive(b, host(ALEX), rig.exec, on);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(on.value, false);
    assert.deepEqual(await readFile(join(dirB, "remote-picture.bin")), png(41));
    assert.deepEqual({ pushed, syncs }, before, "不推、不叫同步");
  });

  test("把我的图传上去、picture-set 回来时已经关了：「和那台对上了」不记，开回来再对一次", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    const store = new PersonPictureStore({ dir });
    await store.setMine(png(50));
    const stateBefore = await readFile(join(dir, "remote-picture-state.json"), "utf8");
    const on = { value: true };
    await syncLive(store, host(ALEX), offAfter("picture-set", on), on);
    assert.equal(await readFile(join(dir, "remote-picture-state.json"), "utf8"), stateBefore, "记录一笔都没写");
    on.value = true;
    const log: string[] = [];
    await syncLive(store, host(ALEX), counting(rig.exec, log), on);
    assert.ok(log.includes("picture-set") || (await readFile(join(dir, "remote-picture-state.json"), "utf8")) !== stateBefore, "开回来照常对上");
  });

  test("一开始就关着：图这一步不读、不问、不写", { skip: POSIX_ONLY }, async () => {
    await nameOnRig(rig, ALEX, "Alex Lin");
    await writeFile(join(dir, "remote-pictures.json"), "{}");
    const store = new PersonPictureStore({ dir });
    let asked = 0;
    await store.syncHost(rig.exec, host(ALEX), "/nowhere", [{ id: SAM, picture: "x" }], () => {
      asked += 1;
      return false;
    });
    assert.equal(asked, 1);
    assert.equal(await readFile(join(dir, "remote-pictures.json"), "utf8"), "{}");
    assert.equal(await exists(join(dir, "remote-picture-state.json")), false);
  });
});
