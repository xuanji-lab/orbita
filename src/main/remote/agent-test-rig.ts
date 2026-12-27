/**
 * 用自己的模型跑的回合在测试里的两样替身：回环上的假模型（OpenAI 兼容的流式接口）与假执行器（真的回合引擎，
 * 由测试进程自己的 node 跑源码，打成与生产同形的压缩包与清单）。密钥是假的。
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { ProviderSecrets } from "../../shared/agent-ipc.ts";
import { RUNNER_VERSION, type RunnerBuild, type RunnerTarget } from "../../shared/remote-agent.ts";
import type { RunnerPackage } from "./runner-install.ts";
import { sleep } from "./test-rig.ts";

const REPO = resolve(fileURLToPath(import.meta.url), "../../../..");
const LINUX: RunnerTarget = { os: "linux", arch: "x64" };
export const TEST_KEY = "sk-test-NEVER-ON-DISK-5d1f0c";

export type Step = { text: string; delayMs?: number } | { tool: { name: string; args: Record<string, unknown> } } | { hold: Promise<void> };

/** 回环上的假模型：每个请求按顺序取一份回答；取完了回一句 ok */
export async function cannedModel(
  replies: Step[][],
): Promise<{ url: string; requests: () => number; authorizations: string[]; bodies: string[]; close: () => Promise<void> }> {
  let served = 0;
  const authorizations: string[] = [];
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      authorizations.push(String(req.headers.authorization ?? ""));
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      const steps = replies[served] ?? [{ text: "ok" }];
      served += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "canned" };
      const write = (delta: Record<string, unknown>, finish: string | null = null): void => {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      void (async () => {
        let tool = false;
        for (const step of steps) {
          if ("hold" in step) await step.hold;
          else if ("tool" in step) {
            tool = true;
            write({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] });
          } else {
            if (step.delayMs !== undefined) await sleep(step.delayMs);
            write({ role: "assistant", content: step.text });
          }
        }
        write({}, tool ? "tool_calls" : "stop");
        res.end("data: [DONE]\n\n");
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    requests: () => served,
    authorizations,
    bodies,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export function testProvider(url: string): ProviderSecrets {
  return { id: "canned", api: "openai-completions", baseUrl: url, apiKey: TEST_KEY, models: [{ id: "canned-model", contextWindow: 32000, maxTokens: 4000 }] };
}

/** 假执行器：真的回合引擎，由测试进程自己的 node 跑源码；padding 让压缩包大到要分好几块传 */
export function runnerScript(padding = 0): string {
  let filler = "";
  let block = String(padding);
  while (filler.length < padding) {
    block = createHash("sha256").update(block).digest("hex");
    filler += block;
  }
  if (padding > 0) filler = `# ${filler.slice(0, padding)}\n`;
  return `#!/bin/sh\n${filler}exec "${process.execPath}" "${join(REPO, "src", "agent", "linked-runner.ts")}"\n`;
}

export function runnerPackage(script: string | Buffer, override: Partial<RunnerBuild> = {}): RunnerPackage {
  const binary = Buffer.isBuffer(script) ? script : Buffer.from(script, "utf8");
  const gz = gzipSync(binary);
  const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
  const build: RunnerBuild = { version: RUNNER_VERSION, target: LINUX, sha256: sha(binary), bytes: binary.length, gzSha256: sha(gz), gzBytes: gz.length, ...override };
  return { build, readGz: async (offset, length) => gz.subarray(offset, offset + length) };
}
