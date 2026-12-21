/**
 * 主文件解析与配方的回归网 —— 每个用例在临时目录里造一个真项目（真 fs，
 * 不注入假依赖）：解析逻辑的价值全在「磁盘上到底有什么」与优先级上，
 * 用假 fs 测只会测到我们自己的假设。
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  detectEngine,
  expandRecipe,
  parseMagicComments,
  parseProjectConfig,
  resolveLatexPlan,
  splitOptions,
} from "./resolve.ts";

const roots: string[] = [];

/** 造一个项目目录：files 的 key 是相对路径 */
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "orbita-latex-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, "utf8");
  }
  return root;
}

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("parseMagicComments", () => {
  test("头部注释块里的三项都认", () => {
    const magic = parseMagicComments(
      [
        "% !TEX program = xelatex",
        "% !TeX root = ../thesis.tex",
        '% !TEX options = -shell-escape -jobname="my paper"',
        "\\documentclass{article}",
      ].join("\n"),
    );
    assert.equal(magic.program, "xelatex");
    assert.equal(magic.root, "../thesis.tex");
    assert.deepEqual(magic.options, ["-shell-escape", "-jobname=my paper"]);
  });

  test("第一行有内容的非注释行之后就不再扫（正文里的 % !TEX 是注释，不是指令）", () => {
    const magic = parseMagicComments(["\\documentclass{article}", "% !TEX program = lualatex"].join("\n"));
    assert.equal(magic.program, null);
  });

  test("头部空行不终止扫描；认不出的 program 当没写", () => {
    const magic = parseMagicComments(["\n\n% !TEX program = latex", "% !TEX root = main.tex"].join("\n"));
    assert.equal(magic.program, null);
    assert.equal(magic.root, "main.tex");
  });
});

describe("parseProjectConfig / splitOptions", () => {
  test("坏值逐项丢弃，好值保留", () => {
    const config = parseProjectConfig({
      main: "paper.tex",
      engine: "xelatex",
      outDir: 42,
      args: ["-quiet", 7, ""],
      recipe: "not-an-array",
    });
    assert.deepEqual(config, { roots: [], main: "paper.tex", engine: "xelatex", args: ["-quiet"] });
  });

  test("引号包住的片段算一个参数", () => {
    assert.deepEqual(splitOptions("-a -b='x y' -c"), ["-a", "-b=x y", "-c"]);
  });

  test("compileOnSave 只认布尔：字符串 true / 数字 1 当作没写", () => {
    assert.equal(parseProjectConfig({ compileOnSave: true }).compileOnSave, true);
    assert.equal(parseProjectConfig({ compileOnSave: false }).compileOnSave, false);
    assert.equal(parseProjectConfig({ compileOnSave: "true" }).compileOnSave, undefined);
    assert.equal(parseProjectConfig({}).compileOnSave, undefined);
  });
});

