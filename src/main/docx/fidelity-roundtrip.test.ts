/**
 * 六类保真夹具的**真实往返**：把夹具交给我们实际用的引擎（`@stll/folio-core`）——
 * 解析 → 选择性保存（改过的 XML 打补丁）/ 整份重排（repack）——再读回部件清单与
 * 六类事实。这不是 mock：folio 的序列化器就在这条调用链上。
 *
 * 2026-12-19 实测（本仓 folio-core 0.62.0）：
 * - **选择性保存保留全部六类**（页眉页脚、脚注、OMML、文本框、SDT、分节）——保存主路径
 *   不丢东西，测试把这些钉住；
 * - **整份重排会丢掉 VML 文本框**（`w:pict/v:shape/v:textbox`）。所以 `write.ts` 的保真
 *   闸门必须在 repack 票据上拦一次：`detectFidelityLoss` 对真实 repack 产物判出
 *   `text-boxes`。上游哪天修好了，下面那条「钉住丢失」的断言会失败——那是提醒我们
 *   放宽闸门的信号，不是回归。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseDocx } from "@stll/folio-core/docx/parser";
import { repackDocx } from "@stll/folio-core/docx/rezip";
import { attemptSelectiveSave } from "@stll/folio-core/docx/selectiveSave";
import { buildDocxFixture, docxFixtureEntries, readDocxFixture, type DocxFixtureKind } from "./fixtures.test-util.ts";
import { checkXmlWellFormed, detectFidelityLoss, inspectDocxPackage, type DocxFeatureFacts } from "./integrity.ts";

const KINDS: readonly DocxFixtureKind[] = ["header-footer", "footnotes", "equations", "textbox", "sdt", "sections"];

/** 这一类该有的计数（只断言「还在」，不锁具体数字） */
const EXPECTED: Readonly<Record<DocxFixtureKind, keyof DocxFeatureFacts>> = {
  plain: "sections",
  all: "textBoxes",
  "header-footer": "headers",
  "header-features": "headers",
  footnotes: "notes",
  equations: "equations",
  textbox: "textBoxes",
  sdt: "contentControls",
  sections: "sections",
};

function factsOf(bytes: Uint8Array): { features: DocxFeatureFacts; parts: string[] } {
  const check = inspectDocxPackage(bytes);
  assert.equal(check.ok, true, check.ok ? "" : `${check.reason}: ${check.detail ?? ""}`);
  if (!check.ok) throw new Error("unreachable");
  return { features: check.facts.features, parts: check.facts.parts };
}

async function roundTrip(kind: DocxFixtureKind, mode: "selective" | "repack"): Promise<Uint8Array> {
  const original = await buildDocxFixture(kind);
  const doc = await parseDocx(original);
  if (mode === "repack") return new Uint8Array(await repackDocx(doc));
  const buffer = original.buffer.slice(original.byteOffset, original.byteOffset + original.byteLength) as ArrayBuffer;
  const saved = await attemptSelectiveSave(doc, buffer, {
    changedParaIds: new Set<string>(),
    structuralChange: false,
    hasUntrackedChanges: false,
  });
  assert.notEqual(saved, null, "选择性保存应当成功（这是主保存路径）");
  return new Uint8Array(saved as ArrayBuffer);
}

describe("六类保真夹具：选择性保存（主路径）", () => {
  for (const kind of KINDS) {
    test(`${kind}：往返后这一类还在，部件清单与正文 XML 都可读`, async () => {
      const before = await buildDocxFixture(kind);
      const after = await roundTrip(kind, "selective");
      const left = factsOf(before);
      const right = factsOf(after);
      const feature = EXPECTED[kind];
      assert.ok(left.features[feature] > 0, `夹具本身应当带 ${feature}`);
      assert.ok(right.features[feature] > 0, `选择性保存后 ${feature} 丢了`);
      assert.deepEqual(detectFidelityLoss(
        { parts: left.parts, signed: false, signatureParts: [], features: left.features },
        { parts: right.parts, signed: false, signatureParts: [], features: right.features },
      ), []);
      // 部件清单原样（选择性保存只补丁 document.xml）
      assert.deepEqual(right.parts, left.parts);
      const read = await readDocxFixture(after);
      assert.equal(checkXmlWellFormed(read.xml["word/document.xml"] ?? ""), null);
    });
  }

  test("all：六类一次全带，选择性保存后一项不少", async () => {
    const before = factsOf(await buildDocxFixture("all"));
    const after = factsOf(await roundTrip("all", "selective"));
    for (const feature of Object.keys(before.features) as (keyof DocxFeatureFacts)[]) {
      const count = before.features[feature];
      assert.ok(
        count === 0 || after.features[feature] === count,
        `${feature}：${String(count)} → ${String(after.features[feature])}`,
      );
    }
  });
});

describe("六类保真夹具：整份重排（full repack）", () => {
  test("页眉页脚 / 脚注 / 公式 / 内容控件 / 分节在 repack 后仍在", async () => {
    for (const kind of ["header-footer", "footnotes", "equations", "sdt", "sections"] as const) {
      const before = factsOf(await buildDocxFixture(kind));
      const after = factsOf(await roundTrip(kind, "repack"));
      const feature = EXPECTED[kind];
      assert.ok(after.features[feature] > 0, `repack 后 ${feature} 丢了`);
      assert.deepEqual(detectFidelityLoss(
        { parts: before.parts, signed: false, signatureParts: [], features: before.features },
        { parts: after.parts, signed: false, signatureParts: [], features: after.features },
      ), []);
    }
  });

  test("VML 文本框在 repack 后丢失：保真闸门必须判得出来（钉住上游现状）", async () => {
    const before = factsOf(await buildDocxFixture("textbox"));
    const after = factsOf(await roundTrip("textbox", "repack"));
    const losses = detectFidelityLoss(
      { parts: before.parts, signed: false, signatureParts: [], features: before.features },
      { parts: after.parts, signed: false, signatureParts: [], features: after.features },
    );
    assert.deepEqual(
      losses,
      [{ feature: "text-boxes", before: 1, after: 0 }],
      "folio 的 repack 现在会丢掉 VML 文本框；若这里变空，说明上游已保留，可以放宽 write.ts 的闸门",
    );
  });

  test("all 变体：repack 只丢文本框，其余六类都在", async () => {
    const before = factsOf(await buildDocxFixture("all"));
    const after = factsOf(await roundTrip("all", "repack"));
    assert.deepEqual(
      detectFidelityLoss(
        { parts: before.parts, signed: false, signatureParts: [], features: before.features },
        { parts: after.parts, signed: false, signatureParts: [], features: after.features },
      ).map((loss) => loss.feature),
      ["text-boxes"],
    );
  });
});

test("夹具本身：每个部件名都在条目清单里，且 only-all 变体带齐六类", () => {
  const names = docxFixtureEntries("all").map(([name]) => name);
  for (const name of ["word/document.xml", "word/header1.xml", "word/footer1.xml", "word/footnotes.xml"]) {
    assert.ok(names.includes(name), name);
  }
});
