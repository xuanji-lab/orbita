/// <reference types="vite/client" />
/**
 * 录像夹具（recordings/*.json，fake-bridge-fixtures.mjs 产出、可以手改）。按文件名取，类型是 unknown——
 * 结构由 scenario.ts 的 scenarioFromRecording 检查。eager glob：打包时一起进来，取的时候是同步的。
 */
const files = import.meta.glob("./recordings/*.json", { eager: true, import: "default" }) as Record<string, unknown>;

export function recording(name: string): unknown {
  const file = files[`./recordings/${name}.json`];
  if (file === undefined) throw new Error(`没有录像 recordings/${name}.json`);
  return file;
}
