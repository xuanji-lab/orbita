import { beforeEach, afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RETRY_DELAYS_MS, writeTextAtomic } from "./atomic-write.ts";
import { NO_PERMISSION_BITS } from "../shared/test-env.test-util.ts";
import { loadRemoteConfig, mutateRemoteConfig, saveRemoteConfig } from "./remote/config.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-atomic-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("writeTextAtomic", () => {
  test("正常路径：内容完整落盘，不留临时文件", async () => {
    const file = join(dir, "a.json");
    await writeTextAtomic(file, "hello\n");
    assert.equal(await readFile(file, "utf8"), "hello\n");
    assert.deepEqual(await readdir(dir), ["a.json"]);
  });

  test("并发写同一目标：落的是某一次的完整内容，无半截、无残留临时文件", async () => {
    // 随机后缀存在的理由就是这个场景——五个并发写不能互相踩掉对方的临时文件
    const file = join(dir, "a.json");
    const texts = ["一".repeat(10), "二".repeat(100), "三".repeat(1000), "四".repeat(50), "五".repeat(500)];
    await Promise.all(texts.map((text) => writeTextAtomic(file, text)));
    const final = await readFile(file, "utf8");
    assert.ok(texts.includes(final));
    assert.deepEqual(await readdir(dir), ["a.json"]);
  });

  test("非瞬时错误不无限重试：目标是目录时照原样抛（Windows 上走满三次退避后抛）", async () => {
    const asFile = join(dir, "occupied");
    await mkdir(asFile);
    await assert.rejects(writeTextAtomic(asFile, "x"));
    assert.deepEqual(await readdir(dir), ["occupied"]);
  });

  /** 换上去那一步被拒 times 次（注入：Linux、macOS、Windows 上同一个意思） */
  function refuseRename(target: string, times: number, code: string): { count: () => number } {
    const real = fsp.rename;
    let refused = 0;
    mock.method(fsp, "rename", async (from: string, to: string) => {
      if (to === target && refused < times) {
        refused += 1;
        throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      }
      return real(from, to);
    });
    syncBuiltinESMExports();
    return { count: () => refused };
  }
  const restore = (): void => {
    mock.restoreAll();
    syncBuiltinESMExports();
  };

  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    test(`换上去被拒（${code}）：重试的次数以内放开就写上；一直被拒则原件不动、不留临时文件、照原样抛`, async () => {
      const file = join(dir, "remote.json");
      await writeTextAtomic(file, "old\n");
      try {
        const passing = refuseRename(file, RETRY_DELAYS_MS.length, code);
        await writeTextAtomic(file, "new\n", { mode: 0o600, durable: true });
        assert.equal(passing.count(), RETRY_DELAYS_MS.length);
        assert.equal(await readFile(file, "utf8"), "new\n");
        restore();
        const stuck = refuseRename(file, Number.POSITIVE_INFINITY, code);
        await assert.rejects(writeTextAtomic(file, "newer\n", { mode: 0o600, durable: true }), (error: unknown) => (error as { code?: string }).code === code);
        assert.equal(stuck.count(), RETRY_DELAYS_MS.length + 1, "bounded");
        assert.equal(await readFile(file, "utf8"), "new\n", "the original is intact");
        assert.deepEqual(await readdir(dir), ["remote.json"], "no temp file left");
      } finally {
        restore();
      }
    });
  }

  test("给了权限位：落下的文件就是那个权限", { skip: NO_PERMISSION_BITS }, async () => {
    const file = join(dir, "secret");
    await writeTextAtomic(file, "k", { mode: 0o600, durable: true });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  });

  test("给了权限位、进程的 umask 更严（077）：落下的仍是给的那个（0644），不是被 umask 削过的", { skip: NO_PERMISSION_BITS }, async () => {
    const file = join(dir, "shared");
    const before = process.umask(0o077);
    try {
      await writeTextAtomic(file, "k", { mode: 0o644 });
    } finally {
      process.umask(before);
    }
    assert.equal((await stat(file)).mode & 0o777, 0o644);
  });

  /** 退避的等待不真等：记下要等多久，立刻接着走 */
  function instantWaits(): number[] {
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      return real(run, 0);
    }) as typeof setTimeout);
    return waits;
  }

  test("换上去被拒 3 次、第 4 次放开：新内容落下（次数不从退避表里取）", async () => {
    const file = join(dir, "a.json");
    await writeTextAtomic(file, "old\n");
    try {
      instantWaits();
      const refused = refuseRename(file, 3, "EPERM");
      await writeTextAtomic(file, "new\n");
      assert.equal(refused.count(), 3);
      assert.equal(await readFile(file, "utf8"), "new\n");
    } finally {
      restore();
    }
  });

  test("一直被拒：放弃之前一共等了至少 1 秒（一直有人读着的那种锁要约一秒才放开）", async () => {
    const file = join(dir, "a.json");
    await writeTextAtomic(file, "old\n");
    try {
      const waits = instantWaits();
      refuseRename(file, Number.POSITIVE_INFINITY, "EPERM");
      await assert.rejects(writeTextAtomic(file, "new\n"));
      const total = waits.reduce((sum, ms) => sum + ms, 0);
      assert.ok(total >= 1000, `waited ${String(total)} ms in all (${JSON.stringify(waits)})`);
      assert.equal(await readFile(file, "utf8"), "old\n");
    } finally {
      restore();
    }
  });

  test("remote.json 经 saveRemoteConfig 写：换上去被拒 3 次、第 4 次放开，写上了（走的是这处重试，不是直接 rename）", async () => {
    const file = join(dir, "remote.json");
    const config = { hosts: [{ id: "h-1", name: "gpubox", ssh: "dev@example.com", claudeConfigDir: null, claudePath: null, me: null }], links: [] };
    await saveRemoteConfig(file, { hosts: [], links: [] });
    try {
      instantWaits();
      const refused = refuseRename(file, 3, "EPERM");
      await saveRemoteConfig(file, config);
      assert.equal(refused.count(), 3);
      assert.deepEqual((await loadRemoteConfig(file, () => undefined))?.hosts.map((host) => host.name), ["gpubox"]);
    } finally {
      restore();
    }
  });

  /** 记下临时文件的 fsync 与换上去的先后（真的照做，只多记一笔） */
  function recordSyncAndRename(target: string): string[] {
    const events: string[] = [];
    const realOpen = fsp.open;
    const realRename = fsp.rename;
    mock.method(fsp, "open", (async (...args: Parameters<typeof fsp.open>) => {
      const handle = await realOpen(...args);
      const realSync = handle.sync.bind(handle);
      const name = String(args[0]);
      handle.sync = async () => {
        events.push(`sync ${name === target ? "target" : name.startsWith(`${target}.`) && name.endsWith(".tmp") ? "temp" : name}`);
        return realSync();
      };
      return handle;
    }) as typeof fsp.open);
    mock.method(fsp, "rename", async (from: string, to: string) => {
      await realRename(from, to);
      if (to === target) events.push("rename onto target");
    });
    syncBuiltinESMExports();
    return events;
  }

  test("durable：临时文件先落到盘上（fsync）再换上去；不要 durable 的不 fsync", async () => {
    const file = join(dir, "a.json");
    try {
      const events = recordSyncAndRename(file);
      await writeTextAtomic(file, "durable\n", { durable: true });
      assert.deepEqual(events, ["sync temp", "rename onto target"]);
      events.length = 0;
      await writeTextAtomic(file, "plain\n");
      assert.deepEqual(events, ["rename onto target"]);
    } finally {
      restore();
    }
  });

  test("remote.json 的每一笔写（saveRemoteConfig、mutateRemoteConfig）都先 fsync 再换上去", async () => {
    const file = join(dir, "remote.json");
    try {
      const events = recordSyncAndRename(file);
      await saveRemoteConfig(file, { hosts: [], links: [] });
      await mutateRemoteConfig(file, (config) => ({ ...config, hosts: [{ id: "h-1", name: "gpubox", ssh: "dev@example.com", claudeConfigDir: null, claudePath: null, me: null }] }));
      assert.deepEqual(events, ["sync temp", "rename onto target", "sync temp", "rename onto target"]);
    } finally {
      restore();
    }
  });

  test("remote.json 写完是 0600：新建的、原来被改成 0644 的，saveRemoteConfig 与 mutateRemoteConfig 写完都是", { skip: NO_PERMISSION_BITS }, async () => {
    const file = join(dir, "remote.json");
    const host = { id: "h-1", name: "gpubox", ssh: "dev@example.com", claudeConfigDir: null, claudePath: null, me: null };
    await saveRemoteConfig(file, { hosts: [], links: [] });
    assert.equal((await stat(file)).mode & 0o777, 0o600, "created");
    await fsp.chmod(file, 0o644);
    await mutateRemoteConfig(file, (config) => ({ ...config, hosts: [host] }));
    assert.equal((await stat(file)).mode & 0o777, 0o600, "after mutateRemoteConfig over a 0644 file");
    await fsp.chmod(file, 0o644);
    await saveRemoteConfig(file, { hosts: [host], links: [] });
    assert.equal((await stat(file)).mode & 0o777, 0o600, "after saveRemoteConfig over a 0644 file");
  });
});
