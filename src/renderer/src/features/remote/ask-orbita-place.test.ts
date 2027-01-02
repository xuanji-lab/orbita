import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { readSource } from "../../../../shared/source-text.test-util.ts";

const read = (path: string): string => readSource(new URL(path, import.meta.url));

describe("「问璇玑」的位置：只在出了错、停在那里时，终端下面「再试一次」旁边", () => {
  it("顶栏不再挂它：App 里没有这颗按钮，也没有为它加的顶栏样式", () => {
    const app = read("../../App.tsx");
    for (const gone of ["AskOrbitaButton", "data-ask-orbita", "askShownOn", "cap-ask"]) ok(!app.includes(gone), gone);
    ok(!read("../../styles.css").includes("cap-ask"));
  });

  it("三页最后一行的那颗去掉了：没有 AskOrbitaRow，页面里也没人用它", () => {
    ok(!existsSync(new URL("./AskOrbitaRow.tsx", import.meta.url)));
    for (const file of ["CloudSettings.tsx", "JoinCloudComputer.tsx", "RouteGuide.tsx", "InviteSheet.tsx", "SetupGuide.tsx"]) ok(!read(`./${file}`).includes("AskOrbitaRow"), file);
  });

  it("按钮只在 ErrorActions 里；页面上不再按页登记状态（点下去那一刻登记点开的这一行）", () => {
    for (const file of ["CloudSettings.tsx", "JoinCloudComputer.tsx", "RouteGuide.tsx"]) {
      const source = read(`./${file}`);
      ok(!source.includes("data-ask-orbita"), file);
      ok(!source.includes("useAskReport("), file);
    }
    const actions = read("./ErrorActions.tsx");
    strictEqual(actions.split("data-ask-orbita").length - 1, 1);
    ok(/const ask = \(\): void => \{\s*if \(actions === null\) return;\s*reporter\?\.set\(read\.current\);\s*actions\.ask\(\);/.test(actions));
  });

  it("按钮行：「再试一次」（或「连接」）在前、「问璇玑」在后，那句话与「添加服务商」最后；灰着时有原因", () => {
    const row = read("./ErrorActions.tsx");
    const order = ["{props.children}", "data-retry", "data-ask-orbita", "{a.noModel}", "{a.addProvider}"].map((mark) => row.indexOf(mark));
    ok(order.every((at, i) => at >= 0 && (i === 0 || at > (order[i - 1] ?? Infinity))), String(order));
    ok(row.includes("const row = askRowOf(actions);"));
    ok(row.includes("disabled={row.ask.disabled}"));
    ok(row.includes("{row.why && actions !== null && ("));
  });

  it("加一台：只在 askShownOf 说出了错、或第 5 步缺东西时给 ErrorActions；存下的那台只在有一格红时、在那一行原因旁给", () => {
    const join = read("./JoinCloudComputer.tsx");
    deepStrictEqual(
      [...join.matchAll(/askShownOf\(action\)/g)].length,
      2,
    );
    ok(/if \(askShownOf\(action\)\) \{\s*return \(\s*<>\s*<StepSay bad>[^\n]*\n\s*<ErrorActions/.test(join));
    ok(join.includes("ask={askShownOf(action) ? snapshot : null}"));
    strictEqual(join.split("<ErrorActions").length - 1, 3);
    const teach = join.slice(join.indexOf("export function AgentTeachStep("), join.indexOf("export function NamePicker("));
    ok(teach.includes("<ErrorActions retry={null} snapshot={props.snapshot}>"));
    ok(join.includes("const teachShown = teach !== null && teachProbe !== null"));
    const saved = read("./CloudSettings.tsx");
    strictEqual(saved.split("<ErrorActions").length - 1, 1);
    ok(/\{reason !== null && reason !== "login-unknown" && \(\s*<div className="cl-problem"/.test(saved));
    ok(saved.includes('const broken = body === "broken" ? links.links.find((link) => link.state === "broken") : undefined;'));
  });

  it("带过去的卡是点开的这一台：列表页那张卡里只有这一台", () => {
    const saved = read("./CloudSettings.tsx");
    ok(/computers: \[\s*\{\s*computer,\s*probe,\s*status: statusLineOf\(/.test(saved));
    ok(/facts: askFactsOf\(\{ computer, probe, links, teamName: props\.teamName, ownModel \}, t\),/.test(saved));
  });
});
