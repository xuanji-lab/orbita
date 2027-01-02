import { deepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import { GALAXY_TILT, galaxyBatterySaverOf,
  SIDEBAR_INTERCONNECT_DEFAULT,
  sidebarInterconnectOf,
  ANSWER_PREFERENCE_MAX_LENGTH,
  answerPreferencesFor, galaxyZoomOf, galaxyAzimuthOf, galaxyTiltOf, galaxyTurntableOf,
  APP_MODE_DEFAULT,
  effectiveAppMode,
  FEATURE_IDS,
  featureOn,
  featuresOff,
  ORCHESTRA_VIEW_DEFAULT,
  ORCHESTRA_ENTRY_DEFAULT,
  sessionCompaction,
  BOARD_DAYS_DEFAULT,
  effectiveLanguage,
  clampRightPanelWidth,
  COMPACTION_DEFAULT,
  COMPACTION_PERCENT,
  effectiveIntentSettings,
  effectiveAllowNetwork,
  effectiveGuestAllowExe,
  effectiveGuestBrowser,
  effectiveComputerUseBackend,
  parseComputerUse,
  DEFAULT_SETTINGS,
  DRAWER_WIDTH,
  parseSettings,
  parseUsagePet,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  THEME_PREFERENCES,
} from "./settings.ts";
import {
  COMPUTER_USE_DEFAULT_ALLOW_NETWORK,
  COMPUTER_USE_DEFAULT_BACKEND,
  COMPUTER_USE_DEFAULT_BROWSER,
  COMPUTER_USE_BROWSER_CHOICES,
} from "./computer-use.ts";

describe("parseSettings", () => {
  it("四档主题都认（含 black 手动档）", () => {
    for (const theme of THEME_PREFERENCES) {
      deepStrictEqual(parseSettings({ theme }), { theme, drawer: DEFAULT_SETTINGS.drawer });
    }
  });

  it("默认是 system——没表态就跟着系统走", () => {
    deepStrictEqual(DEFAULT_SETTINGS.theme, "system");
    deepStrictEqual(parseSettings({}), DEFAULT_SETTINGS);
  });

  // 这个文件在用户目录里、手改得到：坏值不该让应用起不来，
  // 也不该把任意字符串流进渲染层的 data-theme
  it("不认识的主题名退回默认", () => {
    deepStrictEqual(parseSettings({ theme: "midnight" }), DEFAULT_SETTINGS);
    deepStrictEqual(parseSettings({ theme: 42 }), DEFAULT_SETTINGS);
    deepStrictEqual(parseSettings({ theme: null }), DEFAULT_SETTINGS);
  });

  it("删除的纸面主题及改名前 id 都回落 system，继续跟随系统深浅", () => {
    for (const theme of ["copybook", "typescript", "manuscript"]) {
      deepStrictEqual(parseSettings({ theme }), DEFAULT_SETTINGS);
    }
  });

  it("退役档 dark（Warm）迁移到 graphite——同为「不近黑的暗档」的继任", () => {
    deepStrictEqual(parseSettings({ theme: "dark" }), { theme: "graphite", drawer: DEFAULT_SETTINGS.drawer });
  });

  it("整个文件坏掉也退回默认", () => {
    deepStrictEqual(parseSettings(null), DEFAULT_SETTINGS);
    deepStrictEqual(parseSettings("dark"), DEFAULT_SETTINGS);
    deepStrictEqual(parseSettings([]), DEFAULT_SETTINGS);
  });

  it("不认识的字段丢掉，不原样带过去", () => {
    deepStrictEqual(parseSettings({ theme: "graphite", fontScale: 2, nested: { a: 1 } }), {
      theme: "graphite",
      drawer: DEFAULT_SETTINGS.drawer,
    });
  });
});

describe("parseSettings: drawer 字段", () => {
  it("旧文件没有 drawer 字段：退回默认（收起 / 320 / 无停靠）", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }).drawer, DEFAULT_SETTINGS.drawer);
  });

  it("合法值原样保留；宽度取整", () => {
    const parsed = parseSettings({ drawer: { width: 412.7, docked: ["a", "b"] } });
    deepStrictEqual(parsed.drawer, { width: 413, docked: ["a", "b"] });
  });

  it("越界宽度不钳制、退回默认——钳制是渲染层拖拽的事，这里不猜", () => {
    deepStrictEqual(
      parseSettings({ drawer: { width: 99 } }).drawer.width,
      DRAWER_WIDTH.default,
    );
    deepStrictEqual(
      parseSettings({ drawer: { width: 9999 } }).drawer.width,
      DRAWER_WIDTH.default,
    );
  });

  it("坏值逐字段退回默认：非字符串的停靠 id 直接丢", () => {
    deepStrictEqual(parseSettings({ drawer: { width: "wide", docked: "all" } }).drawer, {
      width: DRAWER_WIDTH.default,
      docked: [],
    });
    deepStrictEqual(
      parseSettings({ drawer: { width: 380, docked: [1, "a", null] } }).drawer.docked,
      ["a"],
    );
  });

  it("drawer 整体不是对象：整体退回默认，theme 不受牵连", () => {
    const parsed = parseSettings({ theme: "light", drawer: "collapsed" });
    deepStrictEqual(parsed.theme, "light");
    deepStrictEqual(parsed.drawer, DEFAULT_SETTINGS.drawer);
  });
});

describe("clampRightPanelWidth：区间是 pane 的 1/3–2/3（P = chat 主区 + 右栏）", () => {
  // 2026-09-22 wafo 澄清：这条比例规则只管 chat 与右栏这一对，左侧栏不在其中
  it("区间两端就是 P/3 与 2P/3", () => {
    deepStrictEqual(clampRightPanelWidth(400, 1200), 400);
    deepStrictEqual(clampRightPanelWidth(800, 1200), 800);
    // 下端：右栏 400 = P/3，chat 拿走剩下的 800
    deepStrictEqual(400, 1200 / 3);
    // 上端：右栏 800 = 2P/3，chat 只剩 400
    deepStrictEqual(800, (1200 * 2) / 3);
  });

  it("区间内原样收下并取整", () => {
    deepStrictEqual(clampRightPanelWidth(500, 1200), 500);
    deepStrictEqual(clampRightPanelWidth(500.4, 1200), 500);
  });

  it("越界两头都夹回来", () => {
    deepStrictEqual(clampRightPanelWidth(320, 1200), 400);
    deepStrictEqual(clampRightPanelWidth(1100, 1200), 800);
  });

  it("pane 小到 P/3 落在地板以下时地板接管（上限仍按 2P/3）", () => {
    // P = 900：P/3 = 300 > 260；P = 780：P/3 = 260 = 地板 → 下界 260；上界 2P/3 = 520
    deepStrictEqual(clampRightPanelWidth(100, 780), 260);
    deepStrictEqual(clampRightPanelWidth(320, 780), 320);
    deepStrictEqual(clampRightPanelWidth(600, 780), 520);
  });

  it("地板压过上限的退化情况：返回地板，宁可挤 chat 也不把右栏收成一条线", () => {
    // P = 360：上界 2P/3 = 240 < 地板 260（2026-10-19 顶部工具栏方案 B v2：右栏最窄 260）
    deepStrictEqual(clampRightPanelWidth(320, 360), 260);
    deepStrictEqual(clampRightPanelWidth(100, 360), 260);
  });

  it("量不到 P（元素未挂载）时只保地板，不拿假的 P 去夹", () => {
    deepStrictEqual(clampRightPanelWidth(320, 0), 320);
    deepStrictEqual(clampRightPanelWidth(100, 0), 260);
    deepStrictEqual(clampRightPanelWidth(320, Number.NaN), 320);
  });

  it("非数的宽度退到地板，再按 P 夹", () => {
    deepStrictEqual(clampRightPanelWidth(Number.NaN, 1200), 400);
  });
});

