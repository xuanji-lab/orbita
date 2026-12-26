/**
 * fixture 的共享工作区文件树（ORBITA_REMOTE_FIXTURE 开着时 remote:tree-list / remote:file-preview / remote:tree-download 走这里，
 * 绝不连真的互联电脑）。规矩照真的助手：根只认快照里的主文件夹与附加文件夹，排序点开头的在后、文件夹在前、名字不分大小写。
 *
 * 生成模型（gpubox）那棵：几层套着的文件夹、Markdown、文本、一张图、一份 PDF、一份表格、一个 500 项的文件夹、一个读不了的文件夹、
 * 一条指到根外的软链、一个套接字、一份超过预览上限的数据（下载时每块慢一点，看得见进度）、一份列出之后就被删掉的日志；
 * 附加的 cifar10 里几份数据；挪走了的 checkpoints-2025 列不出来。labbox 上的助手是老的：不认识文件树的命令。
 * 别的工作区一份小树。内容按名字现算、确定。
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import ExcelJS from "exceljs";
import type { RemoteTreeEntry, RemoteTreeListArgs, RemoteTreeListResult, RemoteTreePlace } from "../../shared/remote-files.ts";
import { fixtureHostOffline, remoteFixture, type RemoteFixtureScene } from "./fixture.ts";
import { fixturePdf } from "./fixture-outputs.ts";
import { placeAllowed, FileReadError, type FileChunk, type RemoteTreeSource } from "./tree.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;

type Content = () => Promise<Buffer> | Buffer;

interface FixtureNode {
  kind: "file" | "directory" | "symlink" | "other";
  ago: number;
  /** 文件：大小（content 缺席时只按大小造字节） */
  size?: number;
  content?: Content;
  children?: Map<string, FixtureNode>;
  /** 读不了的文件夹 */
  locked?: true;
  /** 每取一块等这么久（毫秒） */
  slow?: number;
  /** 列出之后第一次打开就不在了 */
  vanishing?: true;
}

const file = (ago: number, content: Content, extra: Partial<FixtureNode> = {}): FixtureNode => ({ kind: "file", ago, content, ...extra });
const sized = (ago: number, size: number, extra: Partial<FixtureNode> = {}): FixtureNode => ({ kind: "file", ago, size, ...extra });
const dir = (ago: number, entries: Record<string, FixtureNode>, extra: Partial<FixtureNode> = {}): FixtureNode => ({
  kind: "directory",
  ago,
  children: new Map(Object.entries(entries)),
  ...extra,
});

function patterned(size: number, seed: string, offset = 0, length = size): Buffer {
  const block = createHash("sha256").update(seed).digest();
  const out = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
  for (let i = 0; i < out.length; i += 1) out[i] = block[(offset + i) % block.length] ?? 0;
  return out;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/** 一张 480×300 的折线图：浅底、坐标轴、一条下降的线 */
export function fixturePlotPng(): Buffer {
  const width = 480;
  const height = 300;
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  const curve = (x: number): number => 40 + (height - 90) * (1 - Math.exp(-x / 110));
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    pixels[row] = 0;
    for (let x = 0; x < width; x += 1) {
      let rgb: [number, number, number] = [250, 250, 247];
      if ((x - 40) % 80 === 0 || (y - 30) % 60 === 0) rgb = [232, 232, 228];
      if (x === 40 || y === height - 40) rgb = [90, 90, 90];
      if (x > 40 && Math.abs(y - curve(x - 40)) < 2.2) rgb = [37, 99, 235];
      const at = row + 1 + x * 3;
      pixels[at] = rgb[0];
      pixels[at + 1] = rgb[1];
      pixels[at + 2] = rgb[2];
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0))]);
}

let workbook: Promise<Buffer> | null = null;

/** 一张小表：n、记忆化比例、FID */
export function fixtureWorkbook(): Promise<Buffer> {
  workbook ??= (async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet("mem_ratio");
    sheet.addRow(["n", "seed", "mem ratio", "FID"]);
    const rows: [number, number, number, number][] = [
      [500, 0, 0.64, 32.1],
      [500, 1, 0.61, 31.5],
      [5000, 0, 0.32, 12.6],
      [5000, 1, 0.3, 12.2],
      [50000, 0, 0.02, 4.2],
      [50000, 1, 0.02, 4.0],
    ];
    for (const row of rows) sheet.addRow(row);
    sheet.getRow(1).font = { bold: true };
    const raw = await book.xlsx.writeBuffer();
    return Buffer.from(raw);
  })();
  return workbook;
}

const README = [
  "# generative-models",
  "",
  "扩散模型泛化实验的共享目录。",
  "",
  "- `notes/`：讨论记录",
  "- `figures/`：图",
  "- `results/`：每次跑的结果，`runs/` 里一项一次",
  "",
  "训练：`python train.py --arch dit-s --n 5000 --seed 0`",
  "",
].join("\n");

