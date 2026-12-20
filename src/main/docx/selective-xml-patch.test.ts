/**
 * `@stll/folio-core@0.62.0` patch 的行为守卫（`patches/README.md`）：
 * `dist/docx/selectiveXmlPatch.js` 的 `spliceXml` 改为按 start 降序收集 chunks 后一次
 * join，把「每处补丁都整串复制」的 O(n²) 降成 O(n)。
 *
 * 这里用公开子路径导入引擎实现，逐条钉死它与旧实现的等价性：
 * - 随机非重叠补丁：与旧算法逐字节一致（含乱序输入、相邻 / 零长度插入）；
 * - 重叠源区间：两边都拒（null）；
 * - 注释范围平衡守卫：仍会拒绝只写半截 comment range 的补丁；
 * - 12 852 / 17 004 处补丁：从 18–32 s 降到毫秒级，阈值 < 4 s；
 * - 真实 `ensureParaIds`：12 852 段一次盖章完成，二次调用幂等且字节不变。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import JSZip from "jszip";
import { spliceXml } from "@stll/folio-core/docx/selectiveXmlPatch";
import { ensureParaIds } from "@stll/folio-core/docx/ensureParaIds";

type Splice = { start: number; end: number; newXml: string };

/** 旧实现（patch 之前）：每处 splice 都对整串 slice + 拼接，用来做逐字节对照 */
function legacySpliceXml(xml: string, splices: readonly Splice[]): string | null {
  let result = xml;
  let unpatchedEnd = xml.length;
  for (const { start, end, newXml } of [...splices].toSorted((a, b) => b.start - a.start)) {
    if (end > unpatchedEnd) return null;
    result = result.slice(0, start) + newXml + result.slice(end);
    unpatchedEnd = start;
  }
  return result;
}

/** 确定性 PRNG（mulberry32），失败时用固定 seed 可复现 */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const a = copy[i];
    const b = copy[j];
    if (a !== undefined && b !== undefined) {
      copy[i] = b;
      copy[j] = a;
    }
  }
  return copy;
}

/** 造一段带随机非重叠补丁的输入：随机空隙、随机替换文本、可选相邻与零长度插入 */
function randomCase(seed: number): { xml: string; splices: Splice[] } {
  const rand = prng(seed);
  const xml = Array.from({ length: 400 + Math.floor(rand() * 400) }, () =>
    "abcdefghijklmnopqrstuvwxyz0123456789<>/ ".charAt(Math.floor(rand() * 42)),
  ).join("");
  const splices: Splice[] = [];
  let pos = 0;
  while (pos < xml.length) {
    const gap = Math.floor(rand() * 5);
    const start = Math.min(xml.length, pos + gap);
    if (start >= xml.length) break;
    const zeroLength = rand() < 0.15;
    const end = zeroLength ? start : Math.min(xml.length, start + 1 + Math.floor(rand() * 8));
    const newXml = zeroLength ? `<ins-${splices.length}/>` : `<p id="${splices.length}">${rand().toString(36).slice(2)}</p>`;
    splices.push({ start, end, newXml });
    pos = zeroLength ? start + 1 : end;
  }
  return { xml, splices: shuffled(splices, rand) };
}

