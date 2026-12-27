import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
// CJK 加粗（2026-10-14 用户报的两例）：CommonMark 的定界规则下 `**标题： **`
// 的收尾 ** 前是空白、`**说明：**后文` 的收尾 ** 前是中文标点且后是汉字，都算
// 不成右侧定界。remark-cjk-friendly（2.3.2，MIT，作者 tats-u，remark 生态的
// 活跃维护者）放宽这两条对 CJK 的判定；数学 / 引用插件不动。
import remarkCjkFriendly from "remark-cjk-friendly";
import { normalizeEmphasisInnerSpace } from "./emphasis-space.ts";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
// katex 的 CSS 必须与 rehype-katex 实际用的渲染器同版——直装 katex 已锁 0.16.47 对齐
import "katex/dist/katex.min.css";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Component, createContext, memo, useMemo, useContext, useState, useSyncExternalStore } from "react";
import type { Components } from "react-markdown";
import type { PluggableList } from "unified";
import { FenceHighlightContext, MdPre } from "./CodeBlock";
import { MermaidPendingContext } from "./MermaidBlock.tsx";
import { endsInsideFence } from "./mermaid-render.ts";
import { remarkDemoteBoundaryMath } from "./math-guard";
import { rehypePluginsFor, streamRenderPolicy } from "./stream-render.ts";
import { splitMarkdownBlocks } from "./markdown-blocks.ts";
import { CITATION_MARKER } from "../../../../shared/pdf-quote.ts";
import { Icon } from "../../shell/Icon";
import { linkedKey, parseLinkedTokens, parseTaskTokens, type LinkedSessionRef, type TaskRef } from "@shared/task-ref";
import { linkedChipName, linkedSessionStore, linkedTargetOf } from "../remote/linked-sessions.ts";
import { CloudTaskRefsContext, MirrorCopyContext, RemoteRefsContext, cloudTaskRefOutcome, mirrorRefOutcome, type MirrorCopy } from "../remote/mirror-refs.ts";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { chipIconName, type ChipKind } from "../../shell/composer-chips.ts";
import { pluginChipName } from "../plugins/plugin-names.ts";
import { usePluginNames } from "../plugins/usePluginNames.ts";
import { useT } from "../../locale.ts";
import { localMediaPathOfHref } from "../files/media-view.ts";
import { openLocalMedia } from "../files/open-media-link.ts";
import { citationIdOfHref, citationTitle, remarkCitationMarkers } from "./citation-markers.ts";
import { CitationOpenContext, CitationTableContext } from "./citation-context.ts";
import { ChatImageSizeContext, resolveChatPath, useChatFileScope, useChatImage } from "./chat-file-scope.ts";
import { ForeignFileRef, useForeignTranscript } from "./foreign-transcript.tsx";
import { requestOpenPanel } from "../../shell/open-panel.ts";
// 提醒框（`> [!note]`）的样式 = 文档面板阅读视图那一份（`.chat-md .callout`），回答里与文档里长一个样
import "../doc-panel/doc-panel.css";

