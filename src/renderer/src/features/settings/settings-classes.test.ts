/**
 * 设置页写死的 className 都要有样式规则：删了样式、页面还在用，按钮就掉回没有边框、没有高度的样子。
 * 登录网站清单那两处小按钮（全选 / 全不选、移除）用页上其余小按钮的同一个 PanelButton。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const rendererSrc = join(here, "..", "..");
const view = readSource(join(here, "SettingsView.tsx"));

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(path);
    return entry.name.endsWith(".css") ? [path] : [];
  });
}

const css = cssFiles(rendererSrc)
  .map((path) => readSource(path))
  .join("\n");

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function bodyOf(name: string): string {
  const start = view.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  const next = view.indexOf("\nfunction ", start + 1);
  return view.slice(start, next < 0 ? undefined : next);
}

describe("设置页的 className", () => {
  test("写死的每个 className 在渲染层的样式表里都有规则", () => {
    const names = new Set([...view.matchAll(/className="([^"]+)"/g)].flatMap((match) => (match[1] ?? "").split(/\s+/)).filter((name) => name !== ""));
    assert.ok(names.size > 20);
    const missing = [...names].filter((name) => !new RegExp(`\\.${escape(name)}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
  });

  test("登录网站：全选 / 全不选与移除是 PanelButton，不是已删掉的 mg-textbtn", () => {
    assert.doesNotMatch(view, /mg-textbtn/);
    const inside = (label: string): RegExp => new RegExp(`<PanelButton\\b(?:(?!</PanelButton>|<button)[\\s\\S])*${escape(label)}`);
    assert.match(bodyOf("LoginSitesPanel"), inside("{allTicked ? t.settings.loginImportDeselectAll : t.settings.loginImportSelectAll}"));
    assert.match(bodyOf("ImportedSitesList"), inside("{t.settings.loginImportedRemove}"));
  });
});
