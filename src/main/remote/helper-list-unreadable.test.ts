/** 助手 list 的 unreadable 从唯一的那一次读里来：共享工作区之外的会话文件只打开一次、不进 unreadable */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callHelper, ensureHelper } from "./helper-client.ts";
import { POSIX_ONLY, makeTestRig, nameOnRig, testPersonId } from "./test-rig.ts";
import { addRemoteWorkspace } from "./workspaces.ts";

const ME = testPersonId("a");
const OUTSIDE = "0e0e0e0e-1111-4111-8111-111111111111";
const NO_CWD = "0f0f0f0f-1111-4111-8111-111111111111";

/** 经 sitecustomize 的审计钩子记下助手打开过的、名字里带 marker 的文件 */
const SITE = `import sys, os
_log = os.environ.get("OPEN_LOG")
def _hook(event, args):
    if event == "open" and _log and isinstance(args[0], str) and "${OUTSIDE}" in args[0] and not args[0].startswith(_log):
        with open(_log, "a") as handle:
            handle.write(args[0] + "\\n")
sys.addaudithook(_hook)
`;

describe("助手 list：读不出的会话不读第二次", { skip: POSIX_ONLY }, () => {
  test("共享工作区之外的会话文件：list 一次只打开一次，不进 unreadable；没有 cwd 的进", async () => {
    const siteDir = await mkdtemp(join(tmpdir(), "orbita-site-"));
    await writeFile(join(siteDir, "sitecustomize.py"), SITE);
    const openLog = join(siteDir, "opens.txt");
    const rig = await makeTestRig({ PYTHONPATH: siteDir, OPEN_LOG: openLog });
    try {
      const workDir = join(rig.home, "proj");
      await mkdir(workDir, { recursive: true });
      await nameOnRig(rig, ME, "Alex");
      await addRemoteWorkspace(rig.exec, "local", { dir: workDir, name: "proj", identityId: ME });
      const folder = join(rig.home, ".claude", "projects", "-elsewhere");
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, `${OUTSIDE}.jsonl`), `${JSON.stringify({ uuid: "o-0", cwd: "/not/shared", type: "user", message: { role: "user", content: "别处的" } })}\n`);
      await writeFile(join(folder, `${NO_CWD}.jsonl`), `${JSON.stringify({ uuid: "n-0", type: "user", message: { role: "user", content: "还没有 cwd" } })}\n`);
      const helper = await ensureHelper(rig.exec, "local");
      await writeFile(openLog, "");
      const listed = await callHelper<{ unreadable?: string[] }>(rig.exec, "local", helper, { cmd: "list", args: { identityId: ME } });
      assert.deepEqual(listed.unreadable, [NO_CWD]);
      const opens = (await readFile(openLog, "utf8")).split("\n").filter((line) => line.endsWith(`${OUTSIDE}.jsonl`));
      assert.equal(opens.length, 1, JSON.stringify(opens));
    } finally {
      await rig.cleanup();
      await rm(siteDir, { recursive: true, force: true });
    }
  });
});