describe("parseSettings 的 sidebarWidth", () => {
  it("缺席 = 没拖过，不落这个键（默认宽度不写进用户的文件）", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }).sidebarWidth, undefined);
  });

  it("合法值收下并取整", () => {
    deepStrictEqual(parseSettings({ sidebarWidth: 320 }).sidebarWidth, 320);
    deepStrictEqual(parseSettings({ sidebarWidth: 301.6 }).sidebarWidth, 302);
  });

  // 左栏的区间是固定像素，存储层判得了：这个文件用户手改得到，
  // 一个 4000 该被丢掉，而不是被「猜」成 400
  it("区间 240–400 之外一律丢掉，不钳制", () => {
    deepStrictEqual(parseSettings({ sidebarWidth: SIDEBAR_WIDTH_MIN }).sidebarWidth, 240);
    deepStrictEqual(parseSettings({ sidebarWidth: SIDEBAR_WIDTH_MAX }).sidebarWidth, 400);
    deepStrictEqual(parseSettings({ sidebarWidth: 239 }).sidebarWidth, undefined);
    deepStrictEqual(parseSettings({ sidebarWidth: 401 }).sidebarWidth, undefined);
    deepStrictEqual(parseSettings({ sidebarWidth: 4000 }).sidebarWidth, undefined);
  });

  it("非数一律丢掉", () => {
    deepStrictEqual(parseSettings({ sidebarWidth: "wide" }).sidebarWidth, undefined);
    deepStrictEqual(parseSettings({ sidebarWidth: Number.NaN }).sidebarWidth, undefined);
    deepStrictEqual(parseSettings({ sidebarWidth: null }).sidebarWidth, undefined);
  });

  it("坐错位置的宽度不串台：两个宽度各记各的（区间也各是各的）", () => {
    const parsed = parseSettings({ sidebarWidth: 360, rightPanelWidth: 420 });
    deepStrictEqual(parsed.sidebarWidth, 360);
    deepStrictEqual(parsed.rightPanelWidth, 420);
  });
});

describe("parseSettings 的 rightPanelWidth", () => {
  it("缺席 = 没拖过，不落这个键", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }).rightPanelWidth, undefined);
  });

  // 右栏的上界依赖当前 pane 宽度（clampRightPanelWidth），存储层判不了：
  // 一个在 4K 屏上存下的 900 在笔记本上越界，但它不是坏值——夹取交给渲染层
  it("只拦 < 地板（260，2026-10-19 顶部工具栏方案 B v2）的坏值，大值留着交给渲染层夹", () => {
    deepStrictEqual(parseSettings({ rightPanelWidth: 260 }).rightPanelWidth, 260);
    deepStrictEqual(parseSettings({ rightPanelWidth: 200 }).rightPanelWidth, undefined);
    deepStrictEqual(parseSettings({ rightPanelWidth: 411.4 }).rightPanelWidth, 411);
    deepStrictEqual(parseSettings({ rightPanelWidth: 150 }).rightPanelWidth, undefined);
    deepStrictEqual(parseSettings({ rightPanelWidth: 900 }).rightPanelWidth, 900);
    deepStrictEqual(parseSettings({ rightPanelWidth: "wide" }).rightPanelWidth, undefined);
  });
});

describe("parseSettings 对已删除的 channelColumnWidth（通道列随面板删除）", () => {
  it("存量文件里还带着这个键：解析不炸、产物与没有它时相同（白名单纪律：不认识的键丢掉）", () => {
    deepStrictEqual(
      parseSettings({ theme: "graphite", channelColumnWidth: 320 }),
      parseSettings({ theme: "graphite" }),
    );
  });
});

describe("parseSettings 的 compaction（A-1）", () => {
  it("出厂默认：剩余 20%、自动压缩开", () => {
    deepStrictEqual(COMPACTION_DEFAULT, { reservePercent: 20, enabled: true });
  });

  it("缺席 = 用户从没动过它，不落这个键", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }), {
      theme: "graphite",
      drawer: DEFAULT_SETTINGS.drawer,
    });
  });

  it("合法值原样收下", () => {
    deepStrictEqual(parseSettings({ compaction: { reservePercent: 10, enabled: false } }), {
      theme: "system",
      drawer: DEFAULT_SETTINGS.drawer,
      compaction: { reservePercent: 10, enabled: false },
    });
  });

  it("百分比越界回 20——手改出 200 等于上限的两倍才留余量，比坏主题更危险", () => {
    deepStrictEqual(parseSettings({ compaction: { reservePercent: 200, enabled: true } }), {
      theme: "system",
      drawer: DEFAULT_SETTINGS.drawer,
      compaction: { reservePercent: COMPACTION_DEFAULT.reservePercent, enabled: true },
    });
    deepStrictEqual(parseSettings({ compaction: { reservePercent: 0, enabled: true } }).compaction, {
      reservePercent: COMPACTION_DEFAULT.reservePercent,
      enabled: true,
    });
    // 区间端点是合法的
    deepStrictEqual(parseSettings({ compaction: { reservePercent: COMPACTION_PERCENT.min, enabled: true } }).compaction?.reservePercent, COMPACTION_PERCENT.min);
    deepStrictEqual(parseSettings({ compaction: { reservePercent: COMPACTION_PERCENT.max, enabled: true } }).compaction?.reservePercent, COMPACTION_PERCENT.max);
  });

  it("非数的百分比、非布尔的开关，逐字段回默认", () => {
    deepStrictEqual(parseSettings({ compaction: { reservePercent: "很多", enabled: "yes" } }).compaction, {
      reservePercent: COMPACTION_DEFAULT.reservePercent,
      enabled: true,
    });
  });

  it("整段不是对象 = 没动过", () => {
    deepStrictEqual(parseSettings({ compaction: "off" }), {
      theme: "system",
      drawer: DEFAULT_SETTINGS.drawer,
    });
    deepStrictEqual(parseSettings({ compaction: 42 }), {
      theme: "system",
      drawer: DEFAULT_SETTINGS.drawer,
    });
  });
});

describe("parseSettings 的 gitAttribution", () => {
  it("缺席 = 开启，且不落这个键——默认值不写进用户的文件", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }), {
      theme: "graphite",
      drawer: DEFAULT_SETTINGS.drawer,
    });
  });

  it("true / false 都原样保留", () => {
    deepStrictEqual(parseSettings({ gitAttribution: true }).gitAttribution, true);
    deepStrictEqual(parseSettings({ gitAttribution: false }).gitAttribution, false);
  });

  it("非布尔一律丢掉，不当成真——手改出的 \"yes\" 不该变成一个开着的开关", () => {
    deepStrictEqual(parseSettings({ gitAttribution: "yes" }).gitAttribution, undefined);
    deepStrictEqual(parseSettings({ gitAttribution: 1 }).gitAttribution, undefined);
    deepStrictEqual(parseSettings({ gitAttribution: null }).gitAttribution, undefined);
  });
});

describe("parseSettings 的 planFirst（先给我看计划）", () => {
  it("缺席 = 关，不落键", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }).planFirst, undefined);
  });

  it("布尔原样保留，非布尔丢掉", () => {
    deepStrictEqual(parseSettings({ planFirst: true }).planFirst, true);
    deepStrictEqual(parseSettings({ planFirst: false }).planFirst, false);
    deepStrictEqual(parseSettings({ planFirst: "yes" }).planFirst, undefined);
    deepStrictEqual(parseSettings({ planFirst: 1 }).planFirst, undefined);
  });
});

describe("parseSettings 的 onboardingSeen", () => {
  it("只认布尔：缺席 = 没看过，非布尔当没写", () => {
    deepStrictEqual(parseSettings({ onboardingSeen: true }).onboardingSeen, true);
    deepStrictEqual(parseSettings({ onboardingSeen: false }).onboardingSeen, false);
    deepStrictEqual(parseSettings({}).onboardingSeen, undefined);
    deepStrictEqual(parseSettings({ onboardingSeen: "yes" }).onboardingSeen, undefined);
  });
});

describe("parseSettings 的 automationKeepAwake", () => {
  it("只认布尔：缺席 / 非布尔都不落键", () => {
    deepStrictEqual(parseSettings({ automationKeepAwake: true }).automationKeepAwake, true);
    deepStrictEqual(parseSettings({ automationKeepAwake: false }).automationKeepAwake, false);
    deepStrictEqual(parseSettings({}).automationKeepAwake, undefined);
    deepStrictEqual(parseSettings({ automationKeepAwake: "on" }).automationKeepAwake, undefined);
    deepStrictEqual(parseSettings({ automationKeepAwake: 1 }).automationKeepAwake, undefined);
  });
});

describe("parseSettings 的 chatImageSize", () => {
  it("large / small 原样保留，缺席不落键（= 大图）", () => {
    deepStrictEqual(parseSettings({ chatImageSize: "large" }).chatImageSize, "large");
    deepStrictEqual(parseSettings({ chatImageSize: "small" }).chatImageSize, "small");
    deepStrictEqual("chatImageSize" in parseSettings({ theme: "graphite" }), false);
  });

  it("别的值丢掉", () => {
    deepStrictEqual(parseSettings({ chatImageSize: "huge" }).chatImageSize, undefined);
    deepStrictEqual(parseSettings({ chatImageSize: 1 }).chatImageSize, undefined);
  });
});

