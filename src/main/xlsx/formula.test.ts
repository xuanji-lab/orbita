/**
 * 公式安全闸的账：危险函数、大小写 / 空白 / 嵌套 / `_xlfn.` 前缀、外部引用、URL、DDE，
 * 以及定义名间接引用；正常公式（含结构化引用、字符串里出现的函数名）不误伤。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { unsafeFormulaOf, type DefinedNames } from "./formula.ts";

const ruleOf = (formula: string, names?: DefinedNames): string | null =>
  unsafeFormulaOf(formula, names)?.rule ?? null;

describe("unsafeFormulaOf —— 危险函数", () => {
  test("网络 / 外部执行函数：带不带 =、大小写混写都拦", () => {
    const blocked = [
      "WEBSERVICE(\"https://x\")",
      "=webservice(\"https://x\")",
      "=WebService (\"https://x\")",
      "=RTD(\"prog\",\"server\",\"topic\")",
      "=CALL(\"kernel32\",\"Beep\",\"JJ\",1,1)",
      "=REGISTER(\"user32\",\"MessageBoxA\",\"JJJC\",\"x\",\"y\",0,0)",
      "=REGISTER.ID(\"user32\",\"MessageBoxA\",\"JJJC\")",
      "=DDE(\"cmd\",\"...\")",
      "=HYPERLINK(\"https://x\",\"click\")",
      "=IMAGE(\"https://x/a.png\")",
      "=FILTERXML(\"<a/>\",\"//a\")",
      "=ENCODEURL(\"a b\")",
    ];
    for (const formula of blocked) {
      assert.ok(ruleOf(formula) !== null, `应拦下：${formula}`);
    }
  });

  test("嵌套多深都找得到；`_xlfn.` / `_xlws.` 前缀剥掉后再比", () => {
    assert.equal(ruleOf("=IF(A1>0,SUM(B1:B4),WEBSERVICE(\"https://x\"))"), "WEBSERVICE");
    assert.equal(ruleOf("=IF(A1,0,IF(B1,0,_xlfn.WEBSERVICE(\"https://x\")))"), "WEBSERVICE");
    assert.equal(ruleOf("=_XLFN.IMAGE(\"https://x\")"), "IMAGE");
    assert.equal(ruleOf("=_xlws.FILTERXML(\"<a/>\",\"//a\")"), "FILTERXML");
  });

  test("外部工作簿引用 / URL / DDE", () => {
    assert.equal(ruleOf("=[1]Sheet1!A1"), "external-reference");
    assert.equal(ruleOf("='C:\\tmp\\[book.xlsx]Sheet1'!A1"), "external-reference");
    assert.equal(ruleOf("=SUM('[book.xlsm]Data'!A1:A4)"), "external-reference");
    assert.equal(ruleOf("=INDIRECT(\"[book.xlsx]Sheet1!A1\")"), "external-reference");
    assert.equal(ruleOf("=\"https://example.com/a.csv\""), "url");
    assert.equal(ruleOf("=INDIRECT(\"https://example.com\")"), "url");
    assert.equal(ruleOf("='Excel'|'Sheet1'!R1C1"), "DDE");
    assert.equal(ruleOf("=A1|B1"), "DDE");
  });

  test("定义名间接引用：=EVIL() 展开后是 WEBSERVICE 也拦，循环保守拒绝", () => {
    const names: DefinedNames = new Map([
      ["EVIL", "WEBSERVICE(\"https://x\")"],
      ["LOOP_A", "LOOP_B"],
      ["LOOP_B", "LOOP_A"],
      ["SAFE", "SUM(Sheet1!A1:A3)"],
    ]);
    assert.equal(ruleOf("=EVIL()", names), "WEBSERVICE");
    assert.equal(ruleOf("=IF(A1,EVIL(),0)", names), "WEBSERVICE");
    assert.equal(ruleOf("=LOOP_A", names), "defined-name-cycle");
    assert.equal(ruleOf("=SAFE+1", names), null);
  });

  test("定义名深度：上限内展开完则安全；超过上限仍要展开 → defined-name-depth", () => {
    // 3 个名字就到 WEBSERVICE：能在上限内展开完，按 WEBSERVICE 拒绝
    const direct: DefinedNames = new Map([
      ["EVIL3", "WEBSERVICE(\"https://x\")"],
      ["EVIL2", "EVIL3"],
      ["EVIL1", "EVIL2"],
    ]);
    assert.equal(ruleOf("=EVIL1", direct), "WEBSERVICE");

    // 5 层链：到深度上限时还在引用下一个名字 → 不能放行
    const deep: DefinedNames = new Map([
      ["EVIL5", "WEBSERVICE(\"https://x\")"],
      ["EVIL4", "EVIL5"],
      ["EVIL3", "EVIL4"],
      ["EVIL2", "EVIL3"],
      ["EVIL1", "EVIL2"],
    ]);
    assert.equal(ruleOf("=EVIL1", deep), "defined-name-depth");

    // 上限内就展开完、且安全 → 放行
    const safeChain: DefinedNames = new Map([
      ["SAFE3", "SUM(Sheet1!A1:A3)"],
      ["SAFE2", "SAFE3"],
      ["SAFE1", "SAFE2"],
    ]);
    assert.equal(ruleOf("=SAFE1", safeChain), null);
  });

  test("正常公式不误伤：结构化引用、字符串里的函数名、带点的函数名", () => {
    const safe = [
      "=SUM(A1:A4)",
      "=IF(A1>0,\"WEBSERVICE(\",\"\")",
      "=SUM(Sales[Amount])",
      "=SUM(Table1[[#Headers],[Amount]])",
      "=VLOOKUP(A1,Sheet1!B:C,2,FALSE)",
      "=STDEV.P(A1:A9)",
      "=A1&\"https\"&B1",
      "\"=1+1\"",
      "1+1",
    ];
    for (const formula of safe) {
      assert.equal(ruleOf(formula), null, `不该拦：${formula}`);
    }
  });

  test("字符串里的 URL 仍然算（HYPERLINK 之外，写进文档的链接也不该从这里进来）", () => {
    assert.equal(ruleOf("=\"see https://example.com\"")?.toString(), "url");
  });
});
