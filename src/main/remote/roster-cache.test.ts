import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudMember } from "../../shared/remote-setup.ts";
import { parseMembers, RosterStore } from "./roster-cache.ts";

const ALEX: CloudMember = { id: "a".repeat(32), name: "Alex Lin", manager: true, mayInvite: false, hasKey: true };
const SAM: CloudMember = { id: "b".repeat(32), name: "Sam Lee", manager: false, mayInvite: true, hasKey: false };
const JORDAN: CloudMember = { id: "c".repeat(32), name: "jordan", manager: false, mayInvite: false, hasKey: false };

async function withDir(run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-roster-"));
  try {
    await run(join(dir, "remote-roster.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("本机记着的名册", () => {
  test("记下读到的名册与时刻；重启后照样读得回来；移除一台只丢它那一条", async () => {
    await withDir(async (path) => {
      const store = new RosterStore({ path });
      await store.seen("gpubox", [ALEX, SAM], 1000, "linux");
      assert.deepEqual((await store.all()).get("gpubox"), { people: [ALEX, SAM], seenAt: 1000, os: "linux" });
      // 起名、设标记读到的名册不带系统：沿用上次探测记下的
      await store.seen("gpubox", [ALEX, SAM, JORDAN], 2000);
      await store.seen("labbox", [SAM], 2000);
      const reopened = new RosterStore({ path });
      assert.deepEqual((await reopened.all()).get("gpubox"), { people: [ALEX, SAM, JORDAN], seenAt: 2000, os: "linux" });
      // 没探测过的那台：unknown
      assert.equal((await reopened.all()).get("labbox")?.os, "unknown");
      await reopened.remove("gpubox", 3000);
      assert.deepEqual([...(await new RosterStore({ path }).all()).keys()], ["labbox"]);
    });
  });

  test("内容没变时一分钟内不重写；变了立刻写", async () => {
    await withDir(async (path) => {
      const store = new RosterStore({ path });
      await store.seen("gpubox", [ALEX], 1000);
      await store.seen("gpubox", [ALEX], 30_000);
      assert.equal((JSON.parse(await readFile(path, "utf8")) as { hosts: Record<string, { seenAt: number }> }).hosts["gpubox"]?.seenAt, 1000);
      await store.seen("gpubox", [ALEX], 70_000);
      assert.equal((JSON.parse(await readFile(path, "utf8")) as { hosts: Record<string, { seenAt: number }> }).hosts["gpubox"]?.seenAt, 70_000);
      await store.seen("gpubox", [ALEX, SAM], 70_001);
      assert.equal((JSON.parse(await readFile(path, "utf8")) as { hosts: Record<string, { people: unknown[] }> }).hosts["gpubox"]?.people.length, 2);
    });
  });

  test("坏文件当没有；坏条目逐条丢掉", async () => {
    await withDir(async (path) => {
      await writeFile(path, "{not json", "utf8");
      assert.equal((await new RosterStore({ path }).all()).size, 0);
      await writeFile(
        path,
        JSON.stringify({
          v: 1,
          hosts: {
            gpubox: { people: [ALEX, { id: "x", name: "bad" }, { ...SAM, mayInvite: "yes" }, ALEX], seenAt: 5, os: "beos" },
            labbox: { people: [], seenAt: 0 },
            nas: "broken",
          },
        }),
        "utf8",
      );
      const all = await new RosterStore({ path }).all();
      assert.deepEqual([...all.keys()], ["gpubox"]);
      // 认不得的系统值当 unknown（旧文件没有这一项也一样）
      assert.deepEqual(all.get("gpubox"), { people: [ALEX, { ...SAM, mayInvite: false }], seenAt: 5, os: "unknown" });
      await writeFile(path, JSON.stringify({ v: 2, hosts: { gpubox: { people: [], seenAt: 5 } } }), "utf8");
      assert.equal((await new RosterStore({ path }).all()).size, 0);
    });
  });

  test("助手回的名册：不带标记的也能解析（当没有标记、没记过钥匙）；只认 true", () => {
    assert.deepEqual(parseMembers([{ id: ALEX.id, name: "Alex Lin" }, { id: SAM.id, name: "Sam Lee", manager: "yes", mayInvite: 1, hasKey: true }, "x"]), [
      { id: ALEX.id, name: "Alex Lin", manager: false, mayInvite: false, hasKey: false },
      { id: SAM.id, name: "Sam Lee", manager: false, mayInvite: false, hasKey: true },
    ]);
    assert.deepEqual(parseMembers(null), []);
  });
});