const MEETING = ["# 12 月 23 日组会", "", "1. n=50k 时记忆化比例降到 0.02", "2. 下周补 DINOv2 最近邻", "", "> 结论先写进第 5 节。", ""].join("\n");

function runsFolder(): Record<string, FixtureNode> {
  const out: Record<string, FixtureNode> = {};
  for (let i = 0; i < 500; i += 1) {
    const name = `run_${String(i).padStart(3, "0")}.json`;
    out[name] = file(2 * DAY - i * MIN, () => Buffer.from(`${JSON.stringify({ run: i, n: [500, 5000, 50000][i % 3], seed: i % 5, memRatio: Number((0.6 / (1 + (i % 3) * 3)).toFixed(3)) }, null, 2)}\n`));
  }
  return out;
}

function generativeTree(): FixtureNode {
  return dir(0, {
    "README.md": file(3 * DAY, () => Buffer.from(README)),
    "train.py": file(5 * HOUR, () => Buffer.from("import argparse\n\nparser = argparse.ArgumentParser()\nparser.add_argument('--arch', default='dit-s')\nparser.add_argument('--n', type=int)\nparser.add_argument('--seed', type=int, default=0)\n")),
    notes: dir(2 * HOUR, {
      "ideas.txt": file(6 * HOUR, () => Buffer.from("1. 换 DINOv2 特征算最近邻\n2. n=2k 补一档\n3. 看 EMA 对记忆化的影响\n")),
      "2026-12": dir(2 * HOUR, {
        "meeting-1223.md": file(2 * HOUR, () => Buffer.from(MEETING)),
        drafts: dir(1 * DAY, {
          section5: dir(1 * DAY, {
            "outline.md": file(1 * DAY, () => Buffer.from("# 第 5 节\n\n- 实验设置\n- 记忆化比例随 n 的变化\n- 讨论\n")),
          }),
        }),
      }),
      "vanished.log": file(3 * MIN, () => Buffer.from("this file is removed right after it was listed\n"), { vanishing: true }),
    }),
    figures: dir(4 * HOUR, {
      "mem_ratio.png": file(4 * HOUR, fixturePlotPng),
      "report.pdf": file(4 * HOUR, () => fixturePdf(["Memorization ratio vs dataset size", "n=500: 0.62", "n=5k: 0.31", "n=50k: 0.02"])),
    }),
    results: dir(1 * HOUR, {
      runs: dir(2 * DAY, runsFolder()),
      "summary.xlsx": file(1 * HOUR, fixtureWorkbook),
      "samples_50k.npz": sized(1 * HOUR, 26 * MIB + 41_216, { slow: 450 }),
    }),
    private: dir(9 * DAY, {}, { locked: true }),
    "sam-home": { kind: "symlink", ago: 9 * DAY },
    "tensorboard.sock": { kind: "other", ago: 20 * MIN },
    ".cache": dir(12 * HOUR, { "torch_hub.lock": file(12 * HOUR, () => Buffer.from("")) }),
  });
}

function cifarTree(): FixtureNode {
  return dir(0, {
    "README.txt": file(3 * DAY, () => Buffer.from("CIFAR-10, python version. 50000 train, 10000 test.\n")),
    "labels.csv": file(3 * DAY, () => Buffer.from("index,label\n0,airplane\n1,automobile\n2,bird\n3,cat\n4,deer\n")),
    train: dir(3 * DAY, {
      "data_batch_1.bin": sized(3 * DAY, 30_730_000),
      "data_batch_2.bin": sized(3 * DAY, 30_730_000),
    }),
  });
}

function smallTree(): FixtureNode {
  return dir(0, {
    "README.md": file(1 * DAY, () => Buffer.from("# 共享目录\n")),
    src: dir(1 * DAY, { "main.py": file(1 * DAY, () => Buffer.from("print('hello')\n")) }),
  });
}

const OLD_TREE_HOST = "labbox";
/** labbox 上的会话在界面上开不了（那台还没起名字）：论文写作这个工作区也按老助手答，老助手的那一句才看得到 */
const OLD_TREE_DIR = "/home/shared/paper";

export class RemoteTreeFixture implements RemoteTreeSource {
  private readonly scene: RemoteFixtureScene;
  private readonly startedAt: number;
  private readonly trees = new Map<string, FixtureNode>();
  private readonly vanished = new Set<string>();

  constructor(scene: RemoteFixtureScene, now: number = Date.now()) {
    this.scene = scene;
    this.startedAt = now;
  }

