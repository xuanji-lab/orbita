import { deepStrictEqual, doesNotMatch, match, ok } from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { en } from "./messages-en.ts";
import { zh } from "./messages-zh.ts";
import { visibleTexts } from "../../shared/ui-text-scan.test-util.ts";

/**
 * 「纯中文」的可执行定义：zh 表里每一条（函数用样例参数调一遍）出现的拉丁字母词，
 * 只能是下面白名单里的——品牌名、协议 / 格式名、模型与服务商名、按键名、
 * 其他应用的名字（迁移来源）、文件名。其余一律写中文。
 *
 * 新增文案撞到这里时：先想能不能说成中文；确实是专名，再加进白名单并写明它属于哪一类。
 */
const ALLOWED_LATIN = new Set([
  // 国际单位符号：星系设计面板的密度写 g/cm³（2026-11-24，galaxyDesigner.mix；中文科普里也照写符号）
  "g",
  // 天文单位符号：星系设计面板的物理轨道写 AU（2026-11-26，galaxyDesigner.semiMajorDesc / readout；与 M☉、M⊕ 同列，中文科普里也照写符号）
  "AU",
  // 文件格式 / 产品专名：演示文稿导出菜单「PowerPoint」（2026-11-07，slides.* 文案）
  "PowerPoint",
  // 新手引导「文档与演示」一章：文档的写法跟 Obsidian 一致（笔记应用的产品名）
  "Obsidian",
  // Office「指哪打哪」：产品名与它的环境变量（用户真的会在 settings.json / 环境里照写）
  "Office",
  "OfficeCLI",
  "ORBITA",
  "OFFICECLI",
  // 品牌
  "orbita",
  "GitHub",
  // 设置 › 语音：通话的语音合成厂商（2026-11-24）
  "ElevenLabs",
  // 协议 / 格式 / 技术名
  "MCP",
  "Git",
  "API",
  "URL",
  "JSON",
  "JSONL",
  "SSE",
  "HTTP",
  "Markdown",
  // LaTeX 命令名（bib 未使用清单里说明「正文有全部引用标记」时要照写）
  "nocite",
  // Word 导出的转换引擎（产品名，设置页与工具文案都照写）
  "pandoc",
  // 文档面板的导出格式名
  "Word",
  "PDF",
  "mermaid",
  "stdio",
  "http",
  "https",
  // 插件页：git 仓库地址、ssh 地址、WebSocket（协议名，原样照写）
  "git",
  "ssh",
  "WebSocket",
  // 内置技能名（插件页「和智能体一起做一个」预填的 /skill: 点名，照写的字面量）
  "plugin-creator",
  // SKILL.md 头里的字段名（冲突提示让用户改的就是它们，要照写的字面量）
  "name",
  "description",
  // 图片格式名（附图的准入提示）
  "PNG",
  "JPEG",
  "GIF",
  "WebP",
  "MB",
  // 内存与模型文件的计量单位（向量模型页的设备一行）
  "GB",
  // 文档格式名（PDF 预览与引用、docx 轻量编辑）
  "PDF",
  "docx",
  // edit_docx 的锚点字段名与引擎回执里的词（2026-12-03 从 renderer / 主进程的失败文案搬进 zh 表，
  // 逐字保留；用户会在工具入参、<quoted_docx> 的属性与回执里见到它们，翻了就对不上）
  "selectedTextHash",
  "hash",
  "quote",
  "find",
  "dispatch",
  // 文档面板「只能打开文档文件」一句里的扩展名（2026-12-02 从主进程迁进 zh 表，逐字保留）
  "md",
  "markdown",
  "txt",
  "slides.json",
  // 模型服务页：pi 的 OAuth 登录（产品名，2026-12-02 从主进程迁进 zh 表，逐字保留）
  "pi",
  "OAuth",
  // 其他应用的名字（docx 只读 / 密码提示里指的就是 Word）
  "Word",
  // 格式记号（环境变量 / 请求头一行的写法，原样照填）
  "KEY",
  "VALUE",
  // 工具名（带着目标开新会话的种子消息里，请 agent 调 update_goal——工具名是字面量，翻了它就不认）
  "update",
  "goal",
  // 更新出口的环境变量名（HTTPS_PROXY / HTTP_PROXY，用户照抄进终端或启动脚本）
  "HTTPS",
  "PROXY",
  // 随包的第三方二进制与它的许可（软件更新 › 当前版本：产品名与许可名是字面量，翻成中文就不是它了）
  "OfficeCLI",
  "Apache-2.0",
  // 命令名与工具名前缀（用户照抄的字面量）
  "node",
  "npx",
  "mcp",
  // 计量单位（与原型「42 tok/s」一致；复数形式同属一个单位词）
  "token",
  "tok",
  "tokens",
  // 通用缩写：代码托管与模型的 ID
  "PR",
  "ID",
  // 会话的 id（`这条会话还没有 id`，原文逐字未改；小写是代码里的写法）
  "id",
  // git 尾注名（原样写进提交，不能翻）
  "Co-Authored-By",
  // 迁移来源（其他应用的名字）
  "Proma",
  // 价格 · 能力图的分数出处（榜单名、数据集名、授权名、数据集版本号——署名义务，原样照写）
  "Arena",
  "arena.ai",
  "lmarena-ai",
  "CC",
  "BY",
  "revision",
  "Agent",
  "WebDev",
  "Orbita",
  // 意图系统的本机服务与管线（召回走它；界面里只有名字没有第二写法）
  "intent-lab",
  "DeepSeek",
  "deepseek",
  "endpoints",
  // 排版工具链的名字（用户照抄的字面量：发行版 / 构建器 / 包管理器 / 文件类型）
  "LaTeX",
  "latexmk",
  "tlmgr",
  // 编译超时的说明里的三个字面量（2026-11-30 从主进程搬进 messages，原文逐字未改）：
  // `--version` 是 OfficeCLI 的旗标、`exit N` 是进程退出码、`recipe` 是 LaTeX 配方的名字
  "version",
  "exit",
  "recipe",
  // Office 的渲染格式名（`没有输出 HTML`，与 JSON / SSE 同类）
  "HTML",
  // LaTeX 工具链与中文模板的名字（设置页自检 / 修复提示词里要指名道姓的东西）
  "ctexart",
  "xelatex",
  "chktex",
  "synctex",
  "TinyTeX",
  // TeX 发行版与它们的安装位置（引导卡要指名的路径片段与环境变量）
  "TeX",
  "Live",
  "MiKTeX",
  "MacTeX",
  "texlive",
  "texbin",
  "bin",
  "windows",
  "Library",
  "Program",
  "Files",
  "PATH",
  "LOCALAPPDATA",
  "tex",
  // 文献库的文件类型（「一份 .bib」「refs 里的 .bib」——同 tex 一类，是用户照抄的字面量）
  "bib",
  // 在线检索的两个公共接口名与 DOI 这个编号体系的缩写（用户输入 / 照抄的字面量）
  "DOI",
  "arXiv",
  "Crossref",
  // BibTeX 的引用命令（界面上给出「已插入 \cite{…}」，用户照着核对）
  "cite",
  // LaTeX 的 label 是源码里的字面量（`\label{…}`），中文文案里保留原名便于对照
  "label",
  // 「双 diff 对照」里的 diff（2026-11-28，editor.diffOpenTip）：这句中文是双 diff 面板决策时的原文，
  // 搬进 messages 不能改一字；中文写作里「diff」也已经是这个功能的名字。
  "diff",
  // 缺宏包安装：MiKTeX 的包管理器与提权命令（用户照抄进终端的字面量）
  "mpm",
  "MiKTeX",
  "sudo",
  // SyncTeX 双向定位：命令名与它的产品名（用户照抄 / 发行版自带的写法）
  "SyncTeX",
  "synctex",
  "TeX",
  "Claude",
  "Code",
  // Claude 订阅的档位名（产品自称，不译）与登录域名
  "Pro",
  "Max",
  "claude.ai",
  "Kimi",
  "opencode",
  "Reasonix",
  "ZCode",
  "Desktop",
  // 登录状态导入的来源浏览器（其他应用的名字）
  "Chrome",
  "Edge",
  "Brave",
  "Arc",
  "Chromium",
  // 技术名：登录状态导入的对象就是 cookie（说「登录 cookie」最准，不译成「小甜饼」）
  "cookie",
  // 系统名（macOS 钥匙串授权的提示；新手引导常见问题里分平台说托盘 / 程序坞）
  "macOS",
  "Windows",
  // 新手引导贯穿全程的研究课题案例：论文与模型的名字、论文网站名（专名，没有中文写法）
  "UrbanGPT",
  "STG-LLM",
  "UniST",
  "UrbanCLIP",
  "arXiv",
  // TeX 辅助文件的扩展名（清理辅助文件那条文案里要指名删的是什么）
  "aux",
  "log",
  // 文件名
  "mcp.json",
  "SKILL.md",
  "AGENTS.md",
  // 表格文件的扩展名（.xlsx 预览的说明文案里点名格式，用户看到的就是后缀）
  "xlsx",
  "xls",
  // 演示文稿文件的扩展名（.pptx 大纲的说明文案里点名格式）
  "pptx",
  "ppt",
  // 其他应用的名字（隐藏表的提示要让用户知道去哪里取消隐藏）
  "Excel",
  // MCP 配置的字段名与变量名（用户要照抄进 mcp.json 的字面量）
  "workspaces",
  "workspaceFolder",
  // 产品名（迁移来源的显示名，与 Proma / Kimi / opencode 同类）
  "Codex",
  // 语音厂商控制台里的字段名与资源 ID（火山引擎豆包语音，用户原样照填）
  "APP",
  "Access",
  "Token",
  "Resource",
  "volc.seedasr.sauc.duration",
  "volc.bigasr.sauc.duration",
  // 语音厂商凭证字段名（阶跃星辰 API Key，用户原样照填）
  "Key",
  // Word 模板体检里的 OOXML 术语与包内条目名（用户要拿它们去 Word 里对）
  "OLE2",
  "ZIP",
  "word",
  "xml",
  "Content",
  "Types",
  "Heading",
  "w",
  "sectPr",
  "twip",
  "numbering.xml",
  "VBA",
  // 按键名
  "Ctrl",
  "Alt",
  "Shift",
  "Enter",
  "Esc",
  "Tab",
  "Cmd",
  // 星系设计 / 生成形象与子智能体档案（2026-12-03 从主进程搬进 messages，原文逐字未改）：
  // 插件名、planet/ 下的目录与文件名、插件账本的 plan、以及用户会在工具入参里照写的字段名与枚举值。
  // 这些是字面量而不是名词：翻成中文，用户照着改了反而不认。
  "planet-forge",
  "planet",
  "surfaces",
  "galaxy.json",
  "plan",
  "role",
  "modelId",
  "surfacePath",
  "massEarth",
  "composition",
  "png",
  "jpg",
  "webp",
  "rock",
  "ice",
  "gas",
  // 技能目录名 / xlsx 线程名（与 planet 同类：字面量）
  "skill",
  "worker",
]);

