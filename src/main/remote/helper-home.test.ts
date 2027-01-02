import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { addRemoteWorkspace, listRemoteDirs } from "./workspaces.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId, type TestRig } from "./test-rig.ts";
import { syncRemote } from "./source.ts";
import type { RemoteConfig } from "./config.ts";

const ME_ID = testPersonId("a");

/**
 * 家目录里本来就有的、不是测试建的文件夹：先在这个家目录下跑一次 python3 再看。macOS 上 Apple 的 python3 一跑就在家目录里建
 * Library（缓存），之后列家目录时它照实在里面
 */
async function pythonLeftovers(rig: TestRig): Promise<string[]> {
  const warm = await rig.exec({ target: "local", command: "python3 -c pass", timeoutMs: 30_000 });
  assert.equal(warm.code, 0, warm.stderr);
  const home = (await rig.exec({ target: "local", command: 'cd "$HOME" && pwd -P', timeoutMs: 30_000 })).stdout.trim();
  return (await readdir(home, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
}

function refused(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof HelperCallError && error.code === code;
}

describe("选工作区的文件夹只在这个账号的家目录里（按真实路径）", { skip: POSIX_ONLY }, () => {
  test("dirs（purpose workspace）：不带路径列家目录并带回 home；家目录外面、家里指到外面的软链都被拒；家里指回家里的软链照列", async () => {
    const rig = await makeTestRig();
    try {
      const leftovers = await pythonLeftovers(rig);
      const outside = join(rig.root, "outside");
      await mkdir(join(outside, "secret"), { recursive: true });
      await mkdir(join(rig.home, "proj", "inner"), { recursive: true });
      await symlink(outside, join(rig.home, "escape"));
      await symlink(join(rig.home, "proj"), join(rig.home, "alias"));

      const top = await listRemoteDirs(rig.exec, "local", null, "workspace");
      assert.equal(top.home, rig.home);
      assert.equal(top.path, rig.home);
      assert.deepEqual([...top.dirs].sort(), [...new Set([...leftovers, "proj"])].sort());

      await assert.rejects(listRemoteDirs(rig.exec, "local", outside, "workspace"), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", rig.root, "workspace"), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", join(rig.home, "escape"), "workspace"), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", join(rig.home, "proj", "..", ".."), "workspace"), refused("outside-home"));

      const alias = await listRemoteDirs(rig.exec, "local", join(rig.home, "alias"), "workspace");
      assert.deepEqual(alias.dirs, ["inner"]);
    } finally {
      await rig.cleanup();
    }
  });

  test("名字只是以家目录开头的兄弟目录（<home>2/x）算外面：列不了、登记不了", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      const sibling = join(`${rig.home}2`, "x");
      await mkdir(sibling, { recursive: true });
      await assert.rejects(listRemoteDirs(rig.exec, "local", sibling, "workspace"), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", `${rig.home}2`, "workspace"), refused("outside-home"));
      await assert.rejects(addRemoteWorkspace(rig.exec, "local", { dir: sibling, name: "x", identityId: ME_ID }), refused("outside-home"));
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(sibling, "new"), name: "new", identityId: ME_ID, create: true }),
        refused("outside-home"),
      );
      assert.deepEqual(await readdir(sibling), []);
    } finally {
      await rig.cleanup();
    }
  });

  test("家目录本身是一条软链（服务器上常见）：里面的照样能列、能登记、能新建", async () => {
    const base = await mkdtemp(join(tmpdir(), "orbita-linked-home-"));
    const realHome = join(base, "real-home");
    const linkHome = join(base, "home-link");
    await mkdir(join(realHome, "proj"), { recursive: true });
    await symlink(realHome, linkHome);
    const rig = await makeTestRig({ HOME: linkHome });
    try {
      const leftovers = await pythonLeftovers(rig);
      await nameOnRig(rig, ME_ID, "Alex");
      const top = await listRemoteDirs(rig.exec, "local", null, "workspace");
      assert.deepEqual([...top.dirs].sort(), [...new Set([...leftovers, "proj"])].sort());
      const inner = await listRemoteDirs(rig.exec, "local", join(linkHome, "proj"), "workspace");
      assert.deepEqual(inner.dirs, []);
      const real = await listRemoteDirs(rig.exec, "local", join(realHome, "proj"), "workspace");
      assert.deepEqual(real.dirs, []);
      const added = await addRemoteWorkspace(rig.exec, "local", { dir: join(linkHome, "proj"), name: "proj", identityId: ME_ID });
      assert.equal(added.dir, join(await realpath(realHome), "proj"));
      const created = await addRemoteWorkspace(rig.exec, "local", { dir: join(linkHome, "新实验"), name: "新实验", identityId: ME_ID, create: true });
      assert.equal(created.dir, join(await realpath(realHome), "新实验"));
    } finally {
      await rig.cleanup();
      await rm(base, { recursive: true, force: true });
    }
  });

  test("拒绝是一句人话：说的是「不在家目录里」，不带系统错误码", async () => {
    const rig = await makeTestRig();
    try {
      await mkdir(join(rig.root, "outside"), { recursive: true });
      await assert.rejects(listRemoteDirs(rig.exec, "local", join(rig.root, "outside"), "workspace"), (error: unknown) => {
        assert.ok(error instanceof HelperCallError);
        assert.match(error.message, /outside the home folder/);
        return true;
      });
    } finally {
      await rig.cleanup();
    }
  });

  test("workspace-add：家目录外面、家里指到外面的软链都登记不了；名单里什么都没多", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      const outside = join(rig.root, "outside");
      await mkdir(outside, { recursive: true });
      await symlink(outside, join(rig.home, "escape"));
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: outside, name: "外面", identityId: ME_ID }),
        refused("outside-home"),
      );
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "escape"), name: "软链", identityId: ME_ID }),
        refused("outside-home"),
      );
      const registry = await readFile(join(rig.home, ".orbita-shared", "workspaces.json"), "utf8").catch(() => "{\"workspaces\":[]}");
      assert.equal((JSON.parse(registry) as { workspaces: unknown[] }).workspaces.length, 0);
    } finally {
      await rig.cleanup();
    }
  });

  test("早就登记在家目录外面的共享工作区照旧列出来、照旧同步", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      const outside = join(rig.root, "outside");
      await mkdir(outside, { recursive: true });
      const realOutside = await realpath(outside);
      const registryPath = join(rig.home, ".orbita-shared", "workspaces.json");
      const registry = JSON.parse(await readFile(registryPath, "utf8").catch(() => "{}")) as Record<string, unknown>;
      registry.workspaces = [{ id: "ws-old000000001", dir: realOutside, name: "早先的", createdBy: ME_ID, createdAt: 1 }];
      await mkdir(join(rig.home, ".orbita-shared"), { recursive: true });
      await writeFile(registryPath, JSON.stringify(registry), { mode: 0o600 });

      const config: RemoteConfig = {
        hosts: [{ id: "local", name: "本地扮演的服务器", ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: ME_ID, name: "Alex" } }],
        links: [],
      };
      const snapshot = await syncRemote(rig.exec, { config, now: Date.now(), previous: null });
      assert.deepEqual(
        snapshot.workspaces.map((w) => [w.name, w.dir, w.connection.status]),
        [["早先的", realOutside, "online"]],
      );
    } finally {
      await rig.cleanup();
    }
  });
});