  private treeFor(root: string): FixtureNode {
    const hit = this.trees.get(root);
    if (hit !== undefined) return hit;
    const made = root === "/home/shared/generative-models" ? generativeTree() : root === "/home/shared/datasets/cifar10" ? cifarTree() : smallTree();
    this.trees.set(root, made);
    return made;
  }

  private check(place: RemoteTreePlace): void {
    const snapshot = remoteFixture(this.scene, Date.now());
    if (fixtureHostOffline(this.scene, place.host, Date.now())) throw new FileReadError("offline", `ssh: connect to host ${place.host} port 22: Operation timed out`);
    if (place.host === OLD_TREE_HOST || place.dir === OLD_TREE_DIR) throw new FileReadError("unsupported", "unknown cmd: tree-list");
    const allowed = placeAllowed(snapshot, place);
    if ("failure" in allowed) throw new FileReadError(allowed.failure, allowed.detail);
    const workspace = snapshot.workspaces.find((w) => w.host === place.host && w.dir === place.dir);
    if (workspace?.attached?.find((entry) => entry.dir === place.root)?.problem !== undefined) throw new FileReadError("missing", "folder does not exist");
  }

  private node(place: RemoteTreePlace): FixtureNode {
    const rel = place.path === place.root ? [] : place.path.slice(place.root.length + 1).split("/");
    let at = this.treeFor(place.root);
    for (const part of rel) {
      if (at.kind === "symlink") throw new FileReadError("outside", "path leads outside the workspace folders");
      if (at.locked === true) throw new FileReadError("denied", "permission denied");
      const next = at.children?.get(part);
      if (next === undefined) throw new FileReadError("missing", "folder does not exist");
      at = next;
    }
    if (this.vanished.has(place.path)) throw new FileReadError("missing", "file is gone");
    if (at.kind === "symlink") throw new FileReadError("outside", "path leads outside the workspace folders");
    return at;
  }

  private async contentOf(node: FixtureNode, path: string, offset: number, length: number): Promise<{ data: Buffer; size: number }> {
    if (node.content !== undefined) {
      const whole = await node.content();
      return { data: whole.subarray(offset, offset + length), size: whole.length };
    }
    const size = node.size ?? 0;
    return { data: patterned(size, path, offset, length), size };
  }

  private async sizeOf(node: FixtureNode): Promise<number | undefined> {
    if (node.kind !== "file") return undefined;
    if (node.content !== undefined) return (await node.content()).length;
    return node.size ?? 0;
  }

  async list(args: RemoteTreeListArgs): Promise<RemoteTreeListResult> {
    await new Promise((resolve) => setTimeout(resolve, 250));
    let node: FixtureNode;
    try {
      this.check(args);
      node = this.node(args);
    } catch (error) {
      if (error instanceof FileReadError && error.failure !== "not-file" && error.failure !== "too-large" && error.failure !== "changed" && error.failure !== "write") {
        return { ok: false, failure: error.failure, detail: error.message };
      }
      return { ok: false, failure: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
    if (node.kind !== "directory") return { ok: false, failure: "not-directory", detail: "not a folder" };
    if (node.locked === true) return { ok: false, failure: "denied", detail: "permission denied" };
    const all = [...(node.children ?? new Map<string, FixtureNode>()).entries()].filter(([name]) => !this.vanished.has(`${args.path}/${name}`));
    all.sort(([a, na], [b, nb]) => {
      const key = (name: string, n: FixtureNode): string => `${name.startsWith(".") ? "1" : "0"}${n.kind === "directory" ? "0" : "1"}${name.toLowerCase()}`;
      return key(a, na) < key(b, nb) ? -1 : key(a, na) > key(b, nb) ? 1 : 0;
    });
    const page = all.slice(args.offset, args.offset + args.limit);
    const entries: RemoteTreeEntry[] = [];
    for (const [name, child] of page) {
      const size = await this.sizeOf(child);
      entries.push({ name, kind: child.kind, ...(size === undefined ? {} : { size }), modifiedAt: this.startedAt - child.ago, nameOk: true });
    }
    return { ok: true, entries, offset: args.offset, total: all.length, truncated: false, fixture: true };
  }

  async read(place: RemoteTreePlace, offset: number, length: number): Promise<FileChunk> {
    this.check(place);
    const node = this.node(place);
    if (node.kind !== "file") throw new FileReadError("not-file", "not a regular file");
    if (node.vanishing === true) {
      this.vanished.add(place.path);
      throw new FileReadError("missing", "file is gone");
    }
    if (length > 0) await new Promise((resolve) => setTimeout(resolve, node.slow ?? 120));
    const { data, size } = await this.contentOf(node, place.path, offset, length);
    const mtime = this.startedAt - node.ago;
    return { data: length === 0 ? Buffer.alloc(0) : data, size, mtime, sig: `fixture:${place.path}:${String(size)}:${String(mtime)}`, now: null };
  }
}
