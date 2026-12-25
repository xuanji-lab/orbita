/**
 * 合成数据里两类要走真实转换管线的会话：互联电脑上 Claude Code 写的 jsonl 行（交给 recordsFromClaudeCodeLines），
 * 和本地会话日志行（交给 mirrorLine → recordFromMirrorLine，图片在上传时被拿掉）。
 *
 * Claude Code 的行形状照 claude-code.ts / claude-legacy.ts 认的那几种：用户粘贴的图是用户行 message.content 里的
 * `{type:"image",source:{type:"base64",media_type,data}}`，后面跟一条 isMeta 的尺寸说明；Read 读图时结果行的
 * tool_result.content 是同样的图块数组，toolUseResult 里再带一份 base64（所以这种行比图本身大一倍多）。
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteRecord } from "../../shared/remote-sessions.ts";
import { mirrorLine } from "./mirror-transform.ts";
import { recordFromMirrorLine } from "./mirror-read.ts";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export type Rgb = readonly [number, number, number];

export function encodePng(width: number, height: number, pixel: (x: number, y: number) => Rgb): Buffer {
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const base = y * (1 + width * 3);
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), base + 1 + x * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 确定的伪随机：同一个种子每次画出同一张图 */
function noise(seed: number): (x: number, y: number) => number {
  return (x, y) => {
    let h = (x * 374761393 + y * 668265263 + seed * 2246822519) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    return ((h ^ (h >>> 16)) & 0xff) / 255;
  };
}

const clamp = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));

/** 一张界面截图的样子：大块平色、几条字行样的细条、一块带噪点的预览区 */
function screenshotPng(width: number, height: number, seed: number): Buffer {
  const n = noise(seed);
  return encodePng(width, height, (x, y) => {
    if (y < 44) return [32, 36, 44];
    if (x < 240) return y % 28 < 14 && x > 24 && x < 24 + ((y * 7 + seed) % 160) ? [150, 156, 168] : [44, 48, 58];
    const inPreview = x > 300 && x < width - 60 && y > 120 && y < height - 160;
    if (inPreview) {
      const v = n(x, y);
      return [clamp(90 + 120 * v + (x % 97)), clamp(60 + 100 * v), clamp(140 + 80 * v - (y % 61))];
    }
    return y % 22 < 9 && x > 300 && x < 300 + ((y * 13 + seed) % (width - 400)) ? [210, 214, 222] : [248, 249, 251];
  });
}

/** 8×8 格的样本图：每格一团颜色加噪点（压不小，接近真实样本图的体积） */
function sampleGridPng(size: number, seed: number, broken: ReadonlySet<number>): Buffer {
  const n = noise(seed);
  const cell = Math.floor(size / 8);
  return encodePng(size, size, (x, y) => {
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    const index = cy * 8 + cx;
    if (x % cell < 2 || y % cell < 2) return [255, 255, 255];
    const hue = (index * 47) % 255;
    const v = n(x, y);
    if (broken.has(index) && (x + y) % 6 < 3) return [clamp(230 * v + 25), clamp(20 * v), clamp(200 * v)];
    const dx = (x % cell) - cell / 2;
    const dy = (y % cell) - cell / 2;
    const blob = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) / (cell / 2));
    return [clamp(hue * blob + 60 * v), clamp((255 - hue) * blob + 50 * v), clamp(120 * blob + 90 * v)];
  });
}

function lossCurvePng(width: number, height: number, curves: readonly { color: Rgb; at: (t: number) => number }[]): Buffer {
  return encodePng(width, height, (x, y) => {
    const t = x / width;
    for (const curve of curves) {
      const cy = height * (0.1 + 0.8 * curve.at(t));
      if (Math.abs(y - cy) < 2.2) return curve.color;
    }
    if (x === 40 || y === height - 30) return [60, 60, 60];
    if (x % 80 === 0 || y % 60 === 0) return [232, 232, 236];
    return [255, 255, 255];
  });
}

function hexId(seed: string, length: number): string {
  return createHash("sha1").update(`orbita-remote-fixture-cc:${seed}`).digest("hex").slice(0, length);
}

