/**
 * 包含闭包 / 包含图的读取边界 —— 「源文件里写了一个根外路径，会不会让主进程去读它」。
 *
 * 冻结的断言：
 * - 根外目标（`../` 与绝对路径）在**读取之前**被拒绝：`read` 计数为 0，内容不进闭包；
 * - symlink / junction 指向根外：realpath 之后拒绝，同样不读；
 * - 正常的嵌套 `\input` / `\include` / `\import` / `\bibliography` 与环、深度上限不回归。
 *
 * 「不读」用注入的 deps 记账（真实临时目录 + 真实的 readFileSync，只多记一笔），
 * 不 mock 文件系统：假盘 prove 不了「真文件没被打开」。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildIncludeGraph,
  includeClosure,
  includeKey,
  realIncludeDeps,
  type IncludeDeps,
} from "./includes.ts";

/** 一份写进临时目录的项目；body 返回后整个目录删掉 */
function withTemp<T>(prefix: string, body: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 写一份文件（自动建目录） */
function write(dir: string, name: string, text: string): void {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
}

/** 真实 deps + 读取记账：谁被 `read` 过一目了然（size / exists 是元数据探测，不算读内容） */
function countingDeps(): { deps: IncludeDeps; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    deps: {
      ...realIncludeDeps,
      read: (path: string): string => {
        reads.push(resolve(path));
        return readFileSync(path, "utf8");
      },
    },
  };
}

const readNames = (reads: readonly string[], dir: string): string[] =>
  reads.map((path) => path.slice(dir.length + 1).replace(/\\/g, "/"));

describe("includeClosure —— 合法嵌套不回归", () => {
  test("input / include / import / bibliography 都进闭包，不撞上限", () => {
    withTemp("orbita-includes-legal-", (root) => {
      write(root, "main.tex", [
        "\\documentclass{article}",
        "\\input{sec/ch1}",
        "\\include{ch2}",
        "\\import{parts/}{p1}",
        "\\bibliography{refs}",
      ].join("\n"));
      write(root, "sec/ch1.tex", "\\section{One}\n");
      write(root, "ch2.tex", "\\section{Two}\n");
      write(root, "parts/p1.tex", "\\section{Part}\n");
      write(root, "refs.bib", "@article{a, title={A}}\n");

      const closure = includeClosure(join(root, "main.tex"), realIncludeDeps);
      assert.ok(closure !== null);
      assert.deepEqual(
        closure.files.map((path) => path.slice(root.length + 1).replace(/\\/g, "/")).sort(),
        ["ch2.tex", "main.tex", "parts/p1.tex", "refs.bib", "sec/ch1.tex"],
      );
      assert.equal(closure.truncated, false);
      assert.deepEqual(closure.outside, []);
    });
  });

  test("root 在子目录：项目目录当边界时 `\\input{../shared/pre}` 仍被读到", () => {
    withTemp("orbita-includes-subdir-", (root) => {
      write(root, "chapters/main.tex", "\\documentclass{article}\n\\input{../shared/pre}\n");
      write(root, "shared/pre.tex", "\\newcommand{\\x}{1}\n");
      const boundary = resolve(root);

      // 缺省边界（root 所在目录）会把它当根外——所以调用方要给项目目录 / 授权根
      const narrow = includeClosure(join(root, "chapters", "main.tex"), realIncludeDeps);
      assert.ok(narrow !== null);
      assert.deepEqual(narrow.outside, [join(root, "shared", "pre.tex")]);

      const closure = includeClosure(join(root, "chapters", "main.tex"), realIncludeDeps, boundary);
      assert.ok(closure !== null);
      assert.equal(closure.outside.length, 0);
      assert.ok(closure.files.some((path) => path === join(root, "shared", "pre.tex")));
      assert.equal(closure.truncated, false);
    });
  });

  test("环 A→B→A：文件各进一次，闭包终止", () => {
    withTemp("orbita-includes-cycle-", (root) => {
      write(root, "a.tex", "\\input{b}\n");
      write(root, "b.tex", "\\input{a}\n");
      const closure = includeClosure(join(root, "a.tex"), realIncludeDeps);
      assert.ok(closure !== null);
      assert.deepEqual(closure.files.map((path) => path.slice(root.length + 1)).sort(), ["a.tex", "b.tex"]);
    });
  });

  test("深度上限：到顶时还有没展开的一层就置 truncated（不静默）", () => {
    withTemp("orbita-includes-depth-", (root) => {
      for (let i = 0; i < 8; i += 1) write(root, `c${i}.tex`, `\\input{c${i + 1}}\n`);
      const closure = includeClosure(join(root, "c0.tex"), realIncludeDeps);
      assert.ok(closure !== null);
      // 深度 4：root + 4 层子文件
      assert.deepEqual(closure.files.map((path) => path.slice(root.length + 1)).sort(), [
        "c0.tex",
        "c1.tex",
        "c2.tex",
        "c3.tex",
        "c4.tex",
      ]);
      assert.equal(closure.truncated, true, "还有一层没展开，闭包不全");
    });
  });
});