describe("resolveLatexPlan —— 主文件", () => {
  test("目录里有 main.tex 就用它，默认引擎 pdf", () => {
    const dir = project({ "main.tex": "\\documentclass{article}\\begin{document}hi\\end{document}" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.mainName, "main.tex");
    assert.equal(plan.dir, resolve(dir));
    assert.equal(plan.engine, "pdf");
    assert.equal(plan.engineSource, "auto");
    assert.deepEqual(plan.argv, [
      "-pdf",
      "-interaction=nonstopmode",
      "-file-line-error",
      "-synctex=1",
      `-outdir=${join(resolve(dir), "build")}`,
      "main.tex",
    ]);
  });

  test("没有 main.tex 但只有一个 .tex：用它", () => {
    const dir = project({ "paper.tex": "\\documentclass{article}" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status === "ok") assert.equal(plan.mainName, "paper.tex");
  });

  test("多个候选且没有 main.tex：no-main-file 并带候选清单", () => {
    const dir = project({ "a.tex": "a", "b.tex": "b" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "no-main-file");
    if (plan.status !== "no-main-file") return;
    assert.deepEqual(plan.candidates, ["a.tex", "b.tex"]);
    assert.match(plan.detail, /pass main/);
  });

  test("显式 main 不存在时不悄悄回落到 main.tex", () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    const plan = resolveLatexPlan(dir, { main: "paper.tex" });
    assert.equal(plan.status, "no-main-file");
    if (plan.status === "no-main-file") assert.match(plan.detail, /does not exist/);
  });

  test("显式 main 必须是 .tex", () => {
    const dir = project({ "main.tex": "\\documentclass{article}", "notes.txt": "hi" });
    const plan = resolveLatexPlan(dir, { main: "notes.txt" });
    assert.equal(plan.status, "no-main-file");
    if (plan.status === "no-main-file") assert.match(plan.detail, /must be a \.tex file/);
  });

  test(".orbita/latex.json 的 main 优先于 main.tex", () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      "paper.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ main: "paper.tex" }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status === "ok") assert.equal(plan.mainName, "paper.tex");
  });
});

describe("resolveLatexPlan —— 引擎", () => {
  test("正文有中文 → xelatex", () => {
    const dir = project({ "main.tex": "\\documentclass{article}\\begin{document}你好\\end{document}" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status === "ok") {
      assert.equal(plan.engine, "xelatex");
      assert.equal(plan.argv[0], "-xelatex");
    }
  });

  test("ctex 宏包 / ctexart 文档类都算 CJK 信号", () => {
    assert.equal(detectEngine("\\usepackage[UTF8]{ctex}"), "xelatex");
    assert.equal(detectEngine("\\documentclass{ctexart}"), "xelatex");
    assert.equal(detectEngine("\\documentclass{article}"), "pdf");
  });

  test("只出现在注释里的中文不换引擎", () => {
    assert.equal(detectEngine("% 这是一份英文论文的注释\n\\documentclass{article}"), "pdf");
  });

  test("优先级：请求 > magic > 项目配置 > 自动", () => {
    const dir = project({
      "main.tex": "% !TEX program = lualatex\n\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ engine: "xelatex" }),
    });
    const automatic = resolveLatexPlan(dir, {});
    assert.equal(automatic.status, "ok");
    if (automatic.status === "ok") {
      assert.equal(automatic.engine, "lualatex");
      assert.equal(automatic.engineSource, "magic");
    }
    const explicit = resolveLatexPlan(dir, { engine: "pdf" });
    if (explicit.status === "ok") {
      assert.equal(explicit.engine, "pdf");
      assert.equal(explicit.engineSource, "request");
    }
  });

  test("没有 magic 时项目配置的 engine 生效", () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ engine: "xelatex" }),
    });
    const plan = resolveLatexPlan(dir, {});
    if (plan.status === "ok") {
      assert.equal(plan.engine, "xelatex");
      assert.equal(plan.engineSource, "config");
    }
  });
});

describe("resolveLatexPlan —— magic root", () => {
  test("root 改变主文件与工作目录", () => {
    const dir = project({
      "main.tex": "\\documentclass{book}\\begin{document}\\input{sections/one}\\end{document}",
      "sections/one.tex": "% !TEX root = ../main.tex\nSome text.",
    });
    // 面板 / agent 报「我在编这个子文件」：它的 % !TEX root 指回主文件
    const plan = resolveLatexPlan(join(dir, "sections"), { file: "one.tex", boundary: [dir] });
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.mainPath, join(resolve(dir), "main.tex"));
    assert.equal(plan.dir, resolve(dir));
    assert.equal(plan.mainName, "main.tex");
  });

  test("root 指向不存在的文件：no-main-file，不瞎编一个主文件", () => {
    const dir = project({ "one.tex": "% !TEX root = ../gone.tex\n\\documentclass{article}" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "no-main-file");
    if (plan.status === "no-main-file") assert.match(plan.detail, /does not exist/);
  });
});

