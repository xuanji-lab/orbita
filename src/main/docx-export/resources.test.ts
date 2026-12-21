/**
 * 资源边界扫描：源里能看出路径的引用（Markdown 图片 / LaTeX include 与 bib / YAML
 * bibliography）在 pandoc 之前判「是否落在授权根内」。
 *
 * 本机（Windows 普通用户）造文件软链接常报 EPERM，所以软链接那条同时用注入的
 * realpath 证明同一条判定；能造出 junction 时再跑一遍真实路径。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath as fsRealpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  findDocumentViolations,
  findResourceViolations,
  localSpecOf,
  scanResourceRefs,
  type ScannedResourceRef,
} from "./resources.ts";

interface Fixture {
  base: string;
  root: string;
  docs: string;
  outside: string;
  source: string;
  cleanup: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  // macOS 的 tmpdir 是 /var/... 符号链接：两端都从 realpath 起，断言不受实现无关的差异影响
  const base = await fsRealpath(await mkdtemp(join(tmpdir(), "orbita-docx-res-")));
  const root = join(base, "work");
  const docs = join(root, "docs");
  const outside = join(base, "outside");
  await mkdir(docs, { recursive: true });
  await mkdir(outside, { recursive: true });
  return {
    base,
    root,
    docs,
    outside,
    source: join(docs, "paper.md"),
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

function markdown(image: string): ScannedResourceRef[] {
  return scanResourceRefs("markdown", `# 引言\n\n${image}\n`);
}

describe("资源引用扫描", () => {
  test("Markdown：行内图片 / 引用式图片 / 快捷式图片；URL 与代码块不算", () => {
    const text = [
      "# 引言",
      "",
      "![fig](figs/a.png \"caption\")",
      "![alt][fig]",
      "![short]",
      "![](https://example.com/a.png)",
      "![](//cdn.example.com/a.png)",
      "![](data:image/png;base64,AAAA)",
      "",
      "[fig]: <figs/x y.png>",
      "[short]: figs/z.png",
      "[unused]: ../never.png",
      "",
      "```md",
      "![](../../secret.png)",
      "```",
      "",
    ].join("\n");
    const refs = scanResourceRefs("markdown", text);
    assert.deepEqual(
      refs.map((ref) => [ref.source, ref.spec]),
      [
        ["markdown-image-reference", "figs/x y.png"],
        ["markdown-image-reference", "figs/z.png"],
        ["markdown-image", "figs/a.png"],
      ],
    );
  });

  test("YAML bibliography：行内列表与块列表都收，普通键不收", () => {
    const inline = scanResourceRefs(
      "markdown",
      "---\ntitle: x\nbibliography: [refs/a.bib, \"refs/b.bib\"]\n---\n\n正文\n",
    );
    assert.deepEqual(
      inline.map((ref) => ref.spec),
      ["refs/a.bib", "refs/b.bib"],
    );

    const block = scanResourceRefs("markdown", "---\nbibliography:\n  - a.bib\n  - \"../b.bib\"\n---\n");
    assert.deepEqual(
      block.map((ref) => ref.spec),
      ["a.bib", "../b.bib"],
    );
    assert.equal(block.every((ref) => ref.source === "yaml-bibliography"), true);
  });

  test("YAML csl / citation-abbreviations：行内、块列表都收；URL 跳过；键名大小写敏感", () => {
    const refs = scanResourceRefs(
      "markdown",
      [
        "---",
        "title: x",
        "csl: styles/apa.csl",
        "citation-abbreviations: abbrev/abbr.json",
        "bibliography: [refs/a.bib, https://example.com/x.bib]",
        "---",
        "",
        "正文",
      ].join("\n"),
    );
    assert.deepEqual(
      refs.map((ref) => [ref.source, ref.spec]),
      [
        ["yaml-csl", "styles/apa.csl"],
        ["yaml-citation-abbreviations", "abbrev/abbr.json"],
        ["yaml-bibliography", "refs/a.bib"],
      ],
    );

    const block = scanResourceRefs("markdown", "---\ncsl:\n  - ../../outside/a.csl\n  - \"../b.csl\"\n---\n");
    assert.deepEqual(
      block.map((ref) => [ref.source, ref.spec]),
      [
        ["yaml-csl", "../../outside/a.csl"],
        ["yaml-csl", "../b.csl"],
      ],
    );

    // pandoc 只认小写键（3.9 实测）：`CSL:` 不读，也不该被我们当成引用
    assert.deepEqual(scanResourceRefs("markdown", "---\nCSL: ../x.csl\nCsl: ../y.csl\n---\n"), []);
    // URL 形式的 csl 不是本地文件：跳过，不误拒
    assert.deepEqual(scanResourceRefs("markdown", "---\ncsl: https://example.com/apa.csl\n---\n"), []);
  });

  test("LaTeX：includegraphics / input / include / bibliography / addbibresource；注释不算", () => {
    const text = [
      "\\includegraphics[width=\\linewidth]{figs/a.png}",
      "\\input{chapters/intro}",
      "\\include{chapters/method.tex}",
      "\\bibliography{refs/a,refs/b}",
      "\\addbibresource{refs/c.bib}",
      "% \\includegraphics{../hidden.png}",
      "",
    ].join("\n");
    const refs = scanResourceRefs("latex", text);
    assert.deepEqual(
      refs.map((ref) => [ref.source, ref.spec]),
      [
        ["latex-includegraphics", "figs/a.png"],
        ["latex-input", "chapters/intro"],
        ["latex-input", "chapters/method.tex"],
        ["latex-bibliography", "refs/a"],
        ["latex-bibliography", "refs/b"],
        ["latex-bibliography", "refs/c.bib"],
      ],
    );
  });

  test("URL / 锚点 / file: 的判定", () => {
    assert.equal(localSpecOf("https://example.com/a.png"), null);
    assert.equal(localSpecOf("mailto:a@b.c"), null);
    assert.equal(localSpecOf("#fig"), null);
    assert.equal(localSpecOf(""), null);
    assert.equal(localSpecOf("figs/a.png"), "figs/a.png");
    assert.equal(localSpecOf("<figs/a b.png>"), "figs/a b.png");
  });

  test("file: URI：相对 / 绝对 / 编码形式都按本地路径判（真 pandoc 3.9 实测会嵌根外图）", () => {
    // 相对 file URI：以前 fileURLToPath 抛错就被跳过，pandoc 却照读——绕过面
    assert.equal(localSpecOf("file:../../outside/secret.png"), "../../outside/secret.png");
    assert.equal(localSpecOf("file:./figs/a.png"), "./figs/a.png");
    assert.equal(localSpecOf("<file:../../outside/secret.png>"), "../../outside/secret.png");
    // 编码形式不能绕过：先解码再当相对路径判
    assert.equal(localSpecOf("file:%2e%2e/%2e%2e/outside/secret.png"), "../../outside/secret.png");
    assert.equal(localSpecOf("file:..%2f..%2foutside/secret.png"), "../../outside/secret.png");
    assert.equal(localSpecOf("file:../../outside/secret%2epng"), "../../outside/secret.png");
    // 绝对 file URL / UNC：fileURLToPath 解成绝对路径（含百分号解码）
    assert.equal(localSpecOf("file:figs/a.png"), "figs/a.png");
    for (const absolute of ["file:///C:/data/a.png", "file:/C:/data/a.png", "file://server/share/a.png"]) {
      const spec = localSpecOf(absolute);
      assert.notEqual(spec, null, absolute);
      assert.equal(isAbsolute(spec as string), true, absolute);
    }
    assert.equal(localSpecOf("file:"), null);
  });
});

describe("资源边界判定", () => {
  test("相对路径 ../ 越出授权根 → 越界（文件根本不存在也算）", async () => {
    const data = await fixture();
    try {
      const refs = markdown("![x](../../secret.png)");
      const violations = await findResourceViolations(refs, { roots: [data.root], sourcePath: data.source });
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.source, "markdown-image");
      assert.equal(violations[0]?.ref, "![x](../../secret.png)");
      assert.equal(violations[0]?.path, join(data.base, "secret.png"));
    } finally {
      await data.cleanup();
    }
  });

  test("LaTeX 的 ../ 与根外绝对路径 → 越界（不读也不嵌）", async () => {
    const data = await fixture();
    try {
      const absolute = join(data.outside, "secret.png");
      await writeFile(absolute, "PNG");
      const text = `\\includegraphics{../../secret.png}\n\\input{${absolute}}\n`;
      const violations = await findResourceViolations(scanResourceRefs("latex", text), {
        roots: [data.root],
        sourcePath: join(data.docs, "paper.tex"),
      });
      assert.deepEqual(
        violations.map((item) => [item.source, item.path]),
        [
          ["latex-includegraphics", join(data.base, "secret.png")],
          ["latex-input", absolute],
        ],
      );
    } finally {
      await data.cleanup();
    }
  });

  test("根内软链接 / junction 指向根外 → 按真实路径拒绝", async () => {
    const data = await fixture();
    try {
      await writeFile(join(data.outside, "secret.png"), "PNG");
      let created = true;
      try {
        await symlink(data.outside, join(data.root, "link"), "junction");
      } catch {
        created = false; // Windows 普通用户常见 EPERM：下面用注入 realpath 覆盖同一条判定
      }
      const refs = markdown("![x](../link/secret.png)");
      const options = { roots: [data.root], sourcePath: data.source };
      if (created) {
        const violations = await findResourceViolations(refs, options);
        assert.equal(violations.length, 1);
        assert.equal(violations[0]?.path, join(data.outside, "secret.png"));
      }

      const linkPath = join(data.root, "link", "secret.png");
      const violations = await findResourceViolations(refs, {
        ...options,
        realpath: async (path) => (path === linkPath ? join(data.outside, "secret.png") : fsRealpath(path)),
      });
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.path, join(data.outside, "secret.png"));
    } finally {
      await data.cleanup();
    }
  });

  test("根本身是软链接时（词法根 ≠ 真实根）不误拒根内资源", async () => {
    const data = await fixture();
    try {
      await mkdir(join(data.docs, "figs"), { recursive: true });
      await writeFile(join(data.docs, "figs", "a.png"), "PNG");
      const linkRoot = join(data.base, "work-link");
      const alias = async (path: string): Promise<string> => {
        if (path === linkRoot) return data.root;
        const rel = relative(linkRoot, path);
        if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return join(data.root, rel);
        return fsRealpath(path);
      };
      const violations = await findResourceViolations(markdown("![a](figs/a.png)"), {
        roots: [linkRoot],
        sourcePath: join(linkRoot, "docs", "paper.md"),
        realpath: alias,
      });
      assert.deepEqual(violations, []);
    } finally {
      await data.cleanup();
    }
  });

  test("根内正常图片与 .bib → 不越界；根内缺失资源交给 pandoc 诊断", async () => {
    const data = await fixture();
    try {
      await mkdir(join(data.docs, "figs"), { recursive: true });
      await writeFile(join(data.docs, "figs", "a.png"), "PNG");
      await writeFile(join(data.docs, "refs.bib"), "@book{x, title={T}}");
      const text = "---\nbibliography: refs.bib\n---\n\n![a](figs/a.png)\n\n![missing](figs/missing.png)\n";
      const violations = await findResourceViolations(scanResourceRefs("markdown", text), {
        roots: [data.root],
        sourcePath: data.source,
      });
      assert.deepEqual(violations, []);
    } finally {
      await data.cleanup();
    }
  });

  test("根外缺失资源仍按越界拒绝", async () => {
    const data = await fixture();
    try {
      const refs = markdown("![x](../../missing.png)");
      const missing = await findResourceViolations(refs, { roots: [data.root], sourcePath: data.source });
      assert.equal(missing.length, 1);
      assert.equal(missing[0]?.path, join(data.base, "missing.png"));
    } finally {
      await data.cleanup();
    }
  });

  test("Markdown 的 file: 相对 URI（含 <> 与编码形式）越界 → 与普通相对路径同一条判界", async () => {
    const data = await fixture();
    try {
      const forms = [
        "![x](file:../../secret.png)",
        "![x](file:./../../secret.png)",
        "![x](<file:../../secret.png>)",
        "![x](file:%2e%2e/%2e%2e/secret.png)",
      ];
      for (const form of forms) {
        const violations = await findResourceViolations(markdown(form), {
          roots: [data.root],
          sourcePath: data.source,
        });
        assert.deepEqual(
          violations.map((item) => [item.source, item.path]),
          [["markdown-image", join(data.base, "secret.png")]],
          form,
        );
      }
    } finally {
      await data.cleanup();
    }
  });

  test("LaTeX 的 file: 相对 URI 越界 → 按本地路径拒；根内 file: 不误拒", async () => {
    const data = await fixture();
    try {
      const violations = await findResourceViolations(
        scanResourceRefs("latex", "\\includegraphics{file:../../outside/secret.png}\n"),
        { roots: [data.root], sourcePath: join(data.docs, "paper.tex") },
      );
      assert.deepEqual(
        violations.map((item) => [item.source, item.path]),
        [["latex-includegraphics", join(data.outside, "secret.png")]],
      );

      await mkdir(join(data.docs, "figs"), { recursive: true });
      await writeFile(join(data.docs, "figs", "a.png"), "PNG");
      const inside = await findResourceViolations(
        scanResourceRefs("latex", "\\includegraphics{file:figs/a.png}\n"),
        { roots: [data.root], sourcePath: join(data.docs, "paper.tex") },
      );
      assert.deepEqual(inside, []);
    } finally {
      await data.cleanup();
    }
  });

  test("YAML 的 csl / citation-abbreviations 指向根外 → 越界（pandoc 会读并回显）", async () => {
    const data = await fixture();
    try {
      const text = [
        "---",
        "csl: ../../outside/evil.csl",
        "citation-abbreviations: ../../outside/abbr.json",
        "---",
        "",
        "正文",
      ].join("\n");
      const violations = await findResourceViolations(scanResourceRefs("markdown", text), {
        roots: [data.root],
        sourcePath: data.source,
      });
      assert.deepEqual(
        violations.map((item) => [item.source, item.path]),
        [
          ["yaml-csl", join(data.outside, "evil.csl")],
          ["yaml-citation-abbreviations", join(data.outside, "abbr.json")],
        ],
      );

      // 根内 / URL 的 csl 不误拒
      const inside = ["---", "csl: styles/apa.csl", "citation-abbreviations: abbr.json", "---", "", "正文"].join("\n");
      assert.deepEqual(await findResourceViolations(scanResourceRefs("markdown", inside), {
        roots: [data.root],
        sourcePath: data.source,
      }), []);
    } finally {
      await data.cleanup();
    }
  });

  test("省略扩展名的引用：根内候选缺失时，带 .png 的真实文件落在根外也要拦", async () => {
    const data = await fixture();
    try {
      await writeFile(join(data.outside, "secret.png"), "PNG");
      // `\includegraphics{../fig}`：候选 root/fig 词法在根内但不存在，pandoc 会试 root/fig.png；
      // 本机造不出文件软链接时用注入 realpath 证明同名文件指向根外。
      const extensionless = scanResourceRefs("latex", "\\includegraphics{../fig}");
      const violations = await findResourceViolations(extensionless, {
        roots: [data.root],
        sourcePath: join(data.docs, "paper.tex"),
        realpath: async (path) => {
          if (path === join(data.root, "fig.png")) return join(data.outside, "secret.png");
          return fsRealpath(path);
        },
      });
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.path, join(data.outside, "secret.png"));
    } finally {
      await data.cleanup();
    }
  });
});

/**
 * 递归扫 `\input` / `\include`：验收实测的绕过面是「主源干净、子文件越界」。
 * 相对路径按 pandoc 的主源工作目录语义（真 pandoc 3.9 实测：子文件里的
 * `\includegraphics` 也相对主源目录，不是相对子文件目录）。
 */
