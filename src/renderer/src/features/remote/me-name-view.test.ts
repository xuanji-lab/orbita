import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { MeProfile } from "../../../../shared/me-profile.ts";
import type { CloudComputer } from "../../../../shared/remote-setup.ts";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { joinSuggestion, meRenameNote } from "./me-name-view.ts";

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

  test("两行：名字与头像；图是同一张（usePersonPictures / usePictureEdit），方块头像", () => {
    assert.ok(group.includes("<SettingGroup label={words.group}>\n      <MeNameRow />\n      <MePictureRow />"));
    assert.ok(group.includes("api.meProfile\n      .setName("));
    assert.ok(group.includes("usePictureEdit()") && group.includes("pictures.mine"));
    assert.ok(group.includes("<PersonAvatar "));
    assert.ok(!group.includes("border-radius"));
  });

  test("名字行：框在前，「保存」一直在行尾，没改或不合法时按不下；Enter 存，Esc 退回", () => {
    const row = group.slice(group.indexOf("function MeNameRow("), group.indexOf("function MePictureRow("));
    assert.match(row, /<input[\s\S]*\/>\s*<PanelButton onClick=\{save\} disabled=\{!canSave \|\| busy\}>\s*\{t\.cloud\.cards\.action\.save\}\s*<\/PanelButton>\s*<\/span>/);
    assert.ok(!row.includes("dirty || busy"), "不按改没改决定出不出现");
    assert.ok(row.includes("const canSave = dirty && problem === null && draft.trim() !== saved;"));
    assert.match(group, /if \(isFieldSubmitKey\(event, "enter"\)\) \{\s*event\.preventDefault\(\);\s*save\(\);/);
    assert.match(group, /event\.key === "Escape" && !event\.nativeEvent\.isComposing && dirty\) \{\s*event\.preventDefault\(\);\s*setDraft\(saved\);/);
  });
});
