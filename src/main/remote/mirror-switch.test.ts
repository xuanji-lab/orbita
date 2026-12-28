/**
 * 互联总开关关了又开：一条关联同一时刻只有一个上传者。旧的运行时那一次在飞的还没真的落地，新的运行时一条都不发；
 * 不论在飞的那次拖了多久（超过退出时等的 3 秒也一样），也不论中间关开了几次。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serializeRemoteConfig } from "./config.ts";
import { createInterconnectSwitch } from "./interconnect-switch.ts";
import { MirrorService } from "./mirror.ts";
import { SessionStore } from "../session/store.ts";
import type { SshExecutor } from "./ssh-exec.ts";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const ME = "ab".repeat(16);
const SHARED_WS = "0a0a0a0a-0000-4000-8000-000000000001";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(ok: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** 助手已经放在那边；交给助手的第一条命令扣住不回，等测试放行，别的都马上回「连不上」。记交给助手的命令同时在飞的最多几条 */
function heldLink(): { exec: SshExecutor; calls: () => number; peak: () => number; release: () => void } {
  let calls = 0;
  let active = 0;
  let peak = 0;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const exec: SshExecutor = async (request) => {
    if (!request.command.includes("--stdin")) return { code: 0, stdout: "", stderr: "", timedOut: false, spawnError: null };
    calls += 1;
    active += 1;
    peak = Math.max(peak, active);
    try {
      if (calls === 1) await held;
      return { code: 255, stdout: "", stderr: "ssh: connect to host gpubox port 22: Connection timed out", timedOut: false, spawnError: null };
    } finally {
      active -= 1;
    }
  };
  return { exec, calls: () => calls, peak: () => peak, release };
}

async function sharedWorkspace(): Promise<{ dir: string; configPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-mirror-switch-"));
  dirs.push(dir);
  const configPath = join(dir, "remote.json");
  await writeFile(
    configPath,
    serializeRemoteConfig({
      hosts: [{ id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } }],
      links: [
        {
          linkId: "lk-0000000000000001",
          localWorkspaceId: SHARED_WS,
          computerId: "cloud-a",
          cloudWorkspaceId: "ws-0123456789ab",
          cloudWorkspaceName: "game",
          ownerId: ME,
          linkedAt: 1,
          pendingUnlink: false,
        },
      ],
    }),
  );
  await mkdir(join(dir, "sessions"), { recursive: true });
  return { dir, configPath };
}

function mirrorOf(dir: string, configPath: string, exec: SshExecutor, interconnect: ReturnType<typeof createInterconnectSwitch>): MirrorService {
  return new MirrorService({
    configPath,
    sessions: new SessionStore(join(dir, "sessions")),
    hasLocalWorkspace: (id) => Promise.resolve(id === SHARED_WS),
    clientVersion: "0.0.0-test",
    exec,
    interconnect,
    tuning: { debounceMs: 10, maxDelayMs: 20, heartbeatMs: 600_000, backoffMs: [20, 40], reconcileMs: 3_600_000 },
  });
}

describe("关了又开：旧的上传真停了，新的才开始", () => {
  test("在飞的那次拖过 3 秒：开回来的新运行时一直等着它，一条都不并发", async () => {
    const { dir, configPath } = await sharedWorkspace();
    const interconnect = createInterconnectSwitch(true);
    const link = heldLink();
    const mirror = mirrorOf(dir, configPath, link.exec, interconnect);
    try {
      await mirror.start();
      await waitFor(() => link.calls() === 1, "第一次上传发出去");
      interconnect.set(false);
      interconnect.set(true);
      await sleep(3_500);
      assert.equal(link.calls(), 1, "旧的那次还在飞：新的运行时没有发");
      link.release();
      await waitFor(() => link.calls() >= 2, "旧的落地之后新的接着传");
      assert.equal(link.peak(), 1);
    } finally {
      link.release();
      await mirror.stop();
    }
  });

  test("关、开、关、开连着来：第二次关不会顶掉第一次还没放完的那一笔", async () => {
    const { dir, configPath } = await sharedWorkspace();
    const interconnect = createInterconnectSwitch(true);
    const link = heldLink();
    const mirror = mirrorOf(dir, configPath, link.exec, interconnect);
    try {
      await mirror.start();
      await waitFor(() => link.calls() === 1, "第一次上传发出去");
      interconnect.set(false);
      interconnect.set(true);
      await sleep(50);
      interconnect.set(false);
      interconnect.set(true);
      await sleep(300);
      assert.equal(link.calls(), 1, "旧的那次还在飞：新的运行时没有发");
      link.release();
      await waitFor(() => link.calls() >= 2, "旧的落地之后新的接着传");
      assert.equal(link.peak(), 1);
    } finally {
      link.release();
      await mirror.stop();
    }
  });
});
