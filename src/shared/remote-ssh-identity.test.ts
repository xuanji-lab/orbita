import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OWN_SSH_KEY_ARG, readOwnSshKeyArg, sshIdentityArgs } from "./remote-ssh-identity.ts";

describe("自己一把钥匙：身份那一段", () => {
  it("没开：空，什么都不加", () => {
    assert.deepEqual(sshIdentityArgs(null), []);
  });

  it("开了：只用这一把，不问 agent；路径原样一个参数", () => {
    assert.deepEqual(sshIdentityArgs("/data/Application Support/orbita-dev-b/ssh/id_ed25519"), [
      "-i",
      "/data/Application Support/orbita-dev-b/ssh/id_ed25519",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "IdentityAgent=none",
    ]);
  });

  it("命令行参数：取第一个；没有、空、带换行的是 null", () => {
    assert.equal(readOwnSshKeyArg(["x", `${OWN_SSH_KEY_ARG}/a/k`, `${OWN_SSH_KEY_ARG}/b/k`]), "/a/k");
    assert.equal(readOwnSshKeyArg(["--orbita-theme=dark"]), null);
    assert.equal(readOwnSshKeyArg([OWN_SSH_KEY_ARG]), null);
    assert.equal(readOwnSshKeyArg([`${OWN_SSH_KEY_ARG}/a\n/k`]), null);
  });
});