type Entry = { path: string; text: string };

/**
 * 函数条目默认拿数字样例（1 与 3）调用；参数不是「任意数 / 任意串」的在这里给样例。
 * 值取英文——zh 函数把它原样拼进句子时，守卫要能看出来这是参数不是文案，
 * 所以样例都用白名单里的词或纯数字。
 */
const SAMPLE_ARGS: Record<string, unknown[][]> = {
  thinkingLevel: [["xhigh", "claude-opus-4-6"], ["medium", null]],
  // 自动化：间隔的单位、触发方式是枚举；唤醒卡的上限可以为 null（没有上限）
  "automation.sched.interval": [[1, "hour"], [15, "minute"], [2, "day"]],
  "automation.wakeTitle": [["日报"]],
  "automation.wakeRun": [[3, 12], [3, null]],
  "automation.runBar.label": [["日报", 3, "10-31 01:45", "schedule"], ["日报", 3, "10-31 01:45", "manual"], ["日报", 3, "10-31 01:45", "caughtUp"]],
  // 语音文案的参数是厂商 id：两家各调一遍，插值出来的名字才被守卫看到
  "voice.failures.not-configured": [["doubao"], ["stepfun"]],
  "voice.failures.unauthorized": [["doubao"], ["stepfun"]],
  "voice.failures.rejected": [["doubao"], ["stepfun"]],
  "voice.failures.network": [["doubao"], ["stepfun"]],
  "voice.failures.timeout": [["doubao"], ["stepfun"]],
  "voice.failures.server": [["doubao"], ["stepfun"]],
  "voice.connecting": [["doubao"], ["stepfun"]],
  "voice.testOk": [["doubao"], ["stepfun"]],
  // 登录失效：provider 是目录里的名字（白名单词），detail 是技术原话（这里只放数字）
  "failures.agentLoginExpired": [["Claude", 401]],
};