/**
 * assistant 文本块的 markdown 渲染（设计系统 *AssistantText*：读起来像文档，不是聊天记录）。
 *
 * - **分块记忆化**：正文按顶层块边界切成小块（markdown-blocks.ts），每块一个 memo
 *   叶子——流式期间前面已完成的块字符串逐字不变、整个子树跳过重渲染，每帧只有仍在
 *   增长的尾块重跑 remark → rehype。memo 按 text 记忆：流式期间 transcript 每帧都产生
 *   新对象，但只有正在流的那条的 text 真的在变。
 * - **数学公式**：remark-math 把 `$…$` / `$$…$$` 认成 math 节点，rehype-katex 就地
 *   变成 KaTeX HTML（KATEX 选项见 stream-render.ts）。非法 LaTeX 由 styles.css
 *   降级成斜体次级灰，不是报警。流式帧不挂 katex，公式暂以 markdown 的原样显示
 *   （行内是等宽的 LaTeX 片段、块级是无色代码块）。
 * - 代码块高亮走 shiki（`CodeBlock.tsx` 覆写 pre，双主题 HTML + CSS 变量切换），
 *   配色来自 github-light / github-dark 主题，是设计系统 token 的既定例外。
 * - **流式帧省掉两件贵的渲染**（KaTeX 排版 + shiki 高亮，决策在 stream-render.ts）：
 *   但**只省尾块**——已完成段是固定字符串、memo 命中，本来就只在它出现的那一帧算过
 *   一次，没有理由在流式期间把它降级（否则先前渲好的公式 / 高亮会退回源码）。
 *   消息落定后 streaming 翻 false，尾块的那次补渲照旧。
 * - 链接全部拦给 `window.open`：主进程的 `setWindowOpenHandler` 把网页送进内置浏览器、
 *   mailto 交给系统（`src/main/index.ts` 的 openLink），外链绝不能在应用窗口内导航走。
 * - **远程图片永不加载**：远程 `<img>` 是隐私洞（模型给出图床 URL 就把用户的 IP 送出去），
 *   渲染成占位链接，点击才去内置浏览器看（ImagePlaceholder）。**本地图照常显示**（2026-11-22 用户：
 *   图要和它的解释放在一起）：回答里写 `![](路径)`，按文件面板同一道白名单读（chat-file-scope.ts），
 *   不在会话能看到的目录里就是占位。
 * - **raw HTML 只放行 `<details>`/`<summary>`**：rehype-raw 解析 + rehype-sanitize
 *   白名单剥离，其余标签仍是纯文本。白名单可审计，攻击面有界。
 * - 元素样式在 `styles.css` 的 `.chat-md` 作用域里，走设计系统 token。
 */
/**
 * 气泡内禁掉的元素：标题摊平成文本——`#` 开头在气泡里变成大标题是事故。
 * 其余照全量管线（表格 / 粗体 / 代码块 / 数学都放行——wafo 2026-09-20：
 * 「正文里表格和加粗渲染正确，user message 为什么不一并渲染」）。
 */
const BUBBLE_BANNED = ["h1", "h2", "h3", "h4", "h5", "h6"];

/** 正文里有没有 PDF 引用标记（非全局实例：`test` 不带 lastIndex 状态） */
const CITATION_MARKER_PRESENT = new RegExp(CITATION_MARKER.source);

/**
 * 一个顶层块的渲染叶子。**memo 是这套方案的全部价值所在**：react-markdown 自己没有
 * memo（每次渲染都重跑 remark / rehype），只有把这层 memo 垫在前面，流式期间未变的
 * 块才会被跳过。其余 prop 由 MarkdownBlock 用 useMemo 维持稳定身份，比较即按 text。
 */
/**
 * 默认的 URL 清洗会把 `file:` 与 Windows 盘符路径（`C:\\…`）当成未知协议清空；图片的 src 放行这两种本地写法
 * （读不读得到由 ChatImage 走白名单决定），其余照默认。
 */
function chatUrlTransform(url: string, key: string): string {
  if (key === "src" && (/^file:/i.test(url) || /^[A-Za-z]:[\\/]/.test(url))) return url;
  return defaultUrlTransform(url);
}

const MarkdownChunk = memo(function MarkdownChunk(props: {
  text: string;
  remarkPlugins: PluggableList;
  rehypePlugins: PluggableList;
  components: Components;
  /** bubble 变体摊平的标题元素（全量变体传 undefined） */
  disallowedElements?: string[];
  unwrapDisallowed?: boolean;
  /** 流式尾块且围栏还没闭合：块里的 mermaid / 内嵌交互图先不画（MermaidBlock / HtmlEmbedBlock） */
  fenceOpen: boolean;
  /** 本块的代码围栏跑不跑 shiki（流式尾块 false）。经 context 交给 MdPre，不换 components 映射 */
  highlight: boolean;
}) {
  return (
    <MermaidPendingContext.Provider value={props.fenceOpen}>
      <FenceHighlightContext.Provider value={props.highlight}>
      <ReactMarkdown
        urlTransform={chatUrlTransform}
        remarkPlugins={props.remarkPlugins}
        rehypePlugins={props.rehypePlugins}
        components={props.components}
        disallowedElements={props.disallowedElements}
        unwrapDisallowed={props.unwrapDisallowed}
      >
        {props.text}
      </ReactMarkdown>
      </FenceHighlightContext.Provider>
    </MermaidPendingContext.Provider>
  );
});

