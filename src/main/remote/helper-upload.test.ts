import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { ensureHelper } from "./helper-client.ts";
import type { SshExecRequest, SshExecResult, SshExecutor } from "./ssh-exec.ts";

const okResult = (code: number): SshExecResult => ({ code, stdout: "", stderr: "", timedOut: false, spawnError: null });

/** 假的几台电脑：每台一份文件表；上传慢一拍，好让一起发起的几次真的重叠 */
function fakeComputers(): { exec: SshExecutor; uploads: SshExecRequest[]; files: Map<string, Set<string>> } {
  const files = new Map<string, Set<string>>();
  const uploads: SshExecRequest[] = [];
  const exec: SshExecutor = async (request) => {
    const have = files.get(request.target) ?? new Set<string>();
    files.set(request.target, have);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const probe = /^test -f "(.+)"$/.exec(request.command);
    if (probe !== null) return okResult(have.has(probe[1] ?? "") ? 0 : 1);
    const upload = /cat > "(.+)" && mv "(.+)" "(.+)"$/.exec(request.command);
    if (upload !== null) {
      uploads.push(request);
      await new Promise((resolve) => setTimeout(resolve, 20));
      have.add(upload[3] ?? "");
      return okResult(0);
    }
    return okResult(127);
  };
  return { exec, uploads, files };
}

describe("ensureHelper：两次上传不相撞", () => {
  it("一起发起的十二次只传一次，全都拿到同一个路径", async () => {
    const { exec, uploads } = fakeComputers();
    const paths = await Promise.all(Array.from({ length: 12 }, () => ensureHelper(exec, "box", "print('a')\n")));
    strictEqual(uploads.length, 1);
    strictEqual(new Set(paths).size, 1);
  });
  it("传完之后再要：查到在，不再传", async () => {
    const { exec, uploads } = fakeComputers();
    await ensureHelper(exec, "box", "print('b')\n");
    await ensureHelper(exec, "box", "print('b')\n");
    strictEqual(uploads.length, 1);
  });
  it("两台电脑互不等：各传各的，同时在传", async () => {
    const { exec, uploads } = fakeComputers();
    let inFlight = 0;
    let most = 0;
    const counting: SshExecutor = async (request) => {
      const upload = request.command.includes("cat >");
      if (upload) most = Math.max(most, ++inFlight);
      try {
        return await exec(request);
      } finally {
        if (upload) inFlight -= 1;
      }
    };
    await Promise.all([ensureHelper(counting, "box-a", "print('c')\n"), ensureHelper(counting, "box-b", "print('c')\n")]);
    deepStrictEqual(uploads.map((request) => request.target).sort(), ["box-a", "box-b"]);
    strictEqual(most, 2);
  });
  it("临时名带随机数：同一毫秒里起的两次也不一样", async () => {
    const temps: string[] = [];
    const recording: SshExecutor = async (request) => {
      const match = /cat > "(.+?)"/.exec(request.command);
      if (match !== null) temps.push(match[1] ?? "");
      return okResult(request.command.startsWith("test -f") ? 1 : 0);
    };
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await Promise.all([ensureHelper(recording, "one", "x\n"), ensureHelper(recording, "two", "x\n")]);
    } finally {
      Date.now = realNow;
    }
    strictEqual(temps.length, 2);
    notStrictEqual(temps[0], temps[1]);
    ok(temps.every((temp) => /\.[0-9a-f]{16}\.tmp$/.test(temp)), temps.join(" "));
  });
  it("一次失败不粘住：下一次重新查、重新传", async () => {
    let fail = true;
    let uploads = 0;
    const flaky: SshExecutor = async (request) => {
      if (request.command.startsWith("test -f")) return okResult(1);
      uploads += 1;
      if (fail) return { ...okResult(1), stderr: "disk full" };
      return okResult(0);
    };
    await ensureHelper(flaky, "box", "y\n").then(
      () => ok(false, "should fail"),
      () => undefined,
    );
    fail = false;
    await ensureHelper(flaky, "box", "y\n");
    strictEqual(uploads, 2);
  });
});
