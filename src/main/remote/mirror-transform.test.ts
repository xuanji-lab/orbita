import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mirrorLine, readsOtherSession } from "./mirror-transform.ts";
import { NO_SYMLINKS } from "../../shared/test-env.test-util.ts";

const PIXELS = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

test("普通文字记录原样（store 写出来的行，改写前后同一串字节）", () => {
  const line = JSON.stringify({ id: "u1", role: "user", content: [{ type: "text", text: "修一下登录页" }], timestamp: 2000 });
  assert.equal(mirrorLine(line), `${line}\n`);
});

test("用户消息里的图：data 置空、original 去掉、标 not-synced；文字块不动", () => {
  const line = JSON.stringify({
    id: "u1",
    role: "user",
    content: [
      { type: "text", text: "看这张" },
      { type: "image", data: PIXELS, mimeType: "image/png", original: { ref: "a1b2.png" } },
    ],
    timestamp: 2000,
  });
  const out = JSON.parse(mirrorLine(line) ?? "null") as { content: Record<string, unknown>[] };
  assert.deepEqual(out.content[0], { type: "text", text: "看这张" });
  assert.deepEqual(out.content[1], { type: "image", data: "", mimeType: "image/png", omitted: "not-synced" });
  assert.ok(!(mirrorLine(line) ?? "").includes(PIXELS));
});

test("工具结果：content 里的图块与 details.showImage.images[]（没有 type 字段，只有 mimeType）都拿掉数据", () => {
  const line = JSON.stringify({
    id: "t1",
    role: "tool",
    toolCallId: "c1",
    toolName: "show_image",
    content: [{ type: "image", data: PIXELS, mimeType: "image/jpeg" }, { type: "text", text: "截图" }],
    details: { showImage: { images: [{ data: PIXELS, mimeType: "image/webp", name: "shot.webp" }] } },
    timestamp: 3000,
  });
  const text = mirrorLine(line) ?? "";
  assert.ok(!text.includes(PIXELS));
  const out = JSON.parse(text) as { details: { showImage: { images: Record<string, unknown>[] } } };
  assert.deepEqual(out.details.showImage.images[0], { data: "", mimeType: "image/webp", name: "shot.webp", omitted: "not-synced" });
});

test("不是图的 data 字段不动（mimeType 不是 image/、也没有 type: image）", () => {
  const line = JSON.stringify({ id: "t2", role: "tool", details: { file: { data: "keep", mimeType: "application/pdf" } }, timestamp: 1 });
  assert.equal(mirrorLine(line), `${line}\n`);
});

test("intent-recall 整行不传；解析不了 / 不是对象 / 空行 → 不传", () => {
  assert.equal(mirrorLine(JSON.stringify({ id: "r1", role: "intent-recall", timestamp: 1, hits: [{ title: "别的会话" }] })), null);
  assert.equal(mirrorLine('{"id":"x","role":"user"'), null);
  assert.equal(mirrorLine("[1,2]"), null);
  assert.equal(mirrorLine("   "), null);
});

test("嵌套过深（走不完就保证不了里面没有图）→ 整行不传", () => {
  let nested: unknown = { type: "image", data: PIXELS };
  for (let i = 0; i < 80; i += 1) nested = { inner: nested };
  assert.equal(mirrorLine(JSON.stringify({ id: "d", role: "tool", details: nested })), null);
});

test("改写后超过 8 MiB 的一行 → 占位行（留 id / role / timestamp / 工具调用，标 too-large 与原本的字节数）；刚好 8 MiB 照传", () => {
  const LIMIT = 8 * 1024 * 1024;
  const record = { id: "t9", role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "" }], timestamp: 3000 };
  const shell = `${JSON.stringify(record)}\n`.length;
  const exact = JSON.stringify({ ...record, content: [{ type: "text", text: "x".repeat(LIMIT - shell) }] });
  assert.equal(Buffer.byteLength(`${exact}\n`), LIMIT);
  assert.equal(mirrorLine(exact), `${exact}\n`);
  // 按 UTF-8 字节量，不按字符数
  const over = JSON.stringify({ ...record, content: [{ type: "text", text: "x".repeat(LIMIT - shell + 1) }] });
  assert.equal(mirrorLine(over), `${JSON.stringify({ id: "t9", role: "toolResult", timestamp: 3000, toolCallId: "call-1", toolName: "bash", omitted: "too-large", omittedBytes: LIMIT + 1 })}\n`);
  const wide = JSON.stringify({ id: "a1", role: "assistant", content: [{ type: "text", text: "汉".repeat(Math.ceil(LIMIT / 3)) }], timestamp: 4000 });
  const placeholder = JSON.parse(mirrorLine(wide) ?? "null") as Record<string, unknown>;
  assert.deepEqual(placeholder, { id: "a1", role: "assistant", timestamp: 4000, omitted: "too-large", omittedBytes: Buffer.byteLength(`${wide}\n`) });
  // 图先拿掉再量：大图本身不会让一行变成占位
  const image = JSON.stringify({ id: "u2", role: "user", content: [{ type: "image", data: "A".repeat(LIMIT * 2), mimeType: "image/png" }], timestamp: 5000 });
  const scrubbed = JSON.parse(mirrorLine(image) ?? "null") as { content: Record<string, unknown>[] };
  assert.equal(scrubbed.content[0]?.["omitted"], "not-synced");
});