export const MarkdownBlock = memo(function MarkdownBlock({
  text,
  variant = "full",
  streaming = false,
}: {
  text: string;
  /** "bubble"：用户气泡内的轻量渲染——标题摊平成文本；单个换行保留为 <br>
   *（remark-breaks，用户消息里按 Enter 的换行不该被 markdown 吞掉）。
   * 气泡不分块：用户消息短，分段换不来什么。 */
  variant?: "full" | "bubble";
  /** 仅流式中的那条消息传 true：仍在增长的尾块本帧不挂 rehype-katex、不跑 shiki，
   *公式按源码、代码块按无色显示（比每帧全量重排便宜一个量级，见 stream-render.ts）。
   *落定的消息必须 false——落定帧才把公式与高亮补渲上。memo 按 prop 浅比较，布尔翻转
   *正好触发那一次补渲，且不引发无关重渲染。 */
  streaming?: boolean;
}) {
  const bubble = variant === "bubble";
  const citations = !bubble;

  // components 映射**身份稳定**是分块 memo 能命中的前提。流式尾块不上色这件事经 FenceHighlightContext
  // 交给 MdPre，而不是给尾块换一份 `pre` 不同的映射：换映射等于换组件类型，块从尾块变成已完成块的那一帧，
  // 块里的整棵子树会被 React 拆了重建——内嵌交互图的 iframe 会重载一次、mermaid 会重画一次。
  // 用户气泡里的 `![](路径)` 不画成图（2026-11-23 用户：「为什么会有图出现在 user message 里」）：
  // 用户打进去的是一段文字，模型收到的也只是这段文字、不是这张图——画成图会让人以为 agent 看到了它。
  // 画成一颗「图片 · 文件名」小签，点了在右栏文件面板看
  const components = useMemo(
    () => ({ a: ExternalAnchor, img: bubble ? BubbleImageRef : ChatImage, span: ChipSpan, pre: MdPre }),
    [bubble],
  );

  // PDF 引用标记只在 assistant 正文里认：用户气泡里打出来的
  // `[^c4k2]` 是用户的字，不是 agent 核验过的引用；开关关着时标记退回纯文本
  const remarkPlugins = useMemo(
    () =>
      bubble
        ? [remarkGfm, remarkCjkFriendly, remarkMath, remarkBreaks, remarkDemoteBoundaryMath]
        : citations
          ? [remarkGfm, remarkCjkFriendly, remarkMath, remarkDemoteBoundaryMath, remarkCitationMarkers]
          : [remarkGfm, remarkCjkFriendly, remarkMath, remarkDemoteBoundaryMath],
    [bubble, citations],
  );
  const rehypePlugins = useMemo(
    () => ({
      settled: rehypePluginsFor(bubble, streamRenderPolicy(false)),
      streaming: rehypePluginsFor(bubble, streamRenderPolicy(true)),
    }),
    [bubble],
  );

  // 强调定界内侧空白先整篇收掉（emphasis-space.ts），再切块——与不分块时的插件入参逐字一致
  const normalized = useMemo(() => normalizeEmphasisInnerSpace(text), [text]);
  const blocks = useMemo(() => {
    // 引用标记的编号是「本条消息内的出场序号」（citation-markers.ts），而每个分块是
    // 一次独立的 remark 解析、序号各自从 1 起——有标记时不分段
    if (bubble || (citations && CITATION_MARKER_PRESENT.test(normalized))) return [normalized];
    return splitMarkdownBlocks(normalized);
  }, [normalized, bubble, citations]);

  return (
    <div className={bubble ? "chat-md bubble-md" : "chat-md"}>
      <MarkdownErrorBoundary>
        {blocks.map((block, index) => {
          // 只有仍在增长的尾块走流式取舍：已完成段的字符串不变、memo 命中，
          // 它们在出现的那一帧就已经按落定策略渲染过了，不该在流式期间被降级
          const cheap = streaming && index === blocks.length - 1;
          return (
            <MarkdownChunk
              // 流式只在尾部追加块，索引 key 让已完成块的 content 跨帧稳定
              key={index}
              text={block}
              remarkPlugins={remarkPlugins}
              rehypePlugins={cheap ? rehypePlugins.streaming : rehypePlugins.settled}
              components={components}
              disallowedElements={bubble ? BUBBLE_BANNED : undefined}
              unwrapDisallowed={bubble}
              fenceOpen={cheap && endsInsideFence(block)}
              highlight={!cheap}
            />
          );
        })}
      </MarkdownErrorBoundary>
    </div>
  );
});

