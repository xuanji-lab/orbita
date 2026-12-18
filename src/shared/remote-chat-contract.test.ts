import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { REMOTE_PROMPT_MAX_BYTES, isRemoteReadArgs, isRemoteSendArgs, isRemoteSessionRef, isRemoteStopArgs } from "./remote-sessions.ts";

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

  it("停：回合 id 是 12 位小写十六进制", () => {
    strictEqual(isRemoteStopArgs({ ...ref, turnId: "0123456789ab" }), true);
    strictEqual(isRemoteStopArgs({ ...ref, turnId: "0123456789AB" }), false);
    strictEqual(isRemoteStopArgs(ref), false);
  });
});