describe("parseSettings 的 collapsePastedText", () => {
  it("缺席 = 折叠（不落键，同 gitAttribution 的纪律）", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }), {
      theme: "graphite",
      drawer: DEFAULT_SETTINGS.drawer,
    });
  });

  it("true / false 都原样保留", () => {
    deepStrictEqual(parseSettings({ collapsePastedText: true }).collapsePastedText, true);
    deepStrictEqual(parseSettings({ collapsePastedText: false }).collapsePastedText, false);
  });

  it("非布尔一律丢掉，不当成真", () => {
    deepStrictEqual(parseSettings({ collapsePastedText: "yes" }).collapsePastedText, undefined);
    deepStrictEqual(parseSettings({ collapsePastedText: 1 }).collapsePastedText, undefined);
    deepStrictEqual(parseSettings({ collapsePastedText: null }).collapsePastedText, undefined);
  });
});

describe("parseSettings 的 completionSound", () => {
  it("true / false 原样保留，缺席不落键", () => {
    deepStrictEqual(parseSettings({ completionSound: true }).completionSound, true);
    deepStrictEqual(parseSettings({ completionSound: false }).completionSound, false);
    deepStrictEqual(parseSettings({}).completionSound, undefined);
  });

  it("非布尔一律丢掉", () => {
    deepStrictEqual(parseSettings({ completionSound: "on" }).completionSound, undefined);
    deepStrictEqual(parseSettings({ completionSound: 0 }).completionSound, undefined);
  });
});

describe("parseSettings 的 choreModel", () => {
  it("缺席 = 各件家务退回会话模型，不落这个键", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }).choreModel, undefined);
  });

  it("两个 id 都在就原样收下", () => {
    deepStrictEqual(
      parseSettings({ choreModel: { providerId: "zhipu-coding", modelId: "glm-5.3-flash" } })
        .choreModel,
      { providerId: "zhipu-coding", modelId: "glm-5.3-flash" },
    );
  });

  it("旧键 titleModel（只管起名的时代）在 choreModel 缺席时接着用，选过的用户不用重选", () => {
    deepStrictEqual(
      parseSettings({ titleModel: { providerId: "zhipu-coding", modelId: "glm-5.3-flash" } })
        .choreModel,
      { providerId: "zhipu-coding", modelId: "glm-5.3-flash" },
    );
    // 新键在就不再看旧键（同一对象里两者都有：新键赢）
    deepStrictEqual(
      parseSettings({
        choreModel: { providerId: "kimi", modelId: "kimi-k3" },
        titleModel: { providerId: "zhipu-coding", modelId: "glm-5.3-flash" },
      }).choreModel,
      { providerId: "kimi", modelId: "kimi-k3" },
    );
  });

  it("存半截的丢掉——光有 modelId 定位不到密钥，光有 providerId 不知道叫哪个模型", () => {
    deepStrictEqual(parseSettings({ choreModel: { modelId: "glm-5.3-flash" } }).choreModel, undefined);
    deepStrictEqual(parseSettings({ choreModel: { providerId: "zhipu-coding" } }).choreModel, undefined);
    deepStrictEqual(
      parseSettings({ choreModel: { providerId: "", modelId: "m" } }).choreModel,
      undefined,
    );
  });

  it("坏值与非对象一律当没指定", () => {
    deepStrictEqual(parseSettings({ choreModel: { providerId: 1, modelId: 2 } }).choreModel, undefined);
    deepStrictEqual(parseSettings({ choreModel: "fast" }).choreModel, undefined);
    deepStrictEqual(parseSettings({ choreModel: null }).choreModel, undefined);
  });
});

describe("parseSettings 的 subSessionModel / subSessionThinking（子会话 2026-09-23）", () => {
  it("缺席 = 同父（不落键）——默认就是跟着父会话走", () => {
    deepStrictEqual(parseSettings({ theme: "graphite" }).subSessionModel, undefined);
    deepStrictEqual(parseSettings({ theme: "graphite" }).subSessionThinking, undefined);
    deepStrictEqual(DEFAULT_SETTINGS.subSessionModel, undefined);
    deepStrictEqual(DEFAULT_SETTINGS.subSessionThinking, undefined);
  });

  it("成对的模型 id 与合法思考档原样收下", () => {
    const model = { providerId: "zai", modelId: "glm-5.3-flash" };
    deepStrictEqual(parseSettings({ subSessionModel: model }).subSessionModel, model);
    deepStrictEqual(
      parseSettings({ subSessionModel: model, subSessionThinking: "high" }).subSessionThinking,
      "high",
    );
  });

  it("思考档绑定模型：模型是同父（缺席或半截）时单独一档思考丢掉——档位因模型而异，脱离模型就是假选项", () => {
    deepStrictEqual(parseSettings({ subSessionThinking: "high" }).subSessionThinking, undefined);
    deepStrictEqual(
      parseSettings({ subSessionModel: { modelId: "glm-5.3-flash" }, subSessionThinking: "high" })
        .subSessionThinking,
      undefined,
    );
  });

  it("半截模型与坏档位丢弃——优先级链（delegate 参数 > 这里 > 同父）只会退到同父，不会拿半截值去解析", () => {
    deepStrictEqual(parseSettings({ subSessionModel: { modelId: "glm-5.3-flash" } }).subSessionModel, undefined);
    deepStrictEqual(parseSettings({ subSessionModel: { providerId: "zai" } }).subSessionModel, undefined);
    deepStrictEqual(parseSettings({ subSessionModel: "fast" }).subSessionModel, undefined);
    const model = { providerId: "zai", modelId: "glm-5.3-flash" };
    deepStrictEqual(parseSettings({ subSessionModel: model, subSessionThinking: "turbo" }).subSessionThinking, undefined);
    deepStrictEqual(parseSettings({ subSessionModel: model, subSessionThinking: 3 }).subSessionThinking, undefined);
  });

  it("null 清除：parseSettings 自然丢掉——设置页「Same as parent」就靠这个退回默认", () => {
    deepStrictEqual(parseSettings({ subSessionModel: null }).subSessionModel, undefined);
    deepStrictEqual(parseSettings({ subSessionThinking: null }).subSessionThinking, undefined);
  });
});

describe("parseSettings 的 lastUsed（A-0 复验 bug A：重启忘了上次选择）", () => {
  it("完整 lastUsed 保留", () => {
    deepStrictEqual(
      parseSettings({
        theme: "system",
        lastUsed: { providerId: "zhipu-coding", modelId: "glm-5.3-flash" },
      }).lastUsed,
      { providerId: "zhipu-coding", modelId: "glm-5.3-flash" },
    );
  });

  it("思考档不跨重启：旧文件里的 lastUsed.thinkingLevel 读进来就丢（重启落模型默认档，wafo 2026-09-23）", () => {
    deepStrictEqual(
      parseSettings({ theme: "system", lastUsed: { thinkingLevel: "high" } }).lastUsed,
      undefined,
    );
    deepStrictEqual(
      parseSettings({ theme: "system", lastUsed: { mode: "skip", thinkingLevel: "xhigh" } }).lastUsed,
      undefined,
    );
  });

  it("旧版本存的 mode 不再读（只留 id）；键全无效 = 整段不落盘", () => {
    deepStrictEqual(
      parseSettings({
        theme: "system",
        lastUsed: { mode: "yolo", providerId: "p", modelId: "m" },
      }).lastUsed,
      { providerId: "p", modelId: "m" },
    );
    deepStrictEqual(
      parseSettings({ theme: "system", lastUsed: { mode: "yolo", providerId: 42 } }).lastUsed,
      undefined,
    );
    deepStrictEqual(parseSettings({ theme: "system", lastUsed: {} }).lastUsed, undefined);
  });
});

describe("界面语言", () => {
  it("所有主题都听语言设置；没设过是英文（语言设置之前的行为）", () => {
    deepStrictEqual(effectiveLanguage("zh"), "zh");
    deepStrictEqual(effectiveLanguage(undefined), "en");
  });

  it("磁盘上的 language：认识的留下，坏值丢掉当没选过", () => {
    deepStrictEqual(parseSettings({ language: "zh" }).language, "zh");
    deepStrictEqual("language" in parseSettings({ language: "fr" }), false);
    deepStrictEqual("language" in parseSettings({}), false);
  });
});

describe("parseSettings 的 browserDownloadDir（受管浏览器下载目录）", () => {
  it("终对路径留下：POSIX、Windows 盘符、UNC", () => {
    deepStrictEqual(parseSettings({ browserDownloadDir: "/Users/me/Papers" }).browserDownloadDir, "/Users/me/Papers");
    deepStrictEqual(parseSettings({ browserDownloadDir: "C:\\Users\\me\\Papers" }).browserDownloadDir, "C:\\Users\\me\\Papers");
    deepStrictEqual(parseSettings({ browserDownloadDir: "\\\\nas\\share" }).browserDownloadDir, "\\\\nas\\share");
  });
  it("缺席、相对路径、非字符串都当没设（主进程退回系统下载文件夹）", () => {
    deepStrictEqual(parseSettings({ theme: "dark" }).browserDownloadDir, undefined);
    deepStrictEqual(parseSettings({ browserDownloadDir: "Papers" }).browserDownloadDir, undefined);
    deepStrictEqual(parseSettings({ browserDownloadDir: 42 }).browserDownloadDir, undefined);
  });
});