const OTHER = "别的会话里的秘密-c41e";

function readTaskResult(toolName: string): Record<string, unknown> {
  return {
    id: "t9",
    role: "tool",
    toolCallId: "call-9",
    toolName,
    input: { task: `${OTHER} 的标题` },
    content: [{ type: "text", text: `# ${OTHER}\n全文……` }],
    details: { readTask: { id: "s-other", title: OTHER, workspaceId: "w-private" } },
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 4000,
    status: "complete",
    isError: false,
  };
}

test("读别的会话的工具结果（read_task / read_others）：留在原位，内容、入参、details 都拿掉，带 other-session 标记", () => {
  for (const name of ["read_task", "read_others"]) {
    const text = mirrorLine(JSON.stringify(readTaskResult(name))) ?? "";
    assert.ok(!text.includes(OTHER), name);
    assert.deepEqual(JSON.parse(text), {
      id: "t9",
      role: "tool",
      toolCallId: "call-9",
      toolName: name,
      timestamp: 4000,
      status: "complete",
      isError: false,
      input: {},
      content: [],
      omitted: "other-session",
    });
  }
  // 失败的 read_task（报错文本里也可能带候选标题）同样拿掉
  const failed = mirrorLine(JSON.stringify({ ...readTaskResult("read_task"), status: "error", isError: true })) ?? "";
  assert.ok(!failed.includes(OTHER));
  assert.equal((JSON.parse(failed) as { isError: unknown }).isError, true);
});

test("发起调用的助手记录：read_task / read_others 的调用块入参换成 {}；别的调用与文字原样", () => {
  const line = JSON.stringify({
    id: "a9",
    role: "assistant",
    content: [
      { type: "text", text: "我去读一下" },
      { type: "toolCall", toolCallId: "call-9", toolName: "read_task", input: { task: OTHER } },
      { type: "toolCall", toolCallId: "call-10", toolName: "read_others", input: { who: OTHER } },
      { type: "toolCall", toolCallId: "call-11", toolName: "read", input: { path: "/repo/a.ts" } },
    ],
    model: { provider: "p", id: "m" },
    timestamp: 3999,
    status: "complete",
  });
  const text = mirrorLine(line) ?? "";
  assert.ok(!text.includes(OTHER));
  const out = JSON.parse(text) as { content: Record<string, unknown>[] };
  assert.deepEqual(out.content[0], { type: "text", text: "我去读一下" });
  assert.deepEqual(out.content[1], { type: "toolCall", toolCallId: "call-9", toolName: "read_task", input: {}, omitted: "other-session" });
  assert.deepEqual(out.content[2], { type: "toolCall", toolCallId: "call-10", toolName: "read_others", input: {}, omitted: "other-session" });
  assert.deepEqual(out.content[3], { type: "toolCall", toolCallId: "call-11", toolName: "read", input: { path: "/repo/a.ts" } });
});

test("没有读别的会话的行一个字节不变；只是正文里提到 read_task 这个词也不动", () => {
  const line = JSON.stringify({ id: "u5", role: "user", content: [{ type: "text", text: "用 read_task 看看那条" }], timestamp: 1 });
  assert.equal(mirrorLine(line), `${line}\n`);
  assert.equal(readsOtherSession(line), false);
  const tool = JSON.stringify({ id: "t5", role: "tool", toolCallId: "c", toolName: "read", input: { path: "read_task.md" }, content: [], timestamp: 1, status: "complete", isError: false });
  assert.equal(mirrorLine(tool), `${tool}\n`);
  assert.equal(readsOtherSession(tool), false);
});

test("readsOtherSession：认结果行与调用块（升级后的清扫用它找受影响的副本）", () => {
  assert.equal(readsOtherSession(JSON.stringify(readTaskResult("read_task"))), true);
  assert.equal(readsOtherSession(JSON.stringify(readTaskResult("read_others"))), true);
  assert.equal(
    readsOtherSession(JSON.stringify({ id: "a", role: "assistant", content: [{ type: "toolCall", toolCallId: "c", toolName: "read_task", input: {} }], timestamp: 1 })),
    true,
  );
  assert.equal(readsOtherSession('{"role":"tool","toolName":"read_task"'), false);
});

