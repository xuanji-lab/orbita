import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteConfig } from "./config.ts";
import { HelperCallError } from "./helper-client.ts";
import { syncRemote } from "./source.ts";
import { addRemoteWorkspace, listRemoteDirs, removeRemoteWorkspace } from "./workspaces.ts";
import { makeTestRig, nameOnRig, testPersonId } from "./test-rig.ts";

const ME_ID = testPersonId("a");

describe("workspaces（名单在服务器上：两个人连同一台机器看到同一份）", () => {
  test("登记 → list 与 syncRemote 都看得见（全链路）；createdBy 是名册里的身份 id；没起名登记不了", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      // 没起名：拒（no-identity），不拿主机名或别的东西兜底
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID }),
        (error: unknown) => error instanceof HelperCallError && error.code === "no-identity",
      );
      await nameOnRig(rig, ME_ID, "Alex");
      const entry = await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
      assert.equal(entry.name, "ddpm");
      // 登记的是 realpath（macOS 的 /var 是 /private/var 的软链）
      assert.equal(entry.dir, await realpath(workDir));
      assert.equal(entry.createdBy, ME_ID);
      // 名单文件真落在服务器的家目录（这里是临时 HOME），权限 0600
      const registryPath = join(rig.home, ".orbita-shared", "workspaces.json");
      const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
        workspaces: { id: string }[];
      };
      assert.equal(registry.workspaces.length, 1);
      assert.equal((await stat(registryPath)).mode & 0o777, 0o600);
      assert.equal((await stat(join(rig.home, ".orbita-shared"))).mode & 0o777, 0o700);
      // 全链路：syncRemote 走本地 shell 执行器，名单与空会话列表进快照
      const config: RemoteConfig = {
        hosts: [{ id: "local", name: "本地扮演的服务器", ssh: "local", claudeConfigDir: null, claudePath: null, me: { id: ME_ID, name: "Alex" } }],
        links: [],
      };
      const snapshot = await syncRemote(rig.exec, { config, now: Date.now(), previous: null });
      assert.equal(snapshot.workspaces[0]?.me, ME_ID);
      assert.deepEqual(
        snapshot.workspaces.map((w) => [w.name, w.dir, w.connection.status, w.sessions.length]),
        [["ddpm", await realpath(workDir), "online", 0]],
      );
    } finally {
      await rig.cleanup();
    }
  });

  test("同一目录重复登记吃 duplicate；不存在的目录吃 missing、相对路径被拒；删两次吃 not-found", async () => {
    const rig = await makeTestRig();
    try {
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      await nameOnRig(rig, ME_ID, "Alex");
      const entry = await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "ddpm", identityId: ME_ID });
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "再来一次", identityId: ME_ID }),
        (error: unknown) => error instanceof HelperCallError && error.code === "duplicate",
      );
      await assert.rejects(
        addRemoteWorkspace(rig.exec, "local", { dir: join(rig.root, "不存在"), name: "x", identityId: ME_ID }),
        (error: unknown) => error instanceof HelperCallError && error.code === "missing",
      );
      const before = rig.calls();
      await assert.rejects(addRemoteWorkspace(rig.exec, "local", { dir: "relative", name: "x", identityId: ME_ID }), HelperCallError);
      assert.equal(rig.calls(), before); // 相对路径在主进程就抛了，没发 ssh
      await removeRemoteWorkspace(rig.exec, "local", entry.id);
      const registry = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "workspaces.json"), "utf8")) as {
        workspaces: unknown[];
      };
      assert.equal(registry.workspaces.length, 0);
      // 目录本身还在（只删名单条目，绝不碰目录）
      await mkdir(join(workDir, "子目录还在"));
      await assert.rejects(
        removeRemoteWorkspace(rig.exec, "local", entry.id),
        (error: unknown) => error instanceof HelperCallError && error.code === "not-found",
      );
    } finally {
      await rig.cleanup();
    }
  });

  test("dirs 只列真子目录：跳过文件 / 软链 / 隐藏目录；超 200 封顶并标 truncated", async () => {
    const rig = await makeTestRig();
    try {
      const base = join(rig.root, "browse");
      await mkdir(join(base, "beta"), { recursive: true });
      await mkdir(join(base, "alpha"), { recursive: true });
      await mkdir(join(base, ".hidden"), { recursive: true });
      await writeFile(join(base, "文件.txt"), "不是目录", "utf8");
      await symlink(join(rig.root), join(base, "软链跳出去"));
      const listing = await listRemoteDirs(rig.exec, "local", base);
      assert.deepEqual(listing.dirs, ["alpha", "beta"]);
      assert.equal(listing.truncated, false);
      // 封顶：201 个目录只回 200
      const many = join(rig.root, "many");
      await mkdir(many, { recursive: true });
      for (let index = 0; index < 201; index += 1) {
        await mkdir(join(many, `d${String(index).padStart(3, "0")}`));
      }
      const capped = await listRemoteDirs(rig.exec, "local", many);
      assert.equal(capped.dirs.length, 200);
      assert.equal(capped.truncated, true);
    } finally {
      await rig.cleanup();
    }
  });
});