describe("parseSettings 的 latexmkPath（显式指定的 latexmk）", () => {
  it("绝对路径留下（两侧空白去掉）：POSIX、Windows 盘符、UNC", () => {
    deepStrictEqual(parseSettings({ latexmkPath: "/Library/TeX/texbin/latexmk" }).latexmkPath, "/Library/TeX/texbin/latexmk");
    deepStrictEqual(parseSettings({ latexmkPath: " D:\\texlive\\2024\\bin\\windows\\latexmk.exe " }).latexmkPath, "D:\\texlive\\2024\\bin\\windows\\latexmk.exe");
  });
  it("缺席、相对路径、空串、非字符串都当没设（只靠 PATH 与常见根探测）", () => {
    deepStrictEqual(parseSettings({ theme: "dark" }).latexmkPath, undefined);
    deepStrictEqual(parseSettings({ latexmkPath: "latexmk" }).latexmkPath, undefined);
    deepStrictEqual(parseSettings({ latexmkPath: "  " }).latexmkPath, undefined);
    deepStrictEqual(parseSettings({ latexmkPath: 42 }).latexmkPath, undefined);
  });
});

describe("parseSettings 的 Word 导出配置（pandoc / 模板）", () => {
  it("pandocPath / docxTemplatePath 只认绝对路径（两侧空白去掉）", () => {
    deepStrictEqual(parseSettings({ pandocPath: "/usr/local/bin/pandoc" }).pandocPath, "/usr/local/bin/pandoc");
    deepStrictEqual(parseSettings({ pandocPath: " C:\\Program Files\\Pandoc\\pandoc.exe " }).pandocPath, "C:\\Program Files\\Pandoc\\pandoc.exe");
    deepStrictEqual(parseSettings({ docxTemplatePath: "D:\\school\\template.docx" }).docxTemplatePath, "D:\\school\\template.docx");
  });

  it("相对路径 / 空串 / 非字符串都当没设", () => {
    deepStrictEqual(parseSettings({ pandocPath: "pandoc" }).pandocPath, undefined);
    deepStrictEqual(parseSettings({ pandocPath: 42 }).pandocPath, undefined);
    deepStrictEqual(parseSettings({ docxTemplatePath: "template.docx" }).docxTemplatePath, undefined);
  });

  it("模板模式只认 default / project / custom", () => {
    deepStrictEqual(parseSettings({ docxTemplateMode: "project" }).docxTemplateMode, "project");
    deepStrictEqual(parseSettings({ docxTemplateMode: "custom" }).docxTemplateMode, "custom");
    deepStrictEqual(parseSettings({ docxTemplateMode: "school" }).docxTemplateMode, undefined);
    deepStrictEqual(parseSettings({ docxTemplateMode: true }).docxTemplateMode, undefined);
  });
});

describe("parseSettings 的 starredModels（模型星标）", () => {
  it("成对的留下，顺序照旧", () => {
    deepStrictEqual(
      parseSettings({
        starredModels: [
          { providerId: "deepseek", modelId: "deepseek-v4-flash" },
          { providerId: "zhipu", modelId: "glm-5.3" },
        ],
      }).starredModels,
      [
        { providerId: "deepseek", modelId: "deepseek-v4-flash" },
        { providerId: "zhipu", modelId: "glm-5.3" },
      ],
    );
  });

  it("同一对只留一条：星标是开关，重复项会让取消星算错", () => {
    deepStrictEqual(
      parseSettings({
        starredModels: [
          { providerId: "zhipu", modelId: "glm-5.3" },
          { providerId: "zhipu", modelId: "glm-5.3" },
        ],
      }).starredModels,
      [{ providerId: "zhipu", modelId: "glm-5.3" }],
    );
  });

  it("坏项丢掉：缺一个 id、空串、非对象都不进库", () => {
    deepStrictEqual(
      parseSettings({
        starredModels: [
          { providerId: "zhipu" },
          { providerId: "", modelId: "glm-5.3" },
          null,
          "glm-5.3",
          { providerId: "zhipu", modelId: "glm-5.3" },
        ],
      }).starredModels,
      [{ providerId: "zhipu", modelId: "glm-5.3" }],
    );
  });

  it("空数组与全无效都是「没有星标」：键不落盘，不为此留一个空数组", () => {
    deepStrictEqual("starredModels" in parseSettings({ starredModels: [] }), false);
    deepStrictEqual("starredModels" in parseSettings({ starredModels: [null, 7] }), false);
    deepStrictEqual("starredModels" in parseSettings({ starredModels: "zhipu" }), false);
    deepStrictEqual("starredModels" in parseSettings({}), false);
  });
});

describe("parseSettings 的 providersPage（模型服务页的界面记忆）", () => {
  it("卡片尺寸、仅显示已添加、价格图分类：认得的留下，不认识的当没选过", () => {
    deepStrictEqual(
      parseSettings({ providersPage: { cardSize: "small", onlyAdded: true, chartCategory: "coding" } }).providersPage,
      { cardSize: "small", onlyAdded: true, chartCategory: "coding" },
    );
    deepStrictEqual(
      parseSettings({ providersPage: { cardSize: "huge", onlyAdded: "yes", chartCategory: "vision" } }).providersPage,
      undefined,
    );
    deepStrictEqual("providersPage" in parseSettings({}), false);
    deepStrictEqual("providersPage" in parseSettings({ providersPage: {} }), false);
  });

  it("旧的顶层 providerCardSize 迁进来（新位置优先），解析产物不再带旧键", () => {
    const migrated = parseSettings({ providerCardSize: "small" });
    deepStrictEqual(migrated.providersPage, { cardSize: "small" });
    deepStrictEqual("providerCardSize" in migrated, false);
    deepStrictEqual(parseSettings({ providerCardSize: "small", providersPage: { cardSize: "large" } }).providersPage, {
      cardSize: "large",
    });
  });
});

describe("parseSettings 的 pluginsPage（插件页的界面记忆）", () => {
  it("卡片尺寸与仅显示已启用：认得的留下，不认识的当没选过，全空不落键", () => {
    deepStrictEqual(parseSettings({ pluginsPage: { cardSize: "small", onlyEnabled: true } }).pluginsPage, {
      cardSize: "small",
      onlyEnabled: true,
    });
    deepStrictEqual(parseSettings({ pluginsPage: { cardSize: "huge", onlyEnabled: "yes" } }).pluginsPage, undefined);
    // 只有一个键也留着：另一个键缺席 = 默认
    deepStrictEqual(parseSettings({ pluginsPage: { onlyEnabled: false } }).pluginsPage, { onlyEnabled: false });
    deepStrictEqual("pluginsPage" in parseSettings({}), false);
    deepStrictEqual("pluginsPage" in parseSettings({ pluginsPage: {} }), false);
  });
});

describe("parseSettings 的 boardDays（周看板一屏几天）", () => {
  it("只认 3 / 5 / 7；缺席或坏值不落键（读侧缺席 = 5）", () => {
    for (const days of [3, 5, 7]) deepStrictEqual(parseSettings({ boardDays: days }).boardDays, days);
    for (const bad of [4, 0, "5", null, 5.5, [5]]) deepStrictEqual("boardDays" in parseSettings({ boardDays: bad }), false);
    deepStrictEqual("boardDays" in parseSettings({}), false);
    deepStrictEqual(BOARD_DAYS_DEFAULT, 5);
  });
});

describe("parseSettings 的 appMode（侧栏聊天探索 / 智能体任务 / 编排）", () => {
  it("只认 chat / agent / orchestrate；缺席与坏值不落键（读侧缺席 = 智能体任务）", () => {
    for (const mode of ["chat", "agent", "orchestrate"]) deepStrictEqual(parseSettings({ appMode: mode }).appMode, mode);
    for (const bad of ["Orchestrate", "Chat", "", null, 1, ["agent"], "multi"]) deepStrictEqual("appMode" in parseSettings({ appMode: bad }), false);
    deepStrictEqual("appMode" in parseSettings({}), false);
    deepStrictEqual(APP_MODE_DEFAULT, "agent");
  });
});

