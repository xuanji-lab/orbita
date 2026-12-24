/**
 * 助手的请求只走 stdin，不进命令行：命令行在服务器上对同机所有账号可见（ps / /proc/<pid>/cmdline），
 * 本机的 `ssh … <远端命令>` 也是同一串。请求里有人写的字（提示词、交接说明、留言、名字、工作区名）。
 *
 * 两层：
 * - 结构：助手认的每一个命令（从 HELPER_SOURCE 的命令表里现读，新加的命令自动进来）经 callHelper / followRequest
 *   发出去，执行器收到的命令串恰好是 `python3 "<路径>" --stdin`，一个字都不多；请求整份在 stdin 第一行，数据体跟在后面。
 * - 端到端：真 python3 跑真助手（测试台的本地 shell 扮演 ssh），起名 / 登记工作区 / 起回合 / 发留言 / 镜像推送
 *   走生产的调用点，人写的字到了该到的地方，执行器收到的每一条命令串里都没有它。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { followRequest } from "./follow.ts";
import { HELPER_SOURCE } from "./helper.ts";
import { callHelper, ensureHelper, helperCommand, helperRemotePath, helperSha } from "./helper-client.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";
import { assertNoRequestOnCommandLine, helperRequestOf, installFakeClaude, makeTestRig, relocateSystemDirs, testPersonId, waitFor } from "./test-rig.ts";
import { startTurn } from "./turns.ts";
import { addRemoteWorkspace } from "./workspaces.ts";

const SECRET = "不该出现在进程列表里的话 secret-7f3a";
const SID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

/** 助手命令表里的全部命令名，外加不在表里、单独分派的 follow 与 mirror-push */
function helperCommandNames(): string[] {
  const table = /commands = \{([\s\S]*?)\n {4}\}/.exec(HELPER_SOURCE)?.[1] ?? "";
  const names = [...table.matchAll(/"([a-z-]+)": cmd_/g)].map((match) => match[1] ?? "");
  return [...new Set([...names, "follow", "mirror-push"])].sort();
}