describe("includeClosure —— 根外目标在读取前拒绝", () => {
  test("`../` 指向根外：read 计数为 0，内容不进闭包，记进 outside", () => {
    withTemp("orbita-includes-outside-", (root) => {
      const proj = join(root, "proj");
      const secret = join(root, "outside", "secret.tex");
      write(root, "outside/secret.tex", "\\section{SECRET-OUTSIDE}\n");
      write(proj, "main.tex", "\\documentclass{article}\n\\input{../outside/secret}\n\\input{../outside/secret}\n");
      const { deps, reads } = countingDeps();

      const closure = includeClosure(join(proj, "main.tex"), deps, proj);
      assert.ok(closure !== null);
      assert.deepEqual(closure.files, [join(proj, "main.tex")]);
      assert.deepEqual(closure.outside, [secret], "同一个根外目标只记一次");
      assert.equal(closure.truncated, true);
      assert.deepEqual(readNames(reads, root), ["proj/main.tex"], "根外文件一次也没被打开");
    });
  });

  test("绝对路径指向根外：同样不读", () => {
    withTemp("orbita-includes-abs-", (root) => {
      const proj = join(root, "proj");
      const secret = join(root, "outside", "secret.tex");
      write(root, "outside/secret.tex", "\\section{SECRET-ABS}\n");
      write(proj, "main.tex", `\\documentclass{article}\n\\input{${secret.replace(/\\/g, "/").replace(/\.tex$/, "")}}\n`);
      const { deps, reads } = countingDeps();

      const closure = includeClosure(join(proj, "main.tex"), deps, proj);
      assert.ok(closure !== null);
      assert.deepEqual(closure.outside, [secret]);
      assert.deepEqual(readNames(reads, root), ["proj/main.tex"]);
    });
  });

  test("symlink / junction 指向根外：realpath 之后拒绝（词法上看在根内）", (t) => {
    withTemp("orbita-includes-link-", (root) => {
      const proj = join(root, "proj");
      const link = join(proj, "link");
      write(root, "outside/linked.tex", "\\section{SECRET-LINK}\n");
      write(proj, "main.tex", "\\documentclass{article}\n\\input{link/linked}\n");
      try {
        // Windows 上目录 junction 不需要管理员权限；其它平台用目录符号链接
        symlinkSync(join(root, "outside"), link, process.platform === "win32" ? "junction" : "dir");
      } catch {
        t.skip("本机不允许建 symlink / junction");
        return;
      }
      const { deps, reads } = countingDeps();
      try {
        const closure = includeClosure(join(proj, "main.tex"), deps, proj);
        assert.ok(closure !== null);
        assert.deepEqual(closure.files, [join(proj, "main.tex")]);
        assert.deepEqual(closure.outside, [join(link, "linked.tex")], "记的是源文件里那条路径");
        assert.equal(closure.truncated, true);
        assert.deepEqual(readNames(reads, root), ["proj/main.tex"], "链接背后的内容一次也没被打开");
      } finally {
        // 先删链接本身，避免递归删除时顺着它跑到根外
        rmSync(link, { force: true });
      }
    });
  });

  test("root 本身在边界外：回 null（当作读不到，退回项目级）", () => {
    withTemp("orbita-includes-root-outside-", (root) => {
      const proj = join(root, "proj");
      mkdirSync(proj);
      write(root, "outside/main.tex", "\\documentclass{article}\n");
      const { deps, reads } = countingDeps();
      assert.equal(includeClosure(join(root, "outside", "main.tex"), deps, proj), null);
      assert.deepEqual(reads, []);
    });
  });
});

describe("buildIncludeGraph —— 根外目标不进图", () => {
  test("边记 target null、limits 记 outside，根外文件不建节点", () => {
    withTemp("orbita-includes-graph-outside-", (root) => {
      const proj = join(root, "proj");
      const secret = join(root, "outside", "secret.tex");
      write(root, "outside/secret.tex", "\\section{SECRET-GRAPH}\n");
      write(proj, "main.tex", "\\documentclass{article}\n\\input{../outside/secret}\n\\input{sec/ch1}\n");
      write(proj, "sec/ch1.tex", "\\section{One}\n");
      const { deps, reads } = countingDeps();

      const graph = buildIncludeGraph(proj, [join(proj, "main.tex")], deps);
      assert.deepEqual(
        [...graph.nodes.values()].map((node) => node.path.slice(proj.length + 1).replace(/\\/g, "/")).sort(),
        ["main.tex", "sec/ch1.tex"],
      );
      const main = graph.nodes.get(includeKey(join(proj, "main.tex")));
      assert.ok(main !== undefined);
      assert.deepEqual(
        main.includes.map((edge) => edge.target),
        [null, join(proj, "sec", "ch1.tex")],
      );
      assert.ok(
        graph.limits.some((limit) => limit.kind === "outside" && limit.at === secret),
        "根外目标要作为事实记下来",
      );
      assert.equal(graph.truncated, true);
      assert.ok(!reads.some((path) => resolve(path) === resolve(secret)), "根外文件没被读");
    });
  });

  test("环与深度上限仍照旧记进 limits（不回归）", () => {
    withTemp("orbita-includes-graph-limits-", (root) => {
      write(root, "a.tex", "\\input{b}\n");
      write(root, "b.tex", "\\input{a}\n");
      const graph = buildIncludeGraph(root, [join(root, "a.tex")]);
      assert.equal(graph.truncated, true);
      assert.deepEqual(graph.limits.map((limit) => limit.kind), ["cycle"]);
      assert.equal(graph.nodes.size, 2);
    });
  });
});
