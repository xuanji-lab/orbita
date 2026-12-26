/**
 * 互联电脑上的执行器：src/agent/linked-runner.ts 打成单个可执行文件（bun build --compile），外加上传用的 .gz 与清单。
 *
 * 用法：bun scripts/build-runner.mjs --target linux-x64 [--target linux-arm64 …] --out <目录>
 * 产物：<目录>/<os>-<arch>/{<执行器名>, <执行器名>.gz, manifest.json}（manifest 即 shared/remote-agent.ts 的 RunnerBuild 加 inputsKey）。
 * 输入文件（路径、大小、修改时刻）没变就不重打：开发时主进程按需调它，产物留在应用数据目录下。
 *
 * @napi-rs/canvas 与 photon 的 wasm 都按本机路径加载，进不了单文件；执行器提供的工具用不到它们，换成空模块，
 * 也免得把打包这台机器的路径写进二进制。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "src", "agent", "linked-runner.ts");
const VERSION = Number(/export const RUNNER_VERSION = (\d+);/.exec(readFileSync(join(ROOT, "src", "shared", "remote-agent.ts"), "utf8"))?.[1]);
const TARGETS = { "linux-x64": "bun-linux-x64", "linux-arm64": "bun-linux-arm64", "darwin-x64": "bun-darwin-x64", "darwin-arm64": "bun-darwin-arm64" };

function argsOf(argv) {
  const targets = [];
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--target") targets.push(argv[++i]);
    else if (argv[i] === "--out") out = argv[++i];
  }
  return { targets, out };
}

const stubs = {
  name: "runner-stubs",
  setup(build) {
    build.onResolve({ filter: /^@napi-rs\/canvas$/ }, () => ({ path: "canvas", namespace: "runner-stub" }));
    build.onLoad({ filter: /photon-node[\\/]photon_rs\.js$/ }, () => ({ contents: 'throw new Error("photon is not part of the runner");', loader: "js" }));
    build.onLoad({ filter: /.*/, namespace: "runner-stub" }, () => ({ contents: "module.exports = {};", loader: "js" }));
  },
};

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function inputsKey(inputs) {
  const hash = createHash("sha256");
  hash.update(`${VERSION}\n`);
  for (const path of [...inputs].sort()) {
    try {
      const info = statSync(resolve(ROOT, path));
      hash.update(`${path}\t${info.size}\t${info.mtimeMs}\n`);
    } catch {
      hash.update(`${path}\tmissing\n`);
    }
  }
  return hash.digest("hex");
}

function cached(dir) {
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.version !== VERSION || !Array.isArray(manifest.inputs)) return null;
    if (inputsKey(manifest.inputs) !== manifest.inputsKey) return null;
    if (!existsSync(join(dir, `${manifest.name}.gz`))) return null;
    return manifest;
  } catch {
    return null;
  }
}

/** 二进制里不许有打包这台机器的家目录或用户名（会被上传到别人的电脑上） */
function assertNoLocalPaths(binary) {
  for (const needle of [homedir(), ROOT]) {
    if (needle.length > 1 && binary.includes(Buffer.from(needle))) throw new Error(`the runner binary contains a local path: ${needle}`);
  }
}

async function buildOne(key, out) {
  const [os, arch] = key.split("-");
  const dir = join(out, key);
  const hit = cached(dir);
  if (hit !== null) return { ...hit, cached: true };
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, "runner.tmp");
  const started = Date.now();
  const result = await Bun.build({
    entrypoints: [ENTRY],
    compile: { target: TARGETS[key], outfile: temp },
    minify: true,
    metafile: true,
    plugins: [stubs],
  });
  if (!result.success) throw new Error(result.logs.map((log) => String(log)).join("\n"));
  const binary = readFileSync(temp);
  assertNoLocalPaths(binary);
  const sha = sha256(binary);
  const name = `orbita-runner-v${VERSION}-${os}-${arch}-${sha.slice(0, 16)}`;
  const gz = gzipSync(binary, { level: 6 });
  rmSync(temp, { force: true });
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter((path) => !path.includes(":"));
  const manifest = {
    version: VERSION,
    target: { os, arch },
    sha256: sha,
    bytes: binary.length,
    gzSha256: sha256(gz),
    gzBytes: gz.length,
    name,
    inputs,
    inputsKey: inputsKey(inputs),
    buildMs: Date.now() - started,
  };
  writeFileSync(join(dir, `${name}.gz.tmp`), gz);
  renameSync(join(dir, `${name}.gz.tmp`), join(dir, `${name}.gz`));
  writeFileSync(join(dir, "manifest.json.tmp"), JSON.stringify(manifest));
  renameSync(join(dir, "manifest.json.tmp"), join(dir, "manifest.json"));
  return { ...manifest, cached: false };
}

const { targets, out } = argsOf(process.argv.slice(2));
if (out === null || targets.length === 0 || targets.some((key) => !(key in TARGETS)) || !Number.isInteger(VERSION)) {
  console.error("usage: bun scripts/build-runner.mjs --target <linux-x64|linux-arm64|darwin-x64|darwin-arm64> … --out <dir>");
  process.exit(2);
}
for (const key of targets) {
  let manifest;
  try {
    manifest = await buildOne(key, resolve(out));
  } catch (error) {
    // bun 的报错前面是长堆栈，只留最后几行
    console.error(`The Orbita runner for ${key} could not be built: ${String(error instanceof Error ? error.message : error).split("\n").slice(-5).join("\n")}`);
    process.exit(1);
  }
  const { inputs: _inputs, ...summary } = manifest;
  console.log(JSON.stringify(summary));
}
