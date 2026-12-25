/**
 * fixture 的产出文件（ORBITA_REMOTE_FIXTURE 开着时 remote:outputs / remote:output-download 走这里，绝不连真的互联电脑）。
 *
 * - Sam 的副本「把采样器换成 DPM-Solver++…」：一份小文档、一份 PDF（子会话导出的）、一份 12 MB 的数据（每块慢一点，
 *   看得见进度、来得及取消）、一份超过上限的录屏（只列名字与大小）；
 * - 我的副本「第 3 节引理的 LaTeX 排版」：一份 .tex；
 * - Sam 在互联电脑上跑的「Plot memorization ratio vs dataset size」：记录里写过的两份文件（钟是互联电脑的）。
 * 其余会话没有产出（清单为空）。内容按 id 现算、确定，同一份每次取到的字节一样。
 */
import { createHash } from "node:crypto";
import { REMOTE_OUTPUT_MAX_BYTES, remoteOutputKindOf, type RemoteOutput, type RemoteOutputsResult } from "../../shared/remote-outputs.ts";
import type { RemoteSessionRef } from "../../shared/remote-sessions.ts";
import { fixtureHostOffline, remoteFixture, type RemoteFixtureScene } from "./fixture.ts";
import { OutputReadError, type OutputChunk, type RemoteOutputsSource } from "./outputs.ts";

const MIN = 60_000;
const MIB = 1024 * 1024;

interface FixtureFile {
  name: string;
  /** 超过上限的只给大小（内容取不了，不必造） */
  size: number;
  ago: number;
  by: string | null;
  content: (() => Buffer) | null;
  /** 每取一块等这么久（毫秒）：只给大文件，看进度与取消 */
  slow?: number;
}

