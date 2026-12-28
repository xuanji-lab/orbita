import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { initialRemoteDraft, remoteDraftOf, setRemoteDraft, type DraftStorage } from "./remote-draft.ts";
import { readSource } from "../../../../shared/source-text.test-util.ts";

function memory(): DraftStorage & { raw: () => string | null; put: (value: string) => void } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    raw: () => map.get("orbita.remote-draft.v1") ?? null,
    put: (value) => void map.set("orbita.remote-draft.v1", value),
  };
}

const A = { host: "gpubox", dir: "/home/shared/generative-models", sessionId: "aaaaaaaa-0000-4000-8000-000000000001", isNew: false };
const B = { ...A, sessionId: "bbbbbbbb-0000-4000-8000-000000000002" };

describe("互联会话的草稿", () => {
  test("按会话各记各的：切到另一条再回来，两条的字都还在", () => {
    const store = memory();
    setRemoteDraft(A, "A 里写了一半", store);
    setRemoteDraft(B, "B 里也写了", store);
    assert.equal(remoteDraftOf(A, store), "A 里写了一半");
    assert.equal(remoteDraftOf(B, store), "B 里也写了");
    assert.equal(remoteDraftOf({ ...A, host: "labbox" }, store), "", "同一个会话 id 在另一台互联电脑上是另一条");
    assert.equal(remoteDraftOf({ ...A, dir: "/home/shared/orbita" }, store), "");
  });

  test("记在存储里而不是内存里：换一份读取器（重启后）照样读得到，原样保留空白与换行", () => {
    const store = memory();
    setRemoteDraft(A, "  第一行\n第二行  ", store);
    const afterRestart = { getItem: store.getItem, setItem: store.setItem };
    assert.equal(remoteDraftOf(A, afterRestart), "  第一行\n第二行  ");
  });

  test("发出去（写回空串）就清掉，只剩空白也算空", () => {
    const store = memory();
    setRemoteDraft(A, "要发的话", store);
    setRemoteDraft(B, "留着", store);
    setRemoteDraft(A, "", store);
    assert.equal(remoteDraftOf(A, store), "");
    assert.ok(!(store.raw() ?? "").includes(A.sessionId), "清掉的会话不占地方");
    setRemoteDraft(B, " \n ", store);
    assert.equal(remoteDraftOf(B, store), "");
  });

  test("还没发第一句的新会话不记，也读不到", () => {
    const store = memory();
    setRemoteDraft({ ...A, isNew: true }, "新会话里写的", store);
    assert.equal(store.raw(), null);
    setRemoteDraft(A, "旧的", store);
    assert.equal(remoteDraftOf({ ...A, isNew: true }, store), "");
  });

  test("打开时：先放进来的字优先，没有就是记着的草稿", () => {
    const store = memory();
    setRemoteDraft(A, "记着的", store);
    assert.equal(initialRemoteDraft(A, store), "记着的");
    assert.equal(initialRemoteDraft({ ...A, initialDraft: "留言转来的任务" }, store), "留言转来的任务");
    assert.equal(initialRemoteDraft(B, store), "");
  });

  test("最多记 100 条，丢最久没写过的；写过的那条挪到最近", () => {
    const store = memory();
    const at = (n: number) => ({ ...A, sessionId: `s-${String(n)}` });
    for (let n = 0; n < 100; n++) setRemoteDraft(at(n), `第 ${String(n)} 条`, store);
    setRemoteDraft(at(0), "第 0 条又写了几个字", store);
    setRemoteDraft(at(100), "第 100 条", store);
    assert.equal(remoteDraftOf(at(1), store), "", "最久没写过的被挤掉");
    assert.equal(remoteDraftOf(at(0), store), "第 0 条又写了几个字");
    assert.equal(remoteDraftOf(at(100), store), "第 100 条");
  });

  test("存储里是坏的 / 被手改过的：当没有，不抛", () => {
    const store = memory();
    store.put("{not json");
    assert.equal(remoteDraftOf(A, store), "");
    store.put(JSON.stringify({ [JSON.stringify([A.host, A.dir, A.sessionId])]: 42 }));
    assert.equal(remoteDraftOf(A, store), "");
    setRemoteDraft(A, "修好了", store);
    assert.equal(remoteDraftOf(A, store), "修好了");
    assert.equal(remoteDraftOf(A, null), "");
  });
});

// 仓里没有 renderer 组件测试设施（没有 jsdom），接线只能按源码文本钉住
describe("RemoteChat 的接线", () => {
  const source = readSource(join(dirname(fileURLToPath(import.meta.url)), "RemoteChat.tsx")).replace(/\r\n/g, "\n");
  const body = source.slice(source.indexOf("export function RemoteChat("), source.indexOf("export function RemoteReader("));

  test("草稿的初值来自 initialRemoteDraft(target)", () => {
    assert.match(body, /const \[draft, setDraftState\] = useState\(\(\) => initialRemoteDraft\(target\)\);/);
  });

  test("草稿一变就写回这条会话，依赖里有 draft 与会话的键", () => {
    const effect = /useEffect\(\(\) => \{\s*setRemoteDraft\(\{ host: target\.host, dir: target\.dir, sessionId: target\.sessionId, isNew: target\.isNew \}, draft\);\s*\}, \[([^\]]*)\]\);/.exec(body);
    assert.ok(effect !== null, "找不到写回草稿的 effect");
    const deps = (effect[1] ?? "").split(",").map((d) => d.trim());
    for (const dep of ["target.host", "target.dir", "target.sessionId", "target.isNew", "draft"]) assert.ok(deps.includes(dep), `依赖里缺 ${dep}`);
  });

  test("发出去之后清空输入框（清空同样经过上面那道写回）", () => {
    const send = body.slice(body.indexOf("const send = ("), body.indexOf("const stop = ("));
    assert.match(send, /if \(result\.started\) \{[\s\S]*setDraft\(""\);/);
  });
});
