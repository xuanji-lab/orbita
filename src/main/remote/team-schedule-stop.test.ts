/**
 * 团队排期的 stop：已经开始的那一轮落定之后才兑现。测试收尾删临时目录前等它，就不会碰上那一轮还在写团队账（Windows 上删目录时的 ENOTEMPTY）。
 * 那一轮停在第一台的回答上，stop 在它还没回来时叫；不靠计时。
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { within } from "../fifo.test-util.ts";
import { serializeRemoteConfig } from "./config.ts";
import { createInterconnectSwitch } from "./interconnect-switch.ts";
import { TeamService } from "./team-service.ts";
import { localTeamRecord, serializeTeamStore, stamp } from "./team-store.ts";

const ME = "ab".repeat(16);
const WRITER = "pc-0123456789ab";

test("排期那一轮正等着回答时 stop：等 stop 兑现之后，这个服务一个字节都不再往目录里写", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbita-win03-"));
  const dir = join(root, "back-on");
  await mkdir(dir);
  const configPath = join(dir, "remote.json");
  const host = { id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } };
  await writeFile(configPath, serializeRemoteConfig({ hosts: [host], links: [] }));
  const record = localTeamRecord({ name: "实验室", me: { id: ME, name: "Alex" }, keys: [], writer: WRITER, now: 1, id: "tm-0123456789abcdef" });
  record["computers"] = [{ id: "pc-000000000000", name: stamp("gpubox", WRITER, 5, 1), addresses: stamp(["dev@gpubox"], WRITER, 6, 1), fingerprints: stamp([], WRITER, 7, 1) }];
  const teamsPath = join(dir, "remote-teams.json");
  await writeFile(teamsPath, serializeTeamStore({ teams: [{ record, me: ME, hosts: { "pc-000000000000": "cloud-a" }, seenAt: 1, writer: WRITER, invites: [] }] }));
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached = (): void => undefined;
  const firstCall = new Promise<void>((resolve) => (reached = resolve));
  const team = new TeamService({
    configPath,
    storePath: teamsPath,
    interconnect: createInterconnectSwitch(true),
    localKeys: () => Promise.resolve([]),
    exec: async () => {
      reached();
      await held;
      return { code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null };
    },
  });
  const realOpen = fsp.open;
  let stopped = false;
  const writesAfterStop: string[] = [];
  mock.method(fsp, "open", ((path: string, ...rest: unknown[]) => {
    if (stopped && String(path).startsWith(root)) writesAfterStop.push(String(path));
    return (realOpen as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof fsp.open);
  syncBuiltinESMExports();
  try {
    const stop = team.startSchedule(10, 600_000);
    await within(10_000, "the scheduled round reaches the first computer", firstCall);
    const stopping = stop();
    release();
    await stopping;
    stopped = true;
    // 不计时：让已经排上的（那一轮之后的重排读配置）都跑完再看
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writesAfterStop, [], "nothing writes into the test folder once the test has stopped the schedule");
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});
