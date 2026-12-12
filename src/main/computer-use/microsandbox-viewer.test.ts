/**
 * Viewer 回环代理直接回给内置浏览器页面的三句：必须跟界面语言走（英文界面不许露中文）。
 * 真实 HTTP（127.0.0.1 临时端口），上游故意指向一个没人监听的端口验证 502 那句。
 */
import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { MicrosandboxViewerProxy } from "./microsandbox-viewer.ts";
import { resetComputerUseUiLanguageForTests, setComputerUseUiLanguage } from "./ui-language.ts";

interface Reply {
  status: number;
  body: string;
  setCookie: string[];
}

function get(port: number, pathname: string, cookie?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "GET",
        headers: cookie === undefined ? {} : { Cookie: cookie },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            setCookie: [res.headers["set-cookie"] ?? []].flat(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const CJK = /[\u4e00-\u9fff]/;

describe("Viewer 代理拒绝文本：跟界面语言走", () => {
  it("英文界面：无 ticket / 错 ticket / 上游不可达三句都不含中文", async () => {
    setComputerUseUiLanguage("en");
    // guestPort 指向一个没人监听的端口：带 cookie 的请求会走到 502 那一句
    const proxy = new MicrosandboxViewerProxy({ guestPort: 1 });
    const port = await proxy.listen();
    try {
      const missing = await get(port, "/vnc.html");
      assert.equal(missing.status, 403);
      assert.doesNotMatch(missing.body, CJK);

      const bad = await get(port, "/vnc.html?ticket=not-a-ticket");
      assert.equal(bad.status, 403);
      assert.doesNotMatch(bad.body, CJK);

      const issued = await proxy.issue();
      const ticket = new URL(issued.url).searchParams.get("ticket") ?? "";
      const consume = await get(port, `/vnc.html?ticket=${ticket}`);
      assert.equal(consume.status, 302);
      const cookie = (consume.setCookie[0] ?? "").split(";")[0] ?? "";
      assert.notEqual(cookie, "");
      const upstream = await get(port, "/vnc.html", cookie);
      assert.equal(upstream.status, 502);
      assert.doesNotMatch(upstream.body, CJK);
    } finally {
      proxy.close();
      resetComputerUseUiLanguageForTests();
    }
  });

  it("中文界面：同一批请求回中文", async () => {
    setComputerUseUiLanguage("zh");
    const proxy = new MicrosandboxViewerProxy({ guestPort: 1 });
    const port = await proxy.listen();
    try {
      const missing = await get(port, "/vnc.html");
      assert.equal(missing.status, 403);
      assert.match(missing.body, CJK);
    } finally {
      proxy.close();
      resetComputerUseUiLanguageForTests();
    }
  });
});
