import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { MeProfile } from "../../../../shared/me-profile.ts";
import type { CloudComputer } from "../../../../shared/remote-setup.ts";
import { PERSON_PICTURE_SIZE } from "../../../../shared/remote-pictures.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { joinSuggestion, meNameCommitOf, meRenameNote } from "./me-name-view.ts";

function computer(id: string, name: string | null): CloudComputer {
  return { id, name: id, ssh: id, claudeConfigDir: null, me: name === null ? null : { id: "0".repeat(32), name }, roster: null };
}

describe("joinSuggestion：起名那一步框里先填的", () => {
  test("有「我」的名字就是它，按一下就好", () => {
    assert.equal(joinSuggestion("小林", [computer("a", "Alex")]), "小林");
  });

  test("还没有时用别的哪台上起过的；都没有是空的；不拿这一台自己的", () => {
    assert.equal(joinSuggestion(null, [computer("a", null), computer("b", "Alex")]), "Alex");
    assert.equal(joinSuggestion(null, [computer("a", "Alex")], "a"), "");
    assert.equal(joinSuggestion(null, []), "");
  });
});

describe("meRenameNote：没跟上的那几台，一句话", () => {
  const profile = (renames: MeProfile["renames"]): MeProfile => ({ name: "小林", renames });
  const rename = (computerName: string, state: "waiting" | "taken" | "failed"): MeProfile["renames"][number] => ({ computerId: computerName, computerName, state, kept: "Alex" });

  test("全都跟上了：什么都不说", () => {
    assert.equal(meRenameNote(profile([]), zh.settings.me), null);
  });

  test("名字被占：点出是哪台、哪个名字，一句话", () => {
    assert.equal(meRenameNote(profile([rename("gpubox", "taken")]), zh.settings.me), "gpubox 上已经有人叫「小林」，你在那里还叫原来的名字。");
    assert.equal(meRenameNote(profile([rename("gpubox", "taken")]), en.settings.me), "Someone on gpubox is already called “小林”, so you keep your old name there.");
  });

  test("连不上的、没存下的各一句，几台连着说", () => {
    assert.equal(
      meRenameNote(profile([rename("gpu-lab", "waiting"), rename("nuc", "waiting"), rename("nas", "failed")]), zh.settings.me),
      "gpu-lab、nuc 现在连不上，连上后再改。nas 没能存下新名字，你在那里还叫原来的名字。",
    );
    assert.equal(en.settings.me.list(["a", "b", "c"]), "a, b and c");
    assert.equal(
      meRenameNote(profile([rename("gpubox", "taken"), rename("nuc", "waiting")]), en.settings.me),
      "Someone on gpubox is already called “小林”, so you keep your old name there. Can't reach nuc right now; the name changes there once it connects again.",
    );
  });
});

