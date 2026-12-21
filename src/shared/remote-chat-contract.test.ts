import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REMOTE_EFFORTS,
  REMOTE_PROMPT_MAX_BYTES,
  isRemoteEffort,
  isRemoteModel,
  isRemoteReadArgs,
  isRemoteSendArgs,
  isRemoteSessionRef,
  isRemoteStopArgs,
} from "./remote-sessions.ts";

const ref = { host: "gpubox", dir: "/home/shared/generative-models", sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };

describe("对话区 IPC 入参校验", () => {
  it("会话 id 必须是 UUID", () => {
    strictEqual(isRemoteSessionRef(ref), true);
    strictEqual(isRemoteSessionRef({ ...ref, sessionId: "../../etc/passwd" }), false);
    strictEqual(isRemoteSessionRef({ ...ref, host: "" }), false);
  });

  it("镜像会话的 ref：mirror 可缺席，给了 linkId 就得是 lk- + 16 位小写十六进制（路径样的一律拒）", () => {
    strictEqual(isRemoteSessionRef({ ...ref, mirror: { linkId: "lk-0123456789abcdef" } }), true);
    strictEqual(isRemoteSessionRef({ ...ref, mirror: { linkId: "../lk-0123456789abcdef" } }), false);
    strictEqual(isRemoteSessionRef({ ...ref, mirror: { linkId: "lk-0123456789ABCDEF" } }), false);
    strictEqual(isRemoteSessionRef({ ...ref, mirror: {} }), false);
    strictEqual(isRemoteSessionRef({ ...ref, mirror: null }), false);
    strictEqual(isRemoteSendArgs({ ...ref, mirror: { linkId: "lk-0123456789abcdef" }, isNew: false, text: "继续" }), true);
  });

  it("读：游标可缺席，给了就得是不太长的字符串", () => {
    strictEqual(isRemoteReadArgs(ref), true);
    strictEqual(isRemoteReadArgs({ ...ref, cursor: "1234" }), true);
    strictEqual(isRemoteReadArgs({ ...ref, cursor: 12 }), false);
    strictEqual(isRemoteReadArgs({ ...ref, cursor: "x".repeat(257) }), false);
  });

  it("发话：文本非空、按 UTF-8 字节计上限，isNew 必须是布尔", () => {
    strictEqual(isRemoteSendArgs({ ...ref, isNew: false, text: "继续" }), true);
    strictEqual(isRemoteSendArgs({ ...ref, isNew: false, text: "   " }), false);
    strictEqual(isRemoteSendArgs({ ...ref, isNew: "yes", text: "继续" }), false);
    // 中文 3 字节一个：按字符数不超、按字节超
    const cjk = "汉".repeat(Math.floor(REMOTE_PROMPT_MAX_BYTES / 3) + 1);
    strictEqual(isRemoteSendArgs({ ...ref, isNew: false, text: cjk }), false);
  });

  it("发话的模型与思考档（2026-12-21）：缺席照旧；给了就得是 Claude Code 别名 / 型号名的形状、认得的档位", () => {
    const send = { ...ref, isNew: false, text: "继续" };
    for (const model of ["opus", "sonnet", "haiku", "fable", "best", "opusplan", "opus[1m]", "sonnet[1m]", "claude-sonnet-5", "claude-opus-4-5-20251101"]) {
      strictEqual(isRemoteModel(model), true, model);
      strictEqual(isRemoteSendArgs({ ...send, model }), true, model);
    }
    // 进 argv：不许 - 开头（会被当成另一个参数）、不许空白 / 引号 / 分号 / 大写、不许空、不许太长、不许非字符串
    for (const model of ["", "-p", "--dangerously-skip-permissions", "opus sonnet", "opus\n", "opus;rm", "Opus", "a".repeat(65), "模型", "$(id)"]) {
      strictEqual(isRemoteModel(model), false, model);
      strictEqual(isRemoteSendArgs({ ...send, model }), false, model);
    }
    strictEqual(isRemoteSendArgs({ ...send, model: 7 }), false);
    strictEqual(isRemoteSendArgs({ ...send, model: null }), false);
    for (const effort of REMOTE_EFFORTS) strictEqual(isRemoteSendArgs({ ...send, effort }), true, effort);
    for (const effort of ["ultracode", "off", "minimal", "HIGH", "", "high ", 3]) {
      strictEqual(isRemoteEffort(effort), false, String(effort));
      strictEqual(isRemoteSendArgs({ ...send, effort }), false, String(effort));
    }
    strictEqual(isRemoteSendArgs({ ...send, model: "sonnet", effort: "xhigh" }), true);
  });

  it("停：回合 id 是 12 位小写十六进制", () => {
    strictEqual(isRemoteStopArgs({ ...ref, turnId: "0123456789ab" }), true);
    strictEqual(isRemoteStopArgs({ ...ref, turnId: "0123456789AB" }), false);
    strictEqual(isRemoteStopArgs(ref), false);
  });
});