/** 秘密的几种常见编码：命令串里一个都不许有 */
function encodings(text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  return [text, bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex"), encodeURIComponent(text), JSON.stringify(text).slice(1, -1)];
}

function assertNoSecret(command: string, secret: string): void {
  for (const encoded of encodings(secret)) assert.ok(!command.includes(encoded), `command line carries the text: ${command.slice(0, 120)}`);
}

describe("助手的请求只走 stdin（结构）", () => {
  test("每一个助手命令：命令串恰好是 python3 \"<路径>\" --stdin；请求整份在 stdin 第一行，数据体跟在换行之后", async () => {
    const names = helperCommandNames();
    // 命令表读出来的得是真表：起回合、发留言、起名、推送都在里面
    for (const known of ["start", "note-post", "name-set", "workspace-add", "authorize-key", "mirror-push", "follow"]) assert.ok(names.includes(known), known);
    const path = helperRemotePath(helperSha());
    for (const cmd of names) {
      const seen: SshExecRequest[] = [];
      const exec: SshExecutor = (request) => {
        seen.push(request);
        return Promise.resolve({ code: 0, stdout: '{"ok":true,"data":null}\n', stderr: "", timedOut: false, spawnError: null });
      };
      const args = { prompt: SECRET, text: SECRET, name: SECRET, key: `ssh-ed25519 AAAA ${SECRET}` };
      const body = cmd === "mirror-push" ? `{"text":"${SECRET}"}\n{"n":2}\n` : undefined;
      await callHelper(exec, "dev@example.invalid", path, { cmd, args }, 30_000, body);
      assert.equal(seen.length, 1);
      const request = seen[0];
      assert.ok(request !== undefined);
      assert.equal(request.command, `python3 "${path}" --stdin`, cmd);
      assert.equal(request.command, helperCommand(path));
      assertNoSecret(request.command, SECRET);
      assertNoRequestOnCommandLine(request.command);
      assert.deepEqual(helperRequestOf(request), { cmd, args }, cmd);
      const stdin = request.stdin ?? "";
      assert.equal(stdin.slice(stdin.indexOf("\n") + 1), body ?? "", `${cmd}: 数据体紧跟请求那一行`);
    }
    // follow 走流式执行器，同一个口径
    const follow = followRequest(path, { sessionId: SID, offset: 7, extra: { mirror: SECRET } });
    assert.equal(follow.command, helperCommand(path));
    assertNoSecret(follow.command, SECRET);
    assert.deepEqual(helperRequestOf(follow), { cmd: "follow", args: { sessionId: SID, offset: 7, mirror: SECRET } });
  });

  test("测试台的守门：请求放进命令行（老客户端的调法）当场抛", () => {
    const path = helperRemotePath(helperSha());
    const old = Buffer.from(JSON.stringify({ cmd: "start", args: { prompt: SECRET } }), "utf8").toString("base64url");
    assert.throws(() => assertNoRequestOnCommandLine(`python3 "${path}" '${old}'`));
    assert.throws(() => assertNoRequestOnCommandLine(`python3 "${path}" --stdin '${old}'`));
    assertNoRequestOnCommandLine(`python3 "${path}" --stdin`);
    assertNoRequestOnCommandLine(`test -f "${path}"`);
  });

  test("改了取参方式 = 新的助手文件名：服务器上老客户端用的旧文件原样留着，新客户端传自己那一份", async () => {
    const rig = await makeTestRig();
    try {
      const oldSource = HELPER_SOURCE.replace("MAX_REQUEST_LINE = 1048576", "MAX_REQUEST_LINE = 1048575");
      assert.notEqual(oldSource, HELPER_SOURCE);
      const oldPath = await ensureHelper(rig.exec, "local", oldSource);
      const newPath = await ensureHelper(rig.exec, "local");
      assert.notEqual(oldPath, newPath);
      assert.equal(newPath, helperRemotePath(helperSha(HELPER_SOURCE)));
      const bin = join(rig.home, ".orbita-shared", "bin");
      const files = (await readdir(bin)).sort();
      assert.deepEqual(files, [`helper-${helperSha(oldSource).slice(0, 12)}.py`, `helper-${helperSha().slice(0, 12)}.py`].sort());
      // 底座把写死的系统目录换到了 sysroot 下（见 TestRig.sysroot），其余逐字节相同
      assert.equal(await readFile(join(bin, `helper-${helperSha(oldSource).slice(0, 12)}.py`), "utf8"), relocateSystemDirs(oldSource, rig.sysroot));
    } finally {
      await rig.cleanup();
    }
  });
});

describe("助手的请求只走 stdin（端到端，真 python3）", () => {
  test("起名、登记工作区、起回合、发留言、镜像推送：人写的字都到了，执行器收到的命令串里一个都没有", async () => {
    const rig = await makeTestRig({ FAKE_CLAUDE_SLEEP: "0" });
    const seen: SshExecRequest[] = [];
    const exec: SshExecutor = (request): Promise<SshExecResult> => {
      seen.push(request);
      return rig.exec(request);
    };
    const me = testPersonId("e");
    const sam = testPersonId("f");
    const myName = "看不见的名字";
    const wsName = "看不见的工作区";
    const prompt = `${SECRET}：交接说明，接着把登录页修完`;
    const noteText = `${SECRET}：消融我来跑`;
    const pushed = `{"kind":"user","text":"${SECRET}"}\n`;
    try {
      const helperPath = await ensureHelper(exec, "local");
      await callHelper(exec, "local", helperPath, { cmd: "name-set", args: { identityId: me, name: myName } });
      await callHelper(exec, "local", helperPath, { cmd: "name-set", args: { identityId: sam, name: "Sam" } });
      const workDir = join(rig.root, "proj");
      await mkdir(workDir, { recursive: true });
      const ws = await addRemoteWorkspace(exec, "local", { dir: workDir, name: wsName, identityId: me });

      // 起回合（交接也走这一条：chat.send → startTurn）：提示词经 payload 文件进了 claude 的 stdin
      const record = join(rig.root, "claude-record.txt");
      const claudePath = await installFakeClaude(rig, record);
      const started = await startTurn(exec, "local", { dir: workDir, sessionId: SID, prompt, claudePath, identityId: me });
      assert.ok(started.started);
      await waitFor(async () => (await readFile(`${record}.stdin`, "utf8").catch(() => "")) === prompt, 5000, "假 claude 收到提示词");
      assert.ok(!(await readFile(record, "utf8")).includes(SECRET), "提示词不进 claude 的 argv");
      // runs/<会话>/<回合>.json 照旧记着提示词（只有共享账号读得到，这是有意的）
      const runFile = JSON.parse(await readFile(join(rig.home, ".orbita-shared", "runs", SID, `${started.turnId}.json`), "utf8")) as { prompt?: string };
      assert.equal(runFile.prompt, prompt);

      // 发留言：list 带回来的正文就是发出去的那句
      await callHelper(exec, "local", helperPath, { cmd: "note-post", args: { identityId: me, workspaceId: ws.id, to: sam, text: noteText, about: null } });
      const listed = await callHelper<{ me: { name: string }; notes: { items?: { text: string }[] } }>(exec, "local", helperPath, {
        cmd: "list",
        args: { identityId: me },
      });
      assert.equal(listed.me.name, myName);
      assert.deepEqual(listed.notes.items?.map((item) => item.text), [noteText]);

      // 镜像推送：数据体跟在请求行之后，一个字节不差落进副本
      const linkId = "lk-0123456789abcdef";
      await callHelper(exec, "local", helperPath, { cmd: "mirror-link", args: { linkId, cloudWorkspaceId: ws.id, identityId: me, client: { name: "orbita", version: "0.0.0-test" } } });
      const item = {
        sessionId: SID,
        op: "append",
        expect: { generation: 0, bytes: 0 },
        length: Buffer.byteLength(pushed),
        sha256: createHash("sha256").update(pushed).digest("hex"),
        source: { bytes: Buffer.byteLength(pushed), anchor: "0".repeat(64) },
        title: SECRET,
        createdAt: 5,
      };
      const reply = await callHelper<{ results: { ok: boolean; meta: { generation: number } }[] }>(
        exec,
        "local",
        helperPath,
        { cmd: "mirror-push", args: { linkId, identityId: me, running: [], items: [item] } },
        30_000,
        pushed,
      );
      const result = reply.results[0];
      assert.equal(result?.ok, true);
      const copy = join(rig.home, ".orbita-shared", "mirrors", linkId, "sessions", `${SID}.g${String(result?.meta.generation)}.jsonl`);
      assert.equal(await readFile(copy, "utf8"), pushed);

      // 执行器收到的每一条命令串：都过测试台的形状守门，且一个人写的字都没有
      assert.ok(seen.length >= 8);
      for (const request of seen) {
        assertNoRequestOnCommandLine(request.command);
        for (const secret of [SECRET, myName, wsName]) assertNoSecret(request.command, secret);
      }
      assert.ok(seen.some((request) => helperRequestOf(request)?.cmd === "start"));
      assert.ok(seen.some((request) => helperRequestOf(request)?.cmd === "note-post"));
      assert.ok(seen.some((request) => helperRequestOf(request)?.cmd === "mirror-push"));
    } finally {
      await rig.cleanup();
    }
  });
});