/** 把表摊平成 (键路径, 文本)；函数按参数个数塞样例参数 */
function flatten(table: object, prefix = ""): Entry[] {
  const out: Entry[] = [];
  for (const [key, value] of Object.entries(table)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "string") out.push({ path, text: value });
    else if (typeof value === "function") {
      const fn = value as (...args: unknown[]) => unknown;
      // 数量取 1 和 3 各调一次：单复数、量词分支都走到
      const samples = SAMPLE_ARGS[path] ?? [1, 3].map((n) => Array.from({ length: fn.length }, () => n));
      for (const args of samples) out.push({ path: `${path}(${args.join(", ")})`, text: String(fn(...args)) });
    } else if (typeof value === "object" && value !== null) out.push(...flatten(value, path));
  }
  return out;
}

/** 表的形状：键路径的集合（函数只记键，不记返回值） */
function shape(table: object, prefix = ""): string[] {
  return Object.entries(table).flatMap(([key, value]) => {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    return typeof value === "object" && value !== null ? shape(value, path) : [`${path}:${typeof value}`];
  });
}

describe("messages —— 中英两张表", () => {
  test("形状一致：zh 与 en 的键、值类型一一对应（类型已经管着，这里防 as 之类的绕过）", () => {
    deepStrictEqual(shape(zh).sort(), shape(en).sort());
  });

  test("zh 是纯中文：拉丁字母词只能是白名单里的专名", () => {
    const offenders: string[] = [];
    for (const { path, text } of flatten(zh)) {
      // 路径（/v1/messages、/compact）与带单位的数（128k、1M）先剔掉：它们是字面量不是词
      // snake_case 是工具名 / 字段名（list_sub_agents），与路径同类：是字面量不是词
      const bare = text.replace(/\/[\w./-]+/g, " ").replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g, " ").replace(/\d+(?:\.\d+)?[kKM]\b/g, " ");
      // 带点、连字符的算一个词（mcp.json、SKILL.md）；单个大写字母是按键（Ctrl+Alt+D）
      const words = bare.match(/[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*/g) ?? [];
      const bad = words.filter((word) => !ALLOWED_LATIN.has(word) && !/^[A-Z]$/.test(word));
      if (bad.length > 0) offenders.push(`${path}: ${bad.join(", ")}  ←  ${text}`);
    }
    deepStrictEqual(offenders, []);
  });

  test("zh 用全角标点：不出现半角逗号、问号、冒号、括号接汉字", () => {
    // 文件名字面量：导出通用 Markdown 的后缀与主进程原来的字节完全一致（ASCII 括号 + 首部空格），
    // 它拼进文件名、不是给人读的句子，改成全角会让今天的中文默认名变形。
    const LITERAL_PATHS = new Set(["doc.exportPlainSuffix"]);
    const offenders = flatten(zh)
      .filter(({ path }) => !LITERAL_PATHS.has(path))
      .filter(({ text }) => /[\u4e00-\u9fff][,?:!;()]|[,?:!;()][\u4e00-\u9fff]/.test(text))
      .map(({ path, text }) => `${path}: ${text}`);
    deepStrictEqual(offenders, []);
  });

  test("pptx 超解析预算不说「文件太大」：体积超限才用 tooLarge 的文案", () => {
    // 0.9 MB 的构造包是「内容量」超了，不是文件体积超了；两件事必须说成两件事
    deepStrictEqual(
      [zh.files.pptxBudgetLimited(0, 40), zh.files.pptxBudgetLimited(12, 40)],
      [
        "这份演示文稿的内容超出了大纲的解析上限，用默认应用打开。",
        "内容超出解析上限，只解析了前 12 页（共 40 页）",
      ],
    );
    deepStrictEqual(
      [en.files.pptxBudgetLimited(0, 40), en.files.pptxBudgetLimited(12, 40)],
      [
        "This presentation has more content than the outline can parse — open it with the default app.",
        "More content than the outline can parse — parsed the first 12 of 40 slides",
      ],
    );
    // 真正的体积超限（>50 MB）保留原文案
    deepStrictEqual(
      [zh.files.pptxBudgetLimited(0, 40).includes("文件太大"), en.files.pptxBudgetLimited(0, 40).includes("too large")],
      [false, false],
    );
    deepStrictEqual([zh.files.tooLarge("60 MB", "50 MB").includes("太大"), en.files.tooLarge("60 MB", "50 MB").includes("Too large")], [true, true]);
  });

  test("行数未知的文案：英文界面不露中文（0.1.16 之前是写死的中文）", () => {
    const cjk = /[\u4e00-\u9fff]/;
    // 专注左栏（悬停）与审查面板各一条；英文表里不能出现汉字
    deepStrictEqual([cjk.test(en.focus.linesUnknown), cjk.test(en.review.linesUnknown)], [false, false]);
    deepStrictEqual([zh.focus.linesUnknown, zh.review.linesUnknown], ["行数未知", "行数未知"]);
    // 两处是同一个计数器的同一个结论，英文也是同一句（左栏悬停时它与文件名挤一行，长句会把文件名挤没）
    deepStrictEqual(en.focus.linesUnknown, en.review.linesUnknown);
  });

  test("另存为的默认文件名：后缀跟着界面语言，.md 的中文串逐字不变", () => {
    deepStrictEqual([zh.doc.saveAsCopy("周报"), en.doc.saveAsCopy("weekly")], ["周报 副本.md", "weekly copy.md"]);
  });

  test("导出通用 Markdown 的默认文件名后缀：跟着界面语言，中文串逐字不变", () => {
    // 首部空格与**半角**括号都是主进程拼名字时要保留的（原字面量就是 ASCII 括号），改一个字节都会让默认名变形
    deepStrictEqual([zh.doc.exportPlainSuffix, en.doc.exportPlainSuffix], [" (通用)", " (plain)"]);
  });

  test("zh 的相对时间与数量：量词齐全，数字与汉字之间一个空格", () => {
    deepStrictEqual(
      [zh.time.minutesAgo(5), zh.time.hoursAgo(2), zh.time.daysAgo(3), zh.chat.subSessionCount(2)],
      ["5 分钟前", "2 小时前", "3 天前", "2 个子会话"],
    );
    deepStrictEqual([en.time.hoursAgo(2), en.chat.subSessionCount(1), en.chat.subSessionCount(2)], [
      "2h ago",
      "1 sub-session",
      "2 sub-sessions",
    ]);
  });
});

