import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { describe, test } from "node:test";
import { readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { en } from "./messages-en.ts";
import { zh } from "./messages-zh.ts";
import { visibleTexts } from "../../shared/ui-text-scan.test-util.ts";
import { readSource } from "../../shared/source-text.test-util.ts";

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
  // 其他应用的名字：共享工作区里「未署名」会话的来源（经 Orca 开的，2026-12-05）
  "Orca",
  // 设置 › 互联（2026-12-05）：连互联电脑的协议、身份核实用的组网产品、助手脚本要的程序名——用户照着排查要认得出
  "SSH",
  "Tailscale",
  "python3",
  // 给智能体的提示词里要它读的主机密钥类型
  "ED25519",
  // 互联的线路页：Tailscale 的 DNS 功能名与它给的全名后缀、ssh 的登录方式名与配置项名、要管理员权限的命令名——照着排查要认得出
  "MagicDNS",
  "ts.net",
  "password",
  "keyboard-interactive",
  "GatewayPorts",
  "sudo",
  // 中转站常驻转发：装不上时说对方机器缺的服务管理器名
  "systemd",
  // 自己配中转站：脚本用到的防火墙程序名，与请人放行时说的协议名
  "ufw",
  "TCP",
  // 发给中转站主人的消息：读的人管服务器，「域名或 IP 地址」是他们的说法
  "IP",
  // 互联电脑搭建引导（2026-12-19）：VPN（网络类别的通称，中文里也照写）、PowerShell（Windows 自带的终端程序名）、
  // claude（Claude Code 的命令名：「运行一次 claude 并登录」）
  "VPN",
  "PowerShell",
  "claude",
  // 会话保留天数（2026-12-19）：Claude Code 设置文件的文件名与键名，手动改时要照着找
  "settings.json",
  "cleanupPeriodDays",
  // Mac 当互联电脑：缺 python3 时照着敲的命令（xcode-select --install），看不出登录时照着跑的 claude doctor
  "Mac",
  "xcode-select",
  "install",
  "doctor",
  // 给团队建账号：只在这个系统上做得了，脚本要的建账号命令名——不是的时候照着说
  "Linux",
  "useradd",
  // 品牌
  "orbita",
  "GitHub",
  // Chrome DevTools Protocol：电脑使用的浏览器通道就靠它（computerUse.browserInfo 讲「启动到 CDP 就绪」）
  "CDP",
  // 电脑使用（cu/full）的专名：档位名与微软 / Windows 组件名
  "L1",
  "L2",
  "L2b",
  "L3",
  "OS",
  "UIA",
  "Win11",
  "MXC",
  "IsolationSession",
  "IsoSession",
  "EnumWindows",
  "Node",
  "RDP",
  "NoVNC",
  "VNC",
  "QEMU",
  "WHPX",
  "Hyper-V",
  "guest",
  // 开发者后端的门（电脑使用）：环境变量名与仓库里的构建脚本——用户要照抄的字面量。
  // 环境变量 ORBITA_CU_DEV_BACKENDS 被分词成四段；脚本路径里的目录被「路径先剔掉」规则
  // 处理，只剩开头的 scripts。
  "ORBITA",
  "CU",
  "DEV",
  "BACKENDS",
  "scripts",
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
  // 互联电脑地址带端口（2026-12-24）：带端口的 IPv6 还不支持（网络协议名，原样照写）
  "IPv6",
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
  // 设置 › 互联「装哪种智能体」里的两家命令行智能体（产品名）
  "Codex",
  "Antigravity",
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
  // 隔离档位的平台与编号（电脑使用的能力检测：档位是产品术语，L1/L2/L3 不译）
  "Windows",
  "Linux",
  "WSL2",
  "L1",
  "L2",
  "L3",
  // TeX 辅助文件的扩展名（清理辅助文件那条文案里要指名删的是什么）
  "aux",
  "log",
  // 文件名
  "mcp.json",
  "remote.json",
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
  "cloud.teamAccount.team.joined": [["实验组", ["一号机"], []], ["", ["一号机", "二号机"], ["三号机"]], ["实验组", [], ["三号机"]]],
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
  // 邀请消息：第三个参数是指纹列表（没有 / 一个 / 两个）；第 3 步那句按有没有邀请换说法
  "cloud.invite.message": [["1", "3", []], ["1", "3", ["3"]], ["1", "3", ["1", "3"]], ["1", "3", [], "direct"], ["1", "3", [], "tailscale"], ["1", "3", [], "relay"], ["1", "3", [], null, "3"]],
  // 团队的邀请消息：第一个参数是团队名，其余同上
  "team.inviteMessage": [["1", "1", "3", []], ["1", "1", "3", ["3"]], ["1", "1", "3", [], "relay"], ["1", "1", "3", [], null, "3"]],
  "cloud.members.inviting": [[0], [1], [5]],
  // 线路：参数是线路的名字；要问中转站主人的话有没填好的（中转站地址为 null）与填好的
  "cloud.route.saved": [["Tailscale"]],
  "cloud.relaySetup.ownerRequest": [[null, "2222", "3", "3", "3"], ["3", "2222", "3", "3", "3"]],
  "cloud.join.sendKey": [[true], [false]],
  "cloud.invite.block": [["1", "3", []], ["1", "3", ["3"]], ["1", "3", [], "relay"]],
  // 给智能体的提示词：公钥与示例邀请都是参数，守卫只看外面那几句
  "cloud.agent.prompt": [["3", "3"]],
  "cloud.ask.editing": [["工作站"]],
  "cloud.ask.line.numbers": [[20, 0, 42.4, 80, 300], [20, 3, null, null, 300]],
  "cloud.ask.line.tsRelayed": [["derp", "tok"], ["derp", null], ["peer-relay", null]],
  "cloud.ask.line.suggest": [[["换个网络试试"]], [["换个网络试试", "改用中转站"]]],
  "settings.me.list": [[["一号机"]], [["一号机", "二号机"]], [["一号机", "二号机", "三号机"]]],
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
      const bare = text.replace(/\/[\w./-]+/g, " ").replace(/\d+(?:\.\d+)?[kKM]\b/g, " ");
      // 带点、连字符的算一个词（mcp.json、SKILL.md）；单个大写字母是按键（Ctrl+Alt+D）
      const words = bare.match(/[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*/g) ?? [];
      const bad = words.filter((word) => !ALLOWED_LATIN.has(word) && !/^[A-Z]$/.test(word));
      if (bad.length > 0) offenders.push(`${path}: ${bad.join(", ")}  ←  ${text}`);
    }
    deepStrictEqual(offenders, []);
  });

  test("一起用工作区与互联电脑的人只叫「队友」/ teammate：退役的叫法不回来", () => {
    const retiredZh = /同事|同伴|伙伴|合作者/;
    const retiredEn = /\b(?:colleagues?|co-?workers?|collaborators?|peers?|mates?|companions?)\b/i;
    // 不指人的：天体的伴星
    const keptEn: Readonly<Record<string, RegExp>> = {
      "gravity.kindCompanion": /^Companion star$/,
    };
    const hits = (table: typeof zh | typeof en, retired: RegExp, kept: Readonly<Record<string, RegExp>>): string[] =>
      flatten(table)
        .filter(({ path, text }) => retired.test(text) && !(kept[path]?.test(text) ?? false))
        .map(({ path, text }) => `${path}: ${text}`);
    deepStrictEqual(hits(zh, retiredZh, {}), []);
    deepStrictEqual(hits(en, retiredEn, keptEn), []);
  });

  test("zh 用全角标点：不出现半角逗号、问号、冒号、括号接汉字", () => {
    const offenders = flatten(zh)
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
      { path: join(HERE, "features", "docx", "DocxReviewBar.tsx"), why: "审阅条本身" },
      { path: join(REPO_ROOT, "src", "shared", "latex-recipes.ts"), why: "配方菜单的 9 条 label" },
      { path: join(HERE, "messages-en.ts"), why: "英文表本身：一条汉字 / 全角标点就是英文界面的直接泄漏" },
    ];
    const offenders: string[] = [];
    for (const { path } of scanned) {
      // renderer 口径：console.* 不豁免（主进程守卫才跳过开发日志）
      for (const hit of visibleTexts(relPath(path), readSource(path), { skipConsoleCalls: false })) {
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

describe("互联电脑搭建引导的文案（2026-12-19）", () => {
  test("两条路收尾前的提醒：登录能看到什么、Claude Code 用量算谁的——中英各一句，钉死", () => {
    deepStrictEqual(
      [en.cloud.guide.noticeAccess, en.cloud.guide.noticeBilling],
      [
        "Whoever has this login can see everything under that account on the server.",
        "Claude Code usage on the linked computer is billed to whoever is logged in to Claude Code there.",
      ],
    );
    deepStrictEqual(
      [zh.cloud.guide.noticeAccess, zh.cloud.guide.noticeBilling],
      ["拿到这个登录的人，能看到服务器上这个账号下的一切。", "互联电脑上的 Claude Code 用量，记在那台服务器上登录 Claude Code 的人的账上。"],
    );
    deepStrictEqual(
      [en.cloud.guide.reach, zh.cloud.guide.reach],
      [
        "Their computers must be able to reach the server, for example on the same network, over a VPN, or through a mesh network such as Tailscale.",
        "队友的电脑必须能连到服务器，比如在同一个网络里、通过 VPN，或者用 Tailscale 这类组网工具。",
      ],
    );
  });

  test("命令在哪儿跑说清楚（教程里只剩服务器上的命令）", () => {
    deepStrictEqual([en.cloud.guide.runOnServerAdmin, en.cloud.guide.runOnServerAs("team")], ["Run on the server, as an administrator", "Run on the server, as team"]);
    deepStrictEqual([zh.cloud.guide.runOnServerAdmin, zh.cloud.guide.runOnServerAs("team")], ["在服务器上以管理员身份运行", "在服务器上以 team 的身份运行"]);
  });

  test("共享账号为什么不用自己的、Claude Code 怎么装（不编安装命令）", () => {
    match(en.cloud.guide.stepAccount, /everyone who gets this login can read everything that account can read/);
    match(zh.cloud.guide.stepAccount, /拿到这个登录的人，能读这个账号能读的一切/);
    strictEqual(
      en.cloud.guide.stepClaude("team"),
      "Switch to team, install Claude Code there following its official instructions, then run claude once and log in.",
    );
    strictEqual(zh.cloud.guide.stepClaude("team"), "切换到 team，按 Claude Code 的官方说明在这个账号下安装它，然后运行一次 claude 并登录。");
  });

  test("网络不点名必需的产品：Tailscale 只作为「比如」出现；任何互联电脑文案都不提 ssh-copy-id", () => {
    for (const table of [en, zh]) {
      const texts = [table.cloud.next["not-found"], table.cloud.next.timeout(), table.cloud.guide.reach];
      for (const text of texts) {
        match(text, table === en ? /such as Tailscale/ : /Tailscale 这类/);
        match(text, /VPN/);
      }
      const all = JSON.stringify(table.cloud, (_key, value: unknown) => (typeof value === "function" ? String(value) : value));
      doesNotMatch(all, /ssh-copy-id/);
    }
  });
});

describe("慢线路与记不下指纹的文案（2026-12-24）", () => {
  test("超时分两种：没连到照旧；连到了没答完说线路慢、再试常常就好，不让人去查互联电脑开没开", () => {
    strictEqual(en.cloud.reason.timeout("dev@gpubox"), "Can't reach it: the connection timed out.");
    strictEqual(zh.cloud.reason.timeout("dev@gpubox"), "连不上：连接超时。");
    match(en.cloud.reason.timeout("dev@gpubox", true), /^Reached it, .*slow or unstable/);
    match(zh.cloud.reason.timeout("dev@gpubox", true), /^连到了，.*线路慢或者不稳定/);
    match(en.cloud.next.timeout(true), /Trying again often works/);
    match(zh.cloud.next.timeout(true), /再试一次常常就能连上/);
    doesNotMatch(zh.cloud.next.timeout(true), /开着没有/);
  });

  test("记不下 / 记了还不认：说发生了什么，不出现 known_hosts 这类文件名", () => {
    for (const text of [zh.cloud.connect.hostKeyFailed, zh.cloud.connect.hostKeyStuck("dev@gpubox"), zh.cloud.connect.stillTrying]) {
      doesNotMatch(text, /known_hosts|ssh-keygen/);
    }
    match(zh.cloud.connect.hostKeyStuck("dev@gpubox"), /指纹已经记下了，但 ssh 还是不认/);
    match(en.cloud.connect.hostKeyStuck("dev@gpubox"), /was recorded, but ssh still doesn't accept/);
    match(zh.cloud.connect.stillTrying, /45 秒/);
    match(en.cloud.connect.stillTrying, /45 seconds/);
  });
});

describe("一条路添加互联电脑与邀请同事的文案（2026-12-21）", () => {
  test("邀请消息（2026-12-24 起）：一句「打开 设置 › 互联 › 添加互联电脑，整段贴进去」，下面一行一项：名称、地址、每一个主机指纹", () => {
    const fps = ["SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ", "SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"];
    strictEqual(
      zh.cloud.invite.message("gpubox", "dev@gpubox:2201", fps),
      `邀请你和 gpubox 互联。在 Orbita 里打开 设置 › 互联 › 添加互联电脑，把这一整段话贴进去。\n\n名称：gpubox\n地址：dev@gpubox:2201\n主机指纹：${fps[0]}\n主机指纹：${fps[1]}`,
    );
    strictEqual(
      en.cloud.invite.message("gpubox", "dev@gpubox:2201", fps),
      `You're invited to link with gpubox. In Orbita, open Settings › Interconnect › Add linked computer and paste this whole message.\n\nName: gpubox\nAddress: dev@gpubox:2201\nHost fingerprint: ${fps[0]}\nHost fingerprint: ${fps[1]}`,
    );
    for (const table of [en, zh]) {
      // 读不到指纹：不写指纹那几行，一个字都不提指纹
      doesNotMatch(table.cloud.invite.message("gpubox", "dev@gpubox", []), /SHA256|指纹|fingerprint/i);
    }
  });

  test("带端口的地址（2026-12-24）：邀请消息里原样是 用户@主机:端口，不出现 ssh 用户@主机:端口 这种跑不通的命令", () => {
    for (const table of [en, zh]) {
      const message = table.cloud.invite.message("gpubox", "dev@gpubox:2201", []);
      doesNotMatch(message, /ssh\s+(?:-\S+\s+)*dev@gpubox:2201/);
      match(message, /dev@gpubox:2201$/m);
    }
  });

  test("带端口的地址：端口写坏了说的是 1 到 65535；IPv6 带端口说还不支持；连不上时补的那句带着端口号", () => {
    match(en.cloud.sshPortInvalid, /1 to 65535/);
    match(zh.cloud.sshPortInvalid, /1 到 65535/);
    match(en.cloud.sshIpv6Port, /IPv6.*aren't supported yet/);
    match(zh.cloud.sshIpv6Port, /IPv6.*暂时还不支持/);
    strictEqual(en.cloud.checkPort(2201), "Also check that the port number 2201 is right.");
    strictEqual(zh.cloud.checkPort(2201), "也核对一下端口号 2201 对不对。");
    // 连不上的那句不报地址（标题或卡头已经点了名）；端口号由 checkPort 那一句补上，「端口不对」照样看得出来
    for (const table of [en, zh]) {
      doesNotMatch(table.cloud.reason.refused("dev@gpubox:2201"), /gpubox|2201/);
      doesNotMatch(table.cloud.reason.timeout("dev@gpubox:2201"), /gpubox|2201/);
      match(table.cloud.checkPort(2201), /2201/);
    }
  });

  test("第一次连、没有可比的指纹：一句话说没有邀请可比 / 邀请里没带，不再请人去问对方指纹应该是什么", () => {
    strictEqual(zh.cloud.connect.hostKeyNoCheck, "第一次连这台电脑，没有邀请可以核对它。");
    strictEqual(zh.cloud.connect.hostKeyNoneInInvite, "第一次连这台电脑，邀请里没有可以核对的主机指纹。");
    strictEqual(zh.cloud.connect.hostKeyTrust, "继续");
    for (const table of [en, zh]) doesNotMatch(JSON.stringify(table.cloud.connect), /ask them what it should be|问对方它应该是什么/);
  });

  test("添加这条路上不出现命令：新文案里没有 ssh-keygen / sudo / authorized_keys", () => {
    for (const table of [en, zh]) {
      const all = JSON.stringify([table.cloud.connect, table.cloud.invite, table.cloud.join], (_key, value: unknown) => (typeof value === "function" ? String(value) : value));
      doesNotMatch(all, /ssh-keygen|sudo|authorized_keys|ssh-copy-id/);
    }
  });
});

describe("添加互联电脑的四步（2026-12-24）", () => {
  test("四步的名字与做完后的那一行", () => {
    deepStrictEqual(zh.cloud.join.step, { find: "找到互联电脑", verify: "确认是这台", admit: "让互联电脑认识你", name: "起个名字" });
    strictEqual(zh.cloud.join.back, "互联");
    strictEqual(en.cloud.join.back, "Interconnect");
    strictEqual(zh.cloud.join.title("gpubox"), "加入 gpubox");
    strictEqual(zh.cloud.join.verifiedInvitation, "和邀请里写的一致。");
    strictEqual(zh.cloud.join.verifiedKnown, "这台电脑以前确认过。");
    strictEqual(zh.cloud.join.unfinished("gpubox"), "gpubox · 还没加完");
    strictEqual(en.cloud.join.unfinished("gpubox"), "gpubox · not finished");
  });

  test("指纹对不上：说先别继续、去问邀请你的人、重装过就请对方重发一份；没有「仍然继续」", () => {
    match(zh.cloud.join.mismatch, /不一样。先别继续/);
    match(zh.cloud.join.mismatchNext, /问邀请你的人.*重新发一份邀请/);
    match(en.cloud.join.mismatchNext, /Ask the person who invited you.*fresh invitation/);
    for (const table of [en, zh]) doesNotMatch(JSON.stringify(table.cloud.join), /anyway|仍然继续|还是继续/i);
  });

  test("第 3 步一句话：发给谁按有没有邀请换说法；自己会继续；不再报地址（标题已经点了名）", () => {
    match(zh.cloud.join.sendKey(true), /发给邀请你的人，.*自己继续/);
    match(zh.cloud.join.sendKey(false), /发给管这台互联电脑的人/);
    match(en.cloud.join.sendKey(true), /the person who invited you/);
    match(en.cloud.join.sendKey(false), /whoever manages the linked computer/);
  });
});

describe("会话保留天数的文案（2026-12-19）", () => {
  test("说「删除超过 N 天的会话」，不说什么时候删；共享上来的副本不受影响", () => {
    deepStrictEqual(
      [en.cloud.retention.short(30, true), en.cloud.retention.short(14, false)],
      [
        "Claude Code here deletes sessions older than 30 days (its default); copies shared from people's own computers are not affected.",
        "Claude Code here deletes sessions older than 14 days; copies shared from people's own computers are not affected.",
      ],
    );
    deepStrictEqual(
      [zh.cloud.retention.short(30, true), zh.cloud.retention.short(14, false)],
      [
        "这里的 Claude Code 会删除超过 30 天的会话（这是它的默认值），从各人自己电脑共享上来的副本不受影响。",
        "这里的 Claude Code 会删除超过 14 天的会话，从各人自己电脑共享上来的副本不受影响。",
      ],
    );
    deepStrictEqual([en.cloud.retention.fix(3650), zh.cloud.retention.fix(3650)], ["To keep them much longer, set the retention to 3650 days:", "想保留得久得多，把保留天数设为 3650："]);
  });

  test("不说 3650 是上限、不说永久", () => {
    for (const table of [en, zh]) {
      const all = JSON.stringify(
        [table.cloud.retention, table.cloud.guide.stepRetention],
        (_key, value: unknown) => (typeof value === "function" ? String((value as (...args: unknown[]) => unknown)(30, 3650)) : value),
      );
      doesNotMatch(all, /forever|permanent|maximum|max\b|never delete|永久|永远|上限|最多|不会删/i);
    }
  });
});

describe("改名「互联」之后旧词不回来", () => {
  test("zh 表里没有「云电脑」，en 表里没有 cloud computer（不分大小写）", () => {
    deepStrictEqual(flatten(zh).filter(({ text }) => text.includes("云电脑")).map(({ path, text }) => `${path}: ${text}`), []);
    deepStrictEqual(flatten(en).filter(({ text }) => /cloud computer/i.test(text)).map(({ path, text }) => `${path}: ${text}`), []);
  });

  test("互联这几张表里 zh 不说「云端」，en 不说 cloud", () => {
    const tables = ["cloud", "remote", "remoteChat", "remoteMirror", "share", "notes", "comments", "teammates"] as const;
    const hits = (table: typeof zh | typeof en, bad: (text: string) => boolean): string[] =>
      tables.flatMap((name) => flatten(table[name], name).filter(({ text }) => bad(text)).map(({ path, text }) => `${path}: ${text}`));
    deepStrictEqual(hits(zh, (text) => text.includes("云端")), []);
    deepStrictEqual(hits(en, (text) => /\bcloud\b/i.test(text)), []);
  });

  test("功能名：设置里与侧栏里写「互联」/ Interconnect；一台写「互联电脑」/ linked computer", () => {
    deepStrictEqual([zh.settings.tabs.cloud, zh.cloud.title, zh.remote.section, zh.cloud.add], ["互联", "互联", "互联", "添加互联电脑"]);
    deepStrictEqual([en.settings.tabs.cloud, en.cloud.title, en.remote.section, en.cloud.add], ["Interconnect", "Interconnect", "Interconnect", "Add linked computer"]);
    deepStrictEqual([zh.cloud.status.ok, en.cloud.status.ok], ["状态：一切正常", "Status: all good"]);
  });

  test("带名字的句子：名字进句子，中文按拉丁字母补空格", () => {
    strictEqual(zh.remoteChat.offline("gpubox"), "连不上 gpubox。");
    strictEqual(zh.remoteChat.whereTip("游戏开发", "gpubox", "/home/shared/game"), "游戏开发 · gpubox · /home/shared/game");
    strictEqual(zh.remoteChat.sendOffline("gpubox"), "没发出去：连不上 gpubox。");
    strictEqual(en.remoteChat.turnAuth("gpubox"), "Claude Code isn't signed in on gpubox, or its login has expired. Sign in to Claude Code on gpubox, then send again.");
    strictEqual(zh.share.stopAsk("gpubox"), "gpubox 上的副本会被删掉。别人已经看过的内容收不回来。");
    strictEqual(zh.share.state["pending-unlink"]("gpubox"), "已停止共享。gpubox 上的副本等连上就删掉。");
    strictEqual(en.share.state["pending-unlink"]("gpubox"), "Sharing stopped. The copy on gpubox will be deleted as soon as gpubox is reachable.");
  });

  test("互联电脑会话的输入框不收会话引用：那一句写机器的名字", () => {
    strictEqual(zh.remoteChat.refuseRef("gpubox"), "gpubox 上的智能体现在读不了别的会话，这里先不能引用。");
    strictEqual(zh.remoteChat.refuseRef("实验室"), "实验室上的智能体现在读不了别的会话，这里先不能引用。");
    strictEqual(en.remoteChat.refuseRef("gpubox"), "The agent on gpubox can't read other sessions yet, so they can't be referenced here.");
  });

  test("评论：发不出去、写不了的那一句写机器的名字；只在本机的那句不提机器", () => {
    strictEqual(zh.comments.postFailed.offline("gpubox"), "没发出去：连不上 gpubox。评论还在框里。");
    strictEqual(zh.comments.postFailed.offline("实验室"), "没发出去：连不上实验室。评论还在框里。");
    strictEqual(en.comments.postFailed.offline("gpubox"), "Not sent: can't reach gpubox. Your comment stays here.");
    strictEqual(zh.comments.blocked["no-name"]("gpubox"), "先在 gpubox 上起个名字才能写评论。");
    strictEqual(zh.comments.privateVisibility.startsWith("只有你看得到"), true);
    strictEqual(zh.sidebar.shareThisComments(2), "共享这条（2 条评论会一起共享）");
    strictEqual(zh.comments.visibility("gpubox"), "能登录 gpubox 的人都读得到。");
    strictEqual(zh.comments.quoteRefused.remote("gpubox"), "主区开着 gpubox 上的会话，那里的输入框还收不了引用。");
  });

  test("会话胶囊上的名字：队友的写「谁 · 标题」", () => {
    strictEqual(zh.composer.linkedChipName("Sam Lee", "推第 3 节"), "Sam Lee · 推第 3 节");
    strictEqual(en.composer.linkedChipName("Sam Lee", "Fix the loader"), "Sam Lee · Fix the loader");
  });
});
