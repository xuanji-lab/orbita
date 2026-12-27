import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { ipcChannels } from "../../shared/agent-ipc.ts";
import { GOOGLE_AI_ULTRA_MODEL_IDS } from "../../shared/known-models.ts";
import { ProviderStore, type SecretsPort } from "./store.ts";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler),
    },
    shell: {},
    app: {},
    utilityProcess: {},
  },
});
const { registerProviderIpc } = await import("./ipc.ts");

class MemorySecrets implements SecretsPort {
  readonly values = new Map<string, string>();
  async set(account: string, plaintext: string): Promise<void> {
    this.values.set(account, plaintext);
  }
  async get(account: string): Promise<string | null> {
    return this.values.get(account) ?? null;
  }
  async delete(account: string): Promise<void> {
    this.values.delete(account);
  }
}

test("Ultra 固定目录无登录也可拉取，不发网络、不要求 API key；普通 Gemini API 仍先要求 key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbita-discovery-ipc-"));
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("固定目录不该发网络请求");
  };
  try {
    registerProviderIpc(new ProviderStore(dir, new MemorySecrets()));
    const handler = handlers.get(ipcChannels.providerDiscover);
    assert(handler);
    const ultra = (await handler({}, {
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      api: "google-interactions",
    })) as { ok: boolean; models: string[]; message: string };
    assert.equal(ultra.ok, true);
    assert.deepEqual(ultra.models, [...GOOGLE_AI_ULTRA_MODEL_IDS]);
    assert.equal(ultra.message.includes("API key"), false);
    assert.equal(fetchCalls, 0);

    const gemini = (await handler({}, {
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      api: "google-generative-ai",
    })) as { ok: boolean; models: string[]; message: string };
    assert.equal(gemini.ok, false);
    assert.equal(gemini.message, "Enter an API key first.");
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