describe("设置 › 通用的「我」", () => {
  const settings = readFileSync(new URL("../settings/SettingsView.tsx", import.meta.url), "utf8");
  const group = readFileSync(new URL("../settings/MeGroup.tsx", import.meta.url), "utf8");

  test("是通用页的第一组", () => {
    const general = settings.slice(settings.indexOf("function General("));
    const page = general.slice(general.indexOf('<div className="set-page">'));
    assert.match(page, /^<div className="set-page">\s*<MeGroup \/>\s*<SettingGroup label=\{t\.settings\.appearance\}>/);
  });

  test("一行：图在行名的位置、名字框在控件的位置；没有行名、说明、「保存」「选一张图…」「去掉」按钮", () => {
    assert.match(group, /<SettingGroup label=\{t\.settings\.me\.group\}>\s*<MeRow \/>\s*<\/SettingGroup>/);
    const row = group.slice(group.indexOf("function MeRow("), group.indexOf("function MePicture("));
    assert.equal((row.match(/<SettingRow\b/g) ?? []).length, 1);
    assert.match(row, /name=\{<MePicture /);
    assert.ok(!/\binfo=/.test(row));
    assert.ok(!group.includes("PanelButton"));
    assert.ok(!group.includes("words.nameInfo") && !group.includes("words.pictureInfo"));
    assert.ok(group.includes("<PersonAvatar name={props.name} size={48}"));
    assert.ok(group.includes("api.meProfile\n      .setName("));
    assert.ok(group.includes("usePictureEdit()") && group.includes("pictures.mine"));
  });

  test("图就是按钮：没有图时点它开文件选择；有图时点它出菜单（换一张… / 去掉）；有名字、Tab 走得到；忙时原地转圈", () => {
    const picture = group.slice(group.indexOf("function MePicture("));
    assert.match(picture, /props\.picture === undefined \? \(\s*<button type="button" className="set-me-picture" aria-label=\{words\.choose\}[^>]*onClick=\{choose\}>/);
    assert.match(picture, /\{ id: "replace", label: words\.replace, onSelect: choose \}/);
    assert.match(picture, /\{ id: "remove", label: words\.remove, onSelect: clear \}/);
    assert.match(picture, /aria-label=\{words\.picture\}\s*aria-haspopup="menu"/);
    assert.ok(!/<button[^>]*tabIndex=\{-1\}/.test(picture));
    assert.match(picture, /\{busy && \(\s*<span className="set-me-busy"/);
    const css = readFileSync(new URL("../settings/me-group.css", import.meta.url), "utf8");
    assert.match(css, /\.set-me-busy \{\s*position: absolute;\s*inset: 0;/);
    assert.match(css, /\.set-me-picture:hover:not\(:disabled\)/);
  });

  test("图 48 × 48、方的；行照设置行的上下留白长高；悬停与菜单开着的那一圈碰不到上下行；存着的图够 2 倍屏", () => {
    const css = readFileSync(new URL("../settings/me-group.css", import.meta.url), "utf8");
    const rule = /\.set-me-picture \{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.match(rule, /\bwidth: 48px;/);
    assert.match(rule, /\bheight: 48px;/);
    assert.match(rule, /border-radius: var\(--radius-xs\);/);
    assert.ok(!/\.set-me-row\b[^{]*\{[^}]*(padding|min-height|height)/.test(css), "the row keeps .set-row's own padding");
    const ring = /\.set-me-picture\[aria-expanded="true"\] \{\s*box-shadow: 0 0 0 (\d+)px/.exec(css);
    assert.ok(ring !== null);
    const page = readFileSync(new URL("../settings/settings-view.css", import.meta.url), "utf8");
    const rowRule = /\n\.set-row \{([^}]*)\}/.exec(page)?.[1] ?? "";
    assert.match(rowRule, /padding: var\(--space-3\) 0;/);
    assert.match(rowRule, /align-items: center;/);
    const spacing = readFileSync(new URL("../../../../../design-system/tokens/spacing.css", import.meta.url), "utf8");
    const pad = Number(/--space-3: (\d+)px;/.exec(spacing)?.[1] ?? "0");
    assert.ok(Number(ring[1]) < pad, `ring ${ring[1]}px inside the row's ${String(pad)}px padding`);
    assert.ok(PERSON_PICTURE_SIZE >= 96, "a 48 px picture is drawn from at least 96 px");
  });

  test("名字框与图上下居中：两栏页把行设成顶端对齐，这一行的控件格自己居中", () => {
    const page = readFileSync(new URL("../settings/settings-view.css", import.meta.url), "utf8");
    assert.match(page, /\.set-page > \.set-group > \.set-row \{[^}]*align-items: start;/);
    const css = readFileSync(new URL("../settings/me-group.css", import.meta.url), "utf8");
    assert.match(css, /\n\.set-me-row > \.set-row-ctl \{\s*align-self: center;\s*\}/);
    assert.ok(!/\.set-me-row\b[^{]*\{[^}]*align-items/.test(css), "the row's own alignment stays the page's");
    assert.ok(!/\.set-me-note \{[^}]*(align-self|grid-row)/.test(css));
  });

  test("问题与结果的那句在行下面整幅（不在行名下），行里的东西不挪", () => {
    const row = group.slice(group.indexOf("function MeRow("), group.indexOf("function MePicture("));
    assert.ok(row.includes("below={") && !row.includes("note={"));
    const css = readFileSync(new URL("../settings/me-group.css", import.meta.url), "utf8");
    assert.match(css, /\.set-me-note \{\s*grid-column: 1 \/ -1;/);
  });

  test("名字框：Enter 与离开都按 meNameCommitOf；Esc 放回存着的", () => {
    assert.match(group, /onBlur=\{\(\) => apply\(meNameCommitOf\(draft, saved, "blur"\)\)\}/);
    assert.match(group, /if \(isFieldSubmitKey\(event, "enter"\)\) \{\s*event\.preventDefault\(\);\s*apply\(meNameCommitOf\(draft, saved, "enter"\)\);/);
    assert.match(group, /event\.key === "Escape" && !event\.nativeEvent\.isComposing && draft !== saved\) \{\s*event\.preventDefault\(\);\s*setDraft\(saved\);/);
  });

  test("不再用的字两种语言都删了", () => {
    for (const words of [zh.settings.me, en.settings.me]) {
      assert.ok(!("nameInfo" in words) && !("pictureInfo" in words));
    }
  });
});

describe("meNameCommitOf：按 Enter、离开名字框时存不存", () => {
  test("没改：什么都不做（不发请求）", () => {
    assert.deepEqual(meNameCommitOf("小林", "小林", "blur"), { kind: "none" });
    assert.deepEqual(meNameCommitOf("小林", "小林", "enter"), { kind: "none" });
    assert.deepEqual(meNameCommitOf("", "", "blur"), { kind: "none" });
  });
  test("改了且合法：存去掉首尾空白的那个", () => {
    assert.deepEqual(meNameCommitOf("  小林 ", "Alex", "blur"), { kind: "save", name: "小林" });
    assert.deepEqual(meNameCommitOf("小林", "Alex", "enter"), { kind: "save", name: "小林" });
    assert.deepEqual(meNameCommitOf("小林", "", "blur"), { kind: "save", name: "小林" });
  });
  test("只差首尾空白：放回存着的，不发请求", () => {
    assert.deepEqual(meNameCommitOf(" 小林 ", "小林", "blur"), { kind: "revert" });
  });
  test("不合法：不存，交出是哪种问题", () => {
    assert.deepEqual(meNameCommitOf("x".repeat(200), "Alex", "blur"), { kind: "invalid", problem: "too-long" });
    assert.deepEqual(meNameCommitOf("a\u0007b", "Alex", "enter"), { kind: "invalid", problem: "bad-char" });
  });
  test("清空了：离开时放回存着的，Enter 什么都不做", () => {
    assert.deepEqual(meNameCommitOf("  ", "Alex", "blur"), { kind: "revert" });
    assert.deepEqual(meNameCommitOf("", "Alex", "enter"), { kind: "none" });
  });
});
