/**
 * 批注卡主体按钮的「透明按钮」重置。
 *
 * 起因（2026-12 独立验收，P2）：`.pdf-annot-card-main` 是 `<button>` 而样式里没有
 * `background`，暗档铺的是浏览器默认按钮脸（ButtonFace，浅灰）——卡上 tertiary 引文
 * 压上去只有 1.76:1（浅档 4.99:1）。底色归卡的 `.pdf-annot-card`，主体按钮必须是
 * 透明的；焦点环走全局 `:focus-visible`，不许在这里被 reset 掉。
 *
 * 仓里没有 renderer 组件测试设施（没有 jsdom），按源码文本钉住（同
 * features/chat/user-images-align.test.ts 的做法）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const HERE = dirname(fileURLToPath(import.meta.url));
// CRLF 归一：Windows 检出的工作区是 CRLF
const read = (path: string) => readFileSync(join(HERE, path), "utf8").replace(/\r\n/g, "\n");
const styles = read("../../styles.css");
const component = read("PdfAnnotations.tsx");

function ruleBlock(selector: string): string {
  const at = styles.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `styles.css 里找不到 ${selector}`);
  const end = styles.indexOf("}", at);
  return styles.slice(at, end);
}

test("批注卡主体是那颗按钮（样式不是死规则）", () => {
  assert.match(component, /className="pdf-annot-card-main"/);
});

test("主体按钮清掉 UA 的按钮脸：透明底、无边框、无内边距", () => {
  const rule = ruleBlock(".pdf-annot-card-main");
  assert.match(rule, /background: transparent;/);
  assert.match(rule, /border: 0;/);
  assert.match(rule, /padding: 0;/);
});

test("焦点环不被组件自己 reset（全局 :focus-visible 一条）", () => {
  assert.doesNotMatch(ruleBlock(".pdf-annot-card-main"), /outline:\s*none/);
});
