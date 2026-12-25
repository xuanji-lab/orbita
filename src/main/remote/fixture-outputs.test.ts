import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collapseTaskTags } from "../../shared/task-ref.ts";
import { REMOTE_OUTPUT_MAX_BYTES } from "../../shared/remote-outputs.ts";
import { RemoteChatFixture, remoteFixture } from "./fixture.ts";
import { fixturePdf, RemoteOutputsFixture } from "./fixture-outputs.ts";
import { downloadOutput } from "./outputs.ts";

// 单独一个文件（单独一个进程）：fixture.test.ts 里会改模块里的名单

const sessions = () => remoteFixture("full", Date.now()).workspaces.flatMap((w) => w.sessions);
const refOf = (s: ReturnType<typeof sessions>[number]) => ({ host: s.host, dir: s.dir, sessionId: s.id, ...(s.origin === undefined ? {} : { mirror: { linkId: s.origin.linkId } }) });

test("fixture 的产出：Sam 的副本有一份小文档、一份 PDF（子会话做的）、一份能取的大文件、一份超过上限的；在互联电脑上跑的有它写过的；别的会话为空", async () => {
  const source = new RemoteOutputsFixture("full");
  const dpm = sessions().find((s) => s.title.startsWith("把采样器换成 DPM-Solver++"));
  assert.ok(dpm !== undefined);
  const listed = await source.list(refOf(dpm));
  assert.ok(listed.ok);
  assert.deepEqual(
    listed.outputs.map((o) => [o.name, o.kind, o.by, o.downloadable]),
    [
      ["dpm_vs_ddim.md", "doc", null, true],
      ["dpm_vs_ddim_report.pdf", "pdf", "导出对比报告", true],
      ["samples_dpm20.npz", "file", null, true],
      ["sampling.mp4", "video", null, false],
    ],
  );
  assert.ok((listed.outputs.at(-1)?.size ?? 0) > REMOTE_OUTPUT_MAX_BYTES);
  const plot = sessions().find((s) => s.title === "Plot memorization ratio vs dataset size");
  assert.ok(plot !== undefined && plot.origin === undefined);
  const cc = await source.list(refOf(plot));
  assert.deepEqual(cc.ok ? cc.outputs.map((o) => o.name) : [], ["memorization_ratio.png", "plot_memorization.py"]);
  const other = sessions().find((s) => s.title === "Fix OOM in eval loop on 4090");
  assert.ok(other !== undefined);
  const none = await source.list(refOf(other));
  assert.deepEqual(none.ok ? none.outputs : null, []);
  const missing = await source.list({ ...refOf(dpm), sessionId: "99999999-9999-4999-8999-999999999999" });
  assert.equal(missing.ok ? "ok" : missing.failure, "missing");
});

test("fixture 的 PDF 是合法的：xref 里的偏移都指着对象开头", () => {
  const pdf = fixturePdf(["a (b) c"]).toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4\n"));
  const xrefAt = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
  assert.equal(pdf.slice(xrefAt, xrefAt + 4), "xref");
  const offsets = [...pdf.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  assert.equal(offsets.length, 5);
  offsets.forEach((offset, index) => assert.ok(pdf.slice(offset).startsWith(`${String(index + 1)} 0 obj`)));
});

test("经 downloadOutput 取 fixture 的 PDF：与内容逐字节一样，超过上限的那份取不了", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-fixture-outputs-"));
  try {
    const source = new RemoteOutputsFixture("full");
    const dpm = sessions().find((s) => s.title.startsWith("把采样器换成 DPM-Solver++"));
    assert.ok(dpm !== undefined);
    const listed = await source.list(refOf(dpm));
    const pdf = listed.ok ? listed.outputs.find((o) => o.kind === "pdf") : undefined;
    const video = listed.ok ? listed.outputs.find((o) => o.kind === "video") : undefined;
    assert.ok(pdf !== undefined && video !== undefined);
    const done = await downloadOutput(
      { source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal },
      { ref: refOf(dpm), outputId: pdf.id, downloadId: "11111111-1111-4111-8111-111111111111" },
    );
    assert.equal(done.state, "done");
    assert.ok((await readFile(join(dir, pdf.name), "latin1")).startsWith("%PDF-1.4"));
    const refused = await downloadOutput(
      { source, chooseTarget: async (name) => join(dir, name), onProgress: () => undefined, signal: new AbortController().signal },
      { ref: refOf(dpm), outputId: video.id, downloadId: "22222222-2222-4222-8222-222222222222" },
    );
    assert.equal(refused.state === "failed" ? refused.failure : refused.state, "too-large");
    assert.deepEqual(await readdir(dir), [pdf.name]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fixture 的副本里一条带三种引用的话：开给同伴的那条在同一份关联里有副本，另两条没有", () => {
  const all = sessions();
  const dpm = all.find((s) => s.title.startsWith("把采样器换成 DPM-Solver++"));
  assert.ok(dpm !== undefined);
  const read = new RemoteChatFixture("full").read({ host: dpm.host, dir: dpm.dir, sessionId: dpm.id }, undefined);
  assert.ok(read.ok);
  const message = read.records
    .flatMap((r) => (r.role === "user" ? r.content : []))
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .find((text) => text.includes("share="));
  assert.ok(message !== undefined);
  const tasks = collapseTaskTags(message).tasks;
  assert.deepEqual(tasks.map((task) => task.share), ["open", "name", "elsewhere"]);
  const opened = all.find((s) => s.id === tasks[0]?.id);
  assert.equal(opened?.origin?.linkId, dpm.origin?.linkId);
  assert.equal(all.some((s) => s.id === tasks[1]?.id || s.id === tasks[2]?.id), false);
});
