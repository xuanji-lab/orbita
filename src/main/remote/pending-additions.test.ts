import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { CloudPendingAddition } from "../../shared/remote-setup.ts";
import { PendingAdditionsStore } from "./pending-additions.ts";

let root = "";
before(async () => {
  root = await mkdtemp(join(tmpdir(), "orbita-pending-test-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const fp = `SHA256:${"a".repeat(42)}Q`;
const gpubox: CloudPendingAddition = { ssh: "dev@gpubox", name: "gpubox", fingerprints: [fp], verified: null };
const labbox: CloudPendingAddition = { ssh: "dev@labbox:2201", name: "labbox", fingerprints: [], verified: "manual" };

describe("还没加完的互联电脑：本机记着，重启也在", () => {
  it("文件不在是空的；存两条、再读一个新的实例（像重启之后）照样在、顺序不变", async () => {
    const path = join(root, "a", "remote-pending.json");
    deepStrictEqual(await new PendingAdditionsStore(path).list(), []);
    const store = new PendingAdditionsStore(path);
    await store.save(gpubox);
    await store.save(labbox);
    deepStrictEqual(await new PendingAdditionsStore(path).list(), [gpubox, labbox]);
  });

  it("至多记 50 条：第 51 条进来时丢掉最早的那一条，读回来也是这 50 条", async () => {
    const path = join(root, "cap", "remote-pending.json");
    const store = new PendingAdditionsStore(path);
    const box = (n: number): CloudPendingAddition => ({ ssh: `dev@box${String(n)}`, name: `box${String(n)}`, fingerprints: [], verified: null });
    for (let n = 1; n <= 50; n += 1) await store.save(box(n));
    strictEqual((await store.list()).length, 50);
    const after51 = await store.save(box(51));
    strictEqual(after51.length, 50);
    deepStrictEqual([after51[0]?.ssh, after51.at(-1)?.ssh], ["dev@box2", "dev@box51"]);
    deepStrictEqual((await new PendingAdditionsStore(path).list()).map((entry) => entry.ssh), after51.map((entry) => entry.ssh));
  });

  it("同一个地址只留一条：再存是更新、位置不变；端口 22 与不写算同一个", async () => {
    const store = new PendingAdditionsStore(join(root, "b", "remote-pending.json"));
    await store.save(gpubox);
    await store.save(labbox);
    const next = await store.save({ ...gpubox, ssh: "dev@gpubox:22", verified: "invitation" });
    deepStrictEqual(next, [{ ...gpubox, ssh: "dev@gpubox:22", verified: "invitation" }, labbox]);
  });

  it("不加了：按地址忘掉（22 与不写同一个），别的不动；忘一个不在的什么都不变", async () => {
    const store = new PendingAdditionsStore(join(root, "c", "remote-pending.json"));
    await store.save(gpubox);
    await store.save(labbox);
    deepStrictEqual(await store.forget("dev@gpubox:22"), [labbox]);
    deepStrictEqual(await store.forget("dev@nowhere"), [labbox]);
  });

  it("同时存几条不互相覆盖（写入串行）；写完目录里不留临时文件", async () => {
    const dir = join(root, "d");
    const store = new PendingAdditionsStore(join(dir, "remote-pending.json"));
    await Promise.all(["a", "b", "c", "d"].map((host) => store.save({ ...gpubox, ssh: `dev@${host}`, name: host })));
    deepStrictEqual((await store.list()).map((item) => item.name).sort(), ["a", "b", "c", "d"]);
    deepStrictEqual(await readdir(dir), ["remote-pending.json"]);
  });

  it("坏了的文件当空；形状不对的条目单独丢掉，其余照用；多出来的键不落盘", async () => {
    const path = join(root, "e", "remote-pending.json");
    const store = new PendingAdditionsStore(path);
    await store.save(gpubox);
    await writeFile(path, "{ not json");
    deepStrictEqual(await store.list(), []);
    await writeFile(path, JSON.stringify({ pending: [gpubox, { ...labbox, ssh: "a;b" }, { ...labbox, verified: "yes" }, 7, labbox] }));
    deepStrictEqual(await store.list(), [gpubox, labbox]);
    await store.save({ ...gpubox, extra: "x" } as CloudPendingAddition);
    strictEqual((await readFile(path, "utf8")).includes("extra"), false);
  });
});

describe("邀请里的几条线路、fixture 的初始几条（V0）", () => {
  it("记着邀请里的每条线路：存下、读回、重启也在；多塞的键不落盘", async () => {
    const path = join(root, "lines", "remote-pending.json");
    const store = new PendingAdditionsStore(path);
    const invitationLines = [
      { kind: "direct" as const, ssh: "dev@gpubox" },
      { kind: "relay" as const, ssh: "dev@relay.example.net:2223" },
    ];
    await store.save({ ...gpubox, invitationLines: invitationLines.map((line) => ({ ...line, note: "x" })) as CloudPendingAddition["invitationLines"] });
    deepStrictEqual(await new PendingAdditionsStore(path).list(), [{ ...gpubox, invitationLines }]);
    strictEqual((await readFile(path, "utf8")).includes("note"), false);
  });

  it("只在文件还没有时写进初始的几条；有了（哪怕人把它们都删光了）就不动", async () => {
    const path = join(root, "seed", "remote-pending.json");
    const store = new PendingAdditionsStore(path);
    await store.seedIfAbsent([gpubox, labbox]);
    deepStrictEqual(await store.list(), [gpubox, labbox]);
    await store.forget(gpubox.ssh);
    await store.forget(labbox.ssh);
    await store.seedIfAbsent([gpubox, labbox]);
    deepStrictEqual(await store.list(), []);
  });
});
