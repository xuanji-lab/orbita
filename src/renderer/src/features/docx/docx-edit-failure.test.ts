/**
 * `edit_docx` 失败句的唯一出口（2026-12-03 英文界面验收）：
 * - 中文**逐字**等于搬走前写在各处（主进程 / renderer）的原文；
 * - 英文不夹汉字；
 * - 每个码都有自己的句子（不会悄悄落到通用句）；
 * - `details.docxEditFailure` 的载荷逐字段校验，坏值不当成我们的失败。
 */
import { deepEqual, doesNotMatch, equal, match, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { DOCX_EDIT_FAILURE_REASONS, type DocxEditFailureFacts, type DocxEditFailureReason } from "../../../../shared/docx.ts";
import { docxEditFailureOf, docxEditFailureText, type DocxEditFailureView } from "./docx-edit-failure.ts";

const PATH = "C:\\ws\\paper.docx";
const CJK = /[\u4e00-\u9fff]/;

/** 失败视图（测试里 rawReason 与 reason 同源；只有 details 载荷那条路会不同） */
const view = (reason: DocxEditFailureReason | null, facts: DocxEditFailureFacts = {}): DocxEditFailureView => ({
  reason,
  facts,
  rawReason: reason ?? "(unknown)",
});

/**
 * 中文句子对照（2026-12-03 之前的 agent-edit.ts / ipc.ts / docx-edit-host.ts /
 * docx-apply.ts / DocxView.tsx）。**两处是有意的差异，不是逐字照搬**：
 * 1. `oldPrefix`：旧卡片上这几句前面还带着机器前缀（`missing-evidence:` /
 *    `ambiguous-anchor:` / `stale-anchor:`，来自 `docx-apply` 的 `${reason}: ${error}`），
 *    新卡片只留句子——前缀是机器噪声，句子本身逐字不变；
 * 2. `engine`：旧界面**没有这句话**（旧行为是把异常原文 `cause.message` 直接画上去），
 *    这一句是新增的，旧中文无从对照。
 */
const ZH: readonly {
  reason: DocxEditFailureReason;
  facts: DocxEditFailureFacts;
  text: string;
  /** 旧卡片上这句前面带的机器前缀（新卡片已去掉） */
  oldPrefix?: string;
}[] = [
  { reason: "path-required", facts: { path: PATH }, text: `需要一个绝对路径：${PATH}` },
  { reason: "not-docx", facts: { path: PATH }, text: `只能编辑 Word 文档（.docx）：${PATH}` },
  { reason: "file-missing", facts: { path: PATH }, text: `这份文档不在磁盘上了（或无权读取）：${PATH}` },
  { reason: "outside-workspace", facts: { path: PATH }, text: `这份文档不在当前会话的可写目录里：${PATH}` },
  { reason: "no-window", facts: {}, text: "Orbita 窗口没开着，没有可以写入的编辑器。" },
  {
    reason: "not-open",
    facts: { path: PATH },
    text: `这份文档现在没有在应用内打开：${PATH}。请让用户在文件面板里打开它再改。`,
  },
  { reason: "not-ready", facts: {}, text: "编辑器还没就绪（文档还在排版 / 没有可编辑视图）。稍后再试，或让用户在编辑器里点一下。" },
  { reason: "no-view", facts: {}, text: "编辑器还没有可编辑视图，写不进去。" },
  { reason: "editor-loading", facts: { path: PATH }, text: "编辑器还在加载，稍后再试。" },
  {
    reason: "editor-stuck",
    facts: { path: PATH },
    text: "编辑器一直没就绪（排版卡住了？）。让用户点一下编辑器再试。",
  },
  {
    reason: "missing-evidence",
    facts: {},
    oldPrefix: "missing-evidence:",
    text:
      "锚点缺文本佐证（既没有 selectedTextHash 也没有 quote / find），无法确认这一段还是不是用户选中的那一处。" +
      "请让用户重新选中，或带上 hash / quote / find 再试。",
  },
  {
    reason: "ambiguous-block",
    facts: { count: 2 },
    oldPrefix: "ambiguous-anchor:",
    text: "这段文字在这一段里出现了 2 次，无法确定改哪一处。请让用户重新选中要改的位置。",
  },
  {
    reason: "ambiguous-document",
    facts: {},
    oldPrefix: "ambiguous-anchor:",
    text: "这段文字在文档里出现了不止一次，无法确定改哪一处。请让用户选中要改的那一段。",
  },
  {
    reason: "no-target",
    facts: {},
    oldPrefix: "stale-anchor:",
    text: "没有给出可以定位的段落（既没有锚点也没有 find 文字）。请让用户选中要改的地方，或给出唯一的一段原文。",
  },
  {
    reason: "target-not-found",
    facts: { text: "流域出" },
    oldPrefix: "stale-anchor:",
    text: "这段文字在文档里没有找到：流域出。请重新读一遍（read_docx）再定位。",
  },
  { reason: "anchor-stale", facts: {}, oldPrefix: "stale-anchor:", text: "用户选中的那段文字已经被改动过了，按原文也找不到了。请让用户重新选中。" },
  { reason: "range-split", facts: {}, text: "这一处不能改（选中的范围切在结构原子或半个字上）。请让用户重新选中。" },
  {
    reason: "not-dispatched",
    facts: {},
    text: "引擎接受了这条改动，但编辑器没有把它落进文档（视图只读时 dispatch 会被丢弃）。请让用户确认编辑器不在只读状态再试。",
  },
  {
    reason: "engine-refused",
    facts: { skip: "preconditionFailed" },
    text: "引擎没有写入（preconditionFailed）。",
  },
  {
    reason: "engine-refused",
    facts: { skip: "preconditionFailed", detail: "块变了" },
    text: "引擎没有写入（preconditionFailed：块变了）。",
  },
  // engine：**新增文案**（旧界面透传异常原文），见上方注释第 2 条
  { reason: "engine", facts: { detail: "boom" }, text: "编辑器写入失败，详情见控制台。" },
  { reason: "busy", facts: { seconds: 10 }, text: "编辑器 10 秒内没有回执（文档可能太大或排版卡住了）。" },
];

describe("edit_docx 失败句：中文与旧界面一致（两处有意差异）", () => {
  it("句子逐字相同；旧卡片的机器前缀已去掉", () => {
    for (const { reason, facts, text, oldPrefix } of ZH) {
      const shown = docxEditFailureText(zh, view(reason, facts));
      equal(shown, text, `${reason} ${JSON.stringify(facts)}`);
      if (oldPrefix !== undefined) doesNotMatch(shown, new RegExp(`^${oldPrefix} `), `${reason} 不应再带旧前缀`);
    }
  });

  it("两处有意差异写在这里：锚点前缀去掉、engine 句为新增（旧行为透传异常原文）", () => {
    // 锚点组：旧卡片正文形如 "ambiguous-anchor: 这段文字…"，新卡片只有句子
    for (const reason of ["missing-evidence", "ambiguous-block", "ambiguous-document", "no-target", "target-not-found", "anchor-stale"] as const) {
      const entry = ZH.find((row) => row.reason === reason);
      ok(entry?.oldPrefix !== undefined, `${reason} 应记着被去掉的前缀`);
    }
    // engine：旧界面是异常原文（这里用英文原文模拟），新界面是固定的一句本地化话
    equal(docxEditFailureText(zh, view("engine", { detail: "boom" })), "编辑器写入失败，详情见控制台。");
    doesNotMatch(docxEditFailureText(zh, view("engine", { detail: "boom" })), /boom/);
  });
});

describe("edit_docx 失败句：英文不夹汉字、码都配了句子", () => {
  it("英文句子没有汉字（predicate 的 CJK 来自文档原文时除外，这里不传）", () => {
    for (const reason of DOCX_EDIT_FAILURE_REASONS) {
      if (reason === "target-not-found") continue; // facts.text 是文档原文，可能是中文——那是引文不是文案
      const text = docxEditFailureText(en, view(reason));
      doesNotMatch(text, CJK, reason);
      ok(text.length > 0, reason);
    }
  });

  it("没有任何码掉进通用句（掉了就是漏配）", () => {
    for (const reason of DOCX_EDIT_FAILURE_REASONS) {
      doesNotMatch(docxEditFailureText(en, view(reason)), /unclassified/i, reason);
      doesNotMatch(docxEditFailureText(zh, view(reason)), /未能归类/, reason);
    }
  });

  it("码认不出：界面说通用句，**原文（码 + 事实）进 console**", () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logged.push(args.map((a) => String(a)).join(" "));
    try {
      equal(docxEditFailureText(zh, { reason: null, facts: { path: PATH, count: 2 }, rawReason: "some-new-code" }), zh.docx.agentEditFailedOther);
      equal(docxEditFailureText(en, { reason: null, facts: {}, rawReason: "another-new-code" }), en.docx.agentEditFailedOther);
    } finally {
      console.error = original;
    }
    equal(logged.length, 2);
    // 只记 null 等于什么也没记（2026-12-03 独立验收抓到）：原文与事实都要在
    match(logged[0] ?? "", /some-new-code/);
    ok((logged[0] ?? "").includes(`"path":${JSON.stringify(PATH)}`), logged[0]);
    match(logged[0] ?? "", /"count":2/);
    match(logged[1] ?? "", /another-new-code/);
  });

  it("引擎异常原话是中文：界面上只说固定的一句，原文不进界面", () => {
    const text = docxEditFailureText(en, view("engine", { detail: "编辑器炸了" }));
    equal(text, en.docx.agentEditFailed.engine());
    doesNotMatch(text, CJK);
  });
});

describe("docxEditFailureOf：工具结果 details 的载荷", () => {
  const parse = (details: unknown): DocxEditFailureView | null => docxEditFailureOf(details);

  it("成功的 edit_docx / 别的工具（没有这一段）：null", () => {
    deepEqual(parse(undefined), null);
    deepEqual(parse({}), null);
    deepEqual(parse({ showImage: { images: [] } }), null);
    deepEqual(parse("nope"), null);
  });

  it("合法载荷：码与事实都取出来", () => {
    deepEqual(parse({ docxEditFailure: { reason: "ambiguous-block", path: PATH, count: 2 } }), {
      reason: "ambiguous-block",
      facts: { path: PATH, count: 2 },
      rawReason: "ambiguous-block",
    });
    deepEqual(parse({ docxEditFailure: { reason: "busy", seconds: 10, expectedSeconds: 99 } }), {
      reason: "busy",
      facts: { seconds: 10 },
      rawReason: "busy",
    });
  });

  it("认不出的码：reason=null（走通用句），事实照留", () => {
    deepEqual(parse({ docxEditFailure: { reason: "some-new-code", path: PATH } }), {
      reason: null,
      facts: { path: PATH },
      rawReason: "some-new-code",
    });
  });
});