describe("读技能的过程行用词", () => {
  test("折叠统计行与技能芯片的类型词：中文写「技能」（不是英文 skill），英文写 skill——与用户技能同一套", () => {
    deepStrictEqual(zh.chat.rollupTool("skill"), "技能");
    deepStrictEqual(en.chat.rollupTool("skill"), "skill");
  });
});

describe("「和智能体一起做一个」的预填首句", () => {
  test("点名内置技能，后面是**完整的一句话**，不以冒号（半句话）收尾——用户看到的、智能体读到的都是一句完整的话", () => {
    for (const draft of [zh.plugins.makeWithAgentDraft, en.plugins.makeWithAgentDraft]) {
      ok(draft.startsWith("/skill:plugin-creator "), draft);
      const sentence = draft.slice("/skill:plugin-creator ".length).trim();
      ok(sentence.length >= 8, `句子太短：${sentence}`);
      doesNotMatch(sentence, /[:：]$/, `不能以冒号结尾：${sentence}`);
      match(sentence, /[.。!！?？]$/, `要以句号一类的标点收尾：${sentence}`);
    }
    // 中文界面预填中文、英文界面预填英文（语言信号跟着用户走，不是整条英文包装）
    match(zh.plugins.makeWithAgentDraft, /[\u4e00-\u9fff]/);
    doesNotMatch(en.plugins.makeWithAgentDraft, /[\u4e00-\u9fff]/);
  });
});