describe("附加文件夹（和不给 purpose 的老客户端）哪里都能列", { skip: POSIX_ONLY }, () => {
  test("purpose attach：家目录上面、家目录外面、家里指到外面的软链都照列", async () => {
    const rig = await makeTestRig();
    try {
      const outside = join(rig.root, "outside");
      await mkdir(join(outside, "secret"), { recursive: true });
      await symlink(outside, join(rig.home, "escape"));
      assert.deepEqual((await listRemoteDirs(rig.exec, "local", outside, "attach")).dirs, ["secret"]);
      assert.ok((await listRemoteDirs(rig.exec, "local", rig.root, "attach")).dirs.includes("outside"));
      assert.deepEqual((await listRemoteDirs(rig.exec, "local", join(rig.home, "escape"), "attach")).dirs, ["secret"]);
      assert.equal((await listRemoteDirs(rig.exec, "local", outside)).dirs.length, 1, "不给 purpose 默认按附加列");
    } finally {
      await rig.cleanup();
    }
  });

  test("老客户端（dirs 不带 purpose）：照旧哪里都能列；但登记家目录外面的照样被拒", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      const outside = join(rig.root, "outside");
      await mkdir(join(outside, "secret"), { recursive: true });
      const helperPath = await ensureHelper(rig.exec, "local");
      const listed = await callHelper<{ dirs: string[] }>(rig.exec, "local", helperPath, { cmd: "dirs", args: { path: outside } });
      assert.deepEqual(listed.dirs, ["secret"]);
      await assert.rejects(
        callHelper(rig.exec, "local", helperPath, { cmd: "workspace-add", args: { dir: outside, name: "外面", identityId: ME_ID } }),
        refused("outside-home"),
      );
      await assert.rejects(
        callHelper(rig.exec, "local", helperPath, { cmd: "workspace-create", args: { parent: outside, folder: "新", name: "新", identityId: ME_ID } }),
        refused("outside-home"),
      );
      assert.deepEqual(await readdir(outside), ["secret"]);
    } finally {
      await rig.cleanup();
    }
  });
});