test("交给互联电脑的工具（handoff_to_cloud / check_handoff / stop_handoff）：结果里引着互联电脑会话的话，拿掉；调用块里交出去的简报照传", () => {
  const WORKER = "云电脑那条会话最后说的话";
  for (const name of ["handoff_to_cloud", "check_handoff", "stop_handoff"]) {
    const result = { ...readTaskResult(name), content: [{ type: "text", text: `--- BEGIN worker message ---\n${WORKER}` }], details: { handoff: { title: WORKER } } };
    const text = mirrorLine(JSON.stringify(result)) ?? "";
    assert.ok(!text.includes(WORKER), name);
    assert.equal((JSON.parse(text) as { omitted: unknown }).omitted, "other-session");
    assert.equal(readsOtherSession(JSON.stringify(result)), true);
  }
  const call = JSON.stringify({
    id: "a10",
    role: "assistant",
    content: [{ type: "toolCall", toolCallId: "call-12", toolName: "handoff_to_cloud", input: { workspace: "论文", title: "跑消融", brief: "跑三组消融实验" } }],
    timestamp: 5000,
    status: "complete",
  });
  assert.equal(mirrorLine(call), `${call}\n`);
});

test("聊天：读附上的文件的结果不传（文件内容不离开这台电脑），入参照传；读自己文件夹里的、写的、浏览器的照传", () => {
  const folder = "/data/workbenches/chat-1";
  const tool = (toolName: string, input: Record<string, unknown>, text: string) =>
    JSON.stringify({ id: "t1", role: "tool", toolCallId: "c1", toolName, input, content: [{ type: "text", text }], details: { pages: 3 }, timestamp: 3000, status: "complete", isError: false });
  for (const [name, input] of [
    ["read_pdf", { path: "/data/sessions/chat-1.attachments/u1/paper.pdf" }],
    ["read_docx", { path: "/Users/me/Documents/contract.docx" }],
    ["read_office", { path: "../sessions/chat-1.attachments/u1/sheet.xlsx" }],
    ["read", { path: "/Users/me/papers/notes.md" }],
    ["grep", { pattern: "x", path: "/Users/me/papers" }],
    ["cite_pdf", { path: "/Users/me/papers/a.pdf", quotes: [] }],
  ] as const) {
    const out = JSON.parse(mirrorLine(tool(name, input, "SECRET BODY"), { folder }) ?? "null") as Record<string, unknown>;
    assert.deepEqual(out["content"], [], name);
    assert.equal(out["omitted"], "attached-file", name);
    assert.equal(out["details"], undefined, name);
    assert.deepEqual(out["input"], input, name);
  }
  for (const [name, input] of [
    ["read", { path: `${folder}/summary.md` }],
    ["read", { path: "summary.md" }],
    ["ls", {}],
    ["write", { path: "/Users/me/x.md", content: "x" }],
    ["browser_extract", {}],
  ] as const) {
    const out = JSON.parse(mirrorLine(tool(name, input, "BODY"), { folder }) ?? "null") as Record<string, unknown>;
    assert.equal(out["omitted"], undefined, name);
  }
  const unknownFolder = JSON.parse(mirrorLine(tool("read", { path: "summary.md" }, "BODY"), { folder: null }) ?? "null") as Record<string, unknown>;
  assert.equal(unknownFolder["omitted"], "attached-file");
});

test("对照：智能体会话读文件的结果照传", () => {
  const line = JSON.stringify({ id: "t1", role: "tool", toolCallId: "c1", toolName: "read_pdf", input: { path: "/Users/me/p.pdf" }, content: [{ type: "text", text: "BODY" }], timestamp: 3000, status: "complete", isError: false });
  assert.equal(mirrorLine(line), `${line}\n`);
});

