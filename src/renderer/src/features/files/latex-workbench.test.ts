/**
 * 编译条纯逻辑的账：状态推导、PDF 过期判定、问题分组（含缺宏包识别）。
 * 夹具用 TeX 的真实日志写法（`! LaTeX Error: File \`ctexart.cls' not found.`），
 * 不是编造的占位串。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LatexIssue, LatexStatus } from "../../../../shared/latex.ts";
import {
  cleanAvailable,
  compileErrorKind,
  currentRecipeId,
  dirOfFile,
  engineLabel,
  formatDuration,
  formatElapsed,
  groupLatexIssues,
  isFailedStatus,
  issueLocation,
  latexBarState,
  missingPackageOf,
  packageLabel,
  packageNoteKind,
  pdfStale,
  pdfStillCurrent,
  shortcutLabel,
  silentHintMinutes,
  successStatus,
} from "./latex-workbench.ts";
import { zh } from "../../messages-zh.ts";
import { en } from "../../messages-en.ts";

const issue = (kind: LatexIssue["kind"], file: string | null, line: number | null, message: string): LatexIssue => ({
  kind,
  file,
  line,
  message,
});

describe("silentHintMinutes —— 安静很久只是一句提示", () => {
  test("不到 300 秒不提示（299 秒也是编译中）", () => {
    assert.equal(silentHintMinutes(null), null);
    assert.equal(silentHintMinutes(0), null);
    assert.equal(silentHintMinutes(299_999), null);
  });

  test("到 300 秒提示「5 分钟」，超过按分钟向下取整", () => {
    assert.equal(silentHintMinutes(300_000), 5);
    assert.equal(silentHintMinutes(359_999), 5);
    assert.equal(silentHintMinutes(600_000), 10);
  });
});

describe("latexBarState", () => {
  const base: {
    running: boolean;
    lastStatus: LatexStatus | null;
    stale: boolean;
    hasPdf: boolean;
    lastPdfFresh: boolean;
    lastFinishedAt: number | null;
    sourceModifiedAt: number | null;
  } = {
    running: false,
    lastStatus: null,
    stale: false,
    hasPdf: true,
    // 正常的成功编译会写出新 PDF；「无事可做」那一类才为 false
    lastPdfFresh: true,
    lastFinishedAt: null,
    sourceModifiedAt: null,
  };

  test("running 压过一切（编译中按钮是取消）", () => {
    assert.equal(latexBarState({ ...base, running: true, lastStatus: "compile-error", stale: true }), "running");
  });

  test("还没编过、PDF 是最新的 → idle", () => {
    assert.equal(latexBarState(base), "idle");
  });

  test("源码比 PDF 新 → dirty（唯一的 accent 主操作）", () => {
    assert.equal(latexBarState({ ...base, stale: true }), "dirty");
  });

  test("成功且仍是最新的 → success", () => {
    assert.equal(latexBarState({ ...base, lastStatus: "ok" }), "success");
    assert.equal(latexBarState({ ...base, lastStatus: "warning-only" }), "success");
  });

  test("成功之后又改了源码 → dirty（success 让位给脏）", () => {
    assert.equal(latexBarState({ ...base, lastStatus: "ok", stale: true }), "dirty");
  });

  test("失败（含超时 / 没装 / 找不到主文件）→ error，即使源码也更新", () => {
    for (const status of ["compile-error", "timeout", "not-installed", "no-main-file", "root-outside-workspace"] as const) {
      assert.equal(latexBarState({ ...base, lastStatus: status, stale: true }), "error");
      assert.equal(isFailedStatus(status), true);
    }
    assert.equal(isFailedStatus("cancelled"), false);
  });

  test("取消不算失败：没有 PDF 时回 dirty（按钮继续可编）", () => {
    assert.equal(latexBarState({ ...base, lastStatus: "cancelled", stale: true, hasPdf: false }), "dirty");
    assert.equal(latexBarState({ ...base, lastStatus: "cancelled", hasPdf: true }), "idle");
  });

  /**
   * D4 的真机现场：用同样内容覆盖 main.tex（mtime 变新）后再编，latexmk 说
   * `Nothing to do`、不重写 PDF（pdfFresh=false）。条上必须说「已是最新」，不是脏。
   */
  const upToDate = {
    ...base,
    stale: true,
    lastStatus: "ok" as const,
    lastPdfFresh: false,
    lastFinishedAt: 10_000,
    // 覆盖发生在编译之前：源码 mtime 早于编译结束
    sourceModifiedAt: 9_000,
  };

  test("编译成功且 latexmk 说无事可做 → 当前（idle），不是脏", () => {
    assert.equal(latexBarState(upToDate), "idle");
    assert.equal(latexBarState({ ...upToDate, lastStatus: "warning-only" }), "idle");
  });

  test("那次编译之后又改了源码、没有重编 → 仍是脏（不拿旧定论冒充当前）", () => {
    assert.equal(latexBarState({ ...upToDate, sourceModifiedAt: 11_000 }), "dirty");
    // 不知道源码 mtime 时宁可报脏，也不假报「已是最新」
    assert.equal(latexBarState({ ...upToDate, sourceModifiedAt: null }), "dirty");
  });

  test("写出了新 PDF 的编译不吃这个例外：源码又变新就是脏", () => {
    assert.equal(latexBarState({ ...upToDate, lastPdfFresh: true }), "dirty");
  });

  test("PDF 被删了：旧定论不能把「没有 PDF」压成已是最新", () => {
    assert.equal(latexBarState({ ...upToDate, hasPdf: false }), "dirty");
  });
});

