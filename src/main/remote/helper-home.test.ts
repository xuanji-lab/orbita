import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { callHelper, ensureHelper, HelperCallError } from "./helper-client.ts";
import { addRemoteWorkspace, listRemoteDirs } from "./workspaces.ts";
import { makeTestRig, nameOnRig, testPersonId } from "./test-rig.ts";
import { syncRemote } from "./source.ts";
import type { RemoteConfig } from "./config.ts";

const ME_ID = testPersonId("a");

function refused(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof HelperCallError && error.code === code;
}

describe("选目录只在这个账号的家目录里（按真实路径）", () => {
  test("dirs：不带路径列家目录并带回 home；家目录外面、家里指到外面的软链都被拒；家里指回家里的软链照列", async () => {
    const rig = await makeTestRig();
    try {
      const outside = join(rig.root, "outside");
      await mkdir(join(outside, "secret"), { recursive: true });
      await mkdir(join(rig.home, "proj", "inner"), { recursive: true });
      await symlink(outside, join(rig.home, "escape"));
      await symlink(join(rig.home, "proj"), join(rig.home, "alias"));

      const top = await listRemoteDirs(rig.exec, "local", null);
      assert.equal(top.home, rig.home);
      assert.equal(top.path, rig.home);
      assert.deepEqual(top.dirs, ["proj"]);

      await assert.rejects(listRemoteDirs(rig.exec, "local", outside), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", rig.root), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", join(rig.home, "escape")), refused("outside-home"));
      await assert.rejects(listRemoteDirs(rig.exec, "local", join(rig.home, "proj", "..", "..")), refused("outside-home"));

      const alias = await listRemoteDirs(rig.exec, "local", join(rig.home, "alias"));
      assert.deepEqual(alias.dirs, ["inner"]);
    } finally {
      await rig.cleanup();
    }
  });

  test("拒绝是一句人话：说的是「不在家目录里」，不带系统错误码", async () => {
    const rig = await makeTestRig();
    try {
      await mkdir(join(rig.root, "outside"), { recursive: true });
      await assert.rejects(listRemoteDirs(rig.exec, "local", join(rig.root, "outside")), (error: unknown) => {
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

describe("新建文件夹：在当前列着的文件夹里建，同一下登记成共享工作区", () => {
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
      const listed = await listRemoteDirs(rig.exec, "local", join(rig.home, "work"));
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