describe("parseSettings 的编排面板视图", () => {
  it("orchestraView 只认 tree / galaxy / graph；缺席与坏值不落键（读侧缺席 = 树状图）", () => {
    for (const view of ["tree", "galaxy", "graph"]) deepStrictEqual(parseSettings({ orchestraView: view }).orchestraView, view);
    for (const bad of ["Tree", "", null, 2, ["graph"], "dag"]) deepStrictEqual("orchestraView" in parseSettings({ orchestraView: bad }), false);
    deepStrictEqual(ORCHESTRA_VIEW_DEFAULT, "tree");
  });
});

describe("parseSettings 的常驻对话指针与入口选择（按工作区记）", () => {
  it("orchestraMain 只留「非空键 → 非空字符串」；一项不剩就不落键", () => {
    deepStrictEqual(parseSettings({ orchestraMain: { ws1: "s1", ws2: "s2" } }).orchestraMain, { ws1: "s1", ws2: "s2" });
    deepStrictEqual(parseSettings({ orchestraMain: { ws1: "s1", ws2: "", ws3: 3, "": "x" } }).orchestraMain, { ws1: "s1" });
    for (const bad of [null, "s1", ["s1"], {}, { ws: null }]) deepStrictEqual("orchestraMain" in parseSettings({ orchestraMain: bad }), false);
  });

  it("orchestraEntry 只认 new / main；默认 new（入口页原来的行为：每句开一条新会话）", () => {
    deepStrictEqual(parseSettings({ orchestraEntry: { ws1: "main", ws2: "new", ws3: "both" } }).orchestraEntry, { ws1: "main", ws2: "new" });
    deepStrictEqual("orchestraEntry" in parseSettings({ orchestraEntry: { ws1: "Main" } }), false);
    deepStrictEqual(ORCHESTRA_ENTRY_DEFAULT, "new");
  });
});

describe("回答偏好（全局一层 + 按工作区一层）", () => {
  it("原文留下（不 trim，设置页逐字编辑）；全空白、超长、非字符串都不落键", () => {
    deepStrictEqual(parseSettings({ answerPreference: "  能画图就画图\n" }).answerPreference, "  能画图就画图\n");
    const limit = "x".repeat(ANSWER_PREFERENCE_MAX_LENGTH);
    deepStrictEqual(parseSettings({ answerPreference: limit }).answerPreference, limit);
    for (const bad of ["", "  \n ", `${limit}x`, 3, null, ["a"]]) deepStrictEqual("answerPreference" in parseSettings({ answerPreference: bad }), false);
  });

  it("工作区一层按 id 记，坏项逐个丢；一项不剩就不落键", () => {
    deepStrictEqual(
      parseSettings({ workspaceAnswerPreferences: { ws1: "只要文字", ws2: "", ws3: " ", "": "x", ws4: 1, ws5: "y".repeat(501) } }).workspaceAnswerPreferences,
      { ws1: "只要文字" },
    );
    for (const bad of [null, "a", ["a"], {}, { ws1: "" }]) deepStrictEqual("workspaceAnswerPreferences" in parseSettings({ workspaceAnswerPreferences: bad }), false);
  });

  it("answerPreferencesFor：两层都有就都带；别的工作区 / 不属于工作区只带全局；都没有 = undefined", () => {
    const settings = { answerPreference: "G", workspaceAnswerPreferences: { ws1: "W" } };
    deepStrictEqual(answerPreferencesFor(settings, "ws1"), { global: "G", workspace: "W" });
    deepStrictEqual(answerPreferencesFor(settings, "ws2"), { global: "G" });
    deepStrictEqual(answerPreferencesFor(settings, null), { global: "G" });
    deepStrictEqual(answerPreferencesFor({ workspaceAnswerPreferences: { ws1: "W" } }, "ws1"), { workspace: "W" });
    deepStrictEqual(answerPreferencesFor({}, "ws1"), undefined);
    deepStrictEqual(answerPreferencesFor({ workspaceAnswerPreferences: { ws1: "W" } }, null), undefined);
  });
});

describe("sessionCompaction（会话级自动压缩开关 × 全局偏好）", () => {
  it("会话关了自动压缩：只关 enabled，阈值照全局；没关 / 缺席：原样是全局", () => {
    const global = { reservePercent: 30, enabled: true };
    deepStrictEqual(sessionCompaction(global, false), { reservePercent: 30, enabled: false });
    deepStrictEqual(sessionCompaction(global, undefined), global);
    deepStrictEqual(sessionCompaction(global, true), global);
  });

  it("全局缺席退 COMPACTION_DEFAULT；全局关了，会话打开也不会越过全局", () => {
    deepStrictEqual(sessionCompaction(undefined, undefined), COMPACTION_DEFAULT);
    deepStrictEqual(sessionCompaction(undefined, false), { ...COMPACTION_DEFAULT, enabled: false });
    deepStrictEqual(sessionCompaction({ reservePercent: 20, enabled: false }, true).enabled, false);
  });
});

describe("parseSettings 的 sidebarAgeDays（左栏时间范围）", () => {
  it("只认 1 / 3 / 5 / 7；缺席、旧数据、坏值与 null 都不落键（读侧缺席 = 不限）", () => {
    for (const days of [1, 3, 5, 7]) deepStrictEqual(parseSettings({ sidebarAgeDays: days }).sidebarAgeDays, days);
    for (const bad of [0, 2, 14, "3", null, 3.5, [3], "all"]) {
      deepStrictEqual("sidebarAgeDays" in parseSettings({ sidebarAgeDays: bad }), false);
    }
    // 旧数据（没有这个键）原样解析，与加字段之前的产物逐字相同
    deepStrictEqual(parseSettings({ theme: "graphite", drawer: {} }), { theme: "graphite", drawer: DEFAULT_SETTINGS.drawer });
  });

  it("补丁里发 null = 清除：{...current, ...patch} 经 parseSettings 退回不限", () => {
    const current = parseSettings({ sidebarAgeDays: 3 });
    deepStrictEqual(current.sidebarAgeDays, 3);
    deepStrictEqual("sidebarAgeDays" in parseSettings({ ...current, sidebarAgeDays: null }), false);
  });
});

describe("parseSettings 的 features（设置 › 功能）", () => {
  it("缺席与空表都不落键，每一项都算开着", () => {
    deepStrictEqual("features" in parseSettings({}), false);
    deepStrictEqual("features" in parseSettings({ features: {} }), false);
    for (const id of FEATURE_IDS) deepStrictEqual(featureOn(parseSettings({}), id), true);
    deepStrictEqual(featuresOff(parseSettings({})), []);
  });

  it("只认表里的 id 与布尔值", () => {
    deepStrictEqual(
      parseSettings({ features: { memory: false, office: true, "made-up": false, paper: "no" } }).features,
      { memory: false, office: true },
    );
    deepStrictEqual(parseSettings({ features: [false] }).features, undefined);
  });

  it("featuresOff 按表序列出关着的项，写 true 与缺席同义", () => {
    const settings = parseSettings({ features: { office: false, memory: false, paper: true } });
    deepStrictEqual(featuresOff(settings), ["memory", "office"]);
    deepStrictEqual(featureOn(settings, "paper"), true);
    deepStrictEqual(featureOn(settings, "automation"), true);
  });

  it("子会话关着时编排形态按单智能体走，盘上的 appMode 原样留着", () => {
    const settings = parseSettings({ appMode: "orchestrate", features: { "sub-sessions": false } });
    deepStrictEqual(settings.appMode, "orchestrate");
    deepStrictEqual(effectiveAppMode(settings), "agent");
    deepStrictEqual(effectiveAppMode(parseSettings({ appMode: "orchestrate" })), "orchestrate");
    deepStrictEqual(effectiveAppMode(parseSettings({})), APP_MODE_DEFAULT);
  });

  it("子会话关着：聊天仍是聊天、智能体仍是智能体，只有编排退成智能体，盘上的值不动", () => {
    const off = { "sub-sessions": false } as const;
    const chat = parseSettings({ appMode: "chat", features: off });
    deepStrictEqual(effectiveAppMode(chat), "chat");
    deepStrictEqual(chat.appMode, "chat");
    deepStrictEqual(effectiveAppMode(parseSettings({ appMode: "agent", features: off })), "agent");
    const orchestrate = parseSettings({ appMode: "orchestrate", features: off });
    deepStrictEqual(effectiveAppMode(orchestrate), "agent");
    deepStrictEqual(orchestrate.appMode, "orchestrate");
    deepStrictEqual(effectiveAppMode(parseSettings({ features: off })), APP_MODE_DEFAULT);
    deepStrictEqual(effectiveAppMode(parseSettings({ appMode: "chat" })), "chat");
  });
});

