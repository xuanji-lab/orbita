import { ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

/** 从 `export function name(` 到下一个顶层 function 之前 */
function body(source: string, name: string): string {
  const start = source.indexOf(`export function ${name}(`);
  ok(start >= 0, name);
  const next = source.indexOf("\nfunction ", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

describe("「问璇玑」的位置", () => {
  it("顶栏不再挂它：App 里没有这颗按钮，也没有为它加的顶栏样式", () => {
    const app = read("../../App.tsx");
    for (const gone of ["AskOrbitaButton", "data-ask-orbita", "askShownOn", "cap-ask"]) ok(!app.includes(gone), gone);
    ok(!read("../../styles.css").includes("cap-ask"));
    ok(!read("./AskOrbitaRow.tsx").includes("cap-"));
  });

  it("加电脑：最后一行", () => {
    const join = body(read("./JoinCloudComputer.tsx"), "JoinCloudComputer");
    strictEqual(join.split("<AskOrbitaRow").length - 1, 1);
    ok(/<AskOrbitaRow \/>\s*<\/section>\s*\);\s*\}\s*$/.test(join));
  });

  it("线路页：最后一行", () => {
    const route = body(read("./RouteGuide.tsx"), "RouteGuide");
    strictEqual(route.split("<AskOrbitaRow").length - 1, 1);
    ok(/<AskOrbitaRow \/>\s*<\/section>\s*\);\s*\}\s*$/.test(route));
  });

  it("电脑列表：和「添加互联电脑」同一行、在它右边，是列表的最后一样；空列表时单独放在页面最后", () => {
    const list = read("./CloudSettings.tsx");
    ok(/<AskOrbitaRow\s+lead=\{\s*<button type="button" className="pv-btn line cloud-add"[\s\S]*?\/>\s*\)\}\s*<\/div>/.test(list));
    ok(/<AskOrbitaRow \/>\}\s*<\/SettingGroup>\s*<\/div>\s*\);/.test(list));
  });

  it("按钮行：按钮在前（列表页「添加互联电脑」更前），那句话与「添加服务商」在后，同一种带框按钮", () => {
    const row = read("./AskOrbitaRow.tsx");
    const order = ["{props.lead}", "data-ask-orbita", "{a.noModel}", "{a.addProvider}"].map((mark) => row.indexOf(mark));
    ok(order.every((at, i) => at >= 0 && (i === 0 || at > (order[i - 1] ?? Infinity))), String(order));
    strictEqual(row.split('className="pv-btn line"').length - 1, 2);
    ok(row.includes("const row = askRowOf(actions);"));
    ok(row.includes("disabled={row.ask.disabled}"));
    ok(row.includes("{row.why && ("));
    strictEqual(row.split("disabled=").length - 1, 1);
    ok(row.includes('className="cloud-secondary"'));
  });
});
