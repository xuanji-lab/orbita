import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LineProgressBody, LineSwitchedEvent } from "../../shared/remote-line.ts";
import { FIXTURE_JOIN_LINES, fixtureJoinFingerprints, fixtureLines, fixtureOfferedHostKey, RemoteSetupFixture } from "./fixture.ts";
import { pickJoinLine } from "./join-line.ts";
import { fixtureLinesDeps, fixtureMeasure } from "./line-fixture.ts";
import { LinePins } from "./line-pins.ts";
import { LineCheckService } from "./line-service.ts";
import { LineStore } from "./line-store.ts";
import { LineReporter } from "./line-report.ts";
import { LinesService } from "./lines.ts";

async function fixtureWorld(): Promise<{ lines: LinesService; events: LineSwitchedEvent[]; setup: RemoteSetupFixture; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-line-fixture-"));
  const setup = new RemoteSetupFixture("full", "full");
  const pins = new LinePins({ dir: join(dir, "remote-lines-fixture") });
  const checks = new LineCheckService({
    computer: async (id) => {
      const found = setup.get().computers.find((computer) => computer.id === id);
      return found === undefined ? null : { ssh: found.ssh, route: found.roster?.route ?? null, lines: fixtureLines(found.name), pinned: () => pins.options(id) };
    },
    measure: fixtureMeasure(0),
  });
  const events: LineSwitchedEvent[] = [];
  const reporter = new LineReporter({ send: async (id, line) => setup.lineReport(id, line) });
  const lines = new LinesService({
    ...fixtureLinesDeps({ setup, checks, store: new LineStore({ path: null }), pins, onSwitched: (event) => events.push(event), testDelayMs: 1 }),
    onLineInUse: (id, inUse, line) => void reporter.report(id, inUse, line),
  });
  await lines.init();
  return { lines, events, setup, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe("fixture 里的几台（ORBITA_REMOTE_FIXTURE）", () => {
  test("labbox：三条线路，最好的不是第一条（第一条是中转站）；默认用最好的", async () => {
    const world = await fixtureWorld();
    try {
      const view = await world.lines.list("labbox");
      assert.deepEqual(
        view?.lines.map((line) => [line.line.kind, line.line.address, line.first]),
        [
          ["relay", "dev@relay.example.net:2223", true],
          ["direct", "dev@labbox", false],
          ["tailscale", "dev@labbox.example.ts.net", false],
        ],
      );
      await world.lines.autoChoose("labbox");
      const after = await world.lines.list("labbox");
      assert.equal(after?.inUse, "dev@labbox");
      assert.equal(after?.basis?.find((line) => line.rank === 1)?.ssh, "dev@labbox");
    } finally {
      await world.cleanup();
    }
  });

  test("gpu-lab：正在用的那条连不上，自己换到中转站那条；记下为什么，能换回", async () => {
    const world = await fixtureWorld();
    try {
      const change = await world.lines.failover("gpu-lab", { reason: "timeout", detail: "ssh: connect to host gpu-lab port 22: Operation timed out" });
      assert.equal(change?.from, "dev@gpu-lab");
      assert.equal(change?.to, "dev@relay.example.net:2224");
      assert.equal(world.events.length, 1);
      assert.equal(world.lines.route("dev@gpu-lab").target, "dev@relay.example.net:2224");
      assert.equal((await world.lines.list("gpu-lab"))?.previous, "dev@gpu-lab");
      assert.equal(world.setup.get().computers.find((computer) => computer.id === "gpu-lab") !== undefined, true);
    } finally {
      await world.cleanup();
    }
  });

  test("mac-mini：Tailscale 那条出示的不是这台的主机密钥——选它被拒、记下为什么，仍走原来那条", async () => {
    const world = await fixtureWorld();
    try {
      const chosen = await world.lines.choose("mac-mini", "alex@mac-mini.example.ts.net");
      assert.equal(chosen.ok, false);
      assert.equal(!chosen.ok && chosen.failure === "unreachable" ? chosen.reason : null, "host-key-changed");
      const view = await world.lines.list("mac-mini");
      assert.equal(view?.inUse, "alex@mac-mini");
      assert.notEqual(view?.lines.find((line) => line.line.address === "alex@mac-mini.example.ts.net")?.refused, null);
    } finally {
      await world.cleanup();
    }
  });

  test("studio：助手太旧，只有第一条；加一条说那边的助手太旧，什么都没改", async () => {
    const world = await fixtureWorld();
    try {
      const before = await world.lines.list("studio");
      assert.equal(before?.lines.filter((line) => line.recorded).length, 1);
      const added = await world.lines.add("studio", { kind: "direct", address: "dev@192.0.2.77" });
      assert.equal(added.ok ? null : added.failure, "unsupported");
      assert.equal((await world.lines.list("studio"))?.helper, "route-only");
      assert.deepEqual(fixtureLines("studio").length, 1);
    } finally {
      await world.cleanup();
    }
  });
});

describe("fixture 里每个人的设备报来的线路", () => {
  const rowsOf = (setup: RemoteSetupFixture, id: string) =>
    new Map((setup.get().computers.find((computer) => computer.id === id)?.roster?.people ?? []).map((person) => [person.name, person.line ?? null]));

  test("gpubox：新的好的、慢的（Tailscale 中转）、中转站、三天前的、丢过的，还有没报过的人；mac-mini 也有", async () => {
    const world = await fixtureWorld();
    try {
      const now = Date.now();
      const gpubox = rowsOf(world.setup, "gpubox");
      assert.deepEqual([gpubox.get("Alex Lin")?.kind, gpubox.get("Alex Lin")?.medianMs], ["direct", 38]);
      assert.deepEqual([gpubox.get("Sam Lee")?.tailscale, gpubox.get("Sam Lee")?.medianMs], ["relayed", 243]);
      assert.equal(gpubox.get("jordan")?.kind, "relay");
      assert.ok(now - (gpubox.get("Kai")?.at ?? now) >= 3 * 24 * 60 * 60 * 1000 - 60_000);
      assert.equal(gpubox.get("Lena")?.lost, 2);
      assert.equal(gpubox.get("Noor"), null);
      const mini = rowsOf(world.setup, "mac-mini");
      assert.equal(mini.get("周航")?.kind, "relay");
    } finally {
      await world.cleanup();
    }
  });

  test("gpu-lab 自己换到中转站那条后：我的那一条记的是中转站，没有地址", async () => {
    const world = await fixtureWorld();
    try {
      await world.lines.failover("gpu-lab", { reason: "timeout", detail: "x" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const mine = rowsOf(world.setup, "gpu-lab").get("Alex Lin");
      assert.equal(mine?.kind, "relay");
      assert.ok(!JSON.stringify(mine).includes("relay.example.net"));
    } finally {
      await world.cleanup();
    }
  });

  test("studio（助手太旧）：报不上去，回 unsupported", async () => {
    const world = await fixtureWorld();
    try {
      assert.equal(world.setup.lineReport("studio", { kind: "tailscale", medianMs: 40, lost: 0, at: 1 }), "unsupported");
    } finally {
      await world.cleanup();
    }
  });
});

describe("fixture：从邀请里的第三条加 teamhost（第一条连不上）", () => {
  test("挑线 → 按邀请指纹记下第三条的主机密钥 → 用码登记 → 起名；邀请时量的结果在加好之后找得到，家地址是第三条", async () => {
    const world = await fixtureWorld();
    try {
      const fingerprints = fixtureJoinFingerprints();
      const lines = FIXTURE_JOIN_LINES.map((line) => ({ ...line }));
      const picked = await pickJoinLine({ lines, fingerprints }, { offered: async (ssh) => fixtureOfferedHostKey(ssh) });
      const home = picked.ssh;
      assert.equal(home, "dev@invite-relay.example.net:2231");
      const draft = { name: "teamhost", ssh: home, claudeConfigDir: null };
      const scan = world.setup.hostKeyScan(home);
      assert.ok(scan.ok);
      assert.equal(world.setup.hostKeyTrust(scan.key.token, fingerprints).ok, true);
      const before = world.setup.probe({ draft });
      assert.equal(before.reachable ? "reachable" : before.reason, "no-key");
      assert.equal(world.setup.inviteRedeem(home, Date.now() + 60_000).ok, true);
      assert.equal(world.setup.probe({ draft }).reachable, true);

      const events: LineProgressBody[] = [];
      const measured = await world.lines.invitation({ lines, fingerprints, joinedOver: home }, (event) => events.push(event));
      assert.equal(measured.outcome === "compared" ? measured.chosen : null, home);
      const outcomes = measured.outcome === "compared" ? new Map(measured.lines.map((line) => [line.ssh, line.outcome === "unreachable" ? line.reason : line.outcome])) : new Map();
      assert.deepEqual(Object.fromEntries(outcomes), {
        "dev@inviteteam-deadlink": "timeout",
        "dev@inviteteam.example.ts.net": "host-key-changed",
        "dev@invite-relay.example.net:2231": "measured",
      });
      assert.deepEqual(
        events.filter((event) => event.type === "start").map((event) => event.line),
        [0, 1, 2],
      );
      assert.equal(events.filter((event) => event.type === "echo").length, 10);

      const added = world.setup.addNamed({ draft, identity: { name: "Kai" } });
      assert.ok(added.ok);
      const computer = added.settings.computers.find((each) => each.ssh === home);
      assert.ok(computer !== undefined);
      const ends: LineProgressBody[] = [];
      assert.equal(await world.lines.joined(computer.id, (event) => ends.push(event)), null);
      assert.deepEqual(ends, [{ type: "end", cancelled: false }], "the invitation measurement is reused, nothing is measured again");
      const view = await world.lines.list(computer.id);
      assert.equal(view?.inUse, home);
      assert.deepEqual(
        view?.lines.map((line) => [line.line.address, line.hostKey]),
        [
          ["dev@inviteteam-deadlink", "pinned"],
          ["dev@inviteteam.example.ts.net", "pinned"],
          ["dev@invite-relay.example.net:2231", "own"],
        ],
      );
      assert.equal(view?.basis?.[0]?.ssh, home);
    } finally {
      await world.cleanup();
    }
  });
});