describe("spliceXml（folio patch）", () => {
  it("随机非重叠补丁与旧实现逐字节一致（含乱序、相邻、零长度插入）", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const { xml, splices } = randomCase(seed);
      const expected = legacySpliceXml(xml, splices);
      const actual = spliceXml(xml, splices);
      assert.equal(actual, expected, `seed=${seed} 与旧实现不一致`);
      assert.notEqual(actual, null);
    }
  });

  it("边界：空补丁原样返回、首尾替换、同一位置两次插入顺序与旧实现一致", () => {
    const xml = "abcdefghij";
    assert.equal(spliceXml(xml, []), xml);
    assert.equal(spliceXml(xml, [{ start: 0, end: 3, newXml: "X" }, { start: 8, end: 10, newXml: "Y" }]), "XdefghY");
    const inserts: Splice[] = [
      { start: 4, end: 4, newXml: "A" },
      { start: 4, end: 4, newXml: "B" },
    ];
    assert.equal(spliceXml(xml, inserts), legacySpliceXml(xml, inserts));
  });

  it("重叠或嵌套的源区间返回 null（与旧实现同样拒绝）", () => {
    const xml = "0123456789abcdefghij";
    const overlap: Splice[] = [
      { start: 5, end: 15, newXml: "X" },
      { start: 10, end: 18, newXml: "Y" },
    ];
    const nested: Splice[] = [
      { start: 3, end: 17, newXml: "X" },
      { start: 7, end: 11, newXml: "Y" },
    ];
    const sameStart: Splice[] = [
      { start: 5, end: 9, newXml: "X" },
      { start: 5, end: 12, newXml: "Y" },
    ];
    for (const splices of [overlap, nested, sameStart]) {
      assert.equal(legacySpliceXml(xml, splices), null);
      assert.equal(spliceXml(xml, splices), null);
    }
  });

  it("注释范围平衡守卫仍在：写出半截 commentRange 返回 null，原本就不平衡的容忍", () => {
    const original =
      '<w:document><w:commentRangeStart w:id="1"/><w:r><w:t>hi</w:t></w:r><w:commentRangeEnd w:id="1"/></w:document>';
    const startAt = original.indexOf("<w:commentRangeStart");
    const startEnd = original.indexOf("/>", startAt) + 2;
    const endAt = original.indexOf("<w:commentRangeEnd");
    const broken = spliceXml(original, [{ start: startAt, end: startEnd, newXml: "" }]);
    assert.equal(broken, null);
    const balanced = spliceXml(original, [
      { start: startEnd, end: endAt, newXml: "<w:r><w:t>edited</w:t></w:r>" },
    ]);
    assert.ok(balanced?.includes("edited"));

    const preexistingUnbalanced =
      '<w:document><w:commentRangeStart w:id="7"/><w:r><w:t>hi</w:t></w:r></w:document>';
    const untouched = spliceXml(preexistingUnbalanced, [
      { start: preexistingUnbalanced.indexOf("<w:r>"), end: preexistingUnbalanced.length, newXml: "<w:r><w:t>ok</w:t></w:r></w:document>" },
    ]);
    assert.ok(untouched !== null, "源本身不平衡的范围不应拒绝无关补丁");
  });

  it("12 852 / 17 004 处补丁线性完成（阈值 < 4 s）", () => {
    for (const count of [12852, 17004]) {
      const paragraphs = Array.from(
        { length: count },
        (_, i) => `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>paragraph ${i} 段落正文内容</w:t></w:r></w:p>`,
      );
      const xml = `<?xml version="1.0" encoding="UTF-8"?><w:document><w:body>${paragraphs.join("")}</w:body></w:document>`;
      const splices: Splice[] = [];
      let cursor = 0;
      paragraphs.forEach((paragraph, i) => {
        const start = xml.indexOf(paragraph, cursor);
        const end = start + paragraph.length;
        cursor = end;
        const paraId = (i + 1).toString(16).toUpperCase().padStart(8, "0");
        splices.push({
          start,
          end,
          newXml: paragraph.replace("<w:p>", `<w:p w14:paraId="${paraId}">`),
        });
      });
      const started = performance.now();
      const result = spliceXml(xml, splices);
      const elapsed = performance.now() - started;
      assert.ok(result !== null);
      assert.equal(result.length - xml.length, splices.length * ` w14:paraId="00000000"`.length);
      assert.ok(elapsed < 4000, `${count} 处补丁耗时 ${elapsed.toFixed(1)} ms，超过 4 s 阈值`);
    }
  });
});

/** 最小但完整的 docx 包（与 stamp.test.ts 同形），供真实 ensureParaIds 回归使用 */
async function docxBytes(body: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body +
      "</w:body></w:document>",
  );
  return new Uint8Array(await zip.generateAsync({ type: "uint8array" }));
}

describe("ensureParaIds（12k 段真实回归）", () => {
  it("12 852 段一次盖章完成且二次调用幂等、字节不变", async () => {
    const count = 12852;
    const body = Array.from({ length: count }, (_, i) => `<w:p><w:r><w:t>paragraph ${i}</w:t></w:r></w:p>`).join("");
    const original = await docxBytes(body);

    const started = performance.now();
    const first = await ensureParaIds(original);
    const elapsed = performance.now() - started;
    assert.equal(first.assigned, count);
    assert.equal(first.alreadyComplete, false);
    assert.equal(first.mintedParaIds.length, count);
    assert.ok(elapsed < 4000, `12 852 段 ensureParaIds 耗时 ${elapsed.toFixed(1)} ms，超过 4 s 阈值`);

    const second = await ensureParaIds(first.docx);
    assert.equal(second.alreadyComplete, true);
    assert.equal(second.assigned, 0);
    assert.equal(Buffer.compare(Buffer.from(second.docx), Buffer.from(first.docx)), 0);
  });
});