function uuidOf(seed: string): string {
  const hex = hexId(seed, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

class ClaudeCodeWriter {
  readonly lines: string[] = [];
  private parent: string | null = null;
  private count = 0;
  private readonly sessionId: string;
  private readonly cwd: string;

  constructor(sessionId: string, cwd: string) {
    this.sessionId = sessionId;
    this.cwd = cwd;
  }

  private row(type: "user" | "assistant", at: number, body: Record<string, unknown>): string {
    this.count += 1;
    const uuid = uuidOf(`${this.sessionId}:${String(this.count)}`);
    this.lines.push(
      JSON.stringify({
        parentUuid: this.parent,
        isSidechain: false,
        userType: "external",
        cwd: this.cwd,
        sessionId: this.sessionId,
        version: "2.0.76",
        gitBranch: "main",
        type,
        ...body,
        uuid,
        timestamp: new Date(at).toISOString(),
      }),
    );
    this.parent = uuid;
    return uuid;
  }

  user(content: string | unknown[], at: number, extra: Record<string, unknown> = {}): void {
    this.row("user", at, { message: { role: "user", content }, ...extra });
  }

  /** 同一条消息的每个块各一行，共用 message.id */
  assistant(blocks: readonly Record<string, unknown>[], at: number, stop: "end_turn" | "tool_use"): void {
    const id = `msg_01${hexId(`${this.sessionId}:m${String(this.count)}`, 22)}`;
    blocks.forEach((block, index) => {
      this.row("assistant", at + index * 400, {
        message: {
          id,
          type: "message",
          role: "assistant",
          model: "claude-opus-4-5-20251101",
          content: [block],
          stop_reason: index === blocks.length - 1 ? stop : null,
          stop_sequence: null,
          usage: { input_tokens: 6, cache_creation_input_tokens: 812, cache_read_input_tokens: 41_230, output_tokens: 214, service_tier: "standard" },
        },
        requestId: `req_011${hexId(`${this.sessionId}:r${String(this.count)}`, 21)}`,
      });
    });
  }

  toolResult(toolUseId: string, content: string | unknown[], at: number, toolUseResult: Record<string, unknown>, isError = false): void {
    this.user([{ tool_use_id: toolUseId, type: "tool_result", content, is_error: isError }], at, { toolUseResult });
  }

  toolUseId(seed: string): string {
    return `toolu_01${hexId(`${this.sessionId}:${seed}`, 22)}`;
  }
}

const SWEEP_OUTPUT = (n: number): string =>
  Array.from({ length: 12 }, (_, i) => `step ${String((i + 1) * 500).padStart(5, " ")}  loss=${(1.92 - i * 0.05 - (n % 7) * 0.003).toFixed(4)}  fid=${(34.1 - i * 1.1 + (n % 11) * 0.07).toFixed(2)}`).join("\n");

/**
 * 一条很长的会话：每一轮一问、一段带 Bash 调用的回答、工具结果、一段结论；每 25 轮一段带表格与代码块的长结论。
 * 轮与轮的间隔按总长摊开，最后一轮落在 lastAt。
 */
export function longSweepLines(sessionId: string, cwd: string, turns: number, lastAt: number): string[] {
  const w = new ClaudeCodeWriter(sessionId, cwd);
  const step = 4 * 60_000;
  const samplers = ["ddim", "dpm++2m", "euler-a", "heun", "unipc"];
  for (let n = 0; n < turns; n++) {
    const at = lastAt - (turns - n) * step;
    const sampler = samplers[n % samplers.length] ?? "ddim";
    const steps = [10, 20, 30, 50, 100][Math.floor(n / samplers.length) % 5] ?? 20;
    const guidance = (1 + (n % 9) * 0.5).toFixed(1);
    const command = `python sample.py --sampler ${sampler} --steps ${steps} --cfg ${guidance} --n 2000 --seed ${n % 3}`;
    w.user(`第 ${n + 1} 组：sampler=${sampler}，steps=${steps}，cfg=${guidance}，跑 2000 张算 FID，和上一组比。`, at);
    const call = w.toolUseId(`c${n}`);
    w.assistant(
      [
        { type: "text", text: `跑第 ${n + 1} 组。` },
        { type: "tool_use", id: call, name: "Bash", input: { command, description: `Sample group ${n + 1}` } },
      ],
      at + 2_000,
      "tool_use",
    );
    const output = SWEEP_OUTPUT(n);
    w.toolResult(call, output, at + 50_000, { stdout: output, stderr: "", interrupted: false, isImage: false });
    const fid = (18 + ((n * 37) % 90) / 10).toFixed(1);
    const long = n % 25 === 24;
    const text = long
      ? [
          `前 ${n + 1} 组的小结：`,
          "",
          "| sampler | 最好的 steps | 最好的 cfg | FID |",
          "|---|---|---|---|",
          ...samplers.map((s, i) => `| ${s} | ${[20, 30, 50, 20, 30][i] ?? 20} | ${(2 + i * 0.5).toFixed(1)} | ${(17.2 + i * 0.6).toFixed(1)} |`),
          "",
          "```python",
          "best = df.sort_values('fid').groupby('sampler').head(1)",
          "best.to_csv('results/sweep_best.csv', index=False)",
          "```",
          "",
          `已写进 results/sweep_best.csv。下一组从第 ${n + 2} 组接着跑。`,
        ].join("\n")
      : `第 ${n + 1} 组 FID ${fid}，${n % 2 === 0 ? "比上一组好一点" : "比上一组差一点"}。`;
    w.assistant([{ type: "text", text }], at + 55_000, "end_turn");
  }
  return w.lines;
}

/** 互联电脑上的一条会话：用户粘贴两张截图，Claude Code 再用 Read 读两张图 */
export function pictureSessionLines(sessionId: string, cwd: string, lastAt: number): string[] {
  const w = new ClaudeCodeWriter(sessionId, cwd);
  const shot = screenshotPng(1440, 900, 3);
  const shot2 = screenshotPng(1280, 800, 8);
  const grid = sampleGridPng(768, 5, new Set([10, 27, 44]));
  const curve = lossCurvePng(800, 480, [
    { color: [37, 99, 235], at: (t) => 0.1 + 0.8 * Math.exp(-4 * t) },
    { color: [220, 38, 38], at: (t) => 0.15 + 0.6 * Math.exp(-3 * t) + (t > 0.6 ? (t - 0.6) * 1.2 : 0) },
  ]);
  const at0 = lastAt - 12 * 60_000;
  const image = (png: Buffer): Record<string, unknown> => ({ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } });

  w.user([image(shot), image(shot2), { type: "text", text: "[Image #1] [Image #2] 采样预览页这两张截图里，右边预览区的颜色看着不对，是不是 VAE 解码的问题？" }], at0);
  w.user([{ type: "text", text: "[Image: original 2880x1800, displayed at 1440x900. Multiply coordinates by 2.00 to map to original image.]" }], at0 + 10, { isMeta: true });
  w.assistant([{ type: "text", text: "两张截图里预览区都偏紫、有细的横纹，像是 VAE 解码前没有乘 scaling factor。先看一下这一批样本的网格图。" }], at0 + 6_000, "end_turn");

  const gridPath = `${cwd}/samples/batch_0412_grid.png`;
  const readGrid = w.toolUseId("grid");
  w.assistant([{ type: "tool_use", id: readGrid, name: "Read", input: { file_path: gridPath } }], at0 + 9_000, "tool_use");
  const gridData = grid.toString("base64");
  w.toolResult(readGrid, [{ type: "image", source: { type: "base64", data: gridData, media_type: "image/png" } }], at0 + 10_000, {
    type: "image",
    file: { base64: gridData, type: "image/png", originalSize: grid.length, dimensions: { originalWidth: 768, originalHeight: 768, displayWidth: 768, displayHeight: 768 } },
  });
  w.assistant([{ type: "text", text: "网格里第 11、28、45 格是紫色条纹，其余正常。这三格都来自同一个 checkpoint（step 40k），所以不是 VAE 的问题，是那个 checkpoint 坏了。" }], at0 + 30_000, "end_turn");

  w.user("把 step 40k 前后的 loss 曲线也看一下。", at0 + 5 * 60_000);
  const curvePath = `${cwd}/figs/loss_35k_45k.png`;
  const readCurve = w.toolUseId("curve");
  w.assistant(
    [
      { type: "text", text: "读一下曲线图。" },
      { type: "tool_use", id: readCurve, name: "Read", input: { file_path: curvePath } },
    ],
    at0 + 5 * 60_000 + 3_000,
    "tool_use",
  );
  const curveData = curve.toString("base64");
  w.toolResult(readCurve, [{ type: "image", source: { type: "base64", data: curveData, media_type: "image/png" } }], at0 + 5 * 60_000 + 4_000, {
    type: "image",
    file: { base64: curveData, type: "image/png", originalSize: curve.length, dimensions: { originalWidth: 800, originalHeight: 480, displayWidth: 800, displayHeight: 480 } },
  });
  w.assistant([{ type: "text", text: "红线（EMA 关掉的那一支）在 step 38k 之后开始往上走，蓝线一直在降。step 40k 的 checkpoint 正好在红线发散的那一段：换回 step 36k 的 checkpoint 再采一次就好。" }], lastAt, "end_turn");
  return w.lines;
}

/**
 * 队友本地会话的副本：本地日志里图都在（用户粘贴的、read 读到的），
 * 逐行过上传时的 mirrorLine 再按互联电脑读副本的口径解回来——图的数据在上传那一步就没了。
 */
export function picturesMirrorRecords(seed: string, repo: string, lastAt: number): RemoteRecord[] {
  const curveA = lossCurvePng(640, 400, [{ color: [37, 99, 235], at: (t) => 0.1 + 0.8 * Math.exp(-5 * t) }]);
  const curveB = lossCurvePng(640, 400, [{ color: [22, 163, 74], at: (t) => 0.1 + 0.7 * Math.exp(-2 * t) }]);
  const curveC = lossCurvePng(640, 400, [{ color: [220, 38, 38], at: (t) => 0.3 + 0.5 * Math.exp(-3 * t) + (t > 0.5 ? (t - 0.5) * 1.4 : 0) }]);
  const img = (png: Buffer): { type: "image"; data: string; mimeType: string } => ({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
  const at = lastAt - 6 * 60_000;
  const model = { provider: "anthropic", id: "claude-opus-4-5" };
  const plot = `${repo}/figs/lr_compare.png`;
  const local: TranscriptItem[] = [
    {
      id: `${seed}-u0`,
      role: "user",
      content: [{ type: "text", text: "这三张 loss 曲线截图，哪一条在发散？分别是 lr 1e-4、3e-4、1e-3。" }, img(curveA), img(curveB), img(curveC)],
      timestamp: at,
    },
    { id: `${seed}-a0`, role: "assistant", content: [{ type: "text", text: "第三张（lr 1e-3）在一半训练之后开始往上走，是在发散；前两张都在降，1e-4 降得最快。我把三条画到一张图上对比。" }], model, timestamp: at + 8_000, status: "complete", stopReason: "stop" },
    {
      id: `${seed}-a1`,
      role: "assistant",
      content: [{ type: "toolCall", toolCallId: `${seed}-k1`, toolName: "read", input: { path: plot } }],
      model,
      timestamp: at + 60_000,
      status: "complete",
      stopReason: "toolUse",
    },
    { id: `${seed}-t1`, role: "tool", toolCallId: `${seed}-k1`, toolName: "read", input: { path: plot }, content: [img(curveA)], timestamp: at + 62_000, status: "complete", isError: false },
    { id: `${seed}-a2`, role: "assistant", content: [{ type: "text", text: "合在一张图上看得更清楚：1e-3 那条在 step 6k 之后掉头。建议正式实验用 1e-4，最多 3e-4。" }], model, timestamp: lastAt, status: "complete", stopReason: "stop" },
  ];
  const out: RemoteRecord[] = [];
  for (const record of local) {
    const uploaded = mirrorLine(JSON.stringify(record));
    if (uploaded === null) continue;
    const back = recordFromMirrorLine(uploaded.trimEnd());
    if (back !== null) out.push(back);
  }
  return out;
}