describe("argv 配方", () => {
  test("outDir 与 args 进默认命令", () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ outDir: "out", args: ["-quiet"] }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.outDir, join(resolve(dir), "out"));
    // 默认参数 → args → 主文件名
    assert.deepEqual(plan.argv.slice(-3), [`-outdir=${join(resolve(dir), "out")}`, "-quiet", "main.tex"]);
    assert.equal(plan.argv[0], "-pdf");
  });

  test("recipe[0] 是可执行文件，其余是参数，占位符只展开在参数里", () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({
        recipe: ["latexmk", "-xelatex", "-outdir=%OUTDIR%", "%DIR%/%DOCFILE%", "%DOC%"],
      }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.command, "latexmk");
    assert.deepEqual(plan.argv, [
      "-xelatex",
      `-outdir=${join(resolve(dir), "build")}`,
      `${resolve(dir)}/main.tex`,
      "main",
    ]);
  });

  test("recipe 不给可执行文件的位置时只看第一个 token（不当整条给 latexmk）", () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ recipe: ["xelatex", "-interaction=nonstopmode", "%DOCFILE%"] }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.command, "xelatex");
    assert.deepEqual(plan.argv, ["-interaction=nonstopmode", "main.tex"]);
  });

  test("recipeId 展开成多步链：索引配方 = latexmk → makeindex → latexmk", () => {
    const dir = project({
      "main.tex": ["% !TEX program = pdflatex", "\documentclass{article}"].join("\n"),
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "main.tex", recipeId: "latexmk-makeindex", jobname: "paper" }],
        activeRoot: "main.tex",
      }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    // 菜单明选的预设压过 magic：chip 上写着 xelatex，跑的就该是 xelatex
    assert.equal(plan.engine, "xelatex");
    assert.equal(plan.preset?.id, "latexmk-makeindex");
    assert.equal(plan.cleanable, true);
    assert.deepEqual(
      plan.steps.map((step) => step.tool),
      ["latexmk", "makeindex", "latexmk"],
    );
    // %OUTREL% 是相对主文件目录的产物目录（makeindex 拒绝绝对输出路径）；
    // %JOB% 跟 jobname 走（.idx / .ind 都叫 paper.*）
    assert.deepEqual(plan.steps[1]?.argv, ["-o", "build/paper.ind", "build/paper.idx"]);
    assert.equal(plan.steps[0]?.argv[0], "-xelatex");
    // 回执的 command 是最后一步（真正写 PDF 的那趟）
    assert.equal(plan.command, null);
    assert.deepEqual(plan.argv, plan.steps[2]?.argv);
  });

  test("手写链不可清理，且 biber 拿的是 jobname", () => {
    const dir = project({
      "main.tex": "\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "main.tex", recipeId: "manual-xelatex-biber", jobname: "thesis" }],
        activeRoot: "main.tex",
      }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.cleanable, false);
    assert.deepEqual(
      plan.steps.map((step) => step.tool),
      ["xelatex", "biber", "xelatex", "xelatex"],
    );
    assert.deepEqual(plan.steps[1]?.argv, ["--output-directory=build", "thesis"]);
    assert.equal(plan.command, "xelatex");
  });

  test("单次编译的 %ENGINE% 跟这次解析出的引擎（magic 说了 lualatex）", () => {
    const dir = project({
      "main.tex": ["% !TEX program = lualatex", "\documentclass{article}"].join("\n"),
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "main.tex", recipeId: "single-pass" }],
        activeRoot: "main.tex",
      }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.engine, "lualatex");
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0]?.tool, "lualatex");
    assert.equal(plan.steps[0]?.command, "lualatex");
    assert.equal(plan.cleanable, false);
  });

  test("未知 recipeId 按没有预设处理（不猜一条近似的链）", () => {
    const dir = project({
      "main.tex": "\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "main.tex", recipeId: "deleted-preset" }],
        activeRoot: "main.tex",
      }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.equal(plan.preset, null);
    assert.equal(plan.steps.length, 1);
    assert.equal(plan.steps[0]?.tool, "latexmk");
    assert.equal(plan.cleanable, true);
  });

  test("默认命令没有可执行文件覆盖（command = null，用探测到的 latexmk）", () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status === "ok") assert.equal(plan.command, null);
  });

  test("%OUTREL% 是相对主文件目录的产物目录，%JOB% 缺省同 %DOC%", () => {
    const dir = project({
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "sub/main.tex", recipeId: "latexmk-makeindex", outDir: "out/build" }],
        activeRoot: "sub/main.tex",
      }),
      "sub/main.tex": "\documentclass{article}",
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    // 产物目录相对**主文件所在目录**（sub/），不是项目目录
    assert.deepEqual(plan.steps[1]?.argv, ["-o", "out/build/main.ind", "out/build/main.idx"]);
  });

  test("占位符展开不认识的 %FOO% 原样保留", () => {
    assert.deepEqual(expandRecipe(["%DOC%.pdf", "%FOO%"], { doc: "main", docfile: "main.tex", dir: "/p", outdir: "/p/build" }), [
      "main.pdf",
      "%FOO%",
    ]);
  });
});

