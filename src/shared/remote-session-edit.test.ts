import { test } from "node:test";
import assert from "node:assert/strict";
import { isRemoteDeleteSessionArgs, isRemoteRenameSessionArgs, REMOTE_TITLE_MAX } from "./remote-sessions.ts";

const REF = { host: "gpubox", dir: "/srv/a", sessionId: "11111111-1111-4111-8111-111111111111" };

test("改名、删除的入参：镜像会话不收；标题可以为空（回到自动的标题），超长不收", () => {
  assert.equal(isRemoteDeleteSessionArgs(REF), true);
  assert.equal(isRemoteDeleteSessionArgs({ ...REF, mirror: { linkId: "l".repeat(32) } }), false);
  assert.equal(isRemoteDeleteSessionArgs({ ...REF, sessionId: "x" }), false);
  assert.equal(isRemoteRenameSessionArgs({ ...REF, title: "新标题" }), true);
  assert.equal(isRemoteRenameSessionArgs({ ...REF, title: "  " }), true);
  assert.equal(isRemoteRenameSessionArgs({ ...REF, title: "字".repeat(REMOTE_TITLE_MAX) }), true);
  assert.equal(isRemoteRenameSessionArgs({ ...REF, title: "字".repeat(REMOTE_TITLE_MAX + 1) }), false);
  assert.equal(isRemoteRenameSessionArgs({ ...REF, title: 7 }), false);
  assert.equal(isRemoteRenameSessionArgs(REF), false);
});