describe("LaTeX 嵌套 include 与 graphicspath", () => {
  async function write(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }

  test("子文件里的 ../ 越界图片 → 越界（主源本身是干净的）", async () => {
    const data = await fixture();
    try {
      await write(join(data.outside, "secret.png"), "PNG");
      await write(join(data.docs, "main.tex"), "\\input{chapters/ch}\n");
      await write(join(data.docs, "chapters", "ch.tex"), "\\includegraphics{../../outside/secret.png}\n");
      const violations = await findDocumentViolations("latex", "\\input{chapters/ch}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(
        violations.map((item) => [item.source, item.path]),
        [["latex-includegraphics", join(data.outside, "secret.png")]],
      );
    } finally {
      await data.cleanup();
    }
  });

  test("子文件里的根外绝对路径（图片 / 再一层 include）→ 各自越界", async () => {
    const data = await fixture();
    try {
      const secretImage = join(data.outside, "secret.png");
      const secretTex = join(data.outside, "extra.tex");
      await write(secretImage, "PNG");
      await write(secretTex, "x\n");
      await write(join(data.docs, "main.tex"), "\\include{chapters/ch}\n");
      await write(
        join(data.docs, "chapters", "ch.tex"),
        `\\includegraphics{${secretImage}}\n\\input{${secretTex}}\n`,
      );
      const violations = await findDocumentViolations("latex", "\\include{chapters/ch}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(
        violations.map((item) => [item.source, item.path]),
        [
          ["latex-includegraphics", secretImage],
          ["latex-input", secretTex],
        ],
      );
    } finally {
      await data.cleanup();
    }
  });

  test("子文件穿过根内 junction 指向根外 → 按真实路径拒绝", async () => {
    const data = await fixture();
    try {
      await write(join(data.outside, "secret.png"), "PNG");
      let created = true;
      try {
        await symlink(data.outside, join(data.root, "link"), "junction");
      } catch {
        created = false; // Windows 普通用户常见 EPERM：下面用注入 realpath 覆盖同一条判定
      }
      await write(join(data.docs, "main.tex"), "\\input{chapters/ch}\n");
      await write(join(data.docs, "chapters", "ch.tex"), "\\includegraphics{../link/secret.png}\n");

      const text = "\\input{chapters/ch}\n";
      const options = { roots: [data.root], sourcePath: join(data.docs, "main.tex") };
      if (created) {
        const violations = await findDocumentViolations("latex", text, options);
        assert.equal(violations.length, 1);
        assert.equal(violations[0]?.path, join(data.outside, "secret.png"));
      }

      const linkPath = join(data.root, "link", "secret.png");
      const violations = await findDocumentViolations("latex", text, {
        ...options,
        realpath: async (path) => (path === linkPath ? join(data.outside, "secret.png") : fsRealpath(path)),
      });
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.path, join(data.outside, "secret.png"));
    } finally {
      await data.cleanup();
    }
  });

  test("正常嵌套（两层 include + 根内图片 / .bib）→ 不越界", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "figs", "a.png"), "PNG");
      await write(join(data.docs, "refs.bib"), "@book{x, title={T}}");
      await write(join(data.docs, "main.tex"), "\\input{chapters/ch}\n");
      await write(
        join(data.docs, "chapters", "ch.tex"),
        "\\input{chapters/sub/more}\n\\includegraphics{figs/a}\n\\bibliography{refs}\n",
      );
      await write(join(data.docs, "chapters", "sub", "more.tex"), "\\includegraphics{figs/a.png}\n");
      const violations = await findDocumentViolations("latex", "\\input{chapters/ch}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(violations, []);
    } finally {
      await data.cleanup();
    }
  });

  test("循环 include（a → b → a）→ 结构化 latex-include-cycle，spawn 前失败关闭", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "main.tex"), "\\input{a}\n");
      await write(join(data.docs, "a.tex"), "A \\input{b}\n");
      await write(join(data.docs, "b.tex"), "B \\input{a}\n");
      const violations = await findDocumentViolations("latex", "\\input{a}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      // 扫描自身必须在读到环的那一刻停下（真 pandoc 会无限递归直到 300 秒超时）
      assert.deepEqual(
        violations.map((item) => [item.source, item.path]),
        [["latex-include-cycle", join(data.docs, "a.tex")]],
      );
    } finally {
      await data.cleanup();
    }
  });

  test("自环 include（a → a / 主源 include 自己）→ latex-include-cycle", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "main.tex"), "\\input{a}\n");
      await write(join(data.docs, "a.tex"), "A \\input{a}\n");
      const self = await findDocumentViolations("latex", "\\input{a}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(
        self.map((item) => [item.source, item.path]),
        [["latex-include-cycle", join(data.docs, "a.tex")]],
      );

      const mainSelf = await findDocumentViolations("latex", "\\input{main}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(
        mainSelf.map((item) => [item.source, item.path]),
        [["latex-include-cycle", join(data.docs, "main.tex")]],
      );
    } finally {
      await data.cleanup();
    }
  });

  test("重复但不在环上的 include（菱形 main → a/b → c）不误报", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "main.tex"), "\\input{a}\n\\input{b}\n");
      await write(join(data.docs, "a.tex"), "A \\input{c}\n");
      await write(join(data.docs, "b.tex"), "B \\input{c}\n");
      await write(join(data.docs, "c.tex"), "C\n");
      const violations = await findDocumentViolations("latex", "\\input{a}\n\\input{b}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(violations, []);
    } finally {
      await data.cleanup();
    }
  });

  test("深度上限：长链 include 在超限那一刻失败关闭", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "main.tex"), "\\input{c0}\n");
      for (let index = 0; index < 12; index += 1) {
        const next = index === 11 ? "" : `\\input{c${index + 1}}`;
        await write(join(data.docs, `c${index}.tex`), next);
      }
      const violations = await findDocumentViolations("latex", "\\input{c0}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.source, "latex-include-limit");
      assert.match(violations[0]?.path ?? "", /c8\.tex$/);

      // 上限可调：放宽到足够深时同一条链不再报（证明截断来自上限，不是扫描错误）
      const relaxed = await findDocumentViolations("latex", "\\input{c0}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
        maxIncludeDepth: 32,
      });
      assert.deepEqual(relaxed, []);
    } finally {
      await data.cleanup();
    }
  });

  test("文件数上限：include 的文件数超过上限时失败关闭", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "main.tex"), "\\input{f0}\n");
      for (let index = 0; index < 5; index += 1) await write(join(data.docs, `f${index}.tex`), "x\n");
      const violations = await findDocumentViolations("latex", "\\input{f0}\\input{f1}\\input{f2}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
        maxIncludeFiles: 2,
      });
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.source, "latex-include-limit");
    } finally {
      await data.cleanup();
    }
  });

  test("根外 graphicspath → 越界（pandoc 3.9 实测会按它读根外图片）", async () => {
    const data = await fixture();
    try {
      await write(join(data.outside, "secret.png"), "PNG");
      const text = "\\graphicspath{{../../outside/}}\n\\includegraphics{secret.png}\n";
      const violations = await findDocumentViolations("latex", text, {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      const graphics = violations.filter((item) => item.source === "latex-graphicspath");
      assert.equal(graphics.length, 1);
      assert.equal(graphics[0]?.path, data.outside);
    } finally {
      await data.cleanup();
    }
  });

  test("根内 graphicspath + 省略目录的 includegraphics → 不越界", async () => {
    const data = await fixture();
    try {
      await write(join(data.docs, "figs", "mainfig.png"), "PNG");
      const text = "\\graphicspath{{figs/}}\n\\includegraphics{mainfig}\n";
      const violations = await findDocumentViolations("latex", text, {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.deepEqual(violations, []);
    } finally {
      await data.cleanup();
    }
  });

  test("子文件里的 graphicspath 也判界", async () => {
    const data = await fixture();
    try {
      await write(join(data.outside, "secret.png"), "PNG");
      await write(join(data.docs, "main.tex"), "\\input{chapters/ch}\n");
      await write(
        join(data.docs, "chapters", "ch.tex"),
        "\\graphicspath{{../../outside/}}\n\\includegraphics{secret.png}\n",
      );
      const violations = await findDocumentViolations("latex", "\\input{chapters/ch}\n", {
        roots: [data.root],
        sourcePath: join(data.docs, "main.tex"),
      });
      assert.equal(
        violations.some((item) => item.source === "latex-graphicspath"),
        true,
      );
    } finally {
      await data.cleanup();
    }
  });
});