describe("信任闸的事实（spawn 前拒绝的东西在计划里就标出来）", () => {
  test("安全排版旗标不拒：magic options 原样进 argv，unsafeArgs 为空", () => {
    const dir = project({
      "main.tex": [
        "% !TEX options = -interaction=batchmode -file-line-error -halt-on-error -no-shell-escape -synctex=1",
        "\\documentclass{article}",
      ].join("\n"),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.deepEqual(plan.unsafeArgs, []);
    const argv = plan.argv.join(" ");
    for (const flag of ["-interaction=batchmode", "-file-line-error", "-halt-on-error", "-no-shell-escape", "-synctex=1"]) {
      assert.ok(argv.includes(flag), `安全旗标 ${flag} 不该被丢掉`);
    }
  });

  test("危险的 magic options 逐项标出来源与规则", () => {
    const dir = project({
      "main.tex": "% !TEX options = -shell-escape -jobname=evil\n\\documentclass{article}",
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.deepEqual(plan.unsafeArgs, [
      { source: "magic-options", token: "-shell-escape", rule: "shell-escape" },
      { source: "magic-options", token: "-jobname=evil", rule: "job-name" },
    ]);
  });

  test("config.args 的 -outdir / -e / -cd / -usepretex 都被拒（描述项目时仍能解析 root）", () => {
    const dir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({
        args: ["-outdir=elsewhere", "-e=print 1", "-cd", "-usepretex", "-auxdir=x"],
      }),
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.deepEqual(
      plan.unsafeArgs.map((entry) => [entry.token, entry.rule]),
      [
        ["-outdir=elsewhere", "output-dir"],
        ["-e=print 1", "perl-eval"],
        ["-cd", "change-dir"],
        ["-usepretex", "pretex"],
        ["-auxdir=x", "aux-dir"],
      ],
    );
  });

  test("白名单之外的新旗标一律不认（不靠黑名单追新旗标）", () => {
    const dir = project({
      "main.tex": "% !TEX options = -frobnicate\n\\documentclass{article}",
    });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status !== "ok") return;
    assert.deepEqual(plan.unsafeArgs, [
      { source: "magic-options", token: "-frobnicate", rule: "not-allowed" },
    ]);
  });

  test("内置配方不需要确认；自定义 recipe 需要确认", () => {
    const presetDir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({
        roots: [{ path: "main.tex", recipeId: "latexmk-xelatex" }],
        activeRoot: "main.tex",
      }),
    });
    const presetPlan = resolveLatexPlan(presetDir, {});
    assert.equal(presetPlan.status, "ok");
    if (presetPlan.status === "ok") {
      assert.equal(presetPlan.requiresRecipeConfirmation, false);
      assert.equal(presetPlan.unsafeArgs.length, 0);
    }

    const customDir = project({
      "main.tex": "\\documentclass{article}",
      ".orbita/latex.json": JSON.stringify({ recipe: ["latexmk", "-xelatex", "%DOCFILE%"] }),
    });
    const customPlan = resolveLatexPlan(customDir, {});
    assert.equal(customPlan.status, "ok");
    if (customPlan.status === "ok") assert.equal(customPlan.requiresRecipeConfirmation, true);
  });

  test("默认链不需要确认（没有 recipe 也没有配方预设）", () => {
    const dir = project({ "main.tex": "\\documentclass{article}" });
    const plan = resolveLatexPlan(dir, {});
    assert.equal(plan.status, "ok");
    if (plan.status === "ok") assert.equal(plan.requiresRecipeConfirmation, false);
  });
});
