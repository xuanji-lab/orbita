/**
 * 录制真实例里 renderer 对 `window.orbita` 的每一次调用与每一条订阅事件，写成 JSONL。
 * 浏览器假后端（src/renderer/src/fake/）的夹具从这份录像里转出来（fake-bridge-fixtures.mjs）。
 *
 * 做法：CDP 拦下 dev server 发来的 `/src/api.ts`，把 `export const api = …` 换成
 * `window.__orbitaRecord(…)` 包一层，再强制刷新页面。包装层是新建的普通对象（contextBridge
 * 暴露的对象是冻结的，不能直接 Proxy），只记录、不改行为。录完 Ctrl+C / SIGTERM，最后一批落盘。
 *
 *   node scripts/fake-bridge-record.mjs --cdp <端口> --dev <端口> --out <file.jsonl>
 *   node scripts/fake-bridge-record.mjs --cdp <端口> --dev <端口> --mark <标签>   # 往录像里插一个书签
 *
 * 只认 `127.0.0.1:<dev>` 的主窗口页面（同 scripts/cdp.mjs），连错实例当场失败。
 */
import { appendFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const cdpPort = Number(opt("cdp"));
const devPort = Number(opt("dev"));
const out = opt("out");
const mark = opt("mark");
if (!Number.isInteger(cdpPort) || !Number.isInteger(devPort) || (out === undefined && mark === undefined)) {
  console.error("用法：fake-bridge-record.mjs --cdp <端口> --dev <端口> (--out <file.jsonl> | --mark <标签>)");
  process.exit(1);
}

/** 页面里的包装层：在任何页面脚本之前装好，api.ts 被改写后调用它 */
const RECORDER = String.raw`(() => {
  if (window.__orbitaRecord) return;
  const buffer = [];
  let seq = 0;
  const b64 = (view) => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const clone = (value) => {
    try {
      const text = JSON.stringify(value, (_k, v) => {
        if (v instanceof ArrayBuffer) return { __bytes: b64(new Uint8Array(v)) };
        if (ArrayBuffer.isView(v)) return { __bytes: b64(v) };
        if (typeof File !== "undefined" && v instanceof File) return { __file: v.name };
        return v;
      });
      return text === undefined ? null : JSON.parse(text);
    } catch (error) {
      return { __unserializable: String(error) };
    }
  };
  const push = (entry) => buffer.push({ seq: ++seq, t: Date.now(), ...entry });
  window.__orbitaRec = buffer;
  window.__orbitaMark = (label) => push({ kind: "mark", label });
  // 同一个 on… 有多个订阅者（agent.onEvent 有十几处）：只由仍在的最早一个订阅记事件，不记 N 遍
  const live = new Map();
  let subSeq = 0;
  const wrapFn = (path, fn) => (...args) => {
    if (/^on[A-Z]/.test(path.split(".").pop()) && typeof args[0] === "function") {
      const listener = args[0];
      const id = ++subSeq;
      const ids = live.get(path) ?? [];
      ids.push(id);
      live.set(path, ids);
      const off = fn((payload, ...more) => {
        if ((live.get(path) ?? [])[0] === id) push({ kind: "event", path, payload: clone(payload) });
        return listener(payload, ...more);
      }, ...args.slice(1));
      return () => {
        live.set(path, (live.get(path) ?? []).filter((x) => x !== id));
        return typeof off === "function" ? off() : off;
      };
    }
    const started = Date.now();
    const call = { kind: "call", path, args: clone(args) };
    let result;
    try {
      result = fn(...args);
    } catch (error) {
      push({ ...call, error: String(error?.message ?? error), ms: 0 });
      throw error;
    }
    if (result && typeof result.then === "function") {
      return result.then(
        (value) => { push({ ...call, result: clone(value), ms: Date.now() - started }); return value; },
        (error) => { push({ ...call, error: String(error?.message ?? error), ms: Date.now() - started }); throw error; },
      );
    }
    push({ ...call, result: clone(result), sync: true, ms: 0 });
    return result;
  };
  window.__orbitaRecord = (real) => {
    const api = {};
    for (const key of Object.keys(real)) {
      const domain = real[key];
      if (domain === null || typeof domain !== "object") { api[key] = domain; continue; }
      const wrapped = {};
      for (const name of Object.keys(domain)) {
        const v = domain[name];
        wrapped[name] = typeof v === "function" ? wrapFn(key + "." + name, v) : v;
      }
      api[key] = wrapped;
    }
    push({ kind: "boot", scalars: { platform: real.platform, initialTheme: real.initialTheme, initialLanguage: real.initialLanguage }, href: location.href });
    return api;
  };
})();`;

async function connect() {
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const marker = `127.0.0.1:${devPort}`;
  const pages = targets.filter((t) => t.type === "page" && t.url.includes(marker));
  const page = pages.find((t) => /^http:\/\/127\.0\.0\.1:\d+\/(index\.html)?([?#].*)?$/.test(t.url)) ?? pages[0];
  if (page === undefined) throw new Error(`CDP ${cdpPort} 上没有 ${marker} 的主窗口页面`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("WebSocket 连接失败"));
  });
  let id = 0;
  const pending = new Map();
  const handlers = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (entry === undefined) return;
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    for (const handler of handlers.get(message.method) ?? []) handler(message.params);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject, method });
      ws.send(JSON.stringify({ id: n, method, params }));
      setTimeout(() => pending.has(n) && (pending.delete(n), reject(new Error(`${method} 超时`))), 20_000);
    });
  const on = (method, handler) => handlers.set(method, [...(handlers.get(method) ?? []), handler]);
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "页面内异常");
    return r.result.value;
  };
  return { send, on, evaluate, close: () => ws.close() };
}