describe("新建文件夹：在当前列着的文件夹里建，同一下登记成共享工作区", { skip: POSIX_ONLY }, () => {
  test("文件夹建好之后登记失败：刚建的文件夹被删掉，什么都不留", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      await mkdir(join(rig.home, "work"), { recursive: true });
      const registry = join(rig.home, ".orbita-shared", "workspaces.json");
      await rm(registry, { force: true });
      await mkdir(join(registry, "blocked"), { recursive: true });
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "work", "新实验"), name: "新实验", identityId: ME_ID, create: true }),
        HelperCallError,
      );
      assert.deepEqual(await readdir(join(rig.home, "work")), []);
    } finally {
      await rig.cleanup();
    }
  });

  test("建好并登记；名单里的目录是新文件夹的真实路径", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      await mkdir(join(rig.home, "work"), { recursive: true });
      const entry = await addRemoteWorkspace(rig.exec, "local", {
        dir: join(rig.home, "work", "新实验"),
        name: "新实验",
        identityId: ME_ID,
        create: true,
      });
      assert.equal(entry.dir, join(await realpath(join(rig.home, "work")), "新实验"));
      assert.equal(entry.name, "新实验");
      assert.deepEqual(await readdir(join(rig.home, "work")), ["新实验"]);
      const listed = await listRemoteDirs(rig.exec, "local", join(rig.home, "work"), "workspace");
      assert.deepEqual(listed.entries, [{ name: "新实验", registered: true }]);
    } finally {
      await rig.cleanup();
    }
  });

  test("同名的已经有了（文件夹或文件）：说 exists，什么都不建、名单不变", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      await mkdir(join(rig.home, "work", "已有"), { recursive: true });
      await writeFile(join(rig.home, "work", "笔记"), "x");
      for (const folder of ["已有", "笔记"]) {
        await assert.rejects(
          addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "work", folder), name: folder, identityId: ME_ID, create: true }),
          refused("exists"),
        );
      }
      assert.deepEqual((await readdir(join(rig.home, "work"))).sort(), ["已有", "笔记"]);
      const registry = await readFile(join(rig.home, ".orbita-shared", "workspaces.json"), "utf8").catch(() => "{\"workspaces\":[]}");
      assert.equal((JSON.parse(registry) as { workspaces: unknown[] }).workspaces.length, 0);
    } finally {
      await rig.cleanup();
    }
  });

  test("上一级在家目录外面（含指到外面的软链）、上一级不存在、还没起名：都不建文件夹", async () => {
    const rig = await makeTestRig();
    try {
      const outside = join(rig.root, "outside");
      await mkdir(outside, { recursive: true });
      await symlink(outside, join(rig.home, "escape"));
      await mkdir(join(rig.home, "work"), { recursive: true });

      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "work", "a"), name: "a", identityId: ME_ID, create: true }),
        refused("no-identity"),
      );
      assert.deepEqual(await readdir(join(rig.home, "work")), []);

      await nameOnRig(rig, ME_ID, "Alex");
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(outside, "a"), name: "a", identityId: ME_ID, create: true }),
        refused("outside-home"),
      );
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "escape", "a"), name: "a", identityId: ME_ID, create: true }),
        refused("outside-home"),
      );
      assert.deepEqual(await readdir(outside), []);
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(rig.home, "nope", "a"), name: "a", identityId: ME_ID, create: true }),
        refused("missing"),
      );
    } finally {
      await rig.cleanup();
    }
  });

  test("不合规的名字在发出去之前就拒掉（不走 ssh）；助手自己也再拦一遍", async () => {
    const rig = await makeTestRig();
    try {
      await nameOnRig(rig, ME_ID, "Alex");
      await mkdir(join(rig.home, "work"), { recursive: true });
      const before = rig.calls();
      for (const dir of [`${rig.home}/work/..`, `${rig.home}/work/.`, join(rig.home, "work", "x".repeat(81))]) {
        await assert.rejects(
          addRemoteWorkspace(rig.exec, "local", { dir, name: "n", identityId: ME_ID, create: true }),
          refused("invalid"),
        );
      }
      assert.equal(rig.calls(), before);
      const helperPath = await ensureHelper(rig.exec, "local");
      for (const folder of ["", "a/b", ".", "..", "x".repeat(81), "a\u0001b"]) {
        await assert.rejects(
          callHelper(rig.exec, "local", helperPath, {
            cmd: "workspace-create",
            args: { parent: join(rig.home, "work"), folder, name: "n", identityId: ME_ID },
          }),
          refused("invalid"),
        );
      }
      assert.deepEqual(await readdir(join(rig.home, "work")), []);
    } finally {
      await rig.cleanup();
    }
  });
});