/* ---------------- 界面组件里不许写死的中文 / 全角标点 ---------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
// HERE = <repo>/src/renderer/src —— 扫的相对路径从仓库根算，失败信息里的路径会更好读
const REPO_ROOT = join(HERE, "..", "..", "..");
const FILES_DIR = join(HERE, "features", "files");

/** 仓库相对路径，统一正斜杠（Windows 下 `relative()` 给反斜杠） */
function relPath(path: string): string {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

/**
 * 用户可见的文字必须从 `t`（messages 表）来：写死的中文 / 全角标点在英文界面里会
 * 原样露出来（2026-11-28 双 diff 对照面板整块只有中文；2026-11-30 验收 D3 又发现
 * 全角括号与「」漏过了只认汉字的旧守卫）。
 *
 * 规则：**按 AST 扫字符串 / 模板串的静态段 / JSX 文本**（与主进程守卫共用
 * `shared/ui-text-scan.test-util.ts`），出现汉字或全角标点就失败。不按行剥注释——
 * `const url = "https://x"; const leak = "中文";` 里的 `//` 不是注释起点，按行剥会
 * 把后半行一起吃掉（2026-12-02 验收用这个反例打穿过旧守卫）。
 *
 * 日志（`console.warn("[pdf] …")`）在 renderer 里**不豁免**（#588 定的）：它们也是
 * 开发侧字符串，不属于产品文案；主进程那边才跳过 console.*。
 *
 * 扫哪些文件是**显式清单**，不收目录通配（`features/files/*.tsx` 除外——那个目录
 * 整块都在论文工作台的界面里，加一个组件就自动进守卫）。一个文件进来只有一个理由：
 * **它里面有会直接渲染到屏幕上的文字**。加新文件时把理由写进 why；如果那段文字在
 * 主进程，先看看隔壁 `src/main/ui-text-guard.test.ts` 的两种改法，不要往这里塞例外。
 *
 * **专职拼句子的纯模块**（`latex-settings-rows.ts`、`office/office-text.ts`）同样在
 * 清单里：它们不渲染组件，但产出的每个字符串都直接进屏幕，漏扫就是一类泄漏。
 * 新增这类模块时把它加进下面的 scanned 清单，why 写清「谁把它渲染出来」。
 *
 * 主进程写进界面的文案不在这个文件里（它扫的是 renderer / shared）；那种归
 * `src/main/ui-text-guard.test.ts` 管。
 */
describe("界面文案走 messages（英文界面不露中文与全角标点）", () => {
  test("显式清单里的 renderer / shared 文件没有写死的汉字或全角标点", () => {
    const tsxFiles = readdirSync(FILES_DIR)
      .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))
      .sort()
      .map((name) => join(FILES_DIR, name));
    const scanned: { path: string; why: string }[] = [
      ...tsxFiles.map((path) => ({ path, why: "论文工作台的组件（features/files 整块是界面）" })),
      { path: join(FILES_DIR, "latex-suggest.ts"), why: "补全候选的说明文字，经 latex-completion 接到 t" },
      { path: join(HERE, "features", "settings", "LatexSettings.tsx"), why: "设置页的 LaTeX 一段" },
      { path: join(HERE, "features", "settings", "latex-settings-rows.ts"), why: "自查清单右侧那一句（纯模块，按语言拼）" },
      { path: join(HERE, "features", "office", "office-text.ts"), why: "Office 提示条 / 回退错误的句子都在这里按语言拼（纯模块）" },
      { path: join(HERE, "fail-message.ts"), why: "主进程失败 → 界面文案的唯一出口（纯模块，按语言拼）" },
      { path: join(HERE, "features", "docx", "docx-review.ts"), why: "审阅条一行说改了什么（行内文字与 tooltip）" },
      {
        path: join(HERE, "features", "docx", "DocxView.tsx"),
        why: "文档面板本体：状态条 / 提示条 / 编缉宿主回执的失败句（agent 写入的 note 也渲染在这里）",
      },
      { path: join(HERE, "features", "docx", "docx-apply.ts"), why: "edit_docx 的回执：失败的码与事实在这里产生" },
      { path: join(HERE, "features", "docx", "docx-edit-host.ts"), why: "编辑宿主：没打开 / 引擎异常的回执" },
      { path: join(HERE, "features", "docx", "docx-edit-failure.ts"), why: "edit_docx 失败句按语言拼在这里（工具卡与面板共用）" },
      { path: join(HERE, "features", "docx", "DocxReviewBar.tsx"), why: "审阅条本身" },
      { path: join(REPO_ROOT, "src", "shared", "latex-recipes.ts"), why: "配方菜单的 9 条 label" },
      { path: join(HERE, "messages-en.ts"), why: "英文表本身：一条汉字 / 全角标点就是英文界面的直接泄漏" },
    ];
    const offenders: string[] = [];
    for (const { path } of scanned) {
      // renderer 口径：console.* 不豁免（主进程守卫才跳过开发日志）
      for (const hit of visibleTexts(relPath(path), readFileSync(path, "utf8"), { skipConsoleCalls: false })) {
        offenders.push(`${relPath(path)}:${hit.line}: ${hit.text}`);
      }
    }
    deepStrictEqual(offenders, []);
  });

  /**
   * 守卫的自我证明：它必须能抓到「同一行里、字符串里带 `//` 之后」的中文，也不能把
   * 注释里的中文当真。按行剥注释的旧写法在这两条上都是错的。
   */
  test("哨兵自检：同一行的 // 不掩盖后面的字符串；注释里的中文不算", () => {
    const sample = [
      'const url = "https://example.com"; const leak = "中文";',
      "const onlyComment = 1; // 注释里的中文不算",
      "/* 块注释里的中文也不算 */",
      "const tpl = `前${url}后（全角）`;",
      "const jsx = <span>中文</span>;",
      'console.warn("renderer 的日志也要抓");',
    ].join("\n");
    deepStrictEqual(
      visibleTexts("sample.tsx", sample, { skipConsoleCalls: false }).map((hit) => [hit.line, hit.text, hit.kind]),
      [
        [1, "中文", "string"],
        [4, "前", "template"],
        [4, "后（全角）", "template"],
        [5, "中文", "jsx"],
        [6, "renderer 的日志也要抓", "string"],
      ],
    );
  });
});