describe("pdfStillCurrent —— PDF 标签上的脏点用编译的同一份定论", () => {
  const last = {
    status: "ok" as const,
    pdfFresh: false,
    finishedAt: 10_000,
    pdfPath: "C:\\p\\build\\main.pdf",
  };

  test("无事可做的编译 + 源码没再动 → 这份 PDF 是当前的（不亮脏点）", () => {
    assert.equal(pdfStillCurrent({ pdfPath: "C:/p/build/main.pdf", sourceModifiedAt: 9_000, last }), true);
  });

  test("编完之后又改了源码 → 不算当前（脏点该亮）", () => {
    assert.equal(pdfStillCurrent({ pdfPath: "C:\\p\\build\\main.pdf", sourceModifiedAt: 11_000, last }), false);
  });

  test("不是那次构建的 PDF / 写出过新 PDF / 没编过 → 都不算", () => {
    assert.equal(pdfStillCurrent({ pdfPath: "C:/p/build/book.pdf", sourceModifiedAt: 9_000, last }), false);
    assert.equal(
      pdfStillCurrent({ pdfPath: "C:/p/build/main.pdf", sourceModifiedAt: 9_000, last: { ...last, pdfFresh: true } }),
      false,
    );
    assert.equal(pdfStillCurrent({ pdfPath: "C:/p/build/main.pdf", sourceModifiedAt: 9_000, last: null }), false);
  });
});

describe("pdfStale", () => {
  test("没有 PDF → 过期（编译是主操作）", () => {
    assert.equal(pdfStale(null, 1000), true);
  });

  test("源码比 PDF 新 → 过期；PDF 更新 → 不过期", () => {
    assert.equal(pdfStale(1000, 2000), true);
    assert.equal(pdfStale(2000, 1000), false);
    assert.equal(pdfStale(1000, 1000), false);
  });

  test("没有源码事实时不声称过期（宁可安静）", () => {
    assert.equal(pdfStale(1000, null), false);
    assert.equal(pdfStale(null, null), false);
  });
});

describe("missingPackageOf", () => {
  test("LaTeX 的标准写法（反引号 + 单引号）", () => {
    assert.deepEqual(missingPackageOf("! LaTeX Error: File `ctexart.cls' not found."), {
      missing: "ctexart.cls",
      packageName: "ctexart",
    });
  });

  test("样式包与带路径/版本的写法", () => {
    assert.deepEqual(missingPackageOf("File `booktabs.sty' not found."), {
      missing: "booktabs.sty",
      packageName: "booktabs",
    });
    assert.deepEqual(missingPackageOf("! LaTeX Error: File 'tcolorbox.sty' not found."), {
      missing: "tcolorbox.sty",
      packageName: "tcolorbox",
    });
  });

  test("缺字体不是缺宏包（tlmgr 装不了）", () => {
    assert.equal(missingPackageOf("Font T1-xxx not found"), null);
    assert.equal(missingPackageOf("LaTeX Warning: Citation `lewis2020' undefined"), null);
  });
});

describe("packageNoteKind —— 没查到包名的几种原因必须分开", () => {
  const entry = (patch: Partial<import("../../../../shared/latex.ts").LatexResolvedPackage>) => ({
    missing: "a.sty",
    packageName: null,
    command: null,
    sudo: false,
    installed: false,
    distro: null,
    reason: null,
    ...patch,
  });

  test("还在查（没有结果）≠ 查完了没查到", () => {
    assert.equal(packageNoteKind(undefined), "looking-up");
    assert.equal(packageNoteKind(entry({ reason: "not-found", distro: "texlive" })), "unknown");
  });

  test("文件名不合法不能被说成「没找到 tlmgr / mpm」", () => {
    assert.equal(packageNoteKind(entry({ reason: "invalid-name", distro: null })), "invalid-name");
    assert.equal(packageNoteKind(entry({ reason: "no-tools", distro: null })), "no-tools");
    assert.equal(packageNoteKind(entry({ reason: "tool-error", distro: "texlive" })), "tool-error");
    assert.equal(packageNoteKind(entry({ reason: "not-looked-up" })), "not-looked-up");
  });

  test("有包名就补第二行；本机已有时优先说「已能定位到」", () => {
    assert.equal(packageNoteKind(entry({ packageName: "ctex", reason: null })), "none");
    assert.equal(
      packageNoteKind(entry({ packageName: "ctex", installed: true, reason: null })),
      "installed",
    );
    // 本机已有、但反查也失败：先说「本机已能定位到这个文件」，原因不重要
    assert.equal(packageNoteKind(entry({ installed: true, reason: "no-tools" })), "installed");
  });
});

