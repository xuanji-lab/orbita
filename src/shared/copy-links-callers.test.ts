import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { readSourceAsync } from "./source-text.test-util.ts";

const REPO = join(import.meta.dirname, "..", "..");
const CLOUD_MIRROR = "src/shared/cloud-mirror.ts";

/**
 * 「这条会话的副本在哪」只有 copyLinksOf 一处回答。isMirroredSession 只说一条关联按自己的规矩收不收它，
 * mirrorWorkspaceOf 只说它归哪个本机工作区；单独拿它们判「共享着没有 / 在哪条」，同处两条、停止共享中、
 * 单独共享后又留在本地这几种就会与上传侧说的不一样（第三、四轮几次都是这样漏的）
 */
const ALLOWED: Record<string, readonly string[]> = {
  isMirroredSession: ["isMirroredSession", "copyLinksOf"],
  mirrorWorkspaceOf: ["mirrorWorkspaceOf", "copyLinksOf", "ownLinks"],
};

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") out.push(...(await sources(path)));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test(-util)?\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

const repoPath = (path: string): string => relative(REPO, path).split(sep).join("/");

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** 每一处出现所在的最近一个 function 声明 */
function enclosing(text: string, name: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(new RegExp(`\\b${name}\\b`, "g"))) {
    const before = text.slice(0, match.index);
    const fn = [...before.matchAll(/\bfunction\s+(\w+)/g)].at(-1)?.[1] ?? "(top level)";
    const declaring = text.slice(match.index - "function ".length, match.index) === "function ";
    out.push(declaring ? name : fn);
  }
  return out;
}

describe("「副本在哪」只问 copyLinksOf：调用方清单", () => {
  test("isMirroredSession / mirrorWorkspaceOf 出了 cloud-mirror.ts 一处都不许用；在里面只有清单上的函数用", async () => {
    const files = await sources(join(REPO, "src"));
    const users = new Map<string, string[]>();
    for (const path of files) {
      const text = withoutComments(await readSourceAsync(path));
      for (const name of Object.keys(ALLOWED)) {
        if (new RegExp(`\\b${name}\\b`).test(text)) users.set(name, [...(users.get(name) ?? []), repoPath(path)]);
      }
    }
    for (const name of Object.keys(ALLOWED)) {
      assert.deepEqual(users.get(name), [CLOUD_MIRROR], `${name} 只在 ${CLOUD_MIRROR} 里用；别处问「共享着没有 / 在哪」走 copyLinksOf / copyLinkOfView`);
    }
    const own = withoutComments(await readSourceAsync(join(REPO, CLOUD_MIRROR)));
    for (const [name, allowed] of Object.entries(ALLOWED)) {
      const strays = enclosing(own, name).filter((fn) => !allowed.includes(fn));
      assert.deepEqual(strays, [], `${CLOUD_MIRROR} 里 ${name} 只给 ${allowed.join(" / ")} 用`);
    }
    assert.equal(enclosing(own, "isMirroredSession").filter((fn) => fn === "copyLinksOf").length, 2, "copyLinksOf 里单独共享与工作区两条各问一次");
  });

  test("界面的关联视图换成 copyLinksOf 的样子只经 copyLinkOfView：别处不手拼 pendingUnlink（漏了 computerId / cloudWorkspaceId 就认不出同一处）", async () => {
    const files = await sources(join(REPO, "src"));
    const manual: string[] = [];
    for (const path of files) {
      const text = withoutComments(await readSourceAsync(path));
      if (/pendingUnlink:\s*[\w.?]+\.state\s*===\s*["']pending-unlink["']/.test(text)) manual.push(repoPath(path));
    }
    assert.deepEqual(manual, [CLOUD_MIRROR]);
  });

  test("自检：清单认得出新的调用方", () => {
    const sample = withoutComments(`export function copyLinksOf() { isMirroredSession(a); }\nexport function sneaky() { return isMirroredSession(b) && mirrorWorkspaceOf(c); }\n// isMirroredSession in a comment\n`);
    assert.deepEqual(enclosing(sample, "isMirroredSession"), ["copyLinksOf", "sneaky"]);
    assert.deepEqual(enclosing(sample, "mirrorWorkspaceOf"), ["sneaky"]);
  });
});
