/**
 * 助手判断「这台机器跑什么系统」（2026-12-24，只用来显示列表行上的系统图标）：
 * 判断本身是一个纯函数 os_kind(系统名, sys.platform, os-release 的 ID)，这里把 HELPER_SOURCE 当模块载入、喂各种系统的原样值，
 * 不靠跑测试的这台是什么系统；probe 回的那一项在 setup-service.test.ts 里对着本机看
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HELPER_SOURCE } from "./helper.ts";

const run = promisify(execFile);

/** 载入助手（不跑 main），对每组入参调 os_kind，回它的答案 */
async function osKinds(cases: readonly (readonly [string, string, string])[]): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "orbita-helper-os-"));
  try {
    const path = join(dir, "helper.py");
    await writeFile(path, HELPER_SOURCE, "utf8");
    const code = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('helper', sys.argv[1])",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "print(json.dumps([mod.os_kind(*c) for c in json.loads(sys.argv[2])]))",
    ].join("\n");
    const { stdout } = await run("python3", ["-I", "-c", code, path, JSON.stringify(cases)]);
    return JSON.parse(stdout) as string[];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("助手判断系统 os_kind", () => {
  test("看得准的照说；看不准的是 unknown，不猜", async () => {
    const cases: [string, string, string, string][] = [
      ["Linux", "linux", "ubuntu", "linux"],
      ["Linux", "linux", "", "linux"],
      ["", "linux", "", "linux"],
      ["Darwin", "darwin", "", "macos"],
      ["Windows", "win32", "", "windows"],
      ["CYGWIN_NT-10.0-19045", "cygwin", "", "windows"],
      ["MSYS_NT-10.0", "msys", "", "windows"],
      // 系统名读不到时只凭 sys.platform 也认得出
      ["", "cygwin", "", "windows"],
      ["", "msys", "", "windows"],
      // 鸿蒙：系统名本身、sys.platform、或 /etc/os-release 明写的 ID（带引号的也认）
      ["HarmonyOS", "linux", "", "harmony"],
      ["OpenHarmony", "linux", "", "harmony"],
      ["Linux", "ohos", "", "harmony"],
      ["Linux", "linux", '"openharmony"', "harmony"],
      // 只是名字里像、或认不得的：不猜
      ["FreeBSD", "freebsd14", "", "unknown"],
      ["SunOS", "sunos5", "", "unknown"],
      ["", "", "", "unknown"],
      ["Linux-ish", "plan9", "harmony-like", "unknown"],
    ];
    const got = await osKinds(cases.map(([system, platform, release]) => [system, platform, release] as const));
    assert.deepEqual(
      got.map((kind, index) => [cases[index]?.slice(0, 3).join("|"), kind]),
      cases.map((c) => [c.slice(0, 3).join("|"), c[3]]),
    );
  });
});