/**
 * 渲染错误的护栏：markdown 管线任何一环抛异常，只降级这一条消息（红字说明），
 * 不许把整棵 React 树掀翻——2026-09-04 插件形状错误导致全应用黑屏的教训。
 * ErrorBoundary 只能用 class 组件实现（React 限制）。
 */
class MarkdownErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error | null } {
    return { error };
  }

  render() {
    if (this.state.error !== null) {
      return <RenderFailed message={this.state.error.message} />;
    }
    return this.props.children;
  }
}

/** 只放行 http(s) 与 mailto；其余协议一律吞掉——绝对不给 javascript: 这类 href 留门。 */
/** 错误边界是类组件，拿不到 hook——失败提示单独成一个函数组件，好取当前语言的文案 */
function RenderFailed(props: { message: string }) {
  const t = useT();
  return (
    <p style={{ color: "var(--color-danger)", fontSize: "var(--font-size-sm)" }}>
      {t.chat.messageRenderFailed} {props.message}
    </p>
  );
}

/** 链接里的文件路径给人看的样子：file: 去掉协议、百分号编码解开；解不开就原样 */
function hrefPath(href: string): string {
  try {
    return decodeURIComponent(href.replace(/^file:\/\//i, ""));
  } catch {
    return href;
  }
}

function ExternalAnchor(props: AnchorProps) {
  const { href, children, node: _node, ...rest } = props;
  const foreign = useForeignTranscript();
  const citeId = citationIdOfHref(href);
  if (citeId !== null) return <CitationAnchor id={citeId} label={children} />;
  const external = href !== undefined && /^(https?:|mailto:)/i.test(href);
  // 指向本机音 / 视频文件的绝对路径：在右侧文件面板打开播放（其它本地路径照旧吞掉）
  const mediaPath = external ? null : localMediaPathOfHref(href);
  // 外来记录（foreign-transcript.tsx）：那是别的机器上的路径，不在本机打开
  if (mediaPath !== null && foreign !== null) return <ForeignFileRef foreign={foreign} path={mediaPath} />;
  // 其它指向文件的链接（绝对 / 相对路径、file:）：本机会话里照旧吞掉；外来记录里说清楚它在那台电脑上、没有同步，免得像一个点不动的坏链接
  if (foreign !== null && !external && href !== undefined && href !== "" && !href.startsWith("#")) {
    return <ForeignFileRef foreign={foreign} path={hrefPath(href)} />;
  }
  return (
    <a
      {...rest}
      href={external ? href : undefined}
      onClick={
        external
          ? (event) => {
              event.preventDefault();
              window.open(href);
            }
          : mediaPath !== null
            ? (event) => {
                event.preventDefault();
                openLocalMedia(mediaPath);
              }
            : undefined
      }
      style={mediaPath !== null ? { cursor: "pointer" } : undefined}
    >
      {children}
    </a>
  );
}

/**
 * PDF 引用编号（remarkCitationMarkers 切出来的 `#orbita-cite-<id>` 锚点）：上标小号，
 * 悬停给页码与原文，点开在文件面板里跳到 PDF 原文处。编号在本会话的引用表里查不到
 * （模型写错了编号、引用所在的历史被压缩掉）就原样显示 `[^c4k2]`——写错的编号对
 * 用户可见，而不是悄悄消失。
 */
function CitationAnchor(props: { id: string; label: ReactNode }) {
  const citation = useContext(CitationTableContext).get(props.id);
  // 外来记录里的引用指向那台机器上的 PDF：只给悬停原文，不在本机文件面板里跳
  const foreign = useForeignTranscript();
  const appOpen = useContext(CitationOpenContext);
  const open = foreign === null ? appOpen : null;
  if (citation === undefined) return <>{`[^${props.id}]`}</>;
  const title = citationTitle(citation.page, citation.text);
  if (open === null) {
    return (
      <sup className="chat-cite" title={title}>
        {props.label}
      </sup>
    );
  }
  return (
    <sup className="chat-cite">
      <a
        href={`#${props.id}`}
        title={title}
        onClick={(event) => {
          event.preventDefault();
          open(citation);
        }}
      >
        {props.label}
      </a>
    </sup>
  );
}

/**
 * 回答里的图：http(s) 的远程图走占位（不加载）；其余当本地路径（绝对路径，或相对会话目录），
 * 在会话能看到的目录里就读出来显示，一张图占一整行，下面紧跟的段落就是它的解释。
 */
function ChatImage(props: ImageProps) {
  const src = typeof props.src === "string" ? props.src : "";
  const scope = useChatFileScope();
  const foreign = useForeignTranscript();
  const remote = /^[a-z][a-z0-9+.-]*:/i.test(src) && !/^file:/i.test(src) && !/^[A-Za-z]:[\\/]/.test(src);
  // 外来记录：本地路径（绝对 / 相对 / file:）都是那台机器上的，不读本机盘，说明在哪
  if (foreign !== null && !remote && src !== "") return <ForeignFileRef foreign={foreign} path={src.replace(/^file:\/\//i, "")} icon="image" />;
  const path = remote || src === "" ? null : resolveChatPath(src, scope?.cwd ?? null);
  if (path === null) return <ImagePlaceholder {...props} />;
  return <LocalChatImage path={path} alt={typeof props.alt === "string" ? props.alt : ""} fallback={props} />;
}

function LocalChatImage(props: { path: string; alt: string; fallback: ImageProps }) {
  const t = useT();
  const url = useChatImage(props.path);
  const pref = useContext(ChatImageSizeContext);
  // 挂载时读一次偏好当初值：之后别处改了偏好，已经画好的这张不跟着跳
  const [size, setSize] = useState(pref.size);
  if (url === undefined) return <span className="chat-img-pending" data-size={size} aria-hidden="true" />;
  if (url === null) {
    // 读不到（不在这条会话能看的文件夹里，或文件没了）：明说「打不开」，悬停给路径与原因——
    // 以前退成一颗写着图片说明的签，看不出是坏图（2026-11-23 用户）
    const name = props.path.split(/[\\/]/).pop() ?? props.path;
    return (
      <span className="chat-img-missing" title={t.lightbox.missingTip(props.path)}>
        <Icon name="image-off" size={12} strokeWidth={1.8} />
        {t.lightbox.missing(name)}
      </span>
    );
  }
  const next = size === "large" ? "small" : "large";
  return (
    // 悬停图片右上角出一颗小工具条（与划选文字的「复制 / 引用」同一副样子）：大图时「缩小」、小图时「放大」，
    // 斜对角箭头朝外 = 放大、朝里 = 缩小（2026-11-23 用户）。点了改这一张，并记成之后新图的默认。
    // 左键图片本身在右栏文件面板里预览。图居中，大图最高 480、小图最高 160
    <span className="chat-img-frame" data-size={size}>
      <button
        type="button"
        className="chat-img-local"
        title={t.lightbox.openInFiles}
        aria-label={t.lightbox.openInFiles}
        onClick={() => requestOpenPanel({ kind: "files", path: props.path, force: true })}
      >
        <img src={url} alt={props.alt} />
      </button>
      <span className="chat-img-tools quote-toolbar" role="toolbar">
        <button
          type="button"
          title={next === "large" ? t.lightbox.sizeLarge : t.lightbox.sizeSmall}
          onClick={() => {
            setSize(next);
            pref.setSize(next);
          }}
        >
          <Icon name={next === "large" ? "maximize-2" : "minimize-2"} size={13} strokeWidth={1.8} />
          {next === "large" ? t.lightbox.sizeLarge : t.lightbox.sizeSmall}
        </button>
      </span>
    </span>
  );
}

/** 用户气泡里的图片语法：一颗小签（文件名），不读图。本地路径点了在右栏文件面板看，远程地址照占位的规矩 */
function BubbleImageRef(props: ImageProps) {
  const t = useT();
  const src = typeof props.src === "string" ? props.src : "";
  const scope = useChatFileScope();
  const foreign = useForeignTranscript();
  const remote = /^[a-z][a-z0-9+.-]*:/i.test(src) && !/^file:/i.test(src) && !/^[A-Za-z]:[\\/]/.test(src);
  if (foreign !== null && !remote && src !== "") return <ForeignFileRef foreign={foreign} path={src.replace(/^file:\/\//i, "")} icon="image" />;
  const path = remote || src === "" ? null : resolveChatPath(src, scope?.cwd ?? null);
  if (path === null) return <ImagePlaceholder {...props} />;
  const name = path.split(/[\\/]/).pop() ?? path;
  return (
    <button
      type="button"
      className="chat-img-ref"
      title={path}
      onClick={() => requestOpenPanel({ kind: "files", path, force: true })}
    >
      <Icon name="image" size={12} strokeWidth={1.8} />
      {t.lightbox.imageRef(name)}
    </button>
  );
}

/**
 * 图片占位：永不设 `src`，远程图就不可能被加载。占位本身是个链接——
 * 用户点了才在内置浏览器里看，加载与否、何时加载由用户决定。
 */
function ImagePlaceholder(props: ImageProps) {
  const { src, alt, node: _node } = props;
  const url = typeof src === "string" && src !== "" ? src : undefined;
  return (
    <a
      className="chat-img-placeholder"
      href={url}
      onClick={
        url
          ? (event) => {
              event.preventDefault();
              window.open(url);
            }
          : undefined
      }
    >
      {typeof alt === "string" && alt !== "" ? alt : (url ?? "image")}
    </a>
  );
}

/** react-markdown v10 会多传一个 `node`，不能落到 <img> 的 DOM 属性上 */
type ImageProps = ComponentPropsWithoutRef<"img"> & { node?: unknown };

/** react-markdown v10 会多传一个 `node`，不能落到 <a> 的 DOM 属性上 */
type AnchorProps = ComponentPropsWithoutRef<"a"> & { node?: unknown };

/**
 * 气泡里的句中 chip：chip-runs.ts 的 rehype 变换把 token 塞进
 * `<span class="bubble-chip bubble-chip-<kind>">token</span>`（skill / mcp 同构），
 * react-markdown 把它交到这里换成图标 + 名字的胶囊。图标随 kind（chipIconName）：技能书、
 * MCP 插头、插件积木；插件 chip 写显示名（中文），其余写 token 里的名字。其余 span（sanitize 白名单
 * 幸存的）原样放行。chip 元素里只有一个文本子节点（chip-runs.ts 放进去的），
 * String(children) 拿到的就是 token 原文。
 */
/** 插件 chip 的名字：显示名（订阅在这个小组件里，KaTeX 一类的几百个 span 不订阅） */
function PluginChipName(props: { target: string }) {
  return <>{pluginChipName(usePluginNames(), props.target)}</>;
}

/**
 * 这条用户消息附了几张图（气泡正文里「[图 N]」认到 N ≤ 这个数）。默认 0 = 不画：
 * 没带图的消息里用户自己写的「[图 1]」（粘贴来的论文段落之类）是普通文字。
 */
export const ImageRefCountContext = createContext(0);

/** 气泡里的图小签：图标 + 「图 N」，与技能 chip 同一个长相（中性色）；N 超过附图数退回原文 */
function ImageRefChip(props: { token: string; classes: string[] }) {
  const t = useT();
  const count = useContext(ImageRefCountContext);
  const n = Number(/\d+/.exec(props.token)?.[0]);
  if (!(n >= 1 && n <= count)) return <>{props.token}</>;
  return (
    <span className={props.classes.join(" ")} title={props.token}>
      <Icon name="image" size={12} strokeWidth={1.8} className="bubble-chip-icon" />
      <span className="bubble-chip-target">{t.composer.imageRefLabel(n)}</span>
    </span>
  );
}

/** 这条用户消息里每个 [任务 xxxxxxxx] 指的会话标题（前缀 → 标题，取自消息里的 <referenced_task> 标签）。默认空 = 不画 */
export const TaskTitlesContext = createContext<ReadonlyMap<string, string>>(new Map());

/** 同 TaskTitlesContext，带标签里的整条引用（完整 id、share）：副本里的胶囊据此决定点开去哪 */
export const TaskRefsContext = createContext<ReadonlyMap<string, TaskRef>>(new Map());

/** 气泡里的任务胶囊：任务图标 + 会话标题（长标题省略），与技能 chip 同一个长相（中性色）；对不上标签的退回原文 */
function TaskRefChip(props: { token: string; classes: string[] }) {
  const t = useT();
  const titles = useContext(TaskTitlesContext);
  const copy = useContext(MirrorCopyContext);
  const cloud = useContext(CloudTaskRefsContext);
  const prefix = parseTaskTokens(props.token)[0]?.prefix ?? "";
  const title = titles.get(prefix);
  if (title === undefined) return <>{props.token}</>;
  if (copy !== null) return <MirrorTaskRefChip prefix={prefix} title={title} copy={copy} classes={props.classes} />;
  if (cloud !== null) return <CloudTaskRefChip prefix={prefix} title={title} cloud={cloud} classes={props.classes} />;
  return (
    <span className={props.classes.join(" ")} title={title}>
      <Icon name={FEATURE_ICON.taskRef} size={12} strokeWidth={1.8} className="bubble-chip-icon" />
      <span className="bubble-chip-target">{title === "" ? t.common.newTask : title}</span>
    </span>
  );
}

/** 副本里的任务胶囊：开给了同伴的点开它的只读副本；打不开的点了说为什么（share 属性） */
function MirrorTaskRefChip(props: { prefix: string; title: string; copy: MirrorCopy; classes: string[] }) {
  const t = useT();
  const refs = useContext(TaskRefsContext);
  const remote = useContext(RemoteRefsContext);
  const [why, setWhy] = useState(false);
  const task = refs.get(props.prefix);
  const name = props.title === "" ? t.common.newTask : props.title;
  const outcome = task === undefined || remote === null ? null : mirrorRefOutcome(remote.snapshot, props.copy, task);
  const reason =
    outcome === null || outcome.kind === "open"
      ? null
      : outcome.reason === "elsewhere"
        ? t.remoteMirror.refElsewhere(name)
        : outcome.reason === "gone"
          ? t.remoteMirror.refGone(name)
          : t.remoteMirror.refNameOnly(name);
  const activate = (): void => {
    if (outcome === null) return;
    if (outcome.kind === "open") remote?.open(outcome.target);
    else setWhy((current) => !current);
  };
  return (
    <>
      <span
        className={props.classes.join(" ")}
        title={outcome?.kind === "open" ? t.remoteMirror.refOpenTip(name) : (reason ?? name)}
        role="button"
        tabIndex={0}
        data-ref-outcome={outcome === null ? undefined : outcome.kind === "open" ? "open" : outcome.reason}
        onClick={activate}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          activate();
        }}
      >
        <Icon name={outcome?.kind === "open" ? FEATURE_ICON.taskRef : "eye-off"} size={12} strokeWidth={1.8} className="bubble-chip-icon" />
        <span className="bubble-chip-target">{name}</span>
      </span>
      {why && reason !== null && (
        <span className="bubble-chip-why" role="status">
          {reason}
        </span>
      )}
    </>
  );
}

/** 互联电脑上的会话里的任务胶囊：只读副本在那台上列着就点开它；看的人自己本机的画成普通胶囊；别的只剩名字（普通文字） */
function CloudTaskRefChip(props: { prefix: string; title: string; cloud: { host: string; localIds: ReadonlySet<string> }; classes: string[] }) {
  const t = useT();
  const refs = useContext(TaskRefsContext);
  const remote = useContext(RemoteRefsContext);
  const task = refs.get(props.prefix);
  const name = props.title === "" ? t.common.newTask : props.title;
  const outcome = task === undefined ? ({ kind: "name" } as const) : cloudTaskRefOutcome(remote?.snapshot ?? null, props.cloud.host, task, props.cloud.localIds);
  if (outcome.kind === "name") return <>{name}</>;
  const chip = (
    <>
      <Icon name={FEATURE_ICON.taskRef} size={12} strokeWidth={1.8} className="bubble-chip-icon" />
      <span className="bubble-chip-target">{name}</span>
    </>
  );
  if (outcome.kind === "mine" || remote === null) {
    return (
      <span className={props.classes.join(" ")} title={name}>
        {chip}
      </span>
    );
  }
  const open = (): void => remote.open(outcome.target);
  return (
    <span
      className={props.classes.join(" ")}
      title={t.remoteMirror.refOpenTip(name)}
      role="button"
      tabIndex={0}
      data-ref-outcome="open"
      onClick={open}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        open();
      }}
    >
      {chip}
    </span>
  );
}

/** 这条用户消息里每个 [会话 xxxxxxxxxxxx] 指的会话（散列 → 标签里的事实，linkedChipRefs）。默认空 = 不画 */
export const LinkedChipsContext = createContext<ReadonlyMap<string, LinkedSessionRef>>(new Map());

/** 点开气泡里的会话胶囊（我的在主对话区、队友的在右栏）；null = 这里不给打开 */
export const OpenLinkedSessionContext = createContext<((ref: string) => void) | null>(null);

/** 气泡里的会话胶囊：快照里还列着它就能点开；不在了只剩名字（普通文字）；对不上标签的退回原文 */
function LinkedRefChip(props: { token: string; classes: string[] }) {
  const t = useT();
  const refs = useContext(LinkedChipsContext);
  const local = useContext(OpenLinkedSessionContext);
  const cloud = useContext(CloudTaskRefsContext);
  const remote = useContext(RemoteRefsContext);
  // 互联电脑上的会话里：同一个入口（我的在主对话区、队友的在右栏），按快照现找
  const open =
    local ??
    (cloud === null || remote === null
      ? null
      : (ref: string) => {
          const target = linkedTargetOf(remote.snapshot, ref);
          if (target !== null) remote.open(target);
        });
  const listed = useSyncExternalStore(linkedSessionStore.subscribe, linkedSessionStore.get);
  const key = parseLinkedTokens(props.token)[0]?.prefix ?? "";
  const linked = refs.get(key);
  if (linked === undefined) return <>{props.token}</>;
  const name = linkedChipName(linked, t);
  if (open === null || !listed.some((entry) => entry.ref === linked.ref)) return <>{name}</>;
  return (
    <span
      className={props.classes.join(" ")}
      title={name}
      role="button"
      tabIndex={0}
      onClick={() => open(linked.ref)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        open(linked.ref);
      }}
    >
      <Icon name={linked.mine ? "server" : "user"} size={12} strokeWidth={1.8} className="bubble-chip-icon" />
      <span className="bubble-chip-target">{name}</span>
    </span>
  );
}

/** 标签里的事实按 token 里那段散列查（LinkedChipsContext 的 refs） */
export function linkedChipRefs(linked: readonly LinkedSessionRef[]): ReadonlyMap<string, LinkedSessionRef> {
  return new Map(linked.map((entry) => [linkedKey(entry.ref), entry]));
}

function ChipSpan(props: ComponentPropsWithoutRef<"span"> & { node?: unknown }) {
  const { className, children, node: _node, ...rest } = props;
  const classes = Array.isArray(className) ? className : typeof className === "string" ? className.split(/\s+/).filter(Boolean) : [];
  if (!classes.includes("bubble-chip")) {
    // 非 chip 的 span 原样透传全部属性：KaTeX 的上下标靠 vlist 上的内联 style（top / height）
    // 定位、MathML 副本靠 aria-hidden——吞掉 rest 时 x^2 的 2 掉到下面变成下标
    return (
      <span className={className} {...rest}>
        {children}
      </span>
    );
  }
  const token = String(children);
  if (classes.includes("bubble-chip-image")) return <ImageRefChip token={token} classes={classes} />;
  if (classes.includes("bubble-chip-task")) return <TaskRefChip token={token} classes={classes} />;
  if (classes.includes("bubble-chip-linked")) return <LinkedRefChip token={token} classes={classes} />;
  const kind: ChipKind = token.startsWith("/mcp:") ? "mcp" : token.startsWith("/plugin:") ? "plugin" : "skill";
  const target = token.replace(/^\/(?:skill|mcp|plugin):/, "");
  return (
    <span className={classes.join(" ")} title={token}>
      <Icon name={chipIconName(kind)} size={12} strokeWidth={1.8} className="bubble-chip-icon" />
      <span className="bubble-chip-target">{kind === "plugin" ? <PluginChipName target={target} /> : target}</span>
    </span>
  );
}