const cdp = await connect();

if (mark !== undefined) {
  const ok = await cdp.evaluate(`typeof window.__orbitaMark === "function" ? (window.__orbitaMark(${JSON.stringify(mark)}), true) : false`);
  console.log(ok ? `书签：${mark}` : "页面里没有录制层（录制没在跑？）");
  cdp.close();
  process.exit(ok ? 0 : 1);
}

writeFileSync(out, "");
let rewritten = 0;
cdp.on("Fetch.requestPaused", async (params) => {
  try {
    const body = await cdp.send("Fetch.getResponseBody", { requestId: params.requestId });
    const source = body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body;
    const pattern = /export const api\s*=\s*([^;]+);/;
    if (!pattern.test(source)) throw new Error("api.ts 里没找到 `export const api = …;`");
    const patched = source.replace(pattern, "export const api = window.__orbitaRecord(($1));");
    rewritten += 1;
    await cdp.send("Fetch.fulfillRequest", {
      requestId: params.requestId,
      responseCode: 200,
      responseHeaders: (params.responseHeaders ?? []).filter((h) => !/^(content-length|etag)$/i.test(h.name)),
      body: Buffer.from(patched).toString("base64"),
    });
    console.log(`改写 ${params.request.url}`);
  } catch (error) {
    console.error(`改写失败：${error.message}`);
    await cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => undefined);
  }
});
await cdp.send("Page.enable");
await cdp.send("Network.enable");
await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER });
await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/src/api.ts*", requestStage: "Response" }] });
await cdp.send("Page.reload", { ignoreCache: true });

let total = 0;
// 分块取、取到了再删：一次把整个缓冲 returnByValue 回来，碰上几条大的 session.load 会整批失败，
// 而缓冲已经 splice 掉了——那一批就丢了（12 条会话的种子上实测，逐条点开时一半没录到）
let flushing = false;
const flush = async () => {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const chunk = await cdp.evaluate(`(() => {
        const rec = Array.isArray(window.__orbitaRec) ? window.__orbitaRec : [];
        const lines = [];
        let size = 0;
        for (const entry of rec) {
          const line = JSON.stringify(entry);
          if (lines.length > 0 && size + line.length > 1_000_000) break;
          lines.push(line);
          size += line.length;
        }
        return { n: lines.length, text: lines.join("\\n") };
      })()`);
      if (chunk.n === 0) return;
      appendFileSync(out, chunk.text + "\n");
      await cdp.evaluate(`window.__orbitaRec.splice(0, ${chunk.n}).length`);
      total += chunk.n;
    }
  } catch (error) {
    console.error(`取录像失败（下一秒重试）：${error.message}`);
  } finally {
    flushing = false;
  }
};
const timer = setInterval(() => void flush(), 1000);
const stop = async () => {
  clearInterval(timer);
  while (flushing) await new Promise((resolve) => setTimeout(resolve, 50));
  await flush();
  console.log(`录完：${total} 条，api.ts 改写 ${rewritten} 次 → ${out}`);
  cdp.close();
  process.exit(0);
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
console.log(`录制中 → ${out}（SIGTERM 结束）`);