describe("packageLabel", () => {
  test("反查命中就用包名（文件名不是包名）", () => {
    assert.equal(packageLabel("ctexart.cls", "ctex"), "ctex");
  });

  test("没命中就如实显示文件名（不把文件名冒充成包名）", () => {
    assert.equal(packageLabel("doesnotexistxyz.sty", null), "doesnotexistxyz.sty");
    assert.equal(packageLabel("booktabs.sty", ""), "booktabs.sty");
  });
});

describe("groupLatexIssues", () => {
  const errors = [
    issue("error", "main.tex", 24, "Undefined control sequence: \\citep"),
    issue("error", "main.tex", 1, "! LaTeX Error: File `ctexart.cls' not found."),
  ];
  const warnings = [
    issue("warning", "main.tex", 24, "Citation 'lewis2020retrieval' on page 1 undefined"),
    issue("layout", "main.tex", 41, "Overfull \\hbox (12.4pt too wide) in paragraph"),
    issue("warning", "main.tex", 3, "File `booktabs.sty' not found."),
  ];

  test("错误 / 告警 / 版式 / 缺宏包各归各位", () => {
    const groups = groupLatexIssues(errors, warnings);
    assert.deepEqual(groups.errors.map((item) => item.message), ["Undefined control sequence: \\citep"]);
    assert.equal(groups.warnings.length, 1);
    assert.equal(groups.layout.length, 1);
    assert.deepEqual(groups.packages.map((item) => item.packageName).sort(), ["booktabs", "ctexart"]);
  });

  test("计数：错误含缺宏包，告警不含版式", () => {
    const groups = groupLatexIssues(errors, warnings);
    assert.equal(groups.errorCount, 3);
    assert.equal(groups.warningCount, 1);
  });

  test("同一个缺包出现两遍只列一次", () => {
    const groups = groupLatexIssues(
      [issue("error", "main.tex", 1, "File `ctexart.cls' not found.")],
      [issue("warning", "main.tex", 1, "File `ctexart.cls' not found.")],
    );
    assert.equal(groups.packages.length, 1);
  });

  test("空输入 = 干净（抽屉显示「无问题」）", () => {
    const groups = groupLatexIssues([], []);
    assert.deepEqual(groups, {
      errors: [],
      warnings: [],
      layout: [],
      packages: [],
      pending: [],
      errorCount: 0,
      warningCount: 0,
    });
  });

  test("MiKTeX 在等确认的行单独成组，不算告警（编译卡住 ≠ 告警）", () => {
    const groups = groupLatexIssues(
      [],
      [
        issue("warning", null, null, "miktex-makepk: The package foo wants to be installed."),
        issue("warning", "main.tex", 4, "Citation 'x' undefined"),
      ],
    );
    assert.equal(groups.pending.length, 1);
    assert.equal(groups.warnings.length, 1);
    assert.equal(groups.warningCount, 1);
  });
});

describe("展示辅助", () => {
  test("用时一位小数", () => {
    assert.equal(formatDuration(3900), "3.9 s");
    assert.equal(formatDuration(60_000), "60.0 s");
  });

  test("编译中的计时是 m:ss", () => {
    assert.equal(formatElapsed(0), "0:00");
    assert.equal(formatElapsed(3900), "0:03");
    assert.equal(formatElapsed(72_000), "1:12");
  });

  test("引擎名：契约的 pdf = pdflatex", () => {
    assert.equal(engineLabel("pdf"), "pdflatex");
    assert.equal(engineLabel("xelatex"), "xelatex");
    assert.equal(shortcutLabel("darwin"), "Cmd+B");
    assert.equal(shortcutLabel("win32"), "Ctrl+B");
  });

  test("问题定位退化：只有文件 / 只有行 / 都没有", () => {
    assert.equal(issueLocation({ file: "main.tex", line: 24 }), "main.tex:24");
    assert.equal(issueLocation({ file: "main.tex", line: null }), "main.tex");
    assert.equal(issueLocation({ file: null, line: 7 }), "7");
    assert.equal(issueLocation({ file: null, line: null }), "");
  });
});