describe("parseSettings 的 experimentalFeatures（逐项开关）", () => {
  it("缺席 = 键不在：全部默认关，不为此落一个空对象", () => {
    deepStrictEqual("experimentalFeatures" in parseSettings({}), false);
    deepStrictEqual("experimentalFeatures" in parseSettings({ experimentalFeatures: {} }), false);
  });

  it("逐项只认布尔；已删除与不在 EXPERIMENTAL_FEATURE_IDS 里的 id 直接丢", () => {
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "paper-themes": true, "intent-system": false } })
        .experimentalFeatures,
      { "intent-system": false },
    );
    // 转正的项（PDF 引用，2026-11-22）：盘上残留的旧键解析时丢掉、不报错
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "paper-themes": true, "pdf-citations": true } })
        .experimentalFeatures,
      undefined,
    );
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "pdf-citations": true } }).experimentalFeatures,
      undefined,
    );
    // computer-use（电脑使用页的开关，2026-10-12 挂进实验区）同表同规矩：布尔记账、缺席 = 关
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "computer-use": true } }).experimentalFeatures,
      { "computer-use": true },
    );
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "made-up": true } }).experimentalFeatures,
      undefined,
    );
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "paper-themes": "yes" } }).experimentalFeatures,
      undefined,
    );
  });

  it("纸面开关与旧总开关都忽略；其它实验项不受牵连", () => {
    deepStrictEqual(parseSettings({ experimental: true }).experimentalFeatures, undefined);
    deepStrictEqual(
      parseSettings({
        experimental: true,
        experimentalFeatures: { "paper-themes": true, "intent-system": false },
      }).experimentalFeatures,
      { "intent-system": false },
    );
  });

  it("转正的 session-lifecycle：盘上残留的键开着关着都丢掉，不产生任何效果", () => {
    deepStrictEqual(parseSettings({ experimentalFeatures: { "session-lifecycle": true } }).experimentalFeatures, undefined);
    deepStrictEqual(
      parseSettings({ experimentalFeatures: { "session-lifecycle": false, "intent-system": true } }).experimentalFeatures,
      { "intent-system": true },
    );
  });

  it("旧总开关 false / 非布尔：不产生任何逐项键", () => {
    deepStrictEqual(parseSettings({ experimental: false }).experimentalFeatures, undefined);
    deepStrictEqual(parseSettings({ experimental: "yes" }).experimentalFeatures, undefined);
  });

  it("下架的输入框黑洞 / 俄罗斯方块：盘上残留的新旧键都丢掉，不报错", () => {
    deepStrictEqual(
      parseSettings({
        composerBlackhole: true,
        experimentalFeatures: { "composer-blackhole": true, "composer-tetris": true, "intent-system": true },
      }).experimentalFeatures,
      { "intent-system": true },
    );
    deepStrictEqual(parseSettings({ composerBlackhole: true }).experimentalFeatures, undefined);
  });
});

describe("parseSettings 的 usagePet（星云钉日期 / 收起）", () => {
  it("合法值原样保留，缺席不落键", () => {
    deepStrictEqual(parseSettings({ usagePet: { pinnedDate: "2026-10-09", hidden: true } }).usagePet, {
      pinnedDate: "2026-10-09",
      hidden: true,
    });
    deepStrictEqual(parseSettings({}).usagePet, undefined);
  });

  it("日期格式不对丢掉、hidden 只认 true、两样都没有不落键", () => {
    deepStrictEqual(parseUsagePet({ pinnedDate: "10-09", hidden: "yes" }), undefined);
    deepStrictEqual(parseUsagePet({ hidden: false }), undefined);
    deepStrictEqual(parseUsagePet({ pinnedDate: "2026-10-09", hidden: false }), { pinnedDate: "2026-10-09" });
    deepStrictEqual(parseUsagePet([]), undefined);
  });
});

describe("parseSettings 的 intent（实验功能 intent-system）", () => {
  it("缺席 = undefined（effectiveIntentSettings 走全缺省）", () => {
    deepStrictEqual(parseSettings({}).intent, undefined);
  });

  it("baseUrl 只认 http(s) 且去尾斜杠；channel / newSessionOn 只认真值", () => {
    deepStrictEqual(
      parseSettings({ intent: { baseUrl: "http://127.0.0.1:8723/", channel: "deepseek", newSessionOn: false } }).intent,
      { baseUrl: "http://127.0.0.1:8723", channel: "deepseek", newSessionOn: false },
    );
    // 坏 baseUrl 丢掉；坏 channel 当没选过（回 proma 由 effectiveIntentSettings 兑现）
    deepStrictEqual(parseSettings({ intent: { baseUrl: "ftp://x" } }).intent, undefined);
    deepStrictEqual(parseSettings({ intent: { channel: "nonsense" } }).intent, undefined);
  });

  it("effectiveIntentSettings：缺省地址 127.0.0.1:8723、新会话默认开、渠道 proma", () => {
    const effective = effectiveIntentSettings(undefined);
    deepStrictEqual(effective, { baseUrl: "http://127.0.0.1:8723", newSessionOn: true, channel: "proma" });
    deepStrictEqual(effectiveIntentSettings({ baseUrl: "http://localhost:9000//" }).baseUrl, "http://localhost:9000");
  });
});

describe("parseSettings 的 computerUse（沙箱出网开关）", () => {
  it("缺席 = 不落键（effectiveAllowNetwork 兜 shared 的缺省常量，老 settings.json 行为不变）", () => {
    deepStrictEqual(parseSettings({}).computerUse, undefined);
    deepStrictEqual(parseSettings({ theme: "graphite", computerUse: { other: 1 } }).computerUse, undefined);
    // **不写字面 true**：缺省值只有 shared/computer-use.ts 一处来源（渲染层与主进程控制器同源），
    // 改默认时这条断言跟着变，而不是在这里再硬编码一遍把漂移挡住
    deepStrictEqual(effectiveAllowNetwork(undefined), COMPUTER_USE_DEFAULT_ALLOW_NETWORK);
    deepStrictEqual(effectiveAllowNetwork({}), COMPUTER_USE_DEFAULT_ALLOW_NETWORK);
  });

  it("合法值原样保留，两个方向都认", () => {
    deepStrictEqual(parseSettings({ computerUse: { allowNetwork: false } }).computerUse, { allowNetwork: false });
    deepStrictEqual(parseSettings({ computerUse: { allowNetwork: true } }).computerUse, { allowNetwork: true });
    deepStrictEqual(effectiveAllowNetwork({ computerUse: { allowNetwork: false } }), false);
  });

  it("类型不对当缺席：手改出的字符串 / 数字不能让沙箱悄悄断网", () => {
    // "false" 在 JS 里是真值：当真值用会让「关掉」变成「开着」，当假值用会让手滑的字符串直接断网。
    // 这条纪律与 gitAttribution 一样——只认布尔
    deepStrictEqual(parseSettings({ computerUse: { allowNetwork: "false" } }).computerUse, undefined);
    deepStrictEqual(parseSettings({ computerUse: { allowNetwork: 0 } }).computerUse, undefined);
    deepStrictEqual(parseSettings({ computerUse: "off" }).computerUse, undefined);
    deepStrictEqual(parseSettings({ computerUse: null }).computerUse, undefined);
    deepStrictEqual(effectiveAllowNetwork({ computerUse: undefined }), COMPUTER_USE_DEFAULT_ALLOW_NETWORK);
  });

  it("只认识的键留下，同一个子对象里的未知字段丢掉", () => {
    deepStrictEqual(parseComputerUse({ allowNetwork: true, proxy: "http://x" }), { allowNetwork: true });
  });
});

