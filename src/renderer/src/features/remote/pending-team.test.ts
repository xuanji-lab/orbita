import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { forgetPendingTeam, pendingTeamOf, resumeTeamOf, setPendingTeam, type PendingTeamStorage } from "./pending-team.ts";

function memory(): PendingTeamStorage & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return { raw, getItem: (key) => raw.get(key) ?? null, setItem: (key, value) => void raw.set(key, value) };
}

describe("没加完的那台记着从哪个团队开始", () => {
  it("按地址记、按地址取（同一个地址的写法不同也认）；忘了就没有", () => {
    const store = memory();
    setPendingTeam("dev@nightbox", { kind: "add", teamId: "tm-0000000000000001" }, store);
    setPendingTeam("dev@invitebox", { kind: "join" }, store);
    deepStrictEqual(pendingTeamOf("dev@nightbox:22", store), { kind: "add", teamId: "tm-0000000000000001" });
    deepStrictEqual(pendingTeamOf("dev@invitebox", store), { kind: "join" });
    forgetPendingTeam("dev@nightbox", store);
    strictEqual(pendingTeamOf("dev@nightbox", store), null);
    deepStrictEqual(pendingTeamOf("dev@invitebox", store), { kind: "join" });
  });

  it("手改坏了的、不认识的记录当没有", () => {
    const store = memory();
    store.setItem("orbita.pending-team.v1", JSON.stringify([["dev@a", { kind: "add" }], ["dev@b", { kind: "x" }], "junk"]));
    strictEqual(pendingTeamOf("dev@a", store), null);
    strictEqual(pendingTeamOf("dev@b", store), null);
    store.setItem("orbita.pending-team.v1", "{");
    strictEqual(pendingTeamOf("dev@a", store), null);
  });

  it("接着加：团队还在就回到团队里；团队没了照一台一台加；团队邀请照团队邀请走", () => {
    deepStrictEqual(resumeTeamOf({ kind: "add", teamId: "tm-1" }, ["tm-1", "tm-2"]), { team: { id: "tm-1" }, teamJoin: false });
    deepStrictEqual(resumeTeamOf({ kind: "add", teamId: "tm-9" }, ["tm-1"]), { team: null, teamJoin: false });
    deepStrictEqual(resumeTeamOf({ kind: "join" }, []), { team: null, teamJoin: true });
    deepStrictEqual(resumeTeamOf(null, ["tm-1"]), { team: null, teamJoin: false });
  });
});