describe("compileErrorKind", () => {
  test("会话上下文丢失是能给人话的一类（现场 bug 的原文）", () => {
    assert.equal(compileErrorKind('Error: invalid session id "undefined"'), "session");
    assert.equal(compileErrorKind("invalid session id"), "session");
    assert.equal(compileErrorKind("session not found"), "session");
  });

  test("其余原样转述（不猜原因）", () => {
    assert.equal(compileErrorKind("spawn latexmk ENOENT"), "other");
    assert.equal(compileErrorKind("写配置失败：EACCES"), "other");
    assert.equal(compileErrorKind(""), "other");
  });
});

describe("配方 chip 的当前项", () => {
  test("配置里选的预设就是当前项", () => {
    assert.equal(
      currentRecipeId({ recipeId: "manual-xelatex-biber", engine: "pdf" }),
      "manual-xelatex-biber",
    );
  });

  test("没选预设 = 默认链，按引擎对上推荐组那一条（菜单里据此打勾）", () => {
    assert.equal(currentRecipeId({ engine: "xelatex" }), "latexmk-xelatex");
    assert.equal(currentRecipeId({ engine: "pdf" }), "latexmk-pdflatex");
    assert.equal(currentRecipeId({ engine: "lualatex" }), "latexmk-lualatex");
  });

  test("自定义 recipe → null（界面说「自定义配方」，不冒充预设）", () => {
    assert.equal(currentRecipeId({ recipe: ["xelatex", "%DOCFILE%"], engine: "xelatex" }), null);
  });

  test("未知 recipeId 不冒充任何预设：没有自定义命令时退回默认链", () => {
    assert.equal(currentRecipeId({ recipeId: "deleted-preset", engine: "pdf" }), "latexmk-pdflatex");
  });
});

describe("清理可用性跟配方走", () => {
  test("latexmk 系（含索引 / 术语表）可清；手写链与单次编译不可", () => {
    assert.equal(cleanAvailable({ recipeId: "latexmk-xelatex" }), true);
    assert.equal(cleanAvailable({ recipeId: "latexmk-makeindex" }), true);
    assert.equal(cleanAvailable({ recipeId: "manual-pdflatex-bibtex" }), false);
    assert.equal(cleanAvailable({ recipeId: "single-pass" }), false);
  });

  test("没有预设（默认链 / 自定义 recipe）保持旧行为：可清", () => {
    assert.equal(cleanAvailable({}), true);
    assert.equal(cleanAvailable({ recipe: ["tectonic", "%DOCFILE%"] }), true);
  });
});

describe("successStatus：编译成功的状态行", () => {
  const last = {
    pages: null as number | null,
    durationMs: 400,
    logPath: "/p/build/main.log" as string | null,
    logFresh: false as boolean | null,
  };

  test("无页数：主句只有「成功 · 0.4 s」，不拼空页数、不连分隔符", () => {
    // 2026-11-22 冒烟：外部 latexmk -g 重建后 logFresh=false → 页数为 null，
    // 状态行多出一段空白（`成功 · 0.4   · 日志是上一轮留下的`）。
    const status = successStatus(last, zh.latex);
    assert.equal(status.text, "成功 · 0.4 s");
    assert.equal(status.note, "日志是上一轮留下的");
    // 渲染方把两段接起来只加一个分隔符
    const line = status.note === null ? status.text : `${status.text} · ${status.note}`;
    assert.equal(line, "成功 · 0.4 s · 日志是上一轮留下的");
    assert.equal(/ {2,}/.test(line), false);
  });

  test("有页数：文案不变（成功 · 3 页 · 2.0 s），日志新鲜时不多一段", () => {
    const status = successStatus({ pages: 3, durationMs: 2_000, logPath: "/p/build/main.log", logFresh: true }, zh.latex);
    assert.equal(status.text, "成功 · 3 页 · 2.0 s");
    assert.equal(status.note, null);
  });

  test("没有日志：附注为 null（不补占位符）；英文表同一形状", () => {
    const status = successStatus({ ...last, logPath: null, logFresh: null }, zh.latex);
    assert.equal(status.text, "成功 · 0.4 s");
    assert.equal(status.note, null);

    const english = successStatus(last, en.latex);
    assert.equal(english.text, "Succeeded · 0.4 s");
    assert.equal(english.note, "the log is from the previous build");
  });
});

describe("dirOfFile：从回执的产物路径推目录", () => {
  test("两种分隔符都认；没有目录部分时 null", () => {
    assert.equal(dirOfFile("/p/build/main.pdf"), "/p/build");
    assert.equal(dirOfFile("C:\\p\\build\\main.pdf"), "C:\\p\\build");
    assert.equal(dirOfFile("main.pdf"), null);
    assert.equal(dirOfFile(null), null);
  });
});
