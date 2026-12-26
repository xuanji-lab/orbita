import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { filesClaimOnPanelChange, filesPanelTargetOf } from "./remote-files-target.ts";

type Session = { id: string; mirror?: { owner: string } };
const mate: Session = { id: "mate" };
const other: Session = { id: "other" };
const mirror: Session = { id: "mirror", mirror: { owner: "Sam" } };
const mine: Session = { id: "mine" };

describe("filesClaimOnPanelChange", () => {
  test("从右栏前面那条队友的会话直接点「文件」：借走", () => {
    assert.equal(filesClaimOnPanelChange(null, "drawer", "files", mate), mate);
    assert.equal(filesClaimOnPanelChange(other, "drawer", "files", mate), mate);
  });
  test("右栏前面不是读着的会话、是镜像：不借，之前借的也还回去", () => {
    assert.equal(filesClaimOnPanelChange(mate, "drawer", "files", null), null);
    assert.equal(filesClaimOnPanelChange(null, "drawer", "files", mirror), null);
  });
  test("从别的面板或收起的右栏点「文件」：本机的", () => {
    assert.equal(filesClaimOnPanelChange(null, "review", "files", mate), null);
    assert.equal(filesClaimOnPanelChange(null, null, "files", mate), null);
    assert.equal(filesClaimOnPanelChange(mate, "teammates", "files", mate), null);
  });
  test("「文件」一直开着：借着的留着", () => {
    assert.equal(filesClaimOnPanelChange(mate, "files", "files", null), mate);
    assert.equal(filesClaimOnPanelChange(null, "files", "files", mate), null);
  });
  test("换到别的面板、收起右栏：还回去", () => {
    assert.equal(filesClaimOnPanelChange(mate, "files", "drawer", mate), null);
    assert.equal(filesClaimOnPanelChange(mate, "files", null, mate), null);
    assert.equal(filesClaimOnPanelChange(mate, "files", "review", mate), null);
  });
});

describe("filesPanelTargetOf", () => {
  test("主对话区的互联电脑会话永远赢，不出按钮", () => {
    assert.deepEqual(filesPanelTargetOf(mine, mate), { target: mine, claimed: false });
    assert.deepEqual(filesPanelTargetOf(mine, null), { target: mine, claimed: false });
  });
  test("主对话区是本机会话：借着就是借来的，没借就是本机面板", () => {
    assert.deepEqual(filesPanelTargetOf(null, mate), { target: mate, claimed: true });
    assert.deepEqual(filesPanelTargetOf(null, null), { target: null, claimed: false });
  });
});
