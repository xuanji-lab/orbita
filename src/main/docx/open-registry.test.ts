/**
 * 「哪份 docx 现在开在应用内」的账：导出覆盖前靠它拦一道，窗口销毁时按 owner 清干净。
 */
import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearDocxOwner,
  isDocxOpenInApp,
  markDocxClosed,
  markDocxOpen,
  openDocxPaths,
  resetDocxOpenRegistry,
  shouldClearOnNavigation,
} from "./open-registry.ts";

beforeEach(() => resetDocxOpenRegistry());

describe("docx open registry", () => {
  test("打开后命中；关闭后放行", () => {
    markDocxOpen(1, "C:\\papers\\a.docx");
    assert.equal(isDocxOpenInApp("C:\\papers\\a.docx"), true);
    markDocxClosed(1, "C:\\papers\\a.docx");
    assert.equal(isDocxOpenInApp("C:\\papers\\a.docx"), false);
    assert.deepEqual(openDocxPaths(), []);
  });

  test("Windows 路径的大小写与分隔符不敏感", () => {
    markDocxOpen(1, "C:\\Papers\\A.docx");
    assert.equal(isDocxOpenInApp("c:/papers/a.docx"), true);
    assert.equal(isDocxOpenInApp("C:\\papers\\A.DOCX"), true);
  });

  test("两个窗口开同一份：关掉一个仍然算打开中", () => {
    markDocxOpen(1, "/papers/a.docx");
    markDocxOpen(2, "/papers/a.docx");
    markDocxClosed(1, "/papers/a.docx");
    assert.equal(isDocxOpenInApp("/papers/a.docx"), true);
    markDocxClosed(2, "/papers/a.docx");
    assert.equal(isDocxOpenInApp("/papers/a.docx"), false);
  });

  test("窗口销毁清掉它名下的全部登记，不误伤别的窗口", () => {
    markDocxOpen(1, "/papers/a.docx");
    markDocxOpen(1, "/papers/b.docx");
    markDocxOpen(2, "/papers/c.docx");
    clearDocxOwner(1);
    assert.equal(isDocxOpenInApp("/papers/a.docx"), false);
    assert.equal(isDocxOpenInApp("/papers/b.docx"), false);
    assert.equal(isDocxOpenInApp("/papers/c.docx"), true);
  });

  test("没登记过的路径不放行任何东西（false）", () => {
    assert.equal(isDocxOpenInApp("/papers/none.docx"), false);
  });
});

describe("navigation clearing", () => {
  test("主框架的非 in-place 导航（刷新 / 重载）清登记；in-page 与子框架不清", () => {
    assert.equal(shouldClearOnNavigation(false, true), true);
    assert.equal(shouldClearOnNavigation(false, false), false, "iframe 导航不该清主页面");
    assert.equal(shouldClearOnNavigation(true, true), false, "hash / pushState 不清");
  });

  test("清完之后重新 open 必须能重新登记（刷新后的正常路径）", () => {
    markDocxOpen(7, "/papers/a.docx");
    clearDocxOwner(7);
    assert.equal(isDocxOpenInApp("/papers/a.docx"), false);
    markDocxOpen(7, "/papers/a.docx");
    assert.equal(isDocxOpenInApp("/papers/a.docx"), true);
  });
});