describe("parseSettings 的 computerUse.allowedApps（应用级准入白名单）", () => {
  const DEFAULTS = ["msedge.exe", "chrome.exe", "brave.exe", "chromium.exe"];

  it("缺席 = 不落键；生效值只拿内置默认（四个浏览器 exe）", () => {
    deepStrictEqual(parseSettings({}).computerUse, undefined);
    deepStrictEqual(effectiveGuestAllowExe(undefined), DEFAULTS);
    deepStrictEqual(effectiveGuestAllowExe({ computerUse: {} }), DEFAULTS);
    deepStrictEqual(effectiveGuestAllowExe({ computerUse: { allowNetwork: false } }), DEFAULTS);
  });

  it("规范化：去空白、取路径末段、小写、去重；用户项追加在内置默认之后", () => {
    deepStrictEqual(
      parseSettings({ computerUse: { allowedApps: ["  NotePad.EXE ", "C:\\Windows\\System32\\calc.exe", "notepad.exe"] } })
        .computerUse,
      { allowedApps: ["notepad.exe", "calc.exe"] },
    );
    deepStrictEqual(
      effectiveGuestAllowExe({ computerUse: { allowedApps: ["notepad.exe"] } }),
      [...DEFAULTS, "notepad.exe"],
    );
  });

  it("坏值丢掉：不带 .exe 的名字、非字符串、空表都不落键（空表 = 只用内置默认）", () => {
    deepStrictEqual(parseSettings({ computerUse: { allowedApps: ["notepad", 42, "", null] } }).computerUse, undefined);
    deepStrictEqual(parseSettings({ computerUse: { allowedApps: [] } }).computerUse, undefined);
    deepStrictEqual(parseSettings({ computerUse: { allowedApps: "notepad.exe" } }).computerUse, undefined);
    deepStrictEqual(parseSettings({ computerUse: { allowedApps: [".exe"] } }).computerUse, undefined);
  });

  it("两键可以只写一个：只写白名单时出网仍按缺省（允许），两处都不留谎", () => {
    deepStrictEqual(parseComputerUse({ allowedApps: ["notepad.exe"] }), { allowedApps: ["notepad.exe"] });
    deepStrictEqual(parseComputerUse({ allowNetwork: false }), { allowNetwork: false });
    deepStrictEqual(effectiveAllowNetwork({ computerUse: { allowedApps: ["notepad.exe"] } }), COMPUTER_USE_DEFAULT_ALLOW_NETWORK);
    deepStrictEqual(parseComputerUse({ allowedApps: ["notepad.exe"], proxy: "http://x" }), { allowedApps: ["notepad.exe"] });
  });
});

describe("parseSettings 的 computerUse.browser（沙箱里用哪个浏览器）", () => {
  it("缺席 = 不落键；生效值按缺省 edge（沙箱预装、零准备成本）", () => {
    deepStrictEqual(COMPUTER_USE_DEFAULT_BROWSER, "edge");
    deepStrictEqual(parseSettings({}).computerUse, undefined);
    deepStrictEqual(effectiveGuestBrowser(undefined), "edge");
    deepStrictEqual(effectiveGuestBrowser({ computerUse: {} }), "edge");
    deepStrictEqual(effectiveGuestBrowser({ computerUse: { allowNetwork: false } }), "edge");
  });

  it("五个合法值原样保留（edge / chrome / brave / chromium / auto）", () => {
    for (const browser of COMPUTER_USE_BROWSER_CHOICES) {
      deepStrictEqual(parseSettings({ computerUse: { browser } }).computerUse, { browser });
      deepStrictEqual(effectiveGuestBrowser({ computerUse: { browser } }), browser);
    }
  });

  it("大小写 / 首尾空白宽容：手改成 \"Chrome\" 不该落回 Edge", () => {
    deepStrictEqual(parseComputerUse({ browser: " Chrome " }), { browser: "chrome" });
    deepStrictEqual(parseComputerUse({ browser: "AUTO" }), { browser: "auto" });
  });

  it("不认识的字符串落回 edge 并留一行日志（不能让一个拼错把整个功能挡死）", () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      deepStrictEqual(parseComputerUse({ browser: "firefox" }), { browser: "edge" });
      // 绝对路径也不认：自定义路径只在桥的探测里当后门，设置页只给五个选项
      deepStrictEqual(parseComputerUse({ browser: "C:\\Program Files\\Google\\Chrome\\chrome.exe" }), { browser: "edge" });
    } finally {
      console.warn = original;
    }
    deepStrictEqual(warnings.length, 2);
    ok(warnings[0]?.includes("firefox"), warnings[0]);
    ok(warnings[0]?.includes("edge"), warnings[0]);
  });

  it("非字符串当缺席（数字 / 布尔 / null 都不落键）", () => {
    deepStrictEqual(parseComputerUse({ browser: 1 }), undefined);
    deepStrictEqual(parseComputerUse({ browser: true }), undefined);
    deepStrictEqual(parseComputerUse({ browser: null }), undefined);
    deepStrictEqual(parseComputerUse({ browser: ["chrome"] }), undefined);
  });

  it("三个键可以只写一个：写浏览器不冲掉别的键的解析（落盘层的合并在 store 里）", () => {
    deepStrictEqual(parseComputerUse({ browser: "chrome" }), { browser: "chrome" });
    deepStrictEqual(
      parseComputerUse({ allowNetwork: false, allowedApps: ["notepad.exe"], browser: "brave", proxy: "x" }),
      { allowNetwork: false, allowedApps: ["notepad.exe"], browser: "brave" },
    );
    deepStrictEqual(effectiveGuestBrowser({ computerUse: { allowedApps: ["notepad.exe"] } }), "edge");
  });
});

describe("parseSettings 的 docPanelWidth", () => {
  it("≥ 地板的数收下，过小 / 非数丢掉", () => {
    deepStrictEqual(parseSettings({ docPanelWidth: 640.4 }).docPanelWidth, 640);
    deepStrictEqual(parseSettings({ docPanelWidth: 50 }).docPanelWidth, undefined);
    deepStrictEqual(parseSettings({ docPanelWidth: "wide" }).docPanelWidth, undefined);
  });
});

describe("parseSettings 的 docPaper", () => {
  it("只认三个纸面；乱值丢掉（缺席 = quiet）", () => {
    for (const paper of ["quiet", "print", "focus"]) deepStrictEqual(parseSettings({ docPaper: paper }).docPaper, paper);
    deepStrictEqual(parseSettings({ docPaper: "neon" }).docPaper, undefined);
    deepStrictEqual(parseSettings({ docPaper: 3 }).docPaper, undefined);
    deepStrictEqual(parseSettings({}).docPaper, undefined);
  });
});

describe("parseSettings 的 computerUse.backend（隔离后端）", () => {
  it("两个合法值都认；缺席 = 不落键，effectiveComputerUseBackend 兜 shared 的缺省（wsb）", () => {
    deepStrictEqual(parseSettings({ computerUse: { backend: "wsb" } }).computerUse, { backend: "wsb" });
    deepStrictEqual(parseSettings({ computerUse: { backend: "isolation-session" } }).computerUse, {
      backend: "isolation-session",
    });
    deepStrictEqual(parseComputerUse({}), undefined);
    deepStrictEqual(effectiveComputerUseBackend(undefined), COMPUTER_USE_DEFAULT_BACKEND);
    deepStrictEqual(effectiveComputerUseBackend({ computerUse: {} }), "wsb");
  });

  it("不认识的值当没设过（不猜成另一个档位：两个档位是不同的隔离边界）", () => {
    deepStrictEqual(parseComputerUse({ backend: "l3" }), undefined);
    deepStrictEqual(parseComputerUse({ backend: 1 }), undefined);
    deepStrictEqual(effectiveComputerUseBackend({ computerUse: { backend: "l3" as never } }), "wsb");
  });

  it("与其它键同住一个子对象时各自独立（只发一个键的补丁不冲掉别的）", () => {
    deepStrictEqual(parseComputerUse({ backend: "isolation-session", browser: "chrome" }), {
      browser: "chrome",
      backend: "isolation-session",
    });
  });
});