describe("聊天的脱敏与路径闸同一套读法", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mirror-chat-")));
  const home = join(base, "home");
  const folder = join(home, "workbenches", "c1");
  const attached = join(home, "papers");
  mkdirSync(folder, { recursive: true });
  mkdirSync(attached, { recursive: true });
  writeFileSync(join(attached, "secret.pdf"), "x");
  writeFileSync(join(folder, "notes.md"), "x");
  if (NO_SYMLINKS === false) symlinkSync(join(attached, "secret.pdf"), join(folder, "link.pdf"));
  // 读法里的 ~ 是 os.homedir()：POSIX 上读 HOME，Windows 上读 USERPROFILE，两个都换
  const saved = { HOME: process.env["HOME"], USERPROFILE: process.env["USERPROFILE"] };
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  const MARK = "MARKER-CONTENT";
  const tool = (toolName: string, input: Record<string, unknown>, details?: Record<string, unknown>) =>
    JSON.stringify({ id: "t1", role: "tool", toolCallId: "c1", toolName, input, content: [{ type: "text", text: MARK }], ...(details === undefined ? {} : { details }), timestamp: 3000, status: "complete", isError: false });
  const redacted = (line: string): boolean => {
    const out = mirrorLine(line, { folder }) ?? "";
    assert.ok(out !== "", "整行不该被丢");
    return !out.includes(MARK);
  };

  test("附上的文件换着写法读：绝对路径、~、@ 前缀、file:// 网址以及 ~\\、file:/、FILE:/// 都不传", () => {
    const outside = join(attached, "secret.pdf");
    for (const path of [
      outside,
      "~/papers/secret.pdf",
      `@${outside}`,
      pathToFileURL(outside).href,
      "~\\papers",
      `file:${outside}`,
      `FILE://${outside}`,
      "../../papers/secret.pdf",
    ]) {
      assert.equal(redacted(tool("read", { path })), true, path);
    }
  });

  test("聊天文件夹里软链到附上文件的那一个也不传", { skip: NO_SYMLINKS }, () => {
    assert.equal(redacted(tool("read", { path: "link.pdf" })), true);
  });

  test("对照：聊天自己文件夹里的，换哪种写法都照传", () => {
    const inside = join(folder, "notes.md");
    for (const path of ["notes.md", inside, "~/workbenches/c1/notes.md", `@${inside}`, pathToFileURL(inside).href, `file:${inside}`, "./sub/../notes.md"]) {
      assert.equal(redacted(tool("read", { path })), false, path);
    }
    assert.equal(redacted(tool("ls", {})), false, "ls 缺省读自己的文件夹");
  });

  test("策略表里有读面的工具都在：show_image、slides_read、doc_insert_image、slides_insert_image、export_docx、doc_export、copy_file", () => {
    const outside = join(attached, "secret.pdf");
    for (const [name, input] of [
      ["show_image", { paths: [join(folder, "notes.md"), outside] }],
      ["slides_read", { path: "~/papers/deck.slides.json" }],
      ["doc_insert_image", { path: "doc.md", image_path: outside }],
      ["slides_insert_image", { path: "deck.slides.json", image_path: `@${outside}` }],
      ["export_docx", { source: outside, out: "out.docx" }],
      ["doc_export", { path: outside }],
      ["copy_file", { from: pathToFileURL(outside).href, to: "copy.pdf" }],
    ] as const) {
      assert.equal(redacted(tool(name, input)), true, name);
    }
    assert.equal(redacted(tool("show_image", { paths: ["notes.md"] })), false, "对照：自己文件夹里的图照传");
    assert.equal(redacted(tool("slides_insert_image", { path: "deck.slides.json", image_path: "attached:1" })), false, "对照：attached:N 不是盘上的路径");
  });

  test("读面缺了路径（记录残缺、入参被截断）：判不了读的是哪个文件，就当读了外面的，不传", () => {
    for (const [name, input] of [
      ["read", {}],
      ["read_pdf", { pages: "1-3" }],
      ["show_image", {}],
      ["export_docx", { out: "out.docx" }],
      ["doc_export", {}],
    ] as const) {
      assert.equal(redacted(tool(name, input)), true, name);
    }
  });

  test("浏览器：当前页是聊天文件夹外的本地网页时，提取、观察、截图、控制台、网络的结果都不传；网页与自己文件夹里的页照传", () => {
    const page = (url: string) => ({ browser: { tabId: "t", url, title: "p" } });
    const local = pathToFileURL(join(attached, "report.html")).href;
    for (const name of ["browser_extract", "browser_observe", "browser_screenshot", "browser_console_messages", "browser_network_requests", "browser_scroll", "browser_click"]) {
      assert.equal(redacted(tool(name, {}, page(local))), true, name);
      assert.equal(redacted(tool(name, {}, page("https://example.com/a"))), false, `${name} 对照：网页`);
      assert.equal(redacted(tool(name, {}, page(pathToFileURL(join(folder, "notes.md")).href))), false, `${name} 对照：自己文件夹里的页`);
    }
    assert.equal(redacted(tool("browser_navigate", { url: "~/papers/report.html" }, page(local))), true, "navigate 的入参本身就是本地页");
    assert.equal(redacted(tool("browser_navigate", { url: "https://example.com" }, page("https://example.com/"))), false);
  });
});
