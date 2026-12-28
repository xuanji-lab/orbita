import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_SOURCE } from "./helper.ts";
import { POSIX_ONLY } from "./test-rig.ts";

describe("探测找得到官方安装脚本装的 Claude Code", { skip: POSIX_ONLY }, () => {
  test("~/.local/bin/claude 是指向 ~/.local/share/claude/versions/ 的链接、PATH 里没有它（ssh 起的非交互命令）：照样找到", () => {
    const root = mkdtempSync(join(tmpdir(), "orbita-claude-path-"));
    try {
      const home = join(root, "home");
      const versions = join(home, ".local", "share", "claude", "versions");
      mkdirSync(versions, { recursive: true });
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      writeFileSync(join(versions, "9.9.9"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(versions, "9.9.9"), 0o755);
      symlinkSync(join(versions, "9.9.9"), join(home, ".local", "bin", "claude"));
      writeFileSync(join(root, "helper.py"), HELPER_SOURCE, "utf8");
      const probe = spawnSync("python3", [join(root, "helper.py"), "--stdin"], {
        env: { PATH: "/usr/bin:/bin", HOME: home },
        input: `${JSON.stringify({ cmd: "probe", args: { claudeConfigDir: "", claudePath: "" } })}\n`,
        encoding: "utf8",
      });
      const last = probe.stdout.split("\n").filter((line) => line.trim() !== "").at(-1) ?? "";
      const reply = JSON.parse(last) as { ok: boolean; data: { claudePath: string | null } };
      assert.equal(reply.ok, true, probe.stdout + probe.stderr);
      assert.equal(reply.data.claudePath, join(home, ".local", "bin", "claude"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