/** 一份最小但合法的 PDF：一页、一行字 */
export function fixturePdf(lines: readonly string[]): Buffer {
  const text = lines.map((line, index) => `BT /F1 14 Tf 72 ${String(720 - index * 22)} Td (${line.replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${String(Buffer.byteLength(text, "latin1"))} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

function patterned(size: number, seed: string): Buffer {
  const block = createHash("sha256").update(seed).digest();
  const out = Buffer.alloc(size);
  for (let at = 0; at < size; at += block.length) block.copy(out, at, 0, Math.min(block.length, size - at));
  return out;
}

const DPM_TABLE = [
  "# DPM-Solver++ 与 DDIM 的对比",
  "",
  "| 采样器 | 步数 | FID（1 万张） | 每张耗时 |",
  "| --- | --- | --- | --- |",
  "| DDIM | 50 | 21.7 | 0.42 s |",
  "| DPM-Solver++ | 20 | 19.8 | 0.17 s |",
  "| DPM-Solver++ | 50 | 19.1 | 0.41 s |",
  "",
  "20 步比 DDIM 50 步快 2.4 倍，FID 还低 1.9。",
  "",
].join("\n");

const FILES_BY_TITLE: ReadonlyMap<string, readonly FixtureFile[]> = new Map([
  [
    "把采样器换成 DPM-Solver++，对比 20 步与 50 步",
    [
      { name: "dpm_vs_ddim.md", size: Buffer.byteLength(DPM_TABLE), ago: 19 * MIN, by: null, content: () => Buffer.from(DPM_TABLE) },
      {
        name: "dpm_vs_ddim_report.pdf",
        size: -1,
        ago: 15 * MIN,
        by: "导出对比报告",
        content: () => fixturePdf(["DPM-Solver++ vs DDIM", "DDIM 50 steps: FID 21.7", "DPM-Solver++ 20 steps: FID 19.8", "DPM-Solver++ 50 steps: FID 19.1"]),
      },
      { name: "samples_dpm20.npz", size: 12 * MIB, ago: 18 * MIN, by: null, content: () => patterned(12 * MIB, "samples_dpm20"), slow: 700 },
      { name: "sampling.mp4", size: 46 * MIB + 312_448, ago: 18 * MIN, by: null, content: null },
    ],
  ],
  [
    "第 3 节引理的 LaTeX 排版",
    [{ name: "lemma3.tex", size: -1, ago: 3 * 60 * MIN, by: null, content: () => Buffer.from("\\begin{lemma}\\label{lem:3}\n  $\\|x_t - \\hat x_t\\| \\le C\\,h^{k}$.\n\\end{lemma}\n") }],
  ],
  [
    "Plot memorization ratio vs dataset size",
    [
      { name: "memorization_ratio.png", size: -1, ago: 4 * 60 * MIN, by: null, content: () => patterned(180_000, "memorization_ratio.png") },
      { name: "plot_memorization.py", size: -1, ago: 4 * 60 * MIN + 2 * MIN, by: null, content: () => Buffer.from("import matplotlib.pyplot as plt\n\nplt.plot(sizes, ratios)\nplt.savefig('figs/memorization_ratio.png')\n") },
    ],
  ],
]);

function fileId(sessionId: string, name: string): string {
  return createHash("sha256").update(`${sessionId}\u0000${name}`).digest("hex").slice(0, 16);
}

export class RemoteOutputsFixture implements RemoteOutputsSource {
  private readonly scene: RemoteFixtureScene;
  private readonly startedAt: number;
  private readonly contents = new Map<string, { data: Buffer; sha256: string }>();

  constructor(scene: RemoteFixtureScene, now: number = Date.now()) {
    this.scene = scene;
    this.startedAt = now;
  }

  private filesOf(ref: RemoteSessionRef): { offline: boolean; files: { id: string; file: FixtureFile }[] } | null {
    const workspace = remoteFixture(this.scene, Date.now()).workspaces.find((w) => w.host === ref.host && w.dir === ref.dir);
    const session = workspace?.sessions.find((s) => s.id === ref.sessionId && s.origin?.linkId === ref.mirror?.linkId);
    if (session === undefined) return null;
    const files = (FILES_BY_TITLE.get(session.title) ?? []).map((file) => ({ id: fileId(session.id, file.name), file }));
    return { offline: fixtureHostOffline(this.scene, ref.host, Date.now()), files };
  }

  private content(id: string, file: FixtureFile): { data: Buffer; sha256: string } | null {
    if (file.content === null) return null;
    const cached = this.contents.get(id);
    if (cached !== undefined) return cached;
    const data = file.content();
    const made = { data, sha256: createHash("sha256").update(data).digest("hex") };
    this.contents.set(id, made);
    return made;
  }

  private sizeOf(id: string, file: FixtureFile): number {
    return file.size >= 0 ? file.size : (this.content(id, file)?.data.length ?? 0);
  }

  list(ref: RemoteSessionRef): Promise<RemoteOutputsResult> {
    const found = this.filesOf(ref);
    if (found === null) return Promise.resolve({ ok: false, failure: "missing", detail: "this session is not in the latest listing" });
    if (found.offline) return Promise.resolve({ ok: false, failure: "offline", detail: `ssh: connect to host ${ref.host} port 22: Operation timed out` });
    const outputs: RemoteOutput[] = found.files.map(({ id, file }) => {
      const size = this.sizeOf(id, file);
      return {
        id,
        name: file.name,
        kind: remoteOutputKindOf(file.name),
        size,
        changedAt: this.startedAt - file.ago,
        by: file.by,
        downloadable: file.content !== null && size <= REMOTE_OUTPUT_MAX_BYTES,
      };
    });
    return Promise.resolve({ ok: true, outputs, fixture: true });
  }

  async read(ref: RemoteSessionRef, outputId: string, offset: number, length: number): Promise<OutputChunk> {
    const found = this.filesOf(ref);
    if (found === null) throw new OutputReadError("missing", "this session is not in the latest listing");
    if (found.offline) throw new OutputReadError("offline", `ssh: connect to host ${ref.host} port 22: Operation timed out`);
    const entry = found.files.find((candidate) => candidate.id === outputId);
    if (entry === undefined) throw new OutputReadError("missing", "no such output");
    const content = this.content(entry.id, entry.file);
    if (content === null) throw new OutputReadError("too-large", `${String(entry.file.size)} bytes`);
    if (entry.file.slow !== undefined) await new Promise((resolve) => setTimeout(resolve, entry.file.slow));
    // 副本的带整份 sha256；在互联电脑上跑的不带（真的助手对它只给大小与修改时刻）
    const mirror = ref.mirror !== undefined;
    return {
      data: content.data.subarray(offset, offset + length),
      size: content.data.length,
      sha256: mirror ? content.sha256 : null,
      mtime: this.startedAt - entry.file.ago,
    };
  }
}
