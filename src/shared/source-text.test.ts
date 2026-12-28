import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readSource, readSourceAsync } from "./source-text.test-util.ts";

describe("readSource：按 CRLF 检出的源码读回来是 LF", () => {
  const dir = mkdtempSync(join(tmpdir(), "orbita-source-text-"));
  const file = join(dir, "crlf.ts");
  writeFileSync(file, "const a = 1;\r\nconst b = 2;\r\n\r\nexport { a, b };\r\n");
  const expected = "const a = 1;\nconst b = 2;\n\nexport { a, b };\n";

  test("同步：路径与 URL 都行", () => {
    assert.equal(readSource(file), expected);
    assert.equal(readSource(pathToFileURL(file)), expected);
  });

  test("异步：路径与 URL 都行", async () => {
    assert.equal(await readSourceAsync(file), expected);
    assert.equal(await readSourceAsync(pathToFileURL(file)), expected);
  });

  test("单独的 CR 不动，本来就是 LF 的原样", () => {
    const plain = join(dir, "lf.ts");
    writeFileSync(plain, "a\rb\nc\n");
    assert.equal(readSource(plain), "a\rb\nc\n");
  });

  after(() => rmSync(dir, { recursive: true, force: true }));
});
