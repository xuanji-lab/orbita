import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRemoteConfig, parseRemoteConfig, serializeRemoteConfig } from "./config.ts";

function collectWarns(): { warns: string[]; warn: (message: string) => void } {
  const warns: string[] = [];
  return { warns, warn: (message) => warns.push(message) };
}

const ME_ID = "0123456789abcdef0123456789abcdef";

const GOOD = {
  hosts: [
    { id: "gpubox", name: "gpubox", ssh: "100.64.0.10" },
    {
      id: "labbox",
      name: "labbox",
      ssh: "dev2@100.64.0.11",
      claudeConfigDir: "/home/dev2/.config/claude-profile/home",
      claudePath: "/home/dev2/.local/bin/claude",
      me: { id: ME_ID, name: "Alex" },
    },
  ],
  // 改版前的全局自报名：不再读
  me: { name: "Alex" },
};

describe("parseRemoteConfig", () => {
  test("好配置原样进来，可选字段缺席是 null（各主机登录用户 / 家目录可以不同）", () => {
    const { warns, warn } = collectWarns();
    const config = parseRemoteConfig(GOOD, warn);
    assert.deepEqual(config, {
      hosts: [
        { id: "gpubox", name: "gpubox", ssh: "100.64.0.10", claudeConfigDir: null, claudePath: null, me: null },
        {
          id: "labbox",
          name: "labbox",
          ssh: "dev2@100.64.0.11",
          claudeConfigDir: "/home/dev2/.config/claude-profile/home",
          claudePath: "/home/dev2/.local/bin/claude",
          me: { id: ME_ID, name: "Alex" },
        },
      ],
      links: [],
    });
    assert.equal(warns.length, 0);
  });

  test("带端口的地址（2026-12-24）：原样进来、写回去再读回来一样；只差端口的两台各是各的；端口写坏的丢掉", () => {
    const { warns, warn } = collectWarns();
    const raw = {
      hosts: [
        { id: "gpubox", name: "gpubox", ssh: "dev@gpubox" },
        { id: "gpubox-2201", name: "gpubox-2", ssh: "dev@gpubox:2201" },
        { id: "fwd", name: "fwd", ssh: "10.0.0.7:2201" },
        { id: "v6", name: "v6", ssh: "dev@fe80::1" },
        { id: "badport", name: "badport", ssh: "dev@gpubox:70000" },
      ],
    };
    const config = parseRemoteConfig(raw, warn);
    assert.deepEqual(
      config.hosts.map((host) => [host.id, host.ssh]),
      [
        ["gpubox", "dev@gpubox"],
        ["gpubox-2201", "dev@gpubox:2201"],
        ["fwd", "10.0.0.7:2201"],
        ["v6", "dev@fe80::1"],
      ],
    );
    assert.equal(warns.length, 1);
    assert.deepEqual(parseRemoteConfig(JSON.parse(serializeRemoteConfig(config)), warn), config);
  });

  test("坏条目丢掉并记日志，好条目不受影响", () => {
    const { warns, warn } = collectWarns();
    const config = parseRemoteConfig(
      {
        hosts: [
          { id: "gpubox", name: "gpubox", ssh: "100.64.0.10" },
          { id: "", name: "没 id", ssh: "x" }, // 空 id
          { id: "gpubox", name: "重复 id", ssh: "10.0.0.1" }, // id 撞车
          { id: "evil", name: "注入", ssh: "host; rm -rf ~" }, // ssh 目标带 shell 元字符
          "not-an-object",
          { id: "badcfg", name: "坏可选字段", ssh: "10.0.0.3", claudeConfigDir: "relative/path" },
        ],
      },
      warn,
    );
    assert.deepEqual(
      config.hosts.map((host) => host.id),
      ["gpubox"],
    );
    assert.equal(warns.length, 5);
  });

  test("本地配置里的 workspaces 键：忽略并记日志（名单已挪到服务器上）", () => {
    const { warns, warn } = collectWarns();
    const config = parseRemoteConfig({ hosts: [], workspaces: [{ hostId: "gpubox", dir: "/x" }] }, warn);
    assert.deepEqual(config, { hosts: [], links: [] });
    assert.equal(warns.length, 1);
    assert.match(warns[0] ?? "", /workspaces/);
  });

  test("整个不是对象 / hosts 不是数组：空配置 + 记日志", () => {
    const { warns, warn } = collectWarns();
    assert.deepEqual(parseRemoteConfig([1, 2], warn), { hosts: [], links: [] });
    assert.deepEqual(parseRemoteConfig({ hosts: "gpubox" }, warn), { hosts: [], links: [] });
    assert.equal(warns.length, 2);
  });

  test("每台主机的 me（我在这台互联电脑上的身份）：形状坏了当没起名，主机照留；写回去再读回来一样", () => {
    const parse = (me: unknown) => parseRemoteConfig({ hosts: [{ id: "h", name: "h", ssh: "h", me }] }, () => undefined).hosts[0]?.me;
    assert.equal(parse(undefined), null);
    assert.equal(parse({ name: "Alex" }), null); // 没有 id
    assert.equal(parse({ id: "claimed:Alex", name: "Alex" }), null); // 不是客户端生成的 id 形状
    assert.equal(parse({ id: ME_ID, name: "" }), null);
    assert.deepEqual(parse({ id: ME_ID, name: " Alex " }), { id: ME_ID, name: "Alex" });
    const config = parseRemoteConfig(GOOD, () => undefined);
    assert.deepEqual(parseRemoteConfig(JSON.parse(serializeRemoteConfig(config)), () => undefined), config);
    // 全局 me.name 不再写出去
    assert.equal((JSON.parse(serializeRemoteConfig(config)) as Record<string, unknown>)["me"], undefined);
  });

  test("links（共享着的本地工作区）：好的原样进来、写回去再读回来一样；指向没有的互联电脑 / 重复 / 形状坏的丢掉；没有关联时不写 links 键", () => {
    const link = {
      linkId: "lk-0123456789abcdef",
      localWorkspaceId: "0a0a0a0a-0000-4000-8000-000000000001",
      computerId: "labbox",
      cloudWorkspaceId: "ws-0123456789ab",
      cloudWorkspaceName: "game",
      ownerId: ME_ID,
      linkedAt: 5,
      pendingUnlink: true,
    };
    const config = parseRemoteConfig(
      {
        ...GOOD,
        links: [
          link,
          { ...link, linkId: "lk-1111111111111111" }, // 同一个本地工作区第二条
          { ...link, linkId: "lk-2222222222222222", localWorkspaceId: "0b0b0b0b-0000-4000-8000-000000000002", computerId: "gone" },
          { ...link, linkId: "nope", localWorkspaceId: "0c0c0c0c-0000-4000-8000-000000000003" },
        ],
      },
      () => undefined,
    );
    assert.deepEqual(config.links, [link]);
    assert.deepEqual(parseRemoteConfig(JSON.parse(serializeRemoteConfig(config)), () => undefined), config);
    const bare = parseRemoteConfig(GOOD, () => undefined);
    assert.deepEqual(bare.links, []);
    assert.equal("links" in (JSON.parse(serializeRemoteConfig(bare)) as Record<string, unknown>), false);
  });
});

describe("loadRemoteConfig", () => {
  test("文件不存在回 null（功能没开）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-config-"));
    try {
      assert.equal(await loadRemoteConfig(join(dir, "remote.json")), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("文件在但 JSON 坏了：空配置（功能开着、零主机），不是 null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-config-"));
    try {
      const path = join(dir, "remote.json");
      await writeFile(path, "{ 写了一半", "utf8");
      const { warns, warn } = collectWarns();
      assert.deepEqual(await loadRemoteConfig(path, warn), { hosts: [], links: [] });
      assert.equal(warns.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("好文件读出好配置", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbita-remote-config-"));
    try {
      const path = join(dir, "remote.json");
      await writeFile(path, JSON.stringify(GOOD), "utf8");
      const config = await loadRemoteConfig(path);
      assert.equal(config?.hosts.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