describe("parseSettings 的论文工作台拆分尺寸", () => {
  it("paperPdfRatio：0.2–0.8 内收下（不取整），越界 / 非数丢掉（缺席 = 0.5）", () => {
    deepStrictEqual(parseSettings({ paperPdfRatio: 0.35 }).paperPdfRatio, 0.35);
    deepStrictEqual(parseSettings({ paperPdfRatio: 0.2 }).paperPdfRatio, 0.2);
    deepStrictEqual(parseSettings({ paperPdfRatio: 0.8 }).paperPdfRatio, 0.8);
    deepStrictEqual(parseSettings({ paperPdfRatio: 0.19 }).paperPdfRatio, undefined);
    deepStrictEqual(parseSettings({ paperPdfRatio: 0.81 }).paperPdfRatio, undefined);
    deepStrictEqual(parseSettings({ paperPdfRatio: Number.NaN }).paperPdfRatio, undefined);
    // 截断到顶点的比例值不应该被四舍五入掉（0.65 常常是夹取的结果）
    deepStrictEqual(parseSettings({ paperPdfRatio: 0.65 }).paperPdfRatio, 0.65);
  });

  it("paperChatWidth：≥280 收下并取整（上限按容器宽现算，存储层只留硬上界）", () => {
    deepStrictEqual(parseSettings({ paperChatWidth: 360.6 }).paperChatWidth, 361);
    // 一半上限会超过旧的 480（1440 容器的一半是 720），存储层不能把它丢掉
    deepStrictEqual(parseSettings({ paperChatWidth: 720 }).paperChatWidth, 720);
    deepStrictEqual(parseSettings({ paperChatWidth: 279 }).paperChatWidth, undefined);
    deepStrictEqual(parseSettings({ paperChatWidth: 4097 }).paperChatWidth, undefined);
    deepStrictEqual(parseSettings({ paperChatWidth: "wide" }).paperChatWidth, undefined);
  });

  it("latexProblemsHeight：≥96 且 ≤ 硬上界才收下（缺席 = 自适应，不写默认值）", () => {
    deepStrictEqual(parseSettings({ latexProblemsHeight: 240.4 }).latexProblemsHeight, 240);
    deepStrictEqual(parseSettings({ latexProblemsHeight: 96 }).latexProblemsHeight, 96);
    deepStrictEqual(parseSettings({ latexProblemsHeight: 95 }).latexProblemsHeight, undefined);
    deepStrictEqual(parseSettings({ latexProblemsHeight: 2401 }).latexProblemsHeight, undefined);
    deepStrictEqual(parseSettings({ latexProblemsHeight: Number.POSITIVE_INFINITY }).latexProblemsHeight, undefined);
    // 没有默认值：设置文件里不出现这个键 = 按内容自适应
    deepStrictEqual(parseSettings({}).latexProblemsHeight, undefined);
  });

  it("latexProblemsHeight: null（双击复位的补丁）被 parseSettings 丢掉，回到自适应", () => {
    deepStrictEqual(parseSettings({ latexProblemsHeight: null }).latexProblemsHeight, undefined);
  });

  it("pptxPagesWidth：140–360 内收下并取整，越界丢掉（缺席 = 184）", () => {
    deepStrictEqual(parseSettings({ pptxPagesWidth: 220.5 }).pptxPagesWidth, 221);
    deepStrictEqual(parseSettings({ pptxPagesWidth: 139 }).pptxPagesWidth, undefined);
    deepStrictEqual(parseSettings({ pptxPagesWidth: 361 }).pptxPagesWidth, undefined);
    deepStrictEqual(parseSettings({ pptxPagesWidth: null }).pptxPagesWidth, undefined);
  });

  it("四个新键都被白名单带上，且不把别的设置带走", () => {
    deepStrictEqual(
      parseSettings({
        theme: "graphite",
        paperPdfRatio: 0.6,
        paperChatWidth: 400,
        latexProblemsHeight: 200,
        pptxPagesWidth: 200,
      }),
      {
        theme: "graphite",
        drawer: DEFAULT_SETTINGS.drawer,
        paperPdfRatio: 0.6,
        paperChatWidth: 400,
        latexProblemsHeight: 200,
        pptxPagesWidth: 200,
      },
    );
  });
});

describe("parseSettings 的 sidebarInterconnect（侧栏里互联和本机排在一起 / 分开看）", () => {
  it("两个值原样留下", () => {
    deepStrictEqual(parseSettings({ sidebarInterconnect: "together" }).sidebarInterconnect, "together");
    deepStrictEqual(parseSettings({ sidebarInterconnect: "apart" }).sidebarInterconnect, "apart");
  });
  it("旧设置文件没有这一项：不写，读出来是分开看", () => {
    const old = parseSettings({ theme: "light", processView: "flat" });
    ok(!("sidebarInterconnect" in old));
    deepStrictEqual(sidebarInterconnectOf(old), "apart");
    deepStrictEqual(SIDEBAR_INTERCONNECT_DEFAULT, "apart");
  });
  it("坏值丢掉，按默认", () => {
    for (const bad of ["cards", "", 1, true, null, ["apart"]]) {
      const parsed = parseSettings({ sidebarInterconnect: bad });
      ok(!("sidebarInterconnect" in parsed));
      deepStrictEqual(sidebarInterconnectOf(parsed), "apart");
    }
  });
  it("设成 together 之后读回来还是 together", () => {
    deepStrictEqual(sidebarInterconnectOf(parseSettings({ sidebarInterconnect: "together" })), "together");
  });
});

describe("parseSettings 的 processView（三档：按块 / 铺开 / 逐步铺开；旧值读时兼容）", () => {
  it("新三档原样", () => {
    for (const view of ["chapters", "flat", "steps"] as const) deepStrictEqual(parseSettings({ processView: view }).processView, view);
  });
  it("旧 turn 配旧 processLayout：缺席 / chapters → chapters，flat → flat", () => {
    deepStrictEqual(parseSettings({ processView: "turn" }).processView, "chapters");
    deepStrictEqual(parseSettings({ processView: "turn", processLayout: "chapters" }).processView, "chapters");
    deepStrictEqual(parseSettings({ processView: "turn", processLayout: "flat" }).processView, "flat");
  });
  it("旧 steps 原样（不管 processLayout）；只有旧 processLayout flat 也认；坏值丢掉；缺席不写", () => {
    deepStrictEqual(parseSettings({ processView: "steps", processLayout: "flat" }).processView, "steps");
    deepStrictEqual(parseSettings({ processLayout: "flat" }).processView, "flat");
    deepStrictEqual(parseSettings({ processLayout: "chapters" }).processView, undefined);
    deepStrictEqual(parseSettings({ processView: "wat" }).processView, undefined);
    deepStrictEqual(parseSettings({}).processView, undefined);
  });
  it("processLayout 不再写回：解析结果里没有这个字段", () => {
    ok(!("processLayout" in parseSettings({ processView: "turn", processLayout: "flat" })));
  });
});

describe("parseSettings 的 galaxyTilt（设置 › 外观 › 星系倾角）", () => {
  it("缺席 = 默认 40°；区间 10–60、步长 5 的整数才留下，别的丢掉", () => {
    deepStrictEqual(parseSettings({}).galaxyTilt, undefined);
    deepStrictEqual(galaxyTiltOf(parseSettings({})), GALAXY_TILT.default);
    deepStrictEqual(GALAXY_TILT.default, 40);
    // 1° 精度（拖动是无极的，松手按整数度存）
    for (const ok of [10, 12, 15, 37, 40, 60]) deepStrictEqual(parseSettings({ galaxyTilt: ok }).galaxyTilt, ok);
    for (const bad of [5, 9, 65, "40", null, Number.NaN, 40.5]) deepStrictEqual(parseSettings({ galaxyTilt: bad }).galaxyTilt, undefined, String(bad));
    deepStrictEqual(galaxyTiltOf(parseSettings({ galaxyTilt: 25 })), 25);
  });
});

describe("parseSettings 的 galaxyAzimuth / galaxyTurntable（星系转台）", () => {
  it("方位角只认 0–359 的整数；缺席 = 0；转台开关只认布尔，缺席 = 开", () => {
    deepStrictEqual(galaxyAzimuthOf(parseSettings({})), 0);
    for (const ok of [0, 1, 120, 359]) deepStrictEqual(parseSettings({ galaxyAzimuth: ok }).galaxyAzimuth, ok);
    for (const bad of [-1, 360, 12.5, "90", null]) deepStrictEqual(parseSettings({ galaxyAzimuth: bad }).galaxyAzimuth, undefined, String(bad));
    deepStrictEqual(galaxyTurntableOf(parseSettings({})), true);
    deepStrictEqual(galaxyTurntableOf(parseSettings({ galaxyTurntable: false })), false);
    deepStrictEqual(parseSettings({ galaxyTurntable: "no" }).galaxyTurntable, undefined);
  });
});

describe("parseSettings 的 galaxyZoom（星系缩放）", () => {
  it("只认 0.5–3 之间、两位小数的数；缺席 = 1", () => {
    deepStrictEqual(galaxyZoomOf(parseSettings({})), 1);
    for (const ok of [0.5, 0.57, 1, 1.25, 2.4, 3]) deepStrictEqual(parseSettings({ galaxyZoom: ok }).galaxyZoom, ok);
    for (const bad of [0.49, 3.01, 1.234, "1.2", null, Number.NaN, Number.POSITIVE_INFINITY]) deepStrictEqual(parseSettings({ galaxyZoom: bad }).galaxyZoom, undefined, String(bad));
  });
});

describe("parseSettings 的 galaxyBatterySaver / galaxyBatteryNoticeSeen（离电省电）", () => {
  it("开关缺席 = 开，只认布尔；提示只记「出过了」", () => {
    deepStrictEqual(galaxyBatterySaverOf(parseSettings({})), true);
    deepStrictEqual(galaxyBatterySaverOf(parseSettings({ galaxyBatterySaver: false })), false);
    deepStrictEqual(parseSettings({ galaxyBatterySaver: "no" }).galaxyBatterySaver, undefined);
    deepStrictEqual(parseSettings({ galaxyBatteryNoticeSeen: true }).galaxyBatteryNoticeSeen, true);
    deepStrictEqual(parseSettings({ galaxyBatteryNoticeSeen: "yes" }).galaxyBatteryNoticeSeen, undefined);
  });
});
